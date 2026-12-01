import type { Incident } from "./model.ts";

export function incidentLocationLines(incident: Pick<Incident, "location">) {
  const location = incident.location;
  if (!location || location.scope === "unknown") return ["服务器与 IP 待核对"];
  if (location.scope === "account") return ["云账号级 · 未定位到单台服务器及 IP"];
  const hosts = location.hosts.map(({name, addresses, sources}) => [
    "服务器 " + name,
    ...(addresses.length ? addresses.map(({label, ip}) => label + " " + ip) : ["IP 待核对"]),
    ...(sources.length ? [sources.join("、")] : []),
  ].join(" · "));
  const entries = location.entries.map(({label, value}) => label + " " + value);
  return [...hosts, ...entries, ...(location.scope === "entry" ? ["入口后端服务器待核对"] : [])];
}
