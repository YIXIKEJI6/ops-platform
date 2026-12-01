import type { Workspace } from "../src/domain/model.ts";
import type { LiveConfig } from "./config.ts";
import { demoProjects } from "./fixtures.ts";
import { projectRiskRows, riskKey } from "./risk-scopes.ts";

const portal = demoProjects.find((p) => p.id === "portal")!,
  warehouse = demoProjects.find((p) => p.id === "warehouse")!;
const expiry = {
  project: portal.id,
  target: "ecs-portal-03",
  rule: "实例到期",
};
const account = {
  project: warehouse.id,
  target: "主业务账号",
  rule: "云侧欠费",
};
export const demoRiskConfig: LiveConfig = {
  operator: "演示管理员",
  administrators: ["演示管理员"],
  keyMinutes: 15,
  urgentMinutes: 5,
  projects: demoProjects,
  contacts: Object.fromEntries(
    ["演示管理员", ...demoProjects.flatMap((p) => [p.owner, p.backup])].map(
      (name) => [name, {}],
    ),
  ),
  routes: [expiry, account],
  riskScopes: [
    {
      ...expiry,
      scopeType: "instance",
      intervalSeconds: 300,
      validSeconds: 1200,
      windowDays: 7,
      owner: portal.owner,
      backup: portal.backup,
    },
    {
      ...account,
      scopeType: "account",
      intervalSeconds: 180,
      validSeconds: 900,
      owner: warehouse.owner,
      backup: warehouse.backup,
    },
  ],
};
export function projectDemoRisks(s: Workspace) {
  const projected: Workspace = { ...s, resources: [] };
  projectRiskRows(projected, demoRiskConfig);
  for (const route of demoRiskConfig.routes) {
    const settings = projected.resources.find((r) => r.id === riskKey(route));
    const existing = s.resources.find(
      (r) => r.group === "停服风险" && r.code === route.target,
    );
    if (!existing || !settings?.riskScope) continue;
    existing.project = route.project;
    existing.riskScope = settings.riskScope;
    existing.owner = settings.owner;
    existing.fields = [
      ...settings.fields.filter(
        ([k]) => !["最近计划核查", "下次计划核查"].includes(k),
      ),
      ...existing.fields,
    ];
    if (!settings.riskScope.enabled) {
      existing.status = "待配置";
      existing.tone = "warn";
      delete existing.action;
    } else if (
      route.rule === "实例到期" &&
      existing.status === "待处理" &&
      settings.riskScope.settings.windowDays! < 7
    ) {
      existing.status = "窗口外";
      existing.tone = "info";
    }
  }
  delete s.riskOverrides;
  delete s.riskClock;
}
