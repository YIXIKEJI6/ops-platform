import { createHash } from "node:crypto";
import type {
  Incident,
  IncidentGuide,
  Resource,
  Workspace,
} from "../src/domain/model.ts";
import type { LiveConfig } from "./config.ts";
import type { Probe } from "./probes.ts";
import { incidentDomainEvidence, inventoryKey } from "./domain-inventory.ts";
import { incidentServiceProbeKey } from "../src/domain/model.ts";
import { incidentContext } from "../src/domain/incident-location.ts";

export function probeIdentity(p: Probe) {
  return createHash("sha256").update(JSON.stringify([
    p.url, p.expectedStatus ?? 200, p.expectedText, p.expectedJson?.path, p.expectedJson?.equals, p.tokenEnv,
  ])).digest("hex").slice(0, 24);
}

export function incidentProbe(a: Incident, c: LiveConfig) {
  const key = incidentServiceProbeKey(a);
  return c.probes?.find(
    (p) =>
      p.project === a.project && p.target === a.target && p.rule === a.rule &&
      (key === undefined || key === probeIdentity(p)),
  );
}

function renewalAdvice(a: Incident, c: LiveConfig, detail: string) {
  const visibleDomain = incidentContext(a).domain;
  const domain = visibleDomain || "本单登记域名";
  const job = c.jobs?.find(j => j.kind === "certificate" && j.project === a.project && j.id === a.target &&
    j.domain?.toLowerCase() === visibleDomain?.toLowerCase());
  const window = job ? (job.renewDays ?? 5) + " 天续签窗口" : "登记的续签窗口";
  const recovery = "全部登记入口通过新的 TLS 复验，证书指纹匹配新证书，有效期超出" + window + "。";
  const retry = "回到「域名与证书」重新发起该域名续签，逐个查看部署和 TLS 复验回执。";
  if (/DNS|公网地址记录|公网解析|HTTP-01/i.test(detail)) {
    const unavailable = /未取得可靠|查询失败|超时/.test(detail);
    const missing = /没有.*公网地址|缺少.*记录|NXDOMAIN/i.test(detail);
    const mismatch = /解析地址.*不一致|地址.*不匹配/.test(detail);
    const strategy = unavailable ? "从公网重新查询 " + domain + " 的 DNS，取得可靠应答后再决定是否改记录。" :
      missing ? "在权威 DNS 为 " + domain + " 补齐指向公网验证入口的地址记录。" :
      mismatch ? "核对 " + domain + " 的公网解析与 HTTP-01 验证入口，修正不一致的记录或转发。" :
      "核对 " + domain + " 的公网 DNS 是否指向登记的 HTTP-01 验证入口。";
    const dnsStep = unavailable ? "分别查询权威 DNS 和公共解析服务，区分超时、无记录及有效应答。" :
      missing ? "向域名维护人确认公网验证入口，在权威 DNS 补齐 A 记录，使用 IPv6 时补齐 AAAA。" :
      mismatch ? "对照登记的公网验证入口和公网 A/AAAA 应答，修正错误记录或网关转发。" :
      "对照权威 DNS、公网 A/AAAA 应答与业务登记的公网验证入口。";
    return {headline: "证书续签失败 · DNS 校验未通过", strategy, steps: [dnsStep,
      "确认公网 80 端口将 /.well-known/acme-challenge/ 验证请求送达签发服务。", retry], recovery};
  }
  if (/上游证书尚未更新|部署或入口复验|部分生效/.test(detail)) return {
    headline: "证书续签失败 · 部署入口待复验", strategy: "在 " + domain + " 的签发任务中找出仍返回旧证书或复验失败的入口。",
    steps: ["对照每个登记入口的地址、TLS 指纹和有效期，定位尚未生效的绑定。",
      "处理未通过的绑定，检查上游同步与网关配置，再逐入口复验。"], recovery};
  if (/限制当前请求频率|限流|退避/.test(detail)) return {headline: "证书续签失败 · 签发机构限流",
    strategy: "查看签发机构回执的退避时限，等待下一次允许签发的时间。",
    steps: ["在签发任务核对失败时间和下次检查时间，避免反复提交相同申请。", retry], recovery};
  return {headline: "证书续签失败", strategy: "到 " + domain + " 的签发任务查看这次失败停在域名验证、签发还是部署。",
    steps: [/域名校验失败/.test(detail) ? "在域名验证回执对照实际公网验证入口与 HTTP-01 校验结果。" :
      "对照本轮失败回执和逐入口检查，确认需要处理的阶段及目标。", retry], recovery};
}

/** visibleRows has already been projected for the reader or the individual message recipient. */
export function incidentGuide(
  a: Incident,
  c: LiveConfig,
  visibleRows: Resource[],
): IncidentGuide {
  const p = incidentProbe(a, c);
  const docker = c.routes?.find((r) => r.project === a.project && r.target === a.target && r.rule === a.rule)?.dockerHealth;
  const observation = a.observations.at(-1);
  const detail = observation?.detail || "等待该对象的有效观测。";
  const guide: Omit<IncidentGuide, "revision" | "reviewRevision"> = {
    headline: a.monitoring ? a.title : a.rule,
    cause: detail,
    strategy: "打开本单的观测记录，按「"+(observation?.source || "采集来源")+"」追查「"+a.rule+"」的失败回执。",
    steps: [],
    recovery: "同一对象的「"+a.rule+"」在末次异常后取得新的正常读数。",
    probe: !!p,
  };
  if (a.monitoring) {
    guide.recovery = a.monitoring.recovery;
    guide.strategy = a.monitoring.metric === "renewal"
      ? "打开阿里云续费页面，核对资源及到期时间。"
      : a.monitoring.metric === "balance" || a.monitoring.metric === "arrears"
        ? "在阿里云资金账户核对可用额度和扣款记录。"
        : a.monitoring.metric === "billingGap" ? "检查阿里云只读接入和最近一次有效额度读数。"
          : "打开资源趋势或指标来源，核对异常区间和本次阈值。";
  }

  if (p) {
    const tls = new URL(p.url).protocol === "https:";
    guide.recovery =
      (tls ? "TLS 校验通过，" : "") +
      "入口返回 HTTP " +
      (p.expectedStatus ?? 200) +
      (p.expectedJson ? "，业务字段 " + p.expectedJson.path.join(".") + " 匹配登记值" : p.expectedText ? "，并匹配登记的业务标记" : "") +
      "。";
  }
  if (docker) {
    const service = visibleRows.find((r) => r.group === "项目服务" && r.project === a.project && r.code === a.target && r.dockerService?.instanceId === docker.instanceId);
    if (service) guide.serviceResource = service.id;
    guide.recovery = "至少有 " + docker.minRunning + " 个运行副本，所有运行副本都在本次异常之后完成新的健康检查，且退出码均为 0。";
  }
  if (a.rule === "关键备份保护") {
    const job = visibleRows.find((r) => r.module === "backups" && r.execution && r.project === a.project && r.code === a.target);
    if (job) guide.backupJob = job.id;
    guide.recovery = "重新读取同一保护对象的备份清单，取得目标时限内可验证的恢复点。";
  }

  if (a.status === "已恢复" || observation?.status === "恢复") {
    guide.headline = a.status === "已恢复" ? "已验证恢复" : "已观测到恢复";
    guide.strategy =
      a.status === "已恢复"
        ? "查看恢复观测和处理时间线。"
        : "复核这次恢复观测的有效期。";
  } else if (observation?.status === "待核实" || a.notificationPaused) {
    guide.headline = "观测待核实";
    guide.strategy = detail.includes("凭据") ? "核对登记的只读凭据、有效期和目标任务的访问范围，再复测同一入口。" : "先恢复采集并取得新观测，再判断业务状态。";
  } else if (a.rule === "证书续签失败" || (a.rule === "治理复核" && a.location?.certificate)) {
    Object.assign(guide, renewalAdvice(a, c, detail));
  } else if (
    p &&
    new URL(p.url).protocol === "https:" &&
    /TLS|证书|CERT_|SSL/i.test(detail)
  ) {
    const domain = new URL(p.url).hostname;
    const inventory = incidentDomainEvidence(a, c, visibleRows);
    const facts = inventory?.evidence;
    const record = facts?.记录.find((r) => r.来源 === "登记入口的 TLS 握手");
    const field = (name: string) => record?.证据.find(([k]) => k === name)?.[1];
    const expired =
      /过期|CERT_HAS_EXPIRED/i.test(detail) || record?.状态 === "已过期";
    const mismatch =
      field("域名与证书匹配") === "不匹配" ||
      /ALTNAME_INVALID|域名不匹配/i.test(detail);
    const expiry = field("到期时间（北京时间）");
    const binding = facts?.记录
      .find((r) => r.来源 === "项目域名绑定清单")
      ?.证据.find(([k]) => k === "目标绑定")?.[1];
    const comparison = field("主机证书比对");
    const location = field("建议核对位置");
    guide.headline = expired
      ? "HTTPS 证书已过期" + (mismatch ? "且域名不匹配" : "")
      : mismatch
        ? "HTTPS 证书与域名不匹配"
        : "HTTPS 证书校验失败";
    guide.cause = [
      expired && expiry
        ? "入口证书于 " + expiry + "（北京时间）到期。"
        : expired
          ? "入口证书已超过有效期。"
          : "",
      mismatch ? "返回的证书未覆盖 " + domain + "。" : "",
      !expired && !mismatch
        ? detail
        : "TLS 握手校验失败，未取得业务 HTTP 响应。",
    ].join("");
    if (mismatch && inventory?.unconfirmedBinding) {
      guide.reviewDomainBinding = inventory.unconfirmedBinding;
      guide.headline = "HTTPS 巡检域名的站点绑定待核对";
      guide.cause = [
        "探针访问 " + domain + " 时，监听返回的证书未覆盖该域名。",
        expired && (expiry ? "这张证书已于 " + expiry + "（北京时间）到期。" : "这张证书已过期。"),
        comparison && "该证书" + comparison + "。",
        binding && binding + "。",
      ].filter(Boolean).join("");
      guide.strategy = (location ? "可在 " + location + " 核对绑定。" : "") +
        "先核对业务实际使用的域名和上线状态。待上线的地址保留为上线前检查。若业务已上线，按实际入口核对探针和证书。";
      guide.steps = [
        "打开本单的域名绑定，核对巡检地址、主机绑定与证书来源。",
        "业务仍待上线时，等该域名完成部署后再复测。若实际业务使用其他域名，先更正业务巡检地址。",
        "业务确实使用这个域名时，核对实际网关上的同名站点和证书。只在确认属于该站点的入口处理证书，再复测。",
      ];
    } else if (!expired && !mismatch) {
      guide.strategy = "先核对证书链、探测端信任设置和实际的 HTTPS 入口。定位并处理握手错误后复测。";
      guide.steps = ["核对该域名在入口返回的证书有效期、域名和证书链。", "按核对结果修正入口或探测配置，再回到本单复测。"];
    } else {
      guide.strategy =
        "核对实际终止 TLS 的入口，为该域名绑定有效证书和完整证书链，再复测。";
      if (location) guide.strategy = "先在 " + location + " 核对 " + domain +
        " 的站点绑定。为该域名配置有效证书和完整证书链，保留原站点后复测。";
      guide.steps = [
        [
          location && "同域名握手已在 " + location + " 复现公网证书。",
          comparison && "入口证书" + comparison + "。",
          binding && binding + "。",
          location ? "确认新域名应转发的业务，再核对这个监听的站点匹配。" : "核对 DNS 指向的网关、负载均衡或 Nginx 的 443 站点绑定。",
        ]
          .filter(Boolean)
          .join(""),
        "在实际入口绑定覆盖 " +
          domain +
          " 的有效证书、匹配的私钥和完整证书链。若为 Nginx，先验证配置，再平滑重载。",
        "保留原绑定以备回退。更新后在此复测，核对域名、有效期和 HTTP 结果。",
      ];
      const jobs = (c.jobs ?? []).filter(
        (j) =>
          j.kind === "certificate" &&
          j.project === a.project &&
          j.domain?.toLowerCase() === domain,
      );
      if (jobs.length === 1) {
        const id = "job/" + a.project + "/" + jobs[0].id;
        if (visibleRows.some((r) => r.id === id && r.execution && r.action))
          guide.certificateJob = id;
      }
      guide.manualCertificate = !guide.certificateJob;
    }
  } else if (p && /HTTP\s+\d{3}/.test(detail)) {
    const actual = detail.match(/HTTP\s+(\d{3})/)![1];
    guide.headline =
      p.expectedJson && /业务字段/.test(detail) && Number(actual) === (p.expectedStatus ?? 200)
        ? "业务字段未通过核验"
        : /业务标记未通过/.test(detail) &&
      Number(actual) === (p.expectedStatus ?? 200)
        ? "响应内容未匹配业务标记"
        : "入口返回 HTTP " + actual;
    guide.strategy = Number(actual) >= 500 ? "核对网关与上游服务在这次失败时的响应。" :
      Number(actual) === (p.expectedStatus ?? 200) ? "核对响应里的业务结果与原探针预期。" :
      "核对探针请求的路径、权限及预期状态码。";
    guide.steps = [Number(actual) >= 500 ? "按异常时间查看网关的上游状态、超时及服务实例健康记录。" :
      p.expectedJson ? "查看原响应中的 "+p.expectedJson.path.join(".")+"，对照已登记的值和数据类型。" :
      "核对业务路由、访问凭据和响应内容。", "在原单复测同一入口，检查 HTTP 状态和登记的业务判据。"];
  } else if (p) {
    guide.headline = "服务入口探测失败";
    guide.strategy = "检查域名解析、端口监听和连接超时，再对同一入口复测。";
    guide.steps = ["从探针所在网络核对该地址的 DNS、目标端口和网关可达性。","修复连接后，在原单复测同一地址。"];
  } else if (docker) {
    guide.headline = detail.includes("最低数量") ? "服务运行副本不足" : "容器自检未通过";
    guide.strategy = "在 " + docker.composeProject + " 核对 " + docker.service + " 的运行副本、最近自检和依赖状态。";
    guide.steps = [
      "打开项目资源中对应的服务，核对主机、容器内检查入口、退出码和最近检查时间。",
      "若副本缺失，核对该服务的启动和发布记录。若自检失败，先核对同一时段的服务日志和依赖。",
      "处理完成后等待该服务产生新自检，再复核原告警。",
    ];
  } else if (a.rule === "关键备份保护") {
    guide.headline = detail.includes("超过") ? "备份恢复点超出保护时限" : "缺少可验证的备份恢复点";
    guide.strategy = "核对最近一次备份任务和备份位置，再为同一对象生成并验证新的恢复点。";
    guide.steps = ["查看最近恢复点、数据损失目标及任务回执。", "检查备份计划、目标位置可用性及写入权限。", "确认对象后运行备份，再独立核对新恢复点的时间和完整性。"];
  } else if (a.rule === "治理复核") {
    const job = c.jobs?.find(j => j.project === a.project && j.id === a.target);
    const action = job?.kind === "binding" ? "核对入口域名、绑定清单和最近部署回执" :
      job?.kind === "image" ? "核对目标镜像的容器引用、保留版本和清理回执" :
      job?.kind === "data" || job?.kind === "machine" ? "核对原备份目标、最近可验证恢复点和备份任务回执" :
      "打开原任务，核对失败步骤和该步骤的执行回执";
    guide.strategy = action + "。";
    guide.steps = [action + "，确认任务和操作对象仍与登记一致。", "处理后复查同一任务，等待治理复核返回完成结果。"];
    guide.recovery = "同一登记对象取得新的复核完成回执。";
  } else if (a.rule === "SSH 采集可用性" || a.rule === "云账号采集可用性") {
    const ssh = a.rule.startsWith("SSH");
    guide.strategy = ssh ? "到「接入监控 → SSH 主机」查看这台主机最近成功时间和连接失败回执。" :
      "到「接入监控 → 阿里云账号」核对该账号和地域本轮读取 ECS 清单的回执。";
    guide.steps = ssh ? ["按回执核对网络连通性、已登记主机指纹或账号凭据。","恢复授权后触发一次只读采集，查看最近读数时间。"] :
      ["核对该地域的 ECS 列表读取权限、凭据有效期和云 API 状态。","重新拉取同账号、同地域的实例清单。"];
    guide.recovery = ssh ? "同一 SSH 主机在本次中断后取得新的有效容量读数。" : "同一账号、同一地域在中断后成功读取新的 ECS 清单。";
  } else if ((a.monitoring && ["balance","arrears","renewal","billingGap"].includes(a.monitoring.metric)) || /实例到期|云侧欠费/.test(a.rule)) {
    const renewal = a.monitoring?.metric === "renewal" || a.rule === "实例到期";
    const missing = a.monitoring?.metric === "billingGap";
    guide.strategy = missing ? "检查云账号账单读取权限和最近一次成功的额度读取时间。" : renewal ?
      "在阿里云续费页按实例核对到期日和续费状态。" : "在阿里云资金账户核对可用额度、扣款和欠费记录。";
    guide.steps = [missing ? "核对资金接口回执和凭据有效期，再读取一次账号额度。" : renewal ?
      "核对项目仍使用这台实例，由负责账号处理续费，再刷新云侧到期日。" :
      "由负责账号处理账务，刷新同一账号资金状态，确认本规则的恢复条件。"];
    if (!a.monitoring) guide.recovery = renewal ? "云侧重新读取的实例到期日已离开预警窗口。" : "云侧重新读取同一账号，明确欠费已解除。";
  } else if (a.monitoring || /CPU|内存|磁盘|系统盘/i.test(a.rule)) {
    const metric=a.monitoring?.metric ?? a.rule;
    guide.strategy = /disk|磁盘|系统盘/.test(metric) ? "查看该主机系统盘占用趋势，核对增长最快的日志、目录和容器卷。" :
      /memory|内存/.test(metric) ? "核对可用内存趋势及占用最高的进程、容器，留意交换或内存不足记录。" :
      /cpu|CPU/i.test(metric) ? "定位 CPU 升高开始的时间，核对主机上的高占用进程、容器及同期任务。" :
      metric==="inbound" ? "按实例和网卡核对公网入流量趋势，定位流量上升的服务或任务。" :
      "核对自定义指标上报对象、单位、触发阈值和持续时间。";
    guide.steps = ["打开该对象最近的实测趋势，对照触发阈值及异常时间。", "处理异常来源后，再查看同一指标的新采样是否满足恢复条件。"];
  }
  if (!p && incidentServiceProbeKey(a) !== undefined && (a.status === "待接手" || a.status === "处理中")) {
    guide.headline = "原业务入口待核实";
    guide.strategy = "原探针配置已更改、移除或缺少历史核验条件。请核对最初故障的业务入口。";
    guide.recovery = "使用原入口和原业务判据取得新的正常观测，或由接手人核实后登记关闭原因。";
  }
  if (a.status === "已解除" && (a.manualClosure || a.review)) {
    guide.strategy = a.manualClosure ? a.manualClosure.actor + " 已手动关闭。" + a.manualClosure.note :
      a.review!.actor + " 已核实为" + a.review!.outcome + "。" + a.review!.note;
    guide.steps = [];
    delete guide.manualCertificate;
    delete guide.certificateJob;
  }
  // Identical readings across periodic checks must not invalidate a confirmation or reissue a card.
  const revision = createHash("sha256")
    .update(JSON.stringify([a.project, a.id, guide]))
    .digest("hex")
    .slice(0, 20);
  const lastFailure = a.observations.findLast((o) => o.status === "异常");
  const reviewRevision = createHash("sha256").update(JSON.stringify([
    a.project, a.id, a.level, a.status, a.assignee, a.review?.at, p && probeIdentity(p),
    guide.headline, guide.reviewDomainBinding, guide.recovery, observation?.status, a.notificationPaused,
    lastFailure?.faultKey ?? lastFailure?.detail, lastFailure?.probeKey, lastFailure?.level,
  ])).digest("hex").slice(0, 24);
  return { ...guide, registeredProbe: !!p, revision, reviewRevision };
}

export function attachIncidentGuides(s: Workspace, c: LiveConfig) {
  for (const a of s.incidents) a.guide = incidentGuide(a, c, s.resources);
  const dismissed = new Map(s.incidents.filter((a) => a.status === "已解除").map((a) => [a.id, a]));
  for (const row of s.resources) {
    if (row.group !== "项目服务" || !row.alertId) continue;
    const alert = dismissed.get(row.alertId);
    if (!alert || alert.project !== row.project || alert.target !== row.code) continue;
    if (alert.manualClosure) row.fields.push(["告警处置", "已手动关闭，后续异常仍会告警。"]);
    else if (alert.review)
      row.fields.push(["告警核实", "已解除 · " + alert.review.outcome +
        (alert.review.resumedAt ? "，告警已重新启用。" : alert.review.mute ?
          "，同类误报停止提醒，已记录 " + alert.review.mute.repeats + " 次重复观测。" : "，后续巡检仍记录实测结果。")]);
  }
}

export function reviewProbeEvidence(s: Workspace, a: Incident, c: LiveConfig) {
  const p = incidentProbe(a, c);
  if (!p) return;
  const failure = a.observations.findLast((o) => o.status === "异常");
  const tls = s.endpointCertificates?.[inventoryKey(a.project, new URL(p.url).origin)];
  const certificate = tls && failure && Math.abs(tls.at - failure.at) <= 10_000 ? tls.leaf?.fingerprint : undefined;
  return { key: probeIdentity(p), certificate };
}
