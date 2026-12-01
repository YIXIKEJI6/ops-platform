import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Run } from "../src/domain/model.ts";
import type { InspectionClaim, InspectionOutcome, InspectionOverride, InspectionPlan, InspectionTarget, NativeInspection } from "../src/domain/inspections.ts";
import { Problem, scrub } from "./rules.ts";

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const outcomes=new Set(["成功","异常","失败","未运行","结果未知","已停止"]);
const kinds=new Set(["host","probe","service","ecs","receipt","image","job"]);
const brief=(v:unknown,limit:number)=>typeof v==="string" && !!v.trim() && v.length<=limit && !/[\x00-\x1f]/.test(v);
const instant=(v:unknown):v is number=>Number.isSafeInteger(v) && Number(v)>0;
export function validPeriod(v:unknown,kind:string,native=false):v is number {
  return Number.isInteger(v) && Number(v)>=(native && kind==="probe" ? 5 : 30) && Number(v)<=(native && kind==="host" ? 3600 : 86400);
}
type Saved = Omit<InspectionPlan,"available"|"last"|"canEdit"|"pending"> & {retired?:boolean};
type NativeReport={seen:number; plans:NativeInspection[]};
const decode=<T>(row:unknown):T=>JSON.parse((row as {payload:string}).payload);
export class InspectionStore {
  db:DatabaseSync;
  constructor(db:DatabaseSync) {
    this.db=db;
    db.exec(`CREATE TABLE IF NOT EXISTS inspection_native(singleton INTEGER PRIMARY KEY CHECK(singleton=1),payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS inspection_plan(id TEXT PRIMARY KEY,payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS inspection_run(id TEXT PRIMARY KEY,project TEXT NOT NULL,plan TEXT,at INTEGER NOT NULL,payload TEXT NOT NULL,worker TEXT,expires INTEGER);
      CREATE INDEX IF NOT EXISTS inspection_run_recent ON inspection_run(at DESC);
      CREATE INDEX IF NOT EXISTS inspection_run_plan ON inspection_run(plan,at DESC);`);
  }
  atomic<T>(fn:()=>T):T {
    if(this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {const value=fn();this.db.exec("COMMIT");return value;} catch(e){this.db.exec("ROLLBACK");throw e;}
  }
  native():NativeReport {
    const row=this.db.prepare("SELECT payload FROM inspection_native WHERE singleton=1").get();
    return row ? decode(row) : {seen:0,plans:[]};
  }
  saved() {return this.db.prepare("SELECT payload FROM inspection_plan").all().map(r=>decode<Saved>(r)).filter(p=>!p.retired);}
  retireHost(project:string,id:string) {
    const target="HOST-PLAN-"+id;
    for (const p of this.saved()) if (p.project===project && p.target===target && p.origin==="custom")
      this.save({...p,retired:true,enabled:false,next:undefined});
  }
  private save(p:Saved) {
    this.db.prepare("INSERT INTO inspection_plan VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload").run(p.id,JSON.stringify(p));
  }
  plans(targets:InspectionTarget[],report=this.native()):InspectionPlan[] {
    const saved=new Map(this.saved().map(p=>[p.id,p]));
    const result:InspectionPlan[]=report.plans.filter(n=>!n.targetOnly).map(n=>{
      const pref=saved.get(n.id);
      return {id:n.id,project:n.project,target:n.id,name:n.name,origin:"native",owner:"值守机",
        seconds:pref?.seconds ?? n.seconds,enabled:pref?.enabled ?? n.enabled,available:!n.complete,
        revision:pref?.revision ?? "base-"+n.seconds+"-"+n.enabled,next:!n.complete && n.enabled ? n.next : undefined,
        pending:!!pref && pref.revision!==n.applied};
    });
    for(const p of saved.values()) if(p.origin==="custom")
      result.push({...p,available:targets.some(t=>t.id===p.target && t.project===p.project)});
    const last=this.db.prepare("SELECT payload FROM inspection_run WHERE plan=? ORDER BY at DESC,id DESC LIMIT 1");
    for(const p of result){const row=last.get(p.id);if(row)p.last=decode<Run>(row);}
    return result;
  }
  create(target:InspectionTarget,owner:string,input:Record<string,unknown>,now=Date.now()) {
    if(!brief(input.requestId,36) || !uuid.test(String(input.requestId)) || !brief(input.name,64) ||
      !validPeriod(input.seconds,target.kind) || ["receipt","image","job"].includes(target.kind)) throw new Problem("请核对计划名称、巡检对象和周期（30 至 86400 秒）。");
    const name=String(input.name).trim(),seconds=input.seconds,id="PLAN-"+input.requestId;
    return this.atomic(()=>{
      const all=this.saved(), row=this.db.prepare("SELECT payload FROM inspection_plan WHERE id=?").get(id);
      const prior=row && decode<Saved>(row);
      if(prior?.retired) throw new Problem("这个请求对应的巡检对象已移除，请刷新后重新提交。",409);
      if(prior){
        if(prior.owner===owner && prior.target===target.id && prior.name===name) return id;
        throw new Problem("这次提交已用于另一个计划。",409);
      }
      if(all.some(p=>p.project===target.project && p.name===name))throw new Problem("该项目已有同名巡检计划。",409);
      if(all.filter(p=>p.project===target.project && p.origin==="custom").length>=100)throw new Problem("该项目已达到 100 条自定义计划。",409);
      this.save({id,origin:"custom",project:target.project,target:target.id,name,seconds,owner,enabled:true,revision:randomUUID(),next:now+seconds*1000});
      return id;
    });
  }
  update(targets:InspectionTarget[],id:string,input:Record<string,unknown>,mayEdit:(p:InspectionPlan)=>boolean,now=Date.now(),report=this.native()) {
    return this.atomic(()=>{
      const plan=this.plans(targets,report).find(p=>p.id===id);
      if(!plan || !mayEdit(plan))throw new Problem("没有此计划的设置权限。",403);
      if(plan.revision!==input.revision)throw new Problem("计划已更新，请刷新后重新设置。",409);
      const target=targets.find(t=>t.id===plan.target && t.project===plan.project);
      if(typeof input.enabled!=="boolean" || !validPeriod(input.seconds,target?.kind ?? "",plan.origin==="native"))throw new Problem("巡检周期或状态无效。");
      if(!plan.available && input.enabled)throw new Problem("原巡检对象已移除或已完成。",409);
      if(plan.enabled===input.enabled && plan.seconds===input.seconds)return;
      const {last,available,canEdit,pending,...p}=plan;
      this.save({...p,seconds:input.seconds,enabled:input.enabled,revision:randomUUID(),next:input.enabled ? now+input.seconds*1000 : undefined});
    });
  }
  recent(extra?:string) {
    const rows=this.db.prepare("SELECT payload FROM inspection_run ORDER BY at DESC LIMIT 600").all().map(r=>decode<Run>(r));
    if(extra && !rows.some(r=>r.id===extra)){
      const row=this.db.prepare("SELECT payload FROM inspection_run WHERE id=?").get(extra);
      if(row)rows.push(decode(row));
    }return rows;
  }
  receive(plans:NativeInspection[],runs:Run[],allowed:Set<string>,now=Date.now()) {
    if(!Array.isArray(plans)||plans.length>350||!Array.isArray(runs)||runs.length>100)throw new Problem("值守机同步批次无效。");
    if(plans.some(p=>!p || !/^SOURCE-[a-f0-9]{24}$/.test(p.id) || !allowed.has(p.project) || p.node!=="station" || !brief(p.name,128) ||
       !brief(p.label,160) || !kinds.has(p.kind) || !instant(p.seconds) || p.seconds>86400 || typeof p.enabled!=="boolean") ||
       new Set(plans.map(p=>p.id)).size!==plans.length)throw new Problem("值守机计划超出登记范围。");
    if(runs.some(r=>!r || !allowed.has(r.project) || !brief(r.id,240) || /^(?:IR-|PLAN-|SOURCE-)/.test(r.id) ||
       !brief(r.target,240) || !brief(r.name,240) || !outcomes.has(r.result) || !instant(r.at) || !instant(r.planned) ||
       r.at>now+60_000 || typeof r.detail!=="string" || r.detail.length>1200 ||
       (r.inspectionPlan && !plans.some(p=>p.id===r.inspectionPlan && p.project===r.project))))throw new Problem("值守机运行记录格式无效。");
    this.atomic(()=>{
      this.db.prepare("INSERT OR REPLACE INTO inspection_native VALUES(1,?)").run(JSON.stringify({seen:now,plans}));
      const put=this.db.prepare(`INSERT INTO inspection_run(id,project,plan,at,payload) VALUES(?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET plan=excluded.plan,at=excluded.at,payload=excluded.payload WHERE inspection_run.worker IS NULL AND excluded.at>=inspection_run.at`);
      for(const r of runs)put.run(r.id,r.project,r.inspectionPlan ?? null,r.at,JSON.stringify({...r,detail:scrub(r.detail)}));
      this.db.prepare("DELETE FROM inspection_run WHERE at<?").run(now-180*86400000);
    });
  }
  overrides():Record<string,InspectionOverride> {
    return Object.fromEntries(this.saved().filter(p=>p.origin==="native").map(p=>[p.id,{enabled:p.enabled,seconds:p.seconds,revision:p.revision,since:p.next ? p.next-p.seconds*1000 : undefined}]));
  }
  claim(targets:InspectionTarget[],node:"cloud"|"station",now=Date.now()):InspectionClaim[] {
    return this.atomic(()=>{
      const result:InspectionClaim[]=[];
      const active=this.db.prepare("SELECT payload,expires FROM inspection_run WHERE worker=? AND expires IS NOT NULL").all(node);
      const busy=new Set<string>();
      const plans=this.saved().filter(p=>p.origin==="custom");
      for(const row of active){
        const run=decode<Run>(row),plan=plans.find(p=>p.id===run.inspectionPlan);
        if(Number(row.expires)<=now){
          this.finish(node,{id:run.id,at:now,result:"结果未知",detail:"执行端未在时限内返回结果。"},now);
        }else if(plan){
          busy.add(plan.id);
          if(node==="station" && plan.enabled && targets.some(t=>t.id===plan.target && t.project===plan.project))
            result.push({id:run.id,plan:plan.id,project:plan.project,target:plan.target,planned:run.planned});
        }
      }
      for(const p of plans.sort((a,b)=>(a.next??0)-(b.next??0))){
        if(result.length>=4 || busy.has(p.id) || !p.enabled || !p.next || p.next>now)continue;
        if(!targets.some(t=>t.id===p.target && t.node===node && t.project===p.project))continue;
        const period=p.seconds*1000,missed=Math.floor((now-p.next)/period),slot=p.next+missed*period;
        const id="IR-"+randomUUID(),run:Run={id,inspectionPlan:p.id,project:p.project,target:p.target,name:p.name,
          planned:slot,at:now,result:"结果未知",detail:"已领取本次巡检，等待执行结果。",
          schedule:{kind:missed?"合并补跑":"按期执行",currentSlot:slot,intervalMs:period,startedAt:now,
            ...(missed?{missed:{from:p.next,through:slot-period,count:missed}}:{})}};
        this.save({...p,next:slot+period});
        this.db.prepare("INSERT INTO inspection_run VALUES(?,?,?,?,?,?,?)").run(id,p.project,p.id,now,JSON.stringify(run),node,now+120000);
        result.push({id,plan:p.id,project:p.project,target:p.target,planned:slot});
      }
      return result;
    });
  }
  finish(node:string,out:InspectionOutcome,now=Date.now()){
    if(!out || !/^IR-[\da-f-]{36}$/.test(out.id) || !instant(out.at) || out.at>now+60000 || !outcomes.has(out.result) || !brief(out.detail,1200))
      throw new Problem("巡检回执无效。");
    const row=this.db.prepare("SELECT payload FROM inspection_run WHERE id=? AND worker=? AND expires IS NOT NULL").get(out.id,node);
    if(!row)return;
    const run=decode<Run>(row);
    if(out.at<run.planned-2000)throw new Problem("回执早于计划执行时间。");
    run.at=out.at;run.result=out.result;run.detail=scrub(out.detail);run.schedule!.finishedAt=out.at;
    this.db.prepare("UPDATE inspection_run SET at=?,payload=?,expires=NULL WHERE id=? AND worker=? AND expires IS NOT NULL").run(run.at,JSON.stringify(run),run.id,node);
  }
}
