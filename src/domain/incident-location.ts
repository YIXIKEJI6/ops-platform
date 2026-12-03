import type { Incident, IncidentLocation } from "./model.ts";

type Host = IncidentLocation["hosts"][number];
type Entry = IncidentLocation["entries"][number];
const directlyBound = (host: Host) => host.sources.some(source => source === "监控对象" || source === "服务或采集绑定");
const hostLine = ({name, addresses, sources}: Host) => [
  "服务器 " + name,
  ...(addresses.length ? addresses.map(({label, ip}) => label + " " + ip) : ["IP 待核对"]),
  ...(sources.length ? [sources.join("、")] : []),
].join(" · ");
const entryLine = (entry: Entry) => entry.label + " " + entry.value;

export function incidentLocationLines(incident: Pick<Incident, "location">) {
  const location = incident.location;
  if (!location || location.scope === "unknown") return ["服务器与 IP 待核对"];
  if (location.scope === "account") return ["云账号级 · 未定位到单台服务器及 IP"];
  return [...location.hosts.map(hostLine), ...location.entries.filter(e => e.role !== "deployment").map(entryLine),
    ...(location.scope === "entry" && !location.certificate ? ["入口后端服务器待核对"] : [])];
}

const describe = (e: Entry) => [entryLine(e), e.host ? "同址台账主机 " + e.host :
  e.ambiguous ? "同址台账主机有多个，归属待核对" : ""].filter(Boolean).join(" · ");

/** 所有关联信息由服务端按本次查看者权限重建。旧快照仍能展示原有的主机、入口和待核对项。 */
export function incidentContext(a: Pick<Incident, "location" | "project" | "target">) {
  const l = a.location;
  const hosts = l?.hosts ?? [], entries = l?.entries ?? [];
  const deployment = entries.filter(e => e.role === "deployment").map(describe);
  const issuer = entries.filter(e => e.role === "issuer" || (!e.role && e.label.startsWith("签发执行器"))).map(describe);
  const siteHosts = hosts.filter(h => h.sources.some(s => s.includes("站点配置"))).map(hostLine);
  const observed = [
    ...entries.filter(e => e.role === "entry" || e.role === "observed" || !e.role && !e.label.startsWith("签发执行器")).map(entryLine),
    ...siteHosts,
  ];
  const unknown: string[] = [];
  if (l?.certificate && l.domain) {
    if (!deployment.length) unknown.push("证书部署入口待核对");
    if (!issuer.length) unknown.push("签发执行器待核对");
  } else if (!l || l.scope === "unknown" || l.scope === "account") unknown.push(...incidentLocationLines(a));
  else if (l.scope === "entry") unknown.push("入口后端服务器待核对");
  return {project:l?.projectName ?? a.project, object:l?.objectName ?? a.target, domain:l?.domain,
    hosts:hosts.filter(directlyBound).map(hostLine), siteHosts, observed, deployment, issuer, unknown};
}
