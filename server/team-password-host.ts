import { execFile } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { protectedKey } from "./team-credential-key.ts";
import { Problem } from "./rules.ts";

export type SshPlatform = "linux" | "windows";
export type Endpoint = {address: string; port: number; user: string; platform?: SshPlatform};
type HostIdentity = {key: string; platform: SshPlatform};
export type SshIssue = "network" | "identity" | "password" | "metrics" | "storage" | "timeout";
export const sshMessages: Record<SshIssue,string> = {
  network: "云巡连不到主机。请核对地址、端口和云巡到服务器的网络。",
  identity: "服务器身份与已确认的指纹不符。请通过可信记录核对新指纹。",
  password: "账号认证失败。请核对用户名、密码，以及服务器是否允许该账号用密码登录。",
  metrics: "已登录，但读不到指标。请核对采集账号的系统指标读取权限，以及 Windows 的 PowerShell 或 Linux 的 Python 3。",
  storage: "云巡无法读取已保存的凭据，请值守管理员核对凭据存储。",
  timeout: "SSH 已连接，但 Windows 采集未在时限内返回读数。"
};
export class SshFailure extends Problem {
  issue: SshIssue;
  constructor(issue: SshIssue) { super(sshMessages[issue],422); this.issue = issue; }
}
export function inputPassword(value: unknown) {
  if (typeof value !== "string" || !value.length || Buffer.byteLength(value)>2047 || /[\r\n\0]/.test(value))
    throw new Problem("请输入有效的 SSH 密码。");
  return value;
}
export function fingerprint(key: string) {
  return "SHA256:"+createHash("sha256").update(Buffer.from(key.split(" ")[1],"base64")).digest("base64").replace(/=+$/,"");
}
const exec = promisify(execFile);
const childEnv:NodeJS.ProcessEnv = {PATH:"/usr/bin:/bin", LC_ALL:"C", NODE_ENV:"production"};
const transportPath = fileURLToPath(new URL("./ssh-monitor-transport.py",import.meta.url));
export type PasswordTransport = {
  identify: (endpoint:Endpoint) => Promise<HostIdentity>;
  sample: (endpoint:Endpoint, key:string, password:string) => Promise<string>;
};
export const passwordTransport: PasswordTransport = {
  async identify({address,port}) {
    let result;
    try {
      result = await exec("/usr/bin/ssh-keyscan",["-T","4","-p",String(port),"-t","ed25519,ecdsa,rsa",address],
        {timeout:6500,maxBuffer:32768,env:childEnv,encoding:"utf8"});
    } catch { throw new SshFailure("network"); }
    const keys = result.stdout.split("\n").map(line=>line.trim().split(/\s+/));
    const platform = /\bSSH-[\d.]+-OpenSSH_for_Windows(?:[_\s]|$)/i.test(result.stdout+"\n"+result.stderr) ? "windows" : "linux";
    for (const algorithm of ["ssh-ed25519","ecdsa-sha2-nistp256","ecdsa-sha2-nistp384","ecdsa-sha2-nistp521","ssh-rsa"]) {
      const entry=keys.find(([,kind,data])=>kind===algorithm && /^[a-zA-Z0-9+/]+=*$/.test(data ?? ""));
      if (entry) return {key:algorithm+" "+entry[2],platform};
    }
    throw new SshFailure("network");
  },
  sample(target,key,password) {
    return new Promise((accept,reject)=>{
      const timeout = target.platform === "windows" ? 40000 : 25000;
      const child=execFile("/usr/bin/python3",[transportPath,"--team-sample"],{env:childEnv,timeout,maxBuffer:8*1024*1024+4096,encoding:"utf8"},(error,stdout)=>{
        if (!error) { accept(stdout); return; }
        const issues:Record<number,SshIssue>={10:"network",11:"identity",12:"password",13:"metrics",14:"timeout"};
        reject(new SshFailure(issues[Number(error.code)] ?? "network"));
      });
      child.stdin!.on("error",()=>{}); // 退出码统一报告子进程失败。
      child.stdin!.end(JSON.stringify({...target,key,password}));
    });
  }
};

type Challenge = HostIdentity & {binding:string; until:number};
/** 服务器公钥只从已登录成员指定的单台主机读取。一次确认只能用于原成员和原目标。 */
export class PasswordHosts {
  private challenges=new Map<string,Challenge>();
  private requests=new Map<string,{count:number;until:number}>();
  private active=0;
  private dir:string;
  private db:DatabaseSync;
  transport:PasswordTransport;
  constructor(dir:string, db:DatabaseSync, transport:PasswordTransport=passwordTransport) {
    this.dir=dir; this.db=db; this.transport=transport;
    db.exec("CREATE TABLE IF NOT EXISTS ssh_host_credentials(host_id TEXT PRIMARY KEY, sealed BLOB NOT NULL)");
  }
  async bounded<T>(operation:()=>Promise<T>) {
    if (this.active>=4) throw new Problem("连接测试正在排队，请稍后重试。",429);
    this.active++;
    try { return await operation(); } finally { this.active--; }
  }
  async identify(actor:string,binding:string,endpoint:Endpoint,trustedKey?:string) {
    const now=Date.now();
    for (const [id,entry] of this.challenges) if(entry.until<=now) this.challenges.delete(id);
    for (const [id,entry] of this.requests) if(entry.until<=now) this.requests.delete(id);
    const quota=this.requests.get(actor) ?? {count:0,until:now+300000};
    if (quota.count>=12 || this.challenges.size>=512) throw new Problem("连接测试次数较多，请稍后重试。",429);
    quota.count++; this.requests.set(actor,quota);
    const {key,platform}=await this.bounded(()=>this.transport.identify(endpoint)), ticket=randomUUID();
    this.challenges.set(ticket,{binding,key,platform,until:Date.now()+300000});
    return {ticket,fingerprint:fingerprint(key),algorithm:key.split(" ")[0],trusted:key===trustedKey,platform};
  }
  confirm(ticket:unknown,binding:string) {
    const id=typeof ticket==="string" ? ticket : "", entry=this.challenges.get(id);
    if (!entry || entry.until<=Date.now() || entry.binding!==binding)
      throw new Problem("指纹确认已失效，请重新测试连接。",409);
    this.challenges.delete(id);
    return {key:entry.key,platform:entry.platform};
  }
  private key(existing:boolean) {
    return protectedKey(join(this.dir,"ssh-credentials.key"),existing);
  }
  save(id:string,binding:string,password:string) {
    const exists=!!this.db.prepare("SELECT 1 FROM ssh_host_credentials LIMIT 1").get();
    const iv=randomBytes(12), cipher=createCipheriv("aes-256-gcm",this.key(exists),iv);
    cipher.setAAD(Buffer.from(binding));
    const sealed=Buffer.concat([iv,cipher.update(password,"utf8"),cipher.final(),cipher.getAuthTag()]);
    this.db.prepare("INSERT INTO ssh_host_credentials(host_id,sealed) VALUES (?,?) ON CONFLICT(host_id) DO UPDATE SET sealed=excluded.sealed").run(id,sealed);
  }
  read(id:string,binding:string) {
    try {
      const row=this.db.prepare("SELECT sealed FROM ssh_host_credentials WHERE host_id=?").get(id);
      if (!row) throw Error();
      const bytes=Buffer.from(row.sealed as Uint8Array);
      const cipher=createDecipheriv("aes-256-gcm",this.key(true),bytes.subarray(0,12));
      cipher.setAAD(Buffer.from(binding)); cipher.setAuthTag(bytes.subarray(-16));
      return Buffer.concat([cipher.update(bytes.subarray(12,-16)),cipher.final()]).toString();
    } catch { throw new SshFailure("storage"); }
  }
}
