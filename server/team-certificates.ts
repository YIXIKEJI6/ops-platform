import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { isManagedHost } from "../src/domain/host-observation.ts";
import { certificateExpiryAt, certificateRecordMatches, observedCertificateValidity } from "../src/domain/certificate-scope.ts";
import { isActiveIncident, type CertificateBatchSubmission, type CertificateEndpointEvidence, type CertificateListFilter, type CertificateRenewalResult, type CertificateRequestKind, type CertificateRunStep, type Project, type Resource, type Run, type Workspace } from "../src/domain/model.ts";
import type { LiveConfig } from "./config.ts";
import type { openStore } from "./db.ts";
import { domainName, inventoryKey } from "./domain-inventory.ts";
import { hostAddresses } from "./incident-location.ts";
import { dispatchPeriodic, periodicTask, storeOutcome } from "./operation-schedule.ts";
import { certificateRenewalDays, inWindow, isCertificateDnsFailure, jobAdapterReady, jobKey, reconcileExecutions, runJob, type Job } from "./operations.ts";
import { audit, observe, Problem } from "./rules.ts";
import type { TeamIdentity } from "./team-identity.ts";

type Store = ReturnType<typeof openStore>;
type Renewal = Job & { domain: string };
const day = 86400000;
const notificationDays = 3;
export const certificateFailureRule = "证书续签失败";

export function certificateRecipient(project: Project, config: LiveConfig, identity: TeamIdentity, job: Job): Project {
  function memberActor(person: string) {
    const login = identity.notificationTarget(person,config.contacts[person]?.userId,Date.now()).login;
    return login ? "成员/"+login : person;
  }
  const owner = memberActor(job.certificateOwner ?? project.owner);
  const backup = project.backup && memberActor(project.backup);
  return {...project,owner,backup:backup === owner ? "" : backup};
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

function conflictingRegistrations(jobs: Renewal[]) {
  const groups = new Map<string, string[]>(), conflicts = new Set<string>();
  for (const j of jobs) {
    const identity = JSON.stringify([j.certificateSsh?.host ?? j.endpoint, j.domain.toLowerCase()]);
    const peers = groups.get(identity) ?? [];
    peers.push(jobKey(j));
    groups.set(identity, peers);
  }
  for (const group of groups.values()) if (group.length > 1) for (const key of group) conflicts.add(key);
  return conflicts;
}

const renewTask = (job: Renewal) =>
  periodicTask("job",job.project,job.id,job.name,job.minutes * 60000,jobKey(job));

function scheduleNow(state: Workspace, job: Renewal, now: number) {
  const task = renewTask(job), clocks = state.operationClocks ??= {};
  if (clocks[task.key]) clocks[task.key].next = now;
  else clocks[task.key] = {period:task.period,next:now};
}

export function certificateRenewalState(state: Workspace) {
  return {
    receipts: new Map(state.resources.filter(r => r.module === "domains" && r.group === "证书续期" && r.id.startsWith("job/"))
      .map(r => [r.id, {...r, certificateEvidence: r.certificateEvidence && {...r.certificateEvidence}}])),
    preferences: state.certificateAutoRenew,
    requests: state.certificateRenewalRequests,
    results: state.certificateRenewalResults,
    clocks: state.operationClocks,
    executing: new Set(state.executing?.map(t => t.lock)),
  };
}

const observedSource = (r: Resource) => !!r.sshInventoryHost ||
  r.fields.some(([key]) => ["采集来源", "来源主机", "TLS 信任校验", "本机 TLS 核对", "SSH 主机"].includes(key));

export function projectCertificateRenewals(state: Workspace, jobs: Renewal[], saved: ReturnType<typeof certificateRenewalState>,
  config: LiveConfig, editable: (r: Resource, domain: string, owner?:string) => boolean) {
  const jobsByDomain = new Map(jobs.map(job=>[inventoryKey(job.project,job.domain.toLowerCase()),job]));
  const conflicts = conflictingRegistrations(memberCertificateJobs(config));
  const rowsByDomain = new Map<string, Resource[]>();
  const hosts = state.resources.filter(isManagedHost).map(row => ({row, addresses:hostAddresses([row],config.sshMonitors)}));
  for (const row of state.resources) {
    const domain = certificateDomain(row);
    if (!domain) continue;
    const key = inventoryKey(row.project, domain), list = rowsByDomain.get(key) ?? [];
    list.push(row);
    rowsByDomain.set(key, list);
  }
  const selections = new Map<string, Resource>();
  const hidden = new Set<Resource>();
  for (const [key, job] of jobsByDomain) {
    const rows = rowsByDomain.get(key) ?? [];
    const registered = rows.find(row => row.id === jobKey(job));
    // 兼容旧台账的手工登记行。探测结果和证书文件观测始终保留各自的身份。
    let primary = rows.find(row => !row.id.startsWith("job/") && !observedSource(row)) ?? registered;
    if (!primary) {
      primary = {id:jobKey(job), project:job.project, name:job.domain, code:job.domain, module:"domains",
        group:"证书续期", status:"待核对", owner:job.certificateOwner ?? config.projects.find(p => p.id === job.project)?.owner ?? "",
        tone:"muted", time:0, fields:[]};
      rows.push(primary);
      state.resources.push(primary);
      rowsByDomain.set(key,rows);
    }
    if (registered && registered !== primary) hidden.add(registered);
    selections.set(key,primary);
  }
  const now = Date.now();
  for (const [key, rows] of rowsByDomain) for (const row of rows) {
    if (hidden.has(row)) continue;
    const primary = selections.get(key), job = jobsByDomain.get(key), domain = job?.domain.toLowerCase() ?? certificateDomain(row)!;
    const on = saved.preferences?.[key] ?? true;
    const sameProject = hosts.filter(host => host.row.project === row.project);
    const hostLabel = (ip: string) => {
      const names = [...new Set(sameProject.filter(host => host.addresses.some(a => a.ip === ip))
        .map(host => host.row.name || host.row.code))];
      return names.length === 1 ? names[0] : undefined;
    };
    if (!job || row !== primary) {
      if (row.sshInventoryHost) {
        const expiresAt = certificateExpiryAt(row);
        if (expiresAt !== undefined) Object.assign(row, observedCertificateValidity(expiresAt, now));
      }
      const reference = row.sshInventoryHost ?? row.fields.find(([label]) => label === "来源主机")?.[1];
      const host = sameProject.find(({row:r}) => reference === r.id || reference === r.code || reference === r.name);
      const server = host && [host.row.name || host.row.code, ...host.addresses.map(a => a.label + " " + a.ip)].join(" · ");
      if (!job && row.id.startsWith("job/") && row.execution && !memberCertificateJobs(config).some(task => jobKey(task) === row.id)) {
        row.certificateRenewal = {domain,enabled:false,connected:false,editable:false,state:"readonly",
          status:"值守治理任务",reason:"查看本记录中的值守机治理操作与执行回执。"};
        continue;
      }
      row.certificateRenewal = {domain,enabled:on,connected:false,editable:!job && editable(row,domain),server,
        state:job ? "observed" : "unbound", status:job ? "入口或站点观测" : "签发通道未绑定",
        reason:job ? "此行保留各自的证书与入口证据。续签范围以同项目签发任务的登记入口为准。"
          : row.sshInventoryHost ? "当前项目通过 SSH 只读采集站点配置证书，尚未登记该域名的签发和部署通道。"
          : "当前项目已有证书观测，尚未登记该域名的签发和部署通道。",
        ...(primary ? {linkedRegistration:primary.id} : {})};
      continue;
    }
    const id = jobKey(job), receipt = saved.receipts.get(id), evidence = receipt?.certificateEvidence;
    const connected = configured(job) && !conflicts.has(id), allowed = editable(row,domain,job.certificateOwner);
    const renewDays = certificateRenewalDays(job), clock = saved.clocks?.[renewTask(job).key];
    const checked = evidence?.at && evidence.expiresAt && receipt?.status !== "待核查" &&
      (evidence.verified || evidence.expiresAt <= now) &&
      evidence.at >= now - Math.max(30, job.minutes * 3) * 60000;
    const observed = checked ? evidence.expiresAt : undefined;
    if (observed) {
      const remaining = observed - now;
      row.status = remaining <= 0 ? "已过期" : remaining <= renewDays * day ? "即将到期" : "未到期";
      row.tone = remaining <= 0 ? "bad" : remaining <= renewDays * day ? "warn" : "good";
      row.time = evidence!.at!;
    }
    const queued = !!saved.requests?.[id];
    const running = receipt?.status === "执行中" || saved.executing.has(id) || !!clock?.active && clock.active.until > now;
    const windowOpensAt = observed ? observed - renewDays * day : undefined;
    const legacyEntryStatus = receipt?.status === "正常" && evidence?.verified && windowOpensAt && windowOpensAt > now
      ? "当前证书有效" : receipt?.status === "待签发" ? "等待签发目标" : receipt?.status === "待核查" ? "入口证据待核对" : undefined;
    if (legacyEntryStatus) row.fields = row.fields.map(([label,value]) =>
      [label,label.startsWith("入口 ") && value === "当前证书待更新" ? legacyEntryStatus : value]);
    const presentation = !connected ? ["unavailable", conflicts.has(id) ? "同一签发通道与域名存在重复登记，请核对实际管理归属。"
        : job.configurationIssue || "执行器凭据或受控签发通道待配置。"] as const :
      receipt?.execution?.held && receipt.status !== "执行中" ? ["held", "原执行结果待核对，核对完成前保留原编号。"] as const :
      running || queued ? ["busy", running ? "已开始核对，等待签发或入口回执。" : "请求已排队，等待执行器。"] as const :
      windowOpensAt && windowOpensAt > now ? ["healthy", "已核对的证书有效期充足，无需续签。"] as const :
      !allowed ? ["readonly", "续签操作由项目负责人或值守管理员执行。"] as const :
      observed ? ["due", observed <= now ? "登记入口证书已过期，签发前会重新核对入口与域名验证条件。"
        : "已进入续签窗口，签发前会重新核对入口与域名验证条件。"] as const :
      ["check", "待取得当前入口的有效证据。检查后只提交已到续签窗口的证书。"] as const;
    const status = running ? "续签处理中" : queued ? "续签已排队" :
      receipt?.execution?.held ? "续签结果待核对" : connected ?
        !on ? "手动续签" : receipt?.status === "正常" ? "等待续签窗口" : receipt?.status || "等待检查" :
        "签发通道待核对";
    const issuer = job.certificateSsh?.host ?? new URL(job.endpoint!).hostname;
    const issuerLabel = isIP(issuer) ? hostLabel(issuer) : undefined;
    const server = [issuerLabel ?? (job.certificateSsh ? "SSH 签发执行器" : "HTTPS 签发执行器"), issuer].join(" · ");
    const endpoints = (evidence?.endpoints ?? evidence?.bindings?.map(b => ({...b, verified:!!evidence.verified})))
      ?.map(b => ({...b, name:b.ip && hostLabel(b.ip) ? b.name + " · " + hostLabel(b.ip) : b.name}));
    const results = saved.results?.[id];
    row.certificateRenewal = {domain, enabled:on, connected, editable:allowed, status, registration:id,
      state:presentation[0], reason:presentation[1], server, endpoints, requested:results?.requested, automatic:results?.automatic,
      renewDays, nextCheckAt:connected ? clock?.next : undefined,
      ...(windowOpensAt && windowOpensAt > now ? {windowOpensAt} : {}),
      ...(observed ? {expiresAt:observed} : {}),
      ...(evidence?.failureAt ? {failureAt:evidence.failureAt} : {}),
      ...(evidence?.failureReason ? {failureReason:evidence.failureReason} : {}),
      ...(isCertificateDnsFailure(evidence?.failureReason) ? {failureKind:"dns"} : {}),
      ...(allowed && ["healthy","due","check"].includes(presentation[0]) ? {canCheck:true} : {}),
      ...(allowed && ["due","check"].includes(presentation[0]) ? {canRenew:true} : {})};
  }
  if (hidden.size) state.resources = state.resources.filter(row => !hidden.has(row));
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

export function requestCertificateRenewal(state: Workspace, config: LiveConfig, row: Resource, actor: string, now: number,
  kind: CertificateRequestKind = "manual", batchId?: string) {
  const view = row.certificateRenewal;
  if (!view || !(kind === "check" ? view.canCheck : view.canRenew))
    throw new Problem(view?.reason ?? "该记录没有可操作的签发通道。",409);
  const job = memberCertificateJobs(config).find(j => jobKey(j) === view.registration);
  if (!job || !configured(job)) throw new Problem("该证书尚未接入可用的签发通道。",409);
  const key = jobKey(job);
  if (state.certificateRenewalRequests?.[key] || state.executing?.some(task => task.lock === key))
    throw new Problem("本证书已有在途请求。",409);
  (state.certificateRenewalRequests ??= {})[key] = {actor,at:now,kind,batchId};
  const detail = kind === "check" ? "已提交接入核对，将检查签发执行器和登记入口。" :
    "已提交续签检查，达到任务续签窗口后才会签发与部署。";
  const results = (state.certificateRenewalResults ??= {})[key] ??= {};
  results.requested = {trigger:kind,startedAt:now,status:"已排队",detail,batchId};
  scheduleNow(state,job,now);
  return detail;
}

export function requestCertificateBatch(state: Workspace, config: LiveConfig, rows: Resource[], input: Record<string,unknown>, actor:string, now:number) {
  const {ids, project, query, status} = input;
  if (typeof project !== "string" || project.length > 200 || typeof query !== "string" || query.length > 240 ||
    typeof status !== "string" || !status || status.length > 80 || !Array.isArray(ids) || !ids.length ||
    ids.some(id => typeof id !== "string" || id.length > 400))
    throw new Problem("批量续签范围无效，请重新预览。",400);
  const filter: CertificateListFilter = {project,query:query.trim(),status};
  const byId = new Map(rows.flatMap(row => row.certificateRenewal?.registration ? [[row.certificateRenewal.registration,row] as const] : []));
  const jobs = new Map(memberCertificateJobs(config).map(job => [jobKey(job),job]));
  const selected = [...new Set(ids as string[])].map(id => byId.get(id));
  if (selected.some(row => !row || project && row.project !== project || !row.certificateRenewal?.editable))
    throw new Problem("预览范围或证书操作权限已变化，请重新预览。",403);
  const batchId = "CERT-" + randomUUID();
  const items: CertificateBatchSubmission["items"] = [];
  for (const row of selected as Resource[]) {
    const cert = row.certificateRenewal!;
    const registration = cert.registration!;
    const item = {registration,project:row.project,target:jobs.get(registration)!.id,domain:cert.domain,server:cert.server};
    if (!certificateRecordMatches(row,filter)) {
      items.push({...item,queued:false,status:"已跳过",detail:"已离开预览筛选范围，当前记录状态为"+row.status+"。"});
      continue;
    }
    if (!cert.canRenew || (cert.state !== "due" && cert.state !== "check")) {
      items.push({...item,queued:false,status:cert.state === "healthy" ? "无需续签" : cert.status,detail:cert.reason});
      continue;
    }
    const detail = requestCertificateRenewal(state,config,row,actor,now,"batch",batchId);
    audit(state,row.project,"批量续签检查",row.id,actor,batchId+" · "+cert.domain+" · "+detail,"成员工作台",now);
    items.push({...item,queued:true,status:"已排队",detail});
  }
  const queued = items.filter(item => item.queued).length;
  const certificateBatch = {id:batchId,at:now,filter,items};
  const batches = state.certificateBatches ??= {};
  let completed = 0;
  batches[actor] = [certificateBatch,...(batches[actor] ?? [])].filter(batch =>
    batch.items.some(item => item.queued && !item.result?.finishedAt) || ++completed <= 5);
  return {
    message:queued ? "已提交 " + queued + " 张证书" + (queued === items.length ? "" : "，其余状态已变化") + "。"
      : "本次无需提交新的续签检查，请核对逐张结果。",
    certificateBatch,
  };
}

function saveBatchResult(state: Workspace, actor: string | undefined, key: string, result: CertificateRenewalResult) {
  if (!actor || !result.batchId) return;
  const batch = state.certificateBatches?.[actor]?.find(batch => batch.id === result.batchId);
  const item = batch?.items.find(item => item.registration === key);
  if (item) item.result = result;
}

function recordRenewalAlert(store: Store, config: LiveConfig, job: Renewal, project: Project) {
  const now = Date.now(), key = jobKey(job);
  const state = store.load("live"), receipt = state.resources.find(r=>r.id===key);
  const evidence = receipt?.certificateEvidence;
  const latest = state.incidents.find(a=>a.project===job.project && a.target===job.id && a.rule===certificateFailureRule);
  const active = latest && isActiveIncident(latest);
  const failed = !!evidence?.failureAt && !!evidence.expiresAt && evidence.expiresAt-now <= notificationDays*day &&
    enabled(state,job.project,job.domain.toLowerCase());
  const recovered = active && !!evidence?.verified && !!evidence.at && evidence.at>latest.last &&
    !!evidence.expiresAt && evidence.expiresAt-now>certificateRenewalDays(job)*day;
  if (!failed && !recovered) return;
  const observedAt = recovered ? evidence!.at! : evidence!.failureAt!;
  const lastSeen = latest ? Math.max(latest.last, latest.observations.at(-1)?.at ?? 0,
    latest.manualClosure?.at ?? 0, latest.review?.lastObservedAt ?? 0, latest.review?.at ?? 0) : 0;
  if (observedAt <= lastSeen) return;
  store.change("live",s=>{
    const id = observe(s,"live",project,{eventId:key+"/renewal/"+observedAt,
      project:job.project,target:job.id,rule:certificateFailureRule,title:job.domain+" · 证书续签失败",level:"关键",
      status:recovered ? "恢复" : "异常",observedAt,source:"证书签发与入口复查",
      detail:recovered ? "入口已验证新证书有效。" : "证书距到期剩余 3 天以内或已过期，系统会继续尝试。"+(evidence?.failureReason ?? ""),
    },{key:config.keyMinutes,urgent:config.urgentMinutes,memberWecom:true,channels:{key:["企业微信"],urgent:["企业微信"]}},now).id;
    const record = s.resources.find(r=>r.id===key);
    if (record && id) record.alertId=id;
  });
}

export async function runCertificateRenewals(store: Store, config: LiveConfig, closing: () => boolean,
  recipient: (project: Project, job: Job) => Project = project=>project,
  mayRequest: (state: Workspace, job: Job, actor: string) => boolean = () => true) {
  const projects = new Set(config.projects.map(project=>project.id));
  const registered = memberCertificateJobs(config), conflicts = conflictingRegistrations(registered);
  const jobs = registered.filter(job=>projects.has(job.project) && configured(job) && !conflicts.has(jobKey(job)));
  const available = new Set(jobs.map(jobKey));
  const current = store.load("live");
  if (Object.keys(current.certificateRenewalRequests ?? {}).some(key => !available.has(key))) store.change("live",state => {
    for (const [key,request] of Object.entries(state.certificateRenewalRequests ?? {})) {
      if (available.has(key) || state.executing?.some(task => task.lock === key)) continue;
      const results = (state.certificateRenewalResults ??= {})[key] ??= {};
      const runId = results.requested?.startedAt === request.at ? results.requested.runId : undefined;
      results.requested = {trigger:request.kind ?? "manual",startedAt:request.at,finishedAt:Date.now(),batchId:request.batchId,
        runId,status:"待接入",detail:"签发任务、项目或通道配置已变化，请重新核对签发通道。"};
      const run = state.runs.find(row => row.id === runId);
      if (run?.certificate) {
        run.certificate.status = results.requested.status;
        run.result = "未运行";
        run.detail = results.requested.detail;
        run.at = results.requested.finishedAt!;
        if (run.schedule) run.schedule.finishedAt = run.at;
      }
      saveBatchResult(state,request.actor,key,results.requested);
      delete state.certificateRenewalRequests![key];
    }
  });
  if (!jobs.length) return;
  await reconcileExecutions(store,{...config,jobs});
  for (const job of jobs) {
    if (closing()) break;
    const key = jobKey(job), domain = job.domain.toLowerCase();
    const snapshot = store.load("live"), manual = snapshot.certificateRenewalRequests?.[key];
    const stillRequested = (state: Workspace) => !!manual && state.certificateRenewalRequests?.[key]?.at === manual.at;
    const canWrite = (state: Workspace) => !closing() && (manual
      ? manual.kind !== "check" && stillRequested(state) && mayRequest(state,job,manual.actor)
      : inWindow(job,Date.now()) && enabled(state,job.project,domain));
    await dispatchPeriodic(store,snapshot,renewTask(job),async claim=>{
      const startedAt = Date.now(), trigger = manual ? manual.kind ?? "manual" : "automatic";
      const outcomeSlot = manual ? "requested" : "automatic";
      const actor = manual?.actor ?? "证书续签调度器";
      const server = job.certificateSsh ? "SSH · " + job.certificateSsh.host : "HTTPS · " + new URL(job.endpoint!).hostname;
      const previous = snapshot.certificateRenewalResults?.[key]?.[outcomeSlot];
      const continuing = previous?.runId && !previous.finishedAt && (!manual || previous.startedAt === manual.at) ? previous : undefined;
      const runId = continuing?.runId ?? claim.run.id;
      const requestedAt = continuing?.startedAt ?? manual?.at ?? startedAt;
      const recordResult = (s: Workspace, changes: Partial<CertificateRenewalResult>, result: Run["result"] = "结果未知",
        endpoints?: CertificateEndpointEvidence[]) => {
        const slot = (s.certificateRenewalResults ??= {})[key] ??= {};
        const outcome = slot[outcomeSlot] = {trigger,startedAt:requestedAt,batchId:manual?.batchId,runId,
          status:"检查中",detail:"正在读取签发执行器及登记入口。",...changes};
        let run = s.runs.find(row => row.id === runId);
        if (!run) {
          run = {...claim.run,id:runId,planned:requestedAt,schedule:undefined};
          s.runs.unshift(run);
        }
        run.result = result;
        run.detail = outcome.detail;
        run.at = outcome.finishedAt ?? Date.now();
        run.certificate = {actor,trigger,status:outcome.status,domain,server,steps:run.certificate?.steps ?? [],endpoints};
        if (run.schedule) run.schedule.finishedAt = outcome.finishedAt;
        saveBatchResult(s,manual?.actor,key,outcome);
      };
      if (manual && !mayRequest(store.load("live"),job,manual.actor)) {
        const detail = "证书续签操作权限已变化，请由当前项目负责人重新提交。";
        store.change("live",s => {
          if (!stillRequested(s)) return;
          const finishedAt = Date.now();
          storeOutcome(s,claim,"未运行",detail,finishedAt);
          recordResult(s,{finishedAt,status:"权限已变化",detail},"未运行");
          delete s.certificateRenewalRequests![key];
        });
        return detail;
      }
      store.change("live",s => recordResult(s,{changed:continuing?.changed}));
      const on = canWrite(store.load("live"));
      const ready = {...job,automatic:on};
      const receipt = () => store.load("live").resources.find(r=>r.id===key);
      let previousAttempt = receipt()?.execution?.attempt;
      let changed = false, detail: string | undefined;
      const controls = {allowWrite:canWrite,recordStep:(s: Workspace, step: CertificateRunStep) => {
        s.runs.find(row => row.id === runId)?.certificate?.steps.push(step);
      }};
      try {
        detail = await runJob(store,config,ready,on ? "auto" : "inspect",actor,
          undefined,false,claim,undefined,controls);
        // 签发后继续已验证的部署步骤，剩余入口由原计划处理。
        let execution = receipt()?.execution;
        for (let step=0; execution?.attempt && execution.attempt!==previousAttempt; step++) {
          changed = true;
          if (!on || step>=8 || execution.held || execution.lastStep !== "deploy" || !canWrite(store.load("live"))) break;
          previousAttempt = execution.attempt;
          detail = await runJob(store,config,ready,"auto",actor,undefined,false,undefined,undefined,controls);
          execution = receipt()?.execution;
        }
        return detail;
      } catch (error) {
        detail = error instanceof Problem ? error.message : "本轮未取得确定结果，保留原执行证据。";
        return detail;
      } finally {
        store.change("live",s=>{
          if (manual && !stillRequested(s)) return;
          const row = s.resources.find(r => r.id === key);
          const recorded = row && row.time >= startedAt ? row : undefined;
          const pending = !!row?.execution?.held || !!s.executing?.some(task => task.lock === key);
          const complete = recorded?.status === "全部生效" && recorded.certificateEvidence?.verified === true;
          const writesObserved = changed || !!continuing?.changed;
          const moreDeployment = !pending && writesObserved && row?.execution?.lastStep === "deploy";
          const partial = recorded?.status === "部分生效";
          const status = partial ? "部分生效" : pending ? "结果待核对" : complete && writesObserved ? "已续签并生效" :
            (complete || recorded?.status === "正常") && recorded?.certificateEvidence?.verified ? "无需续签" :
            !detail ? "未完成检查" : trigger === "check" && recorded?.certificateEvidence?.at &&
              !["失败待重试","等待签发条件","待核查"].includes(recorded.status)
              ? "已核对登记入口" : recorded?.status ?? "等待复查";
          const resolved = detail ?? "本轮未取得确定结果，保留原执行证据。";
          const runResult = ["已续签并生效","无需续签","已核对登记入口"].includes(status) ? "成功" :
            status === "失败待重试" ? "失败" : pending || ["待核查","等待复查","未完成检查"].includes(status) ? "结果未知" : "异常";
          const now = Date.now();
          storeOutcome(s,claim,runResult,resolved,now);
          recordResult(s,{status,detail:resolved,finishedAt:pending || moreDeployment ? undefined : now,changed:writesObserved},
            runResult,partial || status === "已续签并生效" ? recorded?.certificateEvidence?.endpoints : undefined);
          if (manual && !pending && !moreDeployment) {
            delete s.certificateRenewalRequests![key];
            audit(s,job.project,trigger === "check" ? "证书接入核对结果" : "证书续签结果",key,manual.actor,
              [manual.batchId,runId,job.domain,status,resolved].filter(Boolean).join(" · "),"成员工作台",Date.now());
          }
        });
      }
    });
    recordRenewalAlert(store,config,job,recipient(config.projects.find(p=>p.id===job.project)!,job));
  }
}
