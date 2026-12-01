import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { mkdtemp, rm, writeFile, readFile, rename, utimes, stat } from "node:fs/promises";
import { fixtures, listen, close, sendWecomReply } from "./fixtures.mjs";
import {
  imageFixture,
  machineFixture,
  provisioned,
  sshFixture,
  forwardEngine,
  restTestGuests,
} from "./vm.mjs";
import { startHostAgent } from "../host-agent.ts";
import { verifyRetention, verifyStops } from "./governance.mjs";
import {
  verifyAccessAndCosts,
  verifyMonitoring,
  verifyGovernanceBranches,
  verifyContinuity,
  verifyRepairOutcomes,
} from "./acceptance.mjs";
import { verifyPeriodicRecovery } from "./periodic-recovery.mjs";
import { verifyRiskScopes } from "./risk-scopes.mjs";
import { verifyAlertCard } from "./alert-card.mjs";
import { verifyIncidentReview } from "./alert-review.mjs";
import { verifyWecomActions } from "./wecom-actions.mjs";
import { verifyDockerHealth } from "./docker-health.mjs";
import { verifyTaskReceipt } from "./task-receipt.mjs";
import { verifyHttpsRecovery } from "./https-recovery.mjs";
import { verifyIndependentChannel } from "./watch-channel.mjs";
import { verifyCollectorContinuity } from "./collector-continuity.mjs";
const root = await mkdtemp(join(tmpdir(), "yunxun-proof-")),
  id =
    process.env.OPS_LAB_RUN || "LAB-" + Date.now().toString(36).toUpperCase(),
  reportPath = process.env.OPS_LAB_REPORT || join(root, "report.json");
const report = {
  id,
  started: Date.now(),
  finished: 0,
  status: "运行中",
  checks: [],
};
const save = async () => {
  const temp = reportPath + ".lab-" + process.pid;
  await writeFile(temp, JSON.stringify(report), { mode: 0o600 });
  await rename(temp, reportPath);
};
let phase = "";
async function check(name, environment, fn) {
  phase = name;
  const at = Date.now();
  try {
    const detail = await fn();
    report.checks.push({
      name,
      status: "通过",
      environment,
      elapsed: Date.now() - at,
      detail: typeof detail === "string" ? detail : detail.detail,
      ...(detail.evidence ? { evidence: detail.evidence } : {}),
    });
  } catch (err) {
    const msg = String(err.message || err)
      .replace(/Bearer [^ ]+/g, "[已隐藏]")
      .slice(0, 330);
    report.checks.push({
      name,
      status: "失败",
      environment,
      elapsed: Date.now() - at,
      detail: msg,
    });
    console.error(name, msg);
  }
  await save();
}
const pending = (name, detail) =>
  report.checks.push({
    name,
    status: "待接入",
    environment: "隔离演练环境",
    elapsed: 0,
    detail,
  });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, timeout = 25000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await delay(300);
  }
  throw Error("等待实际状态超时");
}
const adapterToken = randomBytes(32).toString("hex"),
  ingest = randomBytes(32).toString("hex"),
  callback = randomBytes(32).toString("hex");
const f = await fixtures(root, id, adapterToken);
const reservation = createServer();
const port = await listen(reservation);
await close(reservation);
const origin = "http://127.0.0.1:" + port;
const base = (id, kind, name) => ({
  id,
  kind,
  name,
  project: "lab",
  minutes: 1440,
  endpoint: f.url + "/adapter",
  tokenEnv: "OPS_ADAPTER_LAB",
});
const route = (target, rule, project = "lab") => ({ target, rule, project });
const cfg = {
  operator: "值守甲",
  administrators: ["值守甲"],
  keyMinutes: 1,
  urgentMinutes: 1,
  costReaders: [],
  accountBilling: true,
  billingCycle: "2026-10",
  accountId: "100000000001",
  riskScopes: [
    {
      project: "lab",
      target: "i-laba",
      scopeType: "instance",
      intervalSeconds: 300,
      validSeconds: 900,
      windowDays: 7,
      owner: "值守甲",
      backup: "后备乙",
    },
    {
      project: "lab",
      target: "personal-account",
      scopeType: "account",
      intervalSeconds: 120,
      validSeconds: 600,
      windowDays: 4,
      owner: "值守甲",
      backup: "后备乙",
    },
  ],
  projects: [
    { id: "lab", name: "隔离测试项目", owner: "值守甲", backup: "后备乙" },
    { id: "peer", name: "同机隔离项目", owner: "后备乙", backup: "值守甲" },
  ],
  contacts: {
    值守甲: { userId: "qa-owner", phone: "00000000000" },
    后备乙: { userId: "qa-backup", phone: "00000000001" },
    申请人: { userId: "qa-applicant" },
  },
  ecs: [
    {
      project: "lab",
      region: "cn-hangzhou",
      instances: ["i-laba", "i-shared"],
      cloudMonitor: true,
      snapshotDisks: {"i-laba": ["d-labdata"]},
    },
    {
      project: "peer",
      region: "cn-hangzhou",
      instances: ["i-labb", "i-shared"],
    },
  ],
  routes: [
    route("order-gateway", "服务可用性"),
    route("async-worker", "故障"),
    route("backup-worker", "故障"),
    route("i-laba", "实例到期"),
    route("personal-account", "云侧欠费"),
  ],
  probes: [
    {
      project: "lab",
      target: "order-gateway",
      rule: "服务可用性",
      url: f.url + "/health-service",
      expectedText: "business-ready",
      level: "紧急",
      seconds: 3600,
      repair: { url: f.url + "/repair", tokenEnv: "OPS_ADAPTER_LAB" },
    },
  ],
  jobs: [
    { ...base("cert", "certificate", "网关证书") },
    { ...base("retired", "binding", "下线绑定"), domain: "qa.local" },
    { ...base("image", "image", "候选镜像"), retainMinutes: 0 },
    {
      ...base("db", "data", "订单数据备份"),
      allowInPlace: true,
      rpoMinutes: 15,
      rtoMinutes: 5,
      affectedProjects: ["lab"],
    },
    {
      ...base("vm", "machine", "整机恢复"),
      rpoMinutes: 60,
      rtoMinutes: 8,
      affectedProjects: ["lab", "peer"],
    },
  ],
  imageHosts: [
    {
      project: "lab",
      id: "docker-host",
      minutes: 240,
      retainMinutes: 0,
      endpoint: f.url + "/adapter",
      tokenEnv: "OPS_ADAPTER_LAB",
    },
  ],
  handover: [
    { project: "lab", name: "测试对象存储入口", url: f.url + "/handover" },
  ],
};
const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  LANG: "en_US.UTF-8",
  NODE_ENV: "production",
  OPS_PORT: String(port),
  OPS_CONFIG: join(root, "integrations.json"),
  OPS_STATE_DIR: root,
  OPS_ADAPTER_LAB: adapterToken,
  OPS_INGEST_TOKEN: ingest,
  OPS_CALLBACK_TOKEN: callback,
  OPS_LAB_TRANSPORT: f.url,
  OPS_ECS_READ_KEY_ID: "qa-fixture",
  OPS_ECS_READ_KEY_SECRET: "qa-fixture-only",
  OPS_WECOM_CORP_ID: "fixture",
  OPS_WECOM_SECRET: "fixture-only",
  OPS_WECOM_AGENT_ID: "1",
  OPS_WECOM_CALLBACK_TOKEN: randomBytes(24).toString("hex"),
  OPS_WECOM_ENCODING_AES_KEY: randomBytes(32).toString("base64").slice(0, 43),
  OPS_VOICE_KEY_ID: "voice-fixture",
  OPS_VOICE_KEY_SECRET: "fixture-only",
  OPS_VOICE_TTS_CODE: "fixture-only",
};
let proc = null,
  processExit = null,
  vm = null,
  img = null,
  engineTunnel = null,
  hostAgent = null,
  incidentId = "",
  standbyId = "";
const stop = async () => {
  if (proc) {
    const child = proc;
    proc = null;
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    await processExit;
  }
};
async function start(operator = "值守甲") {
  await stop();
  cfg.operator = operator;
  await writeFile(env.OPS_CONFIG, JSON.stringify(cfg), { mode: 0o600 });
  proc = spawn(
    process.execPath,
    ["--import", resolve("server/lab/transport.mjs"), "server/start.ts"],
    { env, stdio: ["ignore", "ignore", "pipe"] },
  );
  let log = "";
  proc.stderr.on("data", (b) => {
    log = (log + b).slice(-1500);
  });
  processExit = once(proc, "exit");
  await until(async () => {
    if (proc.exitCode !== null)
      throw Error("隔离工作台启动失败 " + log.slice(-260));
    return fetch(origin + "/health")
      .then((r) => r.ok)
      .catch(() => false);
  }, 15000);
}
async function exchange(path, b, token) {
  const r = await fetch(
    origin + path,
    b
      ? {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token
              ? { authorization: "Bearer " + token }
              : { "X-Workbench": "local", Origin: origin }),
          },
          body: JSON.stringify(b),
          signal: AbortSignal.timeout(180000),
        }
      : {},
  );
  return { code: r.status, data: await r.json() };
}
const state = async () => (await exchange("/api/state?mode=live")).data;
async function act(action, params = {}) {
  const r = await exchange("/api/action", { mode: "live", action, ...params });
  assert.equal(r.code, 200, r.data.message);
  return r.data;
}
async function collect(kind, params, token = ingest) {
  const r = await exchange(
    "/api/collector/" + kind,
    { eventId: randomUUID(), ...params },
    token,
  );
  assert.equal(r.code, 200, r.data.message);
  return r.data;
}
const resource = async (key) =>
  (await state()).data.resources.find((r) => r.id === "job/lab/" + key);
const job = async (key, operation = "manual") => {
  const r = await resource(key);
  await act("job", {
    id: "job/lab/" + key,
    operation,
    expectedTime: r?.time ?? 0,
  });
  return resource(key);
};
const signal = (target, level, status = "异常") => ({
  project: "lab",
  target,
  rule: "故障",
  level,
  status,
  title: "测试服务异常",
  detail: "本地受控探针",
  observedAt: Date.now(),
});
await save();
try {
  await start();
  await check("常驻巡检与云侧只读接口", "本机 HTTP / 云接口样本", async () => {
    const s = await until(async () => {
      const s = (await state()).data;
      return (
        s.resources.some(
          (r) => r.code === "order-gateway" && r.status === "正常",
        ) &&
        s.resources.some((r) => r.code === "i-laba" && r.status === "运行中") &&
        s.resources.some((r) => r.group === "账号账单") &&
        s
      );
    });
    assert(
      f.requests.includes("GetCallerIdentity") &&
        f.requests.includes("DescribeInstances"),
    );
    assert(s.runs.some((r) => r.planned > 0 && r.at > 0));
    const first = s.resources
      .find((r) => r.id === "ecs/lab/i-laba")
      .cloudSamples.at(-1);
    const partial = s.resources
      .find((r) => r.id === "ecs/lab/i-shared")
      .cloudSamples.at(-1);
    assert.equal(first.cpu, 14.3);
    assert.equal(first.mem, 43.5);
    assert.equal(partial.cpu, 14.3);
    assert.equal(partial.mem, undefined);
    assert.equal(
      s.resources.find((r) => r.id === "ecs/peer/i-shared").cloudSamples,
      undefined,
    );
    assert(f.requests.includes("DescribeMetricList"));
    return {
      detail:
        "后台实际探测本机测试业务并取得 HTTP 200。回环云接口样本通过签名调用，从 ECS 清单到云监控采样及巡检记录已贯通。",
      evidence: [
        { label: "来源", value: "本机 HTTP 服务与回环云接口，两个独立项目" },
        { label: "完整指标样本", value: "i-laba · CPU 14.3% · 内存 43.5%" },
        {
          label: "单项缺样",
          value: "i-shared · CPU 14.3% · 内存无样本。另一个项目未启用云监控",
        },
      ],
    };
  });
  await check("源盘快照清单与整机恢复边界", "本机阿里云接口样本 / 分页回执", async () => {
    const machine = await until(async () => (await state()).data.resources.find((r) =>
      r.id === "backup-host/lab/i-laba" && r.status === "已核对磁盘快照"));
    const facts = Object.fromEntries(machine.fields);
    assert.match(facts["源盘 d-labdata"], /1 个成功、1 个创建中、0 个失败/);
    assert.match(facts["源盘 d-labdata"], /s-labgood/);
    assert.match(facts["恢复点"], /整机待验证/);
    assert(!machine.action && !(await state()).data.resources.some((r) => r.diskSnapshots));
    assert.equal(f.requests.filter((action) => action === "DescribeSnapshots").length, 2);
    return "核对指定实例和源盘后读完两页快照。创建中的新快照单独计数，保留已成功快照的编号与创建时间，整机恢复标为待验证。";
  });
  await check("真实服务故障、去重与单步修复", "本机业务 + SQLite", async () => {
    f.setHealthy(false);
    await act("inspect", { project: "lab" });
    await act("inspect", { project: "lab" });
    const a = (await state()).data.incidents.find(
      (a) => a.target === "order-gateway",
    );
    assert(a);
    incidentId = a.id;
    assert.equal(a.count, 3);
    assert.equal(f.repairCount, 1);
    assert.equal(a.repair.result, "转人工");
    assert.equal(a.notices.filter((n) => n.stage === "首发").length, 2);
    await act("verify", { id: incidentId });
    assert.notEqual(
      (await state()).data.incidents.find((a) => a.id === incidentId).status,
      "已恢复",
    );
    return (
      incidentId +
      " · 两次巡检及修复后复查均返回 HTTP 503，合并为一单，仅尝试一次修复。复查仍失败，原单转人工。"
    );
  });
  await check("企微、电话回执与授权接手", "本地回环渠道接收器", async () => {
    const a = await until(async () => {
      const a = (await state()).data.incidents.find((a) => a.id === incidentId);
      return (
        a?.notices
          .filter((n) => n.stage === "首发")
          .every((n) => n.status === "接口受理") && a
      );
    });
    for (const n of a.notices.filter((n) => n.stage === "首发")) {
      assert(n.providerId);
      const contact =
        n.channel === "企业微信"
          ? f.messages.find((m) => m.msgid === n.providerId)?.b.touser
          : f.calls.find((v) => v.CallId === n.providerId)?.to;
      assert.equal(
        contact,
        n.channel === "企业微信" ? "qa-owner" : "00000000000",
      );
      await collect(
        "receipt",
        {
          id: a.id,
          noticeId: n.id,
          providerId: n.providerId,
          status: n.channel === "企业微信" ? "已送达" : "已接听",
        },
        callback,
      );
    }
    const wrong = await exchange(
      "/api/collector/ack",
      { id: a.id, eventId: randomUUID(), memberId: "qa-applicant" },
      callback,
    );
    assert.equal(wrong.code, 403);
    const beforeCallback = await state();
    assert.equal(beforeCallback.station.wecomHandling.reply, "待企微验证");
    const preview = beforeCallback.data.incidents.find((i) => i.id === a.id).personalCardPreview;
    assert(preview);
    assert.doesNotMatch(preview.body, /手机可回复/);
    await sendWecomReply(origin, env, a.id, true);
    const verified = await state();
    assert.equal(verified.station.wecomHandling.reply, "已验证");
    assert.equal(verified.station.wecomHandling.claimedAt, undefined);
    assert.equal(verified.data.wecomCallbackProof, undefined);
    assert(verified.data.incidents.find((i) => i.id === a.id).personalCardPreview.body.includes("接手 " + a.id));
    await sendWecomReply(origin, env, a.id);
    assert((await state()).station.wecomHandling.claimedAt > 0);
    assert.equal(
      (await state()).data.incidents.find((x) => x.id === a.id).assignee,
      "值守甲",
    );
    return "两个回环渠道逐条匹配回执。配置密钥后等待 URL 验证，完成签名挑战后才显示手机回复指引。测试责任人从企微加密回复接手同一告警，无权成员和错误签名被拒。";
  });
  await check(
    "Codex 证据分析与业务恢复",
    "本机 Codex app-server / HTTP",
    async () => {
      assert(incidentId);
      await until(
        async () => (await state()).station.codex === "已连接",
        30000,
      );
      await act("analyze", { id: incidentId });
      const a = (await state()).data.incidents.find((x) => x.id === incidentId);
      assert(a.analysis?.length > 20);
      f.setHealthy(true);
      await act("inspect", { project: "lab" });
      assert.equal(
        (await state()).data.incidents.find((a) => a.id === incidentId).status,
        "已恢复",
      );
      f.setHealthy(false);
      f.setRepair(true);
      await act("inspect", { project: "lab" });
      const newer = (await state()).data.incidents.find(
        (a) => a.target === "order-gateway",
      );
      assert.notEqual(newer.id, incidentId);
      assert.equal(newer.status, "已恢复");
      assert.equal(f.repairCount, 2);
      return "已取得 Codex 针对本次故障的证据摘要。恢复后的 HTTP 200 关闭原单，再次故障另建告警并实测一次修复成功。";
    },
  );
  await check("主渠道失败与语音兜底", "本地回环渠道接收器", async () => {
    f.setPrimaryFailure(true);
    const a = await collect("observation", signal("async-worker", "关键"));
    await until(async () => {
      const x = (await state()).data.incidents.find((x) => x.id === a.id);
      return x.notices.some(
        (n) =>
          n.stage === "兜底" &&
          n.channel === "语音电话" &&
          n.status === "接口受理",
      );
    }, 35000);
    f.setPrimaryFailure(false);
    await collect("observation", signal("async-worker", "关键", "恢复"));
    standbyId = (await collect("observation", signal("backup-worker", "紧急")))
      .id;
    return "向测试企微接口注入发送失败后，系统改由语音接口受理，并保留失败原因和同一告警编号。";
  });
  await check(
    "证书签发、部分生效与定向部署",
    "真实 TLS · 两个回环入口",
    async () => {
      await job("cert");
      let r = await job("cert");
      assert.equal(r.status, "部分生效");
      assert.deepEqual(f.deployed, ["A"]);
      r = await job("cert");
      assert.equal(r.status, "全部生效");
      assert.deepEqual(f.deployed, ["A", "B"]);
      const [old, next] = f.hashes();
      assert.notEqual(old, next);
      return (
        "本地签发测试证书后，先在 A 入口握手验证新指纹，再仅部署仍用旧证书的 B。最终两次实际 TLS 握手均匹配 " +
        next.slice(0, 12) +
        "…。"
      );
    },
  );
  await check("域名解绑与两个保留入口", "真实 HTTP 路由", async () => {
    f.setDependencies(1);
    let r = await job("retired");
    assert.equal(r.status, "待核查");
    assert.equal((await fetch(f.url + "/binding/retired")).status, 200);
    f.setDependencies(0);
    f.setUncertain(true);
    r = await job("retired");
    assert.equal(r.status, "结果待核对");
    assert(r.execution.held);
    f.setUncertain(false);
    await job("retired", "inspect");
    r = await job("retired");
    assert.equal(r.status, "已解绑并复验");
    assert.deepEqual(
      await Promise.all(
        ["retired", "primary", "secondary"].map(
          async (n) => (await fetch(f.url + "/binding/" + n)).status,
        ),
      ),
      [404, 200, 200],
    );
    return "存在依赖时保留目标，执行结果未知时暂停。重新核对后仅解除选中绑定，实测目标 404，两个保留入口均返回 200。";
  });
  await check("关键备份失去保护与新恢复点复核", "隔离 SQLite 备份文件 / 工作台告警", async () => {
    assert.equal((await job("db")).status, "受保护");
    const point = join(root, "point.sqlite");
    const old = new Date(Date.now() - 20 * 60000);
    await utimes(point, old, old);
    const overdue = await job("db", "inspect");
    const incident = async () => (await state()).data.incidents.find((a) => a.id === overdue.alertId);
    const original = await incident();
    assert.equal(original.rule, "关键备份保护");
    assert.equal(original.level, "关键");
    assert.equal(original.guide.backupJob, overdue.id);
    assert.match(original.guide.cause, /超过 15 分钟/);
    const response = await act("job", {id: overdue.id, expectedTime: overdue.time, operation: "manual", confirmedStep: "restore"});
    assert.match(response.message, /重新确认/);
    assert(Math.abs((await stat(point)).mtimeMs - old.getTime()) < 2);
    await rm(point);
    assert.equal((await job("db", "inspect")).alertId, original.id);
    assert.equal((await incident()).notices.length, original.notices.length);
    const fresh = await job("db");
    assert.equal(fresh.status, "受保护");
    assert.equal((await incident()).status, "已恢复");
    assert.equal((await (await fetch(f.url + "/orders")).json()).order, id);
    return "真实备份超过 15 分钟目标后触发关键告警，确认动作与当前方案不符时保留原文件。移除测试恢复点后复查沿用原告警，新备份可读且含指定订单后原告警恢复。";
  });
  await check(
    "业务数据隔离恢复与切换审批",
    "真实 SQLite / HTTP 订单",
    async () => {
      assert.equal((await job("db")).status, "受保护");
      f.faultData();
      assert.equal((await fetch(f.url + "/orders")).status, 503);
      let r = await job("db");
      assert.equal(r.status, "隔离验证通过");
      assert.equal((await fetch(f.url + "/orders")).status, 503);
      await job("db");
      assert.equal((await fetch(f.url + "/orders")).status, 503);
      r = await job("db", "switch");
      assert.equal(r.status, "恢复验证通过");
      assert.equal((await (await fetch(f.url + "/orders")).json()).order, id);
      return "备份后删除测试订单，从恢复点还原到隔离数据库。批准切换后原订单可查询，已记录实际 RPO 与 RTO。";
    },
  );
  await check("限定对象的原地恢复", "真实 SQLite / 人工确认", async () => {
    f.faultOriginal();
    assert.equal((await fetch(f.url + "/orders")).status, 503);
    const r = await job("db", "inspect");
    assert(r.execution.allowInPlace);
    const payload = {
      mode: "live",
      action: "job",
      operation: "inplace",
      id: r.id,
      expectedTime: r.time,
      confirmTarget: "wrong",
    };
    assert.equal((await exchange("/api/action", payload)).code, 409);
    assert.equal((await fetch(f.url + "/orders")).status, 503);
    await act("job", { ...payload, confirmTarget: "db" });
    assert.equal((await resource("db")).status, "恢复验证通过");
    assert.equal((await (await fetch(f.url + "/orders")).json()).order, id);
    return "在专用测试原库核对影响面和恢复点。错误对象编号被拒，正确确认后原库订单恢复，工作台留存实际验证与审计。";
  });
  await check(
    "费用归属、分页去重与停服风险",
    "阿里云账单及欠费样本",
    async () => {
      const rs = (await state()).data.resources;
      function sum(group, p) {
        return rs
          .filter((r) => r.group === group && (!p || r.project === p))
          .reduce((n, r) => n + r.amount, 0);
      }
      assert.equal(sum("账号账单"), 100);
      assert.equal(sum("项目账单", "lab"), 40);
      assert.equal(sum("项目账单", "peer"), 30);
      const sendRisk = async (rule, target, extra) =>
        collect("risk", {
          project: "lab",
          target,
          rule,
          valid: true,
          observedAt: Date.now(),
          ...extra,
        });
      const active = (await state()).data.incidents.find(
        (a) => a.target === "i-laba" && a.rule === "实例到期",
      );
      assert(active);
      await sendRisk("实例到期", "i-laba", {
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      });
      await delay(3);
      await sendRisk("实例到期", "i-laba", { valid: false });
      assert.notEqual(
        (await state()).data.incidents.find((a) => a.id === active.id).status,
        "已恢复",
      );
      await delay(3);
      await sendRisk("实例到期", "i-laba", {
        expiresAt: new Date(Date.now() + 40 * 86400000).toISOString(),
      });
      assert.equal(
        (await state()).data.incidents.find((a) => a.id === active.id).status,
        "已恢复",
      );
      await sendRisk("云侧欠费", "personal-account", { overdue: true });
      await delay(3);
      await sendRisk("云侧欠费", "personal-account", { overdue: false });
      return "100 元样本跨页去重后，两项目各归属 40 和 30 元，共享与未归属共 30 元。到期、欠费分别建单，信息缺失保留待办，收到有效新数据后关闭。";
    },
  );
  if (provisioned) {
    await check(
      "Docker 镜像引用、清理与回滚",
      "隔离 Linux · 真实 Docker Engine",
      async () => {
        img = await imageFixture(root, id);
        engineTunnel = await forwardEngine(root);
        const reservation = createServer(),
          agentPort = await listen(reservation);
        await close(reservation);
        const manifest = join(root, "deployments.json");
        const host = {
          project: "lab",
          id: "docker-host",
          kind: "images",
          repoPrefix: "yx-qa-" + id.toLowerCase() + ":",
          socket: engineTunnel.socket,
          manifest,
        };
        hostAgent = startHostAgent(
          {
            port: agentPort,
            stateDir: root,
            resources: [
              host,
              {
                ...host,
                id: "image",
                kind: "image",
                reference: "sha256:" + img.digest,
              },
            ],
          },
          adapterToken,
        );
        const native = async (
          key,
          operation,
          target,
          reference,
          options = {},
        ) => {
          const res = await fetch(
            "http://127.0.0.1:" + agentPort + "/v1/operations",
            {
              method: "POST",
              headers: {
                authorization: "Bearer " + adapterToken,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                resource: key,
                retainMinutes: options.retainMinutes,
                automatic: options.automatic,
                project: "lab",
                operation,
                target,
                reference,
                attemptId: randomUUID(),
              }),
            },
          );
          assert(res.ok);
          return res.json();
        };
        const writeManifest = (lastReleasedAt) =>
          writeFile(
            manifest,
            JSON.stringify({
              at: Date.now(),
              entries: [{ digest: img.digest, references: 0, lastReleasedAt }],
            }),
          );
        f.adapters["docker-host"] = {
          facts: () => native("docker-host", "inspect"),
        };
        f.adapters.image = {
          facts: () => native("image", "inspect"),
          apply: (op, target, ref, options) =>
            native("image", op, target, ref, options),
        };
        await writeManifest(0);
        await img.setReferenced(true);
        await act("discoverImages", { project: "lab" });
        const discovered = (await state()).data.resources.find(
          (r) => r.id.startsWith("discovered/") && r.code === img.digest,
        );
        assert.equal(discovered.status, "在用保护");
        const estimated = discovered.checks.image.bytes;
        assert(
          Number.isSafeInteger(estimated) &&
            estimated >= 0 &&
            estimated < (await img.size()),
          "共用层应从预计可回收空间扣除",
        );
        const r = await job("image");
        assert.equal(r.status, "在用保护");
        await img.protect();
        await img.setReferenced(false);
        await writeManifest(Date.now());
        await act("discoverImages", { project: "lab" });
        const dry = await native("image", "inspect");
        assert.equal(dry.running, 0);
        await img.setReferenced(true);
        const held = await job("image");
        assert.equal(held.status, "在用保护");
        await img.setReferenced(false);
        await writeManifest(0);
        const renewed = await native("image", "inspect");
        assert(
          renewed.releasedAt > dry.releasedAt,
          "最后一次解除后重新计算保留期",
        );
        await writeFile(
          manifest,
          JSON.stringify({
            at: Date.now(),
            entries: [
              { digest: img.digest, references: 1, service: "服务甲" },
              { digest: img.digest, references: 1, service: "服务乙" },
            ],
          }),
        );
        assert.equal((await native("image", "inspect")).deployments, 2);
        await writeManifest(0);
        await native("image", "inspect");
        const cleared = await job("image");
        assert.equal(cleared.status, "已确认不存在");
        assert(await img.retained());
        const actual = cleared.fields.find(([k]) => k === "实际释放")?.[1];
        assert.match(actual ?? "", /^\d+ B$/);
        assert(await img.restore());
        return (
          "Docker " +
          img.version +
          " 中，候选与保留镜像共用基础层，预计独占 " +
          estimated +
          " B、实测释放 " +
          actual +
          "。两处部署引用和重新引用均保护制品；最后一次解除后重新计时，清理后保留镜像仍在，归档被还原并读回原文件。"
        );
      },
    );
    await check(
      "容器自检故障与原告警恢复",
      "隔离 Linux · 真实 Docker HEALTHCHECK",
      async () => {
        engineTunnel ??= await forwardEngine(root);
        return verifyDockerHealth(engineTunnel.socket, until);
      },
    );
    await check("指定算力任务的回执核验", "隔离工作台 · 实际计算与只读 HTTP 查询", verifyTaskReceipt);
    await check(
      "整机恢复、同机项目与批准切换",
      "隔离 Linux · 整个虚拟机磁盘",
      async () => {
        vm = await machineFixture(id);
        f.adapters.vm = {
          facts: vm.facts,
          query: vm.query,
          apply: (op) => vm.apply(op),
        };
        assert.equal((await job("vm")).status, "受保护");
        await vm.fault();
        assert.equal((await fetch(f.url + "/machine-business")).status, 503);
        await delay(4);
        let r = await job("vm");
        assert.equal(r.status, "隔离验证通过");
        assert(await vm.verifyPeer());
        assert.equal((await fetch(f.url + "/machine-business")).status, 503);
        r = await job("vm", "switch");
        assert.equal(r.status, "恢复验证通过");
        assert.equal(
          (await (await fetch(f.url + "/machine-business")).json()).order,
          id,
        );
        return "冷备完整测试虚拟机磁盘，改变原机测试数据后独立启动恢复机并核对两个项目。经工作台批准后切换测试业务读取目标，原机与同机项目均经复查。";
      },
    );
  } else {
    pending("Docker 引擎及整机实测", "需要专用的本地测试虚拟机。");
    pending("容器自检故障与原告警恢复", "需要专用的本地测试虚拟机。");
  }
  await check("接手超时与后备值守", "真实调度计时 / 回环渠道", async () => {
    assert(standbyId);
    const a = await until(async () => {
      const a = (await state()).data.incidents.find((a) => a.id === standbyId);
      return (
        a?.escalated &&
        a.notices.some(
          (n) =>
            n.stage === "后备" &&
            n.person === "后备乙" &&
            n.status === "接口受理",
        ) &&
        a
      );
    }, 85000);
    await collect("ack", { id: a.id, memberId: "qa-backup" }, callback);
    await collect("observation", signal("backup-worker", "紧急", "恢复"));
    return "按一分钟测试接手时限真实等待。后备值守收到原告警，接手后停止催接手，恢复观测关闭待办。";
  });
  await check(
    "申请、部分授权、项目交接与撤销",
    "切换本机测试身份 / SQLite",
    async () => {
      await start("申请人");
      let s = (await state()).data;
      assert.equal(s.projects.length, 0);
      assert(!s.resources.some((r) => r.name === "测试对象存储入口"));
      await act("request", {
        project: "lab",
        operation: "处置项目服务",
        purpose: "核对测试服务归属",
        person: "不可信的传入姓名",
      });
      let request = (await state()).data.resources.find((r) => r.application);
      assert.equal(request.owner, "申请人");
      await start();
      await act("resource", {
        id: request.id,
        expected: "审批申请",
        choice: "拒绝",
        reason: "请补充目标",
      });
      await start("申请人");
      await act("resource", {
        id: request.id,
        expected: "修订并重提",
        choice: "仅核查项目交接入口",
      });
      await start();
      await act("resource", {
        id: request.id,
        expected: "审批申请",
        choice: "批准",
        scope: "仅查询",
      });
      await start("申请人");
      s = (await state()).data;
      assert(s.resources.some((r) => r.name === "测试对象存储入口"));
      assert(
        !s.resources.some(
          (r) =>
            (r.module === "costs" && r.amount !== undefined) ||
            r.module === "audit",
        ),
      );
      assert.equal(
        (
          await exchange("/api/action", {
            mode: "live",
            action: "inspect",
            project: "lab",
          })
        ).code,
        403,
      );
      const grant = s.resources.find((r) => r.grant?.member === "申请人");
      await start();
      await act("resource", { id: grant.id, expected: "撤销授权" });
      await start("申请人");
      assert(
        !(await state()).data.resources.some(
          (r) => r.name === "测试对象存储入口",
        ),
      );
      await start();
      return "无权成员凭项目编号申请、驳回后重提。管理员仅核准查询，交接入口可见，处置、费用及审计受限；撤销后再次读取已生效。";
    },
  );
  if (provisioned)
    await check(
      "经平台发起的 SSH 与逐人审计",
      "真实 Linux SSH / 固定只读命令",
      async () => {
        cfg.ssh = [await sshFixture(root)];
        cfg.roleGrants = [
          {
            project: "lab",
            member: "后备乙",
            target: "qa-linux",
            operation: "host",
          },
        ];
        await start();
        await act("checkHost", { project: "lab", target: "qa-linux" });
        await start("后备乙");
        await act("checkHost", { project: "lab", target: "qa-linux" });
        await start();
        await act("directGrant", {
          project: "lab",
          target: "qa-linux",
          member: "后备乙",
          operation: "host",
          effect: "deny",
        });
        await start("后备乙");
        assert.equal(
          (
            await exchange("/api/action", {
              mode: "live",
              action: "checkHost",
              project: "lab",
              target: "qa-linux",
            })
          ).code,
          403,
        );
        await start();
        const events = (await state()).data.resources.filter(
          (r) =>
            r.name === "结束 SSH 主机核查" &&
            r.fields.some((x) => x[1].includes("Linux")),
        );
        assert(
          events.some((r) => r.owner === "值守甲") &&
            events.some((r) => r.owner === "后备乙"),
        );
        return "两名平台成员经固定主机指纹校验，分别建立 SSH 会话并读回 Linux。审计逐人关联目标和生效权限，个人限制成功覆盖角色模板。";
      },
    );
  await check(
    "后台停摆、独立发现与重启持久化",
    "独立进程 / SQLite",
    async () => {
      const before = (await state()).data.incidents.length;
      await stop();
      const watch = spawn(process.execPath, ["--import", resolve("server/lab/transport.mjs"), "server/watchdog.ts"], {
        env: {
          ...env,
          OPS_WATCH_LIMIT_MS: "1500",
          OPS_WATCH_WEBHOOK: f.url + "/watch",
        },
        stdio: "ignore",
      });
      const exit = once(watch, "exit");
      try {
        const failure = await until(async () => {
          try {
            const s = JSON.parse(
              await readFile(join(root, "watchdog.json"), "utf8"),
            );
            return s.status === "异常" && s.fallback === "独立通知入口已受理" && s;
          } catch {
            return false;
          }
        }, 8000);
        assert(failure.detectedAt - failure.firstFailure < 2500);
        assert.equal(failure.fallback, "独立通知入口已受理");
        await start();
        await until(async () => {
          const w = JSON.parse(
            await readFile(join(root, "watchdog.json"), "utf8"),
          );
          const scheduler = w.checks.find((c) => c.name === "调度心跳");
          return scheduler.status === "正常" && scheduler.recoveredAt > 0;
        });
        assert((await state()).data.incidents.length >= before);
        assert((await state()).data.incidents.find((a) => a.id === incidentId));
        return (
          "实际停止隔离工作台，独立进程在 " +
          (failure.detectedAt - failure.firstFailure) +
          " 毫秒内发现中断（测试阈值 1.5 秒）。重启后心跳恢复，原告警和审计记录仍在。"
        );
      } finally {
        watch.kill("SIGTERM");
        await exit;
      }
    },
  );
  await check(
    "个人与团队账号切换隔离",
    "两套测试账号标识 / 独立数据库",
    async () => {
      const personal = cfg.accountId;
      try {
        cfg.accountId = "100000000002";
        await start();
        const second = (await state()).data;
        assert(!second.incidents.some((a) => a.id === incidentId));
        assert(!second.resources.some((r) => r.group === "账号账单"));
        assert.notEqual(second.realm, incidentId.split("-").at(-1));
        const legacy = await exchange(
          "/api/collector/ack",
          { eventId: randomUUID(), id: incidentId, memberId: "qa-owner" },
          callback,
        );
        assert.equal(legacy.code, 404);
        assert.equal(
          (
            await exchange("/api/action", {
              mode: "live",
              action: "verify",
              id: incidentId,
            })
          ).code,
          404,
        );
      } finally {
        cfg.accountId = personal;
        await start();
      }
      assert((await state()).data.incidents.some((a) => a.id === incidentId));
      return "用两个测试账号复用同一项目编号，分别打开工作台。原账号的告警、账单和回调不可跨账号读取，返回原账号后记录完整。";
    },
  );
  let stopResults;
  let riskResults;
  const riskChecks = () => (riskResults ??= verifyRiskScopes());
  await check(
    "按范围启用停服风险监测",
    "三个身份 / 工作台与真实回环读取",
    async () => (await riskChecks()).enable,
  );
  await check(
    "巡检周期、时效与续费复核",
    "两组独立配置 / 实际调度时钟",
    async () => (await riskChecks()).cadence,
  );
  await check(
    "账号与实例欠费的范围和接手权限",
    "分范围采集 / SQLite",
    async () => (await riskChecks()).debt,
  );
  let accessResult, branches;
  const access = () => (accessResult ??= verifyAccessAndCosts()),
    governance = () => (branches ??= verifyGovernanceBranches());
  await check(
    "申请修订、生效失败与无项目权限成员",
    "隔离工作台 / 多个实际会话身份",
    async () => (await access()).access,
  );
  await check(
    "四笔账单、交接与审计可见范围",
    "两项目 / 同账期 SQLite 明细",
    async () => (await access()).finance,
  );
  await check(
    "纳管清单、分级阈值与通知计时",
    "工作台 HTTP / 默认和项目时限",
    verifyMonitoring,
  );
  await check(
    "四类单步修复与真实业务复查",
    "实际 HTTP 故障 / 超时 8 秒",
    verifyRepairOutcomes,
  );
  await check(
    "证书交接时点与入口变更",
    "本机执行器 / 两组到期窗口",
    async () => (await governance()).cert,
  );
  await check(
    "同域暂停、影响复核与恢复目标",
    "本机执行器 / 隔离影响范围",
    async () => (await governance()).domain,
  );
  await check(
    "镜像扫描失败与清理规则隔离",
    "本机扫描接收器 / 独立 SQLite",
    async () => (await governance()).images,
  );
  await check(
    "只读补跑、有效期边界与旧待办迁移",
    "重启的隔离工作台 / 毫秒边界",
    verifyContinuity,
  );
  let periodic;
  const recovery = () => (periodic ??= verifyPeriodicRecovery());
  await check(
    "镜像发现的漏跑时段与单次补跑",
    "独立工作台 / 并发唤醒与实际重启",
    async () => (await recovery()).discovery,
  );
  await check(
    "巡检、证书与备份的恢复调度",
    "持久计划 / 中断采集与写入保护",
    async () => (await recovery()).governance,
  );
  const outcomes = () => (stopResults ??= verifyStops());
  await check(
    "撤权后立即安全停止",
    "三个工作台身份 / 本机执行器",
    async () => (await outcomes()).quick,
  );
  await check(
    "撤权后在安全边界停止",
    "四项并发备份 / 执行器持久回执",
    async () => (await outcomes()).checkpoint,
  );
  await check(
    "审计保留期与清理边界",
    "隔离 SQLite / 毫秒边界",
    verifyRetention,
  );
  await check("从企微处置卡复测到业务恢复", "独立项目 / 真实本机 HTTP / 回环企微", () =>
    verifyAlertCard({ cfg, f, start, state, act, exchange, until, origin }));
  await check("企微阻断与调度停摆的独立发现", "两个本地进程 / 回环企微与兜底接收器", verifyIndependentChannel);
  await check("工作台重启与主机采集授权回收", "隔离工作台 / 独立采集进程与私有管道", verifyCollectorContinuity);
  await check("HTTPS 证书更换后原告警恢复", "隔离工作台 / 真实 TLS、HTTP 与业务标记", () =>
    verifyHttpsRecovery({ root, env, cfg, start, state, act, until }));
  await check("人工核实解除与重新启用告警", "隔离工作台 / 真实 HTTP 巡检与只读角色", verifyIncidentReview);
  await check("企微会话内处置与结果回执", "企微加密回环 / 本地 HTTP 探针 / 重启", verifyWecomActions);
} catch (err) {
  report.checks.push({
    name: phase || "初始化隔离环境",
    status: "失败",
    environment: "本机联调",
    elapsed: 0,
    detail: String(err.message).slice(0, 300),
  });
} finally {
  await stop().catch(() => {});
  await img?.cleanup().catch(() => {});
  if (hostAgent) await close(hostAgent);
  await engineTunnel?.close().catch(() => {});
  await vm?.cleanup().catch(() => {});
  await f.cleanup();
  await restTestGuests();
  report.finished = Date.now();
  report.status = report.checks.some((x) => x.status === "失败")
    ? "有失败"
    : "完成";
  await save();
  if (!process.env.OPS_LAB_REPORT) console.log(JSON.stringify(report, null, 2));
  if (!reportPath.startsWith(root + "/") || !process.env.OPS_LAB_REPORT)
    await rm(root, { recursive: true, force: true });
  process.exitCode = report.status === "完成" ? 0 : 1;
}
