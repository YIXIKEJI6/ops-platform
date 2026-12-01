import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { emptyWorkspace } from "../src/domain/model.ts";
import { monitorInventory } from "../src/domain/monitor-inventory.ts";
import { hostMemoryCapacity } from "../src/domain/host-observation.ts";
import { hostKey, monitorBatchRevision, monitorEnabled } from "../src/domain/monitoring.ts";
import { displayTrendReading, trendReadingAt } from "../src/domain/resource-trend.ts";
import { visibleData } from "../server/access.ts";
import { monitoringState, storeMonitoringCloud } from "../server/monitoring-cloud.ts";
import { recordSshSnapshot } from "../server/import-ssh-snapshot.ts";
import {
  canNotifyMonitoring, evaluateMonitoring, monitorBatchAction, monitorRuleAction, monitorRuleRemoval,
  monitoringView, recordCustomMetric,
} from "../server/monitoring.ts";
import { observe as legacyObserve } from "../server/rules.ts";
import { waitFor } from "../server/lab/governance.mjs";
import { startMonitoringLab } from "../server/lab/monitoring.mjs";

const project = { id: "ops", name: "运维联调", owner: "主责", backup: "备值" };
const target = "i-monitor", accountId = "1234567890000123";
const config = {
  accountId, projects: [project], operator: "管理员", administrators: ["管理员"],
  keyMinutes: 15, urgentMinutes: 5, routes: [], contacts: { 管理员: {}, 主责: {}, 备值: {}, 读者: {} },
  ecs: [{ project: project.id, region: "cn-hangzhou", instances: [target] }],
  roleGrants: ["主责", "备值"].map((member) => ({ member, project: project.id, target: accountId, operation: "cost" })),
};
const start = Date.now();
test("资源趋势百分比四舍五入为两位小数并补零", () => {
  for (const [value, expected] of [
    [41.62, "41.62%"], [38.007, "38.01%"], [72.6559, "72.66%"],
    [1.005, "1.01%"], [41.624, "41.62%"], [9.9, "9.90%"], [0, "0.00%"], [100, "100.00%"],
  ]) assert.equal(displayTrendReading(value, "%"), expected);
  assert.equal(displayTrendReading(1.2345, "GB"), "1.2345 GB");
});
const samples = { project: project.id, target: project.id, metric: "api.p95", unit: "ms" };
const customRule = {
  project: project.id, target: project.id, metric: "custom", name: "API P95 响应慢", owner: "主责", backup: "备值",
  enabled: true, level: "关键", comparison: "gte", threshold: 800, duration: 300, recoverAt: 750,
  recoverDuration: 120, notifyRecovery: true, unit: "ms", period: 60, metricKey: "api.p95",
};
const observe = (state, at, value) => {
  recordCustomMetric(state, config, { ...samples, observedAt: at, value }, at);
  evaluateMonitoring(state, config, at);
};

test("自定义规则验证权限、连续时长、乱序和恢复，并把连续异常归到同一单", () => {
  const s = emptyWorkspace(start);
  assert.throws(() => monitorRuleAction(s, { ...config, operator: "读者" }, customRule, start, false), /无权/);
  assert.throws(() => recordCustomMetric(s, config, { ...samples, observedAt: start, value: 920 }, start), /尚未/);
  assert.match(monitorRuleAction(s, config, customRule, start, false), /规则已保存/);
  const rule = Object.values(s.monitoring.rules)[0];
  const readRule = (at) => monitoringView(s, config, at).rules.find((item) => item.id === rule.id);
  assert.equal(readRule(start).preflight.state, "pending");
  assert.throws(() => monitorRuleAction(s, config, { ...rule, expected: "stale" }, start, false), /已更新/);
  assert.throws(() => recordCustomMetric(s, config, { ...samples, unit: "%", observedAt: start, value: 90 }, start), /单位/);
  observe(s, start + 1000, 921);
  assert.equal(readRule(start + 1000).preflight.state, "ready");
  for (let i = 0; i < 5; i++) observe(s, start + (3 + i) * 60000, 930);
  assert.equal(s.incidents.length, 0);
  const hit = start + 8 * 60000;
  observe(s, hit, 930);
  observe(s, hit + 60000, 935);
  assert.equal(s.incidents.length, 1);
  assert.equal(s.incidents[0].notices.length, 1);
  assert.equal(s.incidents[0].notices[0].person, "主责");
  assert.throws(() => observe(s, hit, 901), /更新/);
  for (let i = 2; i <= 4; i++) observe(s, hit + i * 60000, 740);
  assert.equal(s.incidents[0].status, "已恢复");
  assert.equal(s.incidents[0].notices.filter((n) => n.stage === "恢复回执").length, 1);
});

test("规则首次预检、手动等级与采集中断使用真实样本，改单位后重新验证", () => {
  const s = emptyWorkspace(start);
  const setup = { ...customRule, level: "关键", levelMode: "manual", urgent: 850, duration: 0, recoverDuration: 0 };
  const preview = monitorRuleAction(s, config, setup, start, true);
  assert.equal(preview.preflight.state, "pending");
  assert.equal(s.monitoring, undefined);
  assert.match(monitorRuleAction(s, config, setup, start, false), /待接入/);
  const rule = Object.values(s.monitoring.rules)[0];
  const view = (at) => monitoringView(s, config, at).rules.find((item) => item.id === rule.id);
  const sampled = start + 1000;
  observe(s, sampled, 940);
  assert.equal(view(sampled).preflight.latest.value, 940);
  assert.equal(s.incidents[0].level, "关键");
  assert.equal(s.incidents[0].notices[0].person, "主责");
  const overdue = sampled + 181000;
  evaluateMonitoring(s, config, overdue);
  assert.equal(s.incidents[0].status, "待接手");
  assert.deepEqual([view(overdue).preflight.state, view(overdue).preflight.lastValidAt], ["interrupted", sampled]);
  const changed = { ...setup, id: rule.id, expected: rule.version, unit: "seconds" };
  assert.equal(monitorRuleAction(s, config, changed, overdue, true).preflight.state, "pending");
  assert.match(monitorRuleAction(s, config, changed, overdue, false), /待接入/);
  assert.equal(view(overdue).preflight.lastValidAt, undefined);
  recordCustomMetric(s, config, { ...samples, observedAt: overdue + 1000, unit: "seconds", value: 10 }, overdue + 1000);
  evaluateMonitoring(s, config, overdue + 1000);
  assert.equal(s.incidents[0].status, "已恢复");
});

test("公网带宽百分比预检确认上限，按量付费实例不参与续费告警", () => {
  const s = emptyWorkspace(start);
  const state = monitoringState(s), key = hostKey(project.id, target);
  const rule = (metric, c = config) => monitoringView(s, c, start).rules.find((item) => item.metric === metric);
  assert.equal(rule("inbound", { ...config, accountId: undefined }).preflight.detail, "阿里云账号未绑定");
  state.inbound[key] = [{ at: start, value: 80 }];
  assert.ok(rule("inbound").preflight.checks.some((check) => check.label === "入向带宽上限" && check.state === "待验证"));
  assert.equal(rule("inbound").preflight.state, "pending");
  state.inbound[key][0].limit = 100;
  assert.equal(rule("inbound").preflight.latest.value, 80);
  assert.equal(rule("inbound").preflight.state, "ready");
  state.expiry[key] = { at: start, postpaid: true };
  assert.equal(rule("renewal").preflight.state, "notApplicable");
  evaluateMonitoring(s, config, start);
  assert.equal(s.incidents.length, 0);
});

test("折线读取最近有效采样并保留缺采区间，真实零值可读取", () => {
  const points = [{ at: 100, value: 0 }, { at: 200, value: 22 }, { at: 800, value: 10 }];
  assert.equal(trendReadingAt(points, 137, 135, 15)?.value, 0);
  assert.equal(trendReadingAt(points, 205, 135, 15)?.at, 200);
  assert.equal(trendReadingAt(points, 400, 135, 15), undefined);
  assert.equal(trendReadingAt(points, 830, 135, 15), undefined);
});

test("内存容量从有效采样建规则，按十进制 GB 评估并可定位或恢复原规则", () => {
  const s = emptyWorkspace(start);
  const c = { ...config, sshMonitors: [{ project: project.id, instanceId: target }] };
  const sample = (at, available, total = 4_000_000) => {
    recordSshSnapshot(s, c, project.id, {
      instanceId: target, region: config.ecs[0].region, vendor: "Alibaba Cloud", system: "Linux",
      observedAt: at, vcpu: 2, memoryKiB: total, rootDiskKiB: 40_000_000, uptimeSeconds: 99,
      samples: [{ at, cpu: 15, mem: (1 - available / total) * 100, disk: 45, memoryAvailableKiB: available }],
    }, at);
  };
  const items = (now) => monitorInventory({ data: s, monitoring: monitoringView(s, c, now) }, project.id, now);
  const capacity = (now) => items(now).filter((item) => item.name === "内存容量");
  const payload = {
    ...customRule, target, metric: "memoryCapacity", name: "可用内存容量不足", unit: "GB",
    comparison: "lte", threshold: 0.5, duration: 120, recoverAt: undefined, recoverDuration: 0, levelMode: "default",
  };
  sample(start, 500_000);
  assert.equal(monitoringView(s, c, start).rules.some((rule) => rule.metric === "memoryCapacity"), false);
  const [candidate] = capacity(start);
  assert.deepEqual(candidate.create.latest, { at: start, value: 0.512, unit: "GB" });
  assert.equal(capacity(start + 331_000)[0].create, undefined);
  assert.equal(monitorRuleAction(s, c, payload, start + 331_000, true).preflight.state, "pending");
  const preview = monitorRuleAction(s, c, payload, start, true);
  assert.deepEqual(preview.preflight.latest, candidate.create.latest);
  assert.equal(preview.preflight.state, "ready");
  assert.match(monitorRuleAction(s, c, payload, start + 1, false), /已启用/);
  assert.throws(() => monitorRuleAction(s, c, payload, start + 1, false), /已有可用内存容量规则/);

  for (const offset of [60_000, 120_000, 180_000]) {
    sample(start + offset, 300_000);
    evaluateMonitoring(s, c, start + offset);
    assert.equal(s.incidents.filter((item) => item.monitoring?.metric === "memoryCapacity").length,
      offset === 180_000 ? 1 : 0);
  }
  const incident = s.incidents.find((item) => item.monitoring?.metric === "memoryCapacity");
  assert.equal(incident.level, "关键");
  assert.ok(incident.notices.some((notice) => notice.person === "主责" && notice.channel === "企业微信"));

  const now = start + 240_000;
  sample(now, 195_000, 500_000);
  assert.deepEqual(hostMemoryCapacity(s.resources.find((item) => item.code === target && item.group === "ECS 主机")).points[0],
    { at: start, value: 0.512 });
  const rule = monitoringView(s, c, now).rules.find((item) => item.metric === "memoryCapacity");
  assert.equal(rule.latest.value, 0.19968);
  const [configured] = capacity(now);
  assert.equal(capacity(now).length, 1);
  assert.deepEqual(configured.link, { view: "alerts", group: "rules", id: rule.id });
  assert.equal(configured.create, undefined);
  monitorRuleRemoval(s, c, { id: rule.id, expected: rule.version }, now, true);
  assert.equal(capacity(now)[0].link.group, "removed");
  assert.equal(capacity(now)[0].create, undefined);
});

test("跨系统逐对象预检，只更新明确的已有规则，并拒绝已变化的批次", () => {
  const s = emptyWorkspace(start);
  const other = { id: "other", name: "另一个系统", owner: "其他责任人", backup: "" };
  const empty = { id: "empty", name: "尚未纳管主机", owner: "其他责任人", backup: "" };
  const c = {
    ...config, projects: [project, other, empty], contacts: { ...config.contacts, 其他责任人: {} },
    ecs: [{ ...config.ecs[0], cloudMonitor: true }, { project: other.id, region: "cn-hangzhou", instances: ["i-other"], cloudMonitor: true }],
  };
  s.resources.push({ id: "host", project: project.id, code: target, group: "ECS 主机", name: "联调主机",
    cloudSamples: [{ at: start, cpu: 50 }] });
  const input = { ...customRule, metric: "cpu", projects: [project.id, other.id, empty.id], name: "CPU 告警",
    unit: "%", threshold: 85, recoverAt: 75, urgent: 95 };
  const result = monitorBatchAction(s, c, input, start, true);
  assert.deepEqual(result.batch.map((item) => item.preflight?.state ?? item.effect), ["ready", "pending", "跳过"]);
  assert.equal(s.monitoring, undefined);
  assert.throws(() => monitorBatchAction(s, { ...c, operator: "读者" }, input, start, true), /无权/);
  const current = monitoringView(s, c, start).rules.find((item) => item.project === project.id && item.metric === "cpu");
  monitorRuleAction(s, c, { ...current, expected: current.version, threshold: 90 }, start + 1, false);
  assert.throws(() => monitorBatchAction(s, c, { ...input, expectedBatch: monitorBatchRevision(result.batch) }, start + 2, false), /已变化/);
  assert.equal(Object.keys(s.monitoring.rules).length, 1);
  const again = monitorBatchAction(s, c, input, start + 3, true);
  const saved = monitorBatchAction(s, c, { ...input, expectedBatch: monitorBatchRevision(again.batch) }, start + 3, false);
  assert.match(saved.message, /已应用 2 条规则/);
  const rules = Object.values(s.monitoring.rules);
  assert.deepEqual(rules.map((item) => [item.project, item.owner, item.threshold]),
    [[project.id, "主责", 85], [other.id, "其他责任人", 85]]);
  assert.equal(s.incidents.length, 0);
});

test("移除规则保留活跃告警和原始样本，停止通知且可恢复", () => {
  const s = emptyWorkspace(start);
  monitorRuleAction(s, config, { ...customRule, duration: 0 }, start, false);
  const stored = Object.values(s.monitoring.rules)[0];
  observe(s, start + 1000, 920);
  const a = s.incidents[0];
  const remove = { id: stored.id, expected: stored.version };
  assert.throws(() => monitorRuleRemoval(s, { ...config, operator: "读者" }, remove, start + 2000, true), /无权/);
  monitorRuleRemoval(s, config, remove, start + 2000, true);
  evaluateMonitoring(s, config, start + 2000);
  const archived = s.monitoring.rules[stored.id];
  assert.equal(monitorEnabled(archived), false);
  assert.equal(a.notificationPaused, true);
  assert.equal(a.notices[0].status, "已取消");
  assert.equal(canNotifyMonitoring(s, config, a, "主责", start + 3000), false);
  observe(s, start + 3000, 980);
  assert.equal(a.count, 1);
  assert.equal(Object.values(s.monitoring.custom)[0].length, 2);
  assert.throws(() => monitorRuleRemoval(s, config, remove, start + 4000, false), /已更新/);
  monitorRuleRemoval(s, config, { id: stored.id, expected: archived.version }, start + 4000, false);
  observe(s, start + 5000, 910);
  assert.equal(monitorEnabled(s.monitoring.rules[stored.id]), true);
  assert.equal(a.notificationPaused, false);
  assert.equal(a.count, 2);
});

test("额度读取失败独立触发数据告警，费用明细只给有权账号责任人", () => {
  const s = emptyWorkspace(start);
  const sample = (offset, value) => {
    const at = start + offset * 300000;
    const balance = typeof value === "number" ? { at, value, unit: "CNY" } : { issue: "阿里云额度查询返回 HTTP 403" };
    storeMonitoringCloud(s, { at, balance, expiry: {}, inbound: {} });
    evaluateMonitoring(s, config, at);
  };
  sample(0, 70);
  sample(1);
  sample(2);
  assert.deepEqual(s.incidents.map((a) => a.monitoring.metric), ["balance"]);
  sample(3);
  assert.deepEqual(s.incidents.map((a) => a.monitoring.metric), ["billingGap", "balance"]);
  assert.equal(s.incidents.find((a) => a.monitoring.metric === "balance").status, "待接手");
  const balance = s.incidents.find((a) => a.monitoring.metric === "balance");
  assert.equal(canNotifyMonitoring(s, config, balance, "读者"), false);
  const viewer = structuredClone(s);
  visibleData(viewer, { ...config, operator: "读者", readers: [project.id] });
  assert.equal(viewer.incidents.length, 0);
  assert.equal(viewer.monitoring, undefined);
  sample(4, -2);
  assert.equal(s.incidents.find((a) => a.monitoring.metric === "arrears").level, "紧急");
  sample(5, 400);
  assert.equal(s.incidents.filter((a) => a.status === "已恢复").length, 3);
});

test("同一资源按 7、3、1 天提醒，读取缺失保留原单，确认新到期时间后恢复", () => {
  const s = emptyWorkspace(start), day = 86400000;
  const state = monitoringState(s), key = hostKey(project.id, target);
  const expiration = start + 6 * day;
  const set = (at, expires) => {
    state.expiry[key] = { at, expires };
    evaluateMonitoring(s, config, at);
  };
  set(start, expiration);
  set(start + 3 * day, expiration);
  set(start + 5 * day, expiration);
  evaluateMonitoring(s, config, start + 5 * day);
  const renewal = s.incidents[0];
  assert.equal(s.incidents.length, 1);
  assert.equal(renewal.notices.length, 3);
  assert.equal(renewal.level, "紧急");
  set(start + 5 * day + 1000);
  assert.equal(renewal.status, "待接手");
  const unavailable = monitoringView(s, config, start + 5 * day + 1000).rules.find((item) => item.metric === "renewal");
  assert.equal(unavailable.preflight.state, "interrupted");
  assert.equal(unavailable.preflight.lastValidAt, start + 5 * day);
  set(start + 5 * day + 2000, expiration + 365 * day);
  assert.equal(renewal.status, "已恢复");
});

test("保留旧版独立 SSH 采集时，页面新阈值接续原单并屏蔽旧规则重复通知", () => {
  const s = emptyWorkspace(start);
  const oldRule = "CPU 使用率";
  const c = { ...config,
    sshMonitors: [{ project: project.id, instanceId: target }],
    routes: [{ project: project.id, target, rule: oldRule, sshMetric: "cpu",
      threshold: { key: 80, urgent: 95, direction: "above", unit: "%" } }],
  };
  const oldSignal = (at) => legacyObserve(s, "live", project, {
    eventId: randomUUID(), project: project.id, target, rule: oldRule, title: oldRule,
    observedAt: at, level: "关键", status: "异常", detail: "CPU 90%，关键 / 紧急阈值 80% / 95%",
  }, { key: 15, urgent: 5 }, at);
  const original = oldSignal(start);
  const preset = monitoringView(s, c).rules.find((r) => r.metric === "cpu");
  monitorRuleAction(s, c, { ...preset, expected: preset.version, threshold: 93 }, start + 1, false);
  const duplicate = oldSignal(start + 3);
  assert.notEqual(duplicate.id, original.id);
  const managed = s.incidents.find((a) => a.id === original.id);
  assert.equal(managed.monitoring.id, preset.id);
  assert.equal(canNotifyMonitoring(s, c, s.incidents.find((a) => a.id === duplicate.id), "主责"), false);
  s.resources.push({ id: "host", project: project.id, code: target, group: "ECS 主机", module: "resources",
    sshSnapshot: { samples: [{ at: start + 3, cpu: 90, mem: 40, disk: 20 }] } });
  evaluateMonitoring(s, c, start + 3);
  assert.equal(managed.status, "已恢复");
  const view = structuredClone(s);
  visibleData(view, c);
  assert.deepEqual(view.incidents.map((a) => a.id), [original.id]);
});

test("隔离工作台连通阿里云只读接口、规则 API、指标上报与指定人的企微回执", { timeout: 55000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "yunxun-monitoring-"));
  let lab;
  try {
    lab = await startMonitoringLab(dir);
    await waitFor(() => lab.messages.length >= 4, "额度、续费和主机企微卡片", 20000);
    assert.ok(["GetCallerIdentity", "QueryAccountBalance", "DescribeInstances", "DescribeInstanceMonitorData", "DescribeMetricList"]
      .every((action) => lab.calls.includes(action)));
    const initial = await lab.snapshot();
    assert.equal(initial.monitoring.billing.issue, undefined);
    assert.ok(initial.monitoring.inbound[hostKey(lab.project, lab.instance)].some((p) => p.value === 86 && p.limit === 100));
    assert.deepEqual(new Set(lab.messages.map((p) => p.touser)), new Set(["demo-primary", "demo-resource", "demo-finance"]));
    assert.equal(lab.messages.filter((p) => p.touser === "demo-finance").length, 1);
    assert.ok(lab.messages.find((p) => p.touser === "demo-resource").template_card.jump_list.some((p) => p.title === "打开续费页面"));
    const rule = { ...customRule, levelMode: "manual", level: "紧急",
      project: lab.project, target: lab.project, owner: "项目值班人", backup: "后备值守", duration: 0, recoverDuration: 0 };
    assert.equal((await lab.act("monitorPreview", rule)).preflight.state, "pending");
    assert.match((await lab.act("monitorRule", rule)).message, /已保存.*待接入/);
    const id = (await lab.snapshot()).monitoring.rules.find((item) => item.metric === "custom").id;
    const send = async (value, token = lab.token, eventId = randomUUID()) => fetch(lab.origin + "/api/collector/custom-metric", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: JSON.stringify({ ...samples, project: lab.project, target: lab.project, value, observedAt: Date.now(), eventId }),
    });
    assert.equal((await send(920, "wrong-token")).status, 403);
    const eventId = randomUUID();
    await delay(5);
    assert.equal((await send(920, lab.token, eventId)).status, 200);
    assert.equal((await send(920, lab.token, eventId)).status, 200);
    const active = await waitFor(async () => (await lab.state()).incidents.find((a) =>
      a.monitoring?.metric === "custom" && a.notices[0]?.status === "接口受理"), "自定义指标送达隔离企微接收端", 12000);
    assert.equal(active.count, 1);
    assert.equal(active.owner, "项目值班人");
    assert.equal(active.level, "紧急");
    const checked = await lab.act("monitorRecheck", { id });
    assert.equal(checked.preflight.state, "ready");
    assert.equal(checked.preflight.latest.unit, "ms");
    assert.match(checked.trigger, /紧急告警/);
    assert.equal((await send(725)).status, 200);
    const recovery = await waitFor(async () => (await lab.state()).incidents.find((a) =>
      a.id === active.id && a.status === "已恢复" && a.notices.some((n) => n.stage === "恢复回执" && n.status === "接口受理")),
    "同一告警恢复回执", 12000);
    assert.equal(recovery.id, active.id);
  } finally {
    await lab?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
