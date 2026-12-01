import { randomUUID } from "node:crypto";
import { isActiveIncident, type Resource, type Workspace } from "../src/domain/model.ts";
import type { LiveConfig } from "./config.ts";
import { observe, Problem, queueNotices } from "./rules.ts";
import {
  getScope,
  isRisk,
  riskKey,
  syncRiskRecipients,
  type RiskRoute,
} from "./risk-scopes.ts";

export function risk(
  s: Workspace,
  c: LiveConfig,
  input: Record<string, unknown>,
  now = Date.now(),
  scheduled = false,
) {
  const route = c.routes.find(
    (r) =>
      r.project === input.project &&
      r.target === input.target &&
      r.rule === input.rule &&
      isRisk(r.rule),
  );
  if (!route) throw new Problem("风险监测对象或规则未经接入授权。", 403);
  const policy = getScope(s, c, route, now),
    id = riskKey(route);
  if (!policy.enabled) {
    syncRiskRecipients(s, c, now);
    return { id, status: "待配置", reasons: policy.reasons };
  }
  if (input.scopeType && input.scopeType !== policy.settings.scopeType)
    throw new Problem("观测的账号或实例范围与登记不符。", 409);
  const at = input.observedAt;
  if (
    typeof at !== "number" ||
    !Number.isSafeInteger(at) ||
    at <= 0 ||
    at > now + 2000
  )
    throw new Problem("风险观测时间无效。");
  const v = policy.settings,
    { target, project, rule } = route;
  let row = s.resources.find((r) => r.id === id);
  const prev = row?.riskObservation;
  if (!scheduled && prev?.at && at <= prev.at)
    return { id, status: "旧观测已忽略" };
  const until = at + v.validSeconds! * 1000,
    stale = now > until;
  const expiry =
    typeof input.expiresAt === "string" ? Date.parse(input.expiresAt) : NaN;
  const known = input.valid === true && !stale;
  let status = "待核对";
  if (known && rule === "实例到期") {
    if (input.fixedTerm === false) status = "无固定期限";
    else if (Number.isFinite(expiry))
      status =
        expiry <= now
          ? "已到期"
          : expiry - now <= v.windowDays! * 86400000
            ? "临期"
            : "正常";
  } else if (known && typeof input.overdue === "boolean")
    status = input.overdue ? "明确欠费" : "正常";
  const bad = ["已到期", "临期", "明确欠费"].includes(status),
    uncertain = status === "待核对";
  const source =
    input.source === "ecs"
      ? "阿里云 ECS · DescribeInstances"
      : input.source === "reader"
        ? "已登记的云侧只读接口"
        : "获授权的云侧风险采集器";
  const detail =
    status === "待核对"
      ? stale
        ? "观测已超过有效时长"
        : "数据缺失、采集失败或云侧状态不明确"
      : rule === "云侧欠费"
        ? policy.scope +
          "的云侧欠费状态为" +
          (input.overdue ? "明确欠费" : "明确已解除")
        : status === "无固定期限"
          ? "云侧明确该实例无固定到期时间"
          : "云侧到期时间 " +
            new Date(expiry).toISOString() +
            "，提前 " +
            v.windowDays +
            " 天提醒，当前为" +
            status;
  const lastValid = uncertain ? prev?.validStatus : status,
    validAt = uncertain ? prev?.validAt : at;
  const existing = s.incidents.find(
    (a) =>
      a.project === project &&
      a.target === target &&
      a.rule === rule &&
      isActiveIncident(a),
  );
  if (existing) syncRiskRecipients(s, c, now);
  let alertId = existing?.id || row?.alertId;
  if (!scheduled || status !== row?.status) {
    const p = c.projects.find((p) => p.id === project)!;
    const eventAt = at;
    const out = observe(
      s,
      "live",
      { ...p, owner: v.owner!, backup: v.backup! },
      {
        project,
        target,
        rule,
        title: target + " · " + rule,
        status: uncertain ? "待核实" : bad ? "异常" : "恢复",
        level: ["明确欠费", "已到期"].includes(status) ? "紧急" : "关键",
        eventId: randomUUID(),
        observedAt: eventAt,
        validUntil: until,
        evaluated: scheduled,
        source,
        detail,
      },
      {
        key: c.keyMinutes,
        urgent: c.urgentMinutes,
        channels: c.notificationChannels,
      },
      now,
    );
    if (out.id) alertId = out.id;
    if (existing && uncertain && row?.status !== "待核对") {
      existing.history.push({ at: now, title: "请核查风险数据", detail });
      queueNotices(
        existing,
        "live",
        "数据核查",
        existing.assignee || existing.owner,
        now,
        "企业微信",
        String(now),
      );
    }
    if (
      existing &&
      bad && out.id === existing.id &&
      existing.status === "待接手" &&
      !existing.notices.some(
        (n) => n.person === existing.owner && n.status !== "已取消",
      )
    )
      queueNotices(
        existing,
        "live",
        "首发",
        existing.owner,
        now,
        undefined,
        String(now),
      );
  }
  const previousValidText = row?.fields.find(
    ([k]) => k === "最近有效结果",
  )?.[1];
  const fields: Resource["fields"] = [
    ["风险依据", detail],
    ["观测来源", source],
    [
      "观测时间",
      scheduled && !prev?.at ? "尚无观测" : new Date(at).toISOString(),
    ],
    [
      "最近有效结果",
      lastValid && validAt
        ? lastValid + " · " + new Date(validAt).toISOString()
        : previousValidText || "暂无",
    ],
    ["已知影响", policy.scope + " " + target],
  ];
  if (Number.isFinite(expiry))
    fields.push(["云侧到期时间", new Date(expiry).toISOString()]);
  const item: Resource = {
    id,
    project,
    module: "costs",
    group: "停服风险",
    name: rule,
    code: target,
    owner: v.owner!,
    time: now,
    status,
    tone:
      status === "待核对" || status === "临期" ? "warn" : bad ? "bad" : "good",
    alertId,
    fields,
    riskObservation: {
      at: scheduled && !prev?.at ? 0 : at,
      valid: input.valid === true,
      status,
      source,
      validAt,
      validStatus: lastValid,
      expiresAt: Number.isFinite(expiry)
        ? new Date(expiry).toISOString()
        : undefined,
      fixedTerm:
        typeof input.fixedTerm === "boolean" ? input.fixedTerm : undefined,
      overdue: typeof input.overdue === "boolean" ? input.overdue : undefined,
    },
  };
  if (row) Object.assign(row, item);
  else s.resources.push(item);
  return { id, status };
}
export function reviewStoredRisk(
  s: Workspace,
  c: LiveConfig,
  r: RiskRoute,
  now: number,
) {
  const previous = s.resources.find(
    (x) => x.id === riskKey(r),
  )?.riskObservation;
  return risk(
    s,
    c,
    {
      ...r,
      ...(previous ?? {}),
      observedAt: previous?.at || now,
      valid: !!previous?.valid,
      source: previous?.source.includes("ECS")
        ? "ecs"
        : previous?.source.includes("只读接口")
          ? "reader"
          : "collector",
    },
    now,
    true,
  );
}
