import { incidentPersonName, type Incident, type Project, type Snapshot, type Station, type Workspace } from "../src/domain/model.ts";
import { authority, demand, visibleData } from "./access.ts";
import type { LiveConfig } from "./config.ts";
import { projectDockerServices } from "./docker-services.ts";
import { inventoryKey } from "./domain-inventory.ts";
import { type Job } from "./operations.ts";
import { attachIncidentGuides, reviewProbeEvidence } from "./incident-guide.ts";
import { monitoringView } from "./monitoring.ts";
import { billingProject } from "./monitoring-cloud.ts";
import { projectRiskRows } from "./risk-scopes.ts";
import { accept, audit, closeIncident, Problem, resumeIncidentAlerts, reviewIncident, verify } from "./rules.ts";
import { requestRecheck } from "./member-rechecks.ts";
import { canNotifyRisk } from "./risk-scopes.ts";
import { canNotifyMonitoring } from "./monitoring.ts";
import { actorOf, TeamMembers, type TeamMember } from "./team-members.ts";
import { prepareHostDirectory, teamSshDiskRule } from "./team-host-directory.ts";
import { projectTaskReceipts } from "./task-receipts.ts";
import { certificateRenewalState, memberCertificateJobs, projectCertificateRenewals, requestCertificateBatch, requestCertificateRenewal, setCertificateRenewal } from "./team-certificates.ts";

export function teamProjects(s: Workspace, original: LiveConfig, additional: Project[]) {
  const published = original.projects.filter(p => authority(s, original, original.operator, p.id, p.id, "view"));
  const defaultId = "team-monitoring";
  if (!original.projects.some(p => p.id === defaultId) && !additional.some(p => p.id === defaultId) &&
      (!published.length || s.resources.some(r => r.project === defaultId) || s.incidents.some(a => a.project === defaultId))) {
    published.push({id:defaultId,name:"团队监控",owner:"团队值守",backup:""});
  }
  return [...published, ...additional];
}
export function teamScope(s: Workspace, original: LiveConfig, members: TeamMembers, member: TeamMember, additional=members.projects()) {
  if (!members.member(member.login)) throw new Problem("成员已停用。", 403);
  const projects = teamProjects(s,original,additional), actor = actorOf(member);
  const grants: NonNullable<LiveConfig["roleGrants"]> = [];
  for (const p of projects) {
    const ops = ["view","operate","audit"];
    if (authority(s, original, original.operator, p.id, p.id, "cost")) ops.push("cost");
    for (const operation of ops) grants.push({member:actor, project:p.id, target:p.id, operation});
  }
  const config: LiveConfig = {...original, projects, operator:actor, administrators:[], readers:[], auditProjects:[], costReaders:[],
    billingAlertProject:billingProject(original)?.id ?? "", keyMinutes:original.keyMinutes || 10, urgentMinutes:original.urgentMinutes || 5,
    contacts:{...original.contacts,[actor]:{}}, roleGrants:grants};
  const need = (project: string, op: "view" | "operate", target = project): Project => {
    const p = projects.find(p => p.id === project);
    if (!p) throw new Problem("此监控账号下没有该项目。", 404);
    demand(s, config, project, target, op);
    return p;
  };
  return {config, projects, actor, need};
}
export function includeArchivedHistory(config:LiveConfig,archived:Project[]) {
  for (const p of archived) {
    config.projects.push({...p,owner:"",backup:""});
    for (const operation of ["view","audit"])
      config.roleGrants!.push({member:config.operator,project:p.id,target:p.id,operation});
  }
}
export function mayRequestCertificate(s: Workspace, original: LiveConfig, members: TeamMembers, actor: string, job: Job) {
  const member = actor.startsWith("成员/") ? members.member(actor.slice(3)) : undefined;
  if (!member) return false;
  const {config} = teamScope(s,original,members,member);
  const project = config.projects.find(p => p.id === job.project);
  return !!project && !!authority(s,config,actor,job.project,job.id,"operate") &&
    (!!member.admin || (job.certificateOwner ?? project.owner) === actor);
}
export function memberCanRecheck(s:Workspace, c:LiveConfig, members:TeamMembers, a:Incident, actor:string) {
  const member=actor.startsWith("成员/") && members.member(actor.slice(3));
  if(!member) return false;
  const {config}=teamScope(s,c,members,member);
  return !!authority(s,config,actor,a.project,a.target,"view") && !!authority(s,config,actor,a.project,a.target,"operate");
}

function handoffTarget(s:Workspace,c:LiveConfig,members:TeamMembers,a:Incident,actor:string,localOperator?:string) {
  if(a.status!=="处理中" || a.assignee!==actor) return;
  for(const target of [a.owner,a.backup]) {
    if(target!==actor && target.startsWith("成员/") && memberCanRecheck(s,c,members,a,target))
      return {kind:"member" as const,target};
  }
  if(localOperator && localOperator===c.operator && localOperator!==actor && [a.owner,a.backup].includes(localOperator) &&
    authority(s,c,localOperator,a.project,a.target,"operate") && authority(s,c,localOperator,a.project,a.target,"view") &&
    canNotifyRisk(s,c,a,localOperator) && canNotifyMonitoring(s,c,a,localOperator)) return {kind:"station" as const,target:localOperator};
  return {kind:"queue" as const,target:""};
}
export function teamSnapshot(s: Workspace, original: LiveConfig, members: TeamMembers, member: TeamMember, station: Partial<Station> = {}, additional=members.projects(), archived:Project[]=[], localOperator?:string): Snapshot {
  const {config} = teamScope(s,original,members,member,additional);
  const certificateState = certificateRenewalState(s);
  const recentCertificateBatches = s.certificateBatches?.[config.operator]?.map(batch => ({...batch,
    items:batch.items.filter(item => authority(s,config,config.operator,item.project,item.target,"view")),
  })).filter(batch => batch.items.length);
  const jobs = memberCertificateJobs(config);
  const canViewJob = (job: typeof jobs[number]) => authority(s, config, config.operator, job.project, job.id, "view");
  const certificateJobs = jobs.filter(canViewJob);
  const lockedCertificates = new Set(jobs.filter(job => !canViewJob(job) ||
    !authority(s, config, config.operator, job.project, job.id, "operate"))
    .map(job => inventoryKey(job.project, job.domain.toLowerCase())));
  const monitoring = monitoringView(s, config);
  monitoring.targets = [];
  for (const rule of monitoring.rules) rule.editable = false;
  projectRiskRows(s, config);
  projectDockerServices(s, config, Date.now());
  projectTaskReceipts(s, config, () => false);
  // 已删除的团队项目仍可查阅历史，不进入接入表单和项目统计。
  includeArchivedHistory(config,archived);
  const handoffs=new Map(s.incidents.filter(a=>a.assignee===config.operator).map(a=>
    [a.id,handoffTarget(s,original,members,a,config.operator,localOperator)]));
  visibleData(s, config);
  attachIncidentGuides(s, config);
  for (const a of s.incidents) {
    a.memberCanHandle = a.canOperate;
    delete a.personalCardPreview;
    if (a.guide) {
      const handoff=handoffs.get(a.id);
      a.handoffTo=handoff?.target;
      a.handoffKind=handoff?.kind;
      if (a.memberRecheck && ["等待值守机","值守机已领取"].includes(a.memberRecheck.status) && a.memberRecheck.expires<=Date.now())
        a.memberRecheck.status="结果未知";
      delete a.guide.manualCertificate;
      delete a.guide.certificateJob;
    }
    for (const n of a.notices) { delete n.pendingCard; delete n.providerId; }
  }
  const ids = new Set(s.projects.map(p => p.id));
  s.resources = s.resources.filter(r => r.module !== "access" && ids.has(r.project));
  projectCertificateRenewals(s,certificateJobs,certificateState,config,(r,domain,owner)=>{
    const project = config.projects.find(p=>p.id===r.project);
    return !lockedCertificates.has(inventoryKey(r.project, domain)) && !!authority(s,config,config.operator,r.project,r.code,"operate") &&
      (!!member.admin || (owner ?? project?.owner)===config.operator);
  });
  prepareHostDirectory(s.resources, config.sshMonitors);
  for (const r of s.resources) {
    delete r.action; delete r.execution; delete r.application; delete r.grant;
    delete r.memberCanRemoveHost;
    if (r.teamHost) {
      r.memberCanRemoveHost = (!!member.admin || r.owner===config.operator) &&
        !!authority(s,config,config.operator,r.project,r.code,"operate");
      const rule = teamSshDiskRule(r,r.memberCanRemoveHost);
      if (rule) monitoring.rules.push(rule);
      delete r.teamHost;
    }
  }
  const archivedProjectNames=Object.fromEntries(archived.map(p=>[p.id,p.name]));
  if (archived.length) s.projects=s.projects.filter(p=>!Object.hasOwn(archivedProjectNames,p.id));
  const {projects,resources,incidents,runs,series,updated,lastScheduled,sequence,policy,auditPolicy} = s;
  const stationView = !!original.projects.length && original.projects.every(p => ids.has(p.id));
  return {mode:"live", monitoring, data:{projects,resources,incidents,runs,series,updated,lastScheduled,sequence,policy,auditPolicy},
    station:{team:true,archivedProjectNames,operator:config.operator,configDir:"值守机",administratorsView:false,ecs:station.ecs ?? "等待值守状态",
      ...(recentCertificateBatches?.length ? {recentCertificateBatches} : {}),
      since:station.since ?? 0, worker:station.worker ?? 0, cloudWorker:station.cloudWorker, wecom:station.wecom ?? "待核对",phone:station.phone ?? "待核对",
      codex:"成员入口",codexVersion:"",routes:config.routes.filter(r => ids.has(r.project)).length,
      keyMinutes:config.keyMinutes,urgentMinutes:config.urgentMinutes,nextRun:0,accountBound:!!config.accountId,
      watch:stationView ? station.watch : undefined,verification:stationView ? station.verification : undefined,
      jobs:config.jobs?.filter(j => ids.has(j.project)).length ?? 0,probes:config.probes?.filter(p => ids.has(p.project)).length ?? 0}};
}
export function teamAction(s: Workspace, original: LiveConfig, members: TeamMembers, member: TeamMember, input: Record<string,unknown>, additional=members.projects(),localOperator?:string, labelHandoff?:(incident:Incident)=>void) {
  const scope = teamScope(s,original,members,member,additional), {actor,config} = scope;
  if (input.mode !== "live") throw new Problem("成员工作台使用真实数据。",400);
  const now = Date.now();
  if (input.action === "certificateBatchRenew") {
    const rows = teamSnapshot(structuredClone(s),original,members,member,{},additional).data.resources;
    return requestCertificateBatch(s,original,rows,input,actor,now);
  }
  if (input.action === "certificateAutoRenew" || input.action === "certificateRenewNow" || input.action === "certificateChannelCheck") {
    if (typeof input.id!=="string" || input.id.length>1200 || typeof input.project!=="string")
      throw new Problem("证书续签设置无效。",400);
    const row = teamSnapshot(structuredClone(s),original,members,member,{},additional).data.resources
      .find(r=>r.id===input.id && r.project===input.project && r.certificateRenewal);
    if (!row) throw new Problem("证书记录已更新，请刷新后重试。",404);
    if (!row.certificateRenewal?.editable) throw new Problem("请由项目负责人或值守管理员操作。",403);
    if (input.action !== "certificateAutoRenew") {
      const check = input.action === "certificateChannelCheck";
      const message = requestCertificateRenewal(s,original,row,actor,now,check ? "check" : "manual");
      audit(s,row.project,check ? "核对证书签发通道" : "立即续签证书",row.id,actor,row.certificateRenewal.domain+" · "+message,"成员工作台",now);
      return message;
    }
    if (typeof input.enabled!=="boolean") throw new Problem("证书续签设置无效。",400);
    const saved = setCertificateRenewal(s,original,row,input.enabled,now);
    if (!saved) throw new Problem("缺少证书域名。",400);
    audit(s,row.project,"设置证书自动续签",row.id,actor,saved.domain+" · "+saved.message,"成员工作台",now);
    return saved.message;
  }
  if (input.action === "recordRead") {
    const r = s.resources.find(r => r.id === input.id);
    if (!r) throw new Problem("记录不可见。",404);
    scope.need(r.project,"view",r.code);
    if (r.module === "audit" || r.module === "costs") demand(s,config,r.project,r.project,r.module === "audit" ? "audit" : "cost");
    else if (r.group !== "项目交接") throw new Problem("该记录无需登记查阅。");
    audit(s,r.project,"查阅项目记录",r.id,actor,r.name,"成员会话",now);
    return "已登记查阅";
  }
  const a = s.incidents.find(i => i.id === input.id);
  if (!a) throw new Problem("记录不可见。",404);
  scope.need(a.project,"operate",a.target);
  const projected = teamSnapshot(structuredClone(s), original, members, member,{},additional,[],localOperator);
  const item = projected.data.incidents.find(i => i.id === a.id);
  if (!item?.memberCanHandle) throw new Problem("没有该告警的处置权限。",403);
  const source = "团队监控 · 已登录成员";
  switch (input.action) {
    case "recheckIncident":
      return requestRecheck(s,a,config,actor,input,item.guide!.reviewRevision,now);
    case "handoffIncident": {
      const recipient=handoffTarget(s,original,members,a,actor,localOperator);
      if(!recipient || input.target!==recipient.target || input.revision!==item.guide!.reviewRevision)
        throw new Problem("接手人、处置授权或告警状态已变化，请刷新后核对。",409);
      a.assignee=recipient.target;
      if(recipient.kind==="queue") {
        a.status="待接手";a.awaitingDispatch=false;
        a.deadline=now+(a.ackWindowMinutes ?? (a.level==="紧急"?config.urgentMinutes:config.keyMinutes))*60_000;
      }
      if(a.memberRecheck && ["等待值守机","值守机已领取"].includes(a.memberRecheck.status))
        a.memberRecheck.status="已取消";
      labelHandoff?.(item);
      const from=incidentPersonName(item,actor);
      const note=recipient.kind==="queue" ? from+" 已将原单交回待接手队列。" :
        from+" 已将原单转交给 "+incidentPersonName(item,recipient.target)+" 继续处理。";
      const title=recipient.kind==="queue" ? "交回待接手" : "转交值守人";
      a.history.push({at:now,title,detail:note});
      audit(s,a.project,title,a.id,actor,note,"成员工作台",now);
      return note;
    }
    case "claim":
      accept(s,a,actor,now,source,true);
      return "已接手告警";
    case "reviewIncident":
      return reviewIncident(s,a,actor,source,now,input.outcome,input.note,input.revision,item.guide!.reviewRevision,reviewProbeEvidence(s,a,config),true);
    case "closeIncident":
      return closeIncident(s,a,actor,source,now,input.note,input.revision,item.guide!.reviewRevision,true);
    case "verify":
      if (a.status !== "处理中" || a.assignee !== actor) throw new Problem("请由当前接手人复核。",409);
      return verify(s,a,actor,now);
    case "resumeIncidentAlerts":
      if (!a.review || input.reviewedAt !== a.review.at) throw new Problem("核实记录已更新。",409);
      return resumeIncidentAlerts(s,a,actor,"项目成员重新启用告警。",now);
    default: throw new Problem("此动作不属于成员工作台。",403);
  }
}
