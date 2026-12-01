import { createHash } from "node:crypto";
import { isActiveIncident, type Incident, type IncidentGuide, type Notice } from "../src/domain/model.ts";
import { certificateNextStep } from "../src/domain/certificate-action.ts";
import { incidentLocationLines } from "../src/domain/incident-location.ts";
import type { LiveConfig } from "./config.ts";
import { incidentGuide } from "./incident-guide.ts";

export const memberFingerprint = (member: string) => createHash("sha256").update(member).digest("hex");
type Delivery = Pick<Notice, "person" | "stage" | "context"> & Partial<Pick<Notice, "id" | "interaction">>;

export function recipientConfig(c: LiveConfig, actor: string): LiveConfig {
  return c.operator === actor ? c : {...c, operator: actor, readers: [], costReaders: [], auditProjects: []};
}

function instructions(a: Incident, guide: IncidentGuide) {
  if (!isActiveIncident(a)) return { advice: "本单" + a.status + "。", steps: [guide.strategy] };
  const cert = certificateNextStep(a, guide);
  if (cert?.kind === "binding") return {
    advice: "先确认域名是否已上线。运维已确认待上线时，选「待上线」。",
    steps: ["待上线期间保留巡检，暂停该入口的上线前告警。",
      "上线时给实际网关绑定同名站点和有效证书，再复测。若业务另用域名，先更正巡检地址。"],
  };
  if (cert) return {
    advice: cert.kind === "registered" ? "已登记人工换证，请在实际入口完成部署。" :
      cert.kind === "job" ? "核对已登记的换证任务和目标入口。" : "先核实这是已上线站点，再安排人工换证。",
    steps: ["核对网关或 Nginx 的域名绑定、证书域名和有效期。",
      "在对应入口部署有效证书及完整证书链，验证配置并保留可回退版本。",
      "部署完成后复测该域名，检查 TLS 和业务响应。"],
  };
  if (guide.probe && !guide.steps.length) {
    const http = /HTTP (\d{3})/.exec(guide.headline);
    if (http && Number(http[1]) >= 500) return {
      advice: "先查网关与上游服务。",
      steps: ["按异常时间核对网关日志中的上游响应和超时。",
        "核对上游实例的健康检查和最近发布。修复后复测同一入口。"],
    };
    return { advice: guide.strategy, steps: /HTTP|业务字段|业务标记/.test(guide.headline)
      ? ["核对登记的请求路径、预期响应和这次实际结果。", "修正入口或巡检配置后，复测同一请求。"]
      : ["核对该地址的 DNS、端口监听和探针连通性。", "处理后复测同一入口。"] };
  }
  return { advice: guide.strategy, steps: guide.steps.length ? guide.steps :
    ["按告警对象和异常时间核对源记录，确认影响范围。", "处理后取得同一对象的新观测，核对恢复条件。"] };
}

export function wecomPlan(a: Incident, guide: IncidentGuide) {
  const {advice, steps} = instructions(a, guide);
  return ["建议　" + advice, ...steps.map((step, i) => (i + 1) + ". " + step)].join("\n");
}

export function wecomIncidentCard(a: Incident, n: Delivery, c: LiveConfig, verified = false, activeCount?: number, memberUrl?: string) {
  const guide = a.guide ?? incidentGuide(a, c, []);
  const eligible = a.canOperate !== false && [a.owner, a.backup].includes(n.person);
  const canHandle = eligible && isActiveIncident(a) && (a.status === "待接手" || a.assignee === n.person);
  const commands: {text: string; key: string; style: number}[] = [];
  if (canHandle) {
    if (a.status === "待接手") commands.push({text: "接手告警", key: "claim", style: 1});
    if (guide.reviewDomainBinding) commands.push({text: "标记待上线", key: "planned", style: 1});
    if (guide.probe && a.status === "处理中") commands.push({text: "复测入口", key: "recheck", style: 2});
    commands.push({text: "关闭误报", key: "dismiss", style: 4});
  }
  const location = memberUrl || c.workbenchOrigin ? "工作台" : "值守 Mac";
  const hint = memberUrl ? "打开云巡原单查看最新进度或接手。" : verified && canHandle ? (a.status === "待接手" ? "可直接点「接手告警」，也可回复「接手 " + a.id + "」。" : "点下方按钮处理，结果回到此对话。") :
    verified && eligible ? "回复「方案 " + a.id + "」可查最新进度。" :
    !verified && canHandle ? "当前可在企微读方案。登记处置请用" + location + "，企微操作回调待接通。" : "当前处理进度可在" + location + "查看。";
  const evidence = [...incidentLocationLines(a), (a.monitoring ? "" : "实测　") + guide.cause, "恢复条件　" + guide.recovery,
    n.stage !== "恢复回执" && n.context].filter(Boolean).join("\n");
  const cloud = a.monitoring?.metric === "renewal" ? {type: 1, title: "打开续费页面", url: "https://billing-cost.console.aliyun.com/renew/manual"}
    : a.monitoring?.metric === "balance" || a.monitoring?.metric === "arrears"
      ? {type: 1, title: "打开资金账户", url: "https://billing-cost.console.aliyun.com/fortune/billing-account"}
      : undefined;
  const card = {
    source: {desc: "云巡 · " + (c.projects.find((p) => p.id === a.project)?.name || a.project)},
    main_title: {title: (n.stage === "恢复回执" ? "已恢复 · " + a.title : a.level + " · " + guide.headline).slice(0, 64), desc: a.target + " · " + a.id + " · " + n.stage},
    quote_area: {type: 0, title: "判断依据", quote_text: evidence},
    sub_title_text: wecomPlan(a, guide) + "\n" + hint,
    ...(activeCount !== undefined && {horizontal_content_list: [{keyname: "我的活动告警", value: activeCount + " 条（发卡时）"}]}),
  };
  if (verified && canHandle) {
    commands.push({text: "查看最新方案", key: "plan", style: 2});
    const task = memberFingerprint(JSON.stringify([c.accountId, process.env.OPS_WECOM_AGENT_ID, a.project, a.id, n.id ?? n.stage, n.person, guide.reviewRevision]));
    return { ...card, card_type: "button_interaction" as const, task_id: n.interaction?.taskId ?? "ops_" + task, button_list: commands,
      ...(cloud && { jump_list: [cloud] }) };
  }
  const url = memberUrl ?? new URL("/alert/" + encodeURIComponent(a.project) + "/" + encodeURIComponent(a.id),
    c.workbenchOrigin || "http://127.0.0.1:" + (process.env.OPS_PORT || "4319")).href;
  return { ...card, card_type: "text_notice" as const, jump_list: [
    { type: 1, title: memberUrl ? "打开云巡原单" : location + (canHandle ? "处置" : "查看进度"), url }, ...(cloud ? [cloud] : []),
  ], card_action: {type: 1, url} };
}

export function wecomPreview(card: ReturnType<typeof wecomIncidentCard>) {
  const count = card.horizontal_content_list?.[0];
  return {title: card.main_title.title, body: card.sub_title_text + "\n\n" + card.quote_area.quote_text + (count ? "\n" + count.keyname + "　" + count.value : ""),
    button: card.card_type === "button_interaction"
      ? [...card.button_list.map((b) => b.text), ...(card.jump_list ?? []).map((b) => b.title)].join(" · ")
      : card.jump_list.map((b) => b.title).join(" · ")};
}
