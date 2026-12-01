import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { close, listen } from "./fixtures.mjs";
import { workstation, waitFor } from "./governance.mjs";

export async function verifyIncidentReview() {
  const dir = await mkdtemp(join(tmpdir(), "yunxun-alert-review-"));
  const project = { id: "review", name: "核实演练", owner: "值守甲", backup: "值守乙" };
  const states = { planned: 503, peer: 200, confirmed: 200 };
  const service = createServer((req, res) => {
    res.writeHead(states[req.url.slice(1)] ?? 404).end("local fixture");
  });
  let app, reader;
  try {
    const address = "http://127.0.0.1:" + await listen(service);
    const probes = Object.keys(states).map((target) => ({
      project: project.id, target, rule: "HTTP 入口巡检", url: address + "/" + target, seconds: 86400, level: "关键",
    }));
    const cfg = { projects: [project], contacts: {值守甲: {}, 值守乙: {}, 只读成员: {}}, readers: [project.id], auditProjects: [project.id],
      keyMinutes: 15, urgentMinutes: 5, probes, routes: probes.map(({project, target, rule}) => ({project, target, rule})) };
    app = await workstation(dir, cfg, project.owner);
    const cases = async (target) => (await app.state()).incidents.filter((i) => i.target === target);
    const first = await waitFor(async () => (await cases("planned"))[0], "待上线入口首次异常");
    const review = (a, outcome, note = "") => ({id: a.id, outcome, note, revision: a.guide.reviewRevision});
    const markPlanned = review(first, "待上线", "发布计划确认尚未上线。");
    reader = await workstation(dir, cfg, "只读成员");
    assert.equal((await reader.request("reviewIncident", markPlanned)).code, 403);
    await reader.stop();
    reader = undefined;
    assert.equal((await app.request("reviewIncident", {...markPlanned, revision:"stale"})).code, 409);
    await app.act("reviewIncident", markPlanned);
    await app.act("reviewIncident", markPlanned);
    let [archived] = await cases("planned");
    assert.equal(archived.status, "已解除");
    assert.equal(archived.assignee, project.owner);
    assert.equal(archived.history.filter(h => h.title === "人工解除告警").length, 1);
    assert(!archived.notices.some(n => n.stage !== "关闭回执" && n.status === "排队中"));
    assert.equal(archived.notices.filter(n => n.stage === "关闭回执").length, 1);
    const noticeCount = archived.notices.length;
    assert.equal((await app.request("sendIncidentCard", {id:first.id, revision:archived.guide.revision})).code, 409);
    assert.equal((await app.request("recheckIncident", {id:first.id, revision:archived.guide.revision})).code, 409);
    await app.stop();
    app = await workstation(dir, cfg, project.owner);
    const inspect = () => app.act("inspect", {project: project.id});
    states.planned = 502;
    states.peer = 503;
    await inspect();
    [archived] = await cases("planned");
    assert.equal((await cases("planned")).length, 1);
    assert.equal(archived.notices.length, noticeCount);
    assert(!archived.review.resumedAt);
    const [peer] = await cases("peer");
    assert.equal(peer.status, "待接手");
    assert.equal((await app.request("reviewIncident", review(peer, "误报"))).code, 400);
    await app.act("reviewIncident", review(peer, "确认故障", "已核对线上失败。"));
    const [confirmed] = await cases("peer");
    assert.equal(confirmed.status, "处理中");
    assert.equal(confirmed.review.outcome, "确认故障");
    await app.act("reviewIncident", review(confirmed, "误报", "核实为测试环境返回。"));
    await inspect();
    assert.equal((await cases("peer")).length, 1);
    let [muted] = await cases("peer");
    const noticesBefore = muted.notices.length;
    assert(muted.review.mute.repeats >= 1);
    states.planned = 200;
    states.peer = 504;
    await inspect();
    [archived] = await cases("planned");
    assert.equal(archived.status, "已解除");
    assert(archived.review.resumedAt);
    assert.equal((await cases("peer")).length, 2);
    states.peer = 200;
    await inspect();
    assert.equal((await cases("peer"))[0].status, "已恢复");
    await app.stop();
    app = await workstation(dir, cfg, project.owner);
    states.peer = 503;
    await inspect();
    const afterRestart = await cases("peer");
    assert.equal(afterRestart.length, 2);
    muted = afterRestart.find((item) => item.id === peer.id);
    assert.equal(muted.status, "已解除");
    assert(!muted.review.resumedAt);
    assert(muted.review.mute.repeats >= 2);
    assert.equal(muted.notices.length, noticesBefore);
    const audit = (await app.state()).resources.find((r) => r.name === "手动关闭误报告警" && r.code === peer.id);
    assert(audit, "原单的关闭审计应对有审计权限的值守人可见");
    assert.equal(audit.owner, project.owner);
    assert(audit.fields.some(([, value]) => value.includes("核实为测试环境返回")));
    states.planned = 503;
    await inspect();
    const [fresh] = await cases("planned");
    assert.notEqual(fresh.id, first.id);
    assert.equal(fresh.status, "待接手");
    await app.act("reviewIncident", review(fresh, "待上线"));
    const [manual] = await cases("planned");
    const resume = {id: manual.id, reviewedAt: manual.review.at};
    await app.act("resumeIncidentAlerts", resume);
    await app.act("resumeIncidentAlerts", resume);
    const [enabled] = await cases("planned");
    assert.equal(enabled.history.filter(h => h.title === "重新启用告警").length, 1);
    await inspect();
    assert.equal((await cases("planned")).length, 3);
    await app.act("resumeIncidentAlerts", {id: muted.id, reviewedAt: muted.review.at});
    await inspect();
    assert.equal((await cases("peer")).length, 3);
    assert.equal((await cases("peer"))[0].status, "待接手");
    states.confirmed = 503;
    await inspect();
    const [fault] = await cases("confirmed");
    await app.act("reviewIncident", review(fault, "确认故障", "入口持续失败。"));
    const [reviewed] = await cases("confirmed");
    await app.act("closeIncident", {id:fault.id, revision:reviewed.guide.reviewRevision, note:"转交业务负责人处理。"});
    const [dismissed] = await cases("confirmed");
    assert.deepEqual(dismissed.review, reviewed.review);
    assert.equal(dismissed.manualClosure.note, "转交业务负责人处理。");
    assert.equal(dismissed.notices.filter(n=>n.stage==="关闭回执").length,1);
    await inspect();
    const [repeated,original] = await cases("confirmed");
    assert.equal(repeated.status,"待接手");
    assert.equal(original.id,fault.id);
    assert.equal(original.status,"已解除");
    return {detail: "关闭记录保留原因、人员和时间。经过恢复、其他故障及工作台重启，同类误报仅计数。新故障照常提醒，手动启用后可再次建单。待上线入口首次健康后自动启用。", evidence: [
      {label: "已解除原单", value: first.id}, {label: "上线后新告警", value: fresh.id},
      {label: "误报关闭记录", value: muted.id}, {label: "重复观测次数", value: String(muted.review.mute.repeats)},
    ]};
  } finally {
    await reader?.stop();
    await app?.stop();
    await close(service);
    await rm(dir, {recursive: true, force: true});
  }
}
