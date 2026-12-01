import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Project, Resource, Workspace } from "../src/domain/model.ts";
import { memberSshDiskRuleName } from "../src/domain/monitoring.ts";
import type { openStore } from "./db.ts";
import { PasswordHosts, SshFailure, type Endpoint, type SshIssue } from "./team-password-host.ts";
import { audit, observe, Problem } from "./rules.ts";
import { recordTeamInventory, teamInventorySummary } from "./team-host-inventory.ts";

const exec = promisify(execFile);
export const teamInterval = 120_000;
const sampleCode = readFileSync(new URL("./team-sample.py", import.meta.url)).toString("base64");
type Store = ReturnType<typeof openStore>;
type Reading = { cpu: number; vcpu: number; memoryKiB: number; availableKiB: number; rootDiskKiB: number; rootDiskUsedKiB: number; uptimeSeconds: number; inventory?: unknown };
export type TeamHost = Endpoint & {
  intervalSeconds?: number; planRevision?: string;
  publicKey?: string; diskLimit?: number;
  authMode?: "password"; hostKey?: string; issue?: SshIssue;
  enabled: boolean; verified: boolean; next: number; reads: number; lastRead?: number; since?: number; generation?: number;
};
export function authorizedLine(host: TeamHost) {
  if (host.authMode === "password" || !host.publicKey) return undefined;
  return 'restrict,command="printf %s ' + sampleCode + ' | base64 -d | python3 -I -" ' + host.publicKey;
}
export function targetInfo(input: Record<string, unknown>) {
  const address = String(input.address ?? "").trim(), port = Number(input.port ?? 22);
  const user = String(input.user ?? "").trim();
  const [first, second] = address.split(".").map(Number);
  const local = Object.values(networkInterfaces()).flat().some(i => i?.address === address);
  if (!isIPv4(address) || first === 0 || first === 127 || first >= 224 || (first === 169 && second === 254) || local)
    throw new Problem("请输入目标服务器可达的单个 IPv4 地址。值守机、回环及链路本地地址不适用。");
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(user))
    throw new Problem("请核对 SSH 端口和用户名。");
  const diskLimit = input.diskLimit == null || input.diskLimit === "" ? undefined : Number(input.diskLimit);
  if (diskLimit !== undefined && (!Number.isInteger(diskLimit) || diskLimit < 1 || diskLimit > 100)) throw new Problem("系统盘阈值须在 1–100% 之间。");
  return { address, port, user, diskLimit };
}
export async function trustedHostKey(dir:string, r?:Resource) {
  if (!r?.teamHost?.verified) return undefined;
  if (r.teamHost.authMode === "password") return r.teamHost.hostKey;
  if (!/^ssh-team-[a-f0-9-]{36}$/.test(r.id)) return undefined;
  try {
    const file=await readFile(join(dir,"keys",r.id,"known_hosts"),"utf8");
    return file.trim().split(/\s+/).slice(1,3).join(" ");
  } catch { return undefined; }
}
export function credentialBinding(r:Resource) {
  const h=r.teamHost!;
  return JSON.stringify([r.id,r.project,h.address,h.port,h.user,h.hostKey]);
}
export function checkNewHost(s:Workspace, project:Project, host:Endpoint) {
  const related = s.resources.filter(r => r.project === project.id && r.teamHost);
  if (related.length >= 64) throw new Problem("每个内测项目最多登记 64 台主机。", 409);
  if (related.some(r => r.status !== "已暂停" && r.teamHost!.address === host.address && r.teamHost!.port === host.port))
    throw new Problem("这个项目已登记该主机和端口，请在团队主机中维护原记录。", 409);
}
export function addTeamHost(s:Workspace,project:Project,actor:string,prepared:{id:string;name:string;host:TeamHost}) {
  const {id,name,host}=prepared;
  checkNewHost(s,project,host);
  const row:Resource={id,module:"resources",group:"SSH 主机",project:project.id,name,code:id,owner:actor,
    time:Date.now(),status:host.authMode==="password" ? "已连接" : "等待授权",tone:"muted",teamHost:host,
    fields:[["目标地址",host.address+":"+host.port],["采集账号",host.user],["采集周期","120 秒"]]};
  s.resources.unshift(row);
  audit(s,project.id,"登记 SSH 主机",id,actor,name,"项目操作权限");
  return row;
}
export function validReading(raw: string): Reading {
  const x = JSON.parse(raw) as Reading;
  for (const key of ["vcpu","memoryKiB","availableKiB","rootDiskKiB","rootDiskUsedKiB","uptimeSeconds"] as const)
    if (!Number.isSafeInteger(x[key]) || x[key] < 0) throw Error("无效采样");
  if (!Number.isFinite(x.cpu) || x.cpu < 0 || x.cpu > 100 || !x.vcpu || !x.memoryKiB || !x.rootDiskKiB ||
      x.availableKiB > x.memoryKiB || x.rootDiskUsedKiB > x.rootDiskKiB) throw Error("无效采样");
  return x;
}
export async function passwordReading(vault:PasswordHosts, endpoint:Endpoint, key:string, password:string) {
  const sample=()=>vault.transport.sample(endpoint,key,password);
  const raw=await sample().catch(error=>{
    if (endpoint.platform!=="windows" || !(error instanceof SshFailure) || error.issue!=="timeout") throw error;
    return sample();
  });
  const [capacity, ...sections] = raw.trim().split(/\r?\n/,7);
  let reading: Reading;
  try { reading = validReading(capacity); } catch { throw new SshFailure("metrics"); }
  delete reading.inventory;
  for (const section of sections) {
    try {
      const inventory = JSON.parse(section);
      if (inventory && typeof inventory === "object" && !Array.isArray(inventory))
        reading.inventory = {...(reading.inventory as object), ...inventory};
    } catch { /* 未完整取到的盘点条目不影响其余读数。 */ }
  }
  return reading;
}
export async function readHost(dir: string, r: Resource, vault:PasswordHosts) {
  if (!/^ssh-team-[a-f0-9-]{36}$/.test(r.id)) throw Error("登记编号无效");
  const h = r.teamHost!, folder = join(dir, "keys", r.id);
  if (h.authMode === "password") {
    if (!h.hostKey) throw new SshFailure("identity");
    return passwordReading(vault,h,h.hostKey,vault.read(r.id,credentialBinding(r)));
  }
  const args = ["-F","/dev/null","-nT","-o","BatchMode=yes","-o","IdentitiesOnly=yes","-o","IdentityAgent=none",
    "-o","PreferredAuthentications=publickey","-o","StrictHostKeyChecking=yes","-o","ClearAllForwardings=yes","-o","ForwardAgent=no",
    "-o","GlobalKnownHostsFile=/dev/null","-o","UserKnownHostsFile=\"" + join(folder,"known_hosts") + "\"",
    "-o","HostKeyAlias=" + r.id,"-o","ConnectTimeout=5","-i",join(folder,"id"),"-p",String(h.port),
    h.user + "@" + h.address,"yunxun-read-metrics"];
  const result = await exec("/usr/bin/ssh", args, {timeout:12000, maxBuffer:8192, encoding:"utf8", env:{PATH:"/usr/bin:/bin",LC_ALL:"C",NODE_ENV:"production"}});
  return validReading(result.stdout);
}
export function recordTeamSample(s: Workspace, p: Project, r: Resource, sample: Reading | null, at = Date.now(), failure?:SshFailure) {
  const h = r.teamHost!;
  const owner = {...p,owner:r.owner,backup:""};
  const signal = (rule: string, fault: boolean, detail: string) => observe(s, "live", owner, {
    eventId: randomUUID(), project:p.id, target:r.code, rule, title:r.name + " · " + rule, level:"关键",
    source:"成员 SSH 只读采集", observedAt:at, status:fault ? "异常" : "恢复", detail, probeKey:r.id,
    conditionKey:r.id + "/" + rule, validUntil:at + (h.intervalSeconds ?? 120)*2000,
  }, {key:10, urgent:5, memberWecom:true, channels:{key:["企业微信"],urgent:["企业微信"]}}, at);
  r.time = at;
  if (!sample) {
    r.status = h.verified ? "采集中断" : "连接待核对"; r.tone = "warn";
    if (failure) {
      h.issue=failure.issue;
      if (["identity","password","storage"].includes(failure.issue)) {
        h.enabled=false;
        r.status=failure.issue==="identity" ? "待核对指纹" : failure.issue==="password" ? "待更新密码" : "凭据待修复";
      }
    }
    if (h.verified) signal("SSH 采集可用性", true, failure?.message ?? "未取得有效主机读数，核对网络、服务器公钥及采集账号授权。");
  } else {
    delete h.issue;
    h.verified = true; h.enabled = true; h.since ??= at; h.lastRead = at; h.reads++;
    const mem = 100 * (1 - sample.availableKiB / sample.memoryKiB), disk = 100 * sample.rootDiskUsedKiB / sample.rootDiskKiB;
    const samples = (r.sshSnapshot?.samples ?? []).filter(p => p.at >= at - 86400000);
    samples.push({at, cpu:sample.cpu, mem, disk, memoryAvailableKiB:sample.availableKiB});
    r.sshSnapshot = {at, samples:samples.slice(-1000), vcpu:sample.vcpu, memoryKiB:sample.memoryKiB,
      memoryUsedKiB:sample.memoryKiB - sample.availableKiB, rootDiskKiB:sample.rootDiskKiB, rootDiskUsedKiB:sample.rootDiskUsedKiB, uptimeSeconds:sample.uptimeSeconds};
    r.status = "采集中"; r.tone = "good";
    r.fields = [["目标地址",h.address + ":" + h.port],["采集账号",h.user],["采集周期",(h.intervalSeconds ?? 120)+" 秒"],["CPU 使用率",sample.cpu + "%"],
      ["可用内存",(sample.availableKiB * 1024 / 1e9).toFixed(2) + " GB"],["系统盘使用率",disk.toFixed(1) + "%"],["最近成功采样",new Date(at).toISOString()]];
    if (h.authMode==="password") recordTeamInventory(s,r,sample.inventory,at);
    signal("SSH 采集可用性", false, "同一主机已取得有效 SSH 容量读数。");
    if (h.diskLimit) signal(memberSshDiskRuleName, disk >= h.diskLimit, "系统盘使用率 " + disk.toFixed(1) + "%，阈值 " + h.diskLimit + "%。");
  }
  h.next = at + (h.intervalSeconds ?? 120)*1000;
}
export function teamCollector(dir: string, store: Store, projects: () => Project[], vault:PasswordHosts) {
  const busy = new Set<string>();
  return async (id: string, manual?: (s: Workspace, r: Resource) => void) => {
    if (busy.has(id)) throw new Problem("该主机正在采集。", 409);
    if (busy.size >= 4) throw new Problem("采集队列已满，请稍后重试。", 429);
    const s = store.load("live"), r = s.resources.find(r => r.id === id && r.teamHost);
    if (!r) throw new Problem("没有找到主机登记。",404);
    const project = projects().find(p => p.id === r.project);
    if (!project) throw new Problem("项目已移除。", 409);
    if (manual) {
      manual(s,r);
      if (r.teamHost!.issue && ["identity","password","storage"].includes(r.teamHost!.issue!)) throw new SshFailure(r.teamHost!.issue!);
    }
    else if (!r.teamHost!.enabled || r.teamHost!.next > Date.now()) return;
    busy.add(id);
    try {
      let sample: Reading | null = null;
      let failure:SshFailure|undefined;
      try { sample = await readHost(dir,r,vault); }
      catch (error) { if (error instanceof SshFailure) failure=error; }
      const summary = store.change("live", state => {
        const row = state.resources.find(x => x.id === id && x.teamHost);
        if (!row || row.teamHost!.generation !== r.teamHost!.generation || (!manual && !row.teamHost!.enabled))
          throw new Problem("主机登记在采集期间发生变化。",409);
        if (manual) manual(state, row);
        if (sample && state.resources.some(peer => peer.id !== row.id && peer.project === row.project &&
            peer.teamHost?.enabled && peer.teamHost.address === row.teamHost!.address && peer.teamHost.port === row.teamHost!.port))
          throw new Problem("同一主机已有启用的采集登记。",409);
        const at=Date.now(), planned=row.teamHost!.next || at;
        recordTeamSample(state,project,row,sample,at,failure);
        const summary = sample ? teamInventorySummary(row) : "";
        if (!manual) {
          const point=row.sshSnapshot?.samples.at(-1);
          const inventory=row.sshInventory;
          const incomplete=inventory && (inventory.sitesPartial || [inventory.docker,inventory.sites,inventory.backups].includes("unavailable"));
          state.runs.unshift({id:"TEAM-SCH-"+randomUUID(),inspectionPlan:"HOST-PLAN-"+row.id,project:row.project,
            target:row.id,name:"云端 SSH 主机采集",planned,at,result:sample?(incomplete?"异常":"成功"):"失败",
            detail:sample && point ? "已取得最新 SSH 读数，CPU "+point.cpu+"%，系统盘 "+point.disk+"%。"+summary : failure?.message ?? row.status});
          state.runs=state.runs.slice(0,600);
        }
        return summary;
      });
      if (failure) throw failure;
      if (!sample) throw new Problem("未取得有效 SSH 读数。请核对已安装的本机专用公钥、目标主机公钥、用户名和端口。", 422);
      return summary;
    } finally { busy.delete(id); }
  };
}
