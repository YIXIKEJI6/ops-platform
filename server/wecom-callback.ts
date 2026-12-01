import { createHash, createHmac, createDecipheriv, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { openStore } from "./db.ts";
import type { LiveConfig } from "./config.ts";
import { applyWecomAction, type WecomInput } from "./wecom-actions.ts";
import { Problem } from "./rules.ts";
import type { Station, Workspace } from "../src/domain/model.ts";
export function callbackBinding() {
  const { OPS_WECOM_AGENT_ID: agent, OPS_WECOM_CORP_ID: corp, OPS_WECOM_CALLBACK_TOKEN: token, OPS_WECOM_ENCODING_AES_KEY: key } = process.env;
  if (!agent || !corp || !token || !key || !/^[A-Za-z0-9+/]{43}$/.test(key)) return;
  return createHmac("sha256", key).update(JSON.stringify([corp, agent, token])).digest("hex");
}
export function wecomHandling(c: LiveConfig, proof?: Workspace["wecomCallbackProof"]): NonNullable<Station["wecomHandling"]> {
  const binding = callbackBinding();
  const verified = binding && proof?.binding === binding && proof.verifiedAt > 0 ? proof : undefined;
  return { web: c.workbenchOrigin ? "已登记 HTTPS 入口" : "值守 Mac",
    reply: verified ? "已验证" : binding ? "待企微验证" : "待配置",
    ...(verified ? { verifiedAt: verified.verifiedAt, claimedAt: verified.claimedAt } : {}) };
}
function recordCallback(s: Workspace, binding: string, now: number) {
  if (s.wecomCallbackProof?.binding !== binding) s.wecomCallbackProof = { binding, verifiedAt: now };
}
function tag(xml: string, name: string) {
  const m = new RegExp(
    "<" + name + ">(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([^<]*))</" + name + ">",
  ).exec(xml);
  return m?.[1] ?? m?.[2] ?? "";
}
export function decodeWecom(
  q: URLSearchParams,
  enc: string,
  key: string,
  token: string,
  corp: string,
  now = Date.now(),
) {
  const timestamp = q.get("timestamp") ?? "",
    nonce = q.get("nonce") ?? "",
    signature = q.get("msg_signature") ?? "";
  if (
    !/^\d{10}$/.test(timestamp) ||
    Math.abs(Number(timestamp) * 1000 - now) > 300000 ||
    !nonce ||
    nonce.length > 150 ||
    !/^[a-f0-9]{40}$/.test(signature) ||
    !enc ||
    enc.length > 32768 ||
    !/^[A-Za-z0-9+/]{43}$/.test(key)
  )
    throw new Problem("企微回调校验失败。", 403);
  const expected = createHash("sha1")
    .update([token, timestamp, nonce, enc].sort().join(""))
    .digest("hex");
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(signature)))
    throw new Problem("企微回调签名无效。", 403);
  try {
    const k = Buffer.from(key + "=", "base64"),
      cipher = createDecipheriv("aes-256-cbc", k, k.subarray(0, 16));
    cipher.setAutoPadding(false);
    const raw = Buffer.concat([
        cipher.update(Buffer.from(enc, "base64")),
        cipher.final(),
      ]),
      pad = raw[raw.length - 1];
    if (!pad || pad > 32 || !raw.subarray(-pad).every((b) => b === pad))
      throw Error();
    const plain = raw.subarray(0, -pad);
    if (plain.length < 20) throw Error();
    const size = plain.readUInt32BE(16);
    if (
      20 + size > plain.length ||
      plain.subarray(20 + size).toString() !== corp
    )
      throw Error();
    return plain.subarray(20, 20 + size).toString();
  } catch {
    throw new Problem("企微回调密文或接收企业不匹配。", 403);
  }
}
export async function receiveWecom(
  req: IncomingMessage,
  res: ServerResponse,
  q: URLSearchParams,
  store: ReturnType<typeof openStore>,
  c: LiveConfig,
) {
  const token = process.env.OPS_WECOM_CALLBACK_TOKEN,
    key = process.env.OPS_WECOM_ENCODING_AES_KEY,
    corp = process.env.OPS_WECOM_CORP_ID;
  const binding = callbackBinding();
  if (!token || !key || !corp || !binding) throw new Problem("企微回调待配置。", 503);
  const reply = (s: string) => {
    res.writeHead(200, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
    });
    res.end(s);
  };
  if (req.method === "GET") {
    const echo = decodeWecom(q, q.get("echostr") ?? "", key, token, corp);
    if (store.load("live").wecomCallbackProof?.binding !== binding)
      store.change("live", (s) => recordCallback(s, binding, Date.now()));
    reply(echo);
    return;
  }
  if (req.method !== "POST") throw new Problem("请求方法无效。", 405);
  let size = 0;
  const chunks = [];
  for await (const item of req) {
    size += item.length;
    if (size > 40000) throw new Problem("回调过大。", 413);
    chunks.push(item);
  }
  const xml = decodeWecom(
    q,
    tag(Buffer.concat(chunks).toString(), "Encrypt"),
    key,
    token,
    corp,
  );
  if (tag(xml, "ToUserName") !== corp || tag(xml, "AgentID") !== process.env.OPS_WECOM_AGENT_ID)
    throw new Problem("企微应用身份不匹配。", 403);
  const member = tag(xml, "FromUserName"), type = tag(xml, "MsgType");
  let input: WecomInput | undefined, identity: string[] = [];
  if (type === "text" && /^\d{1,30}$/.test(tag(xml, "MsgId"))) {
    input = {member, text: tag(xml, "Content")};
    identity = ["message", tag(xml, "MsgId")];
  } else if (type === "event" && tag(xml, "Event") === "template_card_event" && tag(xml, "CardType") === "button_interaction") {
    const task = tag(xml, "TaskId"), key = tag(xml, "EventKey"), at = tag(xml, "CreateTime");
    if (!/^ops_[a-f0-9]{64}$/.test(task) || !/^(claim|planned|recheck|dismiss|plan)$/.test(key) || !/^\d{10}$/.test(at))
      throw new Problem("企微按钮事件无效。", 400);
    input = {member, task, key};
    identity = ["button", task, key, at];
  }
  if (input) {
    const command = input;
    store.change("live", (s) => applyWecomAction(s, c, command, binding, Date.now()),
      JSON.stringify(["wecom", binding, member, ...identity]));
  }
  reply("success");
}
