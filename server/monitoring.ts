import { randomUUID } from "node:crypto";
import type { Incident, Notice, Workspace } from "../src/domain/model.ts";
import { isActiveIncident } from "../src/domain/model.ts";
import { hostMemoryCapacity, sshSampleGap } from "../src/domain/host-observation.ts";
import {
  accountMetric, batchMonitorMetrics, compare, comparisons, displayReading, hostKey, legacyMonitorId,
  monitorBatchRevision, monitorEnabled, monitorLevelMode, monitorMetricKey, monitorMetrics, ruleCondition,
  supersededMonitorRule, type Comparison, type MonitorBatchItem, type MonitorBatchPreview, type MonitorMetric,
  type MonitorPoint, type MonitorPreflight, type MonitorRule, type MonitorRulePreview, type MonitorTarget, type MonitoringView,
} from "../src/domain/monitoring.ts";
import { authority, canReadMonitorAccount } from "./access.ts";
import type { LiveConfig } from "./config.ts";
import { inventoryReady } from "./aliyun.ts";
import { billingProject, cloudFreshness, monitoringState } from "./monitoring-cloud.ts";
import { audit, observe, Problem, queueNotices } from "./rules.ts";

const hostMetrics = ["inbound", "memory", "cpu", "disk", "memoryCapacity"] as const;
const financeMetrics = ["balance", "arrears", "billingGap"] as const;
const wecom: Incident["channelRules"] = { key: ["企业微信"], urgent: ["企业微信"] };
const renewals = [7, 3, 1];
const formatTime = (at: number) => new Date(at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
const defaultLevel = (metric: MonitorMetric) => metric === "arrears" ? "紧急" : "关键";
const defaultUrgent = (metric: MonitorMetric, comparison: Comparison, threshold: number) => {
  const limit = metric === "memory" && (comparison === "lt" || comparison === "lte") ? 5 :
    (metric === "cpu" || metric === "disk") && (comparison === "gt" || comparison === "gte") ? 95 : undefined;
  return limit !== undefined && limit !== threshold && compare(limit, comparison, threshold) ? limit : undefined;
};
const resultLevel = (rule: MonitorRule, urgent: boolean) =>
  urgent && rule.levelMode !== "manual" ? "紧急" : rule.level;

type Scope = Omit<MonitorTarget, "recipients">;
type Source = { points: MonitorPoint[]; gap: number; fresh: number; label: string; issue?: string };
type NativeRule = MonitorRule & { legacyRule?: string; legacySource?: "ssh" | "cloud" };

const nativeId = (project: string, target: string, metric: MonitorMetric) =>
  "preset:" + monitorMetricKey(project, target, metric);

function scopes(s: Workspace, c: LiveConfig): Scope[] {
  const result = new Map<string, Scope>();
  const add = (project: string, id: string, name: string, metrics: MonitorMetric[]) => {
    const key = hostKey(project, id);
    const old = result.get(key);
    if (old) old.metrics = [...new Set([...old.metrics, ...metrics])];
    else result.set(key, { project, id, name, metrics });
  };
  for (const p of c.projects) add(p.id, p.id, p.name, ["custom"]);
  for (const e of c.ecs ?? []) {
    for (const id of e.instances) {
      const ssh = c.sshMonitors?.some((v) => v.project === e.project && v.instanceId === id);
      const host = s.resources.find((v) => v.project === e.project && v.code === id && v.group === "ECS 主机");
      add(e.project, id, host?.name || id,
        ["inbound", "renewal", "custom", ...(ssh ? ["cpu", "memory", "disk", "memoryCapacity"] as const :
          e.cloudMonitor ? ["cpu", "memory"] as const : [])]);
    }
  }
  for (const r of c.routes)
    if (!["实例到期", "云侧欠费"].includes(r.rule))
      add(r.project, r.target, r.target, ["custom"]);
  const billing = billingProject(c);
  if (billing && c.accountId) add(billing.id, c.accountId, "已绑定阿里云账号", [...financeMetrics]);
  return [...result.values()];
}

function canRead(
  s: Workspace, c: LiveConfig, project: string, target: string, metric: MonitorMetric, actor = c.operator, now = Date.now(),
) {
  return !!authority(s, c, actor, project, target, "view", now) &&
    (!accountMetric(metric) || canReadMonitorAccount(s, c, project, target, actor, now));
}

function canEdit(s: Workspace, c: LiveConfig, scope: Scope, metric: MonitorMetric) {
  return canRead(s, c, scope.project, scope.id, metric) && (
    !!authority(s, c, c.operator, scope.project, scope.id, "manage") ||
    c.projects.some((p) => p.id === scope.project && p.personal && p.owner === c.operator &&
      authority(s, c, c.operator, p.id, scope.id, "operate"))
  );
}

function recipients(s: Workspace, c: LiveConfig, scope: Scope, metric: MonitorMetric) {
  const p = c.projects.find((x) => x.id === scope.project);
  const members = [...new Set([p?.owner ?? "", p?.backup ?? "", ...Object.keys(c.contacts)])];
  return members.filter((name) =>
    canRead(s, c, scope.project, scope.id, metric, name) &&
    authority(s, c, name, scope.project, scope.id, "operate"));
}

function preset(s: Workspace, c: LiveConfig, scope: Scope, metric: MonitorMetric): MonitorRule {
  const project = c.projects.find((v) => v.id === scope.project)!;
  const people = recipients(s, c, scope, metric);
  const owner = people.includes(project.owner) ? project.owner : "";
  const backup = owner && people.includes(project.backup) ? project.backup : "";
  const duration = metric === "disk" ? 600 : hostMetrics.some((v) => v === metric) || metric === "custom" ? 300 : 0;
  const comparison = metric === "memoryCapacity" ? "lte" :
    metric === "memory" || metric === "arrears" || metric === "balance" ? "lt" : "gte";
  const threshold = metric === "memoryCapacity" ? 0.5 : metric === "memory" ? 20 : metric === "cpu" ? 85 :
    metric === "balance" ? 200 : metric === "billingGap" ? 3 :
      metric === "arrears" || metric === "renewal" ? 0 : 80;
  return {
    id: nativeId(scope.project, scope.id, metric),
    project: scope.project, target: scope.id, metric, name: monitorMetrics[metric],
    enabled: true, owner, backup,
    level: defaultLevel(metric), comparison, threshold, urgent: defaultUrgent(metric, comparison, threshold),
    unit: metric === "memoryCapacity" ? "GB" : metric === "balance" || metric === "arrears" ? s.monitoring?.balance?.last?.unit ?? "CNY" :
      metric === "billingGap" || metric === "renewal" || metric === "custom" ? "" : "%",
    duration, recoverDuration: duration, notifyRecovery: true,
    ...(metric === "renewal" && { renewalDays: renewals }),
    version: "default", savedAt: 0,
  };
}

function rulesFor(s: Workspace, c: LiveConfig, available = scopes(s, c)): NativeRule[] {
  const overrides = s.monitoring?.rules ?? {};
  const rules = new Map<string, NativeRule>();
  for (const scope of available) {
    for (const metric of scope.metrics) {
      if (metric === "custom" || metric === "memoryCapacity") continue;
      if (metric === "renewal" && c.routes.some((r) => r.project === scope.project && r.target === scope.id && r.rule === "实例到期"))
        continue;
      const key = metric === "memory" ? "mem" : metric;
      const legacy = hostMetrics.some((v) => v === metric)
        ? c.routes.filter((r) => r.project === scope.project && r.target === scope.id &&
          (r.sshMetric === key || r.cloudMetric === key) && r.threshold)
        : [];
      if (legacy.length) {
        for (const route of legacy) {
          const id = legacyMonitorId(scope.project, scope.id, route.rule);
          const threshold = route.threshold!;
          const invert = metric === "memory";
          const saved = Object.hasOwn(overrides, id) ? overrides[id] : undefined;
          rules.set(id, {
            ...preset(s, c, scope, metric),
            id, name: metric === "memory" ? monitorMetrics.memory : route.rule,
            comparison: (threshold.direction === "above") !== invert ? "gte" : "lte",
            threshold: invert ? 100 - threshold.key : threshold.key,
            urgent: invert ? 100 - threshold.urgent : threshold.urgent,
            duration: 0, recoverDuration: 0, notifyRecovery: false,
            ...saved, legacyRule: route.rule, legacySource: route.sshMetric ? "ssh" : "cloud",
          });
        }
      } else {
        const rule = preset(s, c, scope, metric);
        rules.set(rule.id, overrides[rule.id] ?? rule);
      }
    }
  }
  for (const rule of Object.values(overrides))
    if (rule.id.startsWith("rule:") &&
        available.some((p) => p.project === rule.project && p.id === rule.target && p.metrics.includes(rule.metric)))
      rules.set(rule.id, rule);
  return [...rules.values()];
}

function scalarSource(s: Workspace, rule: NativeRule): Source {
  const state = s.monitoring;
  if (rule.metric === "inbound") {
    const all = state?.inbound[hostKey(rule.project, rule.target)] ?? [];
    const latest = all.at(-1);
    const points = rule.unit === "%" ? all.flatMap((p) =>
      p.limit && p.limit > 0 && Number.isFinite(p.limit) ? [{ at: p.at, value: p.value / p.limit * 100 }] : []) : all;
    return { points, gap: 90_000, fresh: cloudFreshness, label: "阿里云 ECS 公网入向",
      issue: rule.unit === "%" && latest && points.at(-1)?.at !== latest.at
        ? "缺少可信公网入向带宽上限，可改用 Mbps 阈值" : undefined };
  }
  if (rule.metric === "balance" || rule.metric === "arrears") {
    const read = state?.balance;
    const sameUnit = rule.metric === "arrears" || rule.unit === read?.last?.unit;
    return {
      points: read?.last && !read.issue && sameUnit ? [read.last] : [],
      gap: cloudFreshness, fresh: cloudFreshness, label: "阿里云资金账户",
      issue: read?.issue || (read?.last && !sameUnit ? "当前账号币种已变化，请复核阈值" : undefined),
    };
  }
  if (rule.metric === "custom") {
    const period = (rule.period ?? 60) * 1000;
    const key = monitorMetricKey(rule.project, rule.target, rule.metricKey!);
    const sameUnit = !state?.rules[rule.id] || state.rules[rule.id].metricKey !== rule.metricKey ||
      state.rules[rule.id].unit === rule.unit;
    return { points: sameUnit ? state?.custom[key] ?? [] : [],
      gap: Math.round(period * 1.5), fresh: period * 3, label: "自定义采集 · " + rule.metricKey,
      issue: sameUnit ? undefined : "请按新单位上报样本" };
  }
  const host = s.resources.find((r) => r.project === rule.project && r.code === rule.target && r.group === "ECS 主机");
  if (rule.metric === "memoryCapacity") return { ...hostMemoryCapacity(host), label: "ECS 主机 · SSH 只读采样" };
  const ssh = host?.sshSnapshot?.samples;
  const cloud = host?.cloudSamples;
  const useSsh = rule.legacySource === "ssh" ||
    (rule.legacySource !== "cloud" && (!!ssh?.length && (rule.metric === "disk" || (ssh.at(-1)?.at ?? 0) >= (cloud?.at(-1)?.at ?? 0))));
  const points = (useSsh ? ssh : cloud)?.flatMap((p) => {
    const value = rule.metric === "memory" ? p.mem === undefined ? undefined : 100 - p.mem :
      rule.metric === "disk" ? ("disk" in p ? p.disk : undefined) : p.cpu;
    return typeof value === "number" && Number.isFinite(value) ? [{ at: p.at, value }] : [];
  }) ?? [];
  const gap = useSsh ? sshSampleGap(host?.sshMonitor?.seconds) : 90_000;
  return {
    points, gap, fresh: useSsh ? gap * 2 : cloudFreshness,
    label: useSsh ? "ECS 主机 · SSH 只读采样" : "阿里云云监控",
  };
}

function validTime(at: number | undefined, now: number): at is number {
  return at !== undefined && Number.isFinite(at) && at > 0 && at <= now;
}

function rulePreflight(s: Workspace, c: LiveConfig, rule: NativeRule, now: number, reset = false): MonitorPreflight {
  const renewal = rule.metric === "renewal";
  const gapRule = rule.metric === "billingGap";
  const host = hostKey(rule.project, rule.target);
  const expiry = renewal ? s.monitoring?.expiry[host] : undefined;
  const balance = accountMetric(rule.metric) ? s.monitoring?.balance : undefined;
  const series = renewal || gapRule ? undefined : scalarSource(s, rule);
  const source = series?.label ?? (renewal ? "阿里云 ECS 实例清单" : "阿里云资金账户");
  const grace = series?.fresh ?? cloudFreshness;
  const point = series?.points.at(-1);
  const expires = typeof expiry?.expires === "number" && Number.isFinite(expiry.expires) && expiry.expires > 0
    ? expiry.expires : undefined;
  const validAt = renewal ? expires ? expiry?.at : undefined :
    gapRule ? balance?.last?.at : point && Number.isFinite(point.value) ? point.at : undefined;
  const readAt = gapRule && validTime(validAt, now) ? balance?.at : validAt;
  const fresh = validTime(readAt, now) && now - readAt <= grace && !series?.issue;
  const postpaid = !!(expiry?.postpaid && validTime(expiry.at, now) && now - expiry.at <= grace);
  const lastReading = Math.max(
    !reset ? s.monitoring?.lastVerified?.[rule.id] ?? 0 : 0,
    !reset && validTime(validAt, now) && (fresh || validAt >= rule.savedAt) ? validAt : 0,
  ) || undefined;
  const checks: MonitorPreflight["checks"] = [];
  const add = (label: string, state: MonitorPreflight["checks"][number]["state"], detail: string) =>
    checks.push({ label, state, detail });
  const cloud = renewal || rule.metric === "inbound" || accountMetric(rule.metric) || source === "阿里云云监控";
  const cloudSample = fresh || postpaid;
  if (cloud) {
    add("云账号绑定", c.accountId ? "通过" : "待配置", c.accountId ? "已绑定阿里云账号" : "阿里云账号未绑定");
    add("只读凭据", inventoryReady() || cloudSample ? "通过" : "待配置",
      cloudSample ? "已有有效云侧读取" : inventoryReady() ? "已配置凭据，等待有效云侧读取" : "阿里云只读凭据未配置");
  } else if (rule.metric === "custom") {
    const configured = collectorReady() || !!point;
    add("指标上报", configured ? "通过" : "待配置",
      configured ? "已配置上报入口，按登记的标识和单位核对样本" : "自定义指标上报入口未配置");
  }
  const resource = cloud && !cloudSample
    ? s.resources.find((item) => item.project === rule.project && item.code === rule.target && item.group === "ECS 主机")
    : undefined;
  const inventoryIssue = resource?.status === "无数据" ? resource.fields?.find(([label]) => label === "观测依据")?.[1] : undefined;
  const dataIssue = series?.issue || (gapRule && !balance?.last ? balance?.issue : undefined) ||
    inventoryIssue || (validTime(readAt, now) ? "最近样本已超过有效期" :
      renewal ? "未读取到实例计费方式及到期时间" :
      rule.metric === "inbound" ? "未取得目标实例的公网入向读数" :
      gapRule ? "等待第一次成功读取账号额度，以校验数据来源" : "尚未取得该指标的有效样本");
  add(renewal ? "续费数据" : "指标读数", postpaid ? "不适用" : fresh ? "通过" : "待验证",
    postpaid ? "按量付费实例无固定续费日期" : fresh ? "已取得有效观测" : dataIssue);
  if (rule.metric === "inbound" && rule.unit === "%") {
    const limit = s.monitoring?.inbound[host]?.at(-1)?.limit;
    add("入向带宽上限", limit && Number.isFinite(limit) && limit > 0 ? "通过" : "待验证",
      limit && Number.isFinite(limit) && limit > 0 ? displayReading(limit, "Mbps") : "百分比阈值需要云侧提供可信的入向带宽上限");
  }
  const ownerReady = canReceive(s, c, rule, rule.owner, now);
  add("通知责任人", ownerReady ? "通过" : "待配置",
    ownerReady ? "责任人具备查看及接手权限" : "请选择有权限的告警责任人");
  const firstIssue = checks.find((check) => check.state === "待配置" || check.state === "待验证");
  const applicable = postpaid && !!c.accountId;
  const state = applicable ? "notApplicable" : !firstIssue ? "ready" :
    ownerReady && lastReading ? "interrupted" : "pending";
  const latest = !fresh ? undefined : point ? { ...point, unit: rule.metric === "arrears" ? balance!.last!.unit : rule.unit } :
    renewal ? { at: readAt, value: Math.max(0, Math.ceil((expires! - now) / 86400000)), unit: "天" } :
      { at: readAt, value: balance!.misses, unit: "次" };
  return {
    state, source, checks, latest, lastValidAt: lastReading,
    detail: applicable ? "按量付费实例无固定续费日期" : firstIssue?.detail ?? "数据来源与有效读数已核验",
  };
}

const collectorReady = () => (process.env.OPS_INGEST_TOKEN?.length ?? 0) >= 24;

function expiredStage(expires: number, days: number[], now: number) {
  if (expires <= now) return 0;
  return [...days].reverse().find((limit) => expires - now <= limit * 86400000);
}

type Decision = {
  status: "异常" | "恢复";
  at: number;
  source: string;
  detail: string;
  recovery: string;
  level: Incident["level"];
  remainingDays?: number;
  expiration?: number;
  evaluated?: true;
};
function contiguous(
  points: MonitorPoint[], gap: number, duration: number, check: (value: number) => boolean,
) {
  const newest = points.at(-1);
  if (!newest || !check(newest.value)) return false;
  let previous = newest.at;
  for (let index = points.length - 1; index >= 0; index--) {
    const p = points[index];
    if (previous - p.at > gap || !check(p.value)) break;
    if (newest.at - p.at >= duration * 1000) return true;
    previous = p.at;
  }
  return false;
}

function decision(s: Workspace, rule: NativeRule, now: number, preview = false): Decision | undefined {
  if (rule.metric === "renewal") {
    const sample = s.monitoring?.expiry[hostKey(rule.project, rule.target)];
    if (!sample || !validTime(sample.at, now) || !preview && sample.at < rule.savedAt || now - sample.at > cloudFreshness ||
        !sample.postpaid && !sample.expires) return;
    const stage = sample.expires ? expiredStage(sample.expires, rule.renewalDays ?? renewals, now) : undefined;
    const relevant = stage !== undefined;
    return {
      status: relevant ? "异常" : "恢复", level: resultLevel(rule, relevant && (stage === 0 || stage === Math.min(...(rule.renewalDays ?? renewals)))),
      at: sample.at, evaluated: true, source: "阿里云 ECS 实例清单",
      detail: sample.expires ? "云侧到期时间 " + formatTime(sample.expires) +
        (relevant ? stage === 0 ? " · 已到期" : " · 进入 " + stage + " 天提醒窗口" : " · 当前距到期超过提醒窗口")
        : "云侧确认该实例按量付费，无固定续费日期。",
      recovery: "以云侧重新读取的到期时间为准，续费后离开提醒窗口即恢复。",
      remainingDays: stage, expiration: sample.expires,
    };
  }
  if (rule.metric === "billingGap") {
    const sample = s.monitoring?.balance;
    if (!sample || !preview && sample.at < rule.savedAt || now - sample.at > cloudFreshness) return;
    if (sample.misses && sample.misses < rule.threshold) return;
    const description = sample.misses ? sample.issue + " · 连续 " + sample.misses + " 次读取失败" : "已重新取得有效的账号可用额度。";
    return {
      status: sample.misses ? "异常" : "恢复", at: sample.at, source: "阿里云资金账户",
      detail: description, recovery: "取得新的有效额度读数后恢复。", level: rule.level,
    };
  }
  const source = scalarSource(s, rule);
  const points = preview ? source.points : source.points.filter((p) => p.at >= rule.savedAt);
  const sample = points.at(-1);
  if (!sample || sample.at > now || now - sample.at > source.fresh) return;
  const hit = (value: number) => compare(value, rule.comparison, rule.threshold);
  const clear = rule.recoverAt === undefined ? (value: number) => !hit(value) :
    (value: number) => compare(value, rule.comparison === "gte" || rule.comparison === "gt" ? "lte" : "gte", rule.recoverAt!);
  const triggered = contiguous(points, source.gap, rule.duration, hit);
  if (!triggered && !contiguous(points, source.gap, rule.recoverDuration, clear)) return;
  const unit = rule.metric === "arrears" ? s.monitoring!.balance!.last!.unit : rule.unit;
  return {
    status: triggered ? "异常" : "恢复", at: sample.at, source: source.label,
    level: resultLevel(rule, triggered && rule.urgent !== undefined && compare(sample.value, rule.comparison, rule.urgent)),
    detail: "实测 " + displayReading(sample.value, unit) + " · 触发条件 " + ruleCondition(rule),
    recovery: rule.recoverAt === undefined
      ? "有效读数脱离触发条件" + (rule.recoverDuration ? "，持续 " + rule.recoverDuration + " 秒" : "") + "。"
      : "有效读数达到恢复阈值 " + displayReading(rule.recoverAt, unit) + "，持续 " + rule.recoverDuration + " 秒。",
  };
}

function activeRule(rules: NativeRule[], a: Incident) {
  return rules.find((r) => matchesRule(r, a));
}
function matchesRule(r: NativeRule, a: Incident) {
  return r.project === a.project && r.target === a.target &&
    (a.monitoring ? r.id === a.monitoring.id : r.legacyRule === a.rule && a.first < r.savedAt);
}

export function validMonitorRecovery(a: Incident, n: Notice) {
  return n.stage === "恢复回执" && a.status === "已恢复" && !!a.monitoring &&
    n.context === String(a.observations.at(-1)?.at);
}

function canReceive(s: Workspace, c: LiveConfig, rule: NativeRule, member: string, now: number) {
  return !!member && canRead(s, c, rule.project, rule.target, rule.metric, member, now) &&
    !!authority(s, c, member, rule.project, rule.target, "operate", now);
}

export function planMonitoring(s: Workspace, c: LiveConfig, now: number) {
  const all = rulesFor(s, c);
  const preflights = new Map(all.map((rule) => [rule.id, rulePreflight(s, c, rule, now)]));
  const verified: [string, number][] = [];
  const pauses: { incident: Incident; rule?: NativeRule }[] = [];
  const checks: { rule: NativeRule; result: Decision }[] = [];
  for (const a of s.incidents) {
    if (!isActiveIncident(a)) continue;
    if (supersededMonitorRule(s.monitoring, a)) {
      if (!a.notificationPaused) pauses.push({ incident: a });
      continue;
    }
    if (!a.monitoring) continue;
    const r = activeRule(all, a);
    if (!r || !monitorEnabled(r) || preflights.get(r.id)?.state === "pending" || !canReceive(s, c, r, r.owner, now)) {
      if (!a.notificationPaused) pauses.push({ incident: a });
    } else if (a.notificationPaused || a.owner !== r.owner || a.backup !== r.backup) {
      pauses.push({ incident: a, rule: r });
    }
  }
  for (const rule of all) {
    if (!monitorEnabled(rule)) continue;
    const readiness = preflights.get(rule.id)!;
    const at = readiness.lastValidAt;
    if (readiness.state === "ready" && at && at > (s.monitoring?.lastVerified?.[rule.id] ?? 0))
      verified.push([rule.id, at]);
    if ((readiness.state !== "ready" && readiness.state !== "notApplicable") ||
        !canReceive(s, c, rule, rule.owner, now) || rule.legacyRule && rule.version === "default") continue;
    const result = decision(s, rule, now);
    if (!result) continue;
    const last = s.incidents.find((a) => matchesRule(rule, a));
    if (rule.metric === "balance" && result.status === "异常" && (s.monitoring?.balance?.last?.value ?? 0) < 0 &&
        all.some((r) => r.metric === "arrears" && monitorEnabled(r) && preflights.get(r.id)?.state === "ready")) continue;
    const seen = Math.max(last?.observations.at(-1)?.at ?? 0, last?.review?.lastObservedAt ?? 0);
    const stageAdvanced = last && isActiveIncident(last) && result.remainingDays !== undefined &&
      last.monitoring?.remainingDays !== undefined && result.remainingDays < last.monitoring.remainingDays;
    if ((result.at > seen || stageAdvanced) && (result.status === "异常" || (last && isActiveIncident(last))))
      checks.push({ rule, result });
  }
  return { checks, pauses, verified };
}

export function evaluateMonitoring(s: Workspace, c: LiveConfig, now: number) {
  const { checks, pauses, verified } = planMonitoring(s, c, now);
  if (verified.length) Object.assign(monitoringState(s).lastVerified ??= {}, Object.fromEntries(verified));
  for (const { incident, rule } of pauses) {
    incident.notificationPaused = !rule;
    for (const n of incident.notices)
      if (n.status === "排队中" && (!rule || ![rule.owner, rule.backup].includes(n.person))) {
        n.status = "已取消";
        n.detail = "告警规则或接手授权已变化。";
      }
    if (!rule) continue;
    incident.owner = rule.owner;
    incident.backup = rule.backup;
    if (incident.assignee && ![rule.owner, rule.backup].includes(incident.assignee)) {
      incident.assignee = "";
      incident.status = "待接手";
    }
    if (incident.status === "待接手") {
      incident.awaitingDispatch = true;
      incident.escalated = false;
      queueNotices(incident, "live", "首发", rule.owner, now, "企业微信", rule.version);
    }
  }
  for (const { rule, result } of checks) {
    const project = c.projects.find((x) => x.id === rule.project)!;
    const existing = s.incidents.find((a) => isActiveIncident(a) && matchesRule(rule, a));
    const previousLevel = existing?.level;
    const previousStage = existing?.monitoring?.remainingDays;
    const versionKey = rule.id + "/" + rule.version;
    const next = observe(s, "live", { ...project, owner: rule.owner, backup: rule.backup }, {
      eventId: rule.id + "/" + result.at,
      project: rule.project, target: rule.target, rule: existing?.rule ?? rule.id, title: rule.name,
      status: result.status, level: result.level, observedAt: result.at,
      source: result.source, detail: result.detail, evaluated: result.evaluated,
      validUntil: now + 120000,
      probeKey: versionKey,
      conditionKey: versionKey + (result.expiration ? "/" + result.expiration : ""),
    }, { key: c.keyMinutes, urgent: c.urgentMinutes, channels: wecom }, now);
    const incident = s.incidents.find((a) => a.id === next.id);
    if (!incident || !next.recorded) continue;
    incident.title = rule.name;
    incident.observations = incident.observations.slice(-600);
    incident.monitoring = {
      id: rule.id, metric: rule.metric, source: result.source, recovery: result.recovery,
      remainingDays: result.remainingDays, expiration: result.expiration,
    };
    if (result.remainingDays !== undefined && previousStage !== undefined &&
        result.remainingDays < previousStage && previousLevel === result.level) {
      queueNotices(incident, "live", "升级", incident.assignee || rule.owner, now, "企业微信",
        [result.expiration, result.remainingDays].join("/"));
    }
    if (result.status === "恢复" && incident.status === "已恢复" && rule.notifyRecovery) {
      const person = incident.assignee || rule.owner;
      const id = [incident.id, "恢复回执", person].join("/");
      if (!incident.notices.some((n) => n.id === id)) {
        incident.notices.push({
          id, stage: "恢复回执", channel: "企业微信", person, at: now, status: "排队中",
          context: String(result.at), detail: "等待向责任人发送有效观测恢复结果。",
        });
      }
    }
  }
}

export function canNotifyMonitoring(s: Workspace, c: LiveConfig, a: Incident, person: string, now = Date.now()) {
  if (supersededMonitorRule(s.monitoring, a)) return false;
  if (!a.monitoring) return true;
  const rule = activeRule(rulesFor(s, c), a);
  return !!rule && monitorEnabled(rule) && [rule.owner, rule.backup].includes(person) &&
    canReceive(s, c, rule, person, now) && rulePreflight(s, c, rule, now).state !== "pending";
}

function text(v: unknown, limit: number) {
  return typeof v === "string" && v.trim().length <= limit && !/[\r\n\x00-\x1f]/.test(v.trim()) ? v.trim() : "";
}
function numeric(v: unknown, min: number, max: number, integer = false): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= min && v <= max && (!integer || Number.isInteger(v));
}

export function monitorRuleAction(s: Workspace, c: LiveConfig, input: Record<string, unknown>, now: number, preview: boolean) {
  const existing = typeof input.id === "string" && input.id
    ? rulesFor(s, c).find((r) => r.id === input.id) : undefined;
  if (input.id && !existing) throw new Problem("该规则已不存在，请刷新列表。", 409);
  if (existing && input.expected !== existing.version) throw new Problem("规则已更新，请刷新后编辑。", 409);
  const metric = existing?.metric ?? input.metric;
  const scope = scopes(s, c).find((p) => p.project === (existing?.project ?? input.project) && p.id === (existing?.target ?? input.target));
  if (!scope || !scope.metrics.includes(metric as MonitorMetric) || !canEdit(s, c, scope, metric as MonitorMetric))
    throw new Problem("当前身份无权配置该监控对象或指标。", 403);

  if (existing?.removedAt !== undefined) throw new Problem("请先恢复已移除的规则。", 409);
  if (!existing && metric === "memoryCapacity" && Object.values(s.monitoring?.rules ?? {}).some((rule) =>
    rule.project === scope.project && rule.target === scope.id && rule.metric === metric))
    throw new Problem("此主机已有可用内存容量规则，请编辑或恢复原规则。", 409);
  const prepared = prepareRule(s, c, input, now, scope, existing);
  return preview ? monitorPreview(s, prepared.candidate, prepared.preflight, now) : savePreparedRule(s, c, prepared, now);
}

function prepareRule(
  s: Workspace, c: LiveConfig, input: Record<string, unknown>, now: number,
  scope: Scope, existing?: NativeRule, allowMissingOwner = false,
) {
  const baseline = existing ?? preset(s, c, scope, input.metric as MonitorMetric);
  const name = text(input.name, 72);
  const owner = text(input.owner, 80);
  const backup = text(input.backup, 80);
  const enabled = input.enabled === true;
  const options = recipients(s, c, scope, baseline.metric);
  if (!name || enabled && !owner && !allowMissingOwner || owner && !options.includes(owner) ||
      backup && (backup === owner || !options.includes(backup)))
    throw new Problem("请填写规则名称，并选择有权查看和接手的主责及后备。");
  if (!existing && baseline.metric !== "custom" && !hostMetrics.some((metric) => metric === baseline.metric))
    throw new Problem("请编辑对应的阿里云预设规则。");

  const unit = baseline.metric === "inbound" ? input.unit === "Mbps" ? "Mbps" : "%" :
    baseline.metric === "custom" ? text(input.unit, 20) : baseline.unit;
  const min = baseline.metric === "billingGap" ? 1 : baseline.metric === "custom" ? -1e12 : 0;
  const max = unit === "%" ? 100 : baseline.metric === "billingGap" ? 24 : 1e12;
  const threshold = baseline.metric === "arrears" || baseline.metric === "renewal" ? 0 : input.threshold;
  const comparison = baseline.metric === "arrears" ? "lt" : baseline.metric === "billingGap" || baseline.metric === "renewal" ? "gte" : input.comparison;
  const noDuration = accountMetric(baseline.metric) || baseline.metric === "renewal";
  const duration = noDuration ? 0 : input.duration;
  const recoverDuration = noDuration ? 0 : input.recoverDuration;
  const recoverAt = noDuration ? undefined : input.recoverAt;
  const levelMode = input.levelMode ?? baseline.levelMode;
  const urgent = noDuration || levelMode === "manual" ? undefined : input.urgent;
  const level = levelMode === "default" ? defaultLevel(baseline.metric) : input.level;
  if ((levelMode !== undefined && levelMode !== "default" && levelMode !== "manual") ||
      !Object.hasOwn(comparisons, String(comparison)) ||
      !numeric(threshold, min, max, baseline.metric === "billingGap") ||
      !numeric(duration, 0, 86400, true) || !numeric(recoverDuration, 0, 86400, true) ||
      (recoverAt !== undefined && (!numeric(recoverAt, min, max) ||
        compare(recoverAt, comparison as Comparison, threshold))) ||
      (urgent !== undefined && (!numeric(urgent, min, max) ||
        !compare(urgent, comparison as Comparison, threshold))) ||
      !["关键", "紧急"].includes(String(level)))
    throw new Problem("请核对阈值、持续时间、恢复阈值和告警级别。");

  let renewalDays: number[] | undefined;
  if (baseline.metric === "renewal") {
    const days = input.renewalDays;
    if (!Array.isArray(days) || days.length < 1 || days.length > 8 ||
        days.some((day) => !numeric(day, 1, 365, true)) || new Set(days).size !== days.length)
      throw new Problem("续费提醒请输入 1 到 365 之间的不同天数。");
    renewalDays = [...days].sort((a, b) => b - a);
  }
  const metricKey = baseline.metric === "custom" ? text(input.metricKey, 80) : undefined;
  const period = baseline.metric === "custom" ? input.period : undefined;
  if (baseline.metric === "custom" && (!unit || !metricKey || !/^[a-zA-Z][a-zA-Z0-9_.:-]*$/.test(metricKey) ||
      !numeric(period, 10, 3600, true) ||
      Object.values(s.monitoring?.rules ?? {}).some((r) => r.id !== existing?.id && r.project === scope.project &&
        r.target === scope.id && r.metricKey === metricKey)))
    throw new Problem("请填写该对象下唯一的指标标识、单位与采样周期。");
  const { legacyRule, legacySource, ...fields } = baseline as NativeRule;
  const rule: MonitorRule = {
    ...fields, id: existing?.id ?? "rule:" + randomUUID(), name, owner, backup, enabled,
    comparison: comparison as Comparison, threshold, unit,
    duration, recoverDuration, recoverAt: recoverAt as number | undefined,
    urgent: urgent as number | undefined ?? (levelMode === "default" ? defaultUrgent(baseline.metric, comparison as Comparison, threshold) : undefined),
    level: level as MonitorRule["level"], levelMode, notifyRecovery: input.notifyRecovery === true,
    renewalDays, metricKey, period: period as number | undefined,
    savedAt: now, version: randomUUID(),
  };
  const sourceChanged = !!existing && (existing.metricKey !== rule.metricKey || existing.unit !== rule.unit);
  const candidate = { ...rule, legacyRule, legacySource };
  const preflight = rulePreflight(s, c, candidate, now, sourceChanged);
  return { rule, candidate, existing, sourceChanged, preflight };
}

function attachLegacyIncident(s: Workspace, candidate: NativeRule) {
  const incident = s.incidents.find((a) => isActiveIncident(a) && matchesRule(candidate, a));
  if (incident && !incident.monitoring) {
    incident.rule = candidate.id;
    incident.monitoring = {
      id: candidate.id, metric: candidate.metric, source: "主机观测", recovery: "等待新的有效观测核对恢复条件。",
    };
  }
}

function savePreparedRule(s: Workspace, c: LiveConfig, prepared: ReturnType<typeof prepareRule>, now: number) {
  const { rule, candidate, existing, sourceChanged, preflight } = prepared;
  const state = monitoringState(s);
  if (existing?.metricKey && sourceChanged)
    delete state.custom[monitorMetricKey(existing.project, existing.target, existing.metricKey)];
  if (sourceChanged && state.lastVerified) delete state.lastVerified[rule.id];
  if (preflight.state === "ready" && preflight.lastValidAt)
    (state.lastVerified ??= {})[rule.id] = preflight.lastValidAt;
  state.rules[rule.id] = rule;
  attachLegacyIncident(s, candidate);
  const status = !rule.enabled ? "已停用" : preflight.state === "ready" ? "已启用" :
    preflight.state === "interrupted" ? "采集中断" : preflight.state === "notApplicable" ? "不适用" : "待接入";
  audit(s, rule.project, existing ? "修改告警规则" : "新增告警规则", rule.target, c.operator,
    rule.name + " · " + status, "监控告警", now);
  return "规则已保存 · " + status + (preflight.state === "pending" ? "，可在告警规则的待接入列表查看原因" : "");
}

export function monitorBatchAction(
  s: Workspace, c: LiveConfig, input: Record<string, unknown>, now: number, preview: boolean,
): MonitorBatchPreview {
  const metric = batchMonitorMetrics.find((item) => item === input.metric);
  const selected = Array.isArray(input.projects) ? [...new Set<unknown>(input.projects)] : [];
  if (!metric || !selected.length) throw new Problem("请选择适用系统和可批量配置的指标。");
  const all = scopes(s, c);
  const allowed = all.filter((scope) => scope.metrics.some((item) => canEdit(s, c, scope, item)));
  if (selected.some((project) => !allowed.some((scope) => scope.project === project)))
    throw new Problem("所选系统中含有当前无权管理的项目。", 403);

  const rules = rulesFor(s, c, all);
  const batch: MonitorBatchItem[] = [];
  const prepared: ReturnType<typeof prepareRule>[] = [];
  for (const project of c.projects.filter((item) => selected.includes(item.id))) {
    const scopes = allowed.filter((scope) => scope.project === project.id &&
      scope.metrics.includes(metric) && canEdit(s, c, scope, metric) &&
      (metric !== "custom" || scope.id === project.id));
    if (!scopes.length) batch.push({ project: project.id, target: "", targetName: project.name, effect: "跳过",
      reason: "该系统没有已授权且支持该指标的监控对象" });
    for (const scope of scopes) {
      const entry = { project: project.id, target: scope.id, targetName: scope.name };
      const matches = rules.filter((rule) => rule.project === project.id && rule.target === scope.id &&
        rule.metric === metric && (metric !== "custom" || rule.metricKey === text(input.metricKey, 80)));
      const existing = matches[0];
      const reason = matches.length > 1 ? "存在多条同类规则，请选择具体规则编辑" :
        existing?.removedAt !== undefined ? "对应规则已移除，可在已移除列表恢复" :
          metric === "renewal" && !existing ? "使用独立的续费规则，请在来源处管理" :
            metric === "custom" && existing && existing.unit !== text(input.unit, 20) ?
              "已登记的指标单位不同，请单独核对" : undefined;
      if (reason) {
        batch.push({ ...entry, effect: "跳过", reason });
        continue;
      }
      const baseline = preset(s, c, scope, metric);
      const people = recipients(s, c, scope, metric);
      const owner = existing && people.includes(existing.owner) ? existing.owner : baseline.owner;
      const backup = existing && people.includes(existing.backup) ? existing.backup : baseline.backup;
      const spec = prepareRule(s, c, { ...input, owner, backup: backup === owner ? "" : backup }, now, scope, existing, true);
      prepared.push(spec);
      batch.push({ ...entry, id: existing?.id, version: existing?.version,
        effect: existing ? "更新" : "新增", preflight: spec.preflight });
    }
  }
  if (!preview) {
    if (!prepared.length) throw new Problem("没有可应用该规则的监控对象。");
    if (JSON.stringify(input.expectedBatch) !== JSON.stringify(monitorBatchRevision(batch)))
      throw new Problem("适用对象或规则已变化，请重新预检后应用。", 409);
    for (const spec of prepared) savePreparedRule(s, c, spec, now);
  }
  const valid = batch.filter((item) => item.preflight?.state === "ready").length;
  const pending = batch.filter((item) => item.preflight?.state === "pending").length;
  const skipped = batch.filter((item) => item.effect === "跳过").length;
  return { batch, message: (preview ? "批量预检完成" : "已应用 " + prepared.length + " 条规则") +
    " · 通过 " + valid + " · 待接入 " + pending + " · 跳过 " + skipped };
}

export function monitorRuleRemoval(s: Workspace, c: LiveConfig, input: Record<string, unknown>, now: number, remove: boolean) {
  const available = scopes(s, c);
  const rule = rulesFor(s, c, available).find((item) => item.id === input.id);
  const scope = rule && available.find((item) => item.project === rule.project && item.id === rule.target);
  if (!rule || !scope || !canEdit(s, c, scope, rule.metric))
    throw new Problem("当前身份无权管理该规则。", 403);
  if (input.expected !== rule.version) throw new Problem("规则已更新，请刷新列表。", 409);
  if ((rule.removedAt !== undefined) === remove) return remove ? "规则已移除" : "规则已恢复";
  const { legacyRule, legacySource, ...fields } = rule;
  const next = { ...fields, removedAt: remove ? now : undefined, savedAt: now, version: randomUUID(),
    levelMode: monitorLevelMode(rule) };
  monitoringState(s).rules[rule.id] = next;
  attachLegacyIncident(s, { ...next, legacyRule, legacySource });
  audit(s, rule.project, remove ? "移除告警规则" : "恢复告警规则", rule.target, c.operator, rule.name, "监控告警", now);
  return remove ? "规则已移除，可从已移除列表恢复" : "规则已恢复";
}

function monitorPreview(s: Workspace, rule: NativeRule, preflight: MonitorPreflight, now: number): MonitorRulePreview {
  const next = preflight.state === "ready" ? decision(s, rule, now, true) : undefined;
  return {
    preflight, trigger: preflight.state !== "ready" ? undefined :
      next ? (next.status === "异常" ? next.level + "告警 · " : "满足恢复条件 · ") + next.detail :
        "当前连续样本尚未满足触发或恢复条件。",
  };
}

export function recheckMonitorRule(s: Workspace, c: LiveConfig, input: Record<string, unknown>, now: number) {
  const rule = rulesFor(s, c).find((r) => r.id === input.id);
  if (!rule || !canRead(s, c, rule.project, rule.target, rule.metric) ||
      !authority(s, c, c.operator, rule.project, rule.project, "view"))
    throw new Problem("当前身份无权查看该规则的预检结果。", 403);
  return monitorPreview(s, rule, rulePreflight(s, c, rule, now), now);
}

export function recordCustomMetric(s: Workspace, c: LiveConfig, input: Record<string, unknown>, now: number) {
  const match = Object.values(s.monitoring?.rules ?? {}).find((r) => r.metric === "custom" &&
    r.project === input.project && r.target === input.target && r.metricKey === input.metric);
  if (!match || !scopes(s, c).some((p) => p.project === match.project && p.id === match.target && p.metrics.includes("custom")))
    throw new Problem("指标尚未在该对象下登记。", 403);
  if (match.unit !== input.unit || !numeric(input.value, -1e12, 1e12) ||
      !numeric(input.observedAt, now - 86400000, now + 2000, true))
    throw new Problem("指标值、单位或采样时间无效。");
  const key = monitorMetricKey(match.project, match.target, match.metricKey!);
  const all = s.monitoring!.custom[key] ?? [];
  const before = all.at(-1);
  if (before && input.observedAt < before.at) throw new Problem("已收到更新的观测。", 409);
  if (before?.at === input.observedAt && before.value !== input.value)
    throw new Problem("同一时间已有不同的观测。", 409);
  if (before?.at !== input.observedAt) {
    const newPoint = { at: input.observedAt, value: input.value };
    s.monitoring!.custom[key] = [...all, newPoint].filter((p) => p.at >= now - 86400000).slice(-10000);
  }
  return { status: "接受观测", at: input.observedAt };
}

export function monitoringView(s: Workspace, c: LiveConfig, now = Date.now()): MonitoringView {
  const available = scopes(s, c);
  const targets = available.flatMap((p) => {
    const metrics = p.metrics.filter((m) => canEdit(s, c, p, m));
    return metrics.length ? [{ ...p, metrics, recipients: recipients(s, c, p, metrics[0]) }] : [];
  });
  const currentRules = rulesFor(s, c, available);
  const rules = currentRules.flatMap((r) => {
    const target = available.find((x) => x.project === r.project && x.id === r.target)!;
    if (!canRead(s, c, r.project, r.target, r.metric) || !authority(s, c, c.operator, r.project, r.project, "view")) return [];
    const { legacyRule, legacySource, ...rule } = r;
    const preflight = rulePreflight(s, c, r, now);
    return [{
      ...rule, targetName: target.name, editable: canEdit(s, c, target, r.metric),
      source: preflight.source, preflight, latest: preflight.latest,
      availability: monitorEnabled(r) && preflight.state !== "ready" ? preflight.detail : undefined,
    }];
  });
  const account = billingProject(c), read = s.monitoring?.balance;
  const access = account && authority(s, c, c.operator, account.id, account.id, "view") &&
    (!c.accountId || canRead(s, c, account.id, c.accountId, "balance"));
  const ecsScopes = available.filter((p) => p.metrics.includes("renewal") && canRead(s, c, p.project, p.id, "renewal"));
  const expiry = ecsScopes.map((p) => s.monitoring?.expiry[hostKey(p.project, p.id)]).filter((v) =>
    !!v && now - v.at <= cloudFreshness && (!!v.expires || v.postpaid));
  const billing = access || ecsScopes.length ? {
    project: access ? account?.id : undefined,
    issue: !access ? undefined : !c.accountId || !inventoryReady() ? "阿里云费用待接入" :
      read?.issue || (!read?.last || now - read.last.at > cloudFreshness ? "等待有效额度数据" : undefined),
    syncedAt: access ? read?.last?.at : undefined,
    renewalAt: expiry.length ? Math.max(...expiry.map((v) => v!.at)) : undefined,
    renewalIssue: ecsScopes.length > expiry.length ? "续费数据待核对" : undefined,
    monitoredInstances: ecsScopes.length,
  } : undefined;
  const inbound = Object.fromEntries(available.filter((p) => p.metrics.includes("inbound") &&
    canRead(s, c, p.project, p.id, "inbound")).flatMap((p) => {
    const key = hostKey(p.project, p.id);
    const samples = s.monitoring?.inbound[key];
    return samples?.length ? [[key, samples]] : [];
  }));
  let grafana: string | undefined;
  if (c.projects.some((p) => authority(s, c, c.operator, p.id, p.id, "view"))) {
    try {
      const url = new URL(process.env.OPS_GRAFANA_DASHBOARD_URL ?? "");
      if (!url.username && !url.password && (url.protocol === "https:" ||
          url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname))) grafana = url.href;
    } catch { /* 可选入口待接入 */ }
  }
  const routes = c.routes.flatMap((route) => {
    if (route.sshMetric || route.cloudMetric || ["云侧欠费", "实例到期"].includes(route.rule) ||
        !canRead(s, c, route.project, route.target, "custom") ||
        !authority(s, c, c.operator, route.project, route.project, "view")) return [];
    const probe = c.probes?.find((item) =>
      item.project === route.project && item.target === route.target && item.rule === route.rule);
    const condition = route.dockerHealth ? "运行副本少于 " + route.dockerHealth.minRunning + " 或有效自检异常" :
      route.threshold ? (route.threshold.direction === "above" ? "≥ " : "≤ ") +
        displayReading(route.threshold.key, route.threshold.unit) : undefined;
    return [{ project: route.project, target: route.target, rule: route.rule, condition,
      source: route.dockerHealth ? "Docker 容器自检" : probe ? "HTTPS 主动探测" : "已登记告警来源" }];
  });
  return {
    rules, targets, routes, billing, inbound, grafana,
    collectorReady: targets.length ? collectorReady() : undefined,
  };
}
