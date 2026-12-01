import {startNoticeClock} from "../server/rules.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeDemo } from "../server/fixtures.ts";
import {
  accept,
  applyResource,
  escalate,
  observe,
  verify,
} from "../server/rules.ts";
import {
  demoSignal,
  newApplication,
  setPolicy,
} from "../server/demo-actions.ts";
import {
  externalAck,
  recordReceipt,
  recordMetrics,
} from "../server/collector.ts";
import { reviewRun, runDueDemoPlans } from "../server/schedule.ts";
import { openStore } from "../server/db.ts";
import { emptyWorkspace } from "../src/domain/model.ts";
import { sendNotice } from "../server/channels.ts";

const now = Date.now(),
  minutes = { key: 15, urgent: 5 };
const project = {
  id: "shop",
  name: "测试项目",
  owner: "主值守",
  backup: "后备值守",
};
const config = {
  operator: "主值守",
  keyMinutes: 15,
  urgentMinutes: 5,
  projects: [project],
  contacts: {
    主值守: { userId: "oncall", phone: "test" },
    后备值守: { userId: "backup" },
  },
  routes: [],
};
const signal = (at, level = "关键", status = "异常") => ({
  eventId: String(at),
  project: project.id,
  target: "gateway",
  rule: "服务可用性",
  title: "网关探测",
  level,
  observedAt: at,
  status,
  detail: "测试探针观测",
});

test("持续故障合单，升级并行双渠道，后备接手后保留同一原单；复核后新故障独立", () => {
  const s = emptyWorkspace(now);
  const first = observe(s, "live", project, signal(now), minutes, now);
  const a = s.incidents[0],
    deadline = a.deadline;
  observe(s, "live", project, signal(now + 1000), minutes, now + 1000);
  assert.equal(a.count, 2);
  assert.equal(a.deadline, deadline);
  assert.equal(a.notices.length, 1);
  observe(s, "live", project, signal(now + 2000, "紧急"), minutes, now + 2000);
  assert.equal(s.incidents.length, 1);
  assert.deepEqual(
    a.notices.filter((n) => n.stage === "升级").map((n) => n.channel),
    ["企业微信", "语音电话"],
  );

  Object.assign(a.notices[0],{status:"接口受理"});startNoticeClock(a,a.notices[0],a.first);
  const due = a.deadline + 1;
  escalate(s, "live", due);
  escalate(s, "live", due + 1);
  assert.equal(a.notices.filter((n) => n.stage === "后备").length, 2);
  assert.throws(() =>
    externalAck(s, config, { id: a.id, memberId: "unknown" }, due),
  );
  externalAck(s, config, { id: a.id, memberId: "backup" }, due);
  assert.ok(
    a.notices
      .filter((n) => n.stage === "后备")
      .every((n) => n.status === "已取消"),
  );
  assert.equal(a.assignee, "后备值守");
  verify(s, a, a.assignee, due + 1);
  assert.equal(a.status, "处理中");
  observe(
    s,
    "live",
    project,
    signal(due + 50, "紧急", "恢复"),
    minutes,
    due + 50,
  );
  assert.equal(a.status, "已恢复");
  observe(s, "live", project, signal(due + 10, "紧急"), minutes, due + 60);
  assert.equal(s.incidents.length, 1);
  const fresh = observe(
    s,
    "live",
    project,
    signal(due + 70),
    minutes,
    due + 70,
  );
  assert.notEqual(first.id, fresh.id);
});
test("项目接手策略约束与单步修复均按当前记录核验", () => {
  const s = makeDemo(now);
  setPolicy(s, "commerce", 4, 2);
  assert.throws(() => setPolicy(s, "commerce", 18, 2));
  demoSignal(s, "commerce", "trade-svc-03", "紧急", "模拟失败", now);
  const a = s.incidents[0],
    deadline = a.deadline;
  assert.equal(deadline, now + 120000);
  assert.equal(a.repair.result, "执行失败");
  assert.equal(a.status, "待接手");
  demoSignal(s, "commerce", "trade-svc-03", "紧急", "再次失败", now + 500);
  assert.equal(a.history.filter((h) => h.title === "单步修复").length, 1);
  demoSignal(s, "commerce", "trade-svc-02", "关键", "恢复演练", now + 1000);
  assert.equal(s.incidents[0].status, "已恢复");
  assert.equal(s.incidents[0].repair.result, "成功并复验通过");
});
test("企微与语音只在各自接口受理后记入编号，送达与接听需独立回执", async () => {
  const env = {
    OPS_WECOM_CORP_ID: "test",
    OPS_WECOM_SECRET: "test",
    OPS_WECOM_AGENT_ID: "1",
    OPS_VOICE_KEY_ID: "test",
    OPS_VOICE_KEY_SECRET: "test",
    OPS_VOICE_TTS_CODE: "TTS_TEST",
  };
  const old = Object.fromEntries(
    Object.keys(env).map((k) => [k, process.env[k]]),
  );
  Object.assign(process.env, env);
  try {
    const s = emptyWorkspace(now);
    observe(s, "live", project, signal(now, "紧急"), minutes, now);
    const a = s.incidents[0];
    for (const n of a.notices) {
      const fake = async (url, options) => {
        const target = new URL(url);
        if (target.pathname.endsWith("gettoken"))
          return Response.json({
            errcode: 0,
            access_token: "test-token",
            expires_in: 7200,
          });
        if (target.hostname === "qyapi.weixin.qq.com") {
          assert.equal(JSON.parse(options.body).touser, "oncall");
          return Response.json({ errcode: 0, msgid: "msg-test" });
        }
        assert.equal(target.hostname, "dyvmsapi.aliyuncs.com");
        assert.equal(options.headers["x-acs-action"], "SingleCallByTts");
        return Response.json({ Code: "OK", CallId: "call-test" });
      };
      Object.assign(n, await sendNotice(a, n, config, fake));
      assert.equal(n.status, "接口受理");
      const final = n.channel === "企业微信" ? "已送达" : "已接听";
      assert.throws(() =>
        recordReceipt(
          s,
          { id: a.id, noticeId: n.id, providerId: "wrong", status: final },
          now + 2,
        ),
      );
      recordReceipt(
        s,
        { id: a.id, noticeId: n.id, providerId: n.providerId, status: final },
        now + 2,
      );
      assert.equal(n.status, final);
    }
  } finally {
    for (const [k, v] of Object.entries(old)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
test("清理或解绑时重新检查引用与保留入口；隔离恢复须批准并复验", () => {
  const s = makeDemo(now);
  const image = s.resources.find((r) => r.action === "复核清理候选");
  image.checks.image.running = 1;
  applyResource(s, image, "", now);
  assert.equal(image.status, "已跳过");
  const bind = s.resources.find((r) => r.action === "核对并解绑");
  s.resources.find(
    (r) => r.group === "域名绑定" && r.status === "保留",
  ).checks.binding.reachable = false;
  applyResource(s, bind, "", now);
  assert.equal(bind.status, "待核查");
  const cert = s.resources.find((r) => r.action === "核验已处理入口");
  applyResource(s, cert, "", now);
  assert.equal(cert.status, "全部生效");
  assert.equal(s.incidents.find((a) => a.id === cert.alertId).status, "已恢复");
  const backup = s.resources.find((r) => r.group === "整机备份");
  applyResource(s, backup, "", now);
  applyResource(s, backup, "拒绝", now + 100);
  assert.equal(backup.status, "已暂缓");
  applyResource(s, backup, "批准", now + 300);
  applyResource(s, backup, "", now + 3000);
  assert.equal(backup.status, "已复验");
  assert.equal(backup.fields.find(([k]) => k === "实际恢复用时")[1], "3 秒");
});
test("申请重提、部分核准、撤销与审计共用项目和申请编号", () => {
  const s = makeDemo(now);
  newApplication(s, "commerce", "申请人", "处置项目服务", "测试用途", now);
  const r = s.resources.find(
    (x) => x.module === "access" && x.name === "处置项目服务",
  );
  applyResource(s, r, "拒绝", now + 1);
  applyResource(s, r, "重新核对服务运行", now + 2);
  applyResource(s, r, "批准", now + 3, "仅查询");
  const grant = s.resources.find(
    (g) => g.group === "有效授权" && g.code === r.code,
  );
  assert.equal(grant.name, "查询项目服务");
  assert.equal(grant.project, r.project);
  applyResource(s, grant, "", now + 4);
  assert.equal(grant.status, "已撤销");
  assert.ok(
    s.resources.some((x) => x.name === "权限实际生效" && x.code === r.code),
  );
});
test("恢复调度仅补跑允许重复的已知缺失，未知任务需人工核实", () => {
  const s = makeDemo(now),
    missed = s.runs.find((r) => r.retrySafe),
    unknown = s.runs.find((r) => r.result === "结果未知");
  reviewRun(s, missed.id, "", now);
  assert.equal(s.runs[0].planned, missed.planned);
  assert.equal(missed.result, "未运行");
  assert.throws(() => reviewRun(s, missed.id, "", now));
  assert.throws(() => reviewRun(s, unknown.id, "", now));
  reviewRun(s, unknown.id, "已核对回执缺失", now);
  assert.equal(unknown.result, "结果未知");
  runDueDemoPlans(s, now + 900_000, 300_000);
  assert.ok(s.runs.some((r) => r.name === "巡检调度空档"));
});
test("采集去重、数据源隔离与 SQLite 重开后状态保持", () => {
  const file = join(
    mkdtempSync(join(tmpdir(), "yunxun-store-")),
    "state.sqlite",
  );
  const db = openStore(file);
  const edit = (s) =>
    recordMetrics(
      s,
      config,
      { project: "shop", observedAt: now, cpu: 10, mem: 30 },
      now,
    );
  db.change("live", edit, "src:event");
  db.change("live", () => assert.fail("不应重放"), "src:event");
  db.close();
  const reopened = openStore(file);
  assert.equal(reopened.load("live").series.shop.length, 1);
  assert.equal(reopened.load("demo").series.shop, undefined);
  reopened.close();
});
