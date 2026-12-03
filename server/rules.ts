import { createHash, randomUUID } from "node:crypto";
import { auditDays } from "./audit-policy.ts";
import { incidentServiceProbeKey, isActiveIncident } from "../src/domain/model.ts";
import { recoveryAuditMessages, recoveryAuditOutcome } from "../src/domain/audit-record.ts";
import type {
  Incident,
  Level,
  Mode,
  Notice,
  Observation,
  Project,
  Resource,
  Workspace,
} from "../src/domain/model.ts";

export class Problem extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}
export const scrub = (v: string) =>
  v
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g,
      "[私钥已隐藏]",
    )
    .replace(/(Bearer\s+)[^\s,;]+/gi, "$1[已隐藏]")
    .replace(
      /((?:access.?key(?:.?secret)?|password|secret|token|密码|密钥)\s*[:=：]\s*)[^\s,;，；]+/gi,
      "$1[已隐藏]",
    )
    .replace(/LTAI[a-zA-Z0-9]{12,}/g, "[访问密钥已隐藏]");
export function audit(
  s: Workspace,
  project: string,
  name: string,
  object: string,
  actor: string,
  result: string,
  source: string,
  now = Date.now(),
) {
  const entry: Resource = {
    id: "AUD-" + randomUUID(),
    module: "audit",
    group: "操作记录",
    project,
    name: scrub(name),
    code: scrub(object),
    owner: scrub(actor),
    time: now,
    status: "已记录",
    tone: "info",
    fields: [
      ["操作者", scrub(actor)],
      ["授权来源", scrub(source)],
      ["结果", scrub(result)],
      ["保留期", auditDays(s) + " 天"],
    ],
  };
  s.resources.unshift(entry);
  return entry;
}
export function queueNotices(
  a: Incident,
  mode: Mode,
  stage: Notice["stage"],
  person: string,
  now: number,
  only?: Notice["channel"],
  occurrence?: string,
) {
  if (!person?.trim() || !isActiveIncident(a)) return;
  const channels: Notice["channel"][] = only
    ? [only]
    : a.channelRules
      ? a.channelRules[a.level === "紧急" ? "urgent" : "key"]
      : a.level === "紧急"
        ? ["企业微信", "语音电话"]
        : ["企业微信"];
  for (const channel of channels) {
    const id = [
      a.id,
      stage,
      channel,
      person,
      ...(occurrence ? [occurrence] : []),
    ].join("/");
    if (a.notices.some((n) => n.id === id)) continue;
    a.notices.push({
      id,
      stage,
      channel,
      person,
      at: now,
      status:
        mode === "live"
          ? "排队中"
          : channel === "企业微信"
            ? "模拟送达"
            : "模拟接听",
      detail: mode === "live" ? "等待本地通知任务" : "本地演练回执",
    });
  }
}
export function startNoticeClock(a: Incident, n: Notice, at: number) {
  if (
    !a.awaitingDispatch ||
    a.status !== "待接手" ||
    n.person !== a.owner ||
    !["接口受理", "已送达", "已接听", "未接听"].includes(n.status)
  )
    return;
  a.awaitingDispatch = false;
  a.deadline = at + (a.ackWindowMinutes ?? 1) * 60000;
  a.history.push({
    at,
    title: "开始接手计时",
    detail: n.channel + " 已发出，按本次事件时限等待接手。",
  });
}
export function escalationDue(a: Incident, now: number) {
  return !!a.backup && !a.awaitingDispatch && !a.notificationPaused &&
    a.status === "待接手" && !a.escalated && now >= a.deadline;
}
export function escalate(s: Workspace, mode: Mode, now: number, incidents = s.incidents) {
  let changed = false;
  for (const a of incidents) {
    if (!escalationDue(a, now)) continue;
    a.escalated = true;
    changed = true;
    queueNotices(a, mode, "后备", a.backup, now);
    a.history.push({
      at: now,
      title: "接手超时",
      detail: "沿用原待办，通知后备值守 " + a.backup + "。",
    });
    audit(
      s,
      a.project,
      "通知后备值守",
      a.id,
      "本地调度器",
      "已生成后备通知",
      "告警接手时限",
      now,
    );
  }
  return changed;
}
export function accept(
  s: Workspace,
  a: Incident,
  actor: string,
  now: number,
  source = "项目值守授权",
  projectDelegate = false,
) {
  if (a.status === "处理中" && a.assignee === actor) return;
  if (a.status !== "待接手")
    throw new Problem("这条告警已结案或由其他人接手。", 409);
  if (!actor || (!projectDelegate && ![a.owner, a.backup].includes(actor)))
    throw new Problem("当前值守身份没有这条告警的接手权限。", 403);
  a.assignee = actor;
  a.status = "处理中";
  for (const n of a.notices)
    if (n.stage === "后备" && n.status === "排队中") n.status = "已取消";
  a.history.push({
    at: now,
    title: "已接手处理",
    detail: actor + " 接手原告警，停止催接手。",
  });
  audit(s, a.project, "接手告警", a.id, actor, "处理中", source, now);
}
export function verify(s: Workspace, a: Incident, actor: string, now: number) {
  if (a.status === "已解除") return a.manualClosure ? "这条告警已手动关闭" : "这条告警已由值守人员核实解除";
  if (a.status === "已恢复") return "告警已恢复";
  const obs = a.observations.at(-1);
  const expectedProbe = incidentServiceProbeKey(a);
  const ok =
    !a.notificationPaused &&
    obs?.status === "恢复" &&
    (expectedProbe === undefined || (expectedProbe !== null && obs.probeKey === expectedProbe)) &&
    obs.at > a.last &&
    now <= (obs.validUntil ?? obs.at + 15 * 60000);
  const msg = ok ? recoveryAuditMessages.recovered : recoveryAuditMessages.pending;
  if (ok) {
    a.status = "已恢复";
    for (const n of a.notices) if (n.status === "排队中") n.status = "已取消";
  }
  a.history.push({
    at: now,
    title: ok ? "复查通过" : "复查待跟进",
    detail: msg,
  });
  const entry = audit(s, a.project, "复核业务恢复", a.id, actor, msg, "项目复查规则", now);
  Object.assign(entry,recoveryAuditOutcome(entry));
  return msg;
}
export interface Signal {
  probeKey?: string;
  serviceProbe?: true;
  conditionKey?: string;
  certificateFingerprint?: string;
  evaluated?: boolean;
  validUntil?: number;
  source?: string;
  eventId: string;
  project: string;
  target: string;
  rule: string;
  title: string;
  level: Level;
  observedAt: number;
  status: Observation["status"];
  detail: string;
}

// 读数、盘点数量和恢复点时间会变化。保留阈值、HTTP/退出码和实际返回的证书，以区分新故障。
function faultKey(detail: string, certificate?: string) {
  const condition = detail.trim()
    .replace(/^(.+?) [-+]?\d+(?:\.\d+)?%(，关键 \/ 紧急阈值 )/, "$1$2")
    .replace(/ · 观测 [-+]?\d+(?:\.\d+)? (?=[^，]+，关键 \/ 紧急阈值 )/, " · 观测 ")
    .replace(/^完整盘点发现 \d+ 个运行副本，/, "运行副本不足，")
    .replace(/^最近可验证恢复点为 .+?，已超过 (?=\d+ 分钟的数据损失目标)/, "最近恢复点已超过 ");
  return createHash("sha256").update(JSON.stringify([condition, /TLS|证书/i.test(detail) ? certificate : null])).digest("hex");
}

function dismissIncident(a: Incident, reason: string) {
  a.status = "已解除";
  a.awaitingDispatch = false;
  for (const n of a.notices) {
    if (n.status === "排队中") {
      n.status = "已取消";
      n.detail = reason;
    }
  }
}

export function closeIncident(
  s: Workspace, a: Incident, actor: string, source: string, now: number,
  inputNote: unknown, revision: unknown, currentRevision: string, projectDelegate = false,
) {
  if (typeof inputNote !== "string" || inputNote.trim().length < 2 || inputNote.trim().length > 240)
    throw new Problem("请填写关闭原因，限 2 至 240 字。");
  const note = scrub(inputNote.trim());
  const previous = a.manualClosure;
  if (previous?.actor === actor && previous.revision === revision && previous.note === note)
    return "这次手动关闭已登记";
  if (!isActiveIncident(a) || revision !== currentRevision ||
      (a.status === "处理中" && actor !== a.assignee))
    throw new Problem("告警状态、接手人或观测已变化，请重新核对。", 409);
  if (a.status === "待接手") accept(s, a, actor, now, source, projectDelegate);
  a.manualClosure = { note, actor, at: now, revision: currentRevision };
  dismissIncident(a, "告警已经手动关闭。");
  const title = "手动关闭告警";
  const detail = actor + " 手动关闭。原因：" + note + (a.review ? "。原核实结论：" + a.review.outcome : "") + "。后续异常继续告警。";
  a.history.push({ at: now, title, detail });
  audit(s, a.project, title, a.id, actor, detail, source, now);
  return "告警已手动关闭，后续异常仍会提醒。可在「已解除」查看记录。";
}

export function reviewIncident(
  s: Workspace, a: Incident, actor: string, source: string, now: number,
  outcome: unknown, inputNote: unknown, revision: unknown, currentRevision: string,
  registered?: { key: string; certificate?: string },
  projectDelegate = false,
) {
  if (outcome !== "待上线" && outcome !== "误报" && outcome !== "确认故障")
    throw new Problem("请选择核实结论。");
  if (typeof inputNote !== "string" || inputNote.trim().length > 240)
    throw new Problem("核实说明最多 240 字。");
  const note = scrub(inputNote.trim());
  if (outcome === "误报" && note.length < 2) throw new Problem("请写明判定误报的依据。");
  const previous = a.review;
  if (previous && previous.actor === actor && previous.revision === revision &&
      previous.outcome === outcome && previous.note === note) return "这次核实已登记";
  if (!isActiveIncident(a) || revision !== currentRevision ||
      (a.status === "处理中" && actor !== a.assignee))
    throw new Problem("告警状态、接手人或观测已变化，请重新核实。", 409);
  if (outcome === "待上线" && !registered) throw new Problem("仅已登记业务入口可标记待上线。", 409);
  const observation = a.observations.findLast((o) => o.status === "异常");
  if (outcome === "误报" && !observation) throw new Problem("缺少可识别的异常记录，请先核对观测。", 409);
  const probeKey = outcome === "误报" && observation?.probeKey !== undefined ? observation.probeKey : registered?.key;
  if (a.status === "待接手") accept(s, a, actor, now, source, projectDelegate);
  a.review = { outcome, note, actor, at: now, revision: currentRevision, ...(probeKey && {probeKey}) };
  if (outcome === "误报" && observation) {
    a.review.mute = {
      faultKey: observation.faultKey ?? faultKey(observation.detail, registered?.certificate),
      level: observation.level ?? a.level,
      repeats: 0,
    };
  }
  const title = a.review.mute ? "手动关闭误报告警" : outcome === "确认故障" ? "核实为真实故障" : "人工解除告警";
  const detail = actor + " 核实为" + outcome + (note ? "。依据：" + note : "。") +
    (a.review.mute ? " 同一对象的同类误报停止提醒，直至手动启用。" : "");
  if (outcome !== "确认故障") dismissIncident(a, "告警已经人工核实解除。");
  a.history.push({ at: now, title, detail });
  audit(s, a.project, title, a.id, actor, detail, source, now);
  if (a.review.mute) return "告警已手动关闭，同类误报停止提醒。可在「已解除」查看记录。";
  return outcome === "确认故障" ? "已记录核实结论，继续跟进原告警" : "告警已解除，可在「已解除」查看";
}

export function resumeIncidentAlerts(s: Workspace, a: Incident, actor: string, reason: string, now: number) {
  const review = a.review;
  if (a.status !== "已解除" || a.manualClosure || !review || review.outcome === "确认故障")
    throw new Problem("这条告警没有待启用的规则。", 409);
  if (review.resumedAt) return "该对象的告警已重新启用";
  review.resumedAt = now;
  review.resumeReason = reason;
  a.history.push({ at: now, title: "重新启用告警", detail: actor + " · " + reason });
  audit(s, a.project, "重新启用告警", a.id, actor, reason, "原告警核实记录", now);
  return "已重新启用告警，后续异常会建立新待办";
}

// 人工解除保留原始故障证据。后续巡检仍落到任务记录，独立的新故障进入新单。
function keepReview(s: Workspace, a: Incident, input: Signal, now: number) {
  const review = a.review!;
  const sameProbe = !input.probeKey || review.probeKey === input.probeKey;
  review.lastObservedAt = Math.max(review.lastObservedAt ?? 0, input.observedAt);
  if (input.status === "待核实") return true;
  if (input.status === "恢复") {
    if ((review.outcome !== "待上线" || input.probeKey) && now <= (input.validUntil ?? input.observedAt + 900_000))
      resumeIncidentAlerts(s, a, "监控规则", sameProbe ? "巡检取得有效正常观测。" : "变更后的监控取得正常观测。", now);
    return true;
  }
  if (sameProbe && (review.outcome === "待上线" ||
      (a.observations.findLast((o) => o.status === "异常")?.detail === input.detail &&
        (input.level !== "紧急" || a.level === "紧急")))) return true;
  resumeIncidentAlerts(s, a, "监控规则", sameProbe ? "异常内容或级别发生变化。" : "监控来源或入口配置发生变化。", now);
  return false;
}
export function observe(
  s: Workspace,
  mode: Mode,
  p: Project,
  input: Signal,
  defaults: {
    key: number;
    urgent: number;
    channels?: Incident["channelRules"];
    memberWecom?: boolean;
  },
  now = Date.now(),
) {
  const { target, rule, level, observedAt, status, detail } = input;
  const minutes = s.policy?.overrides[p.id] ?? s.policy ?? defaults;
  const matches = s.incidents.filter(a => {
    if (a.project !== p.id || a.target !== target || a.rule !== rule) return false;
    // 保留原单对应的业务入口。更换 URL 或业务判据后，新配置的成功只能证明新入口。
    if (!isActiveIncident(a)) return true;
    const key = incidentServiceProbeKey(a);
    return key === undefined || key === input.probeKey;
  });
  let a = matches.find(isActiveIncident);
  const lastCase = matches[0];
  const latestObservation = matches.flatMap((item) => item.observations).reduce((at, o) => Math.max(at, o.at), 0);
  const latest = matches.reduce((at, item) => Math.max(at, item.review?.lastObservedAt ?? 0), latestObservation);
  if (observedAt < latest || (observedAt === latest && !input.evaluated))
    return { id: a?.id ?? matches[0]?.id ?? "", message: "旧观测已忽略" };
  const effectiveAt = input.evaluated ? now : observedAt;
  if (!a && lastCase?.manualClosure && effectiveAt <= lastCase.manualClosure.at)
    return { id: lastCase.id, message: "关闭前的观测已忽略" };
  if (!a && lastCase?.status === "已解除" && !lastCase.manualClosure && lastCase.review && lastCase.review.outcome !== "确认故障") {
    const review = lastCase.review;
    if (observedAt < (review.lastObservedAt ?? 0) || effectiveAt <= (review.resumedAt ?? review.at))
      return { id: lastCase.id, message: "核实前的观测已忽略" };
    if (!review.resumedAt) {
      if (!review.mute && keepReview(s, lastCase, input, now))
        return { id: lastCase.id, message: "已记录巡检，原告警已核实解除" };
      if (review.mute && status !== "异常") {
        review.lastObservedAt = observedAt;
        return { id: lastCase.id, message: "已记录巡检，手动关闭的同类误报仍停止提醒" };
      }
    }
  }
  const condition = status === "异常" ? input.conditionKey ?? faultKey(detail, input.certificateFingerprint) : undefined;
  if (condition) {
    // 另一个故障建单或恢复后，原来的误报记录仍然有效。
    const closed = matches.find((item) => item.status === "已解除" && !item.manualClosure &&
      item.review?.outcome === "误报" && item.review.mute?.faultKey === condition &&
      (!item.review.resumedAt || effectiveAt <= item.review.resumedAt) &&
      item.review.probeKey === input.probeKey && (level !== "紧急" || item.review.mute.level === "紧急"));
    if (closed?.review?.mute) {
      if (closed.review.resumedAt) return {id: closed.id, message: "重新启用前的旧观测已忽略"};
      const mute = closed.review.mute;
      if (observedAt > Math.max(closed.review.at, mute.lastMatchAt ?? 0)) {
        mute.repeats++;
        mute.lastMatchAt = observedAt;
        closed.review.lastObservedAt = observedAt;
      }
      return {id: closed.id, message: "已记录相同误报，本次不再告警"};
    }
  }
  if (!a && status !== "异常")
    return { id: "", message: "已核对观测，当前无在办告警" };
  const obs: Observation = {
    at: observedAt,
    status,
    source: input.source || (mode === "demo" ? "演练探针" : "接入采集器"),
    ...(condition && {faultKey: condition, level}),
    probeKey: input.probeKey ?? (condition ? null : undefined),
    ...(input.serviceProbe && {serviceProbe: true as const}),
    ...(input.validUntil !== undefined ? { validUntil: input.validUntil } : {}),
    detail,
  };
  if (!a) {
    const id =
      (mode === "demo" ? "ALT-" : "LIVE-") +
      ++s.sequence +
      (mode === "live" && s.realm ? "-" + s.realm : "");
    a = {
      id,
      project: p.id,
      target,
      rule,
      title: input.title,
      level,
      owner: p.owner,
      backup: p.backup,
      ...(defaults.memberWecom && {memberWecom:true}),
      assignee: "",
      status: "待接手",
      first: observedAt,
      last: observedAt,
      deadline:
        now + (level === "紧急" ? minutes.urgent : minutes.key) * 60_000,
      awaitingDispatch: mode === "live",
      ackWindowMinutes: level === "紧急" ? minutes.urgent : minutes.key,
      channelRules:
        defaults.channels ??
        (p.personal ? { key: ["企业微信"], urgent: ["企业微信"] } : undefined),
      count: 1,
      escalated: false,
      observations: [obs],
      notices: [],
      history: [{ at: now, title: "发现异常", detail }],
    };
    s.incidents.unshift(a);
    queueNotices(a, mode, "首发", a.owner, now);
    audit(
      s,
      p.id,
      "建立告警",
      id,
      "本地调度器",
      input.title,
      "项目告警规则",
      now,
    );
  } else {
    a.observations.push(obs);
    if (status === "异常") {
      a.count++;
      a.last = observedAt;
      if (a.level !== "紧急" && level === "紧急") {
        a.level = "紧急";
        a.ackWindowMinutes = minutes.urgent;
        a.deadline = Math.min(a.deadline, now + minutes.urgent * 60_000);
        queueNotices(a, mode, "升级", a.owner, now);
        a.history.push({
          at: now,
          title: "等级升为紧急",
          detail: "同一待办使用已配置的紧急通知渠道。",
        });
      }
    } else if (status === "恢复") verify(s, a, "观测复查", now);
  }
  return { id: a.id, message: "已记录观测", recorded: true };
}
export function demoInspection(
  s: Workspace,
  project: string,
  now: number,
  planned = now,
) {
  const selected = s.projects.filter((p) => !project || p.id === project);
  if (!selected.length) throw new Problem("找不到所选项目。");
  for (const p of selected) {
    const services = s.resources.filter(
      (r) =>
        r.module === "resources" &&
        r.project === p.id &&
        r.group === "项目服务",
    );
    const unhealthy = services.filter((r) => r.status === "异常");
    const missing = services.filter((r) =>
      ["未接入", "未运行", "无数据"].includes(r.status),
    );
    const detail =
      "核查 " +
      services.length +
      " 项服务，异常 " +
      unhealthy.length +
      " 项，缺少观测或执行记录 " +
      missing.length +
      " 项。";
    s.runs.unshift({
      id: "RUN-" + randomUUID().slice(0, 8),
      project: p.id,
      name: "服务可用性巡检",
      target: p.name,
      planned,
      at: now,
      result: unhealthy.length || missing.length ? "异常" : "成功",
      detail,
    });
    for (const svc of unhealthy) {
      const interval = s.policy?.overrides?.[p.id] ??
        s.policy ?? { key: 15, urgent: 5 };
      const signal = observe(
        s,
        "demo",
        p,
        {
          eventId: randomUUID(),
          project: p.id,
          rule: "服务可用性",
          target: svc.code,
          title: svc.name + "健康检查失败",
          level: "紧急",
          observedAt: now,
          status: "异常",
          detail:
            svc.fields.find(([key]) => key === "观测依据")?.[1] ??
            "健康检查失败。",
        },
        interval,
        now,
      );
      svc.alertId = signal.id;
    }
    audit(
      s,
      p.id,
      "完成服务巡检",
      p.id,
      "本地调度器",
      detail,
      "演示巡检计划",
      now,
    );
  }
  s.runs = s.runs.slice(0, 600);
  return "已完成 " + selected.length + " 个项目的本地演练巡检";
}
export function applyResource(
  s: Workspace,
  r: Resource,
  choice: string,
  now: number,
  scope = "申请范围",
) {
  if (!r.action) throw new Problem("当前状态没有可执行操作。", 409);
  const step = r.action;
  let result = "";
  let next: string | undefined;
  const setField = (label: string, value: string) => {
    r.fields = r.fields.filter(([k]) => k !== label);
    r.fields.push([label, value]);
  };
  switch (step) {
    case "核验已处理入口":
      setField("入口 B", "edge-b · 演练复验已返回新证书");
      setField("当前处置", "已复核最新有效绑定清单");
      r.status = "全部生效";
      result = "只复验未完成的入口 B，两个入口证书均已生效。";
      break;
    case "核对并解绑": {
      const current = r.checks?.binding;
      const keep = s.resources.filter(
        (other) =>
          other.module === "domains" &&
          other.group === "域名绑定" &&
          other.id !== r.id &&
          other.name === r.name &&
          other.status === "保留",
      );
      if (
        r.status !== "待解绑" ||
        !current?.sourceKnown ||
        !current.verified ||
        current.dependencies !== 0 ||
        (!keep.length && !current.retired) ||
        keep.some(
          (other) =>
            !other.checks?.binding?.reachable ||
            !other.checks?.binding?.verified,
        )
      ) {
        r.status = "待核查";
        r.tone = "warn";
        result = "目标依赖或保留入口未通过复核，暂停本次解绑。";
        break;
      }
      current.reachable = false;
      r.status = "已解绑";
      setField("复验结果", "目标绑定已解除，保留入口均可用");
      result = "仅解除所选测试绑定，" + keep.length + " 个保留入口复查正常。";
      break;
    }
    case "复核清理候选": {
      const check = r.checks?.image;
      if (
        r.status !== "可清理" ||
        !check?.scanOk ||
        check.running !== 0 ||
        check.deployments !== 0 ||
        check.protectedUntil == null ||
        check.protectedUntil > now
      ) {
        r.status = "已跳过";
        r.tone = "warn";
        result = "执行前复核未通过，保留镜像并交责任人核查。";
        break;
      }
      r.status = "已清理";
      setField(
        "实际释放",
        check.bytes == null
          ? "待核实"
          : Math.round(check.bytes / 1048576) + " MB · 演练观测",
      );
      result = "已复核运行与部署引用、回滚保留，完成演练清理并记录释放量。";
      break;
    }
    case "复核续费观测":
      r.status = "风险解除";
      setField("剩余期限", "37 天 · 新的演练观测");
      result = "新的有效到期时间已移出提醒窗口。";
      break;
    case "隔离恢复演练":
      r.status = "隔离验证通过";
      next = "审批演练切换";
      r.tone = "info";
      setField("演练故障时间", new Date(now).toISOString());
      setField("验证状态", "隔离位置验证通过，生产切换待审批");
      result = "已将演示恢复点还原到隔离位置并通过业务探测。";
      break;
    case "审批演练切换":
      if (choice === "拒绝") {
        r.status = "已暂缓";
        next = "审批演练切换";
        result = "审批未通过，保留隔离恢复结果。";
        r.tone = "warn";
        break;
      }
      if (choice !== "批准") throw new Problem("请选择本次演练的审批结果。");
      r.status = "已批准切换";
      next = "复核演练业务";
      result = "演练切换已获批准，等待切换后的业务复查。";
      break;
    case "复核演练业务": {
      const fault = Date.parse(
        r.fields.find(([k]) => k === "演练故障时间")![1],
      );
      const point = Date.parse(r.fields.find(([k]) => k === "最近恢复点")![1]);
      const loss = Math.max(0, Math.round((fault - point) / 60000)),
        elapsed = Math.max(0, Math.round((now - fault) / 1000));
      const goal =
        r.checks?.recovery ??
        (r.group === "整机备份"
          ? { lossMinutes: 240, durationSeconds: 7200 }
          : { lossMinutes: 15, durationSeconds: 1800 });
      setField("实际数据损失", loss + " 分钟");
      setField("实际恢复用时", elapsed + " 秒");
      setField(
        "目标核对",
        loss <= goal.lossMinutes && elapsed <= goal.durationSeconds
          ? "两项目标均达成"
          : "至少一项目标超限",
      );
      r.status = "已复验";
      result = "切换后业务探测通过，已按故障与恢复点时间核对损失及用时。";
      break;
    }
    case "审批申请":
      if (choice === "拒绝") {
        r.status = "已驳回";
        next = "修订并重提";
        result = "申请用途需补充，审批前权限保持原状。";
        r.tone = "warn";
        break;
      }
      if (choice !== "批准") throw new Problem("请选择审批结果。");
      {
        const requested =
          r.fields.find(([k]) => k === "申请动作")?.[1] ?? r.name;
        const approved =
          scope === "仅查询" && requested === "处置项目服务"
            ? "查询项目服务"
            : requested;
        const person = r.fields.find(([k]) => k === "申请人")?.[1] ?? r.owner;
        r.status = "已生效";
        setField("核准范围", approved);
        setField("当前权限", approved + " · 审批授权");
        result = "批准范围已生效：" + approved + "。";
        audit(
          s,
          r.project,
          "批准权限申请",
          r.code,
          "演示管理员",
          approved,
          "管理员审批",
          now,
        );
        s.resources.unshift({
          id: "GRANT-" + randomUUID(),
          module: "access",
          group: "有效授权",
          project: r.project,
          name: approved,
          code: r.code,
          status: "已生效",
          tone: "good",
          owner: person,
          time: now,
          action: "撤销演示授权",
          fields: [
            ["成员", person],
            ["范围", approved],
            ["来源", "管理员审批 · " + r.code],
            ["申请对象", r.project],
          ],
        });
        audit(
          s,
          r.project,
          "权限实际生效",
          r.code,
          "本地授权服务",
          approved,
          "关联审批记录",
          now,
        );
      }
      break;
    case "撤销演示授权":
      r.status = "已撤销";
      setField("在途操作", "演示范围没有在途任务");
      result = "本次授权已撤销，新操作须重新验权。";
      break;
    case "修订并重提":
      if (choice.trim().length < 2)
        throw new Problem("请填写修订后的申请用途。");
      setField("用途", choice.trim().slice(0, 200));
      r.status = "待审批";
      next = "审批申请";
      result = "已保存修订用途并重新提交。";
      r.tone = "warn";
      break;
    default:
      throw new Problem("该操作不可用。");
  }
  if (!next)
    r.tone = ["已跳过", "待核查"].includes(r.status)
      ? "warn"
      : r.status === "已撤销"
        ? "muted"
        : "good";
  r.action = next;
  r.time = now;
  r.history ??= [];
  r.history.push({ at: now, title: step, detail: result });
  audit(s, r.project, step, r.code, "演示管理员", result, "本地演练授权", now);
  const a = s.incidents.find(
    (x) => x.id === r.alertId && isActiveIncident(x),
  );
  if (a && !next && r.tone === "good") {
    a.observations.push({
      at: now,
      status: "恢复",
      source: "模块演练复查",
      detail: result,
    });
    verify(s, a, "模块复查", now);
  }
  return result;
}
