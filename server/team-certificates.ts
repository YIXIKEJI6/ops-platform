import { isActiveIncident, type Project, type Resource, type Workspace } from "../src/domain/model.ts";
import type { LiveConfig } from "./config.ts";
import type { openStore } from "./db.ts";
import { domainName, inventoryKey } from "./domain-inventory.ts";
import { dispatchPeriodic, periodicTask } from "./operation-schedule.ts";
import { certificateRenewalDays, inWindow, jobAdapterReady, jobKey, reconcileExecutions, runJob, type Job } from "./operations.ts";
import { observe, Problem } from "./rules.ts";
import type { TeamIdentity } from "./team-identity.ts";

type Store = ReturnType<typeof openStore>;
type Renewal = Job & { domain: string };
const day = 86400000;
const notificationDays = 3;
export const certificateFailureRule = "证书续签失败";

export function certificateRecipient(project: Project, config: LiveConfig, identity: TeamIdentity, job: Job): Project {
  const owner = job.certificateOwner ?? project.owner;
  const login = identity.notificationTarget(owner,config.contacts[owner]?.userId,Date.now()).login;
  return {...project,owner:login ? "成员/"+login : owner};
}

export function memberCertificateJobs(config: LiveConfig): Renewal[] {
  return (config.jobs ?? []).filter((job): job is Renewal =>
    job.kind === "certificate" && job.managedBy === "member" && typeof job.domain === "string");
}

function certificateDomain(row: Resource) {
  const domain = (row.execution?.domain ?? row.code).toLowerCase();
  return row.module === "domains" && row.group === "证书续期" && domainName(domain) ? domain : undefined;
}

function enabled(state: Workspace, project: string, domain: string) {
  return state.certificateAutoRenew?.[inventoryKey(project,domain)] ?? true;
}

const configured = jobAdapterReady;

const renewTask = (job: Renewal) =>
  periodicTask("job",job.project,job.id,job.name,job.minutes * 60000,jobKey(job));

function scheduleNow(state: Workspace, job: Renewal, now: number) {
  const task = renewTask(job), clocks = state.operationClocks ??= {};
  if (clocks[task.key]) clocks[task.key].next = now;
  else clocks[task.key] = {period:task.period,next:now};
}

export function projectCertificateRenewals(state: Workspace, jobs: Renewal[], clocks: Workspace["operationClocks"], editable: (r: Resource, domain: string, owner?:string) => boolean) {
  const jobsByDomain = new Map(jobs.map(job=>[inventoryKey(job.project,job.domain.toLowerCase()),job]));
  const resources = new Map(state.resources.filter(r=>r.id.startsWith("job/")).map(r=>[r.id,{...r}]));
  const now = Date.now();
  for (const row of state.resources) {
    const domain = certificateDomain(row);
    if (!domain) continue;
    const job = jobsByDomain.get(inventoryKey(row.project,domain));
    const on = enabled(state,row.project,domain);
    const connected = !!job && configured(job);
    const receipt = job ? resources.get(jobKey(job)) : undefined;
    const evidence = receipt?.certificateEvidence;
    const renewDays = job ? certificateRenewalDays(job) : undefined;
    const observed = job && evidence?.at && evidence.expiresAt && (evidence.verified || evidence.expiresAt <= now) &&
      evidence.at >= now - Math.max(30, job.minutes * 3) * 60000
      ? evidence.expiresAt : undefined;
    if (observed && evidence?.at && renewDays !== undefined) {
      const remaining = observed - now;
      row.status = remaining <= 0 ? "已过期" : remaining <= renewDays * day ? "即将到期" : "未到期";
      row.tone = remaining <= 0 ? "bad" : remaining <= renewDays * day ? "warn" : "good";
      row.time = evidence.at;
    }
    const expired = observed ? observed<=now : row.status==="已过期";
    const queued = !!job && !!state.certificateRenewalRequests?.[jobKey(job)];
    const running = receipt?.status === "执行中";
    const allowed = editable(row,domain,job?.certificateOwner);
    const status = queued || running ? (running ? "续签中" : "续签已排队") :
      receipt?.execution?.held ? "续签结果待核对" : !job ? "签发通道未绑定" :
      !connected ? "执行器凭据待配置" : !on ? "手动续签" :
      receipt?.status === "正常" ? "等待续签窗口" : receipt?.status || "等待检查";
    const nextCheckAt = job && connected ? clocks?.[renewTask(job).key]?.next : undefined;
    const windowOpensAt = observed && on && renewDays !== undefined ? observed - renewDays * day : undefined;
    row.certificateRenewal = {domain,enabled:on,connected,editable:allowed,status,renewDays,nextCheckAt,
      ...(windowOpensAt && windowOpensAt > now ? {windowOpensAt} : {}),
      ...(observed ? {expiresAt:observed} : {}),
      ...(evidence?.failureAt ? {failureAt:evidence.failureAt} : {}),
      ...(evidence?.failureReason ? {failureReason:evidence.failureReason} : {}),
      ...(expired && allowed && connected && !queued && !running && !receipt?.execution?.held ? {canRenew:true} : {})};
  }
  // 有对应的入口证书时，执行记录从入口详情和巡检记录访问。
  const discovered = new Set(state.resources.filter(r=>!r.id.startsWith("job/") && r.certificateRenewal)
    .map(r=>inventoryKey(r.project,r.certificateRenewal!.domain)));
  state.resources = state.resources.filter(r=>!r.id.startsWith("job/") || !r.certificateRenewal ||
    !discovered.has(inventoryKey(r.project,r.certificateRenewal.domain)));
}

export function setCertificateRenewal(state: Workspace, config: LiveConfig, row: Resource, value: boolean, now: number) {
  const domain = row.certificateRenewal?.domain ?? certificateDomain(row);
  if (!domain) return;
  const job = memberCertificateJobs(config).find(j=>j.project===row.project && j.domain.toLowerCase()===domain);
  const previous = enabled(state,row.project,domain);
  (state.certificateAutoRenew ??= {})[inventoryKey(row.project,domain)] = value;
  if (value && !previous && job) scheduleNow(state,job,now);
  return {domain,message:value
    ? job && configured(job) ? "已开启自动续签，到期前 " + certificateRenewalDays(job) + " 天开始尝试。" : "已保存自动续签偏好，签发通道尚未绑定。"
    : "已切换为手动续签。"};
}

export function requestCertificateRenewal(state: Workspace, config: LiveConfig, row: Resource, actor: string, now: number) {
  if (!row.certificateRenewal?.canRenew) throw new Problem("当前证书未过期、签发通道不可用或续签正在处理。",409);
  const job = memberCertificateJobs(config).find(j=>j.project===row.project && j.domain.toLowerCase()===row.certificateRenewal!.domain);
  if (!job || !configured(job)) throw new Problem("该证书尚未接入可用的签发通道。",409);
  const key = jobKey(job);
  (state.certificateRenewalRequests ??= {})[key] = {actor,at:now};
  scheduleNow(state,job,now);
  return "已提交一键续签，将核对入口并尝试签发和部署。";
}

function recordRenewalAlert(store: Store, config: LiveConfig, job: Renewal, project: Project) {
  const now = Date.now(), key = jobKey(job);
  const state = store.load("live"), receipt = state.resources.find(r=>r.id===key);
  const evidence = receipt?.certificateEvidence;
  const active = state.incidents.find(a=>a.project===job.project && a.target===job.id && a.rule===certificateFailureRule && isActiveIncident(a));
  const failed = !!evidence?.failureAt && !!evidence.expiresAt && evidence.expiresAt-now <= notificationDays*day &&
    enabled(state,job.project,job.domain.toLowerCase());
  const recovered = !!active && !!evidence?.verified && !!evidence.at && evidence.at>active.last &&
    !!evidence.expiresAt && evidence.expiresAt-now>certificateRenewalDays(job)*day;
  if ((!failed || active) && !recovered) return;
  store.change("live",s=>{
    const id = observe(s,"live",project,{eventId:key+"/renewal/"+(recovered ? evidence!.at : evidence!.failureAt),
      project:job.project,target:job.id,rule:certificateFailureRule,title:job.domain+" · 证书续签失败",level:"关键",
      status:recovered ? "恢复" : "异常",observedAt:now,source:"证书签发与入口复查",
      detail:recovered ? "入口已验证新证书有效。" : "证书距到期剩余 3 天以内或已过期，系统会继续尝试。"+(evidence?.failureReason ?? ""),
    },{key:config.keyMinutes,urgent:config.urgentMinutes,memberWecom:true,channels:{key:["企业微信"],urgent:["企业微信"]}},now).id;
    const record = s.resources.find(r=>r.id===key);
    if (record && id) record.alertId=id;
  });
}

export async function runCertificateRenewals(store: Store, config: LiveConfig, closing: () => boolean,
  recipient: (project: Project, job: Job) => Project = project=>project) {
  const projects = new Set(config.projects.map(project=>project.id));
  const jobs = memberCertificateJobs(config).filter(job=>projects.has(job.project) && configured(job));
  if (!jobs.length) return;
  await reconcileExecutions(store,{...config,jobs});
  for (const job of jobs) {
    if (closing()) break;
    const key = jobKey(job), domain = job.domain.toLowerCase();
    const snapshot = store.load("live"), manual = snapshot.certificateRenewalRequests?.[key];
    const canWrite = (state: Workspace) => !closing() && (manual
      ? state.certificateRenewalRequests?.[key]?.at===manual.at
      : inWindow(job,Date.now()) && enabled(state,job.project,domain));
    await dispatchPeriodic(store,snapshot,renewTask(job),async claim=>{
      const on = canWrite(store.load("live"));
      const ready = {...job,automatic:on,...(manual && {renewDays:0})};
      const receipt = () => store.load("live").resources.find(r=>r.id===key)?.execution;
      const previous = receipt();
      const actor = manual?.actor ?? "证书续签调度器";
      try {
        let result = await runJob(store,config,ready,on ? "auto" : "inspect",actor,
          undefined,false,claim,undefined,canWrite);
        // 签发后继续已验证的部署步骤，剩余入口由原计划处理。
        let next = receipt(), attempt = previous?.attempt;
        for (let step=0; on && step<8 && next?.attempt && next.attempt!==attempt &&
            !next.held && next.lastStep==="deploy" && canWrite(store.load("live")); step++) {
          attempt = next.attempt;
          result = await runJob(store,config,ready,"auto",actor,undefined,false,undefined,undefined,canWrite);
          next = receipt();
        }
        return result;
      } finally {
        if (manual) store.change("live",s=>{
          if (s.certificateRenewalRequests?.[key]?.at===manual.at) delete s.certificateRenewalRequests[key];
        });
      }
    });
    recordRenewalAlert(store,config,job,recipient(config.projects.find(p=>p.id===job.project)!,job));
  }
}
