import type { Resource, SshSnapshot } from "./model.ts";

export const managedHostGroup = "纳管主机";
export const resourceTabs = ["主机","服务与资料"];
export function resourceTab(group: string) {
  return ["项目服务","项目交接","服务与资料"].includes(group) ? "服务与资料" : "主机";
}

export function isManagedHost(resource: Resource) {
  return resource.module === "resources" && (resource.group === "ECS 主机" || resource.group === "SSH 主机");
}

export function managedHostId(host: Resource) {
  return host.hostAliasOf ?? host.id;
}

const sampleAt = (host: Resource) => host.sshMonitor?.lastRead ?? host.sshSnapshot?.at ?? 0;
export type HostEntry = {primary:Resource; records:Resource[]};

export function managedHostEntries(resources: readonly Resource[]) {
  const hosts = new Map<string, HostEntry>();
  for (const host of resources.filter(isManagedHost)) {
    const key = JSON.stringify([host.project,managedHostId(host)]);
    const entry = hosts.get(key);
    if (!entry) hosts.set(key,{primary:host,records:[host]});
    else {
      entry.records.push(host);
      if (sampleAt(host)>sampleAt(entry.primary)) entry.primary=host;
    }
  }
  return [...hosts.values()];
}

export function managedHosts(resources: readonly Resource[]) {
  return managedHostEntries(resources).map(entry=>entry.primary);
}

export const isEcsRecord = (r:Resource) => r.group==="ECS 主机" && !r.id.startsWith("ssh/");
export const isSshRecord = (r:Resource) => r.group==="SSH 主机" || r.id.startsWith("ssh/") || !!r.sshMonitor || !!r.sshSnapshot;

// 旧链接保留原来源筛选。双来源主机仍只显示一行，详情进入选中来源的原始记录。
export function hostRecordFor(entry:HostEntry,source:string) {
  if (source!=="ECS 主机" && source!=="SSH 主机") return entry.primary;
  const matching=entry.records.filter(source==="ECS 主机" ? isEcsRecord : isSshRecord);
  return matching.reduce<Resource|undefined>((latest,r)=>!latest || sampleAt(r)>sampleAt(latest) ? r : latest,undefined);
}

export const kibibytesToGB = (kib: number) => kib * 1_024 / 1_000_000_000;

export function availableMemoryKiB(snapshot: SshSnapshot, sample: SshSnapshot["samples"][number]) {
  const measured = sample.memoryAvailableKiB;
  if (measured !== undefined) return Number.isSafeInteger(measured) && measured >= 0 ? measured : undefined;
  const available = sample.at === snapshot.at && snapshot.memoryUsedKiB !== undefined
    ? snapshot.memoryKiB - snapshot.memoryUsedKiB
    : snapshot.memoryKiB * (100 - sample.mem) / 100;
  if (Number.isFinite(available) && available >= 0 && available <= snapshot.memoryKiB)
    return Math.round(available);
}

export function availableMemoryGB(snapshot: SshSnapshot, sample: SshSnapshot["samples"][number]) {
  const available = availableMemoryKiB(snapshot, sample);
  return available === undefined ? undefined : kibibytesToGB(available);
}

export function sshSampleGap(seconds = 120) {
  return (seconds + 45) * 1000;
}

export function hostMemoryCapacity(host?: Resource) {
  const snapshot = host?.sshSnapshot;
  const gap = sshSampleGap(host?.sshMonitor?.seconds);
  const points = snapshot?.samples.flatMap((sample) => {
    const value = availableMemoryGB(snapshot, sample);
    return value === undefined ? [] : [{ at: sample.at, value }];
  }) ?? [];
  return { points, gap, fresh: gap * 2 };
}

export function hostObservation(r: Resource, now = Date.now()) {
  const m = r.sshMonitor;
  if (!m && r.sshInventory) {
    const {at,seconds,docker} = r.sshInventory;
    const active = r.status==="采集中" && at<=now+2000 && now-at<=sshSampleGap(seconds);
    return {label:active ? "持续采集中" : r.status==="采集中" ? "读数已过期" : r.status,
      active,currentDocker:active && docker==="ok" && r.dockerInventory?.at===at};
  }
  if (!m) return { label: "单次只读快照", active: false, currentDocker: false };
  const fresh =
    m.lastRead !== undefined && m.lastRead <= now + 2000 && now - m.lastRead <= sshSampleGap(m.seconds);
  const active = m.status === "采集中" && fresh;
  return {
    label: active
      ? "持续采集中"
      : m.status === "采集中"
        ? "读数已过期"
        : m.status,
    active,
    currentDocker:
      active &&
      !m.dockerIssue &&
      !!r.dockerInventory &&
      r.dockerInventory.at <= now + 2000 &&
      now - r.dockerInventory.at <= (m.seconds + 60) * 1000,
  };
}

export function collectedAcrossRestart(r: Resource, serverStartedAt: number, now = Date.now()) {
  const monitor = r.sshMonitor;
  return monitor?.collector === "独立进程" && !!monitor.sessionAt && monitor.sessionAt < serverStartedAt &&
    !!monitor.lastRead && monitor.lastRead > serverStartedAt && hostObservation(r, now).active;
}
