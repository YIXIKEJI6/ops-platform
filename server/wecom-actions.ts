import { randomBytes, randomUUID } from "node:crypto";
import { isActiveIncident, type Incident, type WecomWork, type Workspace } from "../src/domain/model.ts";
import { authority, visibleData } from "./access.ts";
import { sendWecomFeedback } from "./channels.ts";
import type { WecomPush } from "./wecom-bot.ts";
import type { LiveConfig } from "./config.ts";
import type { openStore } from "./db.ts";
import { incidentGuide, reviewProbeEvidence } from "./incident-guide.ts";
import { recheckIncident } from "./incident-recheck.ts";
import { inboxText, projectedPersonalAlerts, queueClosureReceipt, wecomParticipant } from "./wecom-inbox.ts";
import { accept, audit, Problem, reviewIncident, scrub } from "./rules.ts";
import { memberFingerprint, recipientConfig, noticeSubject, wecomTextPlan } from "./wecom-plan.ts";

const commands = {方案: "plan", 进度: "plan", 接手: "claim", 复测: "recheck", 待上线: "planned",
  关闭: "dismiss", 确认: "confirm", 取消: "cancel"} as const;
export type WecomInput = { member: string; text: string } | { member: string; task: string; key: string };
const memberFor = (c: LiveConfig, member: string) => Object.entries(c.contacts).filter(([, person]) => !!member && person.userId === member);
export function applyWecomAction(s: Workspace, c: LiveConfig, input: WecomInput, binding: string, now: number) {
  if (s.wecomCallbackProof?.binding !== binding) throw new Problem("接收消息地址待验证。", 403);
  const contacts = memberFor(c, input.member);
  if (contacts.length !== 1) throw new Problem("当前成员没有此告警权限。", 403);
  const actor = contacts[0][0], recipient = memberFingerprint(input.member);
  const envelope = {actor, recipient, binding, at: now, attempts: 0, next: now, delivery: "queued" as const};
  let a: Incident | undefined, key: string, argument = "", cardRevision: string | undefined;
  if ("task" in input) {
    a = s.incidents.find((i) => i.notices.some((n) => n.interaction?.taskId === input.task));
    const notice = a?.notices.find((n) => n.interaction?.taskId === input.task);
    if (!notice?.interaction || notice.person !== actor || notice.interaction.recipient !== recipient ||
        (notice.interaction.binding ? notice.interaction.binding !== binding : binding.startsWith("bot:")) ||
        !notice.interaction.keys.includes(input.key) || !["发送中", "接口受理", "已送达", "待核对"].includes(notice.status))
      throw new Problem("该卡片未向此成员开放此操作。", 403);
    key = input.key;
    cardRevision = notice.interaction.revision;
  } else {
    const text = input.text.trim().replace(/[。！]$/, "").replace(/^(?:请帮我|帮我|请|我来)\s*/, "");
    const list = /^(?:查看)?我的告警(?:\s+([1-9]\d{0,5}))?$/.exec(text);
    if (list) {
      (s.wecomWork ??= []).push({...envelope, id: randomUUID(), inboxPage: Number(list[1] ?? 1), body: ""});
      return;
    }
    const m = /^(方案|进度|接手|复测|待上线|关闭|确认|取消)(?:一下)?\s*(LIVE-\d+(?:-[A-F0-9]{10})?)(?:[\s，,：:]+([^\r\n]+))?$/i.exec(text);
    if (!m || (m[3] && !["关闭", "确认", "取消"].includes(m[1]))) {
      (s.wecomWork ??= []).push({...envelope, id: randomUUID(), inboxPage: 1,
        body: "请带上卡片中的告警编号，例如「我来接手 LIVE-2」「请复测一下 LIVE-2」或「关闭 LIVE-2 测试已结束」。关闭前会请你确认。"});
      return;
    }
    a = s.incidents.find((i) => i.id === m[2].toUpperCase());
    key = commands[m[1] as keyof typeof commands];
    argument = (m[3] ?? "").trim();
  }
  if (!a || !wecomParticipant(s, c, a, actor, now)) throw new Problem("当前成员没有此告警权限。", 403);
  const scoped = recipientConfig(c, actor), view = structuredClone(s);
  visibleData(view, scoped);
  const visible = view.incidents.find((i) => i.id === a!.id);
  if (!visible) throw new Problem("当前成员没有此告警权限。", 403);
  const g = incidentGuide(visible, scoped, view.resources);
  const base = {...envelope, incident: a.id, locationRevision: memberFingerprint(JSON.stringify(visible.location ?? null))};
  function queue(body: string, checkRevision?: string, confirmUntil?: number) {
    (s.wecomWork ??= []).push({...base, id: randomUUID(), body, checkRevision, confirmUntil});
  }
  const subject=noticeSubject(visible,scoped);
  const info = subject.project+" · "+subject.object+" · "+a.id+" · "+a.status;
  const source = authority(s, c, actor, a.project, a.target, "operate", now);
  const canHandle = !!source && isActiveIncident(a) && (a.status === "待接手" || a.assignee === actor);
  const next = !canHandle ? "回复「进度 " + a.id + "」可查最新记录。" : [
    a.status === "待接手" && "接手 " + a.id,
    g.probe && (a.status === "处理中" ? "复测 " + a.id : ""),
    g.reviewDomainBinding && "待上线 " + a.id,
    "关闭 " + a.id + " 核实原因",
  ].filter(Boolean).map((v) => "「" + v + "」").join("、");
  if (key === "plan") {
    queue(wecomTextPlan(visible,scoped,g,a.status)+"\n可回复　"+next);
    return;
  }
  if (!source) throw new Problem("当前成员没有此告警的操作权限。", 403);
  if (!canHandle || (cardRevision && cardRevision !== g.reviewRevision)) {
    queue(info + "\n告警或接手人已变化，请回复「方案 " + a.id + "」核对当前状态。");
    return;
  }
  const provenance = "企微本人操作 · " + source;
  if (key === "claim") {
    accept(s, a, actor, now, provenance);
    s.wecomCallbackProof.claimedAt = now;
    queue(a.id+" · 已由你接手。\n"+wecomTextPlan(visible,scoped,g,"已接手")+
      (g.probe ? "\n处理后可回复「复测 " + a.id + "」。" : "")+"\n回复「方案 "+a.id+"」可查看当前可用操作。");
    return;
  }
  if (key === "recheck") {
    if (!g.probe || a.assignee !== actor || a.status !== "处理中") {
      queue(info + "\n" + (g.probe ? "请先回复「接手 " + a.id + "」，再复测。" : "此对象没有已登记的入口探针，后台将继续采集观测。"));
      return;
    }
    if (!s.wecomWork?.some((w) => w.binding === binding && w.actor === actor && w.incident === a.id && w.checkRevision)) {
      queue("", g.revision);
      audit(s, a.project, "企微申请入口复测", a.id, actor, "后台将只读复测登记入口", provenance, now);
    }
    return;
  }
  s.wecomConfirmations = (s.wecomConfirmations ?? []).filter((v) => v.expires > now);
  const mine = (v: NonNullable<Workspace["wecomConfirmations"]>[number]) => v.incident === a!.id &&
    v.actor === actor && v.recipient === recipient && v.binding === binding;
  if (key === "confirm" || key === "cancel") {
    const pending = s.wecomConfirmations.find((v) => mine(v) && v.code === argument.toUpperCase());
    if (!pending) { queue(info + "\n确认码已失效或不匹配。需要处理时请重新发起。"); return; }
    s.wecomConfirmations = s.wecomConfirmations.filter((v) => v !== pending);
    if (key === "cancel") { queue(info + "\n已取消本次操作。"); return; }
    try {
      reviewIncident(s, a, actor, provenance, now, pending.outcome, pending.note,
        pending.revision, g.reviewRevision, reviewProbeEvidence(s, a, scoped));
      queueClosureReceipt(a, c, now);
    } catch (e) {
      if (!(e instanceof Problem)) throw e;
      queue(info + "\n" + e.message + " 回复「方案 " + a.id + "」可查看新观测。");
    }
    return;
  }
  if (key === "planned" && !g.probe) { queue(info + "\n仅已登记的业务入口可标记待上线。"); return; }
  if (key === "dismiss" && (argument.length < 2 || argument.length > 240)) {
    queue(info + "\n核实为误报后，回复「关闭 " + a.id + " 具体原因」（原因 2 至 240 字）。随后还需确认一次。");
    return;
  }
  const outcome = key === "planned" ? "待上线" : "误报";
  const note = outcome === "待上线" ? "值守人员在企微确认该业务入口尚未上线。" : scrub(argument);
  const code = randomBytes(4).toString("hex").toUpperCase();
  s.wecomConfirmations = s.wecomConfirmations.filter((v) => !mine(v));
  s.wecomConfirmations.push({incident: a.id, actor, recipient, binding, code, expires: now + 600_000, outcome, note, revision: g.reviewRevision});
  const effect = outcome === "待上线" ? "将本单移出活动告警。后台继续巡检，首次验证上线后重新监控异常。" :
    "将关闭本单并记录原因。同一对象的同类误报停止提醒，其他故障继续告警。";
  queue([info, effect, "依据　" + note, "10 分钟内回复「确认 " + a.id + " " + code + "」生效。", "放弃请回复「取消 " + a.id + " " + code + "」。"].join("\n"), undefined, now + 600_000);
}

/** 单个后台消费者。复测结果与观测同事务写入，关闭或恢复后仍能单独回复本人。 */
export async function drainWecomWork(store: ReturnType<typeof openStore>, c: LiveConfig, binding: string | undefined,
  request: typeof fetch = fetch, push?: WecomPush) {
  for (const work of (store.load("live").wecomWork ?? []).filter((v) => v.delivery === "queued" && v.next <= Date.now()).slice(0, 12)) {
    const authorized = (s: Workspace) => {
      const member = c.contacts[work.actor]?.userId, a = s.incidents.find((i) => i.id === work.incident);
      if (!member || !binding || binding !== work.binding || s.wecomCallbackProof?.binding !== binding ||
        memberFingerprint(member) !== work.recipient || memberFor(c, member).length !== 1) return;
      if (work.inboxPage) return member;
      if (!a || !wecomParticipant(s, c, a, work.actor, Date.now())) return;
      if (work.locationRevision) {
        const view = structuredClone(s);
        visibleData(view, recipientConfig(c, work.actor));
        const visible = view.incidents.find(i => i.id === a.id);
        if (!visible || memberFingerprint(JSON.stringify(visible.location ?? null)) !== work.locationRevision) return;
      }
      return member;
    };
    const update = (fn: (item: WecomWork, s: Workspace) => void) => store.change("live", (s) => {
      const item = s.wecomWork?.find((v) => v.id === work.id);
      if (item) fn(item, s);
    });
    const remove = (s: Workspace) => { s.wecomWork = s.wecomWork?.filter((v) => v.id !== work.id); };
    // 个人项目可能需要在重启时用登记的手机号重新匹配 UserID。
    if (c.projects.some((p) => p.personal && p.owner === work.actor) && c.contacts[work.actor] &&
        !c.contacts[work.actor].userId && process.env.OPS_PERSONAL_WECOM_MOBILE) continue;
    if (!authorized(store.load("live"))) { update((_, s) => remove(s)); continue; }
    if ((work.confirmUntil && Date.now() >= work.confirmUntil) || (work.checkRevision && Date.now() - work.at >= 600_000)) {
      update((w) => { delete w.checkRevision; delete w.confirmUntil; w.body = work.incident + " · 本次请求已过期。请回复「方案 " + work.incident + "」获取当前操作。"; });
    } else if (work.checkRevision && work.incident) {
      try {
        const result = await recheckIncident(store, recipientConfig(c, work.actor), work.incident, work.checkRevision, Date.now(), work.id);
        if (result === "已有巡检正在进行") { update((w) => { w.next = Date.now() + 2000; }); continue; }
      } catch (e) {
        update((w) => { delete w.checkRevision; w.body = work.incident + " · 本次复测未执行完成。\n" + (e instanceof Problem ? e.message : "请重新查询进度。"); });
      }
    }
    const recipient = authorized(store.load("live"));
    if (!recipient) { update((_, s) => remove(s)); continue; }
    const message = store.change("live", (s) => {
      const w = s.wecomWork?.find((v) => v.id === work.id);
      if (!w || w.delivery !== "queued" || w.checkRevision) return;
      const at = Date.now();
      const body = w.inboxPage ? [w.body, inboxText(projectedPersonalAlerts(s, c, w.actor, at), at, w.inboxPage, true)].filter(Boolean).join("\n\n") : w.body;
      if (!body) return;
      w.delivery = "sending"; w.attempts++;
      return body;
    });
    if (!message) continue;
    const result = await sendWecomFeedback(recipient, message, request, push, () => authorized(store.load("live")) === recipient);
    update((w, s) => {
      const a = s.incidents.find((i) => i.id === work.incident);
      if (result.status === "已取消") { remove(s); return; }
      if (result.status === "排队中") { w.delivery = "queued"; w.next = Date.now() + 10000; w.attempts--; return; }
      if (result.status === "接口受理") {
        if (a) audit(s, a.project, "企微处置回复", a.id, w.actor, "本人回复已由企微接口受理", "企微个人回执");
        remove(s); return;
      }
      if (result.status === "失败" && w.attempts < 3) { w.delivery = "queued"; w.next = Date.now() + w.attempts * 15_000; return; }
      if (a) audit(s, a.project, "企微操作回复待核对", a.id, w.actor, result.status, "企微个人回执");
      remove(s);
    });
  }
}
