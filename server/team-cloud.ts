import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { protectedKey } from "./team-credential-key.ts";
import { resolve } from "node:path";
import { type AliCredentials, type CloudBatch, type CloudInstance, storeInventory } from "./aliyun.ts";
import { readCloudRpc } from "./cloud-cost.ts";
import { collectCloudMetrics, storeCloudMetrics } from "./cloud-monitor.ts";
import type { LiveConfig } from "./config.ts";
import { accountStore } from "./db.ts";
import { observe, Problem } from "./rules.ts";
import { actorOf, nameField, TeamMembers, type TeamMember } from "./team-members.ts";
import { endMonitoring } from "./team-removal.ts";
import type { Workspace } from "../src/domain/model.ts";

const interval = 5 * 60_000;
const collector = "阿里云只读采集";
type Selection = {instances:string[]; cpuLimit?:number; memLimit?:number};
type Connection = {account:string; region:string; name:string; owner:string; selection:string; inventory:string;
  lastRead:number; nextRead:number; status:string; revision:string};
const columns = "account,region,name,owner,selection,inventory,lastRead,nextRead,status,revision";
const regionId = /^[a-z]{2}(?:-[a-z0-9]+){1,3}$/;
const instanceId = /^i-[a-zA-Z0-9-]{2,64}$/;
const projectId = (region:string) => "ecs-" + region;

function selection(input: Record<string,unknown>): Selection {
  const ids = input.instances ?? [];
  if (!Array.isArray(ids) || ids.length > 100 || !ids.every(id => typeof id === "string" && instanceId.test(id)))
    throw new Problem("请提供最多 100 个有效 ECS 实例 ID，或留空以发现该地域的实例。");
  const limit = (value:unknown) => {
    if (value === undefined) return undefined;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value > 100) throw new Problem("指标阈值必须大于 0 且不超过 100。");
    return value;
  };
  return {instances:[...new Set<string>(ids)],cpuLimit:limit(input.cpuLimit),memLimit:limit(input.memLimit)};
}

export class TeamCloud {
  private dir: string;
  private members: TeamMembers;
  private request: typeof fetch;
  private stores = new Map<string,ReturnType<typeof accountStore>>();
  private busy = new Set<string>();
  private closed = false;
  constructor(dir:string,members:TeamMembers,request=fetch) {
    this.dir=dir; this.members=members; this.request=request;
    members.db.exec(`CREATE TABLE IF NOT EXISTS cloud_regions(
      account TEXT NOT NULL,region TEXT NOT NULL,name TEXT NOT NULL,owner TEXT NOT NULL,
      selection TEXT NOT NULL,credential BLOB NOT NULL,inventory TEXT NOT NULL DEFAULT '[]',
      lastRead INTEGER NOT NULL DEFAULT 0,nextRead INTEGER NOT NULL DEFAULT 0,status TEXT NOT NULL DEFAULT '等待首次采集',
      PRIMARY KEY(account,region));
      CREATE TABLE IF NOT EXISTS retired_cloud_regions(account TEXT NOT NULL,region TEXT NOT NULL,actor TEXT NOT NULL,PRIMARY KEY(account,region))`);
    if (!members.db.prepare("PRAGMA table_info(cloud_regions)").all().some(c=>c.name==="revision"))
      members.db.exec("ALTER TABLE cloud_regions ADD COLUMN revision TEXT NOT NULL DEFAULT ''");
    members.db.exec("UPDATE cloud_regions SET revision=lower(hex(randomblob(16))) WHERE revision=''");
  }
  private regions(account?:string) {
    const sql="SELECT "+columns+" FROM cloud_regions";
    return (account ? this.members.db.prepare(sql+" WHERE account=? ORDER BY region").all(account) :
      this.members.db.prepare(sql+" ORDER BY account,region").all()) as Connection[];
  }
  list(member?:TeamMember) {
    const result = new Map<string,{id:string;name:string;regions:{region:string;status:string;lastRead:number;instances:number;removalRevision?:string}[]}>();
    for (const row of this.regions()) {
      const account = result.get(row.account) ?? {id:row.account,name:row.name,regions:[]};
      account.regions.push({region:row.region,status:row.status,lastRead:row.lastRead,instances:JSON.parse(row.inventory).length,
        removalRevision:member && (member.admin || member.login===row.owner) ? row.revision : undefined});
      result.set(row.account,account);
    }
    return [...result.values()];
  }
  private openStore(account:string) {
    let store=this.stores.get(account);
    if (!store) { store=accountStore(resolve(this.dir,"cloud-data"),account); this.stores.set(account,store); }
    return store;
  }
  workspace(account:string) {
    const rows = this.regions(account);
    if (!rows.length) throw new Problem("该监控账号尚未接入。",404);
    return {store:this.openStore(account),config:this.config(rows)};
  }
  monitors(account:string,project:string) {
    return !!this.members.db.prepare("SELECT 1 FROM cloud_regions WHERE account=? AND 'ecs-' || region=?").get(account,project);
  }
  remove(member:TeamMember,account:string,region:string,revision:unknown) {
    const row=this.regions(account).find(r=>r.region===region && r.account===account);
    if (!row) throw new Problem("找不到该地域的监控接入。",404);
    if (!member.admin && member.login!==row.owner) throw new Problem("请由接入人或值守管理员移除该地域。",403);
    if (revision!==row.revision) throw new Problem("该地域接入已更新，请刷新后重新确认。",409);
    if (this.busy.has(account+"/"+region)) throw new Problem("该地域正在同步，请稍后再试。",409);
    this.members.transaction(()=>{
      this.members.db.prepare("DELETE FROM cloud_regions WHERE account=? AND region=?").run(account,region);
      this.members.db.prepare("INSERT INTO retired_cloud_regions VALUES(?,?,?)").run(account,region,actorOf(member));
      this.members.event(member.login,"移除阿里云监控地域",account+"/"+region);
    });
    try { this.cleanRegion(account,region,actorOf(member)); }
    catch { /* 凭据已撤销，tick 将继续处理该地域的历史记录。 */ }
    return row.name;
  }
  private cleanRegion(account:string,region:string,actor:string) {
    const project=projectId(region);
    this.openStore(account).change("live",s=>{
      endMonitoring(s,project,actor,"已移除 "+region+" 的阿里云监控接入。");
      s.resources=s.resources.filter(r=>r.project!==project || r.module==="audit");
      delete s.series[project];
    });
    this.members.db.prepare("DELETE FROM retired_cloud_regions WHERE account=? AND region=?").run(account,region);
  }
  private config(rows:Connection[]): LiveConfig {
    const c:LiveConfig={accountId:rows[0].account,operator:collector,projects:[],ecs:[],routes:[],contacts:{[collector]:{}},
      readers:rows.map(row=>projectId(row.region)),keyMinutes:10,urgentMinutes:5,notificationChannels:{key:["企业微信"],urgent:["企业微信"]}};
    for (const row of rows) {
      const project=projectId(row.region), ids:string[]=JSON.parse(row.inventory), settings:Selection=JSON.parse(row.selection);
      c.projects.push({id:project,name:row.name+" · "+row.region,owner:actorOf({login:row.owner,admin:0}),backup:""});
      c.ecs!.push({project,region:row.region,instances:ids,cloudMonitor:true});
      for (const id of ids) for (const [cloudMetric,key,rule] of [
        ["cpu",settings.cpuLimit,"CPU 使用率"],["mem",settings.memLimit,"内存使用率"]] as const) {
        if (key !== undefined) c.routes.push({project,target:id,rule,cloudMetric,threshold:{key,urgent:100,direction:"above",unit:"%"}});
      }
    }
    return c;
  }
  private encryptionKey() {
    return protectedKey(resolve(this.dir,"cloud-credentials.key"),!!this.members.db.prepare("SELECT 1 FROM cloud_regions LIMIT 1").get());
  }
  private seal(credentials:AliCredentials, binding:string) {
    const iv=randomBytes(12), cipher=createCipheriv("aes-256-gcm",this.encryptionKey(),iv);
    cipher.setAAD(Buffer.from(binding));
    return Buffer.concat([iv,cipher.update(JSON.stringify(credentials),"utf8"),cipher.final(),cipher.getAuthTag()]);
  }
  private unseal(row:Connection) {
    const record=this.members.db.prepare("SELECT credential FROM cloud_regions WHERE account=? AND region=?").get(row.account,row.region)!;
    const bytes=Buffer.from(record.credential as Uint8Array);
    const cipher=createDecipheriv("aes-256-gcm",this.encryptionKey(),bytes.subarray(0,12));
    cipher.setAAD(Buffer.from(row.account+"/"+row.region)); cipher.setAuthTag(bytes.subarray(-16));
    return JSON.parse(Buffer.concat([cipher.update(bytes.subarray(12,-16)),cipher.final()]).toString()) as AliCredentials;
  }
  private async inventory(region:string,ids:string[],credentials:AliCredentials) {
    const observed=new Map<string,CloudInstance>(), seen=new Set<string>();
    let token="";
    do {
      const fields:Record<string,string>={RegionId:region,MaxResults:"100"};
      if (ids.length) fields.InstanceIds=JSON.stringify(ids);
      if (token) fields.NextToken=token;
      const page=await readCloudRpc("ecs."+region+".aliyuncs.com","DescribeInstances","2014-05-26",fields,this.request,credentials);
      if (!Array.isArray(page.Instances?.Instance)) throw Error("无效清单");
      for (const instance of page.Instances.Instance) {
        if (!instance || typeof instance.InstanceId!=="string" || !instanceId.test(instance.InstanceId) ||
          (instance.RegionId && instance.RegionId!==region) || (ids.length && !ids.includes(instance.InstanceId))) throw Error("返回实例超出接入范围");
        observed.set(instance.InstanceId,instance);
      }
      token=page.NextToken ?? "";
      if (typeof token!=="string" || (token && (seen.has(token) || seen.size>=250))) throw Error("无效分页");
      seen.add(token);
    } while (token);
    return [...observed.values()];
  }
  async register(member:TeamMember,input:Record<string,unknown>) {
    const name=nameField(input.name), region=String(input.region ?? ""), scope=selection(input);
    const required=(key:string,max:number) => {
      const value=input[key];
      if (typeof value!=="string" || !value.length || value.length>max || /\s/.test(value)) throw new Problem("阿里云只读凭据格式无效。");
      return value;
    };
    if (region.length>40 || !regionId.test(region)) throw new Problem("请填写阿里云地域，例如 cn-hangzhou。");
    const credentials={id:required("accessKeyId",128),secret:required("accessKeySecret",256),
      token:input.securityToken ? required("securityToken",8192) : undefined};
    let account:string;
    try {
      const identity=await readCloudRpc("sts.aliyuncs.com","GetCallerIdentity","2015-04-01",{},this.request,credentials);
      if (typeof identity.AccountId!=="string" || !/^\d{8,24}$/.test(identity.AccountId)) throw Error();
      account=identity.AccountId;
    } catch { throw new Problem("未能核验阿里云账号，请核对所选凭据、有效期和云端连接。",422); }
    if (input.accountId && input.accountId!==account) throw new Problem("密钥所属账号与指定账号不符。",422);
    const binding=account+"/"+region;
    if (this.busy.has(binding)) throw new Problem("该地域正在同步，请稍后再试。",409);
    this.busy.add(binding);
    try {
      const retired=this.members.db.prepare("SELECT actor FROM retired_cloud_regions WHERE account=? AND region=?").get(account,region);
      if (retired) this.cleanRegion(account,region,String(retired.actor));
      const rows=this.regions(account), prior=rows.find(r=>r.region===region);
      if (prior && prior.owner!==member.login) throw new Problem("该地域已接入，可直接查看。更新采集凭据请由原接入人执行。",409);
      let observed:CloudInstance[];
      try { observed=await this.inventory(region,scope.instances,credentials); }
      catch { throw new Problem("无法读取该地域的 ECS 清单，请核对地域和只读权限。",422); }
      if (scope.instances.some(id=>!observed.some(i=>i.InstanceId===id))) throw new Problem("该地域未返回所有指定实例，请核对后重试。",422);
      if (!this.members.member(member.login)) throw new Problem("登录账号已停用。",403);
      const label=rows[0]?.name ?? name, sealed=this.seal(credentials,binding);
      this.members.transaction(()=>{
        this.members.db.prepare(`INSERT INTO cloud_regions(account,region,name,owner,selection,credential,revision) VALUES(?,?,?,?,?,?,?)
          ON CONFLICT(account,region) DO UPDATE SET selection=excluded.selection,credential=excluded.credential,revision=excluded.revision,nextRead=0`)
          .run(account,region,label,member.login,JSON.stringify(scope),sealed,randomUUID());
        this.members.event(member.login,"接入云监控账号",binding);
      });
      const row=this.regions(account).find(r=>r.region===region)!;
      const sample=this.recordInventory(row,observed);
      void this.recordMetrics(row,credentials,sample).catch(()=>{
        this.members.db.prepare("UPDATE cloud_regions SET status=? WHERE account=? AND region=?")
          .run("清单已同步，指标待重试",account,region);
      }).finally(()=>this.release(binding));
      return {source:account,name:label,region,instances:observed.length,status:sample.status,lastRead:sample.at};
    } catch (error) { this.release(binding); throw error; }
  }
  private signal(s:Workspace,c:LiveConfig,region:string,failed:boolean,at:number) {
    const p=c.projects.find(p=>p.id===projectId(region))!;
    const rule="云账号采集可用性", target=c.accountId+"/"+region;
    observe(s,"live",p,{eventId:randomUUID(),project:p.id,target,rule,title:p.name+" · "+rule,source:"阿里云 ECS",
      status:failed?"异常":"恢复",level:"关键",observedAt:at,conditionKey:target+"/inventory",probeKey:target,
      detail:failed?"本轮无法取得 ECS 清单，请核对采集凭据、地域及网络。":"已取得该账号和地域的新一轮 ECS 清单。"},
      {key:10,urgent:5,channels:c.notificationChannels},at);
  }
  private recordInventory(row:Connection,observed:CloudInstance[]) {
    const at=Date.now(), ids=observed.map(i=>i.InstanceId), project=projectId(row.region);
    const c=this.config([{...row,inventory:JSON.stringify(ids)}]), store=this.openStore(row.account);
    const batch:CloudBatch={project,region:row.region,ids,observed};
    store.change("live",s=>{
      const oldIds=s.resources.filter(r=>r.project===project && r.group==="ECS 主机").map(r=>r.code);
      storeInventory(s,c,[{...batch,ids:[...new Set([...ids,...oldIds])]}],at);
      this.signal(s,c,row.region,false,at);
    });
    const status=ids.length ? "清单已同步，正在采集指标" : "该地域暂无实例";
    this.members.db.prepare("UPDATE cloud_regions SET inventory=?,lastRead=?,nextRead=?,status=? WHERE account=? AND region=?")
      .run(JSON.stringify(ids),at,at+interval,status,row.account,row.region);
    return {at,c,store,batch,observed,status};
  }
  private async recordMetrics(row:Connection,credentials:AliCredentials,sample:ReturnType<TeamCloud["recordInventory"]>) {
    const {at,c,store,batch,observed}=sample;
    let partial=false;
    for (let start=0;start<observed.length;start+=4) {
      if (this.closed) return;
      const chunk=observed.slice(start,start+4);
      const sampledAt=Date.now();
      const reads=(await Promise.all(chunk.map(item=>collectCloudMetrics(c,[{...batch,ids:[item.InstanceId],observed:[item]}],sampledAt,this.request,credentials)))).flat();
      partial ||= reads.some(r=>r.cpu.issue || r.mem.issue);
      store.change("live",s=>storeCloudMetrics(s,c,reads,sampledAt));
    }
    const status=!observed.length ? sample.status : partial ? "已同步清单，部分指标待核对" : "采集中";
    this.members.db.prepare("UPDATE cloud_regions SET nextRead=?,status=? WHERE account=? AND region=? AND lastRead=?")
      .run(Date.now()+interval,status,row.account,row.region,at);
  }
  async sync(row:Connection) {
    const binding=row.account+"/"+row.region;
    if (this.busy.has(binding) || this.closed) return;
    this.busy.add(binding);
    try {
      const credentials=this.unseal(row);
      const observed=await this.inventory(row.region,JSON.parse(row.selection).instances,credentials);
      await this.recordMetrics(row,credentials,this.recordInventory(row,observed));
    } catch {
      const now=Date.now();
      this.members.db.prepare("UPDATE cloud_regions SET nextRead=?,status=? WHERE account=? AND region=?")
        .run(now+interval,"采集中断",row.account,row.region);
      this.openStore(row.account).change("live",s=>this.signal(s,this.config([row]),row.region,true,now));
    } finally { this.release(binding); }
  }
  tick() {
    if (this.closed) return;
    for (const row of this.members.db.prepare("SELECT account,region,actor FROM retired_cloud_regions").all()) {
      try { this.cleanRegion(String(row.account),String(row.region),String(row.actor)); } catch { /* 下次继续清理已撤下的地域。 */ }
    }
    for (const row of this.regions()) {
      if (this.busy.size>=3) return;
      if (row.nextRead<=Date.now()) void this.sync(row).catch(()=>{});
    }
  }
  private release(binding:string) { this.busy.delete(binding); if (this.closed && !this.busy.size) this.close(); }
  close() {
    this.closed=true;
    if (this.busy.size) return;
    for (const store of this.stores.values()) store.close();
    this.stores.clear();
  }
}
