import test from "node:test";
import assert from "node:assert/strict";
import { emptyWorkspace } from "../src/domain/model.ts";
import { risk } from "../server/cloud-cost.ts";
import { authority } from "../server/access.ts";
import { runOos } from "../server/oos-hook.ts";
import { voiceReceipt } from "../server/channels.ts";
import { decide, validateJobs } from "../server/operations.ts";

test("备份恢复必须取得有效的对象时间，切换后缺少业务回执时禁止重放", () => {
  const now = Date.now(), job = {kind: "data", affectedProjects: ["p"], rpoMinutes: 10, rtoMinutes: 10};
  const facts = {complete: true, affectedProjects: ["p"], pointAt: now - 1000, faultAt: 0, verifiedAt: 0};
  for (const invalid of [{pointAt: undefined}, {pointAt: null}, {faultAt: undefined}, {faultAt: -1},
    {faultAt: now + 1}, {verifiedAt: now + 1}, {pointAt: now + 1}]) {
    const plan = decide(job, {...facts, ...invalid}, now, false);
    assert.equal(plan.status, "待核查");
    assert.equal(plan.step, undefined);
    assert.equal(plan.protection, undefined);
  }
  assert.equal(decide(job, facts, now, false).protection.state, "current");
  assert.equal(decide(job, {...facts, pointAt: 0}, now, false).step, "backup");
  assert.equal(decide(job, {...facts, pointAt: now - 600001}, now, false).protection.state, "expired");
  assert.equal(decide(job, {...facts, faultAt: now - 50, isolatedOK: true, switched: true}, now, false).step, undefined);
});
const c = {
  projects: [{ id: "p", name: "测试", owner: "a", backup: "b" }],
  contacts: { a: {}, b: {} },
  operator: "a",
  keyMinutes: 15,
  urgentMinutes: 5,
  riskScopes: [
    {
      project: "p",
      target: "i",
      scopeType: "instance",
      intervalSeconds: 120,
      validSeconds: 900,
      windowDays: 7,
      owner: "a",
      backup: "b",
    },
  ],
  routes: [{ project: "p", target: "i", rule: "实例到期" }],
};
test("到期窗口边界、失效观测和按量实例分别核对", () => {
  const s = emptyWorkspace(),
    start = Date.now(),
    report = (at, d, extra = {}) =>
      risk(
        s,
        c,
        {
          project: "p",
          target: "i",
          rule: "实例到期",
          valid: true,
          observedAt: at,
          expiresAt: new Date(d).toISOString(),
          ...extra,
        },
        at,
      );
  assert.equal(report(start, start + 7 * 86400000 + 1).status, "正常");
  assert.equal(report(start + 1, start + 1 + 7 * 86400000).status, "临期");
  const id = s.incidents[0].id;
  assert.equal(report(start + 2, start + 2).status, "已到期");
  assert.equal(report(start + 3, start + 3, { valid: false }).status, "待核对");
  assert.equal(s.incidents.length, 1);
  assert.equal(
    report(start + 4, start + 4, { fixedTerm: false }).status,
    "无固定期限",
  );
  assert.equal(s.incidents[0].id, id);
  assert.equal(s.incidents[0].status, "已恢复");
});
test("个人限制优先、到期后恢复角色，资源操作与整机独立", () => {
  const s = emptyWorkspace(),
    role = {
      ...c,
      roleGrants: [
        { member: "a", project: "p", target: "svc", operation: "manage" },
      ],
    };
  s.resources.push({
    project: "p",
    time: 0,
    grant: {
      member: "a",
      target: "svc",
      operation: "manage",
      effect: "deny",
      expires: 20,
    },
  });
  assert.equal(authority(s, role, "a", "p", "svc", "manage", 10), "");
  assert.equal(
    authority(s, role, "a", "p", "svc", "manage", 20),
    "项目角色模板",
  );
  assert.equal(authority(s, role, "a", "p", "svc", "host"), "");
});
test("证书阈值次序、自动清理时段和共享整机保护范围在接入时校验", () => {
  const j = {
    project: "p",
    id: "j",
    name: "测试",
    endpoint: "http://127.0.0.1:29821/adapter",
    tokenEnv: "OPS_ADAPTER_LAB",
    minutes: 60,
  };
  assert.throws(() =>
    validateJobs(
      [{ ...j, kind: "certificate", renewDays: 3, handoffDays: 3 }],
      ["p"],
    ),
  );
  assert.throws(() =>
    validateJobs(
      [{ ...j, kind: "image", automatic: true, retainMinutes: 20 }],
      ["p"],
    ),
  );
  assert.throws(() =>
    validateJobs(
      [
        {
          ...j,
          kind: "machine",
          rpoMinutes: 15,
          rtoMinutes: 60,
          affectedProjects: ["q"],
        },
      ],
      ["p"],
    ),
  );
});
test("OOS 仅在指定账号和固定模板版本下启动，保留执行编号，拒绝越界入口", async () => {
  const b = {
    accountId: "100000000001",
    region: "cn-hangzhou",
    project: "p",
    resource: "cert",
    operations: {
      deploy: {
        template: "team-deploy-qa",
        version: "v3",
        parameters: { Instance: "i-demo" },
        entries: { A: { Entry: "gateway" } },
      },
    },
  };
  const creds = { id: "test", secret: "test" };
  let writes = 0;
  const request = async (raw, opt) => {
    const u = new URL(raw),
      act = opt.headers["x-acs-action"];
    assert(opt.headers.authorization.startsWith("ACS3-HMAC-SHA256"));
    if (act === "GetCallerIdentity")
      return Response.json({ AccountId: b.accountId });
    assert.equal(act, "StartExecution");
    assert.equal(u.searchParams.get("TemplateVersion"), "v3");
    assert.equal(JSON.parse(u.searchParams.get("Parameters")).Entry, "gateway");
    writes++;
    return Response.json({
      Execution: {
        Status: "Success",
        ExecutionId: "exec-qa",
        TemplateName: "team-deploy-qa",
        TemplateVersion: "v3",
      },
    });
  };
  const input = {
    project: "p",
    resource: "cert",
    operation: "deploy",
    target: "A",
    attemptId: "attempt01",
  };
  assert.equal((await runOos(b, input, creds, request)).executionId, "exec-qa");
  await assert.rejects(runOos(b, { ...input, target: "B" }, creds, request));
  await assert.rejects(
    runOos(b, input, creds, async () =>
      Response.json({ AccountId: "another" }),
    ),
  );
  assert.equal(writes, 1);
});
test("通话详情仅在通话结束且有有效时长后形成回执", async () => {
  for (const k of ["KEY_ID", "KEY_SECRET", "TTS_CODE"])
    process.env["OPS_VOICE_" + k] = "fixture";
  const n = {
    channel: "语音电话",
    at: Date.now(),
    providerId: "qa-call",
    status: "接口受理",
  };
  const run = (data) =>
    voiceReceipt(n, async (raw, opt) => {
      assert.equal(opt.headers["x-acs-action"], "QueryCallDetailByCallId");
      assert.equal(new URL(raw).searchParams.get("CallId"), "qa-call");
      return Response.json({ Code: "OK", Data: JSON.stringify(data) });
    });
  assert.equal(await run({ duration: 0, endDate: "" }), null);
  assert.equal(
    await run({ duration: 0, bEndTime: "2026-11-19 10:00:00" }),
    "未接听",
  );
  assert.equal(
    await run({ duration: 12, endDate: "2026-11-19 10:00:00" }),
    "已接听",
  );
});
