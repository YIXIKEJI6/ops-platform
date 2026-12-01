import { randomUUID } from "node:crypto";
import type {
  CloudMetric,
  CloudSample,
  Project,
  Workspace,
} from "../src/domain/model.ts";
import type { AliCredentials, CloudBatch } from "./aliyun.ts";
import { readCloudRpc } from "./cloud-cost.ts";
import type { LiveConfig } from "./config.ts";
import { observe } from "./rules.ts";
import { legacyMonitorId } from "../src/domain/monitoring.ts";

const metrics = {
  cpu: "CPUUtilization",
  mem: "memory_usedutilization",
} as const;
const labels = { cpu: "CPU 使用率", mem: "内存使用率" } as const;
const keys = ["cpu", "mem"] as const;
export function observeHostThreshold(
  s: Workspace, c: LiveConfig, project: Project, route: LiveConfig["routes"][number],
  point: { at: number; value: number }, label: string, source: string, now: number,
) {
  if (s.monitoring?.rules[legacyMonitorId(route.project, route.target, route.rule)]) return;
  const t = route.threshold!;
  const hit = (v: number) => t.direction === "above" ? point.value >= v : point.value <= v;
  return observe(s, "live", project, {
    eventId: [route.target, route.rule, point.at].join("/"), source,
    project: project.id, target: route.target, rule: route.rule, title: route.target + " · " + route.rule,
    level: hit(t.urgent) ? "紧急" : "关键", status: hit(t.key) ? "异常" : "恢复",
    observedAt: point.at,
    detail: label + " " + point.value + "%，关键 / 紧急阈值 " + t.key + "% / " + t.urgent + "%",
  }, { key: c.keyMinutes, urgent: c.urgentMinutes, channels: c.notificationChannels }, now);
}
type MetricRead = { points: { at: number; value: number }[]; issue: string };
type HostRead = {
  project: string;
  instance: string;
  cpu: MetricRead;
  mem: MetricRead;
};

async function readMetric(
  account: string,
  region: string,
  instance: string,
  key: CloudMetric,
  now: number,
  request: typeof fetch,
  credentials?: AliCredentials,
): Promise<MetricRead> {
  const start = now - 12 * 60_000;
  try {
    const response = await readCloudRpc(
      "metrics." + region + ".aliyuncs.com",
      "DescribeMetricList",
      "2019-01-01",
      {
        Namespace: "acs_ecs_dashboard",
        MetricName: metrics[key],
        Period: "60",
        Dimensions: JSON.stringify([{ instanceId: instance }]),
        StartTime: String(start),
        EndTime: String(now),
        Length: "60",
      },
      request,
      credentials,
    );
    if (response.Success !== true || String(response.Code) !== "200")
      throw Error("云监控未返回成功结果");
    const rows: unknown = JSON.parse(response.Datapoints);
    if (!Array.isArray(rows)) throw Error("云监控数据格式无效");
    const values = new Map<number, number>();
    for (const row of rows) {
      if (
        row?.instanceId !== instance ||
        (row.userId != null && String(row.userId) !== account)
      )
        continue;
      const at = row.timestamp,
        value = row.Average;
      if (
        Number.isSafeInteger(at) &&
        at >= start &&
        at <= now &&
        typeof value === "number" &&
        Number.isFinite(value) &&
        value >= 0 &&
        value <= 100
      )
        values.set(at, value);
    }
    const points = [...values]
      .sort(([a], [b]) => a - b)
      .map(([at, value]) => ({ at, value }));
    const fresh =
      points.length > 0 && now - points[points.length - 1].at <= 6 * 60_000;
    return {
      points,
      issue: fresh
        ? ""
        : key === "mem"
          ? "缺少近期样本，请核对主机监控插件"
          : "缺少近期样本",
    };
  } catch (err) {
    const status =
      err instanceof Error && err.message.match(/HTTP (\d{3})$/)?.[1];
    return {
      points: [],
      issue: status
        ? "云监控请求返回 HTTP " + status
        : "云监控请求未取得有效结果",
    };
  }
}

export async function collectCloudMetrics(
  c: LiveConfig,
  batches: CloudBatch[],
  now = Date.now(),
  request: typeof fetch = fetch,
  credentials?: AliCredentials,
) {
  const reads: HostRead[] = [];
  if (!c.accountId) return reads;
  for (const batch of batches) {
    const enabled = c.ecs?.filter(
      (e) =>
        e.cloudMonitor &&
        e.project === batch.project &&
        e.region === batch.region,
    );
    if (!enabled?.length) continue;
    for (const { InstanceId: instance } of batch.observed ?? []) {
      if (
        !batch.ids.includes(instance) ||
        !enabled.some((e) => e.instances.includes(instance))
      )
        continue;
      const [cpu, mem] = await Promise.all(
        keys.map((key) =>
          readMetric(c.accountId!, batch.region, instance, key, now, request, credentials),
        ),
      );
      reads.push({ project: batch.project, instance, cpu, mem });
    }
  }
  return reads;
}

export function storeCloudMetrics(
  s: Workspace,
  c: LiveConfig,
  reads: HostRead[],
  now: number,
) {
  for (const read of reads) {
    const host = s.resources.find(
      (r) => r.id === "ecs/" + read.project + "/" + read.instance,
    );
    const project = c.projects.find((p) => p.id === read.project);
    if (!host || !project) continue;
    const since = now - 7 * 86400000;
    const history = (host.cloudSamples ?? []).filter((p) => p.at >= since);
    const samples = new Map<number, CloudSample>(
      history.map((p) => [p.at, { ...p }]),
    );
    const notes: string[] = [];
    for (const key of keys) {
      const { points, issue } = read[key];
      const last = points.at(-1);
      const previousAt = history.findLast((p) => p[key] !== undefined)?.at;
      for (const { at, value } of points) {
        const sample = samples.get(at) ?? { at };
        sample[key] = value;
        samples.set(at, sample);
      }
      const detail =
        issue ||
        (last
          ? last.value.toFixed(1) + "% · " + new Date(last.at).toISOString()
          : "无样本");
      host.fields = host.fields.filter(([name]) => name !== labels[key]);
      host.fields.push([labels[key], detail]);
      notes.push(labels[key] + " " + detail);
      if (issue || !last) continue;
      const routes = c.routes.filter(
        (r) =>
          r.cloudMetric === key &&
          r.project === project.id &&
          r.target === read.instance,
      );
      // 首次采集仅用最新样本触发告警。后续只处理尚未判定且在时效内的新样本。
      for (const point of points) {
        if (
          (previousAt === undefined
            ? point.at !== last.at
            : point.at <= previousAt) ||
          now - point.at > 6 * 60_000
        )
          continue;
        for (const route of routes) {
          observeHostThreshold(s, c, project, route, point, labels[key], "阿里云云监控 · " + metrics[key], now);
        }
      }
    }
    host.cloudSamples = [...samples.values()]
      .sort((a, b) => a.at - b.at)
      .slice(-10081);
    s.runs.unshift({
      id: "CMS-" + randomUUID(),
      project: read.project,
      target: read.instance,
      name: "云监控指标巡检",
      at: now,
      planned: now,
      result: keys.every((k) => !read[k].issue) ? "成功" : "结果未知",
      detail: notes.join("。"),
    });
  }
  s.runs = s.runs.slice(0, 600);
}
