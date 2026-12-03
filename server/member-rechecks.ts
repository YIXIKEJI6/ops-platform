import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { incidentServiceProbeKey, isActiveIncident, type Incident, type Workspace } from "../src/domain/model.ts";
import type { LiveConfig } from "./config.ts";
import { incidentProbe, probeIdentity } from "./incident-guide.ts";
import { sampleService } from "./probes.ts";
import { audit, observe, Problem, scrub } from "./rules.ts";

export type RecheckClaim = { id: string; project: string; target: string; rule: string; probeKey: string; expires: number };
export type RecheckReceipt = { id: string; at: number; status: "恢复" | "异常" | "待核实"; detail: string };
type Authorized = (s:Workspace, a:Incident, actor:string)=>boolean;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const pending = (r: NonNullable<Incident["memberRecheck"]>) => r.status === "等待值守机" || r.status === "值守机已领取";

function end(s: Workspace, a: Incident, status: "完成" | "结果未知" | "已取消", detail: string, now: number) {
  const request = a.memberRecheck!;
  request.status = status;
  a.history.push({at:now,title:"值守机复测 · "+status,detail});
  audit(s,a.project,"原单复测结果",a.id,request.actor,detail,"值守机只读探针",now);
}

export function requestRecheck(s:Workspace, a:Incident, c:LiveConfig, actor:string, input:Record<string,unknown>, revision:string, now:number) {
  if(typeof input.requestId!=="string" || !uuid.test(input.requestId)) throw new Problem("请从原告警重新发起复测。");
  const old=a.memberRecheck;
  if(old?.requestId===input.requestId && old.actor===actor) {
    if(pending(old) && old.expires<=now) end(s,a,"结果未知","值守机未在两分钟内返回有效结果。",now);
    return "本次原单复测 · "+old.status;
  }
  const requestKey=actor+"/"+input.requestId;
  if(a.history.some(entry=>entry.memberRecheckRequest===requestKey)) return "本次原单复测已登记，可在处理时间线查看。";
  const p=incidentProbe(a,c);
  if(!p || a.status!=="处理中" || a.assignee!==actor || input.revision!==revision)
    throw new Problem("原告警、接手人或已登记探针发生变化，请刷新后核对。",409);
  const key=probeIdentity(p);
  if(old && pending(old)) {
    if(old.expires>now && old.actor===actor && old.probeKey===key) return "原单已有复测请求，等待值守机返回结果。";
    end(s,a,"结果未知","旧请求已到期或登记发生变化，未取得有效复测结果。",now);
  }
  a.memberRecheck={id:randomUUID(),requestId:input.requestId,actor,probeKey:key,requestedAt:now,expires:now+120_000,status:"等待值守机"};
  a.history.push({at:now,title:"发起原单复测",memberRecheckRequest:requestKey,detail:actor+" 已请求原值守机读取登记入口。"});
  audit(s,a.project,"申请值守机复测",a.id,actor,"等待值守机执行","成员处置授权",now);
  return "已提交原单复测，等待值守机执行。";
}

export function processRechecks(s:Workspace,c:LiveConfig,authorized:Authorized,receipts:RecheckReceipt[],now=Date.now()) {
  if(!Array.isArray(receipts) || receipts.length>30 || receipts.some(r=>!r || !uuid.test(r.id) || !Number.isSafeInteger(r.at) ||
    !["恢复","异常","待核实"].includes(r.status) || typeof r.detail!=="string" || !r.detail.trim() || r.detail.length>1200))
    throw new Problem("原单复测回执格式无效。");
  const byId=new Map(receipts.map(r=>[r.id,r])), claims:RecheckClaim[]=[];
  for(const a of s.incidents) {
    const q=a.memberRecheck;
    if(!q || !pending(q)) continue;
    const p=incidentProbe(a,c), project=c.projects.find(row=>row.id===a.project);
    if(q.expires<=now) {end(s,a,"结果未知","值守机未在两分钟内返回有效结果，可重新发起复测。",now);continue;}
    if(!project || !p || probeIdentity(p)!==q.probeKey || a.status!=="处理中" || a.assignee!==q.actor || !authorized(s,a,q.actor)) {
      end(s,a,"已取消","告警、接手人、探针或成员处置权限已变化。",now);continue;
    }
    const r=byId.get(q.id);
    if(r && q.status==="值守机已领取") {
      if(r.at<q.requestedAt || r.at>now+2000 || r.at<=a.last) {
        end(s,a,"结果未知","回执时间与本单异常或复测请求不匹配。",now);continue;
      }
      const current=s.incidents.find(other=>isActiveIncident(other) && other.project===a.project &&
        other.target===a.target && other.rule===a.rule &&
        (incidentServiceProbeKey(other)===undefined || incidentServiceProbeKey(other)===q.probeKey));
      if(current?.id!==a.id) {end(s,a,"已取消","原单已不再接收该探针的观测。",now);continue;}
      const detail=scrub(r.detail);
      const recorded=observe(s,"live",project,{eventId:q.id,project:a.project,target:a.target,rule:a.rule,title:a.title,
        level:a.level,observedAt:r.at,status:r.status,serviceProbe:true,detail,source:q.actor+" · 定向复测",probeKey:q.probeKey},
        {key:c.keyMinutes,urgent:c.urgentMinutes,channels:c.notificationChannels},now);
      const status=recorded.recorded && recorded.id===a.id && r.status!=="待核实" ? "完成" : "结果未知";
      end(s,a,status,recorded.recorded ? detail : "已有更新观测，本次回执未改变原告警。",now);
    } else if(claims.length<4) {
      q.status="值守机已领取";
      claims.push({id:q.id,project:a.project,target:a.target,rule:a.rule,probeKey:q.probeKey,expires:q.expires});
    }
  }
  return {claims,accepted:receipts.map(r=>r.id)};
}

export function hasPendingRecheck(s:Workspace) {
  return s.incidents.some(a=>a.memberRecheck && pending(a.memberRecheck));
}

export async function sampleRecheck(c:LiveConfig, claim:RecheckClaim):Promise<RecheckReceipt> {
  const p=c.probes?.find(p=>p.project===claim.project && p.target===claim.target && p.rule===claim.rule && probeIdentity(p)===claim.probeKey);
  if(!p || Date.now()>=claim.expires) return {id:claim.id,at:Date.now(),status:"待核实",detail:"原值守机的探针登记已变化或请求已到期。"};
  const result=await sampleService(p);
  return {id:claim.id,at:Date.now(),status:result.unknown?"待核实":result.ok?"恢复":"异常",detail:result.detail};
}

export function localStationOperator(db:DatabaseSync,now=Date.now()) {
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='incident_local_station'").get()) return;
  return db.prepare("SELECT actor FROM incident_local_station WHERE singleton=1 AND seen BETWEEN ? AND ?").get(now-30_000,now+2000)?.actor as string|undefined;
}
