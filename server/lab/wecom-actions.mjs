import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtures, fixtureWecomRequest, sendWecomReply } from "./fixtures.mjs";
import { waitFor, workstation } from "./governance.mjs";

export async function verifyWecomActions() {
  const dir = await mkdtemp(join(tmpdir(), "yunxun-wecom-actions-"));
  let app, f;
  try {
    f = await fixtures(dir, randomUUID(), randomUUID());
    const fixture = {url: f.url, token: randomBytes(20).toString("hex"), aes: randomBytes(32).toString("base64").slice(0, 43)};
    const env = {OPS_WECOM_CALLBACK_TOKEN: fixture.token, OPS_WECOM_ENCODING_AES_KEY: fixture.aes};
    const route = {project: "mobile", target: "entry", rule: "入口可用性"};
    const cfg = {projects: [{id: route.project, name: "企微回环验证", owner: "主值", backup: "后备"}],
      contacts: {主值: {userId: "qa-owner"}, 后备: {userId: "qa-backup"}}, auditProjects: [route.project], keyMinutes: 90, urgentMinutes: 90,
      routes: [route], probes: [{...route, url: f.url + "/card-service", expectedText: "dispatch-ready", level: "关键", seconds: 86400}]};
    for (const [project, target, person] of [["webclose", "planned-entry", "主值"], ["separate", "private-entry", "同事"]]) {
      cfg.projects.push({id: project, name: project, owner: person, backup: "后备"});
      cfg.routes.push({project, target, rule: route.rule});
      cfg.probes.push({...cfg.probes[0], project, target});
    }
    cfg.contacts["同事"] = {userId: "qa-colleague"};
    const boot = (inbound = true) => workstation(dir, cfg, "主值", undefined, undefined, false,
      inbound ? fixture : {...fixture, aes: "", token: ""});
    Object.assign(f.cardProbe, {status: 503, ready: false});
    app = await boot(false);
    const latest = async () => (await app.state()).incidents.find((a) => a.project === route.project);
    const sentCard = (id, type) => waitFor(() => f.messages.findLast((m) =>
      m.b.touser === "qa-owner" && m.b.template_card?.card_type === type &&
      m.b.template_card.main_title.desc.split(/[^\w-]+/).includes(id))?.b.template_card, type, 24000);
    const call = async (input, expected = 200) => {
      const {url, req} = await fixtureWecomRequest(app.origin, env, input);
      const send = async () => {
        const res = await fetch(url, req);
        assert.equal(res.status, expected, await res.text());
      };
      await send();
      return send;
    };
    const feedback = (id, pattern, after = 0) => waitFor(() => f.messages.slice(after).find((m) =>
      m.b.msgtype === "text" && m.b.touser === "qa-owner" && m.b.text.content.includes(id) &&
      pattern.test(m.b.text.content))?.b.text.content, "本人企微回执 " + pattern, 24000);
    const ask = async (text, id, pattern) => {
      const after = f.messages.length;
      await call({text});
      return feedback(id, pattern, after);
    };
    const first = await waitFor(latest, "新告警");
    const id = first.id;
    const read = await sentCard(id, "text_notice");
    assert.match(read.main_title.title, /企微回环验证.*503/);
    assert.match(read.sub_title_text, /建议.*上游/);
    assert.match(read.sub_title_text, /复测同一入口/);
    assert.match(read.sub_title_text, /回调待接通/);
    assert.equal(read.button_list, undefined);
    const closed = await waitFor(async () => (await app.state()).incidents.find((a) => a.project === "webclose"), "工作台待关闭原单");
    const action = {id: closed.id, outcome: "待上线", note: "运维确认尚未上线", revision: closed.guide.reviewRevision};
    await Promise.all([app.act("reviewIncident", action), app.act("reviewIncident", action)]);
    const receipt = await feedback(closed.id, /【告警已解除】/);
    assert(receipt.includes("我的活动告警 1 条（待接手 1，处理中 0）") && receipt.includes(id));
    assert.match(receipt, /待上线[\s\S]*运维确认尚未上线/);
    assert.doesNotMatch(receipt, /private-entry|回复「我的告警」/);
    const closedEntry = (await app.state()).incidents.find((a) => a.id === closed.id);
    assert.equal(closedEntry.notices.filter((n) => n.stage === "关闭回执").length, 1);
    await app.act("sendClosureReceipt", {id: closed.id, reviewedAt: closedEntry.review.at});
    await app.stop(); app = await boot();
    await sendWecomReply(app.origin, env, id, true);
    const list = await ask("我的告警", id, /我的活动告警 1 条/);
    assert.doesNotMatch(list, /private-entry|planned-entry/);
    const fresh = f.messages.length;
    await call({member: "qa-colleague", text: "我的告警"});
    const peerList = await waitFor(() => f.messages.slice(fresh).find((m) =>
      m.b.touser === "qa-colleague" && m.b.text?.content.includes("我的活动告警"))?.b.text.content, "同事本人的独立清单", 24000);
    assert.match(peerList, /separate/);
    assert(!peerList.includes(id + " · "));
    await app.act("sendIncidentCard", {id, revision: first.guide.revision});
    const card = await sentCard(id, "button_interaction");
    assert(card.button_list.some((b) => b.key === "claim"));
    await call({task: card.task_id, key: "claim", member: "qa-backup"}, 403);
    assert.equal((await latest()).status, "待接手");
    const replayClaim = await call({task: card.task_id, key: "claim"});
    await replayClaim();
    await feedback(id, /已由你接手/);
    assert.equal((await latest()).history.filter((h) => h.title === "已接手处理").length, 1);
    await ask("方案 " + id, id, /HTTP 503[\s\S]*复测 /);
    await app.act("sendIncidentCard", {id, revision: (await latest()).guide.revision});
    const checkedCard = await waitFor(() => f.messages.map((m) => m.b.template_card).find((c) =>
      c?.main_title.desc.split(/[^\w-]+/).includes(id) && c.button_list?.some((b) => b.key === "recheck")), "可复测卡", 24000);
    Object.assign(f.cardProbe, {status: 200, ready: true});
    const before = f.messages.length;
    const replay = await call({task: checkedCard.task_id, key: "recheck"});
    await replay();
    await feedback(id, /HTTP 200[\s\S]*已恢复/, before);
    assert.equal((await latest()).status, "已恢复");
    assert.equal((await app.state()).resources.filter((r) => r.name === "执行入口复测" && r.code === id).length, 1);

    Object.assign(f.cardProbe, {status: 503, ready: false});
    await app.act("inspect", {project: route.project});
    const second = (await latest()).id;
    assert.notEqual(second, id);
    const next = await sentCard(second, "button_interaction");
    await call({task: next.task_id, key: "dismiss"});
    await feedback(second, /具体原因/);
    const prompt = /确认 LIVE-[\dA-F-]+ ([0-9A-F]{8})/;
    const cancelled = prompt.exec(await ask("待上线 " + second, second, prompt))[1];
    await ask("取消 " + second + " " + cancelled, second, /已取消/);
    const stale = prompt.exec(await ask("关闭 " + second + " 已核实为测试入口", second, prompt))[1];
    f.cardProbe.status = 504;
    await app.act("inspect", {project: route.project});
    await ask("确认 " + second + " " + stale, second, /已变化/);
    assert.equal((await latest()).status, "待接手");
    const code = prompt.exec(await ask("关闭 " + second + " 运维确认重复观测", second, prompt))[1];
    assert.equal((await app.state()).wecomConfirmations, undefined);
    await app.stop(); app = await boot();
    await call({member: "qa-backup", text: "确认 " + second + " " + code});
    assert.equal((await latest()).status, "待接手");
    const confirm = await call({text: "确认 " + second + " " + code});
    await confirm();
    await feedback(second, /【告警已解除】[\s\S]*关闭结论　误报/);
    await app.act("inspect", {project: route.project});
    const muted = await latest();
    assert.equal(muted.review.note, "运维确认重复观测");
    assert.equal(muted.status, "已解除");
    assert(muted.review.mute.repeats > 0);
    assert.equal(muted.history.filter((h) => h.title === "手动关闭误报告警").length, 1);
    f.cardProbe.status = 502;
    await app.act("inspect", {project: route.project});
    const third = (await latest()).id;
    assert.notEqual(third, second);
    const planned = prompt.exec(await ask("待上线 " + third, third, prompt))[1];
    await ask("确认 " + third + " " + planned, third, /已解除/);
    assert.equal((await latest()).review.outcome, "待上线");
    await ask("我的告警", "我的活动告警", /我的活动告警 0 条/);
    for (const closureId of [closed.id, second, third]) {
      const delivered = f.messages.filter((m) => m.b.text?.content.startsWith("【告警已解除】" + closureId + " · "));
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0].b.touser, "qa-owner");
    }
    return {detail: "无回调网关时，从工作台关闭后仍收到本人企微关闭回执和剩余待办。接通回环回调后，按成员查询各自清单。按钮接手、复测到 HTTP 200、待上线和误报确认均完成。重复提交、补发请求和重启均只投递一次，其他成员的信息未进入清单。",
      evidence: [{label: "复测恢复原单", value: id}, {label: "手动关闭原单", value: second}, {label: "待上线原单", value: third}]};
  } finally { await app?.stop(); await f?.cleanup(); await rm(dir, {recursive: true, force: true}); }
}
