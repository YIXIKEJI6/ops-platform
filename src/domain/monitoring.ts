import type { Level } from "./model.ts";

export const monitorCloudPeriod = 5 * 60_000;
export const monitorCloudFreshness = 2 * monitorCloudPeriod + 60_000;
export const memberSshDiskRuleName = "系统盘使用率";

export const monitorMetrics = {
  inbound: "公网入方向带宽过高",
  memory: "可用内存不足",
  memoryCapacity: "可用内存容量不足",
  cpu: "CPU 使用率过高",
  disk: "系统盘使用率过高",
  balance: "阿里云可用额度不足",
  arrears: "云账号欠费",
  renewal: "云资源续费提醒",
  billingGap: "阿里云费用数据缺失",
  custom: "自定义指标",
} as const;
export type MonitorMetric = keyof typeof monitorMetrics;
export const chartMonitorMetrics = ["cpu", "memory", "disk", "inbound", "memoryCapacity"] as const;
export type ChartMonitorMetric = typeof chartMonitorMetrics[number];
export const batchMonitorMetrics = [...chartMonitorMetrics, "renewal", "custom"] as const;
export type Comparison = "gte" | "gt" | "lte" | "lt";
export const comparisons: Record<Comparison, string> = { gte: "≥", gt: ">", lte: "≤", lt: "<" };
export type MonitorLevelMode = "default" | "manual";

export type MonitorRule = {
  id: string;
  project: string;
  target: string;
  metric: MonitorMetric;
  name: string;
  enabled: boolean;
  owner: string;
  backup: string;
  level: Level;
  levelMode?: MonitorLevelMode;
  comparison: Comparison;
  threshold: number;
  urgent?: number;
  unit: string;
  duration: number;
  recoverAt?: number;
  recoverDuration: number;
  notifyRecovery: boolean;
  renewalDays?: number[];
  metricKey?: string;
  period?: number;
  version: string;
  savedAt: number;
  removedAt?: number;
};
export type MonitorPoint = { at: number; value: number };
export type BalanceRead = { at: number; misses: number; issue?: string; last?: MonitorPoint & { unit: string } };
export type ExpiryRead = { at: number; expires?: number; postpaid?: boolean };
export type InboundPoint = MonitorPoint & { limit?: number };
export type MonitoringState = {
  rules: Record<string, MonitorRule>;
  custom: Record<string, MonitorPoint[]>;
  inbound: Record<string, InboundPoint[]>;
  expiry: Record<string, ExpiryRead>;
  balance?: BalanceRead;
  lastVerified?: Record<string, number>;
};
export type MonitorEvidence = {
  id: string;
  metric: MonitorMetric;
  source: string;
  recovery: string;
  remainingDays?: number;
  expiration?: number;
};
export type MonitorTarget = {
  project: string;
  id: string;
  name: string;
  metrics: MonitorMetric[];
  recipients: string[];
};
export type MonitorPreflight = {
  state: "ready" | "pending" | "interrupted" | "notApplicable";
  source: string;
  detail: string;
  lastValidAt?: number;
  latest?: MonitorPoint & { unit: string };
  checks: { label: string; state: "通过" | "待配置" | "待验证" | "不适用"; detail: string }[];
};
export type MonitorRulePreview = { preflight: MonitorPreflight; trigger?: string };
export type MonitorBatchItem = {
  project: string;
  target: string;
  targetName: string;
  effect: "新增" | "更新" | "跳过";
  version?: string;
  id?: string;
  reason?: string;
  preflight?: MonitorPreflight;
};
export type MonitorBatchPreview = { batch: MonitorBatchItem[]; message: string };
export type MonitorActionDetails = MonitorRulePreview | MonitorBatchPreview;
export type MonitorRouteView = {
  project: string;
  target: string;
  rule: string;
  source: string;
  condition?: string;
};
export type MonitorRuleView = MonitorRule & {
  editable: boolean;
  memberSsh?: { hostId: string; canMaintain: boolean };
  targetName: string;
  source: string;
  latest?: MonitorPoint & { unit: string };
  availability?: string;
  preflight: MonitorPreflight;
};
export type MonitoringView = {
  rules: MonitorRuleView[];
  targets: MonitorTarget[];
  routes: MonitorRouteView[];
  billing?: {
    project?: string;
    issue?: string;
    syncedAt?: number;
    renewalAt?: number;
    renewalIssue?: string;
    monitoredInstances: number;
  };
  grafana?: string;
  collectorReady?: boolean;
  inbound: Record<string, InboundPoint[]>;
};

export const hostKey = (project: string, target: string) => JSON.stringify([project, target]);
export const legacyMonitorId = (project: string, target: string, rule: string) =>
  "legacy:" + JSON.stringify([project, target, rule]);
export const monitorMetricKey = (project: string, target: string, metric: string) =>
  JSON.stringify([project, target, metric]);
export function supersededMonitorRule(
  state: MonitoringState | undefined,
  a: { project: string; target: string; rule: string; monitoring?: MonitorEvidence; first: number },
) {
  const edit = state?.rules[legacyMonitorId(a.project, a.target, a.rule)];
  return !a.monitoring && !!edit && a.first >= edit.savedAt;
}
export const accountMetric = (metric: MonitorMetric) =>
  metric === "balance" || metric === "arrears" || metric === "billingGap";
export const monitorEnabled = (rule: MonitorRule) => rule.enabled && rule.removedAt === undefined;
export const monitorBatchRevision = (batch: MonitorBatchItem[]) => batch
  .filter((item) => item.effect !== "跳过")
  .map((item) => [item.project, item.target, item.id ?? "", item.version ?? ""]);

export function monitorLevelMode(rule: MonitorRule): MonitorLevelMode {
  return rule.levelMode ?? (rule.version === "default" || rule.level === "关键" &&
    (rule.urgent !== undefined || rule.metric === "renewal") ? "default" : "manual");
}

export function compare(value: number, op: Comparison, threshold: number) {
  switch (op) {
    case "gte": return value >= threshold;
    case "gt": return value > threshold;
    case "lte": return value <= threshold;
    case "lt": return value < threshold;
  }
}

export function displayReading(value: number, unit: string) {
  if (/^[A-Z]{3}$/.test(unit)) {
    return new Intl.NumberFormat("zh-CN", { style: "currency", currency: unit }).format(value);
  }
  return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 4 }).format(value) +
    (unit === "%" ? "%" : unit ? " " + unit : "");
}

export function ruleCondition(rule: MonitorRule) {
  if (rule.metric === "arrears") return "可用额度低于零";
  if (rule.metric === "renewal") return "到期前 " + rule.renewalDays?.join(" / ") + " 天";
  if (rule.metric === "billingGap") return "连续 " + rule.threshold + " 次读取失败";
  return comparisons[rule.comparison] + " " + displayReading(rule.threshold, rule.unit) +
    (rule.duration ? " · 持续 " + (rule.duration % 60 ? rule.duration + " 秒" : rule.duration / 60 + " 分钟") : "");
}
export function billingIncident(a: { rule: string; monitoring?: MonitorEvidence }) {
  return a.monitoring ? accountMetric(a.monitoring.metric) || a.monitoring.metric === "renewal" :
    a.rule === "实例到期" || a.rule === "云侧欠费";
}
