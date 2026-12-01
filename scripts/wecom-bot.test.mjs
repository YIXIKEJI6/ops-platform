import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fixtures } from "../server/lab/fixtures.mjs";
import { workstation, waitFor } from "../server/lab/governance.mjs";

const {WebSocketServer} = createRequire(import.meta.url)("next/dist/compiled/ws");
test("内网机器人从工作台发送本人按钮卡，在同一私聊接手、复测、确认关闭并收到回执", {timeout: 115000}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "yunxun-bot-"));
  const ws = new WebSocketServer({host: "127.0.0.1", port: 0});
  let app, service, peer;
  const sent = [];
  ws.on("connection", (socket) => {
    peer = socket;
    socket.on("message", (data) => {
      const f = JSON.parse(data);
      if (f.cmd === "aibot_subscribe") assert.deepEqual(f.body, {bot_id: "fixture-bot", secret: "fixture-only"});
      if (f.cmd === "aibot_send_msg") sent.push(f.body);
      socket.send(JSON.stringify({headers: f.headers, errcode: 0, body: {msgid: randomUUID()}}));
    });
  });
  function incoming(body) {
    const msg = JSON.stringify({cmd: body.msgtype === "text" ? "aibot_msg_callback" : "aibot_event_callback",
      headers: {req_id: randomUUID()}, body: {chattype: "single", from: {userid: "tester-a"},
        aibotid: "fixture-bot", msgid: randomUUID(), ...body}});
    peer.send(msg); return () => peer.send(msg);
  }
  const tell = (content, extra = {}) => incoming({msgtype: "text", text: {content}, ...extra});
  const feedback = (exp, start = 0) => waitFor(() => sent.slice(start).find((v) =>
    v.chatid === "tester-a" && v.msgtype === "markdown" && exp.test(v.markdown.content))?.markdown.content, String(exp), 23000);
  try {
    await once(ws, "listening");
    service = await fixtures(dir, randomUUID(), randomUUID());
    service.cardProbe.status = 503;
    const route = {project: "ops", target: "test-entry", rule: "入口可用性"};
    const cfg = {projects: [{id: "ops", name: "隔离内测", owner: "甲", backup: "乙"}],
      contacts: {甲: {userId: "tester-a"}, 乙: {userId: "tester-b"}}, keyMinutes: 90, urgentMinutes: 90,
      routes: [route], probes: [{...route, url: service.url + "/card-service", expectedText: "dispatch-ready", level: "关键", seconds: 86400}]};
    app = await workstation(dir, cfg, "甲", undefined, undefined, false,
      {url: service.url, botSocket: "ws://127.0.0.1:" + ws.address().port});
    const snapshot = async () => (await (await fetch(app.origin + "/api/state?mode=live")).json());
    const first = await waitFor(() => sent.find((v) => v.chatid === "tester-a" && v.template_card?.button_list), "本人按钮卡", 23000);
    const card = first.template_card, id = (await app.state()).incidents[0].id;
    assert(card.button_list.some((v) => v.key === "claim"));
    assert.equal((await snapshot()).station.wecomHandling.reply, "已验证");
    assert.equal(service.messages.length, 0);
    const click = {msgtype: "event", event: {eventtype: "template_card_event", event_key: "claim", task_id: card.task_id}};
    incoming({...click, from: {userid: "tester-b"}});
    incoming({...click, chattype: "group", chatid: "group-test"});
    tell("我来接手 " + id, {aibotid: "another-bot"});
    tell("我的告警");
    await feedback(/我的活动告警 1 条（待接手 1/);
    assert.equal((await app.state()).incidents[0].status, "待接手");
    const replay = incoming(click); replay();
    await feedback(/已由你接手/);
    assert.equal((await app.state()).incidents[0].history.filter((v) => v.title === "已接手处理").length, 1);
    Object.assign(service.cardProbe, {status: 200, ready: true});
    tell("请复测一下 " + id);
    await feedback(/已恢复/);
    assert.equal((await app.state()).incidents[0].status, "已恢复");
    Object.assign(service.cardProbe, {status: 503, ready: false});
    await app.act("inspect", {project: "ops"});
    const second = (await app.state()).incidents.find((v) => v.status === "待接手").id;
    tell("关闭 " + second + " 内测演练结束");
    const confirmation = (await feedback(/10 分钟内回复「确认/)).match(/确认 (LIVE-[\dA-F-]+ [A-F0-9]{8})/)[1];
    assert.equal((await app.state()).incidents.find((v) => v.id === second).status, "待接手");
    const repeat = tell("确认 " + confirmation); repeat();
    await feedback(/【告警已解除】/);
    assert.equal((await app.state()).incidents.find((v) => v.id === second).review.note, "内测演练结束");
    const old = peer; old.terminate();
    await waitFor(async () => peer !== old && (await snapshot()).station.wecomHandling.reply === "已验证", "长连接重新订阅");
    const before = sent.length;
    tell("我的告警"); await feedback(/我的活动告警 0 条/, before);
  } finally {
    await app?.stop();
    for (const socket of ws.clients) socket.terminate();
    await new Promise((done) => ws.close(done));
    await service?.cleanup();
    await rm(dir, {recursive: true, force: true});
  }
});
