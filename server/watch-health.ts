import { isActiveIncident, type Incident, type Notice, type Station, type Workspace } from "../src/domain/model.ts";
import type { LiveConfig } from "./config.ts";
import { personalChannelAllowed } from "./channels.ts";
import { hostObservation } from "../src/domain/host-observation.ts";

export function hostCollectionHealth(s: Workspace, monitors: LiveConfig["sshMonitors"], now: number) {
  const result = { expected: monitors?.length ?? 0, current: 0, waiting: 0, missing: 0, partialDocker: 0, since: now };
  for (const m of monitors ?? []) {
    const r = s.resources.find((r) => r.id === "ecs/" + m.project + "/" + m.instanceId);
    const observation = r && hostObservation(r, now);
    if (observation?.currentDocker) { result.current++; continue; }
    if (observation?.active) result.partialDocker++;
    else if (r?.sshMonitor?.status === "等待解锁") result.waiting++;
    else result.missing++;
    const monitor = r?.sshMonitor;
    const failedAt = monitor?.status === "采集中" && monitor.lastRead && !observation?.active
      ? monitor.lastRead + (m.seconds + 45) * 1000 : !observation?.active ? monitor?.changedAt : undefined;
    if (failedAt && failedAt > 0) result.since = Math.min(result.since, failedAt);
  }
  return result;
}

export function validWatchLimit(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1000 && value <= 3600000;
}
export function watchLimit(saved?: number) {
  const configured = Number(process.env.OPS_WATCH_LIMIT_MS);
  return validWatchLimit(saved) ? saved : validWatchLimit(configured) ? configured : 300000;
}
export function personalWecomExpected(c: LiveConfig) {
  return c.projects.some((p) => p.personal) && (!c.notificationChannels ||
    [...c.notificationChannels.key, ...c.notificationChannels.urgent].includes("企业微信"));
}
function hasDeliveryIssue(c: LiveConfig, a: Incident, now: number, limit: number) {
  if (!isActiveIncident(a) || a.notificationPaused) return false;
  const latest = new Map<string, Notice>();
  for (const n of a.notices) {
    if (n.status === "已取消" || !personalChannelAllowed(c, a, n.channel)) continue;
    const key = n.channel + "/" + n.person;
    if ((latest.get(key)?.at ?? 0) <= n.at) latest.set(key, n);
  }
  return [...latest.values()].some((n) =>
    ["失败", "未配置", "待核对"].includes(n.status) ||
    (["排队中", "发送中"].includes(n.status) && now - n.at >= limit));
}
export function workstationHealth(
  s: Workspace, c: LiveConfig, worker: number, personal: Station["personalWecom"], now = Date.now(),
  monitors = c.sshMonitors, monitorConfigIssue?: string,
) {
  const limit = watchLimit(s.watchLimitMs);
  const active = worker > 0 && worker <= now && now - worker < limit;
  const deliveryIssue = s.incidents.some((a) => hasDeliveryIssue(c, a, now, limit));
  const personalChannel = !personalWecomExpected(c) ? "unused" :
    !personal || now - personal.at > 360000 || personal.at > now ? "unknown" : personal.ready ? "ready" : "blocked";
  const channelIssue = deliveryIssue || personalChannel === "blocked";
  const hosts = { ...hostCollectionHealth(s, monitors, now), ...(monitorConfigIssue ? { issue: monitorConfigIssue } : {}) };
  return { worker, active, ready: active && !channelIssue && personalChannel !== "unknown" && !hosts.issue && hosts.current === hosts.expected,
    channelIssue, deliveryIssue, personalChannel, hosts, watchLimitMs: limit };
}
