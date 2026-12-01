import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { resolve, extname, sep } from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { accountStore } from "./db.ts";
import { teamDirectory, TeamMembers } from "./team-members.ts";
import { TeamIdentity } from "./team-identity.ts";
import {
  accept,
  applyResource,
  audit,
  closeIncident,
  demoInspection,
  escalate,
  observe,
  Problem,
  queueNotices,
  resumeIncidentAlerts,
  reviewIncident,
  startNoticeClock,
  verify,
  type Signal,
} from "./rules.ts";
import { callbackBinding, receiveWecom, wecomHandling } from "./wecom-callback.ts";
import { createWecomBot } from "./wecom-bot.ts";
import {
  channelConfig,
  checkPersonalWecom,
  personalChannelAllowed,
  pendingPersonalNoticeReason,
  sendNotice,
  wecomIncidentCard,
  voiceReceipt,
} from "./channels.ts";
import { memberFingerprint, recipientConfig, wecomPreview } from "./wecom-plan.ts";
import { closureText, personalAlerts, queueClosureReceipt, validClosure, wecomParticipant } from "./wecom-inbox.ts";
import { drainWecomWork } from "./wecom-actions.ts";
import { recheckIncident } from "./incident-recheck.ts";
import { collectInventory, inventoryReady, storeInventory } from "./aliyun.ts";
import { collectCloudMetrics, storeCloudMetrics } from "./cloud-monitor.ts";
import { collectDiskSnapshots, storeDiskSnapshots } from "./cloud-snapshots.ts";
import {
  externalAck,
  recordMetrics,
  recordReceipt,
  recordService,
} from "./collector.ts";
import { readConfig } from "./config.ts";
import { watchLimit, workstationHealth } from "./watch-health.ts";
import { currentWatch } from "./watchdog.ts";
import { CodexStation } from "./codex.ts";
import { incidentDomainEvidence } from "./domain-inventory.ts";
import { attachIncidentGuides, incidentGuide, reviewProbeEvidence } from "./incident-guide.ts";
import { attachIncidentLocations } from "./incident-location.ts";
import {
  demoPolicy,
  demoSignal,
  newApplication,
  setPolicy,
} from "./demo-actions.ts";
import { runDueDemoPlans, reviewRun } from "./schedule.ts";
import { makeDemo } from "./fixtures.ts";
import { incidentClosure, isActiveIncident, type Incident, type Mode, type Snapshot, type Notice } from "../src/domain/model.ts";

import {
  authority,
  demand,
  manageAccess,
  syncRoleRecords,
  visibleData,
} from "./access.ts";
import { discoverImages } from "./image-inventory.ts";
import { checkHost } from "./ssh.ts";
import { startSshMonitors } from "./ssh-monitor.ts";
import { projectDockerServices } from "./docker-services.ts";
import { checkTaskReceipt, projectTaskReceipts, receiptFinished, receiptPlans } from "./task-receipts.ts";
import { withLocalTask, type ReadControl } from "./local-task.ts";
import { probe } from "./probes.ts";
import { inWindow, jobKey, reconcileExecutions, runJob } from "./operations.ts";
import {
  applyAuditPolicy,
  auditCutoff,
  auditDays,
  pruneAudits,
} from "./audit-policy.ts";
import { confirmAccount, readBill, risk, saveBill } from "./cloud-cost.ts";
import { projectDemoRisks, demoRiskConfig } from "./demo-risk.ts";
import {
  canNotifyRisk,
  isRisk,
  projectRiskRows,
  saveRiskScope,
  syncRiskRecipients,
} from "./risk-scopes.ts";
import { dispatchPeriodic, periodicTask } from "./operation-schedule.ts";
import { controlledTask, nativeId, readInspectionPolicy } from "./inspection-policy.ts";
import { startInspectionSync } from "./station-inspections.ts";
import { pollRiskScopes } from "./risk-schedule.ts";
import { collectMonitoringCloud, storeMonitoringCloud } from "./monitoring-cloud.ts";
import {
  canNotifyMonitoring, evaluateMonitoring, monitorBatchAction, monitoringView, monitorRuleAction, monitorRuleRemoval,
  planMonitoring, recheckMonitorRule,
  recordCustomMetric, validMonitorRecovery,
} from "./monitoring.ts";
import { clientConfirmed } from "../src/domain/verification-evidence.ts";
import {
  lastReport,
  recoverVerification,
  startVerification,
} from "./verification.ts";

process.umask(0o077);
let port = Number(process.env.OPS_PORT ?? 4319);
const base = resolve(process.env.OPS_STATE_DIR ?? ".local"),
  web = resolve("out");
let origin = "http://127.0.0.1:" + port;
const training = process.env.OPS_TRAINING_ONLY === "1";
const trainingGuides = new Map([
  ["/guide.html", "安装使用手册.md"],
  ["/guide.md", "安装使用手册.md"],
  ["/features.html", "功能与闭环清单.md"],
  ["/features.md", "功能与闭环清单.md"],
]);
const trainingActions = new Set(["inspect", "signal", "claim", "reviewIncident", "closeIncident", "simulateHealthy", "verify",
  "resumeIncidentAlerts", "policy", "resource", "request", "reviewRun", "recordRead", "riskScope", "reset"]);
const config = readConfig(),
  store = accountStore(base, config.accountId),
  since = Date.now();
const memberDir=teamDirectory(base,config.accountId);
let memberIdentity:TeamIdentity|undefined;
function noticeTarget(n:Notice) {
  if (!memberIdentity && existsSync(resolve(memberDir,"members.sqlite")))
    memberIdentity=new TeamIdentity(new TeamMembers(memberDir));
  const userid=config.contacts[n.person]?.userId;
  return memberIdentity?.notificationTarget(n.person,userid,n.at) ?? {userid};
}
function skipMemberNotice(a:Incident, n:Notice) {
  n.status="已取消";
  n.detail="该成员已暂停企微接收或收件身份已变化。";
  if (a.awaitingDispatch && a.status==="待接手" && a.owner===n.person && a.backup) {
    a.awaitingDispatch=false;
    a.deadline=Date.now()+(a.ackWindowMinutes ?? config.keyMinutes)*60000;
  }
}
const botId = process.env.OPS_WECOM_BOT_ID, botSecret = process.env.OPS_WECOM_BOT_SECRET;
const bot = botId && botSecret ? createWecomBot(store, config, {id: botId, secret: botSecret},
  () => { void deliverWecomActions(); }) : undefined;
function handlingState(proof: Parameters<typeof wecomHandling>[1]) {
  const state = wecomHandling(config, proof);
  if (!bot) return state;
  const verified = bot.ready && proof?.binding === bot.binding ? proof : undefined;
  return {...state, transport: "智能机器人长连接" as const, reply: verified ? "已验证" as const : "待企微验证" as const,
    verifiedAt: verified?.verifiedAt, claimedAt: verified?.claimedAt};
}
const taskReceiptPlans = receiptPlans(config);
const codex = new CodexStation(
  config.accountId
    ? resolve(base, "accounts", config.accountId, "codex-evidence")
    : resolve(base, "codex-evidence"),
);
let worker = Date.now(),
  running = false;
let personalWecom: Snapshot["station"]["personalWecom"];
function personalStatus() {
  if (!bot) return personalWecom;
  const owners = new Set(config.projects.filter((p) => p.personal).map((p) => p.owner));
  if (!owners.size) return;
  const userId = config.contacts[[...owners][0]]?.userId;
  const matched = owners.size === 1 && !!userId && Object.values(config.contacts).filter((p) => p.userId === userId).length === 1;
  return {ready: bot.ready && matched, at: Date.now(), mobileKnown: !!process.env.OPS_PERSONAL_WECOM_MOBILE,
    detail: !bot.ready ? "内测机器人等待企微长连接认证" : matched ? "内测机器人已连通 · 本人接收账号已匹配" : "请登记本人唯一的企微成员账号"};
}
let channelCheckDue = 0;
let checkingPersonalChannel: Promise<void> | undefined;
async function refreshPersonalChannel(force = false) {
  if (checkingPersonalChannel) return checkingPersonalChannel;
  if (!config.projects.some((p) => p.personal)) return;
  if (bot && (!process.env.OPS_PERSONAL_WECOM_MOBILE || config.projects.filter((p) => p.personal).every((p) => config.contacts[p.owner]?.userId))) return;
  if (!force && Date.now() < channelCheckDue) return;
  channelCheckDue = Date.now() + 300000;
  checkingPersonalChannel = checkPersonalWecom(config)
    .then((status) => { personalWecom = status; })
    .finally(() => { checkingPersonalChannel = undefined; });
  return checkingPersonalChannel;
}
let inventoryDue = 0,
  inventoryBusy = false;
const every = 5 * 60_000;
const localActor = (mode: Mode, a: Incident) =>
  mode === "demo" ? a.assignee || a.owner : config.operator;
function snapshot(mode: Mode): Snapshot {
  const data = store.load(mode),
    cfg = channelConfig();
  const monitoring = mode === "live" ? monitoringView(data, config) : undefined;
  if (bot) cfg.wecom = true;
  const personalWecom = personalStatus();
  const handling = mode === "live" ? handlingState(data.wecomCallbackProof) : undefined;
  delete data.wecomCallbackProof;
  delete data.certificateAutoRenew;
  delete data.certificateRenewalRequests;
  if (mode === "live") {
    const inboxAt = Date.now(), inbox = personalAlerts(data, config, config.operator, inboxAt);
    data.policy ??= {
      key: config.keyMinutes,
      urgent: config.urgentMinutes,
      overrides: {},
    };
    projectRiskRows(data, config);
    projectDockerServices(data, config, Date.now());
    projectTaskReceipts(data, config, (r) => !!authority(data, config, config.operator, r.project, r.code, "operate"));
    visibleData(data, config);
    attachIncidentGuides(data, config);
    for (const incident of data.incidents) {
      if (isActiveIncident(incident) && incident.canOperate && [incident.owner, incident.backup].includes(config.operator) &&
          personalChannelAllowed(config, incident, "企业微信") && canNotifyRisk(data, config, incident, config.operator)) {
        const card = wecomIncidentCard(incident, { stage: "处置更新", person: config.operator }, config, handling?.reply === "已验证", inbox.length);
        incident.personalCardPreview = wecomPreview(card);
      }
      for (const notice of incident.notices) {
        if (notice.status === "排队中" && notice.channel === "企业微信" && notice.person === config.operator) {
          if (validClosure(incident, notice)) {
            notice.pendingCard = {title: "告警已解除", body: closureText(incident, config, inbox, inboxAt, handling?.reply === "已验证")};
          } else if (notice.stage !== "关闭回执") {
            const card = wecomIncidentCard(incident, notice, config, handling?.reply === "已验证", inbox.length);
            notice.pendingCard = {title: card.main_title.title, body: wecomPreview(card).body};
          }
        }
        const reason = pendingPersonalNoticeReason(
          config, incident, notice, personalWecom,
        );
        if (reason) notice.detail = reason;
      }
    }
  } else {
    data.policy = demoPolicy(data);
    projectDemoRisks(data);
    attachIncidentLocations(data, demoRiskConfig, () => true);
    attachIncidentGuides(data, demoRiskConfig);
  }
  let watch: Snapshot["station"]["watch"] = null;
  if (mode === "live" && (config.administrators?.includes(config.operator) || data.projects.length)) {
    try {
      watch = currentWatch(JSON.parse(readFileSync(resolve(base, "watchdog.json"), "utf8")));
    } catch { /* 尚未取得独立值守记录 */ }
  }
  return {
    mode,
    data,
    monitoring,
    station: {
      configDir: base,
      administratorsView:
        mode === "live" && config.administrators?.includes(config.operator),
      members:
        mode === "live" && config.administrators?.includes(config.operator)
          ? Object.keys(config.contacts)
          : mode === "demo"
            ? Object.keys(demoRiskConfig.contacts)
            : undefined,
      release: realpathSync(process.cwd()).split("/").at(-1),
      verification: lastReport(base),
      watch,
      watchLimitMs: mode === "live" ? watchLimit(data.watchLimitMs) : undefined,
      wecomHandling: data.projects.length ? handling : undefined,
      jobs: config.jobs?.length ?? 0,
      imageScanProjects: [
        ...new Set(
          (config.imageHosts ?? [])
            .filter((h) => data.projects.some((p) => p.id === h.project))
            .map((h) => h.project),
        ),
      ],
      probes: config.probes?.length ?? 0,
      accountBound: !!config.accountId,
      ecs: config.ecs?.length
        ? inventoryReady()
          ? "只读采集已启用"
          : "只读凭据待配置"
        : "未配置",
      codex: codex.status,
      codexVersion: codex.version,
      since,
      wecom:
        mode === "live" &&
        data.projects.some((p) => p.personal) &&
        personalWecom
          ? personalWecom.detail
          : cfg.wecom
            ? "已配置 · 待实测"
            : "未配置",
      personalWecom:
        mode === "live" && data.projects.some((p) => p.personal)
          ? personalWecom
          : undefined,
      personalVoiceEnabled:
        mode === "live" && data.projects.some((p) => p.personal)
          ? !!(config.notificationChannels?.key.includes("语音电话") ||
              config.notificationChannels?.urgent.includes("语音电话"))
          : undefined,
      phone: cfg.phone ? "已配置 · 待实测" : "未配置",
      routes: config.routes.length,
      worker,
      operator: mode === "demo" ? "演示值守" : config.operator || "本地只读",
      keyMinutes: data.policy?.key ?? config.keyMinutes,
      urgentMinutes: data.policy?.urgent ?? config.urgentMinutes,
      nextRun: mode === "demo" ? data.lastScheduled + every : 0,
    },
  };
}
function ensureMode(value: unknown): Mode {
  if (value === "demo" || value === "live") return value;
  throw new Problem("数据来源无效。");
}
function localRequest(req: IncomingMessage) {
  const allowed = ["127.0.0.1:" + port, "localhost:" + port];
  if (!allowed.includes(req.headers.host ?? ""))
    throw new Problem("请从本机工作台地址访问。", 403);
  if (
    req.headers.origin &&
    !allowed.some((v) => req.headers.origin === "http://" + v)
  )
    throw new Problem("请求来源不匹配。", 403);
}
function requireCollector(req: IncomingMessage, callback = false) {
  const key = callback
      ? process.env.OPS_CALLBACK_TOKEN
      : process.env.OPS_INGEST_TOKEN,
    auth = req.headers.authorization ?? "";
  if (!key || key.length < 24) throw new Problem("采集入口尚未配置。", 503);
  const x = Buffer.from(auth),
    y = Buffer.from("Bearer " + key);
  if (x.length !== y.length || !timingSafeEqual(x, y))
    throw new Problem("采集凭证无效。", 403);
}
function textField(v: unknown, max = 200): string {
  if (typeof v !== "string" || !v.trim() || v.length > max)
    throw new Problem("字段为空或超长。");
  return v.trim();
}
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!req.headers["content-type"]?.startsWith("application/json"))
    throw new Problem("需要 JSON 请求。", 415);
  const parts: Buffer[] = [];
  let size = 0;
  for await (const item of req) {
    size += item.length;
    if (size > 16_384) throw new Problem("请求过大。", 413);
    parts.push(item);
  }
  try {
    const obj = JSON.parse(Buffer.concat(parts).toString());
    if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj;
  } catch {
    /* invalid request */
  }
  throw new Problem("JSON 格式无效。");
}
function reply(res: ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(payload));
}
async function pollInventory() {
  if (
    inventoryBusy ||
    Date.now() < inventoryDue ||
    (!config.ecs?.length && !config.accountId) ||
    !inventoryReady()
  )
    return;
  inventoryBusy = true;
  inventoryDue = Date.now() + every;
  try {
    if (!config.accountId) throw Error("需先绑定测试账号");
    let verified = false;
    try {
      await confirmAccount(config.accountId);
      verified = true;
    } catch {
      /* 不读取身份不符的资源 */
    }
    const batches = verified
      ? await collectInventory(config)
      : (config.ecs ?? []).map((x) => ({
          project: x.project,
          region: x.region,
          ids: x.instances,
          observed: undefined,
          issue: "账号身份待核实，未读取实例",
        }));
    const [metrics, diskSnapshots, monitoring] = await Promise.all([
      verified ? collectCloudMetrics(config, batches) : [],
      collectDiskSnapshots(config, verified),
      collectMonitoringCloud(config, batches, verified),
    ]);
    store.change("live", (s) => {
      const now = Date.now();
      storeInventory(s, config, batches, now);
      storeCloudMetrics(s, config, metrics, now);
      storeDiskSnapshots(s, diskSnapshots);
      storeMonitoringCloud(s, monitoring);
    });
  } catch {
    console.error("ECS 清单同步未完成。");
  } finally {
    inventoryBusy = false;
  }
}
let opsBusy = false,
  billDue = 0;
async function pollOperations() {
  if (opsBusy) return;
  opsBusy = true;
  try {
    const now = Date.now();
    if (
      !config.probes?.length &&
      !taskReceiptPlans.length &&
      !config.jobs?.length &&
      !config.imageHosts?.length &&
      !config.billingCycle
    )
      return;
    const snapshot = store.load("live");
    for (const p of config.probes ?? []) {
      const policy=readInspectionPolicy(base)[nativeId("probe",p.project,p.target,p.rule)];
      if(policy?.enabled===false)continue;
      const unique =
        (config.probes ?? []).filter(
          (x) => x.project === p.project && x.target === p.target,
        ).length === 1;
      const task = periodicTask(
        "probe",
        p.project,
        p.target,
        "项目服务巡检",
        p.seconds * 1000,
        "service/" + p.project + "/" + p.target,
        p.rule,
        unique,
      );
      await dispatchPeriodic(store, snapshot, controlledTask(task,policy), (claim) =>
        probe(store, config, p, "后台巡检", claim.run.planned, false, { schedule: claim }),
      );
    }
    for (const {service, task, binding} of taskReceiptPlans) {
      const policy=readInspectionPolicy(base)[nativeId("receipt",service.project,service.target,task.rule)];
      if (policy?.enabled!==false && !receiptFinished(snapshot, binding))
        await dispatchPeriodic(store, snapshot, controlledTask(task,policy), (claim) => checkTaskReceipt(store, service, "后台任务巡检", {claim}));
    }
    for (const h of config.imageHosts ?? []) {
      const policy=readInspectionPolicy(base)[nativeId("image",h.project,h.id)];
      if(policy?.enabled===false)continue;
      const task = periodicTask(
        "imageHost",
        h.project,
        h.id,
        "Docker 镜像发现",
        h.minutes * 60000,
        "image-scan/" + h.project + "/" + h.id,
      );
      await dispatchPeriodic(store, snapshot, controlledTask(task,policy), (claim) =>
        discoverImages(store, config, h, undefined, claim),
      );
    }
    for (const j of config.jobs ?? []) {
      if (j.managedBy === "member") continue;
      const policy=readInspectionPolicy(base)[nativeId("job",j.project,j.id)];
      if(policy?.enabled===false)continue;
      const task = periodicTask(
        "job",
        j.project,
        j.id,
        j.name,
        j.minutes * 60000,
        jobKey(j),
      );
      await dispatchPeriodic(store, snapshot, controlledTask(task,policy), (claim) =>
        runJob(
          store,
          config,
          j,
          !claim.catchup && j.automatic && inWindow(j, Date.now())
            ? "auto"
            : "inspect",
          "后台治理调度器",
          undefined,
          false,
          claim,
        ),
      );
    }
    if (
      config.billingCycle &&
      config.accountId &&
      inventoryReady() &&
      now >= billDue
    ) {
      billDue = now + 3600000;
      const cycle = config.billingCycle;
      try {
        const rows = await readBill(config, cycle);
        store.change("live", (s) =>
          saveBill(s, config, cycle, rows, Date.now()),
        );
      } catch {
        store.change("live", (s) => {
          for (const r of s.resources.filter((r) =>
            r.id.startsWith("bill/" + cycle + "/"),
          )) {
            r.status = "待核对";
            r.tone = "warn";
          }
          for (const p of config.projects)
            s.runs.unshift({
              id: "BSS-" + now + "-" + p.id,
              name: "只读账单同步",
              project: p.id,
              target: cycle,
              planned: now,
              at: now,
              result: "失败",
              detail: "未取得完整账单，保留上次有效数据。",
            });
        });
      }
    }
  } catch {
    console.error("授权巡检或治理采集未完成。");
  } finally {
    opsBusy = false;
  }
}
const voicePoll = new Map<string, number>();
async function checkCallReceipts() {
  if (!channelConfig().phone) return;
  const now = Date.now();
  for (const [key, expiry] of voicePoll)
    if (expiry < now - 86400000) voicePoll.delete(key);
  const pending = store
    .load("live")
    .incidents.flatMap((a) =>
      a.notices
        .filter(
          (n) =>
            n.channel === "语音电话" &&
            n.status === "接口受理" &&
            n.providerId &&
            now - n.at >= 180000 &&
            now - n.at < 86400000 &&
            (voicePoll.get(n.id) ?? 0) <= now,
        )
        .map((n) => ({ a, n })),
    )
    .slice(0, 6);
  await Promise.all(
    pending.map(async ({ a, n }) => {
      voicePoll.set(n.id, now + 180000);
      const status = await voiceReceipt(n);
      if (status)
        try {
          store.change("live", (s) =>
            recordReceipt(
              s,
              { id: a.id, noticeId: n.id, providerId: n.providerId, status },
              Date.now(),
            ),
          );
        } catch {
          /* 同期有渠道主动回执 */
        }
    }),
  );
}
let drainingWecom = false;
async function deliverWecomActions() {
  if (drainingWecom || (bot && !bot.ready)) return;
  drainingWecom = true;
  try { await drainWecomWork(store, config, bot?.binding ?? callbackBinding(), fetch, bot?.push); }
  catch { console.error("企微处置回执等待后台复核。"); }
  finally { drainingWecom = false; }
}
async function tick() {
  if (running) return;
  running = true;
  worker = Date.now();
  void refreshPersonalChannel();
  void deliverWecomActions();
  void pollInventory();
  void checkCallReceipts();
  void reconcileExecutions(store, config).catch(() => {});
  try {
    const monitoringAt = Date.now();
    const pending = planMonitoring(store.load("live"), config, monitoringAt);
    if (pending.checks.length || pending.pauses.length || pending.verified.length)
      store.change("live", (state) => evaluateMonitoring(state, config, monitoringAt));
    for (const mode of ["demo", "live"] as const) {
      const now = Date.now(),
        s = store.load(mode);
      const scheduled = mode === "demo" && now >= s.lastScheduled + every;
      const due = s.incidents.some(
        (a) =>
          a.status === "待接手" &&
          !!a.backup &&
          !a.awaitingDispatch &&
          !a.escalated &&
          a.deadline <= now,
      );
      const cutoff = auditCutoff(s, now);
      const prune = s.resources.some(
        (r) => r.module === "audit" && r.time < cutoff,
      );
      if (scheduled || due || prune)
        store.change(mode, (state) => {
          if (mode === "live") syncRiskRecipients(state, config, now);
          if (scheduled) runDueDemoPlans(state, now, every);
          escalate(state, mode, now);
          if (prune) pruneAudits(state, now);
        });
    }
    const work = store
      .load("live")
      .incidents.flatMap((a) =>
        a.notices
          .filter(
            (n) =>
              n.status === "排队中" && !(n.channel === "企业微信" && (a.memberWecom || bot && !bot.ready)) &&
              (!personalChannelAllowed(config, a, n.channel) ||
                !pendingPersonalNoticeReason(config, a, n, personalStatus())),
          )
          .map((n) => ({ incidentId: a.id, noticeId: n.id })),
      )
      .slice(0, 12);
    await Promise.all(
      work.map(async ({ incidentId, noticeId }) => {
        const claimed = store.change("live", (s) => {
          const a = s.incidents.find((i) => i.id === incidentId)!,
            n = a.notices.find((i) => i.id === noticeId)!;
          if (n.status !== "排队中") return null;
          const recipient=n.channel==="企业微信" ? noticeTarget(n) : undefined;
          if (recipient?.blocked) {skipMemberNotice(a,n);return null;}
          const dispatchConfig=recipient?.login ? {...config,contacts:{...config.contacts,
            [n.person]:{...config.contacts[n.person],userId:recipient.userid}}} : config;
          if (!personalChannelAllowed(config, a, n.channel)) {
            n.status = "已取消";
            n.detail = "本人当前告警策略已停用此渠道。";
            return null;
          }
          if (
            !canNotifyRisk(s, config, a, n.person) ||
            !canNotifyMonitoring(s, config, a, n.person) ||
            (n.stage === "关闭回执" ? !validClosure(a, n) || !wecomParticipant(s, config, a, n.person, Date.now()) :
              n.stage === "恢复回执" ? !validMonitorRecovery(a, n) : !isActiveIncident(a)) ||
            (n.stage === "后备" && a.status !== "待接手")
          ) {
            n.status = "已取消";
            return null;
          }
          let dispatch = a;
          let inbox: {activeCount: number; closureText?: string} | undefined;
          const replyVerified = n.channel === "企业微信" && dispatchConfig.contacts[n.person]?.userId===config.contacts[n.person]?.userId &&
            handlingState(s.wecomCallbackProof).reply === "已验证";
          if (n.channel === "企业微信") {
            const view = structuredClone(s);
            const reader = recipientConfig(dispatchConfig, n.person);
            visibleData(view, reader);
            const visible = view.incidents.find((i) => i.id === a.id);
            if (!visible) {
              n.status = "已取消";
              n.detail = "接收人当前无权查看该告警。";
              return null;
            }
            dispatch = {
              ...visible,
              guide: incidentGuide(visible, reader, view.resources),
            };
            const listAt = Date.now(), rows = personalAlerts(s, config, n.person, listAt);
            inbox = {activeCount: rows.length};
            if (n.stage === "关闭回执") inbox.closureText = closureText(visible, reader, rows, listAt, replyVerified);
          }
          delete n.interaction;
          if (replyVerified && dispatch.guide && n.stage !== "关闭回执") {
            const card = wecomIncidentCard(dispatch, n, config, true);
            const member = config.contacts[n.person]?.userId;
            if (card.card_type === "button_interaction" && member)
              n.interaction = {taskId: "ops_" + randomBytes(32).toString("hex"), revision: dispatch.guide.reviewRevision, keys: card.button_list.map((b) => b.key), recipient: memberFingerprint(member), binding: s.wecomCallbackProof?.binding};
          }
          n.status = "发送中";
          return { a: dispatch, n, replyVerified, inbox, dispatchConfig, recipient };
        });
        if (!claimed) return;
        const allowed=claimed.n.channel==="企业微信" ? ()=>{
          const current=noticeTarget(claimed.n);
          if (current.blocked || current.userid!==claimed.recipient?.userid) return false;
          const view = store.load("live");
          visibleData(view, recipientConfig(claimed.dispatchConfig, claimed.n.person));
          return JSON.stringify(view.incidents.find(i=>i.id===incidentId)?.location)===JSON.stringify(claimed.a.location);
        } : undefined;
        const { trustBlock, ...result } = await sendNotice(claimed.a, claimed.n, claimed.dispatchConfig, fetch, claimed.replyVerified, claimed.inbox, bot?.push,allowed);
        if (trustBlock) {
          channelCheckDue = Date.now() + 300000;
          personalWecom = {
            mobileKnown: !!process.env.OPS_PERSONAL_WECOM_MOBILE,
            agentId: personalWecom?.agentId,
            at: Date.now(), ready: false, detail: "待添加企业可信 IP（60020）", providerCode: 60020, ...trustBlock,
          };
        }
        store.change("live", (s) => {
          const a = s.incidents.find((i) => i.id === incidentId)!,
            n = a.notices.find((i) => i.id === noticeId)!;
          if (n.status !== "发送中") return;
          Object.assign(n, result, { at: Date.now() });
          if (result.status==="已取消") {skipMemberNotice(a,n);return;}
          if (result.status === "排队中" && !isActiveIncident(a) && !validClosure(a, n) && !validMonitorRecovery(a, n)) {
            n.status = "已取消";
            n.detail = "告警已结案，停止重试。";
          }
          startNoticeClock(a, n, n.at);
          audit(
            s,
            a.project,
            n.stage === "关闭回执" ? "企微关闭回执" : n.channel + "通知",
            a.id,
            "通知调度器",
            n.person + " · " + n.status,
            "告警分级策略",
          );
          if (["失败", "未配置", "待核对"].includes(n.status)) {
            a.history.push({
              at: n.at,
              title: "通知渠道待处置",
              detail: n.channel + " · " + n.person + " · " + n.detail,
            });
            const fallback: Notice["channel"] =
              n.channel === "企业微信" ? "语音电话" : "企业微信";
            if (
              canNotifyRisk(s, config, a, n.person) &&
              personalChannelAllowed(config, a, fallback) &&
              isActiveIncident(a) &&
              n.stage !== "兜底" && n.stage !== "处置更新" &&
              !a.notices.some(
                (x) => x.person === n.person && x.channel === fallback,
              )
            )
              queueNotices(a, "live", "兜底", n.person, n.at, fallback);
          }
        });
        if (claimed.recipient?.login) memberIdentity?.recordNotification(claimed.recipient.login,claimed.n.at,result.status,result.detail);
      }),
    );
  } catch {
    console.error("本地调度未完成，等待下一轮核对。");
  } finally {
    running = false;
    worker = Date.now();
  }
}
const inFlight = new Set<string>();
async function action(input: Record<string, unknown>) {
  const mode = ensureMode(input.mode),
    kind = textField(input.action, 36),
    id = String(input.id ?? "");
  const now = Date.now();
  if (["monitorRule", "monitorPreview", "monitorRecheck", "monitorBatch", "monitorBatchPreview",
    "monitorRemove", "monitorRestore"].includes(kind)) {
    if (mode !== "live") throw new Problem("请在真实数据工作台管理告警规则。", 403);
    if (kind === "monitorRecheck") return recheckMonitorRule(store.load(mode), config, input, now);
    if (kind === "monitorPreview") return monitorRuleAction(store.load(mode), config, input, now, true);
    if (kind === "monitorBatchPreview") return monitorBatchAction(store.load(mode), config, input, now, true);
    return store.change(mode, (s) => {
      const message = kind === "monitorBatch" ? monitorBatchAction(s, config, input, now, false) :
        kind === "monitorRemove" || kind === "monitorRestore" ? monitorRuleRemoval(s, config, input, now, kind === "monitorRemove") :
        monitorRuleAction(s, config, input, now, false);
      evaluateMonitoring(s, config, now);
      return message;
    });
  }
  if (mode === "demo" && kind === "riskScope")
    return store.change(mode, (s) =>
      saveRiskScope(s, demoRiskConfig, input, now),
    );
  if (mode === "live" && kind === "riskScope") {
    const msg = store.change(mode, (s) => saveRiskScope(s, config, input, now));
    void runRiskPoll();
    return msg;
  }
  if (mode === "live" && kind === "retention") {
    if (!config.administrators?.includes(config.operator))
      throw new Problem("仅管理员可调整审计保留期。", 403);
    const days = input.days;
    if (
      typeof days !== "number" ||
      !Number.isSafeInteger(days) ||
      days < 1 ||
      days > 3650
    )
      throw new Problem("审计保留期须为 1–3650 天。");
    return store.change(mode, (s) => {
      const previous = auditDays(s);
      if (input.expectedDays !== previous)
        throw new Problem("保留期已更新，请重新核对。", 409);
      applyAuditPolicy(s, days, "administrator");
      pruneAudits(s, now);
      for (const p of config.projects)
        audit(
          s,
          p.id,
          "调整审计保留期",
          p.id,
          config.operator,
          previous + " 天调整为 " + days + " 天",
          "平台管理员",
          now,
        );
      return "审计保留期已调整为 " + days + " 天";
    });
  }
  if (mode === "live" && kind === "watchLimit") {
    if (!config.administrators?.includes(config.operator))
      throw new Problem("仅平台管理员可调整独立值守时限。", 403);
    const minutes = input.minutes;
    if (typeof minutes !== "number" || !Number.isSafeInteger(minutes) || minutes < 1 || minutes > 60)
      throw new Problem("独立发现时限须为 1 至 60 分钟。");
    return store.change(mode, (s) => {
      const previous = watchLimit(s.watchLimitMs);
      if (input.expectedMs !== previous) throw new Problem("值守时限已更新，请重新核对。", 409);
      s.watchLimitMs = minutes * 60000;
      if (previous !== s.watchLimitMs) for (const p of config.projects)
        audit(s, p.id, "调整独立值守时限", p.id, config.operator,
          previous / 60000 + " 分钟调整为 " + minutes + " 分钟", "平台管理员", now);
      return "独立发现时限已保存为 " + minutes + " 分钟";
    });
  }
  if (
    mode === "live" &&
    ["request", "directGrant", "resource"].includes(kind)
  ) {
    const result = store.change(mode, (s) => {
      const result = manageAccess(s, config, kind, input, now);
      if (kind !== "request") syncRiskRecipients(s, config, now);
      return result;
    });
    if (kind !== "request")
      void reconcileExecutions(store, config).catch(() => {});
    return result;
  }
  if (mode === "live" && kind === "discoverImages") {
    const scope = String(input.project ?? "");
    const hs = (config.imageHosts ?? []).filter(
      (h) =>
        (!scope || scope === h.project) &&
        authority(
          store.load("live"),
          config,
          config.operator,
          h.project,
          h.id,
          "operate",
        ),
    );
    if (!hs.length) throw new Problem("没有可扫描的已授权 Docker 主机。", 403);
    return (
      await Promise.all(
        hs.map((h) =>
          withLocalTask(
            store,
            config,
            h.project,
            h.id,
            "operate",
            "扫描镜像清单",
            (ctl) => discoverImages(store, config, h, ctl),
          ),
        ),
      )
    ).join("；");
  }
  if (mode === "live" && kind === "checkHost")
    return checkHost(
      store,
      config,
      textField(input.project),
      textField(input.target),
    );
  if (kind === "verifyLab") return startVerification(base);
  if (mode === "live" && kind === "checkTaskReceipt") {
    const project = textField(input.project), target = textField(input.target);
    demand(store.load("live"), config, project, target, "view");
    const service = config.expectedServices?.find((s) => s.project === project && s.target === target);
    if (!service?.taskReceipt || service.taskReceipt === true || service.taskReceipt.taskId !== input.taskId)
      throw new Problem("该服务的指定任务或查询入口已变更，请刷新后核对。", 409);
    return withLocalTask(store, config, project, target, "operate", "核验指定业务任务",
      (control) => checkTaskReceipt(store, service, config.operator, {control}));
  }
  if (mode === "live" && kind === "checkPersonalWecom") {
    const p = config.projects.find((p) => p.id === input.project && p.personal);
    if (!p || p.owner !== config.operator)
      throw new Problem("仅本人可复核当前个人项目的企微接收渠道。", 403);
    await refreshPersonalChannel(true);
    if (personalStatus()?.ready) {
      void tick();
      return "企微应用和本人账号已核验，待发告警将由通知队列发送。";
    }
    return personalStatus()?.detail || "等待企微返回核验结果";
  }
  if (mode === "live" && kind === "inspect") {
    const project = String(input.project ?? "");
    const ps = (config.probes ?? []).filter(
      (p) =>
        (!project || p.project === project) &&
        authority(
          store.load("live"),
          config,
          config.operator,
          p.project,
          p.target,
          "operate",
        ),
    );
    const scope = store.load("live");
    const receipts = taskReceiptPlans.filter(({service, binding}) => (!project || project === service.project) &&
      !receiptFinished(scope, binding) && authority(scope, config, config.operator, service.project, service.target, "operate") &&
      authority(scope, config, config.operator, service.project, service.target, "view"));
    if (!ps.length && !receipts.length) throw new Problem("当前范围尚无获准运行的探针。", 403);
    await Promise.all([
      ...ps.map((p) => probe(store, config, p, config.operator, Date.now(), true)),
      ...receipts.map(({service}) => withLocalTask(store, config, service.project, service.target, "operate",
        "核验指定业务任务", (control) => checkTaskReceipt(store, service, config.operator, {control}))),
    ]);
    return "已完成 " + [...(ps.length ? [ps.length + " 项服务探测"] : []), ...(receipts.length ? [receipts.length + " 笔任务核验"] : [])].join("，");
  }
  if (mode === "live" && kind === "recheckIncident") {
    return "定向复测 · " + await recheckIncident(store, config, id, input.revision, now);
  }
  if (mode === "live" && kind === "job") {
    const j = config.jobs?.find((j) => jobKey(j) === id);
    if (!j) throw new Problem("找不到已登记的对象。", 404);
    const how = input.operation;
    if (
      how !== "inspect" &&
      how !== "manual" &&
      how !== "switch" &&
      how !== "inplace"
    )
      throw new Problem("治理操作无效。");
    const s = store.load("live");
    demand(
      s,
      config,
      j.project,
      j.id,
      how === "inspect"
        ? "view"
        : how === "inplace"
          ? "inplace"
          : how === "switch"
            ? "switch"
            : "manage",
    );
    if (how === "inplace") {
      if (!j.allowInPlace || input.confirmTarget !== j.id)
        throw new Problem("请明确确认登记的原地恢复对象。", 409);
      for (const p of j.affectedProjects ?? [])
        demand(s, config, p, j.id, "inplace");
    }
    if (how === "switch")
      for (const p of j.affectedProjects ?? [])
        demand(s, config, p, j.id, "switch");
    if (how !== "inspect" && !Number.isSafeInteger(input.expectedTime))
      throw new Problem("请重新打开记录核对当前证据。", 409);
    const step = input.confirmedStep;
    if (step !== undefined && (how !== "manual" || !["data", "machine"].includes(j.kind) || (step !== "backup" && step !== "restore")))
      throw new Problem("此确认与登记的备份或恢复动作不符。", 409);
    return runJob(
      store,
      config,
      j,
      how,
      config.operator,
      how === "inspect" ? undefined : Number(input.expectedTime),
      true,
      undefined,
      step,
    );
  }
  if (kind === "analyze") {
    const state = store.load(mode);
    const a = state.incidents.find((x) => x.id === id);
    if (!a) throw new Problem("找不到告警。", 404);
    if (
      mode === "live" &&
      !authority(state, config, config.operator, a.project, a.target, "operate")
    )
      throw new Problem("当前身份没有分析权限。", 403);
    if (mode === "live") {
      visibleData(state, config);
      if (!state.incidents.some((x) => x.id === id))
        throw new Problem("当前身份不可查看这条告警。", 403);
    }
    const related =
      mode === "live"
        ? incidentDomainEvidence(a, config, state.resources)
        : undefined;
    const key = mode + "/" + id;
    if (inFlight.has(key)) throw new Problem("此告警正在分析。", 409);
    inFlight.add(key);
    try {
      const analyze = async (ctl?: ReadControl) => {
        const result = await codex.summarize(a, ctl?.signal, related);
        store.change(mode, (s) => {
          ctl?.check(s);
          const current = s.incidents.find((x) => x.id === id)!;
          if (!isActiveIncident(current) && isActiveIncident(a))
            throw new Problem("分析期间告警已结案，请查看最新记录。", 409);
          if (related) {
            const view = structuredClone(s);
            visibleData(view, config);
            if (
              !view.incidents.some((x) => x.id === id) ||
              incidentDomainEvidence(current, config, view.resources)?.hash !==
                related.hash
            )
              throw new Problem(
                "分析期间可见的入口证据有变化，请按最新观测重新分析。",
                409,
              );
          }
          current.analysis = result;
          current.analysisEvidenceHash = related?.hash;
          audit(
            s,
            a.project,
            "生成证据摘要",
            id,
            mode === "live" ? config.operator : "Codex",
            "分析完成",
            "当前告警的可见观测",
          );
        });
        return "Codex 已完成证据分析";
      };
      return mode === "live"
        ? await withLocalTask(
            store,
            config,
            a.project,
            a.target,
            "operate",
            "Codex 证据分析",
            analyze,
          )
        : await analyze();
    } catch (e) {
      if (e instanceof Problem) throw e;
      throw new Problem(e instanceof Error ? e.message : "分析未完成。", 503);
    } finally {
      inFlight.delete(key);
    }
  }
  return store.change(mode, (s) => {
    if (mode === "live" && kind === "recordRead") {
      const visible = structuredClone(s);
      projectRiskRows(visible, config, now);
      visibleData(visible, config);
      const r = visible.resources.find((r) => r.id === id);
      if (!r) throw new Problem("对象不可见。", 403);
      if (
        r.module === "audit" ||
        r.module === "costs" ||
        r.group === "项目交接"
      ) {
        const op =
          r.module === "audit"
            ? "audit"
            : r.module === "costs" && r.group !== "停服风险"
              ? "cost"
              : "view";
        const source =
          authority(s, config, config.operator, r.project, r.code, op) ||
          (config.accountBilling &&
          config.administrators?.includes(config.operator)
            ? "账号费用授权"
            : "");
        if (!source) throw new Problem("当前身份未取得读取权限。", 403);
        audit(
          s,
          r.project,
          "查看" + r.group,
          r.code,
          config.operator,
          "查看已授权记录",
          source,
        );
      }
      return "已记录本次查阅";
    }
    if (kind === "reset" && mode === "demo") {
      delete s.policy;
      Object.assign(s, makeDemo(now));
      return "已重置演示数据";
    }
    if (kind === "inspect" && mode === "demo")
      return demoInspection(s, String(input.project ?? ""), now);
    if (kind === "policy" && mode === "live") {
      if (!config.administrators?.includes(config.operator))
        throw new Problem("需要管理员权限。", 403);
      s.policy ??= {
        key: config.keyMinutes,
        urgent: config.urgentMinutes,
        overrides: {},
      };
      return setPolicy(
        s,
        String(input.project ?? ""),
        Number(input.key),
        Number(input.urgent),
        { actor: config.operator, projects: config.projects.map((p) => p.id) },
      );
    }
    if (kind === "policy" && mode === "demo")
      return setPolicy(
        s,
        String(input.project ?? ""),
        Number(input.key),
        Number(input.urgent),
      );
    if (kind === "request" && mode === "demo")
      return newApplication(
        s,
        textField(input.project, 80),
        textField(input.person, 40),
        textField(input.operation, 40),
        textField(input.purpose, 200),
        now,
      );
    if (kind === "signal" && mode === "demo")
      return demoSignal(
        s,
        textField(input.project),
        textField(input.target),
        textField(input.level, 8),
        textField(input.detail, 400),
        now,
      );
    if (kind === "reviewRun") {
      if (mode === "demo")
        return reviewRun(s, id, String(input.choice ?? ""), now);
      const run = s.runs.find((r) => r.id === id);
      if (!run) throw new Problem("找不到原始任务记录。", 404);
      const source = demand(s, config, run.project, run.target, "operate");
      if (
        run.review ||
        !["结果未知", "失败", "异常", "未运行"].includes(run.result)
      )
        throw new Problem("此记录已经核对或无需处置。", 409);
      const note = String(input.choice ?? "").trim();
      if (note.length < 2 || note.length > 240)
        throw new Problem("请填写核对依据，最多 240 字。");
      run.review = config.operator + " · " + note;
      audit(
        s,
        run.project,
        "人工核对运行结果",
        id,
        config.operator,
        note,
        source,
        now,
      );
      return "已登记核对依据，原运行结果保留";
    }
    if (kind === "resource" && mode === "demo") {
      const r = s.resources.find((x) => x.id === id);
      if (!r) throw new Problem("找不到记录。", 404);
      if (input.expected !== r.action)
        throw new Problem("记录已经更新，请重新核对当前步骤。", 409);
      return applyResource(
        s,
        r,
        String(input.choice ?? ""),
        now,
        String(input.scope ?? "申请范围"),
      );
    }
    const a = s.incidents.find((x) => x.id === id);
    if (!a) throw new Problem("找不到告警。", 404);
    const actor = localActor(mode, a);
    if (kind === "confirmWecomReceived" && mode === "live") {
      const source = demand(s, config, a.project, a.target, "view");
      const notice = a.notices.find((n) => n.id === input.noticeId);
      if (!notice || notice.channel !== "企业微信" || !actor || notice.person !== actor ||
          !canNotifyRisk(s, config, a, actor) || !canNotifyMonitoring(s, config, a, actor))
        throw new Problem("仅接收人可核实自己的通知。", 403);
      if (!notice.providerId || !["接口受理", "已送达"].includes(notice.status))
        throw new Problem("先核对这条通知的企微受理回执。", 409);
      if (clientConfirmed(notice)) return "已记录本人的客户端收件确认";
      notice.clientReceipt = { actor, at: now };
      a.history.push({ at: now, title: "本人核实企微收件", detail: actor + " 确认收到「" + notice.stage + "」通知。" });
      audit(s, a.project, "核实企微收件", a.id, actor, notice.stage + " · " + notice.id, source, now);
      return "已记录本人的客户端收件确认";
    }
    if (mode === "live") {
      demand(s, config, a.project, a.target, "operate");
      if (isRisk(a.rule) && !canNotifyRisk(s, config, a, actor) ||
          !canNotifyMonitoring(s, config, a, actor))
        throw new Problem("风险规则或接手授权待配置。", 403);
    }
    if (!actor || ![a.owner, a.backup].includes(actor))
      throw new Problem("当前身份没有处置权限。", 403);
    if (kind === "sendClosureReceipt") {
      const closure = incidentClosure(a);
      if (mode !== "live" || !wecomParticipant(s, config, a, actor, now) || closure?.actor !== actor)
        throw new Problem("仅处理人可向本人补发这条关闭回执。", 403);
      if (closure.at !== input.reviewedAt)
        throw new Problem("关闭记录已变化，请重新核对。", 409);
      const receipt = queueClosureReceipt(a, config, now, true);
      return "本人企微关闭回执 · " + receipt!.status;
    }
    if (kind === "resumeIncidentAlerts") {
      if (!a.review || input.reviewedAt !== a.review.at)
        throw new Problem("核实记录已变化，请刷新后重试。", 409);
      return resumeIncidentAlerts(s, a, actor, "值守人员手动重新启用。", now);
    }
    if (kind === "adoptCertificatePlan" || kind === "sendIncidentCard" || kind === "reviewIncident" || kind === "closeIncident") {
      const view = structuredClone(s);
      if (mode === "live") visibleData(view, config);
      const item = view.incidents.find((i) => i.id === id);
      if (!item) throw new Problem("这条告警当前不可见。", 403);
      const currentConfig = mode === "live" ? config : demoRiskConfig;
      const guide = incidentGuide(item, currentConfig, view.resources);
      if (kind === "reviewIncident" || kind === "closeIncident") {
        const source = mode === "live" ? demand(s, config, a.project, a.target, "operate") : "演示值守";
        const result = kind === "closeIncident"
          ? closeIncident(s, a, actor, source, now, input.note, input.revision, guide.reviewRevision)
          : reviewIncident(s, a, actor, source, now, input.outcome, input.note, input.revision, guide.reviewRevision,
            reviewProbeEvidence(s, a, currentConfig));
        if (mode === "live" && a.status === "已解除" && wecomParticipant(s, config, a, actor, now)) queueClosureReceipt(a, config, now);
        return result;
      }
      if (!isActiveIncident(a) || input.revision !== guide.revision)
        throw new Problem("告警状态或方案已变化，请重新核对。", 409);
      if (kind === "sendIncidentCard") {
        if (
          mode !== "live" ||
          !personalChannelAllowed(config, a, "企业微信") ||
          !canNotifyRisk(s, config, a, actor)
        )
          throw new Problem("该告警的企微渠道不可用。", 403);
        if (a.notices.some((n) => n.stage === "处置更新" && n.person === actor && ["排队中", "发送中"].includes(n.status)))
          return "已有待发处置卡，将发送最新方案。";
        const updateCard = wecomIncidentCard(
          { ...item, guide }, {person: actor, stage: "处置更新"}, config,
          handlingState(s.wecomCallbackProof).reply === "已验证",
        );
        const contentVersion = createHash("sha256").update(JSON.stringify(updateCard)).digest("hex").slice(0, 24);
        const before = a.notices.length;
        queueNotices(
          a,
          mode,
          "处置更新",
          actor,
          now,
          "企业微信",
          contentVersion,
        );
        if (a.notices.length === before)
          return "此版本已有处置卡记录，请查看通知记录。";
        audit(
          s,
          a.project,
          "发送本人企微处置卡",
          a.id,
          actor,
          "已排队",
          "项目值守授权",
          now,
        );
        return "处置卡已加入本人企微通知队列";
      }
      if (
        !guide.manualCertificate ||
        a.status !== "处理中" ||
        a.assignee !== actor
      )
        throw new Problem("仅当前接手人可采用这项人工换证方案。", 409);
      if (a.manualPlan?.revision === guide.revision)
        return "已采用这份人工换证方案";
      a.manualPlan = { at: now, actor, revision: guide.revision };
      a.history.push({
        at: now,
        title: "采用人工换证方案",
        detail: actor + " 负责核对入口、部署证书，完成后复测。",
      });
      audit(
        s,
        a.project,
        "采用人工换证方案",
        a.id,
        actor,
        "待实际部署并复测",
        "项目值守授权",
        now,
      );
      return "已登记人工换证，部署完成后请复测入口";
    }
    if (kind === "riskHandled" && mode === "live" && isRisk(a.rule)) {
      if (a.status !== "处理中" || a.assignee !== actor)
        throw new Problem("仅当前接手人可登记云侧处理。", 403);
      if (!a.handledAt) {
        a.handledAt = now;
        a.history.push({
          at: now,
          title: "已登记人工处理",
          detail: actor + " 已完成云侧处理，等待新的有效云侧证据复核。",
        });
        audit(
          s,
          a.project,
          "登记云侧处理",
          a.id,
          actor,
          "待云侧复核",
          "风险接手授权",
          now,
        );
      }
      return "已登记处理，原待办继续等待云侧复核";
    }
    if (kind === "claim") {
      accept(
        s,
        a,
        actor,
        now,
        mode === "live"
          ? authority(s, config, actor, a.project, a.target, "operate")
          : "演示值守",
      );
      return "已接手 " + a.id;
    }
    if (kind === "verify") return verify(s, a, actor, now);
    if (mode === "demo" && kind === "simulateHealthy") {
      if (!isActiveIncident(a)) throw new Problem("告警已结案。", 409);
      a.observations.push({
        at: now,
        status: "恢复",
        source: "本地演练探针",
        detail: "本次模拟业务检查通过，等待复核。",
      });
      const asset = s.resources.find(
        (r) =>
          r.module === "resources" &&
          r.alertId === a.id &&
          r.group === "项目服务",
      );
      if (asset) {
        asset.status = "正常";
        asset.tone = "good";
        asset.fields = asset.fields.map(([k, v]) => [
          k,
          k === "巡检结果"
            ? "正常"
            : k === "观测依据"
              ? "演练探测返回 HTTP 200。"
              : v,
        ]);
      }
      a.history.push({
        at: now,
        title: "新增恢复观测",
        detail: "来自本地演练探针。",
      });
      return "已加入新的演练恢复证据";
    }
    throw new Problem("当前数据源不支持此操作。", 403);
  });
}
const server = createServer(async (req, res) => {
  try {
    localRequest(req);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    const url = new URL(req.url ?? "/", origin),
      path = url.pathname;
    if (training && (path.startsWith("/callbacks/") || path.startsWith("/alert/") ||
        (path.startsWith("/api/") && !["/api/state", "/api/action"].includes(path)) ||
        (path === "/api/state" && (url.searchParams.get("mode") ?? "demo") !== "demo")))
      throw new Problem("这是独立内测工作台，请选择「本地演示」。", 403);
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      path.startsWith("/alert/")
    ) {
      const parts = path.split("/");
      const project = decodeURIComponent(parts[2] ?? "");
      const id = parts[3] ?? "";
      const data = store.load("live");
      if (
        parts.length !== 4 ||
        !data.incidents.some(
          (a) =>
            a.project === project &&
            a.id === id &&
            authority(data, config, config.operator, project, a.target, "view"),
        )
      )
        throw new Problem("找不到此项目下可查看的告警。", 404);
      res.writeHead(302, {
        Location:
          "/#" +
          new URLSearchParams({ view: "alerts", project, id, mode: "live" }),
        "Cache-Control": "no-store",
      });
      res.end();
      return;
    }
    if (path === "/callbacks/wecom") {
      if (bot) throw new Problem("此工作台已选择企微智能机器人长连接。", 409);
      await receiveWecom(req, res, url.searchParams, store, config);
      if (req.method === "POST") void deliverWecomActions();
      return;
    }
    if (req.method === "GET" && path === "/api/config/example") {
      res.setHeader(
        "Content-Disposition",
        'attachment; filename="integrations.example.json"',
      );
      reply(
        res,
        200,
        JSON.parse(
          await readFile(resolve("integrations.example.json"), "utf8"),
        ),
      );
      return;
    }
    if (req.method === "GET" && path === "/health") {
      let monitors = config.sshMonitors;
      let monitorIssue: string | undefined;
      if (process.env.OPS_HOST_COLLECTOR === "independent") {
        try {
          const currentConfig = readConfig();
          if (currentConfig.accountId !== config.accountId) monitorIssue = "采集账号已变更，请重启工作台以切换到当前账号。";
          monitors = monitorIssue ? [] : currentConfig.sshMonitors;
        } catch {
          monitors = [];
          monitorIssue = "采集配置未通过核验，已停止旧授权。请核对登记的项目、实例和主机指纹配置。";
        }
      }
      const health = workstationHealth(store.load("live"), config, worker, personalStatus(), Date.now(), monitors ?? [], monitorIssue);
      reply(res, health.active ? 200 : 503, health);
      return;
    }
    if (req.method === "GET" && path === "/api/state") {
      reply(
        res,
        200,
        snapshot(ensureMode(url.searchParams.get("mode") ?? "demo")),
      );
      return;
    }
    if (req.method === "POST" && path === "/api/action") {
      if (req.headers["x-workbench"] !== "local" || !req.headers.origin)
        throw new Problem("请从工作台操作。", 403);
      const json = await body(req);
      if (training && (json.mode !== "demo" || !trainingActions.has(String(json.action))))
        throw new Problem("此入口仅支持本地演示处置。", 403);
      const result = await action(json);
      reply(res, 200, typeof result === "string" ? { message: result } : "batch" in result ? result : {
        message: result.preflight.state === "ready" ? "接入预检通过" : result.preflight.detail,
        ...result,
      });
      return;
    }
    if (req.method === "POST" && path.startsWith("/api/collector/")) {
      const callback =
        path === "/api/collector/ack" || path === "/api/collector/receipt";
      requireCollector(req, callback);
      const data = await body(req);
      const eid = textField(data.eventId, 100);
      if (path === "/api/collector/custom-metric") {
        const result = store.change("live", (s) => {
          const now = Date.now();
          const sample = recordCustomMetric(s, config, data, now);
          evaluateMonitoring(s, config, now);
          return sample;
        }, JSON.stringify([path, data.project, data.target, data.metric, eid]));
        reply(res, 200, result);
        void tick();
        return;
      }
      if (
        path === "/api/collector/metrics" ||
        path === "/api/collector/service"
      ) {
        const handler = path.endsWith("/metrics")
          ? recordMetrics
          : recordService;
        const out = store.change(
          "live",
          (s) => handler(s, config, data, Date.now()),
          JSON.stringify([path, textField(data.project, 80), eid]),
        );
        reply(res, 200, out);
        return;
      }
      if (path === "/api/collector/risk") {
        const out = store.change(
          "live",
          (s) => risk(s, config, { ...data, source: "collector" }),
          JSON.stringify([path, data.project, data.target, data.rule, eid]),
        );
        reply(res, 200, out);
        void tick();
        return;
      }
      if (path === "/api/collector/receipt") {
        const out = store.change(
          "live",
          (s) => recordReceipt(s, data, Date.now()),
          JSON.stringify([path, textField(data.noticeId), eid]),
        );
        reply(res, 200, out);
        return;
      }
      if (path === "/api/collector/observation") {
        const project = textField(data.project),
          target = textField(data.target),
          rule = textField(data.rule);
        const owner = config.projects.find((p) => p.id === project);
        if (
          !owner ||
          !config.routes.some(
            (r) =>
              r.project === project && r.target === target && r.rule === rule,
          )
        )
          throw new Problem("对象或规则未获接入授权。", 403);
        if (isRisk(rule))
          throw new Problem("请通过风险采集入口提交云侧原始状态。", 409);
        const route = config.routes.find(
          (r) =>
            r.project === project && r.target === target && r.rule === rule,
        )!;
        if (route.dockerHealth)
          throw new Problem("此服务的告警和恢复须由登记主机的容器自检判定。", 409);
        const thresholds = route.threshold;
        let status = data.status,
          level = data.level;
        if (thresholds) {
          if (data.value === null || data.value === undefined) {
            status = "待核实";
            level = "关键";
          } else {
            if (
              typeof data.value !== "number" ||
              !Number.isFinite(data.value) ||
              data.unit !== thresholds.unit
            )
              throw new Problem("风险观测数值或单位无效。");
            const hit = (v: number) =>
              thresholds.direction === "above"
                ? Number(data.value) >= v
                : Number(data.value) <= v;
            status = hit(thresholds.key) ? "异常" : "恢复";
            level = hit(thresholds.urgent) ? "紧急" : "关键";
          }
        }
        if (status === "恢复" && config.probes?.some((p) =>
          p.project === project && p.target === target && p.rule === rule))
          throw new Problem("入口恢复须由已登记的探针复测通过。", 409);
        const observedAt = Number(data.observedAt);
        if (
          !["恢复", "异常", "待核实"].includes(String(status)) ||
          !["关键", "紧急"].includes(String(level)) ||
          !Number.isFinite(observedAt) ||
          observedAt > Date.now() + 2000 ||
          Date.now() - observedAt > 900_000
        )
          throw new Problem("观测状态、等级或有效时间不正确。");
        const sig: Signal = {
          eventId: eid,
          project,
          target,
          rule,
          status: status as Signal["status"],
          level: level as Signal["level"],
          title: textField(data.title, 100),
          detail:
            textField(data.detail, 500) +
            (thresholds
              ? " · 观测 " +
                (data.value ?? "无数据") +
                " " +
                thresholds.unit +
                "，关键 / 紧急阈值 " +
                thresholds.key +
                " / " +
                thresholds.urgent
              : ""),
          observedAt,
        };
        const out = store.change(
          "live",
          (s) =>
            observe(s, "live", owner, sig, {
              key: config.keyMinutes,
              urgent: config.urgentMinutes,
              channels: config.notificationChannels,
            }),
          JSON.stringify([path, project, target, rule, eid]),
        );
        reply(res, 200, out);
        void tick();
        return;
      }
      if (path === "/api/collector/ack") {
        const out = store.change(
          "live",
          (s) => externalAck(s, config, data, Date.now()),
          JSON.stringify([
            path,
            textField(data.id),
            textField(data.memberId),
            eid,
          ]),
        );
        reply(res, 200, out);
        return;
      }
    }
    if (!["GET", "HEAD"].includes(req.method ?? "") || path.startsWith("/api/"))
      throw new Problem("入口不存在。", 404);
    const staticPath = resolve(
      web,
      "." + decodeURIComponent(path === "/" ? "/index.html" : path),
    );
    if (!staticPath.startsWith(web + sep)) throw new Problem("路径无效。", 404);
    const trainingGuide = training ? trainingGuides.get(path) : undefined;
    const target = trainingGuide && !existsSync(staticPath)
      ? resolve("training/yunxun-internal-test", trainingGuide)
      : staticPath;
    let file;
    try {
      if (!(await stat(target)).isFile()) throw Error();
      file = await readFile(target);
    } catch {
      throw new Problem("页面或静态资源不存在。", 404);
    }
    const types: Record<string, string> = {
      ".html": "text/html; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".json": "application/json",
      ".svg": "image/svg+xml",
      ".ico": "image/x-icon",
      ".woff2": "font/woff2",
      ".png": "image/png",
      ".txt": "text/plain; charset=utf-8",
      ".md": "text/plain; charset=utf-8",
    };
    res.setHeader(
      "Content-Type",
      types[extname(target)] ?? "application/octet-stream",
    );
    res.setHeader(
      "Cache-Control",
      path.startsWith("/_next/static/")
        ? "public,max-age=31536000,immutable"
        : "no-cache",
    );
    if (training && target === resolve(web, "index.html"))
      file = Buffer.from(file.toString("utf8").replace("</head>", '<meta name="yunxun-workspace" content="training"></head>'));
    res.end(req.method === "HEAD" ? undefined : file);
  } catch (err) {
    reply(res, err instanceof Problem ? err.status : 500, {
      message:
        err instanceof Problem ? err.message : "本地服务暂时无法完成请求。",
    });
  }
});
recoverVerification(base);
if (
  config.projects.length ||
  store.load("live").resources.some((r) => r.id.startsWith("role/"))
)
  store.change("live", (s) => syncRoleRecords(s, config));
if (
  store
    .load("live")
    .incidents.some((a) => isRisk(a.rule) && isActiveIncident(a))
)
  store.change("live", (s) => syncRiskRecipients(s, config, Date.now()));
const policy = store.load("live").auditPolicy;
if (
  policy?.source !== "administrator" &&
  policy?.days !== (config.retentionDays ?? 180)
)
  store.change("live", (s) => {
    if (s.auditPolicy?.source !== "administrator")
      applyAuditPolicy(s, config.retentionDays ?? 180, "configuration");
  });
if (
  config.routes.length ||
  config.expectedServices?.length ||
  config.handover?.length ||
  config.ssh?.length
)
  store.change("live", (s) => {
    for (const r of config.routes.filter(
      (r) =>
        r.rule === "服务可用性" ||
        !!r.dockerHealth ||
        (config.probes ?? []).some(
          (p) =>
            p.target === r.target &&
            p.project === r.project &&
            p.rule === r.rule,
        ),
    )) {
      const id = "service/" + r.project + "/" + r.target;
      if (!s.resources.some((x) => x.id === id))
        s.resources.push({
          id,
          module: "resources",
          group: "项目服务",
          code: r.target,
          project: r.project,
          name: r.target,
          owner: config.projects.find((p) => p.id === r.project)!.owner,
          time: 0,
          status: "未运行",
          tone: "muted",
          fields: [
            ["巡检结果", "未运行"],
            ["观测依据", "清单已登记，等待首次探测或采集。"],
          ],
        });
    }
    for (const e of config.expectedServices ?? []) {
      const id = "service/" + e.project + "/" + e.target,
        registered = config.routes.some(
          (r) => r.project === e.project && r.target === e.target,
        );
      let row = s.resources.find((r) => r.id === id);
      if (!row) {
        row = {
          id,
          module: "resources",
          group: "项目服务",
          project: e.project,
          name: e.name,
          code: e.target,
          owner: config.projects.find((p) => p.id === e.project)!.owner,
          time: 0,
          status: registered ? "未运行" : "未接入",
          tone: "muted",
          fields: [],
        };
        s.resources.push(row);
      }
      if (!registered) {
        row.status = "未接入";
        row.tone = "warn";
      }
      row.name = e.name;
      row.fields = row.fields.filter(
        ([k]) => k !== "预期纳管" && k !== "接入情况",
      );
      row.fields.push(
        ["预期纳管", "清单内"],
        [
          "接入情况",
          registered
            ? "已登记采集范围"
            : e.reason || "缺少对应采集路由，原因待核实",
        ],
      );
    }
    for (const h of config.ssh ?? []) {
      const id = "ssh/" + h.project + "/" + h.target;
      if (!s.resources.some((r) => r.id === id))
        s.resources.push({
          id,
          project: h.project,
          module: "resources",
          group: "ECS 主机",
          code: h.target,
          name: h.target + " · SSH",
          action: "核查主机系统",
          owner: config.projects.find((p) => p.id === h.project)!.owner,
          time: Date.now(),
          status: "待核查",
          tone: "muted",
          fields: [["核查命令", "uname -s"]],
        });
    }
    s.resources = s.resources.filter((r) => !r.id.startsWith("handover/"));
    for (const h of config.handover ?? [])
      s.resources.push({
        id: "handover/" + h.project + "/" + h.name,
        project: h.project,
        module: "resources",
        group: "项目交接",
        code: h.project,
        name: h.name,
        owner: config.projects.find((p) => p.id === h.project)!.owner,
        time: Date.now(),
        status: "已登记",
        tone: "info",
        fields: [
          ["资源入口", h.url],
          ...(h.bucket ? [["存储桶", h.bucket] as [string, string]] : []),
          ...(h.region ? [["地域", h.region] as [string, string]] : []),
          ["可见范围", "项目授权"],
        ],
      });
  });
if (store.load("live").incidents.some((a) => a.repair?.result === "执行中"))
  store.change("live", (s) => {
    for (const a of s.incidents)
      if (a.repair?.result === "执行中") {
        a.repair = {
          result: "转人工",
          detail: "调度重启，修复执行结果不明，待复查。",
        };
        audit(
          s,
          a.project,
          "中断的单步修复",
          a.target,
          "后台恢复",
          "转人工核对，保留原尝试",
          a.rule,
        );
      }
  });
const atStartup = store.load("live");
const interrupted = atStartup.incidents.some((a) => !a.memberWecom && a.notices.some((n) => n.status === "发送中")) ||
  atStartup.wecomWork?.some((w) => w.delivery !== "queued");
if (interrupted)
  store.change("live", (s) => {
    for (const w of s.wecomWork ?? []) {
      const a = s.incidents.find((i) => i.id === w.incident);
      if (a && w.delivery === "sending")
        audit(s, a.project, "企微操作回复待核对", a.id, w.actor, "发送期间后台重启，保留原操作记录。", "企微个人回执");
    }
    if (s.wecomWork) s.wecomWork = s.wecomWork.filter((w) => w.delivery === "queued");
    for (const a of s.incidents)
      for (const n of a.notices)
        if (!a.memberWecom && n.status === "发送中") {
          n.status = "待核对";
          n.detail = "上次运行中断，需核对渠道侧结果。";
        }
  });
let riskBusy = false;
async function runRiskPoll() {
  if (riskBusy) return;
  riskBusy = true;
  try {
    await pollRiskScopes(store, config);
  } catch {
    console.error("风险巡检待复核。");
  } finally {
    riskBusy = false;
  }
}
const operationInterval = setInterval(() => void pollOperations(), 1000);
const stopInspectionSync=training ? ()=>{} : startInspectionSync(store,config,base);
const riskInterval = setInterval(() => void runRiskPoll(), 1000);
let stopHostMonitors: (() => void) | undefined;
server.listen(port, "127.0.0.1", () => {
  const binding = server.address();
  if (!binding || typeof binding === "string") throw Error("未取得本机工作台端口。");
  port = binding.port;
  origin = "http://127.0.0.1:" + port;
  if (training && process.connected) process.send?.({ trainingPort: port });
  bot?.start();
  if (process.env.OPS_HOST_COLLECTOR !== "independent")
    stopHostMonitors = startSshMonitors(store, config, base);
  void runRiskPoll();
  void pollOperations();
  console.log("云巡运维工作台 " + origin + "/");
  codex.start();
  void tick();
});
const interval = setInterval(() => void tick(), 10_000);
const shutdown = () => {
  stopInspectionSync();
  bot?.stop();
  clearInterval(interval);
  clearInterval(riskInterval);
  clearInterval(operationInterval);
  stopHostMonitors?.();
  codex.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2500).unref();
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
if (training && process.connected) process.once("disconnect", shutdown);
