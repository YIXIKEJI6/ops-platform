import { storeOutcome, type ScheduleClaim } from "./operation-schedule.ts";
import { startNoticeClock } from "./rules.ts";
import { canNotifyRisk } from "./risk-scopes.ts";
import { randomUUID } from "node:crypto";
import type { LiveConfig } from "./config.ts";
import type { Workspace } from "../src/domain/model.ts";
import { authority } from "./access.ts";
import { accept, audit, Problem, queueNotices } from "./rules.ts";

export function recordReceipt(
  s: Workspace,
  input: Record<string, unknown>,
  now: number,
) {
  const a = s.incidents.find((a) => a.id === input.id);
  const n = a?.notices.find((n) => n.id === input.noticeId);
  if (!a || !n) throw new Problem("找不到该条渠道通知。", 404);
  if (!n.providerId || n.providerId !== input.providerId)
    throw new Problem("渠道凭据与原通知不匹配。", 409);
  const state = input.status;
  if (
    !(
      (n.channel === "语音电话" &&
        (state === "已接听" || state === "未接听")) ||
      (n.channel === "企业微信" && state === "已送达")
    )
  )
    throw new Problem("渠道回执状态无效。");
  if (n.status === state) return { id: a.id, status: state };
  if (!["接口受理", "待核对"].includes(n.status))
    throw new Problem("原通知已终结或尚未受理。", 409);
  n.status = state;
  startNoticeClock(a, n, now);
  n.at = now;
  n.detail = "经接入适配器核实的渠道回执。";
  a.history.push({
    at: now,
    title: n.channel + "回执",
    detail: n.person + " · " + state,
  });
  audit(
    s,
    a.project,
    n.channel + "回执",
    a.id,
    "通知适配器",
    n.person + " · " + state,
    "已核验的渠道记录",
    now,
  );
  if (
    state === "未接听" &&
    a.status === "待接手" &&
    !a.notices.some((x) => x.channel === "企业微信" && x.person === n.person)
  )
    queueNotices(a, "live", "兜底", n.person, now, "企业微信");
  return { id: a.id, status: state };
}
export function externalAck(
  s: Workspace,
  c: LiveConfig,
  input: Record<string, unknown>,
  now: number,
) {
  const id = input.id,
    memberId = input.memberId;
  if (typeof memberId !== "string" || !memberId.trim())
    throw new Problem("缺少经企微验证的成员 ID。");
  const actor = Object.entries(c.contacts).find(
    ([, contact]) => contact.userId === memberId,
  )?.[0];
  const a = s.incidents.find((x) => x.id === id);
  if (!a) throw new Problem("告警不存在。", 404);
  if (
    !actor ||
    !canNotifyRisk(s, c, a, actor, now) ||
    ![a.owner, a.backup].includes(actor) ||
    !authority(s, c, actor, a.project, a.target, "operate")
  )
    throw new Problem("当前成员没有此告警的接手权限。", 403);
  accept(
    s,
    a,
    actor,
    now,
    authority(s, c, actor, a.project, a.target, "operate", now),
  );
  return { id: a.id, status: a.status };
}
export function recordMetrics(
  s: Workspace,
  c: LiveConfig,
  input: Record<string, unknown>,
  now: number,
) {
  const project = c.projects.find((p) => p.id === input.project),
    at = Number(input.observedAt),
    cpu = input.cpu,
    mem = input.mem;
  if (!project) throw new Problem("项目未获得采集授权。", 403);
  if (
    !Number.isSafeInteger(at) ||
    at > now + 2000 ||
    at < now - 86400000 * 7 ||
    typeof cpu !== "number" ||
    typeof mem !== "number" ||
    ![cpu, mem].every((v) => Number.isFinite(v) && v >= 0 && v <= 100)
  )
    throw new Problem("请提交有效的观测时间及 CPU、内存百分比。");
  const series = s.series[project.id] ?? [];
  const existing = series.find((p) => p.at === at);
  if (existing && (existing.cpu !== cpu || existing.mem !== mem))
    throw new Problem("同一采样时间已有不同的指标。", 409);
  if (!existing) series.push({ at, cpu, mem });
  s.series[project.id] = series
    .filter((p) => p.at >= now - 7 * 86400000)
    .sort((a, b) => a.at - b.at)
    .slice(-10081);
  return { project: project.id, observedAt: at };
}
export function recordService(
  s: Workspace,
  c: LiveConfig,
  input: Record<string, unknown>,
  now: number,
  run?: { planned: number; claim?: ScheduleClaim; source?: "docker" | "probe"; recordRun?: boolean },
) {
  const project = c.projects.find((p) => p.id === input.project);
  const rule = c.routes.find(
    (r) =>
      r.project === input.project &&
      r.target === input.target &&
      r.rule === input.rule,
  );
  if (!project || !rule) throw new Problem("服务不在已授权采集范围内。", 403);
  if (rule.dockerHealth && run?.source !== "docker")
    throw new Problem("此服务须由登记主机的容器自检提供证据。", 409);
  if (input.status === "正常" && run?.source !== "probe" &&
      c.probes?.some((p) => p.project === project.id && p.target === rule.target && p.rule === rule.rule))
    throw new Problem("此入口须由已登记的探针核对实际响应。", 409);
  const observedAt = Number(input.observedAt),
    status = String(input.status),
    name = String(input.name ?? "").trim(),
    detail = String(input.detail ?? "").trim();
  if (
    !Number.isSafeInteger(observedAt) ||
    observedAt > now + 2000 ||
    observedAt < now - 86400000 ||
    !["正常", "异常", "无数据", "未运行", "未接入"].includes(status) ||
    !name ||
    name.length > 100 ||
    !detail ||
    detail.length > 400
  )
    throw new Problem("服务记录格式无效。");
  const id = "service/" + project.id + "/" + rule.target,
    existing = s.resources.find((r) => r.id === id);
  const result =
    status === "正常"
      ? "成功"
      : status === "未运行"
        ? "未运行"
        : status === "异常"
          ? "异常"
          : "结果未知";
  if (existing && existing.time >= observedAt) {
    if (run?.claim)
      storeOutcome(
        s,
        run.claim,
        result,
        detail + "。已保留同对象更新的观测。",
        now,
      );
    return { id, status: "已保留最新观测" };
  }
  const r = {
    id,
    module: "resources" as const,
    group: "项目服务",
    project: project.id,
    code: rule.target,
    name,
    status,
    owner: project.owner,
    time: observedAt,
    tone:
      status === "正常"
        ? ("good" as const)
        : status === "异常"
          ? ("bad" as const)
          : ("warn" as const),
    fields: [
      ["巡检结果", status],
      ["观测依据", detail],
      ["规则", rule.rule],
      ...(existing?.fields.filter(
        ([k]) => ["预期纳管", "接入情况", "业务核验时间（北京时间）", "业务核验记录"].includes(k),
      ) ?? []),
    ] as [string, string][],
  };
  if (existing) {
    Object.assign(existing, r);
    if (run?.source !== "docker") delete existing.dockerService;
  }
  else s.resources.push(r);
  if (status !== "未接入" && run?.recordRun !== false) {
    if (run?.claim) storeOutcome(s, run.claim, result, detail, now);
    else
      s.runs.unshift({
        rule: rule.rule,
        id: "OBS-" + randomUUID(),
        project: project.id,
        name: "项目服务巡检",
        target: rule.target,
        at: observedAt,
        planned: run?.planned ?? observedAt,
        result,
        detail,
      });
    s.runs = s.runs.slice(0, 600);
  }
  return { id, status };
}
