import { kibibytesToGB } from "./host-observation.ts";
import type { Mode, Resource, SshSnapshot } from "./model.ts";

const bytesPerKiB = 1_024;
const bytesPerGB = 1_000_000_000;
const storedUnitBytes = {
  B: 1,
  KiB: bytesPerKiB,
  MiB: bytesPerKiB ** 2,
  GiB: bytesPerKiB ** 3,
  TiB: bytesPerKiB ** 4,
};
const decimalUnits = [
  ["TB", 1_000_000_000_000],
  ["GB", bytesPerGB],
  ["MB", 1_000_000],
  ["KB", 1_000],
] as const;

function gigabytes(bytes: number) {
  return (bytes / bytesPerGB).toFixed(2) + " GB";
}

function storageSize(bytes: number) {
  const [unit, scale] = decimalUnits.find(([, scale]) => bytes >= scale) ?? ["B", 1];
  return Number((bytes / scale).toFixed(2)) + " " + unit;
}

function storedCapacity(text: string) {
  return text.replace(
    /\b(\d+(?:,\d{3})*(?:\.\d+)?)\s+(TiB|GiB|MiB|KiB|B)\b/g,
    (match: string, amount: string, unit: keyof typeof storedUnitBytes) => {
      const bytes = Number(amount.replaceAll(",", "")) * storedUnitBytes[unit];
      if (!Number.isFinite(bytes)) return match;
      return unit === "GiB" ? gigabytes(bytes) : storageSize(bytes);
    },
  );
}

export function hostCapacityDisplayRows(host: SshSnapshot, last: SshSnapshot["samples"][number]): Resource["fields"] {
  const fromKiB = (kib: number) => kibibytesToGB(kib).toFixed(2) + " GB";
  const memoryUsed = host.memoryUsedKiB === undefined
    ? "约 " + fromKiB(host.memoryKiB * last.mem / 100)
    : fromKiB(host.memoryUsedKiB);
  const diskUsed = host.rootDiskUsedKiB === undefined
    ? "待采集"
    : fromKiB(host.rootDiskUsedKiB);
  return [
    ["CPU", "总量 " + host.vcpu + " vCPU · 折算已用 " + (host.vcpu * last.cpu / 100).toFixed(2) +
      " vCPU · 使用率 " + last.cpu.toFixed(2) + "%"],
    ["内存", "总量 " + fromKiB(host.memoryKiB) + " · 已用 " + memoryUsed + " · 使用率 " + last.mem.toFixed(2) + "%"],
    ["系统盘 /", "总量 " + fromKiB(host.rootDiskKiB) + " · 已用 " + diskUsed + " · 使用率 " + last.disk.toFixed(2) + "%（按可用空间）"],
  ];
}

const capacityFields = new Set([
  "规格", "镜像大小", "根文件系统容量", "预计释放", "上次成功 · 预计释放", "实际释放",
]);

export function displayStorageCapacities(resources: Resource[], mode: Mode) {
  const disks = new Map(
    resources.flatMap((r) => r.sshSnapshot
      ? [[r.project + "/" + r.code, r.sshSnapshot.rootDiskKiB] as const]
      : []),
  );
  for (const r of resources) {
    const diskKiB = r.backupSource === "ecs" ? disks.get(r.project + "/" + r.code) : undefined;
    const image = r.checks?.image;
    r.fields = r.fields.map((field) => {
      const [label, value] = field;
      if (label === "根文件系统容量" && diskKiB !== undefined)
        return [label, gigabytes(diskKiB * bytesPerKiB)];
      if (label === "预计释放" && image?.scanOk && image.bytes != null)
        return [label, storageSize(image.bytes)];
      if (mode === "demo" && label === "实际释放" && image?.bytes != null && value.endsWith(" · 演练观测"))
        return [label, storageSize(image.bytes) + " · 演练观测"];
      return capacityFields.has(label) ? [label, storedCapacity(value)] : field;
    });
  }
}
