import type { Resource, Workspace } from "../src/domain/model.ts";
import type { LiveConfig } from "./config.ts";
import { readCloudRpc } from "./cloud-cost.ts";

type RecordEntry = NonNullable<Resource["diskSnapshots"]>[string];
type Reading = NonNullable<RecordEntry["reading"]>;
type Result = { project: string; instance: string; disk: string; value: RecordEntry };

/** 先确认磁盘在该实例，再按同一实例、源盘、地域读完快照清单。只返回元数据。 */
export async function readDiskSnapshots(region: string, instance: string, disk: string, request = fetch): Promise<Reading> {
  const host = "ecs." + region + ".aliyuncs.com";
  const version = "2014-05-26";
  const disks = await readCloudRpc(host, "DescribeDisks", version, {
    RegionId: region, InstanceId: instance, DiskIds: JSON.stringify([disk]), MaxResults: "100",
  }, request);
  const found = disks.Disks?.Disk;
  if (!Array.isArray(found) || found.length !== 1 || disks.NextToken ||
      found[0]?.DiskId !== disk || found[0].RegionId !== region || found[0].Status !== "In_use" ||
      (found[0].InstanceId !== instance && !found[0].Attachments?.Attachment?.some((v: {InstanceId?: string}) => v.InstanceId === instance)))
    throw Error("未核实源盘与当前实例的挂载关系。");
  const tokens = new Set<string>();
  const points = new Map<string, {status: string; created: number}>();
  let next: string | undefined;
  do {
    const data = await readCloudRpc(host, "DescribeSnapshots", version, {
      RegionId: region, InstanceId: instance, DiskId: disk, MaxResults: "100", ...(next ? {NextToken: next} : {}),
    }, request);
    const page = data.Snapshots?.Snapshot;
    if (!Array.isArray(page) || page.length > 100) throw Error("快照清单分页不完整。");
    for (const row of page) {
      if (!row || row.SourceDiskId !== disk || row.RegionId !== region ||
          typeof row.SnapshotId !== "string" || !/^s-[a-z0-9]{1,48}$/.test(row.SnapshotId) ||
          !["accomplished", "progressing", "failed"].includes(row.Status) ||
          typeof row.CreationTime !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(row.CreationTime))
        throw Error("快照的源盘、地域、时间或状态待核对。");
      const created = Date.parse(row.CreationTime);
      const prior = points.get(row.SnapshotId);
      if (!Number.isFinite(created) || created <= 0 || created > Date.now() + 2000 ||
          (prior && (prior.status !== row.Status || prior.created !== created)))
        throw Error("快照在分页期间发生变化，等待复查。");
      points.set(row.SnapshotId, {status: row.Status, created});
    }
    if (data.NextToken != null && typeof data.NextToken !== "string") throw Error("快照清单分页不完整。");
    next = data.NextToken || undefined;
    if (next) {
      if (typeof next !== "string" || next.length > 2048 || tokens.has(next) || tokens.size >= 199)
        throw Error("快照清单分页不完整。");
      tokens.add(next);
    }
  } while (next);
  const result: Reading = {at: Date.now(), complete: 0, pending: 0, failed: 0};
  for (const [id, item] of points) {
    if (item.status === "accomplished") {
      result.complete++;
      if (!result.latest || item.created > result.latest.created) result.latest = {id, created: item.created};
    } else if (item.status === "progressing") result.pending++;
    else result.failed++;
  }
  return result;
}

export async function collectDiskSnapshots(c: LiveConfig, verified: boolean, request = fetch): Promise<Result[]> {
  const results: Result[] = [];
  if (!c.accountId) return results;
  for (const e of c.ecs ?? []) {
    for (const [instance, disks] of Object.entries(e.snapshotDisks ?? {})) {
      for (const disk of disks) {
        const value: RecordEntry = {account: c.accountId, region: e.region, attempted: Date.now()};
        if (!verified) value.issue = "云账号身份待核实。";
        else {
          try {
            value.reading = await readDiskSnapshots(e.region, instance, disk, request);
          } catch (err) {
            const message = err instanceof Error ? err.message : "";
            value.issue = /^(快照|未核实源盘|只读接口返回 HTTP \d{3}$)/.test(message)
              ? message : "云盘快照读取未完成。";
          }
        }
        results.push({project: e.project, instance, disk, value});
      }
    }
  }
  return results;
}

export function storeDiskSnapshots(s: Workspace, results: Result[]) {
  for (const {project, instance, disk, value} of results) {
    const host = s.resources.find((r) => r.id === "ecs/" + project + "/" + instance);
    if (!host) continue;
    const table = host.diskSnapshots ??= {};
    const prior = table[disk];
    if (prior && prior.attempted >= value.attempted && prior.region === value.region && prior.account === value.account) continue;
    const same = prior?.account === value.account && prior.region === value.region;
    table[disk] = {...value, reading: value.reading ?? (same ? prior.reading : undefined)};
    s.runs.unshift({
      id: ["SNAP", project, instance, disk, value.attempted].join("-"), project, target: instance,
      name: "登记源盘快照核对", at: value.attempted, planned: value.attempted, result: value.issue ? "结果未知" : "成功",
      detail: disk + " · " + (value.issue ?? ("已核对成功快照 " + value.reading!.complete + " 个。")),
    });
  }
  s.runs = s.runs.slice(0, 600);
}
