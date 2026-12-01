import type { Resource, Snapshot, View } from "./model.ts";
import { availableMemoryGB, hostObservation, managedHosts, sshSampleGap } from "./host-observation.ts";
import { hostCapacityDisplayRows } from "./storage-display.ts";
import { accountMetric, displayReading, hostKey, monitorEnabled, monitorMetrics, ruleCondition, type MonitorMetric, type MonitorRuleView } from "./monitoring.ts";

export const monitorCategories = ["主机指标", "服务与容器", "域名与证书", "备份与任务", "阿里云", "自定义指标"] as const;
export type MonitorCategory = typeof monitorCategories[number];
type ReadingStatus = "告警监控" | "可设规则" | "有读数" | "待接入" | "待核验" | "采集中断" | "已停用" | "已移除" | "不适用";
const statusOrder: ReadingStatus[] = ["告警监控", "可设规则", "有读数", "采集中断", "待核验", "待接入", "已停用", "已移除", "不适用"];
export type InventoryRuleSeed = {
  project: string;
  target: string;
  metric: MonitorMetric;
  source: string;
  latest: { value: number; unit: string; at: number };
};
export type InventoryItem = {
  id: string;
  project: string;
  category: MonitorCategory;
  name: string;
  target: string;
  source: string;
  status: ReadingStatus;
  reading?: string;
  readingDetail?: string;
  at?: number;
  condition?: string;
  create?: InventoryRuleSeed;
  link?: { view: View; group?: string; id?: string; trendTarget?: string };
};

const field = (row: Resource, name: string) => row.fields.find(([key]) => key === name)?.[1];
const unavailable = new Set(["无数据", "未接入", "待接入", "待核验", "观测过期", "读数已过期", "等待采集", "待采集", "待核对", "结果未知"]);
const capacityNames: Record<string, string> = { CPU: "CPU 核数与占用", 内存: "内存容量", "系统盘 /": "系统盘容量" };
const detail = (row: Resource) => ({ view: row.module as View, group: row.group, id: row.id });
const categoryForRule = (metric: NonNullable<Snapshot["monitoring"]>["rules"][number]["metric"]): MonitorCategory =>
  accountMetric(metric) || metric === "renewal" ? "阿里云" : metric === "custom" ? "自定义指标" : "主机指标";

export function monitorInventory(snapshot: Snapshot, project: string, now = Date.now()): InventoryItem[] {
  const { data, monitoring } = snapshot;
  if (!monitoring) return [];
  const within = (value: { project: string }) => !project || value.project === project;
  const resources = data.resources.filter(within);
  const rules = monitoring.rules.filter(within);
  const ruleItem = (rule: MonitorRuleView): InventoryItem => {
    const state = rule.preflight.state;
    const status = rule.removedAt !== undefined ? "已移除" :
      state === "pending" ? "待接入" : state === "notApplicable" ? "不适用" :
        !monitorEnabled(rule) ? "已停用" : state === "interrupted" ? "采集中断" : "告警监控";
    return {
      id: rule.id, project: rule.project, category: categoryForRule(rule.metric), name: rule.name,
      target: rule.targetName, source: rule.source, status,
      reading: rule.latest ? displayReading(rule.latest.value, rule.latest.unit) : rule.preflight.detail,
      at: rule.latest?.at ?? rule.preflight.lastValidAt,
      condition: rule.removedAt === undefined ? ruleCondition(rule) : undefined,
      link: { view: "alerts", id: rule.id,
        group: status === "已移除" ? "removed" : status === "待接入" || status === "不适用" ? "precheck" : "rules" },
    };
  };
  const capacityRules = new Map(rules.filter((rule) => rule.metric === "memoryCapacity")
    .map((rule) => [hostKey(rule.project, rule.target), rule]));
  const entries = rules.filter((rule) => rule.metric !== "memoryCapacity").map(ruleItem);
  const capacityTargets = new Set(monitoring.targets.filter((target) => target.metrics.includes("memoryCapacity"))
    .map((target) => hostKey(target.project, target.id)));
  const fromResource = (row: Resource, label: string, category: MonitorCategory, source: string): InventoryItem => ({
    id: row.id + "/" + label, project: row.project, name: label, target: row.name, category, source,
    status: unavailable.has(row.status) ? "待核验" : "有读数", reading: row.status, at: row.time || undefined,
    link: detail(row),
  });
  const routes = (monitoring.routes ?? []).filter(within);
  for (const route of routes) {
    const service = resources.find((row) => row.project === route.project && row.code === route.target && row.group === "项目服务");
    const observation = service && field(service, "观测依据");
    entries.push({
      id: JSON.stringify([route.project, route.target, route.rule]), project: route.project,
      category: "服务与容器", name: route.rule, target: service?.name ?? route.target, source: route.source,
      status: !service || unavailable.has(service.status) ? "待核验" : "告警监控",
      reading: service ? [service.status, field(service, "运行 / 最少副本")].filter(Boolean).join(" · ") : "等待观测",
      at: service?.time, condition: route.condition ?? (observation && service?.status === "无数据" ? observation : undefined),
      link: service ? detail(service) : undefined,
    });
  }
  const sampledHosts=new Set(managedHosts(resources.filter(r=>r.sshSnapshot)));
  for (const row of resources) {
    if (sampledHosts.has(row) && row.sshSnapshot) {
      const sample = row.sshSnapshot, last = sample.samples.at(-1);
      const active = hostObservation(row, now).active;
      if (last) {
        for (const [name, reading] of hostCapacityDisplayRows(sample, last)) {
          if (name === "内存") {
            const key = hostKey(row.project, row.code);
            const rule = capacityRules.get(key);
            const gb = availableMemoryGB(sample, last);
            const fresh = gb !== undefined && last.at > 0 && last.at <= now && now - last.at <= 2 * sshSampleGap(row.sshMonitor?.seconds);
            const source = "SSH 主机采样";
            const canCreate = fresh && capacityTargets.has(key);
            const item = fromResource(row, capacityNames[name], "主机指标", source);
            const latest = fresh ? { at: last.at, value: gb, unit: "GB" } : undefined;
            entries.push({
              ...item, ...(rule ? ruleItem(rule) : { status: canCreate ? "可设规则" : fresh ? "有读数" : "待核验" }),
              name: item.name, target: item.target, source: item.source,
              reading: gb === undefined ? reading : "可用 " + displayReading(gb, "GB"),
              readingDetail: gb === undefined ? undefined : reading,
              at: last.at,
              ...(canCreate && !rule && latest && { create: { project: row.project, target: row.code, metric: "memoryCapacity", source, latest } }),
            });
            capacityRules.delete(key);
            continue;
          }
          entries.push({
            ...fromResource(row, capacityNames[name] ?? name, "主机指标", "SSH 主机采样"),
            status: active ? "有读数" : "待核验", reading, at: last.at,
          });
        }
      }
      entries.push({
        ...fromResource(row, "主机运行时长", "主机指标", "SSH 主机采样"),
        status: active ? "有读数" : "待核验", reading: displayReading(sample.uptimeSeconds / 86400, "天"), at: sample.at,
      });
    }
    if (row.group === "主机扫描") {
      entries.push({ ...fromResource(row, "容器与镜像盘点", "服务与容器", field(row, "采集来源") ?? "Docker 盘点"),
        reading: [field(row, "本次覆盖"), field(row, "运行中容器") && "运行中 " + field(row, "运行中容器")]
          .filter(Boolean).join(" · ") || row.status });
    }
    if (row.group === "项目服务") {
      if (!routes.some((route) => route.project === row.project && route.target === row.code))
        entries.push(fromResource(row, field(row, "规则") ?? "项目服务观测", "服务与容器", "项目巡检"));
      if (row.taskReceipt) {
        const receipt = row.taskReceipt;
        entries.push({
          ...fromResource(row, "业务任务完成回执", "备份与任务", "业务核验"),
          status: receipt.status === "待接入" ? "待接入" : receipt.status === "待核验" ? "待核验" : "有读数",
          reading: receipt.status, at: receipt.checkedAt ?? receipt.lastConfirmed?.checkedAt,
        });
      }
    }
    if (row.group === "证书续期" || row.group === "域名绑定") {
      entries.push({
        ...fromResource(row, row.group === "证书续期" ? "TLS 证书有效期" : "域名与入口绑定", "域名与证书", field(row, "采集来源") ?? "入口盘点"),
        reading: [row.status, field(row, "到期时间（北京时间）")].filter(Boolean).join(" · "),
      });
    }
    if (row.group === "整机备份" || row.group === "业务数据") {
      const at = row.lastBackupPoint?.observedAt;
      entries.push({
        ...fromResource(row, row.group === "整机备份" ? "整机快照恢复点" : "业务数据恢复点", "备份与任务", field(row, "采集来源") ?? "备份盘点"),
        status: at && !unavailable.has(row.status) ? "有读数" : "待核验",
        reading: field(row, "恢复点") ?? row.status, at,
      });
    }
    if (row.riskScope && !entries.some((item) => item.project === row.project && item.target === row.name && item.name === row.group))
      entries.push({ ...fromResource(row, row.group, "阿里云", row.riskObservation?.source || "风险巡检"),
        status: !row.riskScope.enabled ? "已停用" : row.riskObservation?.valid ? "告警监控" : "待核验",
        link: { view: "overview", group: "aliyun-billing" } });
  }
  entries.push(...Array.from(capacityRules.values(), ruleItem));
  const billProject = monitoring.billing?.project;
  if (billProject && (!project || project === billProject) && monitoring.billing?.issue && !rules.some((rule) => accountMetric(rule.metric))) {
    for (const metric of ["balance", "arrears", "billingGap"] as const) {
      entries.push({
        id: billProject + "/" + metric, project: billProject, category: "阿里云", name: monitorMetrics[metric],
        target: "云账号", status: "待接入", source: "阿里云资金账户", reading: monitoring.billing.issue,
        link: { view: "station", group: "实测接入清单" },
      });
    }
  }
  return entries.sort((a, b) => monitorCategories.indexOf(a.category) - monitorCategories.indexOf(b.category) ||
    statusOrder.indexOf(a.status) - statusOrder.indexOf(b.status));
}
