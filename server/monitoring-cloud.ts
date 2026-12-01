import { type CloudBatch } from "./aliyun.ts";
import { readCloudRpc } from "./cloud-cost.ts";
import type { LiveConfig } from "./config.ts";
import type { Workspace } from "../src/domain/model.ts";
import {
  hostKey, monitorCloudFreshness, monitorCloudPeriod, type ExpiryRead, type InboundPoint, type MonitorPoint,
} from "../src/domain/monitoring.ts";

export const cloudPeriod = monitorCloudPeriod;
export const cloudFreshness = monitorCloudFreshness;
export const billingProject = (c: LiveConfig) =>
  c.billingAlertProject !== undefined ? c.projects.find((p) => p.id === c.billingAlertProject)
    : c.projects.length === 1 ? c.projects[0] : undefined;

export function monitoringState(s: Workspace) {
  return (s.monitoring ??= { rules: {}, custom: {}, inbound: {}, expiry: {} });
}

type CloudUpdate = {
  at: number;
  balance?: (MonitorPoint & { unit: string }) | { issue: string };
  expiry: Record<string, ExpiryRead>;
  inbound: Record<string, InboundPoint[]>;
};

function issue(error: unknown, label: string) {
  const status = error instanceof Error && /HTTP (\d{3})$/.exec(error.message)?.[1];
  return status ? label + "返回 HTTP " + status : label + "未取得有效数据";
}

export async function readBalance(at: number, request: typeof fetch) {
  try {
    const v = await readCloudRpc("business.aliyuncs.com", "QueryAccountBalance", "2017-12-14", {}, request);
    const raw = v.Data?.AvailableAmount, unit = v.Data?.Currency;
    if (v.Success !== true || !["200", "Success"].includes(String(v.Code)) ||
        typeof raw !== "string" || !/^-?\d+(?:\.\d+)?$/.test(raw) ||
        typeof unit !== "string" || !/^[A-Z]{3}$/.test(unit) || !Number.isFinite(Number(raw)))
      throw Error();
    return { at, value: Number(raw), unit };
  } catch (error) {
    return { issue: issue(error, "阿里云额度查询") };
  }
}

async function readInbound(
  batch: CloudBatch, instance: NonNullable<CloudBatch["observed"]>[number],
  at: number, request: typeof fetch,
): Promise<InboundPoint[]> {
  const minute = 60000;
  const end = Math.floor(at / minute) * minute;
  const start = end - 15 * minute;
  try {
    const result = await readCloudRpc("ecs." + batch.region + ".aliyuncs.com",
      "DescribeInstanceMonitorData", "2014-05-26", {
        InstanceId: instance.InstanceId, Period: "60",
        StartTime: new Date(start).toISOString().replace(".000", ""),
        EndTime: new Date(end).toISOString().replace(".000", ""),
      }, request);
    const source = result.MonitorData?.InstanceMonitorData;
    if (!Array.isArray(source)) return [];
    const limit = instance.InternetMaxBandwidthIn;
    const withLimit = !!instance.PublicIpAddress?.IpAddress?.length &&
      typeof limit === "number" && Number.isFinite(limit) && limit > 0;
    return source.flatMap((row) => {
      const stamp = typeof row?.TimeStamp === "string" ? Date.parse(row.TimeStamp) : NaN;
      if (row?.InstanceId !== instance.InstanceId || stamp < start || stamp + minute > end ||
        !Number.isFinite(stamp) || typeof row.InternetRX !== "number" ||
        !Number.isFinite(row.InternetRX) || row.InternetRX < 0) return [];
      return [{ at: stamp + minute, value: row.InternetRX / 60000, ...(withLimit && { limit }) }];
    });
  } catch {
    return [];
  }
}

export async function collectMonitoringCloud(
  c: LiveConfig, batches: CloudBatch[], verified: boolean, at = Date.now(), request: typeof fetch = fetch,
): Promise<CloudUpdate> {
  const update: CloudUpdate = { at, expiry: {}, inbound: {} };
  const balance = billingProject(c)
    ? verified ? readBalance(at, request) : Promise.resolve({ issue: "阿里云只读身份未能核验" })
    : undefined;
  for (const batch of batches) {
    const reads = new Map(batch.observed?.map((v) => [v.InstanceId, v]));
    for (const id of batch.ids) {
      const row = reads.get(id);
      const expires = row?.InstanceChargeType === "PrePaid" && row.ExpiredTime ? Date.parse(row.ExpiredTime) : NaN;
      update.expiry[hostKey(batch.project, id)] = {
        at, expires: Number.isFinite(expires) ? expires : undefined,
        postpaid: row?.InstanceChargeType === "PostPaid" || undefined,
      };
    }
    const publicInstances = (batch.observed ?? []).filter((row) =>
      row.PublicIpAddress?.IpAddress?.length || row.EipAddress?.IpAddress);
    for (let index = 0; index < publicInstances.length; index += 6) {
      await Promise.all(publicInstances.slice(index, index + 6).map(async (row) => {
        update.inbound[hostKey(batch.project, row.InstanceId)] = await readInbound(batch, row, at, request);
      }));
    }
  }
  if (balance) update.balance = await balance;
  return update;
}

export function storeMonitoringCloud(
  s: Workspace, update: CloudUpdate,
) {
  const state = monitoringState(s);
  if (update.balance && update.at > (state.balance?.at ?? 0)) {
    const balance = update.balance;
    state.balance = "issue" in balance
      ? { at: update.at, misses: (state.balance?.misses ?? 0) + 1, issue: balance.issue, last: state.balance?.last }
      : { at: update.at, misses: 0, last: balance };
  }
  state.expiry = update.expiry;
  for (const key of Object.keys(state.inbound)) {
    if (!Object.hasOwn(update.expiry, key)) delete state.inbound[key];
  }
  for (const [key, points] of Object.entries(update.inbound)) {
    const history = new Map((state.inbound[key] ?? []).map((p) => [p.at, p]));
    for (const p of points) history.set(p.at, p);
    state.inbound[key] = [...history.values()]
      .filter((p) => p.at >= update.at - 7 * 86400000)
      .sort((a, b) => a.at - b.at).slice(-10081);
  }
}
