import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { NginxInventory, Resource, SshSnapshot, Workspace } from "../src/domain/model.ts";
import { availableMemoryKiB } from "../src/domain/host-observation.ts";
import { readConfig, type LiveConfig } from "./config.ts";
import { accountStore } from "./db.ts";
import { audit } from "./rules.ts";
import {
  storeDocker,
  validateDocker,
  type DockerReceipt,
} from "./ssh-docker-inventory.ts";

export type SshReceipt = Omit<SshSnapshot, "at"> & {
  instanceId: string;
  region: string;
  observedAt: number;
  vendor: string;
  system: string;
  docker?: DockerReceipt;
  dockerIssue?: string;
  nginx?: NginxInventory;
  nginxIssue?: string;
  operatingSystem?: string;
  kernel?: string;
};
const positive = (v: number) => Number.isSafeInteger(v) && v > 0;
const pct = (v: number) => Number.isFinite(v) && v >= 0 && v <= 100;
const validUsed = (used: number | undefined, total: number) =>
  used === undefined || (Number.isSafeInteger(used) && used >= 0 && used <= total);

// 只从本机受信任的采样文件导入配置清单内的实例。云 API 的同步状态单独保留。
export function recordSshSnapshot(
  s: Workspace,
  c: LiveConfig,
  project: string,
  raw: SshReceipt,
  now: number,
  scheduled = false,
) {
  const p = c.projects.find((p) => p.id === project);
  if (
    !p ||
    !c.ecs?.some(
      (e) =>
        e.project === project &&
        e.region === raw.region &&
        e.instances.includes(raw.instanceId),
    )
  )
    throw Error("这台实例和地域不在项目接入清单中。");
  if (
    raw.vendor !== "Alibaba Cloud" ||
    raw.system !== "Linux" ||
    !positive(raw.observedAt) ||
    raw.observedAt > now + 2000 ||
    ![raw.vcpu, raw.memoryKiB, raw.rootDiskKiB].every(positive) ||
    !validUsed(raw.memoryUsedKiB, raw.memoryKiB) ||
    !validUsed(raw.rootDiskUsedKiB, raw.rootDiskKiB) ||
    !Number.isSafeInteger(raw.uptimeSeconds) ||
    raw.uptimeSeconds < 0 ||
    (raw.runningContainers !== undefined &&
      (!Number.isSafeInteger(raw.runningContainers) ||
        raw.runningContainers < 0)) ||
    !Array.isArray(raw.samples) ||
    !raw.samples.length ||
    raw.samples.length > 180
  )
    throw Error("主机实采凭据不完整。");
  const samples = raw.samples.map(({ at, cpu, mem, disk, memoryAvailableKiB }, i) => {
    if (
      !positive(at) ||
      at > raw.observedAt + 2000 ||
      raw.observedAt - at > 600000 ||
      (i > 0 && at <= raw.samples[i - 1].at) ||
      ![cpu, mem, disk].every(pct) ||
      !validUsed(memoryAvailableKiB, raw.memoryKiB)
    )
      throw Error("样本数值或采集时间无效。");
    const available = memoryAvailableKiB ?? (
      i === raw.samples.length - 1 && raw.memoryUsedKiB !== undefined
        ? raw.memoryKiB - raw.memoryUsedKiB
        : Math.round(raw.memoryKiB * (100 - mem) / 100)
    );
    return { at, cpu, mem, disk, memoryAvailableKiB: available };
  });
  const last = samples[samples.length - 1];
  const id = "ecs/" + project + "/" + raw.instanceId;
  const existing = s.resources.find((r) => r.id === id);
  const managesImages = !c.imageHosts?.some((h) => h.project === project && h.id === raw.instanceId);
  if (raw.docker !== undefined)
    validateDocker(
      raw.docker,
      raw.observedAt,
      raw.runningContainers,
      raw.operatingSystem,
      raw.kernel,
    );
  if (existing?.sshSnapshot && existing.sshSnapshot.at >= last.at) {
    if (raw.docker)
      storeDocker(s, existing, raw.docker, raw.operatingSystem!, raw.kernel!, scheduled, managesImages);
    return id;
  }
  const host: Resource = existing ?? {
    id,
    project,
    code: raw.instanceId,
    name: p.name + " · ECS 主机",
    owner: p.owner,
    module: "resources",
    group: "ECS 主机",
    time: last.at,
    status: "已取得主机快照",
    tone: "info",
    fields: [
      ["地域", raw.region],
      ["实例 ID", raw.instanceId],
      ["识别依据", "阿里云 ECS 实例元数据"],
    ],
  };
  const retained = new Map<number, SshSnapshot["samples"][number]>();
  const previous = existing?.sshSnapshot;
  if (previous) {
    for (const point of previous.samples) {
      if (point.at < now - 7 * 86400000 || point.at >= samples[0].at) continue;
      retained.set(Math.floor(point.at / 60000), point.memoryAvailableKiB !== undefined ? point : {
        ...point, memoryAvailableKiB: availableMemoryKiB(previous, point),
      });
    }
  }
  host.sshSnapshot = {
    at: last.at,
    samples: [...retained.values(), ...samples].slice(-10260),
    vcpu: raw.vcpu,
    memoryKiB: raw.memoryKiB,
    memoryUsedKiB: raw.memoryUsedKiB,
    rootDiskKiB: raw.rootDiskKiB,
    rootDiskUsedKiB: raw.rootDiskUsedKiB,
    privateIp: typeof raw.privateIp === "string" && isIPv4(raw.privateIp) ? raw.privateIp : undefined,
    publicIp: typeof raw.publicIp === "string" && isIPv4(raw.publicIp) ? raw.publicIp : undefined,
    uptimeSeconds: raw.uptimeSeconds,
    ...(raw.runningContainers !== undefined
      ? { runningContainers: raw.runningContainers }
      : {}),
  };
  if (!host.owner && p.owner) host.owner = p.owner;
  if (!existing) s.resources.push(host);
  else if (host.status === "已取得主机快照") host.time = last.at;
  const runId =
    "SSH-" +
    createHash("sha256")
      .update(JSON.stringify([id, last.at]))
      .digest("hex")
      .slice(0, 16);
  const summary =
    (scheduled ? "SSH 后台只读采集 " : "SSH 单次只读采集 ") +
    samples.length +
    " 个样本。末次 CPU " +
    last.cpu +
    "%，内存 " +
    last.mem +
    "%，系统盘 " +
    last.disk +
    "%。";
  s.runs.unshift({
    id: runId,
    project,
    name: scheduled ? "SSH 主机定时巡检" : "SSH 主机只读巡检",
    target: raw.instanceId,
    planned: samples[0].at,
    at: last.at,
    result: "成功",
    detail: summary,
  });
  s.runs = s.runs.slice(0, 600);
  if (!scheduled) audit(
    s,
    project,
    "记录主机实测",
    id,
    "本机工作台",
    summary,
    "指定实例的只读 SSH 实测",
    now,
  );
  if (raw.docker)
    storeDocker(s, host, raw.docker, raw.operatingSystem!, raw.kernel!, scheduled, managesImages);
  return id;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const [project, file] = process.argv.slice(2);
  if (!project || !file) throw Error("需要项目编号和本机只读采样文件。");
  const config = readConfig();
  const receipt = JSON.parse(await readFile(file, "utf8"));
  const store = accountStore(
    resolve(process.env.OPS_STATE_DIR ?? ".local"),
    config.accountId,
  );
  try {
    store.change("live", (s) =>
      recordSshSnapshot(s, config, project, receipt, Date.now()),
    );
  } finally {
    store.close();
  }
}
