import type { LiveConfig } from "./config.ts";
import { isActiveIncident, type Workspace } from "../src/domain/model.ts";

// 项目目录只按仍在使用的对象计算。历史单据、执行记录、读数和操作审计均可独立回查。
export function currentProjectIds(s:Workspace, config:LiveConfig, inspectionProjects:Iterable<string>) {
  const ids=new Set(inspectionProjects);
  for (const section of [config.ecs,config.ssh,config.sshMonitors,config.imageHosts,config.probes,config.jobs,
    config.handover,config.expectedServices,config.routes,config.riskScopes]) {
    for (const item of section ?? []) ids.add(item.project);
  }
  if (config.accountBilling && config.billingAlertProject) ids.add(config.billingAlertProject);
  for (const r of s.resources) {
    if (r.module==="audit") continue;
    if (r.module==="access" && !["待审批","待生效","已生效","已限制","角色生效"].includes(r.status)) continue;
    ids.add(r.project);
  }
  for (const rule of Object.values(s.monitoring?.rules ?? {})) if (rule.removedAt===undefined) ids.add(rule.project);
  for (const a of s.incidents) if (isActiveIncident(a)) ids.add(a.project);
  for (const job of s.executing ?? []) ids.add(job.project);
  return ids;
}
