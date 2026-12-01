import { createHmac, randomUUID } from "node:crypto";
import type { LiveConfig } from "./config.ts";
import type { openStore } from "./db.ts";
import { Problem } from "./rules.ts";
import { applyWecomAction, type WecomInput } from "./wecom-actions.ts";

type Store = ReturnType<typeof openStore>;
type Frame = {
  cmd?: string; headers?: {req_id?: string}; errcode?: number;
  body?: {
    msgid?: string; aibotid?: string; msgtype?: string; chattype?: string; chatid?: string;
    from?: {userid?: string; corpid?: string}; text?: {content?: string};
    event?: {eventtype?: string; task_id?: string; event_key?: string; template_card_event?: {task_id?: string; event_key?: string}};
  };
};
export type WecomPush = (member: string, message: {msgtype: string; text?: {content: string}; template_card?: object}) =>
  Promise<{status: "接口受理" | "失败" | "待核对" | "排队中"; code?: number; providerId?: string}>;

const officialSocket = "wss://openws.work.weixin.qq.com";
const isMember = (v: unknown): v is string =>
  typeof v === "string" && /^[\w.@-]{1,64}$/.test(v) && !v.startsWith("@");

/** 一个机器人对应一个私聊入口；通知回执与操作沿同一条已认证连接传输。 */
export function createWecomBot(store: Store, config: LiveConfig, credentials: {id: string; secret: string},
  onAction: () => void, connect: () => WebSocket = () => new WebSocket(officialSocket)) {
  const binding = "bot:" + createHmac("sha256", credentials.secret).update(credentials.id).digest("hex");
  let socket: WebSocket | undefined, ready = false, stopped = true, backoff = 1000;
  let retry: NodeJS.Timeout | undefined, heartbeat: NodeJS.Timeout | undefined, handshake: NodeJS.Timeout | undefined;
  const pending = new Map<string, (ack?: Frame) => void>();
  function exchange(cmd: string, body?: object, timeout = 8000): Promise<Frame | undefined> {
    const ws = socket;
    if (!ws || ws.readyState !== 1) return Promise.resolve(undefined);
    const req = randomUUID();
    return new Promise((resolve) => {
      const finish = (frame?: Frame) => { clearTimeout(timer); pending.delete(req); resolve(frame); };
      const timer = setTimeout(() => finish(), timeout);
      pending.set(req, finish);
      try { ws.send(JSON.stringify({cmd, headers: {req_id: req}, body})); }
      catch { finish(); }
    });
  }
  function reset() {
    ready = false;
    clearInterval(heartbeat);
    clearTimeout(handshake);
    for (const finish of pending.values()) finish();
  }
  function later() {
    if (stopped) return;
    retry = setTimeout(open, backoff);
    backoff = Math.min(backoff * 2, 60000);
  }
  const push: WecomPush = async (member, message) => {
    if (!isMember(member)) return {status: "失败"};
    if (!ready || socket?.readyState !== 1) return {status: "排队中"};
    const payload = message.msgtype === "text"
      ? {msgtype: "markdown", markdown: {content: message.text!.content}}
      : message;
    const ack = await exchange("aibot_send_msg", {chatid: member, ...payload});
    if (!ack) return {status: "待核对"};
    return ack.errcode === 0 ? {status: "接口受理", providerId: ack.body?.msgid} : {status: "失败", code: ack.errcode};
  };
  function receive(frame: Frame) {
    const b = frame.body, member = b?.from?.userid;
    if (!b || b.aibotid !== credentials.id || b.chattype === "group" || (!b.chattype && b.chatid) || !isMember(member) ||
        !b.msgid || typeof b.msgid !== "string" || b.msgid.length > 150 ||
        (b.from?.corpid && b.from.corpid !== process.env.OPS_WECOM_CORP_ID)) return;
    let input: WecomInput;
    if (frame.cmd === "aibot_msg_callback" && b.chattype === "single" && b.msgtype === "text" &&
        typeof b.text?.content === "string" && b.text.content.length <= 512) {
      input = {member, text: b.text.content};
    } else if (frame.cmd === "aibot_event_callback" && (!b.chattype || b.chattype === "single") &&
        b.msgtype === "event" && b.event?.eventtype === "template_card_event") {
      const click = b.event.template_card_event ?? b.event;
      if (!click.task_id || !/^ops_[a-f0-9]{64}$/.test(click.task_id) || !click.event_key ||
          !["claim", "planned", "recheck", "dismiss", "plan"].includes(click.event_key)) return;
      input = {member, task: click.task_id, key: click.event_key};
    } else return;
    const id = JSON.stringify(["wecom-event", binding, member, b.msgid]);
    try {
      store.change("live", (s) => applyWecomAction(s, config, input, binding, Date.now()), id);
      onAction();
    }
    catch (e) {
      if (!(e instanceof Problem)) throw e;
      // 只给已登记成员返回通用拒绝提示，不透露其他项目或告警。
      if (Object.values(config.contacts).some((p) => p.userId === member))
        void push(member, {msgtype: "text", text: {content: "此操作未执行。请用本人收到的卡片，或回复「我的告警」查看可处理的事项。"}});
    }
  }
  function open() {
    if (stopped) return;
    let ws: WebSocket;
    try { ws = connect(); } catch { later(); return; }
    socket = ws;
    handshake = setTimeout(() => ws.close(), 12000);
    ws.addEventListener("open", async () => {
      const ack = await exchange("aibot_subscribe", {bot_id: credentials.id, secret: credentials.secret});
      if (socket !== ws || stopped) return;
      if (ack?.errcode !== 0) { ws.close(); return; }
      try {
        store.change("live", (s) => {
          if (s.wecomCallbackProof?.binding !== binding) s.wecomCallbackProof = {binding, verifiedAt: Date.now()};
        });
      } catch { ws.close(); return; }
      clearTimeout(handshake);
      ready = true; backoff = 1000;
      heartbeat = setInterval(async () => {
        if ((await exchange("ping"))?.errcode !== 0 && socket === ws) ws.close();
      }, 30000);
    });
    ws.addEventListener("message", (event) => {
      if (socket !== ws || stopped || typeof event.data !== "string" || event.data.length > 65536) return;
      let f: Frame;
      try { f = JSON.parse(event.data); } catch { return; }
      if (!f || typeof f !== "object") return;
      if (f.cmd !== "aibot_msg_callback" && f.cmd !== "aibot_event_callback" &&
          typeof f.headers?.req_id === "string" && Number.isInteger(f.errcode) && pending.has(f.headers.req_id)) {
        pending.get(f.headers.req_id)!(f); return;
      }
      if (!ready) return;
      if (f.cmd === "aibot_event_callback" && f.body?.aibotid === credentials.id &&
          f.body?.event?.eventtype === "disconnected_event") { stop(); return; }
      try { receive(f); } catch { console.error("企微机器人事件入库失败，请核对工作台状态。"); }
    });
    ws.addEventListener("error", () => { if (socket === ws) ws.close(); });
    ws.addEventListener("close", () => {
      if (socket !== ws) return;
      socket = undefined; reset(); later();
    });
  }
  function stop() {
    stopped = true; clearTimeout(retry); reset();
    const ws = socket; socket = undefined; ws?.close();
  }
  return {binding, push, get ready() { return ready; },
    start() { if (stopped) { stopped = false; backoff = 1000; open(); } }, stop};
}
