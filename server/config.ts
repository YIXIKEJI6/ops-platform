import { readFileSync, existsSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type {
  CloudMetric,
  Project,
  RiskSettings,
  Notice,
} from "../src/domain/model.ts";
import { validateJobs, type Job } from "./operations.ts";
import { validateProbes, type Probe } from "./probes.ts";
import { validImageHost, type ImageHost } from "./image-inventory.ts";
import { validSsh, type SshHost } from "./ssh.ts";
import { isRisk } from "./risk-scopes.ts";
import { domainName } from "./domain-inventory.ts";
import { validTaskReceiptSource, type TaskReceiptSource } from "./task-receipts.ts";
export type LiveConfig = {
  operator: string;
  workbenchOrigin?: string;
  keyMinutes: number;
  notificationChannels?: {
    key: Notice["channel"][];
    urgent: Notice["channel"][];
  };
  urgentMinutes: number;
  projects: Project[];
  ecs?: {
    project: string;
    region: string;
    instances: string[];
    cloudMonitor?: boolean;
    snapshotDisks?: Record<string, string[]>;
  }[];
  readers?: string[];
  ssh?: SshHost[];
  sshMonitors?: {
    project: string;
    instanceId: string;
    host: string;
    port: number;
    user: string;
    seconds: number;
    knownHostsFile: string;
    identityFile?: string;
    nginx?: { seconds: number; origins: string[] };
  }[];
  imageHosts?: ImageHost[];
  administrators?: string[];
  costReaders?: string[];
  accountBilling?: boolean;
  billingAlertProject?: string;
  billingCycle?: string;
  accountId?: string;
  retentionDays?: number;
  expiryWindowDays?: number;
  riskScopes?: (RiskSettings & {
    project: string;
    target: string;
    source?: { endpoint: string; tokenEnv: string };
  })[];
  jobs?: Job[];
  probes?: Probe[];
  auditProjects?: string[];
  handover?: {
    project: string;
    name: string;
    url: string;
    bucket?: string;
    region?: string;
  }[];
  roleGrants?: {
    member: string;
    project: string;
    target: string;
    operation: string;
  }[];
  contacts: Record<string, { userId?: string; phone?: string }>;
  /** 旧告警中的项目值守别名，仅用于显示姓名。 */
  incidentDisplayAliases?: { project: string; actor: string; corp: string; userid: string }[];
  expectedServices?: {
    project: string;
    target: string;
    name: string;
    reason?: string;
    taskReceipt?: true | TaskReceiptSource;
  }[];
  routes: {
    project: string;
    target: string;
    rule: string;
    cloudMetric?: CloudMetric;
    sshMetric?: "cpu" | "mem" | "disk";
    dockerHealth?: {
      instanceId: string;
      composeProject: string;
      service: string;
      dataDirectory?: string;
      usePgdata?: boolean;
      minRunning: number;
      level: "关键" | "紧急";
    };
    threshold?: {
      key: number;
      urgent: number;
      direction: "above" | "below";
      unit: string;
    };
  }[];
};
export function readConfig(
  path = process.env.OPS_CONFIG ?? resolve(".local/integrations.json"),
): LiveConfig {
  const empty: LiveConfig = {
    operator: "",
    keyMinutes: 0,
    urgentMinutes: 0,
    projects: [],
    contacts: {},
    routes: [],
  };
  if (!existsSync(path)) return empty;
  const c = JSON.parse(readFileSync(path, "utf8")) as LiveConfig;
  const valid = (n: number) => Number.isInteger(n) && n > 0 && n <= 1440;
  if (
    !valid(c.keyMinutes) ||
    !valid(c.urgentMinutes) ||
    c.urgentMinutes > c.keyMinutes ||
    !Array.isArray(c.projects) ||
    !Array.isArray(c.routes) ||
    !c.contacts
  )
    throw Error("接入配置缺少有效时限、项目、责任人或规则。");
  if (c.workbenchOrigin) {
    const u = new URL(c.workbenchOrigin);
    if (u.protocol !== "https:" || u.username || u.password || u.pathname !== "/" || u.search || u.hash)
      throw Error("企微工作台入口须为已部署的 HTTPS 站点根地址。");
    c.workbenchOrigin = u.origin;
  }
  for (const p of c.projects) {
    if (!p.id || !p.name) throw Error("项目编号和名称不能为空。");
    if (p.personal !== undefined && typeof p.personal !== "boolean")
      throw Error("个人通知模式无效。");
    if (
      p.personal &&
      (!p.owner || !Object.hasOwn(c.contacts, p.owner) || p.backup)
    )
      throw Error("个人通知项目只需登记本人的接收身份。");
    const routes = c.routes.filter((r) => r.project === p.id);
    const hasTasks = [...(c.jobs ?? []), ...(c.probes ?? [])].some(
      (x) => x.project === p.id,
    );
    const riskOnly =
      routes.length > 0 && routes.every((r) => isRisk(r.rule)) && !hasTasks;
    const inventoryOnly =
      !routes.length && !hasTasks && c.ecs?.some((e) => e.project === p.id);
    if (
      !p.personal &&
      !riskOnly &&
      !inventoryOnly &&
      (!c.contacts[p.owner] || !c.contacts[p.backup] || p.owner === p.backup)
    )
      throw Error("项目需配置两位不同的已登记值守人员。");
  }
  for (const r of c.routes)
    if (!r.target || !r.rule || !c.projects.some((p) => p.id === r.project))
      throw Error("检查范围必须关联已登记的项目、对象与规则。");
  if (
    c.ecs &&
    (!Array.isArray(c.ecs) ||
      c.ecs.some(
        (x) =>
          !c.projects.some((p) => p.id === x.project) ||
          !/^([a-z]{2})-[a-z0-9-]+$/.test(x.region) ||
          (x.cloudMonitor !== undefined &&
            typeof x.cloudMonitor !== "boolean") ||
          !Array.isArray(x.instances) ||
          !x.instances.length ||
          x.instances.some((i) => !/^i-[a-z0-9]+$/.test(i)),
      ))
  )
    throw Error("ECS 只读接入需要项目、地域及明确的实例编号。");
  for (const item of c.ecs ?? []) {
    const plan = item.snapshotDisks;
    if (plan !== undefined && (!plan || typeof plan !== "object" || Array.isArray(plan) ||
      Object.entries(plan).some(([instance, disks]) => !item.instances.includes(instance) || !Array.isArray(disks) ||
        !disks.length || disks.length > 64 || new Set(disks).size !== disks.length ||
        disks.some((id) => typeof id !== "string" || !/^d-[a-z0-9]{1,48}$/.test(id)))))
      throw Error("快照清单必须限定在已登记实例及其明确的源盘 ID。");
  }
  if (
    c.readers &&
    (!Array.isArray(c.readers) ||
      c.readers.some((id) => !c.projects.some((p) => p.id === id)))
  )
    throw Error("只读项目范围必须为已登记的项目。");
  const ids = c.projects.map((p) => p.id);
  const monitors = c.sshMonitors ?? [];
  const absoluteFile = (file: string) => typeof file === "string" && isAbsolute(file) && !/[%\\"\r\n]/.test(file);
  if (!Array.isArray(monitors) || monitors.some((m) =>
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(m.project) ||
    !c.ecs?.some((e) => e.project === m.project && e.instances.includes(m.instanceId)) ||
    !/^[a-zA-Z0-9][a-zA-Z0-9.:-]{0,250}$/.test(m.host) || !/^[a-z_][a-z0-9_-]{0,31}$/.test(m.user) ||
    !Number.isInteger(m.port) || m.port < 1 || m.port > 65535 ||
    !Number.isInteger(m.seconds) || m.seconds < 30 || m.seconds > 3600 ||
    !absoluteFile(m.knownHostsFile) || (m.identityFile !== undefined && !absoluteFile(m.identityFile)) ||
    monitors.filter((x) => x.instanceId === m.instanceId && x.project === m.project).length !== 1))
    throw Error("SSH 持续采集需要唯一的登记实例、固定主机公钥和有效周期。");
  if (
    c.notificationChannels &&
    [c.notificationChannels.key, c.notificationChannels.urgent].some(
      (ch) =>
        !Array.isArray(ch) ||
        !ch.length ||
        ch.some((v) => !["企业微信", "语音电话"].includes(v)) ||
        new Set(ch).size !== ch.length,
    )
  )
    throw Error("告警分级渠道配置无效。");
  if (
    new Set(ids).size !== ids.length ||
    (c.accountId && !/^\d{8,24}$/.test(c.accountId)) ||
    (c.billingAlertProject !== undefined && !ids.includes(c.billingAlertProject)) ||
    (c.billingCycle && !/^20\d{2}-(0[1-9]|1[012])$/.test(c.billingCycle)) ||
    (c.retentionDays !== undefined &&
      (!Number.isSafeInteger(c.retentionDays) ||
        c.retentionDays < 1 ||
        c.retentionDays > 3650)) ||
    (c.costReaders ?? []).some((v) => !ids.includes(v)) ||
    (c.auditProjects ?? []).some((v) => !ids.includes(v)) ||
    (c.roleGrants ?? []).some(
      (g) =>
        !ids.includes(g.project) ||
        !c.contacts[g.member] ||
        !g.target ||
        !g.operation,
    ) ||
    (c.handover ?? []).some((h) => {
      try {
        const u = new URL(h.url);
        return (
          !ids.includes(h.project) ||
          !h.name ||
          [h.bucket, h.region].some(
            (v) =>
              v !== undefined &&
              (typeof v !== "string" || !/^[a-z0-9][a-z0-9._-]{0,80}$/.test(v)),
          ) ||
          !["http:", "https:"].includes(u.protocol) ||
          !!(u.search || u.hash || u.username || u.password)
        );
      } catch {
        return true;
      }
    })
  )
    throw Error("接入的账号、授权范围或数据规则无效。");
  if (
    (c.expectedServices ?? []).some(
      (e) => !ids.includes(e.project) || !e.target || !e.name,
    )
  )
    throw Error("预期服务清单缺少项目或对象");
  for (const e of c.expectedServices ?? []) {
    if (e.taskReceipt === undefined) continue;
    if ((e.taskReceipt !== true && !validTaskReceiptSource(e.taskReceipt)) ||
        c.expectedServices!.filter((other) => other.project === e.project && other.target === e.target).length !== 1)
      throw Error("业务任务核验需要唯一的登记服务、固定的单笔只读查询和明确的结果字段。");
  }
  for (const r of c.routes) {
    const t = r.threshold;
    if (r.dockerHealth !== undefined) {
      const h = r.dockerHealth;
      const label = (s: unknown) => typeof s === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(s);
      if (!h || !label(h.composeProject) || !label(h.service) || !Number.isInteger(h.minRunning) ||
          (h.dataDirectory !== undefined && (typeof h.dataDirectory !== "string" || h.dataDirectory.length > 180 ||
            !/^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+$/.test(h.dataDirectory))) ||
          (h.usePgdata !== undefined && (typeof h.usePgdata !== "boolean" || !h.dataDirectory)) ||
          h.minRunning < 1 || h.minRunning > 10000 || !["关键", "紧急"].includes(h.level) ||
          !monitors.some((m) => m.project === r.project && m.instanceId === h.instanceId) ||
          t || r.cloudMetric || r.sshMetric || isRisk(r.rule) ||
          c.routes.some((other) => other !== r && other.project === r.project &&
            (other.target === r.target || (other.dockerHealth?.instanceId === h.instanceId && other.dockerHealth?.composeProject === h.composeProject && other.dockerHealth?.service === h.service))) ||
          c.probes?.some((p) => p.project === r.project && p.target === r.target))
        throw Error("容器自检需要登记主机、唯一的 Compose 服务、运行数量及告警等级。");
    }
    if (r.sshMetric !== undefined && (
      !["cpu", "mem", "disk"].includes(r.sshMetric) || r.cloudMetric !== undefined || !t || t.unit !== "%" ||
      Math.min(t.key, t.urgent) < 0 || Math.max(t.key, t.urgent) > 100 || isRisk(r.rule) ||
      !monitors.some((m) => m.project === r.project && m.instanceId === r.target) ||
      c.routes.some((other) => other !== r && other.project === r.project && other.target === r.target && other.rule === r.rule)))
      throw Error("SSH 指标阈值需要已登记的采集主机、独立规则及百分比阈值。");
    if (
      r.cloudMetric !== undefined &&
      (!["cpu", "mem"].includes(r.cloudMetric) ||
        !t ||
        t.unit !== "%" ||
        Math.min(t.key, t.urgent) < 0 ||
        Math.max(t.key, t.urgent) > 100 ||
        !c.ecs?.some(
          (e) =>
            e.cloudMonitor &&
            e.project === r.project &&
            e.instances.includes(r.target),
        ) ||
        c.routes.some(
          (other) =>
            other !== r &&
            other.project === r.project &&
            other.target === r.target &&
            other.rule === r.rule,
        ) ||
        isRisk(r.rule))
    )
      throw Error("云监控阈值需要已启用的实例、独立规则和百分比阈值。");
    if (
      t &&
      (!Number.isFinite(t.key) ||
        !Number.isFinite(t.urgent) ||
        !["above", "below"].includes(t.direction) ||
        !t.unit ||
        (t.direction === "above" ? t.urgent < t.key : t.urgent > t.key))
    )
      throw Error("风险分级阈值或单位无效");
  }
  if ((c.imageHosts ?? []).some((h) => !validImageHost(h, c)))
    throw Error("镜像发现的对象或规则配置无效。");
  if ((c.ssh ?? []).some((h) => !validSsh(h, c)))
    throw Error("SSH 资产或固定主机凭据配置无效。");
  const jobs = c.jobs ?? [],
    prepared: Job[] = [];
  for (const j of jobs) {
    if (j.kind !== "image") {
      prepared.push(j);
      continue;
    }
    if (prepared.some((x) => x.project === j.project && x.id === j.id))
      continue;
    const copies = jobs.filter((x) => x.project === j.project && x.id === j.id);
    let issue = copies.length > 1 ? "同一对象含多条清理规则，须先处理冲突" : "";
    try {
      validateJobs([j], ids);
    } catch {
      issue =
        issue || "镜像范围、巡检周期、执行时段、回滚保留配置或执行器信息不完整";
    }
    if (issue && j.id && ids.includes(j.project))
      prepared.push({
        ...j,
        configurationIssue: issue,
        automatic: false,
        minutes: j.minutes > 0 ? j.minutes : 60,
      });
    else prepared.push(j);
  }
  validateJobs(
    prepared.filter((j) => !j.configurationIssue),
    ids,
  );
  c.jobs = prepared;
  validateProbes(c.probes ?? [], c);
  for (const m of monitors) {
    if (m.nginx === undefined) continue;
    const plan = m.nginx;
    const origins = (c.probes ?? []).filter((p) => p.project === m.project)
      .map((p) => new URL(p.url)).filter((u) => u.protocol === "https:")
      .map((u) => u.origin);
    if (!plan || !Number.isSafeInteger(plan.seconds) || plan.seconds < m.seconds ||
      plan.seconds > 86400 || !Array.isArray(plan.origins) || plan.origins.length > 8 ||
      new Set(plan.origins).size !== plan.origins.length ||
      plan.origins.some((origin) => !origins.includes(origin) || !domainName(new URL(origin).hostname)))
      throw Error("Nginx 入口巡检需要本项目已登记的 HTTPS 域名和有效周期。");
  }
  return c;
}
