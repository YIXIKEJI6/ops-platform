import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { NginxInventory, Workspace } from "../src/domain/model.ts";
import { readConfig, type LiveConfig } from "./config.ts";
import { accountStore } from "./db.ts";
import { domainName, inventoryKey } from "./domain-inventory.ts";
import { audit } from "./rules.ts";

const natural = (n: number) => Number.isSafeInteger(n) && n >= 0;
const ports = (list: number[]) =>
  Array.isArray(list) &&
  list.length <= 1024 &&
  list.every((p) => Number.isInteger(p) && p > 0 && p <= 65535);
const hash = (s: string) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
export function recordDomainSnapshot(
  s: Workspace,
  c: LiveConfig,
  project: string,
  d: NginxInventory,
  now = Date.now(),
  scheduled = false,
) {
  if (
    !c.ecs?.some(
      (e) =>
        e.project === project &&
        e.region === d.region &&
        e.instances.includes(d.instanceId),
    )
  )
    throw Error("实例和地域未在本项目登记。");
  if (
    d.kind !== "nginx-sites" ||
    !Number.isSafeInteger(d.at) ||
    d.at <= 0 ||
    d.at > now + 2000 ||
    !Array.isArray(d.sources) ||
    d.sources.length > 512 ||
    !Array.isArray(d.sites) ||
    d.sites.length > 10000 ||
    !d.dns ||
    typeof d.dns !== "object" ||
    Array.isArray(d.dns)
  )
    throw Error("域名盘点凭据无效。");
  const sources = new Set<string>();
  for (const r of d.sources) {
    if (
      !r ||
      (r.source !== "宿主机" &&
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,252}$/.test(r.source)) ||
      r.complete !== true ||
      !ports(r.published) ||
      ![r.configFiles, r.serverBlocks, r.unnamedBlocks].every(natural) ||
      r.configFiles < 1 ||
      r.unnamedBlocks > r.serverBlocks
    )
      throw Error("Nginx 配置未读全，上次成功盘点已保留。");
    sources.add(r.source);
  }
  for (const site of d.sites)
    if (
      !site ||
      !sources.has(site.source) ||
      !domainName(site.domain) ||
      !ports(site.ports) ||
      !Array.isArray(site.files) ||
      !site.files.length ||
      site.files.length > 512 ||
      site.files.some(
        (p) =>
          typeof p !== "string" ||
          p.length > 1024 ||
          !p.startsWith("/") ||
          /[\x00-\x1f]/.test(p),
      ) ||
      !Array.isArray(site.certs) ||
      site.certs.length > 32 ||
      site.certs.some(
        (v) =>
          !v ||
          !hash(v.fingerprint) ||
          !natural(v.expires) ||
          !v.expires ||
          v.expires > 8640000000000000,
      ) ||
      !site.served ||
      typeof site.served !== "object" ||
      Array.isArray(site.served) ||
      Object.entries(site.served).some(
        ([port, fp]) => !site.ports.includes(Number(port)) || !hash(fp),
      )
    )
      throw Error("域名、配置来源或公开证书资料无效。");
  if (
    Object.entries(d.dns).some(
      ([name, v]) =>
        !domainName(name) || (v !== null && typeof v !== "boolean"),
    )
  )
    throw Error("DNS 观测格式无效。");
  if (d.listeners !== undefined) {
    const plan = c.sshMonitors?.find((m) => m.project === project && m.instanceId === d.instanceId)?.nginx;
    if (!Array.isArray(d.listeners) || d.listeners.length > 512 || d.listeners.some((l) => {
      if (!l || !plan?.origins.includes(l.origin)) return true;
      const u = new URL(l.origin);
      return Number(u.port || 443) !== l.port || !ports([l.containerPort]) ||
        !d.sources.some((r) => r.source === l.source && r.published.includes(l.port)) ||
        (l.fingerprint !== undefined && !hash(l.fingerprint));
    })) throw Error("主机入口握手未匹配登记的域名、端口或配置来源。");
  }
  const key = inventoryKey(project, d.instanceId);
  s.nginxInventories ??= {};
  if ((s.nginxInventories[key]?.at ?? 0) >= d.at) return;
  s.nginxInventories[key] = d;
  const count = new Set(d.sites.map((x) => x.domain)).size;
  audit(
    s,
    project,
    "盘点主机域名",
    d.instanceId,
    scheduled ? "后台 SSH 采集器" : "本机工作台",
    d.sources.length + " 个 Nginx 配置源，" + count + " 个具名域名。",
    "SSH 只读 · 运行中 Nginx",
    now,
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const [project, file] = process.argv.slice(2);
  if (!project || !file) throw Error("需要项目编号和本机域名实采文件。");
  const c = readConfig(),
    receipt = JSON.parse(await readFile(file, "utf8"));
  const store = accountStore(
    resolve(process.env.OPS_STATE_DIR ?? ".local"),
    c.accountId,
  );
  try {
    store.change("live", (s) => recordDomainSnapshot(s, c, project, receipt));
  } finally {
    store.close();
  }
}
