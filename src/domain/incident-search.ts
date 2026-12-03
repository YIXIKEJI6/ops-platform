import { incidentContext } from "./incident-location.ts";
import type { Incident } from "./model.ts";

/** 仅以当前成员已经能看到的告警和定位字段作为搜索索引。 */
export function incidentSearchRecord(a: Incident, projectName?: string) {
  const context = incidentContext(a);
  const project = projectName || context.project;
  const label = [project, context.object].filter(Boolean).join(" · ");
  const terms = [a.id, a.target, a.title, a.guide?.headline, label, context.domain,
    ...context.hosts, ...context.observed, ...context.deployment, ...context.issuer];
  return {label, text: terms.filter(Boolean).join(" ").toLowerCase()};
}
