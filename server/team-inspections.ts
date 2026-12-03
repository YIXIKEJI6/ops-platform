import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { InspectionOutcome, InspectionPlan, InspectionTarget, NativeInspection } from "../src/domain/inspections.ts";
import { inspectionKind, periodText } from "../src/domain/inspections.ts";
import type { Project, Resource, Run, Snapshot, Workspace } from "../src/domain/model.ts";
import type { LiveConfig } from "./config.ts";
import type { accountStore } from "./db.ts";
import { InspectionStore, validPeriod } from "./inspection-store.ts";
import { requireUniqueEnabledHost, type teamCollector } from "./team-hosts.ts";
import { audit, Problem } from "./rules.ts";
import { authority } from "./access.ts";
import { actorOf, type TeamMembers, type TeamMember } from "./team-members.ts";
import { includeArchivedHistory, memberCanRecheck, teamScope } from "./team-workspace.ts";

import { hasPendingRecheck, processRechecks, type RecheckReceipt } from "./member-rechecks.ts";

type Source={id:string;store:ReturnType<typeof accountStore>;config:LiveConfig;extra:Project[]};
const books=new WeakMap<DatabaseSync,InspectionStore>();
function bookFor(source:Source){
  const db=source.store.liveDatabase;
  let book=books.get(db);if(!book){book=new InspectionStore(db);books.set(db,book);}return book;
}
export function inspectionProjects(source:Source) {
  const book=bookFor(source);
  return [...book.native().plans.filter(p=>!p.complete),...book.saved().filter(p=>p.origin==="custom")].map(p=>p.project);
}
function catalog(source:Source,raw:Workspace,book:InspectionStore){
  const report=book.native(),targets:InspectionTarget[]=[...report.plans],hosts=new Map<string,Resource>();
  for(const r of raw.resources){
    if(r.teamHost){const id="HOST-PLAN-"+r.id;
      hosts.set(id,r);
      targets.push({id,project:r.project,node:"cloud",label:r.name+" · 云端 SSH",kind:"host"});
    }else if(source.id!=="station" && r.module==="resources" && r.group==="ECS 主机"){
      targets.push({id:"METRIC-"+r.id,project:r.project,node:"cloud",label:r.name+" · 云监控指标",kind:"ecs"});
    }
  }
  return {report,targets,hosts};
}
function nativeHosts(hosts:Map<string,Resource>,runs:Run[]):InspectionPlan[] {
  return [...hosts].map(([id,r])=>{
    const h=r.teamHost!;
    return {id,project:r.project,target:id,name:r.name+" · 云端 SSH 采集",origin:"native",owner:r.owner,
      seconds:h.intervalSeconds ?? 120,enabled:h.enabled,next:h.enabled?h.next:undefined,
      available:true,revision:h.planRevision ?? "host-"+(h.generation ?? 0)+"-"+h.enabled,last:runs.find(x=>x.inspectionPlan===id)};
  });
}
type Principal={member:TeamMember;wecom?:string};
function editable(p:InspectionPlan,source:Source,principal:Principal,project?:Project) {
  const {member,wecom}=principal;
  return !!member.admin || p.owner===actorOf(member) || project?.owner===actorOf(member) ||
    (!!wecom && !!project?.owner && source.config.contacts[project.owner]?.userId===wecom);
}
export function projectInspections(source:Source,raw:Workspace,snap:Snapshot,principal:Principal,members:TeamMembers,record?:string){
  const book=bookFor(source),{report,targets,hosts}=catalog(source,raw,book);
  const projects=new Map(snap.data.projects.map(p=>[p.id,p]));
  const scope=teamScope(raw,source.config,members,principal.member,source.extra);
  const plans=[...book.plans(targets,report),...nativeHosts(hosts,snap.data.runs)].filter(p=>projects.has(p.project));
  const runs=new Map(snap.data.runs.map(r=>[r.id,r]));
  const archived=snap.station.archivedProjectNames ?? {};
  includeArchivedHistory(scope.config,Object.entries(archived).map(([id,name])=>({id,name,owner:"",backup:""})));
  for(const r of book.recent(record)) if ((projects.has(r.project) || Object.hasOwn(archived,r.project)) &&
    authority(raw,scope.config,scope.actor,r.project,r.target,"view")) runs.set(r.id,r);
  for(const p of plans)if(p.last && !runs.has(p.last.id))runs.set(p.last.id,p.last);
  snap.data.runs=[...runs.values()].sort((a,b)=>b.at-a.at || b.planned-a.planned);
  const visibleTargets=targets.filter(t=>projects.has(t.project));
  for(const p of plans){
    p.canEdit=editable(p,source,principal,projects.get(p.project)) && !!authority(raw,scope.config,scope.actor,p.project,p.project,"operate");
    const t=visibleTargets.find(t=>t.id===p.target);
    const status=p.pending ? "等待值守机应用" : !p.enabled ? "已暂停" : !p.available ? "对象不可用" :
      t?.node==="station" && Date.now()-report.seen>90000 ? "值守机离线" : "已启用";
    snap.data.resources.push({id:p.id,code:p.id,module:"tasks",group:"任务计划",project:p.project,name:p.name,owner:p.owner,
      status,tone:status==="已启用"?"good":status==="已暂停"?"muted":"warn",time:p.last?.at ?? 0,
      fields:[["巡检对象",t?.label ?? "原对象已移除"],["检查内容",t?inspectionKind[t.kind]:"巡检"],["计划周期",periodText(p.seconds)],
        ["执行位置",t?.node==="station"?"原值守机":"云端"],["下次计划",p.enabled && p.available && p.next?new Date(p.next).toLocaleString("zh-CN",{timeZone:"Asia/Shanghai",hour12:false})+"（北京时间）":"—"]]});
    if(!p.available)p.next=undefined;
  }
  snap.station.inspections={targets:visibleTargets,plans,stationSeen:report.seen};
}
export function changeInspection(source:Source,members:TeamMembers,principal:Principal,input:Record<string,unknown>){
  const book=bookFor(source);
  return source.store.change("live",raw=>{
    const scope=teamScope(raw,source.config,members,principal.member,source.extra);
    const {report,targets,hosts}=catalog(source,raw,book);
    if(input.action==="create"){
      const target=targets.find(t=>t.id===input.target && t.project===input.project);
      if(!target)throw new Problem("请选择当前项目已接入的巡检对象。",404);
      scope.need(target.project,"operate");
      const id=book.create(target,scope.actor,input);
      audit(raw,target.project,"创建巡检计划",id,scope.actor,String(input.name),"成员工作台");
      return {id,project:target.project,message:"巡检计划已创建。"};
    }
    if(input.action!=="update")throw new Problem("未知计划操作。");
    const id=String(input.id),host=hosts.get(id);
    const p=host?nativeHosts(new Map([[id,host]]),raw.runs)[0]:book.plans(targets,report).find(p=>p.id===id);
    if(!p)throw new Problem("计划不存在。",404);
    const project=scope.need(p.project,"operate");
    if(!editable(p,source,principal,project))throw new Problem("请由计划创建人、项目负责人或值守管理员设置。",403);
    if(host){
      const h=host.teamHost!;
      if(input.revision!==p.revision)throw new Problem("主机计划已变化，请刷新。",409);
      if(!validPeriod(input.seconds,"host",true)||typeof input.enabled!=="boolean")throw new Problem("主机采集周期为 30 至 3600 秒。");
      if(input.enabled && h.issue && ["identity","password","storage"].includes(h.issue))throw new Problem("请先在接入监控中修复主机登录。",409);
      if(input.enabled)requireUniqueEnabledHost(raw,host);
      h.intervalSeconds=input.seconds;h.enabled=input.enabled;h.generation=(h.generation??0)+1;h.planRevision=randomUUID();
      h.next=Date.now()+h.intervalSeconds*1000;
      host.status=h.enabled?"等待采集":"已暂停";host.tone=h.enabled?"info":"muted";
      for(const field of host.fields)if(field[0]==="采集周期")field[1]=h.intervalSeconds+" 秒";
    }else book.update(targets,id,input,()=>true,Date.now(),report);
    audit(raw,p.project,"设置巡检计划",id,scope.actor,(input.enabled?"启用，周期 "+input.seconds+" 秒":"暂停")+" · "+p.name,"成员工作台");
    return {id,project:p.project,message:input.enabled?"巡检计划已保存。":"巡检计划已暂停。"};
  });
}
export function authorizeStation(base:string,authorization:unknown){
  let digest="";
  try{digest=readFileSync(resolve(base,"inspection-station.sha256"),"utf8").trim();}catch{}
  if(!/^[a-f0-9]{64}$/.test(digest)||typeof authorization!=="string"||!/^Bearer [a-f0-9]{64}$/.test(authorization) ||
    !timingSafeEqual(Buffer.from(digest,"hex"),createHash("sha256").update(authorization.slice(7)).digest()))throw new Problem("值守机未配对。",403);
}
export function receiveStation(source:Source,body:Record<string,unknown>,members?:TeamMembers){
  const book=bookFor(source),plans=body.plans as NativeInspection[],runs=body.runs as Run[],receipts=body.receipts as InspectionOutcome[];
  if(!Array.isArray(receipts)||receipts.length>40)throw new Problem("回执批次无效。");
  const schedules=book.atomic(()=>{
    book.receive(plans,runs,new Set(source.config.projects.map(p=>p.id)));
    for(const out of receipts)book.finish("station",out);
    return {accepted:receipts.map(o=>o.id),overrides:book.overrides(),claims:book.claim(plans.filter(p=>!p.complete),"station")};
  });
  if(!members || body.recheckVersion!==1) return schedules;
  const incoming=body.rechecks as RecheckReceipt[] ?? [];
  if(!Array.isArray(incoming)) throw new Problem("原单复测回执批次无效。");
  const rechecks=incoming.length || hasPendingRecheck(source.store.load("live")) ?
    source.store.change("live",s=>processRechecks(s,source.config,(st,a,actor)=>memberCanRecheck(st,source.config,members,a,actor),incoming)) :
    {accepted:[],claims:[]};
  return {...schedules,rechecks};
}
export async function executeCloudInspections(source:Source,collect?:ReturnType<typeof teamCollector>){
  const book=bookFor(source),raw=source.store.load("live"),{targets,hosts}=catalog(source,raw,book);
  const jobs=book.claim(targets,"cloud");
  await Promise.all(jobs.map(async job=>{
    let result:Run["result"]="结果未知", detail="原对象已不可用。";
    try {
      const host=hosts.get(job.target);
      if(host?.teamHost){
        if(!collect || !host.teamHost.enabled || !host.teamHost.verified)detail="主机采集已停止或尚未验证。";
        else{
          const receipt=await collect(host.id,"inspection");
          if(receipt){result="成功";detail=receipt.detail;}
          else detail="主机采集已停止或尚未验证。";
        }
      }else{
        const row=raw.resources.find(r=>"METRIC-"+r.id===job.target && r.project===job.project);
        const m=row?.cloudSamples?.at(-1);
        if(m && Date.now()-m.at<=600000 && m.at<=Date.now()+2000 && (m.cpu!==undefined||m.mem!==undefined)){
          result="成功";detail="已核实云监控观测 "+new Date(m.at).toISOString()+"，CPU "+(m.cpu??"—")+"%，内存 "+(m.mem??"—")+"%。";
        }else detail="当前没有在有效期内的云监控指标。";
      }
    }catch(error){result="失败";detail=error instanceof Problem ? error.message : "本次只读 SSH 采集未完成，请核对接入状态。";}
    book.finish("cloud",{id:job.id,result,detail,at:Date.now()});
  }));
}
