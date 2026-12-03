import type { ScheduleClaim } from "./operation-schedule.ts";
import { randomUUID } from "node:crypto";
import type { LiveConfig } from "./config.ts";
import type { openStore } from "./db.ts";
import { recordService } from "./collector.ts";
import { observe, audit, verify, Problem } from "./rules.ts";
import { probeIdentity } from "./incident-guide.ts";
import { isActiveIncident } from "../src/domain/model.ts";
import { validEndpoint } from "./operations.ts";
import { fieldAt, readSmallJson, validFieldPath, validScalar } from "./json-response.ts";
import { withLocalTask, type ReadControl } from "./local-task.ts";
import {
  inspectEndpointCertificate,
  storeEndpointCertificate,
} from "./domain-inventory.ts";

export type Probe = {
  project: string;
  target: string;
  rule: string;
  url: string;
  level: "关键" | "紧急";
  seconds: number;
  expectedStatus?: number;
  expectedText?: string;
  expectedJson?: { path: string[]; equals: string | boolean | number };
  tokenEnv?: string;
  repair?: { url: string; tokenEnv: string };
};
function validJsonCheck(check: NonNullable<Probe["expectedJson"]>) {
  return !!check && validFieldPath(check.path) && validScalar(check.equals);
}
export function validateProbes(ps: Probe[], c: LiveConfig) {
  const keys = new Set<string>();
  for (const p of ps) {
    const key = JSON.stringify([p.project, p.target, p.rule]);
    if (
      keys.has(key) ||
      !c.routes.some(
        (r) =>
          r.project === p.project && r.rule === p.rule && r.target === p.target,
      ) ||
      !validEndpoint(p.url) ||
      !Number.isSafeInteger(p.seconds) ||
      p.seconds < 5 ||
      p.seconds > 86400 ||
      !["关键", "紧急"].includes(p.level) ||
      (p.expectedStatus !== undefined &&
        (!Number.isInteger(p.expectedStatus) ||
          p.expectedStatus < 200 ||
          p.expectedStatus > 399)) ||
      (p.expectedText !== undefined &&
        (typeof p.expectedText !== "string" || p.expectedText.length > 128)) ||
      (p.expectedJson !== undefined && (p.expectedText !== undefined || !validJsonCheck(p.expectedJson))) ||
      (p.tokenEnv !== undefined && (typeof p.tokenEnv !== "string" ||
        !/^OPS_PROBE_[A-Z0-9_]{1,60}$/.test(p.tokenEnv) || new URL(p.url).protocol !== "https:")) ||
      (p.repair &&
        (!validEndpoint(p.repair.url) ||
          !/^OPS_ADAPTER_[A-Z0-9_]{1,60}$/.test(p.repair.tokenEnv)))
    )
      throw Error("服务探针需要已登记的对象、固定入口和有效的巡检策略。");
    keys.add(key);
  }
}
async function checkJsonResponse(response: Response, expected: NonNullable<Probe["expectedJson"]>) {
  const field = expected.path.join(".");
  const body = await readSmallJson(response);
  if ("issue" in body) return {ok:false, detail:body.issue + "，无法核对业务字段 " + field};
  const value = fieldAt(body.value, expected.path);
  if (value === undefined) return {ok:false, detail:"响应缺少业务字段 " + field};
  return value === expected.equals
    ? { ok: true, detail: "业务字段 " + field + " 匹配登记值" }
    : { ok: false, detail: "业务字段 " + field + " 未达到登记值" };
}
export async function sampleService(p: Probe, signal?: AbortSignal) {
  try {
    const token = p.tokenEnv && process.env[p.tokenEnv];
    if (p.tokenEnv && !token)
      return { ok: false, unknown: true, detail: "只读巡检凭据尚未配置，未查询业务结果。" };
    if (token && !/^[\x21-\x7e]+$/.test(token))
      return { ok: false, unknown: true, detail: "只读凭据格式无效，未查询业务结果。" };
    const r = await fetch(p.url, {
      redirect: "error",
      ...(token ? { headers: { authorization: "Bearer " + token } } : {}),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(4500)])
        : AbortSignal.timeout(4500),
      cache: "no-store",
    });
    const expectedStatus = p.expectedStatus ?? 200;
    const statusMatches = r.status === expectedStatus;
    if (p.tokenEnv && [401, 403].includes(r.status)) {
      await r.body?.cancel();
      return { ok: false, unknown: true, detail: "HTTP " + r.status + "，只读凭据未获准查询该业务结果。" };
    }
    if (p.expectedJson && statusMatches) {
      const result = await checkJsonResponse(r, p.expectedJson);
      return { ok: result.ok, detail: "HTTP " + r.status + "，" + result.detail };
    }
    let match = statusMatches;
    if (p.expectedText && match) {
      const reader = r.body?.getReader();
      let body = "",
        size = 0;
      const decoder = new TextDecoder();
      if (reader)
        try {
          while (size < 32768) {
            const x = await reader.read();
            if (x.done) break;
            const part = x.value.subarray(0, 32768 - size);
            size += part.length;
            body += decoder.decode(part, {
              stream: true,
            });
            if (body.includes(p.expectedText)) break;
          }
        } finally {
          await reader.cancel();
        }
      match = body.includes(p.expectedText);
    } else await r.body?.cancel();
    return {
      ok: match,
      detail:
        "HTTP " +
        r.status +
        (!statusMatches
          ? "，预期 HTTP " + expectedStatus
          : p.expectedText
            ? match
              ? "，业务标记匹配"
              : "，业务标记未通过"
            : ""),
    };
  } catch (error) {
    signal?.throwIfAborted();
    const failure = error as { name?: string; cause?: { code?: string } };
    const code = failure.cause?.code ?? failure.name ?? "";
    const messages: Record<string, string> = {
      CERT_HAS_EXPIRED: "HTTPS 入口的 TLS 证书已过期，连接未通过验证。",
      ERR_TLS_CERT_ALTNAME_INVALID: "返回的 TLS 证书与请求域名不匹配。",
      UNABLE_TO_VERIFY_LEAF_SIGNATURE: "TLS 证书链无法验证到受信任的签发机构。",
      CERT_NOT_YET_VALID: "入口 TLS 证书尚未生效。",
      SELF_SIGNED_CERT_IN_CHAIN: "TLS 证书链包含未受信任的自签名证书。",
      DEPTH_ZERO_SELF_SIGNED_CERT: "入口返回未受信任的自签名 TLS 证书。",
      ENOTFOUND: "入口域名没有可用的 DNS 解析结果。",
      EAI_AGAIN: "DNS 暂时无法解析入口域名。",
      ECONNREFUSED: "目标入口拒绝 TCP 连接。",
      ECONNRESET: "对端在传输完成前重置了连接。",
      TimeoutError: "入口探测在 4.5 秒内未完成。",
      UND_ERR_CONNECT_TIMEOUT: "连接目标入口超时。",
    };
    return {
      ok: false,
      detail: messages[code] ?? "授权入口连接失败，本次未取得有效 HTTP 响应。",
    };
  }
}
async function sample(p: Probe, signal?: AbortSignal) {
  const [service, tls] = await Promise.all([
    sampleService(p, signal),
    inspectEndpointCertificate(p.url, signal),
  ]);
  return { ...service, tls };
}
const pending = new Set<string>();
export async function probe(
  store: ReturnType<typeof openStore>,
  c: LiveConfig,
  p: Probe,
  actor: string,
  planned = Date.now(),
  manual = false,
  options: { schedule?: ScheduleClaim; incidentId?: string; wecomWorkId?: string } = {},
) {
  const { schedule: claim, incidentId } = options;
  const key = JSON.stringify([p.project, p.target, p.rule]);
  if (pending.has(key)) return "已有巡检正在进行";
  pending.add(key);
  const project = c.projects.find((i) => i.id === p.project)!;
  const persist = (
    x: Awaited<ReturnType<typeof sample>>,
    automatic = false,
    ctl?: ReadControl,
  ) => {
    const now = Date.now();
    return store.change("live", (s) => {
      ctl?.check(s);
      if (
        incidentId &&
        !s.incidents.some(
          (a) =>
            a.id === incidentId &&
            a.project === p.project &&
            a.target === p.target &&
            a.rule === p.rule &&
            a.status === "处理中" &&
            a.assignee === actor,
        )
      )
        throw new Problem("原告警或接手人已变化，请查看最新记录。", 409);
      storeEndpointCertificate(s, p, x.tls);
      const out = observe(
        s,
        "live",
        project,
        {
          project: p.project,
          target: p.target,
          rule: p.rule,
          eventId: randomUUID(),
          title: p.target + " · " + p.rule,
          probeKey: probeIdentity(p),
          serviceProbe: true,
          certificateFingerprint: x.tls?.leaf?.fingerprint,
          level: p.level,
          status: x.unknown ? "待核实" : x.ok ? "恢复" : "异常",
          source: incidentId ? actor + " · 定向复测" : automatic ? "单步修复复查器" : manual ? actor + " · 手动巡检" : "后台服务探针",
          observedAt: now,
          detail: x.detail,
        },
        {
          key: c.keyMinutes,
          urgent: c.urgentMinutes,
          channels: c.notificationChannels,
        },
        now,
      );
      const z = recordService(
        s,
        c,
        {
          ...p,
          name: p.target,
          status: x.unknown ? "无数据" : x.ok ? "正常" : "异常",
          detail: x.detail,
          observedAt: now,
        },
        now,
        {
          planned: automatic ? now : planned,
          claim: automatic ? undefined : claim,
          source: "probe",
        },
      );
      const resource = s.resources.find((r) => r.id === z.id);
      if (resource && z.status !== "已保留最新观测") {
        resource.fields.push(["检查范围", new URL(p.url).protocol === "https:" ? "HTTPS 入口" : "HTTP 入口"]);
        resource.fields.push(["恢复条件", "HTTP " + (p.expectedStatus ?? 200) +
          (p.expectedJson ? " 且业务字段 " + p.expectedJson.path.join(".") + " 匹配登记值" : p.expectedText ? " 且匹配登记的业务标记" : "")]);
      }
      if (resource && out.id && z.status !== "已保留最新观测") resource.alertId = out.id;
      const a = s.incidents.find((a) => a.id === out.id);
      if (incidentId)
        audit(
          s,
          p.project,
          "执行入口复测",
          incidentId,
          actor,
          x.detail,
          "原告警的只读探针",
          now,
        );
      if (out.recorded && a && x.ok && isActiveIncident(a))
        verify(s, a, automatic ? "单步修复复查器" : actor, now);
      if (options.wecomWorkId) {
        const work = s.wecomWork?.find((w) => w.id === options.wecomWorkId && w.incident === incidentId && w.actor === actor);
        const original = s.incidents.find((i) => i.id === incidentId);
        if (work && original) {
          work.body = original.id + " · 复测结果\n" + x.detail + "\n告警状态　" + original.status;
          delete work.checkRevision;
        }
      }
      return out.recorded ? out.id : "";
    });
  };
  try {
    const collect = async (ctl?: ReadControl) => {
      const x = await sample(p, ctl?.signal);
      return { x, id: persist(x, false, ctl) };
    };
    const { x, id } = manual
      ? await withLocalTask(
          store,
          c,
          p.project,
          p.target,
          "operate",
          "服务探测",
          collect,
        )
      : await collect();
    if (incidentId || !id || x.ok || x.unknown || !p.repair || claim?.catchup)
      return x.detail;
    const token = process.env[p.repair.tokenEnv];
    if (!token || token.length < 24) return x.detail;
    const start = store.change("live", (s) => {
      const a = s.incidents.find((a) => a.id === id)!;
      if (a.repair || !isActiveIncident(a)) return false;
      a.repair = {
        result: "执行中",
        detail: "已记录一次获准的单服务修复，等待业务复查。",
      };
      audit(
        s,
        p.project,
        "单步修复",
        p.target,
        "自动修复器",
        "已启动一次修复",
        p.rule,
      );
      return true;
    });
    if (!start) return x.detail;
    let accepted = false;
    try {
      const res = await fetch(p.repair.url, {
        method: "POST",
        redirect: "error",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          project: p.project,
          resource: p.target,
          operation: "repair",
          attemptId: id,
        }),
        signal: AbortSignal.timeout(8000),
      });
      const ack = await res.json();
      accepted = res.ok && ack.accepted === true && ack.attemptId === id;
    } catch {
      /* 结果不明时仍需独立复查 */
    }
    const post = await sample(p);
    persist(post, true);
    store.change("live", (s) => {
      const a = s.incidents.find((a) => a.id === id)!;
      a.repair = {
        result: post.ok ? "已验证恢复" : "转人工",
        detail: (accepted ? "执行器受理。" : "执行结果待核实。") + post.detail,
      };
      audit(
        s,
        p.project,
        "修复后业务复查",
        p.target,
        "自动修复器",
        a.repair.result,
        p.rule,
      );
    });
    return post.detail;
  } finally {
    pending.delete(key);
  }
}
