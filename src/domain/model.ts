import type { MonitorEvidence, MonitoringState, MonitoringView } from "./monitoring.ts";

export const modules = [
  "resources",
  "domains",
  "images",
  "costs",
  "backups",
  "tasks",
  "access",
  "audit",
] as const;
export type Module = (typeof modules)[number];
export type View = Module | "overview" | "alerts" | "station" | "verification";
export type Mode = "demo" | "live";
export type Tone = "good" | "warn" | "bad" | "info" | "muted";
export type Level = "紧急" | "关键";
export type Project = {
  id: string;
  name: string;
  owner: string;
  backup: string;
  personal?: boolean;
};
export const projectNameKey = (name: string) => name.trim().normalize("NFC").toLowerCase();
export type Entry = { at: number; title: string; detail: string; memberRecheckRequest?: string };
export type Observation = {
  faultKey?: string;
  probeKey?: string | null;
  serviceProbe?: true;
  level?: Level;
  validUntil?: number;
  at: number;
  status: "异常" | "恢复" | "待核实";
  source: string;
  detail: string;
};
export type Notice = {
  closure?: { reviewedAt: number; recipient?: string };
  interaction?: { taskId: string; revision: string; keys: string[]; recipient: string; binding?: string };
  clientReceipt?: { actor: string; at: number };
  pendingCard?: { title: string; body: string };
  id: string;
  channel: "企业微信" | "语音电话";
  person: string;
  context?: string;
  stage: "首发" | "升级" | "后备" | "兜底" | "数据核查" | "证书交接" | "处置更新" | "关闭回执" | "恢复回执";
  status:
    | "排队中"
    | "发送中"
    | "接口受理"
    | "待核对"
    | "未配置"
    | "失败"
    | "已取消"
    | "模拟送达"
    | "模拟接听"
    | "已送达"
    | "已接听"
    | "未接听";
  providerId?: string;
  at: number;
  detail: string;
};
export type Incident = {
  /** 成员工作台负责投递自助接入主机的告警，与值守进程共用原单。 */
  memberWecom?: boolean;
  memberCanHandle?: boolean;
  handoffTo?: string;
  handoffKind?: "member" | "station" | "queue";
  memberRecheck?: {
    id: string; requestId: string; actor: string; probeKey: string; requestedAt: number; expires: number;
    status: "等待值守机" | "值守机已领取" | "完成" | "结果未知" | "已取消";
  };
  /** 成员端对可见告警的姓名投影。原始身份仍用于处置与审计。 */
  displayNames?: Record<string, string>;
  monitoring?: MonitorEvidence;
  guide?: IncidentGuide;
  location?: IncidentLocation;
  review?: {
    outcome: IncidentReviewOutcome;
    note: string;
    actor: string;
    at: number;
    revision: string;
    probeKey?: string;
    mute?: { faultKey: string; level: Level; repeats: number; lastMatchAt?: number };
    lastObservedAt?: number;
    resumedAt?: number;
    resumeReason?: string;
  };
  manualClosure?: { note: string; actor: string; at: number; revision: string };
  personalCardPreview?: { title: string; body: string; button: string };
  canOperate?: boolean;
  manualPlan?: { revision: string; at: number; actor: string };
  handledAt?: number;
  awaitingDispatch?: boolean;
  ackWindowMinutes?: number;
  channelRules?: { key: Notice["channel"][]; urgent: Notice["channel"][] };
  notificationPaused?: boolean;
  id: string;
  project: string;
  target: string;
  rule: string;
  title: string;
  level: Level;
  owner: string;
  backup: string;
  assignee: string;
  status: "待接手" | "处理中" | "已恢复" | "已解除";
  first: number;
  last: number;
  deadline: number;
  count: number;
  escalated: boolean;
  observations: Observation[];
  notices: Notice[];
  history: Entry[];
  analysis?: string;
  analysisEvidenceHash?: string;
  repair?: { result: string; detail: string };
};
export type IncidentLocation = {
  projectName?: string;
  objectName?: string;
  domain?: string;
  certificate?: boolean;
  hosts: { name: string; addresses: { label: string; ip: string }[]; sources: string[] }[];
  entries: { label: string; value: string; role?: "entry" | "observed" | "deployment" | "issuer"; host?: string; ambiguous?: boolean }[];
  scope: "hosts" | "entry" | "account" | "unknown";
};
export type IncidentReviewOutcome = "待上线" | "误报" | "确认故障";
export function incidentPersonName(incident: Incident, actor: string) {
  return incident.displayNames && Object.hasOwn(incident.displayNames, actor)
    ? incident.displayNames[actor] : actor;
}
export const incidentReviewLabel = "核实或解除告警";
/** 老版本服务探针已保存判据指纹，缺少指纹的历史探针故障需人工核实。 */
export function incidentServiceProbeKey(a: Incident): string | null | undefined {
  const first = a.observations?.[0];
  if (!first) return;
  if (first.serviceProbe || first.source === "后台服务探针" || first.source === "单步修复复查器" ||
      / · (手动巡检|定向复测)$/.test(first.source)) return first.probeKey ?? null;
}
export function isActiveIncident(a: Pick<Incident, "status">) {
  return a.status === "待接手" || a.status === "处理中";
}
export function incidentClosure(a: Incident) {
  if (a.status === "已解除") return a.manualClosure ?? (a.review?.outcome !== "确认故障" ? a.review : undefined);
}
export function canOperateIncident(a: Incident, operator: string, demo: boolean) {
  return operator !== "本地只读" && (demo || (a.canOperate !== false && (a.memberCanHandle === true || [a.owner, a.backup].includes(operator))));
}
export type IncidentGuide = {
  headline: string;
  cause: string;
  strategy: string;
  steps: string[];
  recovery: string;
  probe: boolean;
  registeredProbe?: boolean;
  reviewDomainBinding?: string;
  manualCertificate?: boolean;
  certificateJob?: string;
  serviceResource?: string;
  backupJob?: string;
  revision: string;
  reviewRevision: string;
};
export type DataMount = {
  directory: string;
  kind: "volume" | "bind" | "tmpfs";
  writable: boolean;
  device?: string;
  diskId?: string;
};
export type ServiceTaskReceipt = {
  status: "待接入" | "待核验" | "未完成" | "已完成" | "已失败" | "结果待核实";
  detail: string;
  taskId?: string;
  checkedAt?: number;
  completedAt?: number;
  lastConfirmed?: {status: "已完成" | "已失败"; checkedAt: number; completedAt?: number};
  canCheck?: boolean;
};
export type CertificateRequestKind = "manual" | "batch" | "check";
export type CertificateListFilter = { project: string; query: string; status: string };
export type CertificateBatchSubmission = {
  id: string;
  at: number;
  filter: CertificateListFilter;
  items: {
    registration: string;
    project: string;
    target: string;
    domain: string;
    server?: string;
    queued: boolean;
    status: string;
    detail: string;
    result?: CertificateRenewalResult;
  }[];
};
export type CertificateRenewalResult = {
  trigger: CertificateRequestKind | "automatic";
  startedAt: number;
  finishedAt?: number;
  status: string;
  detail: string;
  runId?: string;
  batchId?: string;
  changed?: boolean;
};
export type CertificateEndpointEvidence = {
  name: string;
  ip?: string;
  port?: number;
  fingerprint?: string;
  expiresAt?: number;
  verified: boolean;
};
export type CertificateRenewal = {
  domain: string;
  enabled: boolean;
  connected: boolean;
  editable: boolean;
  status: string;
  registration?: string;
  linkedRegistration?: string;
  state: "due" | "check" | "healthy" | "busy" | "held" | "unbound" | "observed" | "unavailable" | "readonly";
  reason: string;
  server?: string;
  endpoints?: CertificateEndpointEvidence[];
  requested?: CertificateRenewalResult;
  automatic?: CertificateRenewalResult;
  renewDays?: number;
  canRenew?: boolean;
  canCheck?: boolean;
  expiresAt?: number;
  windowOpensAt?: number;
  nextCheckAt?: number;
  failureAt?: number;
  failureReason?: string;
  failureKind?: "dns";
};
export type Resource = {
  memberOperationId?: number;
  memberCanRemoveHost?: boolean;
  teamHost?: import("../../server/team-hosts.ts").TeamHost;
  hostAliasOf?: string;
  taskReceipt?: ServiceTaskReceipt;
  diskSnapshots?: Record<string, {
    account: string; region: string; attempted: number; issue?: string;
    reading?: { at: number; complete: number; pending: number; failed: number; latest?: {id: string; created: number} };
  }>;
  backupSource?: "docker" | "ecs" | "ssh";
  sshInventoryHost?: string;
  sshInventory?: { at: number; seconds?: number; docker: InventoryRead; sites: InventoryRead; backups: InventoryRead; sitesPartial?: boolean };
  certificateRenewal?: CertificateRenewal;
  certificateEvidence?: { at?: number; expiresAt?: number; verified?: boolean; failureAt?: number; failureReason?: string;
    bindings?: { name: string; ip: string; port: number }[]; endpoints?: CertificateEndpointEvidence[] };
  lastBackupPoint?: { at: number; observedAt: number };
  dockerService?: {
    instanceId: string; sampledAt: number; validUntil: number; checkedAt?: number;
    directoryReading?: { directory: string; at: number; running: number; mounts: DataMount[] };
  };
  sshMonitor?: {
    seconds: number;
    collector?: "独立进程" | "工作台进程";
    connectionAddress?: string;
    status: "等待解锁" | "正在连接" | "采集中" | "采集中断" | "已停用";
    changedAt: number;
    sessionAt?: number;
    lastRead?: number;
    reads: number;
    detail: string;
    dockerIssue?: string;
    nginxAttempt?: number;
    nginxIssue?: string;
  };
  cloudSamples?: CloudSample[];
  sshSnapshot?: SshSnapshot;
  dockerInventory?: {
    at: number;
    engine: string;
    operatingSystem: string;
    kernel: string;
    containers: number;
    running: number;
    images: number;
  };
  riskScope?: {
    settings: RiskSettings;
    revision: string;
    reasons: string[];
    enabled: boolean;
    scope: string;
  };
  riskObservation?: {
    at: number;
    status: string;
    source: string;
    validAt?: number;
    validStatus?: string;
    expiresAt?: string;
    fixedTerm?: boolean;
    overdue?: boolean;
    valid: boolean;
  };
  id: string;
  module: Module;
  group: string;
  project: string;
  name: string;
  code: string;
  status: string;
  tone: Tone;
  owner: string;
  time: number;
  fields: [string, string][];
  checks?: {
    image?: {
      running: number | null;
      deployments: number | null;
      protectedUntil: number | null;
      scanOk: boolean;
      bytes: number | null;
    };
    binding?: {
      dependencies: number | null;
      retired: boolean;
      sourceKnown: boolean;
      reachable: boolean;
      verified: boolean;
    };
    recovery?: { lossMinutes: number; durationSeconds: number };
  };
  execution?: {
    held: boolean;
    attempt?: string;
    domain?: string;
    lastStep?: string;
    bindings?: string[];
    allowInPlace?: boolean;
  };
  grant?: {
    member: string;
    target: string;
    operation: string;
    effect: "allow" | "deny";
    expires?: number;
    revoked?: boolean;
  };
  application?: {
    member: string;
    target: string;
    operations: string[];
    purpose: string;
    approved?: string[];
  };
  action?: string;
  alertId?: string;
  amount?: number;
  history?: Entry[];
};
export type RunSchedule = {
  kind: "按期执行" | "合并补跑" | "漏跑记录";
  currentSlot: number;
  intervalMs: number;
  missed?: { from: number; through: number; count: number };
  linkedId?: string;
  startedAt?: number;
  finishedAt?: number;
};
export type OperationClock = {
  period: number;
  next: number;
  active?: { id: string; pid: number; worker: string; until: number };
};
export type CertificateRunStep = Pick<Run,"id" | "at" | "result" | "detail"> & {
  operation: "inspect" | "issue" | "deploy";
  entry?: string;
};
export type Run = {
  inspectionPlan?: string;
  schedule?: RunSchedule;
  certificate?: { actor: string; trigger: CertificateRenewalResult["trigger"]; status: string; domain: string; server: string;
    steps: CertificateRunStep[]; endpoints?: CertificateEndpointEvidence[] };
  rule?: string;
  retrySafe?: boolean;
  review?: string;
  id: string;
  project: string;
  name: string;
  target: string;
  planned: number;
  at: number;
  result: "成功" | "异常" | "未运行" | "失败" | "结果未知" | "已停止";
  detail: string;
};
export type Point = { at: number; cpu: number; mem: number };
export type SshSnapshot = {
  at: number;
  samples: (Point & { disk: number; memoryAvailableKiB?: number })[];
  vcpu: number;
  memoryKiB: number;
  memoryUsedKiB?: number;
  rootDiskKiB: number;
  rootDiskUsedKiB?: number;
  privateIp?: string;
  publicIp?: string;
  uptimeSeconds: number;
  runningContainers?: number;
};
export type CloudMetric = "cpu" | "mem";
export type CloudSample = { at: number; cpu?: number; mem?: number };
export type IntervalPolicy = { key: number; urgent: number };
export type AlertPolicy = IntervalPolicy & {
  overrides: Record<string, IntervalPolicy>;
};
export type TaskPermission = {
  project: string;
  target: string;
  operation: string;
};
export type RunningTask = {
  id: string;
  lock: string;
  project: string;
  resource: string;
  name: string;
  actor: string;
  step: string;
  target?: string;
  reference?: string;
  started: number;
  controlled: boolean;
  required: TaskPermission[];
  sources?: string[];
  stop?: { grant: string; by: string; at: number; status: string };
};
export type DomainLeaf = { expires: number; fingerprint: string };
export type NginxInventory = {
  kind: "nginx-sites";
  instanceId: string;
  region: string;
  at: number;
  sources: {
    source: string;
    complete: boolean;
    configFiles: number;
    serverBlocks: number;
    unnamedBlocks: number;
    published: number[];
  }[];
  sites: {
    source: string;
    domain: string;
    ports: number[];
    files: string[];
    certs: DomainLeaf[];
    served: Record<string, string>;
  }[];
  dns: Record<string, boolean | null>;
  listeners?: {
    origin: string;
    source: string;
    port: number;
    containerPort: number;
    fingerprint?: string;
  }[];
};
export type EndpointCertificate = {
  at: number;
  leaf?: DomainLeaf;
  trusted?: boolean;
  matchesName?: boolean;
};
export type WecomWork = {
  id: string; actor: string; recipient: string; binding: string; at: number;
  body: string; locationRevision?: string; checkRevision?: string; confirmUntil?: number; attempts: number; next: number;
  delivery: "queued" | "sending" | "unknown";
} & ({incident: string; inboxPage?: never} | {inboxPage: number; incident?: never});
export type Workspace = {
  monitoring?: MonitoringState;
  wecomWork?: WecomWork[];
  wecomConfirmations?: {
    code: string; incident: string; actor: string; recipient: string; binding: string; expires: number;
    outcome: "待上线" | "误报"; note: string; revision: string;
  }[];
  taskReceipts?: Record<string, ServiceTaskReceipt>;
  wecomCallbackProof?: { binding: string; verifiedAt: number; claimedAt?: number };
  nginxInventories?: Record<string, NginxInventory>;
  endpointCertificates?: Record<string, EndpointCertificate>;
  certificateAutoRenew?: Record<string, boolean>;
  certificateRenewalRequests?: Record<string, { actor: string; at: number; kind?: CertificateRequestKind; batchId?: string }>;
  certificateRenewalResults?: Record<string, { requested?: CertificateRenewalResult; automatic?: CertificateRenewalResult }>;
  certificateBatches?: Record<string, CertificateBatchSubmission[]>;
  operationClocks?: Record<string, OperationClock>;
  riskOverrides?: Record<
    string,
    { settings: RiskSettings; version: string; saved: number }
  >;
  riskClock?: Record<string, { at: number; next: number; version: string }>;
  realm?: string;
  auditPolicy?: { days: number; source: "configuration" | "administrator" };
  watchLimitMs?: number;
  executing?: RunningTask[];
  policy?: AlertPolicy;
  projects: Project[];
  incidents: Incident[];
  resources: Resource[];
  runs: Run[];
  series: Record<string, Point[]>;
  updated: number;
  lastScheduled: number;
  sequence: number;
};
export type RiskSettings = {
  intervalSeconds?: number;
  validSeconds?: number;
  windowDays?: number;
  owner?: string;
  backup?: string;
  scopeType?: "account" | "instance";
};
export type Station = {
  inspections?: import("./inspections.ts").InspectionView;
  recentCertificateBatches?: CertificateBatchSubmission[];
  team?: boolean;
  cloudWorker?: number;
  archivedProjectNames?: Record<string,string>;
  memberWecom?: { enabled: boolean; status: string; detail: string; tone: Tone; needsBinding?: boolean };
  auditIncluded?: boolean;
  sourceId?: string;
  sources?: {id:string;name:string}[];
  wecomHandling?: { web: "值守 Mac" | "已登记 HTTPS 入口"; reply: "待配置" | "待企微验证" | "已验证"; transport?: "智能机器人长连接"; verifiedAt?: number; claimedAt?: number };
  personalWecom?: {
    at: number;
    ready: boolean;
    detail: string;
    providerCode?: number;
    needsTrustedIp?: string;
    mobileKnown: boolean;
    agentId?: string;
  };
  personalVoiceEnabled?: boolean;
  imageScanProjects?: string[];
  configDir: string;
  release?: string;
  administratorsView?: boolean;
  members?: string[];
  verification?: VerificationReport | null;
  watchLimitMs?: number;
  watch?: WatchReport | null;
  jobs?: number;
  probes?: number;
  accountBound?: boolean;
  ecs: string;
  codex: string;
  codexVersion: string;
  since: number;
  wecom: string;
  phone: string;
  routes: number;
  worker: number;
  operator: string;
  keyMinutes: number;
  urgentMinutes: number;
  nextRun: number;
};
export type WatchCheck = {
  name: "调度心跳" | "告警投递" | "本人企微" | "主机采集";
  status: "正常" | "观察中" | "异常" | "待核验";
  at: number;
  reason: string;
  firstFailure: number;
  detectedAt: number;
  recoveredAt: number;
  fallback?: string;
};
export type WatchReport = {
  at: number;
  status: "正常" | "观察中" | "异常" | "失联";
  reason: string;
  fallback: string;
  firstFailure?: number;
  detectedAt?: number;
  recoveredAt?: number;
  checks?: WatchCheck[];
  episodes?: Pick<WatchCheck, "name" | "firstFailure" | "detectedAt" | "recoveredAt" | "reason" | "fallback">[];
  limitMs?: number;
  fallbackConfigured?: boolean;
};
export type Snapshot = { mode: Mode; data: Workspace; station: Station; monitoring?: MonitoringView };
export type InventoryRead = "ok" | "not-found" | "unavailable";
export function emptyWorkspace(now = Date.now()): Workspace {
  return {
    projects: [],
    incidents: [],
    resources: [],
    runs: [],
    series: {},
    updated: now,
    lastScheduled: now,
    sequence: 0,
  };
}

export type CheckResult = {
  evidence?: { label: string; value: string }[];
  name: string;
  status: "通过" | "失败" | "待接入";
  environment: string;
  detail: string;
  elapsed: number;
};
export type VerificationReport = {
  id: string;
  started: number;
  finished: number;
  status: "运行中" | "完成" | "中断" | "有失败";
  checks: CheckResult[];
};
