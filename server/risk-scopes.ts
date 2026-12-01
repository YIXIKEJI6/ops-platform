import { createHash, randomUUID } from "node:crypto";
import { isActiveIncident } from "../src/domain/model.ts";
import type {
  Incident,
  Resource,
  RiskSettings,
  Workspace,
} from "../src/domain/model.ts";
import type { LiveConfig } from "./config.ts";
import { authority } from "./access.ts";
import { audit, Problem } from "./rules.ts";
import { validEndpoint } from "./operations.ts";

export type RiskRoute = { project: string; target: string; rule: string };
export const isRisk = (rule: string) =>
  rule === "实例到期" || rule === "云侧欠费";
export const scopeKey = (r: Pick<RiskRoute, "project" | "target">) =>
  JSON.stringify([r.project, r.target]);
export const riskKey = (r: RiskRoute) =>
  "risk/" + r.project + "/" + r.target + "/" + r.rule;
export const riskRoutes = (c: LiveConfig) =>
  c.routes.filter((r) => isRisk(r.rule));
const stamp = (text: unknown) =>
  createHash("sha256").update(JSON.stringify(text)).digest("hex").slice(0, 24);
const integer = (v: unknown) =>
  typeof v === "number" &&
  Number.isSafeInteger(v) &&
  Number.isSafeInteger(v * 1000) &&
  v > 0;
const fields = [
  "intervalSeconds",
  "validSeconds",
  "windowDays",
  "owner",
  "backup",
  "scopeType",
] as const;
export function getScope(
  s: Workspace,
  c: LiveConfig,
  r: RiskRoute,
  now = Date.now(),
) {
  const definitions = Array.isArray(c.riskScopes)
    ? c.riskScopes.filter(
        (v) => v?.project === r.project && v.target === r.target,
      )
    : [];
  const configuration = definitions[0],
    override = s.riskOverrides?.[scopeKey(r)];
  const base = override?.settings ?? configuration ?? {};
  const settings: RiskSettings = Object.fromEntries(
    fields.filter((k) => base[k] !== undefined).map((k) => [k, base[k]]),
  );
  const expires = c.routes.some(
    (x) =>
      x.project === r.project && x.target === r.target && x.rule === "实例到期",
  );
  const knownInstance = c.ecs?.some(
    (x) => x.project === r.project && x.instances.includes(r.target),
  );
  if (!settings.scopeType && (expires || knownInstance))
    settings.scopeType = "instance";
  if (!settings.scopeType && c.accountId && r.target === c.accountId)
    settings.scopeType = "account";
  const reasons: string[] = [];
  if (definitions.length > 1) reasons.push("监测范围存在重复配置");
  if (!integer(settings.intervalSeconds)) reasons.push("须填写正整数巡检周期");
  if (!integer(settings.validSeconds)) reasons.push("须填写正整数数据有效时长");
  if (settings.windowDays === undefined)
    reasons.push("尚未填写到期提前提醒窗口");
  else if (
    !integer(settings.windowDays) ||
    !Number.isSafeInteger(settings.windowDays * 86400000)
  )
    reasons.push("提前提醒窗口须为有效的正整数天数");
  if (
    !["account", "instance"].includes(settings.scopeType ?? "") ||
    ((expires || knownInstance) && settings.scopeType !== "instance")
  )
    reasons.push("须明确与监测对象一致的账号或实例范围");
  for (const [label, person] of [
    ["责任人", settings.owner],
    ["后备值守", settings.backup],
  ] as const) {
    if (typeof person !== "string" || !Object.hasOwn(c.contacts, person))
      reasons.push("须指定已登记的" + label);
    else if (
      !["view", "operate"].every((op) =>
        authority(s, c, person, r.project, r.target, op, now),
      )
    )
      reasons.push(label + "缺少此对象的查看或接手权限");
  }
  if (settings.owner && settings.owner === settings.backup)
    reasons.push("责任人和后备值守须为不同成员");
  if (
    configuration?.source &&
    (!validEndpoint(configuration.source.endpoint) ||
      !/^OPS_ADAPTER_[A-Z0-9_]+$/.test(configuration.source.tokenEnv))
  )
    reasons.push("只读采集入口或凭据引用无效");
  const revision = stamp([
    override?.version ?? "",
    settings,
    configuration?.source ?? null,
    definitions.length,
  ]);
  return {
    settings,
    revision,
    reasons,
    enabled: reasons.length === 0,
    scope:
      settings.scopeType === "instance"
        ? "云实例"
        : settings.scopeType === "account"
          ? "云账号"
          : "待确认",
  };
}
export function syncRiskRecipients(s: Workspace, c: LiveConfig, now: number) {
  for (const a of s.incidents.filter(
    (a) => isRisk(a.rule) && isActiveIncident(a),
  )) {
    const route = riskRoutes(c).find(
      (r) =>
        r.project === a.project && r.target === a.target && r.rule === a.rule,
    );
    const cfg = route ? getScope(s, c, route, now) : null;
    const paused = !cfg?.enabled;
    if (
      paused ||
      a.owner !== cfg!.settings.owner ||
      a.backup !== cfg!.settings.backup
    ) {
      for (const n of a.notices)
        if (
          n.status === "排队中" &&
          (paused ||
            ![cfg!.settings.owner, cfg!.settings.backup].includes(n.person))
        ) {
          n.status = "已取消";
          n.detail = "监测配置或接手授权已变化";
        }
      if (!paused) {
        a.owner = cfg!.settings.owner!;
        a.backup = cfg!.settings.backup!;
        if (a.assignee && ![a.owner, a.backup].includes(a.assignee)) {
          a.assignee = "";
          a.status = "待接手";
        }
      }
    }
    if (paused !== !!a.notificationPaused) {
      a.notificationPaused = paused;
      a.history.push({
        at: now,
        title: paused ? "监测待配置" : "监测恢复启用",
        detail:
          cfg?.reasons.join("，") ||
          (paused ? "监测路由已移除" : "等待新的有效观测核对原待办"),
      });
    }
  }
}
export function canNotifyRisk(
  s: Workspace,
  c: LiveConfig,
  a: Incident,
  person: string,
  at = Date.now(),
) {
  if (!isRisk(a.rule)) return true;
  const route = riskRoutes(c).find(
    (r) =>
      r.project === a.project && r.target === a.target && r.rule === a.rule,
  );
  if (!route) return false;
  const policy = getScope(s, c, route, at);
  return (
    policy.enabled &&
    [policy.settings.owner, policy.settings.backup].includes(person)
  );
}
export function saveRiskScope(
  s: Workspace,
  c: LiveConfig,
  i: Record<string, unknown>,
  now: number,
) {
  if (!c.administrators?.includes(c.operator))
    throw new Problem("仅管理员可配置风险监测范围。", 403);
  const route = riskRoutes(c).find(
    (r) => r.project === i.project && r.target === i.target,
  );
  if (!route) throw new Problem("监测范围尚未登记。", 404);
  if (i.expected !== getScope(s, c, route, now).revision)
    throw new Problem("监测配置已更新，请重新打开。", 409);
  const input = i.settings;
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new Problem("监测配置格式错误。");
  const raw = input as Record<string, unknown>;
  const settings: RiskSettings = {};
  for (const k of ["intervalSeconds", "validSeconds", "windowDays"] as const) {
    if (raw[k] === undefined || raw[k] === null) continue;
    if (
      !integer(raw[k]) ||
      (k === "windowDays" && !Number.isSafeInteger(Number(raw[k]) * 86400000))
    )
      throw new Problem(
        "巡检周期和有效时长须为有效秒数，提前窗口须为有效的正整数天数。",
      );
    settings[k] = Number(raw[k]);
  }
  for (const k of ["owner", "backup"] as const)
    if (raw[k]) {
      if (
        typeof raw[k] !== "string" ||
        !Object.hasOwn(c.contacts, String(raw[k]))
      )
        throw new Problem("值守成员未登记。");
      settings[k] = String(raw[k]);
    }
  if (raw.scopeType === "account" || raw.scopeType === "instance")
    settings.scopeType = raw.scopeType;
  const key = scopeKey(route);
  (s.riskOverrides ??= {})[key] = {
    settings,
    version: randomUUID(),
    saved: now,
  };
  if (s.riskClock) delete s.riskClock[key];
  const applied = getScope(s, c, route, now);
  syncRiskRecipients(s, c, now);
  audit(
    s,
    route.project,
    "配置停服风险监测",
    route.target,
    c.operator,
    applied.enabled ? "已启用" : applied.reasons.join("，"),
    "平台管理员",
    now,
  );
  return applied.enabled ? "监测范围已启用" : "已保存，范围待配置";
}
export function projectRiskRows(s: Workspace, c: LiveConfig, now = Date.now()) {
  const routes = riskRoutes(c),
    registered = new Set(routes.map(riskKey));
  s.resources = s.resources.filter(
    (r) => !r.id.startsWith("risk/") || registered.has(r.id),
  );
  for (const route of routes) {
    const { project, target, rule } = route,
      id = riskKey(route),
      policy = getScope(s, c, route, now),
      v = policy.settings;
    let row = s.resources.find((x) => x.id === id);
    if (!row) {
      row = {
        id,
        project,
        module: "costs",
        group: "停服风险",
        name: rule,
        code: target,
        owner: v.owner || "待配置",
        time: 0,
        status: "待观测",
        tone: "muted",
        fields: [],
      };
      s.resources.push(row);
    }
    row.riskScope = policy;
    row.owner = v.owner || "待配置";
    const obs = row.riskObservation,
      clock = s.riskClock?.[scopeKey(route)];
    if (!policy.enabled) {
      row.status = "待配置";
      row.tone = "warn";
    } else if (!obs || now - obs.at > v.validSeconds! * 1000) {
      row.status = obs ? "待核对" : "待观测";
      row.tone = "warn";
    }
    const extra: Resource["fields"] = [
      ["启用状态", policy.enabled ? "已启用" : "待配置"],
      [
        "配置依据",
        policy.enabled
          ? "设置完整，主备均具备对象查看和接手权限"
          : policy.reasons.join("，"),
      ],
      ["监测范围", policy.scope + " · " + target],
      ["主责 / 后备", (v.owner || "待配置") + " / " + (v.backup || "待配置")],
      ["巡检周期", v.intervalSeconds ? v.intervalSeconds + " 秒" : "待填写"],
      ["数据有效时长", v.validSeconds ? v.validSeconds + " 秒" : "待填写"],
      ["到期提前提醒窗口", v.windowDays ? v.windowDays + " 天" : "待填写"],
      ["最近计划核查", clock ? new Date(clock.at).toISOString() : "尚未执行"],
      [
        "下次计划核查",
        policy.enabled && clock
          ? new Date(clock.next).toISOString()
          : policy.enabled
            ? "等待调度"
            : "待配置",
      ],
    ];
    row.fields = [
      ...extra,
      ...row.fields.filter(
        ([k]) => !extra.some(([name]) => name === k) && k !== "到期提醒窗口",
      ),
    ];
  }
  delete s.riskOverrides;
  delete s.riskClock;
}
