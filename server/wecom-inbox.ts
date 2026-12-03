import { incidentClosure, isActiveIncident, type Incident, type Notice, type Workspace } from "../src/domain/model.ts";
import { authority, visibleData } from "./access.ts";
import { personalChannelAllowed } from "./channels.ts";
import type { LiveConfig } from "./config.ts";
import { canNotifyRisk } from "./risk-scopes.ts";
import { memberFingerprint, noticeSubject, recipientConfig } from "./wecom-plan.ts";
import { canNotifyMonitoring } from "./monitoring.ts";

export function wecomParticipant(s: Workspace, c: LiveConfig, a: Incident, actor: string, now: number) {
  return [a.owner, a.backup].includes(actor) && !!authority(s, c, actor, a.project, a.target, "view", now) &&
    canNotifyRisk(s, c, a, actor, now) && canNotifyMonitoring(s, c, a, actor, now) &&
    personalChannelAllowed(c, a, "企业微信");
}

export function personalAlerts(s: Workspace, c: LiveConfig, actor: string, now: number) {
  return s.incidents.filter((a) => isActiveIncident(a) && wecomParticipant(s, c, a, actor, now) &&
    authority(s, c, actor, a.project, a.target, "operate", now) &&
    (a.status === "处理中" ? a.assignee === actor : a.owner === actor || (a.escalated && a.backup === actor)))
    .sort((a, b) => Number(b.level === "紧急") - Number(a.level === "紧急") || b.last - a.last || a.id.localeCompare(b.id));
}

/** 清单沿用实际待接手权限，显示内容取该收件人的资产视图。 */
export function projectedPersonalAlerts(s: Workspace, c: LiveConfig, actor: string, now: number, existingView?: Workspace) {
  const rows = personalAlerts(s, c, actor, now);
  if (!rows.length) return [];
  const view = existingView ?? structuredClone(s);
  if (!existingView) visibleData(view, recipientConfig(c, actor));
  const byId = new Map(view.incidents.map(a => [a.id, a]));
  return rows.flatMap(row => byId.get(row.id) ?? []);
}

const beijingTime = (at: number) => new Date(at).toLocaleString("zh-CN", {timeZone: "Asia/Shanghai", hour12: false});
const short = (v: string, max: number) => v.length > max ? v.slice(0, max - 1) + "…" : v;
const pageSize = 4;
export function inboxText(rows: Incident[], now: number, requestedPage = 1, canQuery = false) {
  const waiting = rows.filter((a) => a.status === "待接手").length;
  const pages = Math.max(1, Math.ceil(rows.length / pageSize));
  const page = Math.min(pages, Math.max(1, requestedPage));
  const first = (page - 1) * pageSize;
  const lines = [
    "我的活动告警 " + rows.length + " 条（待接手 " + waiting + "，处理中 " + (rows.length - waiting) + "）",
    "截至 " + beijingTime(now) + "（北京时间）",
    ...rows.slice(first, first + pageSize).map((a, i) => (first + i + 1) + ". " + a.id + " · " + a.level + " · " + a.status +
      " · " + short(a.location?.projectName || a.project, 24) + " · " + short(a.location?.domain || a.location?.objectName || a.target, 48) + " · " + short(a.monitoring ? a.title : a.rule, 26)),
  ];
  if (pages > 1) lines.push("第 " + page + "/" + pages + " 页" +
    (canQuery && page < pages ? "，回复「我的告警 " + (page + 1) + "」看下一页。" : ""));
  return lines.join("\n");
}

/** 与人工解除同事务入队；历史记录仅在处理人主动补发时进入队列。 */
export function queueClosureReceipt(a: Incident, c: LiveConfig, now: number, retry = false) {
  const r = incidentClosure(a);
  if (!r || !personalChannelAllowed(c, a, "企业微信")) return;
  const id = [a.id, "关闭回执", r.at, r.actor].join("/");
  const existing = a.notices.find((n) => n.id === id);
  if (existing) {
    if (retry && ["失败", "未配置", "已取消"].includes(existing.status)) {
      existing.status = "排队中"; existing.at = now; existing.detail = "已按处理人请求重新排队。";
    }
    return existing;
  }
  const member = c.contacts[r.actor]?.userId;
  const n: Notice = {id, person: r.actor, channel: "企业微信", stage: "关闭回执", at: now,
    closure: {reviewedAt: r.at, ...(member ? {recipient: memberFingerprint(member)} : {})}, status: "排队中", detail: "等待向处理人发送关闭结果。"};
  a.notices.push(n);
  return n;
}

export function validClosure(a: Incident, n: Notice) {
  const closure = incidentClosure(a);
  return n.stage === "关闭回执" && n.channel === "企业微信" &&
    closure?.actor === n.person && closure.at === n.closure?.reviewedAt;
}

export function closureText(a: Incident, c: LiveConfig, rows: Incident[], now: number, canQuery: boolean) {
  const r = incidentClosure(a)!;
  const review = a.review;
  const subject=noticeSubject(a,c);
  const policy = a.manualClosure ? "后台继续巡检，后续异常仍会提醒。" :
    review?.resumedAt ? "告警规则已重新启用，后续异常继续提醒。" :
    review?.outcome === "待上线" ? "继续巡检。首次验证上线正常后，后续异常会再次提醒。" :
    review?.mute ? "已停止同一对象的同类误报提醒，其他故障继续告警。" : "核实记录已保留，后台继续巡检。";
  return [
    "【告警已解除】" + a.id + " · " + short(subject.project, 36),
    "对象　" + short(subject.object, 100),
    subject.first && short(subject.first, 110),
    "关闭结论　" + (a.manualClosure ? "手动关闭" + (review ? " · 原核实结论为" + review.outcome : "") : review?.outcome),
    "处理人　" + short(r.actor, 28) + " · " + beijingTime(r.at) + "（北京时间）",
    r.note ? (a.manualClosure ? "关闭原因　" : "核实说明　") + short(r.note, 80) : false,
    policy, "", inboxText(rows, now, 1, canQuery),
    canQuery && "回复「我的告警」可查询最新清单。",
  ].filter(v => v !== false && v !== undefined).join("\n");
}
