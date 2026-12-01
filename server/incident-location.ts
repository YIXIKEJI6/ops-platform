import { isIP } from "node:net";
import { isManagedHost, managedHostEntries } from "../src/domain/host-observation.ts";
import type { Incident, IncidentLocation, Resource, Workspace } from "../src/domain/model.ts";
import { accountMetric } from "../src/domain/monitoring.ts";
import type { LiveConfig } from "./config.ts";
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

function hostAddresses(rows: Resource[], monitors: LiveConfig["sshMonitors"]) {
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

/** 只读投影。调用前资源已按当前账号和成员权限筛选，下一步会清除原始盘点。 */
export function attachIncidentLocations(s: Workspace, c: LiveConfig, canView: (project: string, target: string) => boolean) {
  const resources = new Map<string, Resource[]>();
  for (const row of s.resources) {
    const list = resources.get(row.project) ?? [];
    if (!list.length) resources.set(row.project, list);
    list.push(row);
  }
  const hostRows = s.resources.filter(isManagedHost).map(r => ({...r}));
  prepareHostDirectory(hostRows, c.sshMonitors);
  const hosts = new Map<string, ReturnType<typeof managedHostEntries>>();
  for (const entry of managedHostEntries(hostRows)) {
    const project = entry.primary.project, list = hosts.get(project) ?? [];
    if (!list.length) hosts.set(project, list);
    list.push(entry);
  }

  for (const a of s.incidents) {
    const location: IncidentLocation = { hosts: [], entries: [], scope: "unknown" };
    a.location = location;
    if (a.monitoring ? accountMetric(a.monitoring.metric) :
        a.rule === "云侧欠费" && getScope(s, c, a).settings.scopeType === "account") {
      location.scope = "account";
      continue;
    }
    const rows = resources.get(a.project) ?? [];
    resolveIncident(a, rows, hosts.get(a.project) ?? [], s, c,
      (target) => target === a.target || canView(a.project, target), location);
  }
}

function resolveIncident(a: Incident, rows: Resource[], hosts: ReturnType<typeof managedHostEntries>, s: Workspace,
  c: LiveConfig, canView: (target: string) => boolean, location: IncidentLocation) {
  const project = a.project;
  const route = c.routes?.find(r => r.project === project && r.target === a.target && r.rule === a.rule);
  const serviceHosts = new Set(rows.filter(r => sameTarget(r, a.target)).flatMap(r =>
    [r.dockerService?.instanceId, r.module === "domains" ? undefined : r.sshInventoryHost]));
  if (route?.dockerHealth) serviceHosts.add(route.dockerHealth.instanceId);
  const probe = c.probes?.find(p => p.project === project && p.target === a.target && p.rule === a.rule);
  const job = c.jobs?.find(j => j.project === project && j.id === a.target && j.kind === "certificate");
  const entry = endpoint(probe?.url ?? job?.domain ?? a.target);
  const domain = entry && !isIP(entry.name) && canView(entry.name) ? entry.name : undefined;
  const matchedHosts = new Set((domain ? rows : []).flatMap(r =>
    r.module === "domains" && r.group === "域名绑定" && r.code === domain && r.sshInventoryHost
      ? [r.sshInventoryHost] : []));

  let directHost = false;
  for (const {primary, records} of hosts) {
    const sources: string[] = [];
    if (records.some(r => sameTarget(r, a.target))) sources.push("监控对象");
    else if (records.some(r => serviceHosts.has(r.id) || serviceHosts.has(r.code))) sources.push("服务或采集绑定");
    if (sources.length) directHost = true;
    if (domain && records.some(r => matchedHosts.has(r.id) || (r.group === "ECS 主机" &&
        s.nginxInventories?.[inventoryKey(project, r.code)]?.sites.some(site => site.domain === domain))))
      sources.push("Nginx 站点配置");
    if (sources.length) location.hosts.push({ name: primary.name || primary.code, addresses: hostAddresses(records, c.sshMonitors), sources });
  }

  if (entry && (!isIP(entry.name) ? !!domain : canView(entry.name)) && (probe || job || !directHost))
    location.entries.push({ label: isIP(entry.name) ? "登记入口 IP" : "登记入口", value: entry.value });
  if (job && domain) {
    const row = rows.find(r => r.id === "job/" + project + "/" + job.id);
    const bindings = row?.certificateEvidence?.bindings ?? [];
    for (const binding of bindings)
      location.entries.push({ label: "证书握手 · " + binding.name + " IP", value: hostWithPort(binding.ip, binding.port) });
    const executor = job.certificateSsh?.host;
    if (executor && isIP(executor) && !bindings.some(binding => binding.ip === executor))
      location.entries.push({ label: "签发执行器 IP", value: executor });
  }
  location.scope = directHost ? "hosts" : location.entries.length || location.hosts.length ? "entry" : "unknown";
}
