import type { Resource } from "../src/domain/model.ts";
import { hostObservation, isEcsRecord, managedHostEntries } from "../src/domain/host-observation.ts";
import { memberSshDiskRuleName, monitorMetricKey, type MonitorPreflight, type MonitorRuleView } from "../src/domain/monitoring.ts";
import type { LiveConfig } from "./config.ts";
import { authorizedLine } from "./team-hosts.ts";
import { sshMessages } from "./team-password-host.ts";

// 调用方已限定账号和成员权限。只在同项目的可信 SSH 端点唯一对应 ECS 实例时关联来源。
export function prepareHostDirectory(resources:Resource[], monitors:LiveConfig["sshMonitors"], now=Date.now()) {
  const ecsIds=new Set(resources.filter(isEcsRecord).map(r=>r.id));
  const endpoints=new Map<string,string|null>();
  const endpoint=(project:string,host:string,port:number)=>JSON.stringify([project,host,port]);
  for (const m of monitors ?? []) {
    const id="ecs/"+m.project+"/"+m.instanceId;
    if (!ecsIds.has(id)) continue;
    const key=endpoint(m.project,m.host,m.port);
    if (!endpoints.has(key)) endpoints.set(key,id);
    else if (endpoints.get(key)!==id) endpoints.set(key,null);
  }
  for (const r of resources) {
    const h=r.teamHost;
    if (h) {
      delete r.hostAliasOf;
      const alias=h.verified && endpoints.get(endpoint(r.project,h.address,h.port));
      if (alias) r.hostAliasOf=alias;
      r.sshMonitor={seconds:h.intervalSeconds ?? 120,status:h.enabled ? r.status==="采集中" ? "采集中" : "采集中断" : "已停用",
        lastRead:h.lastRead,reads:h.reads,sessionAt:h.since,changedAt:r.time,detail:r.status};
    }
    if (r.sshMonitor?.status==="采集中" && !hostObservation(r,now).active) {
      r.status="读数已过期";
      r.tone="warn";
    }
  }
}

export function teamSshDiskRule(r:Resource, canMaintain:boolean, now=Date.now()):MonitorRuleView|undefined {
  const host=r.teamHost;
  if (!host?.diskLimit) return;
  const source="成员 SSH 只读采集";
  const point=r.sshSnapshot?.samples.at(-1);
  const state:MonitorPreflight["state"] = !host.verified || !point ? "pending" :
    host.enabled && !hostObservation(r,now).active ? "interrupted" : "ready";
  const detail = state==="pending" ? "等待主机首次通过 SSH 采集。" :
    state==="interrupted" ? "当前没有有效系统盘读数，请核对主机采集状态。" :
    host.enabled ? "按主机接入时设置的阈值检查系统盘。" : "主机采集已停用。";
  const latest=point && {at:point.at,value:point.disk,unit:"%"};
  return {
    id:"member-ssh:"+monitorMetricKey(r.project,r.id,"disk"),project:r.project,target:r.code,targetName:r.name,
    name:memberSshDiskRuleName,metric:"disk",comparison:"gte",threshold:host.diskLimit,unit:"%",
    duration:0,recoverDuration:0,notifyRecovery:false,level:"关键",levelMode:"manual",owner:r.owner,backup:"",
    enabled:host.enabled,editable:false,memberSsh:{hostId:r.id,canMaintain},
    version:"registration",savedAt:host.since ?? r.time,source,latest,
    preflight:{state,source,detail,lastValidAt:host.lastRead,latest,checks:[]},
  };
}

export function memberHostCards(resources:Resource[],canMaintain:(r:Resource)=>boolean) {
  function card(r:Resource) {
    const h=r.teamHost,last=r.sshSnapshot?.samples.at(-1);
    const summary={id:r.id,name:r.name,project:r.project,group:r.group,status:r.status,
      lastRead:h?.lastRead ?? r.sshMonitor?.lastRead ?? r.sshSnapshot?.at,
      sample:last && [last.cpu,last.mem,last.disk].every(Number.isFinite) ? {cpu:last.cpu,mem:last.mem,disk:last.disk} : undefined};
    if (!h) return {...summary,status:r.status==="读数已过期" ? r.status : r.sshMonitor?.status ?? r.status};
    return {...summary,address:h.address,port:h.port,user:h.user,enabled:h.enabled,diskLimit:h.diskLimit,canMaintain:canMaintain(r),
      authMode:h.authMode ?? "publickey",issue:h.issue,detail:h.issue && sshMessages[h.issue],keyLine:canMaintain(r) ? authorizedLine(h) : undefined};
  }
  return managedHostEntries(resources).map(({primary,records})=>{
    const registrations=records.filter(r=>r.teamHost);
    const main=primary.teamHost ? primary : registrations.reduce<Resource|undefined>((a,b)=>
      !a || (b.teamHost?.lastRead ?? 0)>(a.teamHost?.lastRead ?? 0) ? b : a,undefined) ?? primary;
    const ecs=records.find(isEcsRecord);
    const registration=card(main), newest=main===primary ? registration : card(primary);
    return {...registration,lastRead:newest.lastRead,sample:newest.sample,readingId:primary.id,readingGroup:primary.group,
      ecsId:ecs?.id!==main.id ? ecs?.id : undefined,
      otherRegistrations:registrations.filter(r=>r.id!==main.id).map(card)};
  });
}
