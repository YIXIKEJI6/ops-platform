import { isIP } from "node:net";
import { isManagedHost, managedHostEntries } from "../src/domain/host-observation.ts";
import type { Incident, IncidentLocation, Resource, Workspace } from "../src/domain/model.ts";
import { accountMetric } from "../src/domain/monitoring.ts";
import type { LiveConfig } from "./config.ts";
import { incidentProbe } from "./incident-guide.ts";
import { domainName, inventoryKey } from "./domain-inventory.ts";
import { getScope } from "./risk-scopes.ts";
import { prepareHostDirectory } from "./team-host-directory.ts";

const sameTarget = (r: Resource, target: string) => r.id === target || r.code === target;
const bare = (value: string) => value.replace(/^\[|\]$/g, "");
const hostWithPort = (ip: string, port: number) => (isIP(ip) === 6 ? "[" + ip + "]" : ip) + ":" + port;

function endpoint(value: string) {
  const name = value.toLowerCase().replace(/\.$/, "");
  if (isIP(bare(name)) || (domainName(name) && !name.includes("*"))) return { name: bare(name), value };
  try {
    const url = new URL(value), name = bare(url.hostname.toLowerCase().replace(/\.$/, ""));
    if ((url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password &&
        (isIP(name) || domainName(name) && !name.includes("*"))) return { name, value: url.origin };
  } catch { /* 这是普通监控对象编号。 */ }
}

export function hostAddresses(rows: Resource[], monitors: LiveConfig["sshMonitors"]) {
  const addresses: IncidentLocation["hosts"][number]["addresses"] = [];
  const add = (label: string, value?: string) => {
    for (const part of value?.split(/[、,，\s]+/) ?? []) {
      const ip = bare(part);
      if (!isIP(ip) || addresses.some(a => a.ip === ip && (a.label === label || label === "SSH 接入 IP"))) continue;
      addresses.push({ label, ip });
    }
  };
  for (const row of rows) {
    for (const [label, value] of row.fields ?? [])
      if (label === "公网 IP" || label === "私网 IP") add(label, value);
    add("公网 IP", row.sshSnapshot?.publicIp);
    add("私网 IP", row.sshSnapshot?.privateIp);
  }
  for (const row of rows) {
    if (row.teamHost?.verified) add("SSH 接入 IP", row.teamHost.address);
    for (const monitor of monitors ?? [])
      if (monitor.project === row.project && row.id === "ecs/" + row.project + "/" + monitor.instanceId)
        add("SSH 接入 IP", monitor.host);
  }
  return addresses;
}

type Hosts = ReturnType<typeof managedHostEntries>;
type Job = NonNullable<LiveConfig["jobs"]>[number];
const normalizedDomain = (value?: string) => {
  const name = value?.toLowerCase().replace(/\.$/, "");
  return name && domainName(name) && !name.includes("*") ? name : undefined;
};

function certificateFor(a: Incident, rows: Resource[], jobs: Job[], canView: (target:string) => boolean, runs: Workspace["runs"]) {
  const matches = (r: Resource) => r.module === "domains" && r.group === "证书续期";
  const jobId = (j: Job) => "job/" + j.project + "/" + j.id;
  const registered = jobs.filter(j => j.id === a.target || jobId(j) === a.target);
  const stored = rows.find(r => matches(r) && (r.id === a.target || r.id === "job/" + a.project + "/" + a.target));
  const receipt = stored && (!stored.id.startsWith("job/") || canView(stored.code)) ? stored : undefined;
  const certAlert = a.rule === "证书续签失败";
  if (!certAlert && !registered.length && !receipt) return;
  // 续签故障标题由 recordRenewalAlert 写入。即使原任务被移除或同编号改绑，历史工单仍保留原域名。
  const historical = certAlert && a.title.endsWith(" · 证书续签失败")
    ? normalizedDomain(a.title.slice(0, -" · 证书续签失败".length)) : undefined;
  const receiptDomain = normalizedDomain(receipt?.execution?.domain ?? receipt?.certificateRenewal?.domain ?? receipt?.code);
  const history = runs.filter(r => r.project === a.project && r.target === a.target && r.certificate &&
    r.at >= a.first && r.at <= a.last && canView(r.target));
  const pastDomains = [...new Set(history.map(r => normalizedDomain(r.certificate?.domain)).filter(Boolean))];
  const knownDomain = historical ?? receiptDomain ?? (pastDomains.length === 1 ? pastDomains[0] : undefined);
  // 域名或证书台账行可能独立成单。只有同域名的唯一任务可以补全登记信息。
  const byDomain = !registered.length && (normalizedDomain(a.target) || receipt && !receipt.id.startsWith("job/"))
    ? jobs.filter(j => normalizedDomain(j.domain) === (knownDomain ?? normalizedDomain(a.target))) : [];
  const candidates = registered.length ? registered : byDomain;
  const job = candidates.length === 1 && canView(candidates[0].id) ? candidates[0] : undefined;
  const domain = knownDomain ?? normalizedDomain(job?.domain) ?? normalizedDomain(a.target);
  if (!domain) return {domain:undefined};
  const sameRegistration = !!job && normalizedDomain(job.domain) === domain;
  const registeredRow = sameRegistration ? rows.find(r => matches(r) && r.id === jobId(job)) : undefined;
  const evidence = registeredRow ?? receipt;
  const evidenceDomain = normalizedDomain(evidence?.execution?.domain ?? evidence?.certificateRenewal?.domain ?? evidence?.code);
  const receipts = history.filter(r => normalizedDomain(r.certificate?.domain) === domain)
    .sort((a,b) => b.at - a.at).map(r => r.certificate!);
  return {domain, job:sameRegistration ? job : undefined, receipts,
    receipt:evidenceDomain === domain || !evidenceDomain && sameRegistration ? evidence : undefined};
}

const normalizedIp = (ip:string) => isIP(ip) === 6 && !ip.includes("%") ? new URL("http://[" + ip + "]").hostname : ip;
const loopback = (ip:string) => ip.startsWith("127.") || normalizedIp(ip) === "[::1]" ||
  /^\[::ffff:7f[0-9a-f]{2}:/.test(normalizedIp(ip));
const bindingLabel = (name:string) => /^[\p{L}\p{N} _·.()（）-]{1,80}$/u.test(name) ? name : "TLS";

function certificateEntries(location: IncidentLocation, certificate: NonNullable<ReturnType<typeof certificateFor>>,
  hosts: Hosts, c: LiveConfig, canView: (target: string) => boolean) {
  const addresses = hosts.map(({primary,records}) => ({name:primary.name || primary.code, addresses:hostAddresses(records,c.sshMonitors)}));
  const hostFor = (ip:string) => {
    const matching = addresses.filter(row => row.addresses.some(a => normalizedIp(a.ip) === normalizedIp(ip)));
    return matching.length === 1 ? {host:matching[0].name} : matching.length > 1 ? {ambiguous:true} : {};
  };
  const {job,receipt} = certificate;
  const runs = certificate.receipts ?? [];
  const run = runs[0];
  // 管理适配器的 HTTP 路径、端口、SSH 身份及密钥不属于业务定位。
  const executor = job?.certificateSsh?.host ?? run?.server?.match(/^SSH · ([^ ]+)$/)?.[1];
  const issuerIp = executor && isIP(executor) && !loopback(executor) && canView(executor) ? executor : undefined;
  if (issuerIp) location.entries.push({label:"签发执行器 IP",value:issuerIp,role:"issuer",...hostFor(issuerIp)});
  else if (executor && isIP(executor) && loopback(executor))
    location.entries.push({label:"签发执行器",value:"值守机本机",role:"issuer"});
  else if (job?.endpoint) location.entries.push({label:"签发执行器",value:"已登记 HTTPS 执行器",role:"issuer"});

  const socket = (ip?:string, port?:number, knownIssuer = issuerIp) => {
    if (!ip || !isIP(ip) || !port || !Number.isInteger(port) || port < 1 || port > 65535) return;
    if (loopback(ip)) {
      const host = knownIssuer ? hostFor(knownIssuer) : {};
      return ["签发执行器本机", port + " 端口", knownIssuer, host.host,
        host.ambiguous ? "同址台账主机有多个" : undefined].filter(Boolean).join(" · ");
    }
    if (canView(ip)) return hostWithPort(ip,port);
  };
  const evidence = receipt?.certificateEvidence;
  const observed = evidence?.bindings ?? [];
  const endpoints = evidence?.endpoints ?? run?.endpoints ?? [];
  const observations = new Map<string,IncidentLocation["entries"][number]>();
  for (const b of [...endpoints,...observed]) {
    const value = socket(b.ip,b.port);
    if (!value || !b.name) continue;
    const proven = ("fingerprint" in b && !!b.fingerprint) || observed.includes(b as typeof observed[number]);
    const label = (proven ? "证书握手 · " : "登记复查入口 · ") + bindingLabel(b.name) +
      (b.ip && !loopback(b.ip) ? " IP" : "");
    observations.set(JSON.stringify([b.name,value]),{label,value,role:"observed"});
  }
  location.entries.push(...observations.values());
  // TLS 握手和站点文件只证明观测位置。部署对象须有同一次运行中指定入口的部署回执。
  const deployments = new Map<string,IncidentLocation["entries"][number]>();
  for (const receipt of runs) for (const step of receipt.steps ?? []) {
    if (step.operation !== "deploy" || !step.entry || deployments.has(step.entry)) continue;
    const matching = (receipt.endpoints ?? []).filter(b => b.name === step.entry);
    const b = matching.length === 1 ? matching[0] : undefined;
    const sourceIp = receipt.server?.match(/^SSH · ([^ ]+)$/)?.[1];
    const value = socket(b?.ip,b?.port, sourceIp && isIP(sourceIp) && !loopback(sourceIp) && canView(sourceIp) ? sourceIp : "");
    if (b?.ip && !value) continue;
    deployments.set(step.entry,{label:"部署回执 · " + bindingLabel(step.entry),
      value:[step.result,value ?? "当次入口地址待核对"].join(" · "),role:"deployment",
      ...(b?.ip && !loopback(b.ip) && value ? hostFor(b.ip) : {})});
  }
  location.entries.push(...deployments.values());
}

/** 只读投影。调用前资源已按当前账号和成员权限筛选，下一步会清除原始盘点。 */
export function attachIncidentLocations(s: Workspace, c: LiveConfig, canView: (project: string, target: string) => boolean) {
  const resources = Map.groupBy(s.resources, row => row.project);
  const hostRows = s.resources.filter(isManagedHost).map(r => ({...r}));
  prepareHostDirectory(hostRows, c.sshMonitors);
  const hosts = Map.groupBy(managedHostEntries(hostRows), entry => entry.primary.project);
  const projects = new Map(s.projects.map(p => [p.id,p.name]));
  for (const a of s.incidents) {
    const location: IncidentLocation = {hosts:[],entries:[],scope:"unknown",projectName:projects.get(a.project)};
    a.location = location;
    if (a.monitoring ? accountMetric(a.monitoring.metric) :
        a.rule === "云侧欠费" && getScope(s, c, a).settings.scopeType === "account") {
      location.scope = "account";
      continue;
    }
    resolveIncident(a, resources.get(a.project) ?? [], hosts.get(a.project) ?? [], s, c,
      target => target === a.target || canView(a.project,target),location);
  }
}

function resolveIncident(a: Incident, rows: Resource[], hosts: Hosts, s: Workspace, c: LiveConfig,
  canView: (target: string) => boolean, location: IncidentLocation) {
  const project = a.project;
  const exact = rows.filter(r => sameTarget(r,a.target));
  const route = c.routes?.find(r => r.project === project && r.target === a.target && r.rule === a.rule);
  const serviceHosts = new Set(exact.flatMap(r =>
    [r.dockerService?.instanceId, r.module === "domains" ? undefined : r.sshInventoryHost]));
  if (route?.dockerHealth) serviceHosts.add(route.dockerHealth.instanceId);
  const probe = incidentProbe(a,c);
  const certificate = certificateFor(a,rows,(c.jobs ?? []).filter(j => j.project === project && j.kind === "certificate"),canView,s.runs);
  const entry = endpoint(certificate?.domain ?? probe?.url ?? a.target);
  const domain = entry && !isIP(entry.name) && canView(entry.name) ? entry.name : undefined;
  location.domain = domain;
  location.certificate = certificate ? true : undefined;
  const services = [...new Set([
    ...(c.expectedServices ?? []).filter(s => s.project === project && s.target === a.target).map(s => s.name),
    ...exact.filter(r => r.group === "项目服务").map(r => r.name),
  ].filter(name => name && name !== a.target))];
  location.objectName = certificate ? domain : services.length === 1 ? services[0] : undefined;
  const inventoryHosts = new Set((domain ? rows : []).flatMap(r => {
    if (r.module !== "domains" || !["域名绑定","证书续期"].includes(r.group) || normalizedDomain(r.code) !== domain) return [];
    const refs = r.sshInventoryHost ? [r.sshInventoryHost] : (r.fields ?? []).filter(([k]) => k === "来源主机").map(([,v]) => v.split(" · ")[0]);
    return refs;
  }));
  let directHost = false;
  for (const {primary, records} of hosts) {
    const sources: string[] = [];
    if (records.some(r => sameTarget(r,a.target))) {
      sources.push("监控对象");
      location.objectName ??= primary.name || primary.code;
    } else if (records.some(r => serviceHosts.has(r.id) || serviceHosts.has(r.code))) sources.push("服务或采集绑定");
    if (sources.length) directHost = true;
    const inventory = domain && records.some(r => inventoryHosts.has(r.id) || inventoryHosts.has(r.code));
    const nginx = domain && records.some(r => r.group === "ECS 主机" &&
      s.nginxInventories?.[inventoryKey(project,r.code)]?.sites.some(site => normalizedDomain(site.domain) === domain));
    if (nginx) sources.push("Nginx 站点配置");
    else if (inventory) sources.push("站点配置");
    if (sources.length) location.hosts.push({ name:primary.name || primary.code, addresses:hostAddresses(records,c.sshMonitors), sources });
  }
  if (entry && (domain || isIP(entry.name) && canView(entry.name)) && (probe || certificate || !directHost)) {
    location.entries.push({label:isIP(entry.name) ? "登记入口 IP" : "登记入口",value:entry.value,role:"entry"});
    location.objectName ??= domain ?? entry.value;
  }
  if (domain && certificate) certificateEntries(location,certificate,hosts,c,canView);
  if (!location.objectName && !certificate && exact.length === 1) location.objectName = exact[0].name;
  location.scope = directHost ? "hosts" : location.entries.length || location.hosts.length ? "entry" : "unknown";
}
