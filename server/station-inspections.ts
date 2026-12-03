import { execFile } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { NativeInspection, InspectionClaim, InspectionOutcome, InspectionOverride } from "../src/domain/inspections.ts";
import type { Workspace, Run } from "../src/domain/model.ts";
import { hostObservation } from "../src/domain/host-observation.ts";
import type { LiveConfig } from "./config.ts";
import type { openStore } from "./db.ts";
import { controlledKey, nativeId, policyFile, readInspectionPolicy } from "./inspection-policy.ts";
import { receiptPlans, receiptFinished } from "./task-receipts.ts";
import { sampleService } from "./probes.ts";
import { scrub } from "./rules.ts";
import { hasPendingRecheck, processRechecks, sampleRecheck, type RecheckClaim, type RecheckReceipt } from "./member-rechecks.ts";
import { memberCanRecheck } from "./team-workspace.ts";
import { TeamMembers, teamDirectory } from "./team-members.ts";
import { inspectionFrames } from "./inspection-transfer.ts";

type Store=ReturnType<typeof openStore>;
type Verdict=Pick<InspectionOutcome,"detail"|"result">;
type LocalPlan={meta:NativeInspection; matches:(r:Run)=>boolean; inspect?:()=>Promise<Verdict>|Verdict};
export function stationPlans(c:LiveConfig,s:Workspace,rules:Record<string,InspectionOverride>,sshApplied:Record<string,string>={},now=Date.now()):LocalPlan[] {
  const result:LocalPlan[]=[];
  function add(kind:NativeInspection["kind"],project:string,target:string,rule:string,name:string,label:string,seconds:number,
    matches:(r:Run)=>boolean,next?:number,inspect?:LocalPlan["inspect"],complete=false,targetOnly=false){
    const id=nativeId(kind,project,target,rule),policy=rules[id];
    const applied=kind==="host" ? sshApplied[id] : policy?.revision;
    const appliedPolicy=applied===policy?.revision ? policy : undefined;
    const enabled=!complete && (appliedPolicy?.enabled ?? true);
    result.push({meta:{id,kind,project,label:label.slice(0,160),node:"station",name,enabled,seconds:appliedPolicy?.seconds ?? seconds,
      next:enabled ? next : undefined,applied,complete,targetOnly},matches,inspect});
  }
  const next=(kind:string,project:string,target:string,rule="")=>s.operationClocks?.[controlledKey(JSON.stringify([project,kind,target,rule]),rules[nativeId(kind==="imageHost"?"image":kind,project,target,rule)])]?.next;
  for(const m of c.sshMonitors ?? []){
    const host=s.resources.find(r=>r.project===m.project && r.id==="ecs/"+m.project+"/"+m.instanceId);
    const last=host?.sshMonitor?.lastRead;
    add("host",m.project,m.instanceId,"","SSH 主机定时巡检",host?.name ?? m.instanceId,m.seconds,
      r=>r.target===m.instanceId && r.name==="SSH 主机定时巡检",last ? last+(host?.sshMonitor?.seconds ?? m.seconds)*1000 : undefined,
      ()=>{const snap=host?.sshSnapshot,point=snap?.samples.at(-1);
        if(!host || !hostObservation(host,now).active || !point)return {result:"结果未知",detail:"采集器未提供当前有效的主机读数。"};
        return {result:"成功",detail:"已核实 SSH 采集状态。观测于 "+new Date(point.at).toISOString()+"，CPU "+point.cpu+"%，内存 "+point.mem+"%，系统盘 "+point.disk+"%。"};
      });
  }
  for(const p of c.probes ?? [])add("probe",p.project,p.target,p.rule,"项目服务巡检 · "+p.target,p.target+" · "+p.rule,p.seconds,
    r=>r.target===p.target && r.name.startsWith("项目服务巡检") && (r.rule ? r.rule===p.rule : c.probes?.filter(o=>o.target===p.target && o.project===p.project).length===1),
    next("probe",p.project,p.target,p.rule),async()=>{const x=await sampleService(p);return {result:x.unknown?"结果未知":x.ok?"成功":"异常",detail:x.detail};});
  for(const {service,task,binding} of receiptPlans(c))add("receipt",service.project,service.target,task.rule??"",task.name,service.name ?? service.target,task.period/1000,
    r=>r.target===service.target && r.name.startsWith(task.name) && (!r.rule || r.rule===task.rule),s.operationClocks?.[controlledKey(task.key,rules[nativeId("receipt",service.project,service.target,task.rule)])]?.next,undefined,receiptFinished(s,binding));
  for(const h of c.imageHosts ?? [])add("image",h.project,h.id,"","Docker 镜像发现",h.id,h.minutes*60,
    r=>r.target===h.id && r.name.startsWith("Docker 镜像发现"),next("imageHost",h.project,h.id));
  for(const j of c.jobs ?? [])if(j.managedBy!=="member")
    add("job",j.project,j.id,"",j.name,j.name,j.minutes*60,r=>r.target===j.id && r.name.startsWith(j.name),next("job",j.project,j.id));
  for(const r of s.resources.filter(r=>r.module==="resources" && r.group==="项目服务" && r.dockerService)){
    const d=r.dockerService!;
    add("service",r.project,r.id,"",r.name,r.name+" · 容器状态",120,()=>false,undefined,()=>{
      if(!d.validUntil || d.validUntil<now)return {result:"结果未知",detail:"容器观测已过期。"};
      return {result:r.status==="正常"?"成功":r.status==="异常"||r.status==="未运行"?"异常":"结果未知",
        detail:"复核容器 "+r.name+"，观测于 "+new Date(d.sampledAt).toISOString()+"。"+(r.fields.find(([k])=>k==="观测依据")?.[1] ?? r.status)};
    },false,true);
  }
  return result;
}
export function stationRun(run:Run,plans:LocalPlan[]):Run {
  const plan=plans.find(p=>p.meta.project===run.project && p.matches(run));
  return {id:run.id,project:run.project,target:run.target,name:run.name,planned:run.planned,at:run.at,result:run.result,
    detail:scrub(run.detail).slice(0,900),rule:run.rule,inspectionPlan:plan?.meta.id,schedule:run.schedule};
}
type Answer={overrides:Record<string,InspectionOverride>;claims:InspectionClaim[];accepted:string[];rechecks?:{accepted:string[];claims:RecheckClaim[]}};
export function startInspectionSync(store:Store,config:LiveConfig,base:string) {
  const credential=resolve(base,"inspection-sync.json");
  if(!existsSync(credential)) {
    const db=store.liveDatabase;
    db.exec("CREATE TABLE IF NOT EXISTS incident_local_station(singleton INTEGER PRIMARY KEY CHECK(singleton=1), actor TEXT, seen INTEGER)");
    const heartbeat=db.prepare("INSERT OR REPLACE INTO incident_local_station VALUES(1,?,?)");
    heartbeat.run(config.operator ?? "",Date.now());
    let members:TeamMembers|undefined, busy=false, stopped=false, lastBeat=Date.now();
    async function localTick(){
      if(stopped || busy) return;
      if(Date.now()-lastBeat>=15000){heartbeat.run(config.operator ?? "",Date.now());lastBeat=Date.now();}
      if(!members && !existsSync(resolve(teamDirectory(base,config.accountId),"members.sqlite"))) return;
      if(!hasPendingRecheck(store.load("live"))) return;
      busy=true;
      try {
        const dir=teamDirectory(base,config.accountId);
        if(!existsSync(resolve(dir,"members.sqlite"))) return;
        members ??=new TeamMembers(dir);
        const update=(receipts:RecheckReceipt[])=>store.change("live",s=>processRechecks(s,config,
          (state,a,actor)=>memberCanRecheck(state,config,members!,a,actor),receipts));
        const {claims}=update([]);
        for(const claim of claims) {
          if(stopped) break;
          const receipt=await sampleRecheck(config,claim);
          if(!stopped) update([receipt]);
        }
      }catch(error){console.error("本机原单复测等待重试",error instanceof Error?scrub(error.message):"值守错误");}
      finally{busy=false;if(stopped)members?.db.close();}
    }
    const timer=setInterval(()=>void localTick(),5000);timer.unref();
    return ()=>{stopped=true;clearInterval(timer);if(!busy)members?.db.close();};
  }
  const {origin,token}=JSON.parse(readFileSync(credential,"utf8"));
  if(new URL(origin).origin!==origin || !origin.startsWith("https://") || !/^[a-f0-9]{64}$/.test(token))throw Error("值守机巡检同步配置无效");
  const db=store.liveDatabase,sent=new Map<string,string>();
  db.exec("CREATE TABLE IF NOT EXISTS inspection_station_outbox(id TEXT PRIMARY KEY,payload TEXT NOT NULL,at INTEGER NOT NULL)");
  db.exec("CREATE TABLE IF NOT EXISTS incident_recheck_outbox(id TEXT PRIMARY KEY,payload TEXT NOT NULL)");
  let busy=false,stopped=false,lastWarning=0,lastKick=0;
  async function tick(){
    if(busy||stopped)return;busy=true;
    try{
      const s=store.load("live"),cfg=config,rules=readInspectionPolicy(base);
      let collector:{inspectionApplied?:Record<string,string>}={};
      try{collector=JSON.parse(readFileSync(resolve(base,"host-collector.json"),"utf8"));}catch{}
      const plans=stationPlans(cfg,s,rules,collector.inspectionApplied);
      const scope=new Set(cfg.projects.map(p=>p.id));
      const runs=s.runs.filter(r=>scope.has(r.project)).map(r=>stationRun(r,plans));
      const updates=runs.filter(r=>sent.get(r.id)!==JSON.stringify(r)).slice(0,80);
      const out=db.prepare("SELECT payload FROM inspection_station_outbox ORDER BY at LIMIT 30").all().map(r=>JSON.parse(String(r.payload)) as InspectionOutcome);
      const rechecks=db.prepare("SELECT payload FROM incident_recheck_outbox LIMIT 30").all().map(r=>JSON.parse(String(r.payload)) as RecheckReceipt);
      const frames=inspectionFrames({plans:plans.map(x=>x.meta),runs:updates,receipts:out,recheckVersion:1,rechecks});
      let answer:Answer|undefined;
      for(const frame of frames){
        const response=await fetch(origin+"/api/station/inspections",{method:"POST",redirect:"error",signal:AbortSignal.timeout(12000),
          headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify(frame)});
        if(!response.ok)throw Error("HTTP "+response.status);
        const received=await response.json() as Answer & {partial?:boolean};
        if(!received.partial)answer=received;
      }
      if(!answer)throw Error("服务器尚未确认本批数据");
      for(const r of updates)sent.set(r.id,JSON.stringify(r));
      const ids=new Set(runs.map(r=>r.id));for(const id of sent.keys())if(!ids.has(id))sent.delete(id);
      for(const id of answer.accepted)db.prepare("DELETE FROM inspection_station_outbox WHERE id=?").run(id);
      for(const id of answer.rechecks?.accepted ?? []) db.prepare("DELETE FROM incident_recheck_outbox WHERE id=?").run(id);
      for(const claim of answer.rechecks?.claims ?? []) {
        if(stopped || !/^[a-f0-9-]{36}$/.test(claim.id)) continue;
        const pending:RecheckReceipt={id:claim.id,at:Date.now(),status:"待核实",detail:"值守进程中断，未取得本次复测结果。"};
        if(!db.prepare("INSERT OR IGNORE INTO incident_recheck_outbox VALUES(?,?)").run(claim.id,JSON.stringify(pending)).changes) continue;
        const receipt=await sampleRecheck(config,claim);
        db.prepare("UPDATE incident_recheck_outbox SET payload=? WHERE id=?").run(JSON.stringify(receipt),claim.id);
      }
      const allowed:Record<string,InspectionOverride>={};
      for(const {meta} of plans){
        const o=answer.overrides[meta.id];
        if(!meta.targetOnly && o && Number.isInteger(o.seconds) && o.seconds>=5 && o.seconds<=86400 && typeof o.enabled==="boolean" && typeof o.revision==="string")
          allowed[meta.id]={seconds:o.seconds,enabled:o.enabled,revision:o.revision,since:o.since};
      }
      if(JSON.stringify(allowed)!==JSON.stringify(rules)){
        const path=policyFile(base),tmp=path+"."+process.pid;
        writeFileSync(tmp,JSON.stringify(allowed),{mode:0o600});renameSync(tmp,path);
      }
      // 升级时保留已解锁的旧 SSH 会话。只有成员实际调整了旧采集器的计划才启用新版控制。
      if(process.platform==="darwin" && process.env.OPS_HOST_COLLECTOR==="independent" && !collector.inspectionApplied &&
         plans.some(p=>p.meta.kind==="host" && allowed[p.meta.id]) && Date.now()-lastKick>120000){
        lastKick=Date.now();execFile("/bin/launchctl",["kickstart","-k","gui/"+process.getuid!()+"/cn.yunxun.ops-host-collector"],()=>{});
      }
      for(const job of answer.claims){
        if(stopped || !/^IR-[a-f0-9-]{36}$/.test(job.id))continue;
        const target=plans.find(p=>p.meta.id===job.target && p.meta.project===job.project);
        if(!target?.inspect)continue;
        const pending:InspectionOutcome={id:job.id,at:Date.now(),result:"结果未知",detail:"执行进程中断，未取得本次最终结果。"};
        if(!db.prepare("INSERT OR IGNORE INTO inspection_station_outbox VALUES(?,?,?)").run(job.id,JSON.stringify(pending),pending.at).changes)continue;
        let verdict:Verdict;
        try{verdict=await target.inspect();}catch{verdict={result:"失败",detail:"值守机未能完成这次只读检查。"};}
        db.prepare("UPDATE inspection_station_outbox SET payload=? WHERE id=?").run(JSON.stringify({...verdict,id:job.id,at:Date.now()}),job.id);
      }
    }catch(e){if(Date.now()-lastWarning>60000){lastWarning=Date.now();console.error("巡检同步等待重试",e instanceof Error ? scrub(e.message).slice(0,90) : "请求失败");}}
    finally{busy=false;}
  }
  const timer=setInterval(()=>void tick(),5000);timer.unref();void tick();
  return ()=>{stopped=true;clearInterval(timer);};
}
