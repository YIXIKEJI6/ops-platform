import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { emptyWorkspace } from "../../src/domain/model.ts";
import { workstation } from "./governance.mjs";
import { listen, close } from "./fixtures.mjs";
import { openStore } from "../db.ts";
import { saveBill } from "../cloud-cost.ts";
import { authority } from "../access.ts";
import { audit, escalate, startNoticeClock } from "../rules.ts";
import { decide, validateJobs, inWindow } from "../operations.ts";
import { checkWatch } from "../watchdog.ts";
import { probe } from "../probes.ts";
import { discoverImages } from "../image-inventory.ts";
import { readConfig } from "../config.ts";
import { pollRiskScopes } from "../risk-schedule.ts";
import { risk } from "../cloud-risk.ts";
import { getScope, scopeKey } from "../risk-scopes.ts";

const proof = (detail, items) => ({
  detail,
  evidence: Object.entries(items).map(([label, value]) => ({
    label,
    value: String(value),
  })),
});
const base = {
  keyMinutes: 15,
  urgentMinutes: 5,
  operator: "管理员",
  administrators: ["管理员"],
  projects: [
    { id: "a", name: "项目甲", owner: "甲主责", backup: "甲后备" },
    { id: "b", name: "项目乙", owner: "乙主责", backup: "乙后备" },
  ],
  contacts: Object.fromEntries(
    [
      "管理员",
      "甲主责",
      "甲后备",
      "乙主责",
      "乙后备",
      "审计员",
      "仓库成员",
      "告警收件人",
      "调离成员",
    ].map((s) => [s, {}]),
  ),
  routes: [],
};
const service = (project, target) => ({ project, target, rule: "服务可用性" });
const roundTrip = async (w, token, kind, input) => {
  const res = await fetch(w.origin + "/api/collector/" + kind, {
    method: "POST",
    headers: {
      authorization: "Bearer " + token,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      observedAt: Date.now(),
      eventId: randomUUID(),
      ...input,
    }),
  });
  return { code: res.status, ...(await res.json()) };
};

export async function verifyAccessAndCosts() {
  const dir = await mkdtemp(join(tmpdir(), "yx-access-")),
    token = randomBytes(32).toString("hex"),
    services = [];
  const c = {
    ...base,
    accountBilling: true,
    routes: [service("a", "svc-a"), service("b", "svc-b")],
    ecs: [
      { project: "a", region: "cn-hangzhou", instances: ["i-aa", "i-shared"] },
      { project: "b", region: "cn-hangzhou", instances: ["i-bb", "i-shared"] },
    ],
    roleGrants: [
      { project: "a", member: "审计员", target: "*", operation: "audit" },
      { project: "b", member: "审计员", target: "*", operation: "audit" },
    ],
    handover: [
      {
        project: "a",
        name: "MinIO",
        url: "https://storage.example.invalid/",
        bucket: "assets-qa",
        region: "cn-hangzhou",
        password: "private-fixture-ignored",
      },
    ],
  };
  const launch = async (name, config = c) => {
    const w = await workstation(dir, config, name, token);
    services.push(w);
    return w;
  };
  const store = openStore(join(dir, "workbench.sqlite"));
  try {
    const admin = await launch("管理员"),
      applicant = await launch("仓库成员"),
      owner = await launch("甲主责"),
      peer = await launch("乙主责"),
      aud = await launch("审计员"),
      recipient = await launch("告警收件人");
    for (const w of [applicant, recipient]) {
      assert.equal((await w.state()).projects.length, 0);
      assert.equal(
        (await w.state()).resources.filter(
          (r) => r.group === "项目交接" || r.group === "项目服务",
        ).length,
        0,
      );
    }
    const submit = async (w, op, target) => {
      await w.act("request", {
        project: "a",
        target,
        operation: op,
        purpose: "核查隔离服务",
      });
      return (await w.state()).resources.find(
        (r) => r.application?.target === target && r.status === "待审批",
      ).id;
    };
    const id = await submit(applicant, "处置项目服务", "svc-a");
    const denied = await submit(applicant, "查询项目服务", "revise-scope");
    assert.equal(
      (await applicant.state()).resources.some(
        (r) => r.code === "svc-a" && r.module === "resources",
      ),
      false,
    );
    const answer = (w, id, choice, extra = {}) =>
      w.act("resource", { id, expected: "审批申请", choice, ...extra });
    await answer(admin, id, "批准", { scope: "仅查询" });
    assert(
      (await applicant.state()).resources.some(
        (r) => r.code === "svc-a" && r.module === "resources",
      ),
    );
    assert(
      !authority(store.load("live"), c, "仓库成员", "a", "svc-a", "operate"),
    );
    await answer(admin, denied, "拒绝", {
      reason: "须缩小到实际核对的服务范围",
    });
    assert(
      !authority(
        store.load("live"),
        c,
        "仓库成员",
        "a",
        "revise-scope",
        "view",
      ),
    );
    await applicant.act("resource", {
      id: denied,
      expected: "修订并重提",
      choice: "改为核查项目审计",
      target: "a",
      operation: "查阅项目审计",
    });
    await answer(admin, denied, "批准");
    const history = (await applicant.state()).resources.find(
      (r) => r.id === denied,
    ).history;
    assert.deepEqual(
      history.map((h) => h.title),
      ["提交申请", "拒绝申请", "修订申请", "批准且生效"],
    );
    assert(
      history[0].detail.includes("revise-scope") &&
        history[1].detail.includes("缩小") &&
        history[2].detail.includes("项目审计"),
    );
    const former = await launch("调离成员"),
      gone = await submit(former, "查询项目服务", "svc-a");
    const contacts = { ...c.contacts };
    delete contacts["调离成员"];
    const nextAdmin = await launch("管理员", { ...c, contacts });
    await answer(nextAdmin, gone, "批准");
    const failed = (await former.state()).resources.find((r) => r.id === gone);
    assert.equal(failed.status, "生效失败");
    assert(!authority(store.load("live"), c, "调离成员", "a", "svc-a", "view"));
    const amounts = [
      ["i-aa", 40],
      ["i-bb", 30],
      ["i-shared", 20],
      ["i-unassigned", 10],
    ].map(([instance, amount], i) => ({
      id: "qa-bill-" + i,
      instance,
      amount,
      product: "ECS",
      currency: "CNY",
    }));
    const fixtureToken = randomBytes(16).toString("hex");
    store.change("live", (s) => {
      saveBill(s, c, "2026-10", [...amounts, amounts[0]], Date.now());
      audit(
        s,
        "b",
        "交接凭据过滤样本",
        "svc-b",
        "乙主责",
        "token=" + fixtureToken,
        "项目授权",
      );
    });
    const grant = (operation, member) =>
      admin.act("directGrant", {
        project: "a",
        member,
        target: "a",
        operation,
        effect: "allow",
      });
    assert.equal(
      (await owner.state()).resources.some((r) => r.group === "项目账单"),
      false,
    );
    await grant("cost", "甲主责");
    await grant("audit", "甲主责");
    const all = (await admin.state()).resources,
      a = (await owner.state()).resources;
    assert.equal(
      all
        .filter((r) => r.group === "账号账单")
        .reduce((sum, r) => sum + r.amount, 0),
      100,
    );
    assert.equal(
      all
        .filter((r) => r.group === "实例账单")
        .reduce((sum, r) => sum + r.amount, 0),
      100,
    );
    assert.deepEqual(
      a.filter((r) => r.module === "costs").map((r) => r.amount),
      [40],
    );
    assert.deepEqual(
      all
        .filter(
          (r) =>
            r.group === "账号账单" && ["共享", "未归属"].includes(r.status),
        )
        .map((r) => r.amount),
      [20, 10],
    );
    const h = a.find((r) => r.group === "项目交接");
    assert(h);
    assert.deepEqual(Object.fromEntries(h.fields), {
      资源入口: "https://storage.example.invalid/",
      存储桶: "assets-qa",
      地域: "cn-hangzhou",
      可见范围: "项目授权",
    });
    await owner.act("recordRead", { id: h.id });
    assert.equal(
      (await recipient.request("recordRead", { id: h.id })).code,
      403,
    );
    const audits = async (w) =>
      (await w.state()).resources.filter((r) => r.module === "audit");
    assert((await audits(owner)).every((r) => r.project === "a"));
    assert.equal((await audits(peer)).length, 0);
    const log = await audits(aud);
    assert.deepEqual([...new Set(log.map((r) => r.project))].sort(), [
      "a",
      "b",
    ]);
    assert(!JSON.stringify(log).includes(fixtureToken));
    for (const name of ["批准申请", "权限生效", "授权生效失败"])
      assert(log.some((r) => r.name === name && r.owner === "管理员"));
    assert(log.some((r) => r.name === "查看项目交接" && r.owner === "甲主责"));
    assert((await audits(owner)).length > 0);
    return {
      access: proof(
        "已登记但无项目权限的成员按项目编号申请。仅批准查询后可见指定服务，处置仍受限。驳回后修改对象、动作和用途并重提；成员离开后审批保留生效失败原因。",
        {
          部分核准: id,
          修订记录: history.map((h) => h.title).join(" → "),
          生效失败: gone,
          无项目权限身份: "仅具仓库身份、仅接收通知",
        },
      ),
      finance: proof(
        "同一账期四笔去重明细合计 100 元。项目甲得到费用权后可见 40 元，共享和未归属分别列示。MinIO 交接仅返回获准字段，读取及授权来源可追溯。",
        {
          账号: "100 元",
          项目甲: "40 元",
          项目乙: "30 元",
          共享及未归属: "20 元 / 10 元",
          审计范围:
            "管理员与审计员跨两项目；获授负责人仅本项目，未获授负责人 0 条",
          交接记录: h.id,
        },
      ),
    };
  } finally {
    await Promise.allSettled(services.map((s) => s.stop()));
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

export async function verifyMonitoring() {
  const dir = await mkdtemp(join(tmpdir(), "yx-monitor-")),
    token = randomBytes(32).toString("hex"),
    svcs = [];
  const c = {
    ...base,
    routes: [
      service("a", "healthy"),
      service("a", "unknown"),
      service("b", "peer"),
      {
        project: "a",
        target: "disk",
        rule: "容量",
        threshold: { key: 80, urgent: 95, direction: "above", unit: "%" },
      },
      {
        project: "b",
        target: "disk-b",
        rule: "容量",
        threshold: { key: 85, urgent: 98, direction: "above", unit: "%" },
      },
    ],
    expectedServices: [
      { project: "a", target: "healthy", name: "主服务" },
      {
        project: "a",
        target: "offline",
        name: "待纳管服务",
        reason: "等待项目开放健康检查",
      },
    ],
  };
  const launch = async (who) => {
    const w = await workstation(dir, c, who, token);
    svcs.push(w);
    return w;
  };
  const store = openStore(join(dir, "workbench.sqlite"));
  let fallback = 0;
  const health = createServer((req, res) => {
    if (req.method === "POST") fallback++;
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        active: true,
        worker: Date.now(),
        channelIssue: true,
      }),
    );
  });
  try {
    const w = await launch("管理员"),
      owner = await launch("甲主责"),
      stranger = await launch("告警收件人");
    const unseen = (await owner.state()).resources.find(
      (r) => r.code === "offline",
    );
    assert.equal(unseen.status, "未接入");
    assert(unseen.fields.some((x) => x[1].includes("开放健康")));
    assert.equal(
      (await stranger.state()).resources.some((r) => r.code === "offline"),
      false,
    );
    await w.act("policy", { project: "a", key: 4, urgent: 2 });
    assert.equal((await stranger.state()).policy.overrides.a, undefined);
    const ingest = async (kind, v) => {
      const x = await roundTrip(w, token, kind, v);
      assert.equal(x.code, 200, x.message);
      return x;
    };
    for (const [target, status] of [
      ["healthy", "正常"],
      ["unknown", "无数据"],
    ])
      await ingest("service", {
        ...service("a", target),
        status,
        name: target,
        detail: "同一测试主机的独立服务结果",
      });
    const runs = (await owner.state()).runs;
    const unknown = runs.find((r) => r.target === "unknown");
    assert.equal(unknown.result, "结果未知");
    assert.equal(
      (
        await stranger.request("reviewRun", {
          id: unknown.id,
          choice: "检查日志",
        })
      ).code,
      403,
    );
    await owner.act("reviewRun", {
      id: unknown.id,
      choice: "已核对服务采样日志，等待下一次观测",
    });
    assert.equal(
      (await owner.request("reviewRun", { id: unknown.id, choice: "重复提交" }))
        .code,
      409,
    );
    const marked = (await owner.state()).runs.find((r) => r.id === unknown.id);
    assert.equal(marked.result, "结果未知");
    assert(marked.review.includes("甲主责"));
    const sample = (project, target, value, unit = "%") =>
      roundTrip(w, token, "observation", {
        project,
        target,
        rule: "容量",
        value,
        unit,
        title: "容量核查",
        detail: "隔离卷使用率",
      });
    assert.equal((await sample("a", "disk", 80, "GiB")).code, 400);
    await sample("a", "disk", 79);
    assert.equal((await owner.state()).incidents.length, 0);
    await sample("a", "disk", 80);
    await sample("b", "disk-b", 85);
    let a = (await w.state()).incidents.find((i) => i.target === "disk");
    const b = (await w.state()).incidents.find((i) => i.target === "disk-b");
    assert.equal(a.ackWindowMinutes, 4);
    assert.equal(b.ackWindowMinutes, 15);
    assert.deepEqual(
      a.notices.filter((n) => n.stage === "首发").map((n) => n.channel),
      ["企业微信"],
    );
    await delay(3);
    await sample("a", "disk", 95);
    a = (await w.state()).incidents.find((i) => i.target === "disk");
    assert.equal(a.level, "紧急");
    assert.equal(a.ackWindowMinutes, 2);
    assert.equal(a.notices.filter((n) => n.stage === "升级").length, 2);
    const shadow = emptyWorkspace();
    shadow.incidents = [a];
    assert(a.awaitingDispatch);
    const at = Date.now() + 9 * 60000;
    escalate(shadow, "live", at);
    assert(!a.escalated);
    const n = a.notices[0];
    n.status = "接口受理";
    startNoticeClock(a, n, at);
    assert.equal(a.deadline, at + 2 * 60000);
    escalate(shadow, "live", a.deadline - 1);
    assert(!a.escalated);
    escalate(shadow, "live", a.deadline);
    assert(a.escalated);
    const policy = { minutes: 1, expectedMs: 300000 };
    assert.equal((await stranger.request("watchLimit", policy)).code, 403);
    assert.equal((await w.request("watchLimit", { ...policy, minutes: 0 })).code, 400);
    await w.act("watchLimit", policy);
    assert.equal((await w.request("watchLimit", { ...policy, minutes: 2 })).code, 409);
    assert.equal((await fetch(w.origin + "/health").then((r) => r.json())).watchLimitMs, 60000);
    assert((await w.state()).resources.some((r) => r.name === "调整独立值守时限"));
    const port = await listen(health),
      url = "http://127.0.0.1:" + port;
    const intervals = [];
    for (const limit of [300000, 60000]) {
      const sub = join(dir, "watch-" + limit);
      const first = await checkWatch(sub, url, limit, url);
      assert.equal(first.status, "观察中");
      first.checks.find((c) => c.name === "告警投递").firstFailure = Date.now() - limit + 1000;
      await writeFile(
        join(sub, "watchdog.json"),
        JSON.stringify(first),
      );
      const found = await checkWatch(sub, url, limit, url);
      assert.equal(found.status, "异常");
      assert.equal(found.fallback, "独立通知入口已受理");
      assert(found.detectedAt - found.firstFailure <= limit);
      intervals.push(found.detectedAt - found.firstFailure);
    }
    assert.equal(fallback, 2);
    return proof(
      "预期清单标出未接入原因。正常与无数据服务分别保留结果；无权限人员无法查阅或核对。容量在 80% 触发、95% 原单升紧急，发出后按项目时限计时。独立进程规则另用两个时限的历史心跳样本核对。",
      {
        容量待办: a.id,
        关键时限: "项目甲 4 分钟，项目乙 15 分钟",
        紧急时限: "项目甲 2 分钟，受理后到点通知后备",
        人工核对: unknown.id,
        独立发现耗时样本: intervals.join(" / ") + " 毫秒",
        独立回环受理: fallback + " 次",
      },
    );
  } finally {
    await Promise.allSettled(svcs.map((s) => s.stop()));
    await close(health);
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

export async function verifyGovernanceBranches() {
  const dir = await mkdtemp(join(tmpdir(), "yx-governance-")),
    store = openStore(join(dir, "workbench.sqlite"));
  const token = randomBytes(32).toString("hex"),
    tokenEnv = "OPS_ADAPTER_ACCEPTANCE",
    prev = process.env[tokenEnv];
  process.env[tokenEnv] = token;
  const now = Date.now(),
    day = 86400000,
    fresh = "a".repeat(64),
    old = "b".repeat(64);
  const cert = {
    complete: true,
    expected: fresh,
    expiresAt: now + 3 * day,
    bindings: [
      { id: "A", observed: fresh },
      { id: "B", observed: old, safeRetry: true },
    ],
  };
  const binds = {
    complete: true,
    sourceKnown: true,
    configSource: "nginx-test",
    dependencies: 0,
    retired: true,
    lowRisk: true,
    targetState: "present",
    retained: [
      { id: "api", available: true },
      { id: "web", available: true },
    ],
  };
  const imageData = {
    complete: true,
    imageState: "present",
    digest: fresh,
    running: 0,
    deployments: 0,
    releasedAt: now - 600000,
    uniqueBytes: 128,
  };
  const objects = {
    cert,
    oldroute: structuredClone(binds),
    other: structuredClone(binds),
    img: imageData,
  };
  const writes = [];
  let failScan = false,
    breakAfter = false;
  const http = createServer(async (req, res) => {
    const chunks = [];
    for await (const b of req) chunks.push(b);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (req.headers.authorization !== "Bearer " + token) {
      res.writeHead(403).end();
      return;
    }
    const answer = (data) =>
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          project: "a",
          resource: body.resource,
          observedAt: Date.now(),
          ...data,
        }),
      );
    if (body.resource === "docker") {
      if (failScan) {
        res.writeHead(503).end();
        return;
      }
      answer({
        complete: true,
        items: [
          { ...imageData, tags: ["qa:candidate"], services: ["订单服务"] },
        ],
      });
      return;
    }
    const f = objects[body.resource];
    if (!f) {
      res.writeHead(404).end();
      return;
    }
    if (body.operation === "inspect") {
      answer(f);
      return;
    }
    writes.push([body.resource, body.operation, body.target]);
    if (body.operation === "deploy" && body.target === "B")
      cert.bindings[1].observed = fresh;
    if (body.operation === "unbind") {
      f.targetState = "absent";
      if (breakAfter) f.retained[0].available = false;
    }
    if (body.operation === "remove") imageData.imageState = "absent";
    answer({ accepted: true, attemptId: body.attemptId, reclaimedBytes: 128 });
  });
  try {
    const port = await listen(http),
      endpoint = "http://127.0.0.1:" + port + "/adapter",
      mk = (id, kind, extra = {}) => ({
        id,
        kind,
        project: "a",
        name: id,
        endpoint,
        tokenEnv,
        minutes: 5,
        automatic: true,
        ...extra,
      });
    const task = mk("cert", "certificate"),
      domain = mk("oldroute", "binding", { domain: "a.example.invalid" }),
      neighbor = { ...domain, id: "other" };
    const image = mk("img", "image", {
      retainMinutes: 1,
      window: [0, 23],
      imageHost: "docker",
    });
    const host = {
      id: "docker",
      project: "a",
      endpoint,
      tokenEnv,
      minutes: 1,
      retainMinutes: 1,
    };
    const c = {
      ...base,
      imageHosts: [host],
      jobs: [task, domain, neighbor, image],
    };
    const { runJob } = await import("../operations.ts");
    const execute = async (job, mode) => {
      await runJob(
        store,
        c,
        job,
        mode,
        mode === "auto" ? "后台治理调度器" : "管理员",
      );
      return store
        .load("live")
        .resources.find((r) => r.id === "job/a/" + job.id);
    };
    for (const [renew, handoff] of [
      [5, 3],
      [8, 4],
    ]) {
      const j = {
          ...task,
          ...(renew === 5 ? {} : { renewDays: renew, handoffDays: handoff }),
        },
        sample = {
          complete: true,
          expected: "",
          issueSafe: true,
          bindings: [{ id: "B", observed: old }],
        };
      assert.equal(
        decide(j, { ...sample, expiresAt: now + renew * day + 1 }, now, false)
          .status,
        "正常",
      );
      assert.equal(
        decide(j, { ...sample, expiresAt: now + renew * day }, now, false).step,
        "issue",
      );
      const at = decide(
        j,
        { ...sample, expiresAt: now + handoff * day },
        now,
        false,
      );
      assert.equal(at.status, "转人工");
      assert.match(at.detail, /签发尚未完成.*B/);
      assert.throws(() => validateJobs([{ ...j, handoffDays: renew }], ["a"]));
      assert.throws(() =>
        validateJobs([{ ...j, handoffDays: renew + 1 }], ["a"]),
      );
    }
    cert.bindings[1].observed = "";
    cert.expiresAt = now + 4 * day;
    const uncertain = await execute(task, "auto");
    assert.equal(uncertain.status, "部分生效");
    assert.equal(writes.length, 0);
    cert.expiresAt = now + 3 * day;
    cert.bindings[1].observed = old;
    const handed = await execute(task, "auto");
    assert.equal(handed.status, "转人工");
    const incident = store
      .load("live")
      .incidents.find((a) => a.id === handed.alertId);
    assert(
      incident.notices.some(
        (n) => n.person === "甲主责" && n.context?.includes("入口为 B"),
      ),
    );
    await execute(task, "auto");
    assert.equal(writes.length, 0);
    const deployed = await execute(task, "manual");
    assert.equal(deployed.status, "全部生效");
    assert.deepEqual(writes, [["cert", "deploy", "B"]]);
    cert.bindings = [];
    const empty = await execute(task, "inspect");
    assert.equal(empty.status, "已无有效绑定");
    assert(
      empty.history.some(
        (h) => h.title === "有效绑定变化" && h.detail.includes("A、B"),
      ),
    );
    assert.equal(
      decide(domain, { ...binds, sourceKnown: false }, now, true).step,
      undefined,
    );
    assert.equal(
      decide(domain, { ...binds, retired: false }, now, false).step,
      undefined,
    );
    assert.equal(
      decide(domain, { ...binds, retired: false }, now, true).step,
      "unbind",
    );
    assert.equal(
      decide(
        domain,
        { ...binds, retained: [], noAffectedServices: true },
        now,
        false,
      ).step,
      "unbind",
    );
    assert.equal(
      decide(
        domain,
        { ...binds, retained: [], noAffectedServices: false },
        now,
        false,
      ).step,
      undefined,
    );
    objects.oldroute.dependencies = 1;
    await execute(domain, "auto");
    assert.equal(writes.length, 1);
    objects.oldroute.dependencies = 0;
    breakAfter = true;
    const held = await execute(domain, "auto");
    assert(held.execution.held);
    const prior = writes.length;
    await execute(neighbor, "auto");
    assert.equal(writes.length, prior);
    objects.oldroute.retained[0].available = true;
    await execute(domain, "inspect");
    breakAfter = false;
    const done = await execute(neighbor, "auto");
    assert.equal(done.status, "已解绑并复验");
    for (const kind of ["data", "machine"]) {
      const j = mk("backup", kind, {
        rpoMinutes: 2,
        rtoMinutes: 3,
        affectedProjects: ["a", "b"],
      });
      const restore = {
        complete: true,
        affectedProjects: ["b", "a"],
        faultAt: now - 4 * 60000,
        pointAt: now - 6 * 60000,
        verifiedAt: now - 60000,
        isolatedOK: true,
        switched: true,
        businessOK: true,
      };
      assert.equal(decide(j, restore, now, false).status, "恢复验证通过");
      const late = { ...restore, verifiedAt: now };
      assert.equal(decide(j, late, now, false).status, "已恢复 · 目标超限");
    }
    await discoverImages(store, c, host);
    const rows = () => store.load("live").resources;
    const candidate = () => rows().find((r) => r.id.startsWith("discovered/")),
      coverage = () => rows().find((r) => r.group === "主机扫描");
    const priorRead = coverage().fields.find((x) => x[0] === "最近成功读取")[1];
    assert.equal(candidate().status, "可清理");
    failScan = true;
    await discoverImages(store, c, host);
    assert.equal(coverage().status, "扫描失败");
    assert(
      candidate().fields.some(([k, v]) => k === "预计释放" && v === "待核实"),
    );
    assert(
      candidate().fields.some(
        ([k, v]) => k === "上次成功 · 预计释放" && v === "128 B",
      ),
    );
    assert.equal(
      coverage().fields.find((x) => x[0] === "最近成功读取")[1],
      priorRead,
    );
    const retained = await execute(image, "auto");
    assert.equal(retained.status, "待核查");
    assert(!writes.some((x) => x[0] === "img"));
    failScan = false;
    await discoverImages(store, c, host);
    imageData.deployments = 1;
    const reread = await execute(image, "auto");
    assert.equal(reread.status, "在用保护");
    imageData.deployments = 0;
    imageData.releasedAt = Date.now();
    assert.equal((await execute(image, "auto")).status, "回滚保护中");
    imageData.deployments = null;
    assert.equal((await execute(image, "auto")).status, "待核查");
    imageData.deployments = 0;
    imageData.releasedAt = now - 600000;
    await discoverImages(store, c, host);
    const start = Date.UTC(2026, 0, 1, 0);
    assert(inWindow({ ...image, window: [8, 9] }, start));
    assert(!inWindow({ ...image, window: [8, 9] }, start + 3600000));
    const configFile = join(dir, "config.json");
    await writeFile(
      configFile,
      JSON.stringify({
        ...c,
        jobs: [
          image,
          { ...image },
          { ...image, id: "missing", retainMinutes: undefined },
          task,
        ],
      }),
    );
    const conf = readConfig(configFile);
    assert(
      conf.jobs.find((j) => j.id === "img").configurationIssue.includes("冲突"),
    );
    assert(conf.jobs.find((j) => j.id === "missing").configurationIssue);
    assert(!conf.jobs.find((j) => j.id === "cert").configurationIssue);
    const cleaned = await execute(image, "auto");
    assert.equal(cleaned.status, "已确认不存在");
    assert(cleaned.fields.some(([k, v]) => k === "实际释放" && v === "128 B"));
    return {
      cert: proof(
        "核对默认 5/3 天和调整后的 8/4 天边界。B 入口结果未知时保留原记录；到点向主责列出 B，自动操作停止。人工仅部署 B，实测指纹匹配才关单。解绑所有入口后可查清单变更。",
        {
          交接待办: incident.id,
          待处理入口: "B",
          部署目标: writes.filter((w) => w[0] === "cert").map((w) => w[2]),
          结束原因: empty.status,
        },
      ),
      domain: proof(
        "新依赖、来源不明会阻止解绑，手动与自动分别核验下线条件。复查失败后，同域另一绑定暂停；重新核实和复查后获准继续。数据、整机的恢复目标另用边界及超限样本核验。",
        {
          首个解绑: held.code,
          同域后续结果: done.status,
          RPO与RTO: "2 / 3 分钟，边界与超限分别判定",
          保留入口: "api、web",
        },
      ),
      images: proof(
        "主机采集失败时保留上次成功时间并暂停自动清理。再次扫描后，执行前新引用、保留期和引用未知分别阻止移除。缺项或冲突的规则仅暂停相应对象，其他任务可用。",
        {
          上次成功: priorRead,
          扫描失败后: retained.status,
          重新引用: reread.status,
          回环执行结果: cleaned.status,
        },
      ),
    };
  } finally {
    if (prev === undefined) delete process.env[tokenEnv];
    else process.env[tokenEnv] = prev;
    await close(http);
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

export async function verifyContinuity() {
  const dir = await mkdtemp(join(tmpdir(), "yx-continuity-")),
    store = openStore(join(dir, "workbench.sqlite"));
  const now = Date.now(),
    day = 86400000,
    rule = "实例到期",
    route = { project: "a", target: "term", rule };
  const setting = {
    project: "a",
    target: "term",
    scopeType: "instance",
    intervalSeconds: 10,
    validSeconds: 1800,
    windowDays: 2,
    owner: "甲主责",
    backup: "甲后备",
  };
  const c = { ...base, riskScopes: [setting], routes: [route] };
  try {
    const s = emptyWorkspace(),
      at = now - 21 * 60000,
      obs = (t, expires) => ({
        ...route,
        valid: true,
        observedAt: t,
        expiresAt: new Date(expires).toISOString(),
      });
    assert.equal(risk(s, c, obs(at, now + 2 * day + 2), now).status, "正常");
    const { reviewStoredRisk } = await import("../cloud-risk.ts");
    assert.equal(reviewStoredRisk(s, c, route, now + 2).status, "临期");
    const original = s.incidents[0];
    assert(original);
    assert.equal(reviewStoredRisk(s, c, route, at + 1800000).status, "临期");
    assert.equal(reviewStoredRisk(s, c, route, at + 1800001).status, "待核对");
    assert.notEqual(original.status, "已恢复");
    const t = at + 1800002;
    assert.equal(
      risk(s, c, obs(t, now + 50 * day), t + 19 * 60000).status,
      "正常",
    );
    assert.equal(original.status, "已恢复");
    const past = now - 6 * 60000,
      next = past + 10000,
      version = getScope(s, c, route).revision,
      key = scopeKey(route);
    store.change("live", (s) => {
      s.riskClock = { [key]: { at: past, next, version } };
      s.runs.push({
        id: "WRITE-UNCERTAIN",
        project: "a",
        target: "term",
        name: "历史备份操作",
        planned: past,
        at: past,
        result: "结果未知",
        detail: "原执行器未返回最终回执",
      });
    });
    await pollRiskScopes(store, c, now);
    await pollRiskScopes(store, c, now + 1);
    const runs = store.load("live").runs,
      gap = runs.find((r) => r.result === "未运行"),
      sample = runs.find((r) => r.id.startsWith("RISK-"));
    assert.equal(gap.planned, next);
    assert.equal(sample.planned, next);
    assert(gap.review.includes(sample.id));
    assert.equal(runs.filter((r) => r.id.startsWith("RISK-")).length, 1);
    assert.equal(runs.filter((r) => r.name === "历史备份操作").length, 1);
    assert.equal(
      runs.find((r) => r.id === "WRITE-UNCERTAIN").result,
      "结果未知",
    );
    const legacy = await workstation(dir, { ...c, riskScopes: [] }, "管理员");
    try {
      store.change("live", (s) => {
        risk(s, c, obs(Date.now(), now + day), Date.now());
      });
      // 模拟上一版本遗留的已开待办，重启时应用当前范围授权。
      await legacy.stop();
      const relaunched = await workstation(
        dir,
        { ...c, riskScopes: [] },
        "管理员",
      );
      try {
        const existing = (await relaunched.state()).incidents.find(
          (i) => i.rule === rule,
        );
        assert(existing.notificationPaused);
        assert(existing.notices.every((n) => n.status === "已取消"));
        assert(
          (await relaunched.state()).resources.some(
            (r) => r.riskScope && !r.riskScope.enabled,
          ),
        );
      } finally {
        await relaunched.stop();
      }
    } finally {
      await legacy.stop();
    }
    return proof(
      "后台恢复只补做当前可重复的只读检查，记录漏跑计划和补跑编号；原来结果未知的写任务仍需人工核对。有效期边界保留观测，超出 1 毫秒转待核对。19 分钟前的续费证据在本范围 30 分钟有效期内正常关单。旧配置遗留的通知在启动时暂停。",
      {
        漏跑计划: new Date(next).toISOString(),
        补跑编号: sample.id,
        原未知任务: "WRITE-UNCERTAIN",
        原待办: original.id,
        有效期: "1800 秒，含截止毫秒",
      },
    );
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}

export async function verifyRepairOutcomes() {
  const dir = await mkdtemp(join(tmpdir(), "yx-repair-")),
    store = openStore(join(dir, "workbench.sqlite"));
  const token = randomBytes(32).toString("hex"),
    env = "OPS_ADAPTER_REPAIR_TEST",
    prev = process.env[env];
  process.env[env] = token;
  const good = new Set(),
    writes = new Map(),
    branches = ["success", "failed", "unknown", "timeout"];
  const http = createServer(async (req, res) => {
    if (req.method === "GET") {
      const id = req.url.slice(1);
      res
        .writeHead(good.has(id) ? 200 : 503)
        .end(good.has(id) ? "ready" : "down");
      return;
    }
    if (req.headers.authorization !== "Bearer " + token) {
      res.writeHead(403).end();
      return;
    }
    const chunks = [];
    for await (const b of req) chunks.push(b);
    const input = JSON.parse(Buffer.concat(chunks).toString()),
      id = input.resource;
    writes.set(id, (writes.get(id) ?? 0) + 1);
    if (id === "timeout") return;
    if (id === "success") good.add(id);
    if (id === "failed") res.writeHead(500).end();
    else
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          accepted: true,
          attemptId: id === "unknown" ? "unrelated" : input.attemptId,
        }),
      );
  });
  try {
    const origin = "http://127.0.0.1:" + (await listen(http)),
      ps = branches.map((id) => ({
        ...service("a", id),
        seconds: 300,
        level: "紧急",
        url: origin + "/" + id,
        expectedText: "ready",
        repair: { url: origin + "/repair", tokenEnv: env },
      }));
    const c = { ...base, routes: ps, probes: ps };
    await Promise.all(ps.map((p) => probe(store, c, p, "后台巡检")));
    for (const p of ps.filter((p) => p.target !== "success"))
      await probe(store, c, p, "后台巡检");
    const alarms = store.load("live").incidents;
    assert.equal(alarms.length, 4);
    for (const id of branches) {
      const a = alarms.find((a) => a.target === id);
      assert.equal(writes.get(id), 1);
      assert.equal(a.repair.result, id === "success" ? "已验证恢复" : "转人工");
      assert.equal(a.status === "已恢复", id === "success");
      assert.deepEqual(
        new Set(
          a.notices.filter((n) => n.stage === "首发").map((n) => n.channel),
        ),
        new Set(["企业微信", "语音电话"]),
      );
    }
    return proof(
      "四个真实本机 HTTP 服务分别模拟单步修复成功、执行器失败、回执不匹配和超时。业务探测恢复的事件关闭，其余交人工；故障再报时未重复执行修复。",
      {
        实际修复次数: branches
          .map((id) => id + "×" + writes.get(id))
          .join("、"),
        超时: "执行器连接实际等待 8 秒",
        已恢复: alarms.filter((a) => a.status === "已恢复").length,
        转人工: alarms.filter((a) => a.repair.result === "转人工").length,
      },
    );
  } finally {
    if (prev === undefined) delete process.env[env];
    else process.env[env] = prev;
    await close(http);
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
