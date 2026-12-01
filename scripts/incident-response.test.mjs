import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { incidentGuide } from "../server/incident-guide.ts";
import { wecomIncidentCard } from "../server/channels.ts";
import { inboxText, personalAlerts, queueClosureReceipt, validClosure } from "../server/wecom-inbox.ts";
import { openStore } from "../server/db.ts";
import { TeamMembers, teamDirectory } from "../server/team-members.ts";
import { TeamIdentity } from "../server/team-identity.ts";
import { escalate, observe, queueNotices, resumeIncidentAlerts, reviewIncident, verify } from "../server/rules.ts";
import { close, listen } from "../server/lab/fixtures.mjs";
import { workstation, waitFor } from "../server/lab/governance.mjs";
import { verifyIncidentReview } from "../server/lab/alert-review.mjs";
import { emptyWorkspace } from "../src/domain/model.ts";
import { certificateNextStep, certificateActions } from "../src/domain/certificate-action.ts";
import { incidentEvidence, scopeEvidence, wecomReceipt } from "../src/domain/verification-evidence.ts";

const project = { id: "ops", name: "测试系统", owner: "甲", backup: "乙" };
const config = {
  projects: [project],
  contacts: { 甲: {}, 乙: {} },
  keyMinutes: 15,
  urgentMinutes: 5,
};
const input = (target, detail) => ({
  project: project.id,
  target,
  rule: "入口可用性",
  eventId: target + Date.now(),
  observedAt: Date.now(),
  level: "关键",
  title: "入口巡检",
  status: "异常",
  detail,
});
function issue(s, target, detail) {
  const event = input(target, detail);
  observe(s, "live", project, event, { key: 15, urgent: 5 }, event.observedAt);
  return s.incidents.find((a) => a.target === target);
}

test("待上线、误报和真实故障经过实际工作台入口核实，重启后继续按结论监控", verifyIncidentReview);

test("值守进程按企微绑定遵守个人开关，主责关闭后原有后备仍可收件",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"station-member-preference-")), messages=[];
  const provider=createServer(async(req,res)=>{
    const chunks=[];for await (const chunk of req) chunks.push(chunk);
    res.setHeader("Content-Type","application/json");
    if (req.url.includes("/cgi-bin/gettoken")) return res.end(JSON.stringify({errcode:0,access_token:"local-fixture",expires_in:3600}));
    if (req.url.includes("/cgi-bin/message/send")) {
      messages.push(JSON.parse(Buffer.concat(chunks).toString()));
      return res.end(JSON.stringify({errcode:0,msgid:"fixture-"+messages.length}));
    }
    res.writeHead(404);res.end();
  });
  const port=await listen(provider);
  const team=new TeamMembers(teamDirectory(dir)), identity=new TeamIdentity(team);
  const alice=identity.memberForVerifiedIdentity("fixture","test-primary");
  identity.memberForVerifiedIdentity("fixture","test-backup");
  identity.setNotifications(alice.login,false);
  const p={id:"duty",name:"值守测试",owner:"原主责",backup:"原后备"};
  const c={projects:[p],routes:[],contacts:{原主责:{userId:"test-primary"},原后备:{userId:"test-backup"}},keyMinutes:2,urgentMinutes:1};
  const store=openStore(join(dir,"workbench.sqlite"));
  const create=target=>store.change("live",s=>observe(s,"live",p,{eventId:target,project:p.id,target,rule:"可用性",title:target,
    level:"关键",observedAt:Date.now(),status:"异常",detail:"隔离观测"},{key:2,urgent:1}).id);
  const launch=()=>workstation(dir,c,p.owner,"",undefined,true,{url:"http://127.0.0.1:"+port,token:"fixture",aes:"fixture"});
  let app;
  t.after(async()=>{if(app) await app.stop();await close(provider);team.db.close();store.close();await rm(dir,{recursive:true,force:true});});
  const first=create("first");app=await launch();
  await waitFor(()=>store.load("live").incidents.find(a=>a.id===first)?.notices[0].status==="已取消","主责暂停回执");
  assert.equal(messages.length,0);
  assert.equal(store.load("live").incidents[0].awaitingDispatch,false);
  await app.stop();app=undefined;
  store.change("live",s=>{s.incidents[0].deadline=Date.now()-1;});
  identity.setNotifications(alice.login,true);
  const second=create("second");app=await launch();
  await waitFor(()=>messages.length===2,"主备独立收件");
  assert.ok(messages.some(m=>m.touser==="test-backup" && m.template_card.main_title.desc.includes(first)));
  assert.ok(messages.some(m=>m.touser==="test-primary" && m.template_card.main_title.desc.includes(second)));
});

test("企微个人清单按接手人和权限计数，紧急项优先并按页展示", () => {
  const s = emptyWorkspace(), now = Date.now();
  const active = Array.from({length: 6}, (_, i) => issue(s, "node-" + i, "采样异常"));
  active.forEach((a, i) => { a.last = now + i; });
  active[0].level = "紧急";
  active[1].status = "处理中"; active[1].assignee = "乙";
  active[2].escalated = true;
  const archived = issue(s, "archived", "历史观测");
  archived.status = "已解除";
  const mine = personalAlerts(s, config, "甲", now);
  assert.deepEqual(mine.map(a => a.target), ["node-0", "node-5", "node-4", "node-3", "node-2"]);
  const first = inboxText(mine, now, 1, true), second = inboxText(mine, now, 2, true);
  assert.match(first, /我的活动告警 5 条（待接手 5，处理中 0）/);
  assert.match(first, /回复「我的告警 2」/); assert(!first.includes("node-2"));
  assert.match(second, /5\. [^\n]*node-2/); assert(!second.includes("node-5"));
  assert.deepEqual(personalAlerts(s, config, "乙", now).map(a => a.target), ["node-2", "node-1"]);
  assert.match(inboxText(personalAlerts(s, config, "无权限成员", now), now), /我的活动告警 0 条/);
});

test("同一关闭记录只产生一份个人企微回执，受理不明时保留原发送记录", () => {
  const s = emptyWorkspace(), now = Date.now(), a = issue(s, "gateway", "重复异常");
  reviewIncident(s, a, "甲", "测试", now, "误报", "已确认重复监测", "v", "v");
  const n = queueClosureReceipt(a, config, now + 1);
  assert.equal(n.channel, "企业微信"); assert(validClosure(a, n));
  assert(!validClosure(a, {...n, person: "乙"}));
  assert(!validClosure(a, {...n, closure: {reviewedAt: now + 5}}));
  for (const status of ["接口受理", "待核对", "已送达", "发送中"]) {
    n.status = status;
    assert.equal(queueClosureReceipt(a, config, now + 2, true).status, status);
  }
  n.status = "失败";
  assert.equal(queueClosureReceipt(a, config, now + 3).status, "失败");
  assert.equal(queueClosureReceipt(a, config, now + 4, true).status, "排队中");
  assert.equal(a.notices.filter(x => x.stage === "关闭回执").length, 1);
});

test("手动解除保留原始观测，迟到和失效数据不能启用告警，配置变更触发新单", () => {
  const s = emptyWorkspace(), start = Date.now();
  const defaults = {key: 5, urgent: 1};
  const signal = (offset, fields) => observe(s, "live", project, {
    ...input("gateway", "TLS 证书已过期"), probeKey: "probe-1", observedAt: start + offset, ...fields,
  }, defaults, start + offset + 1);
  const first = signal(0, {});
  const a = s.incidents.find(x => x.id === first.id);
  reviewIncident(s, a, "甲", "测试", start + 5, "待上线", "", "version", "version", {key: "probe-1"});
  assert(a.notices.every(n => n.status === "已取消"));
  queueNotices(a, "live", "升级", "甲", start + 6);
  escalate(s, "live", start + 600000);
  verify(s, a, "甲", start + 6);
  signal(3, {status:"恢复"});
  signal(7, {status:"恢复", validUntil:start + 6});
  signal(10, {status:"待核实"});
  signal(8, {status:"恢复"});
  assert.equal(a.review.resumedAt, undefined);
  assert.equal(a.status, "已解除");
  assert.equal(a.observations.length, 1);
  assert.equal(a.notices.length, 1);
  assert.equal(incidentEvidence(a).at(-1).state, "已解除 · 待上线");
  assert.notEqual(signal(11, {probeKey:"new-probe"}).id, a.id);
  assert.equal(a.review.resumeReason, "监控来源或入口配置发生变化。");
});

test("误报只压住同一对象同一规则的重复异常，紧急升级和不同项目或规则继续告警", () => {
  const s = emptyWorkspace(), start = Date.now(), defaults = {key: 5, urgent: 1};
  const fire = (offset, p = project, fields = {}) => observe(s, "live", p, {
    ...input("node", "容器异常"), project:p.id, observedAt:start + offset, ...fields,
  }, defaults, start + offset);
  const out = fire(0), a = s.incidents[0];
  assert.throws(() => reviewIncident(s, a, "甲", "测试", start + 1, "待上线", "", "v", "v"), /业务入口/);
  reviewIncident(s, a, "甲", "测试", start + 1, "误报", "观测属于预发布环境", "v", "v");
  assert.equal(fire(3).id, out.id);
  assert.notEqual(fire(4, {...project, id:"other"}).id, out.id);
  assert.notEqual(fire(5, project, {rule:"另一规则"}).id, out.id);
  assert.notEqual(fire(6, project, {level:"紧急"}).id, out.id);
  assert.equal(a.status, "已解除");
  assert(!a.review.resumedAt);
  assert.equal(a.review.mute.repeats, 1);
});

test("手动关闭的误报跨恢复、其他故障和重试持续生效，忽略浮动读数，手动启用后再次告警", () => {
  const s = emptyWorkspace(), start = Date.now(), defaults = {key: 5, urgent: 1};
  const cpu = (n) => "CPU 使用率 " + n + "%，关键 / 紧急阈值 75% / 95%";
  const emit = (t, detail, status = "异常") => observe(s, "live", project, {
    ...input("node", detail), observedAt:start + t, status,
  }, defaults, start + t);
  const muted = emit(0, cpu(81)).id, a = s.incidents[0];
  const revision = incidentGuide(a, config, []).reviewRevision;
  emit(1, cpu(82.5));
  assert.equal(incidentGuide(a, config, []).reviewRevision, revision);
  reviewIncident(s, a, "甲", "测试", start + 2, "误报", "性能测试窗口的预期负载", revision, revision);
  const sent = a.notices.length;
  emit(3, cpu(20), "恢复");
  assert.equal(emit(4, cpu(83)).id, muted);
  emit(4, cpu(83));
  const second = emit(5, "磁盘读写错误").id;
  assert.notEqual(second, muted);
  assert.equal(emit(6, cpu(84)).id, muted);
  assert.equal(s.incidents[0].id, second);
  assert.equal(s.incidents[0].count, 1);
  emit(7, "已实测正常", "恢复");
  assert.equal(s.incidents[0].status, "已恢复");
  assert.equal(emit(8, cpu(85)).id, muted);
  assert.equal(a.review.mute.repeats, 3);
  assert.equal(a.review.mute.lastMatchAt, start + 8);
  assert.equal(a.notices.length, sent);
  assert.equal(a.history.filter(h => h.title === "手动关闭误报告警").length, 1);
  const audit = s.resources.find(r => r.name === "手动关闭误报告警");
  assert.equal(audit.owner, "甲");
  assert.equal(audit.time, start + 2);
  assert(audit.fields.some(([,v]) => v.includes("性能测试窗口的预期负载")));
  resumeIncidentAlerts(s, a, "甲", "手动重新启用。", start + 9);
  assert.notEqual(emit(10, cpu(83)).id, muted);
});

test("旧证书告警可以手动关闭，其他探针及新证书的真实错误继续提醒", () => {
  const s = emptyWorkspace(), start = Date.now();
  const emit = (t, probeKey, certificateFingerprint) => observe(s, "live", project, {
    ...input("gateway", "HTTPS 入口的 TLS 证书已过期，连接未通过验证。"),
    observedAt:start + t, probeKey, certificateFingerprint,
  }, {key: 5, urgent:1}, start + t);
  const one = emit(1, "probe", "leaf-A").id, a = s.incidents[0];
  delete a.observations[0].faultKey;
  delete a.observations[0].probeKey;
  reviewIncident(s, a, "甲", "测试", start + 2, "误报", "已核对是待上线域名", "v", "v", {key:"probe",certificate:"leaf-A"});
  assert.equal(emit(3, "probe", "leaf-A").id, one);
  assert.notEqual(emit(4, "new-probe", "leaf-A").id, one);
  assert.notEqual(emit(5, "probe", "leaf-B").id, one);
  assert.equal(emit(6, "probe", "leaf-A").id, one);
  assert.equal(a.review.mute.repeats, 2);
});

test("历史暂时解除的误报沿用原先的重新启用条件", () => {
  const s = emptyWorkspace(), start = Date.now();
  const emit = (t, status) => observe(s, "live", project, {
    ...input("legacy", status === "恢复" ? "已恢复" : "HTTP 503"), observedAt: start + t, status,
  }, {key: 5, urgent: 1}, start + t);
  const original = emit(0, "异常").id, a = s.incidents[0];
  a.status = "已解除";
  a.review = {outcome: "误报", note: "历史测试", actor: "甲", at: start + 1, revision: "旧版"};
  assert.equal(emit(2, "异常").id, original);
  emit(3, "恢复");
  assert(a.review.resumedAt);
  assert.notEqual(emit(4, "异常").id, original);
});

test("真实链路按告警和项目归集，渠道就绪、受理和客户端确认各自取证", () => {
  const data = emptyWorkspace();
  data.projects = [project, { ...project, id: "peer" }];
  const a = issue(data, "gateway", "HTTP 503");
  const n = a.notices[0];
  n.status = "接口受理";
  assert.equal(wecomReceipt(a).accepted, undefined);
  n.providerId = "fixture-msg";
  assert.equal(wecomReceipt(a).client, undefined);
  assert.equal(incidentEvidence(a)[2].state, "接口受理");
  n.detail = "已在本人桌面企微核对卡片。";
  assert.equal(incidentEvidence(a)[2].state, "客户端已核实");
  assert.equal(wecomReceipt(a, "另一人").client, undefined);
  a.status = "已恢复";
  assert.equal(incidentEvidence(a).at(-1).state, "待核对关单依据");
  a.history.push({ at: a.last + 1, title: "复查通过", detail: "已核验" });
  a.observations.push({ at: a.last + 1, status: "恢复", detail: "HTTP 200", source: "复测" });
  assert.equal(incidentEvidence(a).at(-1).state, "已验证关单");

  data.resources.push({ project: "peer", group: "容器清单", module: "images", status: "运行中" });
  const live = { mode: "live", data, station: { personalWecom: { ready: true } } };
  assert.match(scopeEvidence(live, "peer").find((r) => r.view === "images").detail, /1 个容器/);
  assert.match(scopeEvidence(live, project.id).find((r) => r.view === "images").detail, /0 个容器/);
  assert.deepEqual(scopeEvidence(live, "不可见项目"), []);
  assert.deepEqual(scopeEvidence({ ...live, mode: "demo" }, ""), []);
});

test("处置卡定位同一事件，证书诊断只使用当次收件人可见的证据", () => {
  const s = emptyWorkspace(),
    target = "status.example.org";
  const a = issue(s, target, "HTTPS 入口的 TLS 证书已过期，连接未通过验证。");
  const c = {
    ...config,
    probes: [
      {
        project: project.id,
        target,
        rule: a.rule,
        url: "https://" + target + "/health",
        expectedStatus: 204,
      },
    ],
  };
  const resource = {
    module: "domains",
    project: project.id,
    id:
      "domain-cert/" +
      JSON.stringify([project.id, target, "https://" + target]),
    time: Date.now(),
    status: "已过期",
    fields: [
      ["域名与证书匹配", "不匹配"],
      ["到期时间（北京时间）", "2026-10-18 09:59:46"],
    ],
  };
  a.guide = incidentGuide(a, c, [resource]);
  const card = wecomIncidentCard(a, a.notices[0], c);
  assert.equal(card.card_action.url, card.jump_list[0].url);
  assert.match(card.jump_list[0].title, /值守 Mac/);
  assert.match(card.sub_title_text, /当前可在企微读方案/);
  assert.doesNotMatch(card.sub_title_text, /手机可回复/);
  assert(wecomIncidentCard(a, a.notices[0], c, true).sub_title_text.includes("接手 " + a.id));
  const hosted = wecomIncidentCard(a, a.notices[0], {
    ...c,
    workbenchOrigin: "https://ops.example.org",
  });
  assert.equal(
    new URL(hosted.card_action.url).origin,
    "https://ops.example.org",
  );
  assert.doesNotMatch(hosted.sub_title_text, /值守 Mac/);
  assert.equal(new URL(card.card_action.url).pathname, "/alert/ops/" + a.id);
  assert.match(card.main_title.title, /已过期且域名不匹配/);
  assert.match(card.quote_area.quote_text, /2026-10-18/);
  assert.match(card.sub_title_text, /1\. .*绑定/);
  assert.match(a.guide.recovery, /HTTP 204/);
  assert.equal(a.guide.manualCertificate, true);
  assert.equal(certificateNextStep(a).kind, "manual");
  assert.match(card.sub_title_text, /先核实这是已上线站点.*人工换证/);
  assert.match(card.sub_title_text, /3\. .*完成后复测/);
  assert.equal(
    a.guide.revision,
    incidentGuide(a, c, [{ ...resource, time: resource.time + 1000 }]).revision,
  );
  assert.doesNotMatch(incidentGuide(a, c, []).cause, /不匹配|2026-10-18/);
  a.observations.at(-1).detail = "TLS 握手失败";
  const generic = incidentGuide(a, c, []);
  assert.equal(certificateNextStep(a, generic), undefined);
  assert.match(generic.strategy, /信任设置/);
  a.observations.at(-1).detail = "HTTP 503，预期 HTTP 204";
  const newer = incidentGuide(a, c, [resource]);
  assert.match(newer.headline, /503/);
  assert.equal(newer.manualCertificate, undefined);
  assert.notEqual(newer.revision, a.guide.revision);
});

test("证书处置按接手、登记、已有任务和收件人权限提示下一步", () => {
  const a = issue(emptyWorkspace(), "gateway", "TLS 证书已过期");
  const c = { ...config, probes: [{project: project.id, target: a.target, rule: a.rule, url: "https://status.example.org/"}] };
  a.guide = incidentGuide(a, c, []);
  const action = (person) => wecomIncidentCard(a, {person, stage: "处置更新"}, c, true).sub_title_text;
  a.status = "处理中";
  a.assignee = "甲";
  assert.match(action("甲"), /先核实这是已上线站点.*人工换证/);
  assert.match(action("乙"), /查最新进度/);
  a.manualPlan = { actor: "甲", at: Date.now(), revision: a.guide.revision };
  assert.equal(certificateNextStep(a).kind, "registered");
  assert.match(action("甲"), /已登记人工换证[\s\S]*部署完成后复测/);
  a.manualPlan.revision = "已过时的方案";
  assert.equal(certificateNextStep(a).kind, "manual");
  c.jobs = [{id: "gateway-cert", kind: "certificate", project: project.id, domain: "status.example.org"}];
  a.guide = incidentGuide(a, c, [{id: "job/ops/gateway-cert", execution: {}, action: "核对任务"}]);
  assert.equal(certificateNextStep(a).kind, "job");
  assert.match(action("甲"), /换证任务/);
  assert.doesNotMatch(action("甲"), /登记人工换证/);
  a.canOperate = false;
  a.status = "待接手";
  const viewer = wecomIncidentCard(a, {person: "甲", stage: "首发"}, c, true);
  assert.match(viewer.jump_list[0].title, /查看进度/);
  assert.doesNotMatch(viewer.sub_title_text, /手机可回复|先接手/);
  a.status = "已恢复";
  assert.equal(certificateNextStep(a), undefined);
});

test("未确认上线的域名收到不匹配的证书，先核对同一项目的绑定，保留待上线分支", () => {
  const target = "planned.example.org";
  const a = issue(emptyWorkspace(), target, "TLS 证书已过期");
  const c = { ...config, probes: [{project: project.id, target, rule: a.rule, url: "https://" + target}] };
  const binding = {module: "domains", project: project.id, id: "domain-name/" + JSON.stringify([project.id, target]),
    status: "已登记入口", fields: [["目标绑定", "已盘点主机未见同名 Nginx 配置"]]};
  const cert = {module: "domains", project: project.id, id: "domain-cert/" + JSON.stringify([project.id, target, "https://" + target]),
    status: "已过期", fields: [["域名与证书匹配", "不匹配"], ["主机证书比对", "与 serving.example.org 的本机监听证书指纹相同"]]};
  a.guide = incidentGuide(a, c, [binding, cert]);
  assert.equal(a.guide.reviewDomainBinding, binding.id);
  assert.equal(a.guide.manualCertificate, undefined);
  assert.equal(certificateNextStep(a).kind, "binding");
  const card = wecomIncidentCard(a, a.notices[0], c);
  assert.match(card.main_title.title, /站点绑定待核对/);
  assert.match(card.sub_title_text.split("\n")[0], /确认域名是否已上线.*选「待上线」/);
  assert.match(card.quote_area.quote_text, /serving\.example\.org/);
  assert.match(card.sub_title_text, /上线时.*同名站点.*再复测/);
  assert(!card.sub_title_text.includes(certificateActions.manual));
  assert.equal(incidentGuide(a, c, [cert]).reviewDomainBinding, undefined);
  assert.doesNotMatch(incidentGuide(a, c, [binding]).cause, /serving\.example\.org/);
  const deployed = incidentGuide(a, c, [{...binding, status: "主机已配置"}, cert]);
  assert.equal(deployed.reviewDomainBinding, undefined);
  assert.equal(deployed.manualCertificate, true);
});

test("企微深链只读，接手和确认后仅复测本告警，继承的修复接口不会被调用", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yunxun-alert-action-"));
  let healthy = true,
    repairCalls = 0,
    targetCalls = 0,
    peerCalls = 0;
  const fixture = createServer((req, res) => {
    if (req.url === "/repair") repairCalls++;
    if (req.url === "/target") targetCalls++;
    if (req.url === "/peer") peerCalls++;
    res.writeHead(req.url === "/target" && !healthy ? 503 : 200);
    res.end("sample");
  });
  const base = "http://127.0.0.1:" + (await listen(fixture));
  const probes = ["target", "peer"].map((target) => ({
    project: project.id,
    target,
    rule: "入口可用性",
    url: base + "/" + target,
    seconds: 86400,
    level: "关键",
    ...(target === "target" && {
      repair: { url: base + "/repair", tokenEnv: "OPS_ADAPTER_GOV" },
    }),
  }));
  let app, db;
  try {
    app = await workstation(
      dir,
      {
        ...config,
        probes,
        routes: probes.map(({ project, target, rule }) => ({
          project,
          target,
          rule,
        })),
      },
      "甲",
      randomBytes(24).toString("hex"),
    );
    await waitFor(
      async () =>
        (await app.state()).runs.filter((r) => r.name === "项目服务巡检")
          .length >= 2,
      "两项初始探测",
    );
    healthy = false;
    db = openStore(join(dir, "workbench.sqlite"));
    const id = db.change(
      "live",
      (s) => issue(s, "target", "HTTP 503，预期 HTTP 200").id,
    );
    const entry = app.origin + "/alert/" + project.id + "/" + id;
    const get = await fetch(entry, { redirect: "manual" });
    assert.equal(get.status, 302);
    assert.deepEqual(
      Object.fromEntries(
        new URLSearchParams(get.headers.get("location").split("#")[1]),
      ),
      { view: "alerts", project: project.id, id, mode: "live" },
    );
    assert.equal(
      (await fetch(app.origin + "/alert/wrong/" + id, { redirect: "manual" }))
        .status,
      404,
    );
    const current = async () =>
      (await app.state()).incidents.find((a) => a.id === id);
    const a = await current(),
      revision = a.guide.revision;
    assert.equal(a.status, "待接手");
    assert.equal(
      (await app.request("recheckIncident", { id, revision })).code,
      409,
    );
    await app.act("claim", { id });
    const was = [targetCalls, peerCalls, repairCalls];
    assert.equal(
      (await app.request("recheckIncident", { id, revision: "stale" })).code,
      409,
    );
    await app.act("recheckIncident", { id, revision });
    assert.deepEqual(
      [targetCalls, peerCalls, repairCalls],
      [was[0] + 1, was[1], 0],
    );
    assert.equal((await current()).status, "处理中");
    assert.equal((await current()).observations.at(-1).source, "甲 · 定向复测");
    await app.act("sendIncidentCard", { id, revision });
    await app.act("sendIncidentCard", { id, revision });
    assert.equal(
      (await current()).notices.filter((n) => n.stage === "处置更新").length,
      1,
    );
    healthy = true;
    await app.act("recheckIncident", { id, revision });
    assert.equal((await current()).status, "已恢复");
    assert.equal(
      (await app.request("recheckIncident", { id, revision })).code,
      409,
    );
    assert.equal(repairCalls, 0);
  } finally {
    db?.close();
    await app?.stop();
    await close(fixture);
    await rm(dir, { recursive: true, force: true });
  }
});

test("人工换证只有接手人确认后登记，重复提交不会新增任务或标记恢复", async () => {
  const dir = await mkdtemp(join(tmpdir(), "yunxun-cert-plan-"));
  const fixture = createServer((_req, res) => res.end("local fixture"));
  const port = await listen(fixture);
  const target = "test-entry";
  const p = {
    project: project.id,
    target,
    rule: "入口可用性",
    url: "https://127.0.0.1:" + port + "/",
    seconds: 86400,
    level: "关键",
  };
  let app, db;
  try {
    app = await workstation(
      dir,
      {
        ...config,
        probes: [p],
        routes: [{ project: project.id, target, rule: p.rule }],
      },
      "甲",
    );
    await waitFor(
      async () => (await app.state()).runs.length > 0,
      "初始入口探测",
    );
    db = openStore(join(dir, "workbench.sqlite"));
    const id = db.change("live", (s) => issue(s, target, "TLS 证书已过期").id);
    const current = async () =>
      (await app.state()).incidents.find((a) => a.id === id);
    const { guide } = await current();
    assert.equal(guide.manualCertificate, true);
    const args = { id, revision: guide.revision };
    assert.equal((await app.request("adoptCertificatePlan", args)).code, 409);
    await app.act("claim", { id });
    db.change("live", (s) => {
      const alert = s.incidents.find((item) => item.id === id);
      queueNotices(alert, "live", "处置更新", "甲", Date.now(), "企业微信", guide.revision);
      Object.assign(alert.notices.at(-1), {status: "接口受理", providerId: "isolated-legacy"});
    });
    const updates = async () => (await current()).notices.filter((n) => n.stage === "处置更新");
    await app.act("sendIncidentCard", args);
    await app.act("sendIncidentCard", args);
    assert.equal((await updates()).length, 2);
    db.change("live", (s) => {
      const last = s.incidents.find((item) => item.id === id).notices.at(-1);
      Object.assign(last, {status: "接口受理", providerId: "isolated-before-adoption"});
    });
    assert.equal(
      (await app.request("adoptCertificatePlan", { id, revision: "stale" }))
        .code,
      409,
    );
    await app.act("adoptCertificatePlan", args);
    await app.act("adoptCertificatePlan", args);
    const a = await current();
    assert.equal(a.status, "处理中");
    assert.equal(a.manualPlan.actor, "甲");
    assert.equal(
      a.history.filter((h) => h.title === "采用人工换证方案").length,
      1,
    );
    assert.equal(a.repair, undefined);
    await app.act("sendIncidentCard", args);
    await app.act("sendIncidentCard", args);
    assert.equal((await updates()).length, 3);
  } finally {
    db?.close();
    await app?.stop();
    await close(fixture);
    await rm(dir, { recursive: true, force: true });
  }
});
