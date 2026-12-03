import { createHash } from "node:crypto";
import type { InventoryRead, Resource, Workspace } from "../src/domain/model.ts";
import { observedCertificateValidity } from "../src/domain/certificate-scope.ts";
import { domainName } from "./domain-inventory.ts";
import { DockerInventoryValidation, storeDocker, validateDocker, type DockerReceipt } from "./ssh-docker-inventory.ts";

type Section = { state: InventoryRead; data?: unknown; partial?: boolean; issue?: string };
type Site = { domain: string; source: string; ports: number[]; certs: { expires: number; fingerprint: string }[] };
type Mount = { kind: "volume" | "bind"; directory: string };
const text = (v: unknown, max = 180): v is string => typeof v === "string" && !!v.trim() && v.length <= max && !/[\x00-\x1f\x7f]/.test(v);
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const clock = (at: number) => new Date(at).toISOString();
const date = (at: number) => new Date(at).toLocaleString("zh-CN", {timeZone:"Asia/Shanghai",hour12:false});
const stamp = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= 8640000000000000;
const idFor = (host: Resource, kind: string, key: unknown) => "ssh-inventory/"+host.id+"/"+kind+"/"+createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0,24);
const dockerIssues: Record<string, string> = {
  permission: "采集账号没有读取 Docker Engine 的权限",
  "engine-unavailable": "本机 Docker 引擎未就绪，请检查 Docker Desktop 或 Docker 服务是否正在运行",
  timeout: "Docker 清单读取超时",
  "too-large": "本轮清单超过回执传输容量",
  changed: "采集期间容器与镜像的引用发生变化",
  invalid: "Docker 清单或镜像引用校验失败",
  engine: "Docker Engine 未返回可用清单",
};
const dockerStages: Record<string, string> = {
  connect: "连接本机 Docker 引擎",
  "image-list": "列出镜像",
  "container-list": "列出容器",
  "image-inspect": "读取镜像明细",
  "container-inspect": "读取容器明细",
};
const siteIssues: Record<string, string> = {
  "docker-scan-unavailable": "未取得 Docker 清单，容器内站点及证书未扫描",
  "docker-sites": "Docker 中的站点配置未完整读取",
  "native-sites": "宿主机的站点配置未完整读取",
  "site-limit": "本轮只取得部分站点清单",
  timeout: "站点清单读取超时",
  "too-large": "本轮回执超过传输容量",
  invalid: "部分域名绑定或证书字段校验失败",
};
const backupIssues: Record<string, string> = {
  "backup-source": "未发现本机备份目录来源",
  "backup-read": "本机备份目录读取失败",
  "backup-permission": "当前 SSH 账号无法读取本机备份目录",
  timeout: "备份目录读取超时",
};
const reasonOf = (issues: Record<string, string>, issue: unknown) =>
  typeof issue === "string" && Object.hasOwn(issues,issue) ? issues[issue] : undefined;

function section(raw: unknown): Section {
  const v = object(raw);
  const issue = typeof v.issue === "string" ? v.issue : undefined;
  if (v.state === "ok") return {state:"ok",data:v.data,partial:v.partial===true,issue};
  return {state:v.state === "not-found" ? "not-found" : "unavailable",partial:v.partial===true,issue};
}

function sitesFrom(raw: unknown) {
  if (!Array.isArray(raw) || raw.length > 250) throw Error("Invalid site inventory");
  let partial = false;
  const rows: Site[] = raw.flatMap(value => {
    const v = object(value), domain = typeof v.domain === "string" ? domainName(v.domain.toLowerCase().replace(/\.$/, "")) : false;
    if (!domain || typeof v.domain !== "string" || !text(v.source) || !Array.isArray(v.ports) || !Array.isArray(v.certs)) {
      partial = true;
      return [];
    }
    const ports = [...new Set(v.ports.filter((p): p is number=>Number.isInteger(p) && p>0 && p<=65535))].slice(0,24);
    const certs = v.certs.slice(0,12).map(object).flatMap(leaf=>stamp(leaf.expires) && typeof leaf.fingerprint==="string" && /^[a-f0-9]{64}$/.test(leaf.fingerprint)
      ? [{expires:leaf.expires,fingerprint:leaf.fingerprint}] : []);
    if (certs.length !== v.certs.length) partial = true;
    return [{domain:v.domain.toLowerCase().replace(/\.$/, ""), source:v.source, ports, certs}];
  });
  return {rows,partial};
}

function storeSites(s: Workspace, common: Common, host: Resource, sites: Site[], partial?: boolean) {
  const at = common.time;
  const records = new Map<string, Resource>();
  for (const site of sites) {
    const target = host.name+" · "+site.source+(site.ports.length ? " · "+site.ports.join(" /") : "");
    const binding = idFor(host,"domain",[site.domain,site.source,site.ports]);
    const hasCert = site.certs.length > 0;
    records.set(binding,{...common,id:binding,module:"domains",group:"域名绑定",code:site.domain,name:site.domain,
      status:"已读取站点绑定",tone:"info",fields:[["目标绑定",target],["来源主机",host.code],["证书状态",hasCert ? "已读取配置证书" : "暂无可读证书"],
        ["采集来源","SSH · "+site.source],["最近成功读取",clock(at)]]});
    for (const cert of site.certs) {
      const id = idFor(host,"certificate",[site.domain,site.source,cert.fingerprint]);
      records.set(id,{...common,id,module:"domains",group:"证书续期",code:site.domain,name:site.domain,
        ...observedCertificateValidity(cert.expires,at),
        fields:[["绑定目标",target],["来源主机",host.code],["到期时间（北京时间）",date(cert.expires)],["证书 SHA-256",cert.fingerprint],
          ["采集来源","SSH · "+site.source+" 配置证书"],["最近成功读取",clock(at)]]});
    }
  }
  s.resources = s.resources.filter(r=>r.sshInventoryHost!==host.id || r.module!=="domains" || (partial && !records.has(r.id)));
  s.resources.push(...records.values());
}

type Common = Pick<Resource,"project"|"owner"|"time"|"sshInventoryHost">;
function mountsFrom(raw: unknown): Mount[] {
  if (!Array.isArray(raw)) return [];
  return raw.map(object).flatMap(m=>text(m.directory,240) && (m.kind==="volume" || m.kind==="bind")
    ? [{kind:m.kind,directory:m.directory}] : []);
}

function storeMountSources(s: Workspace, common: Common, host: Resource, docker: DockerReceipt) {
  const before = new Map(s.resources.filter(r=>r.sshInventoryHost===host.id && r.module==="backups" && r.backupSource==="docker").map(r=>[r.code,r]));
  const rows: Resource[] = [];
  for (const container of docker.containers) {
    const raw = object(container);
    const mounts = mountsFrom(raw.mounts);
    if (!mounts.length) {
      const previous = before.get(container.id);
      if (!Array.isArray(raw.mounts) && previous) rows.push(previous);
      continue;
    }
    rows.push({...common,id:idFor(host,"mount",container.id),module:"backups",group:"业务数据",backupSource:"docker",code:container.id,name:container.name,
      status:"已定位挂载 · 恢复点待核对",tone:"info",fields:[["主机",host.code],["容器目录",[...new Set(mounts.map(m=>m.directory))].join("、")],
        ["挂载方式",[...new Set(mounts.map(m=>m.kind==="volume" ? "Docker 卷" : "主机目录绑定"))].join("、")],
        ["恢复点","待关联实际备份来源"],["采集来源","SSH · Docker 挂载配置"]]});
  }
  s.resources = s.resources.filter(r=>r.sshInventoryHost!==host.id || r.module!=="backups" || r.backupSource!=="docker");
  s.resources.push(...rows);
}

function backupFrom(raw: unknown, at: number) {
  const sample = object(raw), count = sample.count, latest = sample.latest;
  if (typeof count!=="number" || !Number.isSafeInteger(count) || count<0 || (count>0 && (!stamp(latest) || latest>at+600000))) return undefined;
  return {count,latest:count && stamp(latest) ? latest : undefined, source:sample.source === "wbadmin" ? "wbadmin 本机备份目录" : "Windows Server Backup 本机目录"};
}

const inventoryFields = ["站点及证书","Docker 镜像及容器","主机备份目录"];
export function teamInventorySummary(host: Resource) {
  const inventory = host.sshInventory;
  if (!inventory) return "";
  const incomplete = inventory.sitesPartial || [inventory.docker,inventory.sites,inventory.backups].includes("unavailable");
  const summary = inventoryFields.map(label => label+" "+(host.fields.find(([key])=>key===label)?.[1] ?? "待核对")).join("，")+"。";
  return incomplete ? "资源盘点有未完成项。"+summary : summary;
}

export function recordTeamInventory(s: Workspace, host: Resource, raw: unknown, at: number) {
  const reading = object(raw), docker = section(reading.docker), sites = section(reading.sites), backups = section(reading.backups);
  const common = {project:host.project, owner:host.owner, time:at, sshInventoryHost:host.id};
  const dockerDetails = object(reading.docker);
  const dockerStage = reasonOf(dockerStages,dockerDetails.stage);
  const exitCode = dockerDetails.exitCode;
  let dockerReason = reasonOf(dockerIssues,docker.issue ?? reading.transportIssue);
  let dockerCounts = "";
  if (docker.state==="ok") {
    const value = {...object(docker.data),at} as DockerReceipt;
    try {
      const os = text(reading.os,160) ? reading.os : (host.teamHost?.platform==="windows" ? "Windows" : "Linux");
      const kernel = text(reading.kernel,160) ? reading.kernel : "未报告";
      // SSH 回执按字节限制传输容量，并逐条校验镜像和容器。
      validateDocker(value,at,Array.isArray(value.containers) ? value.containers.filter(c=>c?.state==="running").length : undefined,os,kernel,Infinity);
      storeDocker(s,host,value,os,kernel,true);
      storeMountSources(s,common,host,value);
      dockerCounts = value.images.length+" 个镜像 / "+value.containers.length+" 个容器";
    } catch (error) {
      docker.state="unavailable";
      dockerReason=error instanceof DockerInventoryValidation ? error.message : dockerIssues.invalid;
    }
  }
  if (docker.state!=="ok") {
    const scanId = "image-scan/"+host.project+"/"+host.code;
    const last = host.dockerInventory;
    const reason = docker.state==="not-found" ? "当前 SSH 账号未发现可用 Docker 入口" :
      dockerReason ?? "本轮回执中未取得 Docker 清单";
    const status = docker.state==="not-found" ? "未发现可用 Docker 入口" :
      docker.issue==="engine-unavailable" ? "Docker 引擎不可用" : "Docker 读取受限";
    const details: Resource["fields"] = [];
    if (dockerStage) details.push(["失败步骤",dockerStage]);
    if (dockerStage && typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode>0 && exitCode<=65535)
      details.push(["退出码",String(exitCode)]);
    s.resources = s.resources.filter(r=>r.id!==scanId);
    s.resources.push({...common,id:scanId,module:"images",group:"主机扫描",code:host.code,name:host.name,
      status,tone:"warn",
      fields:[["主机",host.code],["采集原因",reason],...details,["本次覆盖",last ? "保留上次成功清单" : "本轮未取得清单"],
        ...(last ? [["Docker Engine",last.engine],["最近成功读取",clock(last.at)]] as Resource["fields"] : []),
        ["最近尝试",clock(at)],["采集来源","SSH 定时只读扫描"]]});
  }
  let siteCounts = "";
  if (sites.state==="not-found") {
    if (sites.partial || sites.issue) sites.state="unavailable";
    else storeSites(s,common,host,[]);
  } else if (sites.state==="ok") {
    try {
      const {rows,partial} = sitesFrom(sites.data);
      if (partial) { sites.partial = true; sites.issue ??= "invalid"; }
      storeSites(s,common,host,rows,sites.partial);
      if (!rows.length) sites.state=sites.partial ? "unavailable" : "not-found";
      else siteCounts=rows.length+" 个绑定 / "+rows.reduce((count,row)=>count+row.certs.length,0)+" 条证书";
    } catch { sites.state="unavailable"; sites.issue="invalid"; }
  }
  const backup = backups.state==="ok" ? backupFrom(backups.data,at) : undefined;
  if (backups.state==="ok" && !backup) backups.state="unavailable";
  const backupId = idFor(host,"backup",host.id);
  const prior = s.resources.find(r=>r.id===backupId)?.fields.find(([k])=>k==="上次已见恢复点")?.[1];
  const latest = backup?.latest ? date(backup.latest)+"（北京时间）" : !backup ? prior : undefined;
  const backupReason = reasonOf(backupIssues,backups.issue ?? reading.transportIssue) ??
    (backups.state==="not-found" ? "未接入可读备份目录" : "本轮回执中未取得备份目录");
  s.resources = s.resources.filter(r=>r.id!==backupId);
  s.resources.push({...common,id:backupId,module:"backups",group:"整机备份",backupSource:"ssh",code:host.code,name:host.name,
    status:backup?.latest ? "已见备份记录" : backup ? "目录暂无备份" : backups.state==="not-found" ? "备份来源待接入" : "备份目录待核对",
    tone:backup?.latest ? "info" : "warn",fields:[["主机",host.code],
      ["恢复点",backup?.latest ? latest!+" · 恢复待验证" : latest ? "保留上次已见记录" : "待核对"],
      ...(latest ? [["上次已见恢复点",latest]] as Resource["fields"] : []),
      ...(backup ? [["目录内备份数",String(backup.count)]] as Resource["fields"] : []),
      ...(!backup ? [["采集原因",backupReason]] as Resource["fields"] : []),
      ["采集来源",backup ? "SSH · "+backup.source : "SSH · 主机及系统盘观测"]]});
  host.sshInventory = {at,seconds:host.teamHost?.intervalSeconds,docker:docker.state,sites:sites.state,backups:backups.state,
    ...(sites.partial && {sitesPartial:true})};
  const siteReason=reasonOf(siteIssues,sites.issue ?? reading.transportIssue);
  const siteLabel=sites.state==="ok" ? siteCounts + (sites.partial ? "，"+(siteReason ?? "部分来源待核对") : "") :
    sites.state==="not-found" ? "未发现可读站点绑定" : siteReason ?? "本轮回执中未取得站点清单";
  host.fields.push(["最近资源盘点",clock(at)],[inventoryFields[0],siteLabel],
    [inventoryFields[1],dockerCounts || (docker.state==="not-found" ? "未发现可用 Docker 入口" : dockerReason ?? "本轮回执中未取得 Docker 清单")],
    [inventoryFields[2],backup ? (backup.count ? backup.count+" 个备份记录" : "目录暂无备份") : backupReason]);
}
