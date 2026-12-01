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

export function probeIdentity(p: Probe) {
  return createHash("sha256").update(JSON.stringify([
    p.url, p.expectedStatus ?? 200, p.expectedText, p.expectedJson?.path, p.expectedJson?.equals, p.tokenEnv,
  ])).digest("hex").slice(0, 24);
}

export function incidentProbe(a: Incident, c: LiveConfig) {
  return c.probes?.find(
    (p) =>
      p.project === a.project && p.target === a.target && p.rule === a.rule,
  );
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
    strategy: "核对最近一次异常和对应服务的日志，确认故障范围后处理。",
    steps: [],
    recovery: "取得晚于末次异常的有效恢复观测后复核。",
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
    guide.strategy =
      Number(actual) >= 500
        ? "核对网关和上游服务在该时刻的错误日志，再复测入口。"
        : "核对探针路径、预期状态码和响应内容，再复测入口。";
  } else if (p) {
    guide.headline = "服务入口探测失败";
    guide.strategy = "检查域名解析、端口监听和连接超时，再对同一入口复测。";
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
  } else if (/CPU|内存|磁盘|系统盘/i.test(a.rule)) {
    guide.strategy =
      "核对异常时段的主机指标及占用最高的进程或容器，处理持续超阈值的负载。";
  } else if (/到期|欠费/.test(a.rule)) {
    guide.strategy =
      "核对云控制台的到期或欠费明细，处理后登记结果，等待新的云侧观测。";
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
  return { ...guide, revision, reviewRevision };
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
