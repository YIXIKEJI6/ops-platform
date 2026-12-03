import { incidentContext } from "./incident-location.ts";
import { isActiveIncident, type Incident } from "./model.ts";

/** 列表先显示可定位的主机，详情保留每一种经授权的依据。 */
export function incidentScopeView(incident: Incident, detailed = false) {
  const scope = incidentContext(incident);
  const unconfirmed = (!incident.location || incident.location.scope === "unknown") &&
    !incident.location?.objectName && !scope.domain;
  const objectLabel = unconfirmed ? "监控对象编号" : incident.location?.scope === "account" ? "云账号" : "故障对象";
  const object = unconfirmed ? scope.object + " · 业务对象待核对" :
    scope.domain && !scope.object.toLowerCase().includes(scope.domain.toLowerCase()) ? scope.object + " · " + scope.domain : scope.object;
  const observed = scope.observed.filter(line => line !== "登记入口 " + scope.domain);
  const all = [...scope.hosts, ...scope.siteHosts, ...observed, ...scope.deployment, ...scope.issuer, ...scope.unknown];
  const groups = [scope.hosts, scope.siteHosts, scope.deployment, scope.issuer, observed, scope.unknown];
  const first = groups.find(group => group.length) ?? [];
  const compact = first.length ? [first[0] + (first.length > 1 ? "（另有 " + (first.length - 1) + " 项）" : "")] : [];
  const locations = [...new Set(detailed ? all : compact)];
  const step = isActiveIncident(incident) ? (incident.guide?.steps[0] || incident.guide?.strategy) : undefined;
  return {project: scope.project, objectLabel, object, locations, step};
}
