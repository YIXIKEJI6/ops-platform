import type { DataMount, Resource, Workspace } from "../src/domain/model.ts";
import { audit } from "./rules.ts";

export type DockerHealth = {
  status: "healthy" | "unhealthy" | "starting" | "none" | "unknown" | "inactive";
  checkedAt?: number;
  exitCode?: number;
  intervalSeconds?: number;
  timeoutSeconds?: number;
  endpoint?: string;
};
export type DockerReceipt = {
  at: number;
  engine: string;
  healthVersion?: 1;
  images: { id: string; tags: string[]; size: number }[];
  containers: {
    id: string;
    name: string;
    state: string;
    imageId: string;
    imageRef: string;
    compose?: {project: string; service: string; oneoff: boolean};
    health?: DockerHealth;
    dataMount?: DataMount;
  }[];
};

const immutable = /^sha256:[0-9a-f]{64}$/;
const text = (v: unknown, max = 255) =>
  typeof v === "string" &&
  !!v.trim() &&
  v.length <= max &&
  !/[\x00-\x1f\x7f]/.test(v);
const states: Record<string, string> = {
  running: "运行中",
  exited: "已退出",
  created: "已创建",
  paused: "已暂停",
  restarting: "重启中",
  removing: "移除中",
  dead: "已终止",
};
const labels: Record<DockerHealth["status"], string> = {
  healthy: "健康", unhealthy: "不健康", starting: "启动检查中", none: "未配置自检", unknown: "未取得自检", inactive: "未运行自检",
};
function validHealth(h: DockerHealth) {
  if (!h || !Object.hasOwn(labels,h.status)) return false;
  if (h.checkedAt !== undefined && (!Number.isSafeInteger(h.checkedAt) || h.checkedAt <= 0 || h.checkedAt > 8640000000000000)) return false;
  if (h.exitCode !== undefined && (!Number.isSafeInteger(h.exitCode) || h.exitCode < -1 || h.exitCode > 255)) return false;
  if ((h.exitCode === undefined) !== (h.checkedAt === undefined)) return false;
  if ([h.intervalSeconds, h.timeoutSeconds].some((v) => v !== undefined && (!Number.isSafeInteger(v) || v < 1))) return false;
  if (h.endpoint !== undefined) {
    if (typeof h.endpoint !== "string" || !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?\/[a-zA-Z0-9_/-]{1,100}$/.test(h.endpoint)) return false;
    try {
      const url = new URL(h.endpoint);
      if (url.port === "0" || !/(?:^|\/)(?:health(?:z|check)?|ready(?:z|ness)?|live(?:z|ness)?|ping|status)(?:\/|$)/i.test(url.pathname)) return false;
    } catch { return false; }
  }
  return true;
}

export class DockerInventoryValidation extends Error {}

export function validateDocker(
  d: DockerReceipt,
  observed: number,
  expectedRunning: number | undefined,
  os: string | undefined,
  kernel: string | undefined,
  maxEntries = 10000,
) {
  if (
    !d ||
    !Number.isSafeInteger(d.at) ||
    d.at <= 0 ||
    d.at > observed + 2000 ||
    observed - d.at > 600000 ||
    !text(d.engine, 100) ||
    !text(os, 160) ||
    !text(kernel, 160) ||
    !Array.isArray(d.images) ||
    !Array.isArray(d.containers) ||
    (d.healthVersion !== undefined && d.healthVersion !== 1) ||
    d.images.length > maxEntries ||
    d.containers.length > maxEntries
  )
    throw new DockerInventoryValidation("Docker 快照时间或主机信息无效。");
  const images = new Set<string>(),
    containers = new Set<string>();
  for (const im of d.images) {
    if (
      !im ||
      typeof im.id !== "string" ||
      !immutable.test(im.id) ||
      images.has(im.id) ||
      !Number.isSafeInteger(im.size) ||
      im.size < 0 ||
      !Array.isArray(im.tags) ||
      im.tags.length > 512 ||
      im.tags.some((t) => !text(t))
    )
      throw new DockerInventoryValidation("Docker 镜像摘要、标签或大小无效。");
    images.add(im.id);
  }
  for (const c of d.containers) {
    if (
      !c ||
      typeof c.id !== "string" ||
      !/^[0-9a-f]{64}$/.test(c.id) ||
      containers.has(c.id) ||
      !text(c.name) ||
      !text(c.imageRef) ||
      (c.dataMount !== undefined && (!c.dataMount || c.state !== "running" || !c.compose || c.compose.oneoff ||
        !text(c.dataMount.directory, 180) || !/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+$/.test(c.dataMount.directory) ||
        !["volume", "bind", "tmpfs"].includes(c.dataMount.kind) || typeof c.dataMount.writable !== "boolean" ||
        (c.dataMount.device !== undefined && (c.dataMount.kind === "tmpfs" || typeof c.dataMount.device !== "string" || !/^\/dev\/(vd[a-z]+|nvme\d+n\d+)$/.test(c.dataMount.device))) ||
        (c.dataMount.diskId !== undefined && (!c.dataMount.device || typeof c.dataMount.diskId !== "string" || !/^d-[a-z0-9]{12,32}$/.test(c.dataMount.diskId))))) ||
      (c.health !== undefined && !validHealth(c.health)) ||
      (d.healthVersion === 1 && !c.health) ||
      (c.compose !== undefined && (!c.compose || typeof c.compose.oneoff !== "boolean" ||
        ![c.compose.project,c.compose.service].every((v) => typeof v === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(v)))) ||
      !Object.hasOwn(states, c.state) ||
      !images.has(c.imageId)
    )
      throw new DockerInventoryValidation("Docker 容器与镜像的引用无法核对。");
    containers.add(c.id);
  }
  if (
    d.containers.filter((c) => c.state === "running").length !== expectedRunning
  )
    throw new DockerInventoryValidation("Docker 明细与主机的运行中容器计数不符。");
}

// SSH 与常驻镜像采集器共用相同主机和镜像编号，重复采集不会增加重复记录。
export function storeDocker(
  s: Workspace,
  host: Resource,
  d: DockerReceipt,
  os: string,
  kernel: string,
  scheduled = false,
  managesImages = true,
) {
  const scope = host.project + "/" + host.code + "/";
  const imagePrefix = "discovered/" + scope,
    containerPrefix = "docker-container/" + scope;
  const scanId = "image-scan/" + host.project + "/" + host.code;
  const old = new Map(s.resources.map((r) => [r.id, r]));
  if (host.dockerInventory && host.dockerInventory.at >= d.at) return;
  const byImage = new Map<string, DockerReceipt["containers"]>();
  for (const c of d.containers) {
    const list = byImage.get(c.imageId) ?? [];
    list.push(c);
    byImage.set(c.imageId, list);
  }
  const common = {
    module: "images",
    project: host.project,
    owner: host.owner,
    time: d.at,
    ...(host.teamHost && {sshInventoryHost: host.id}),
  } as const;
  const at = new Date(d.at).toISOString();
  const running = d.containers.filter((c) => c.state === "running").length;
  host.dockerInventory = {
    at: d.at,
    engine: d.engine,
    operatingSystem: os,
    kernel,
    containers: d.containers.length,
    running,
    images: d.images.length,
  };
  const rows: Resource[] = d.containers.map((c) => ({
    ...common,
    id: containerPrefix + c.id,
    group: "容器清单",
    code: c.id,
    name: c.name,
    status: states[c.state],
    tone: c.state === "running" ? "good" : "muted",
    fields: [
      ["主机", host.code],
      ["关联镜像", c.imageRef],
      ["镜像 ID", c.imageId],
      ["容器状态", c.state],
      ...(c.compose ? [["Compose 项目", c.compose.project], ["Compose 服务", c.compose.service]] as Resource["fields"] : []),
      ...(c.health ? [["容器自检", labels[c.health.status]]] as Resource["fields"] : []),
      ...(c.health?.checkedAt ? [["最近自检（北京时间）", new Date(c.health.checkedAt).toLocaleString("zh-CN", { timeZone:"Asia/Shanghai", hour12:false })], ["退出码", String(c.health.exitCode)]] as Resource["fields"] : []),
      ...(c.health?.endpoint ? [["容器内自检入口", c.health.endpoint]] as Resource["fields"] : []),
      ["采集来源", "SSH 只读 · Docker Engine"],
      ["最近成功读取", at],
    ],
  }));
  const updateImages = managesImages && (old.get(scanId)?.time ?? 0) <= d.at;
  if (updateImages) {
    for (const im of d.images) {
      const refs = byImage.get(im.id) ?? [],
        active = refs.filter((c) => c.state === "running").length;
      const tags = [...new Set(im.tags.filter((t) => t !== "<none>:<none>"))];
      const id = imagePrefix + im.id.slice(7);
      rows.push({
        ...common,
        id,
        group: "镜像清单",
        code: im.id.slice(7),
        name: tags.join("、") || "无标签 · " + im.id.slice(7, 19),
        status: refs.length ? "在用保护" : "部署引用待核对",
        tone: refs.length ? "info" : "muted",
        checks: {
          image: {
            running: active,
            deployments: null,
            protectedUntil: null,
            bytes: null,
            scanOk: true,
          },
        },
        fields: [
          ["主机", host.code],
          ["镜像 ID", im.id],
          ["镜像大小", Math.round((im.size / 1048576) * 10) / 10 + " MiB"],
          ["引用容器", active + " 运行 · " + (refs.length - active) + " 其他"],
          [
            "容器名称",
            refs.map((c) => c.name).join("、") || "本次未见容器引用",
          ],
          ["部署引用", "尚未采集部署清单"],
          ["预计释放", "待核实"],
          [
            "首次发现",
            old.get(id)?.fields.find(([k]) => k === "首次发现")?.[1] ?? at,
          ],
          ["最近成功读取", at],
          ["采集来源", "SSH 只读 · Docker Engine"],
        ],
      });
    }
    rows.push({
      ...common,
      id: scanId,
      group: "主机扫描",
      name: host.name,
      code: host.code,
      status: "扫描完成",
      tone: "good",
      fields: [
        ["主机", host.code],
        [
          "本次覆盖",
          d.images.length + " 个镜像 · " + d.containers.length + " 个容器",
        ],
        ["运行中容器", String(running)],
        ["Docker Engine", d.engine],
        ["操作系统", os],
        ["内核", kernel],
        ["最近成功读取", at],
        ["采集来源", scheduled ? "SSH 定时只读扫描" : "SSH 单次只读扫描"],
      ],
    });
  }
  s.resources = s.resources.filter(
    (r) =>
      !r.id.startsWith(containerPrefix) &&
      !(updateImages && (r.id === scanId || r.id.startsWith(imagePrefix))),
  );
  s.resources.push(...rows);
  const detail =
    d.images.length +
    " 个镜像，" +
    d.containers.length +
    " 个容器，其中 " +
    running +
    " 个运行中。";
  s.runs.unshift({
    id: "DOCKER-" + host.project + "-" + host.code + "-" + d.at,
    project: host.project,
    target: host.code,
    name: "Docker 只读盘点",
    planned: d.at,
    at: d.at,
    result: "成功",
    detail,
  });
  s.runs = s.runs.slice(0, 600);
  if (!scheduled) audit(
    s,
    host.project,
    "记录 Docker 清单",
    host.id,
    "本机工作台",
    detail,
    "已核对主机指纹的只读 SSH 采集",
    d.at,
  );
}
