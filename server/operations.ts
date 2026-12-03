import { storeOutcome, type ScheduleClaim } from "./operation-schedule.ts";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { isIP, isIPv4 } from "node:net";
import { isAbsolute, normalize } from "node:path";
import { isActiveIncident } from "../src/domain/model.ts";
import type {
  CertificateRunStep,
  Resource,
  RunningTask,
  TaskPermission,
  Workspace,
} from "../src/domain/model.ts";
import type { LiveConfig } from "./config.ts";
import type { openStore } from "./db.ts";
import { demand } from "./access.ts";
import { audit, observe, Problem, queueNotices, verify } from "./rules.ts";
import {
  finishTask,
  registerTask,
  terminalReceipt,
  type ExecutorReceipt,
} from "./execution.ts";
import { withLocalTask } from "./local-task.ts";
import { domainName } from "./domain-inventory.ts";

export type JobKind = "certificate" | "binding" | "image" | "data" | "machine";
export type Job = {
  id: string;
  project: string;
  name: string;
  kind: JobKind;
  managedBy?: "member";
  automatic?: boolean;
  minutes: number;
  window?: [number, number];
  domain?: string;
  certificateOwner?: string;
  renewDays?: number;
  handoffDays?: number;
  retainMinutes?: number;
  imageHost?: string;
  configurationIssue?: string;
  allowInPlace?: boolean;
  rpoMinutes?: number;
  rtoMinutes?: number;
  affectedProjects?: string[];
} & ({ endpoint: string; tokenEnv: string; certificateSsh?: undefined } |
  { certificateSsh: {host: string; identityFile: string; knownHostsFile: string}; endpoint?: undefined; tokenEnv?: undefined });
type Store = ReturnType<typeof openStore>;
const catalog = {
  certificate: ["domains", "证书续期"],
  binding: ["domains", "域名绑定"],
  image: ["images", "镜像清单"],
  data: ["backups", "业务数据"],
  machine: ["backups", "整机备份"],
} as const;
export const jobKey = (j: Job) => "job/" + j.project + "/" + j.id;
export const certificateRenewalDays = (j: Job) => j.renewDays ?? 5;
const text = (v: unknown, limit = 120) =>
  typeof v === "string" && v.length <= limit ? v.trim() : "";
const integer = (v: unknown) =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
const positive = (v: unknown) => integer(v) !== null && Number(v) > 0;
const fingerprint = (v: unknown) =>
  typeof v === "string" && /^[0-9a-f]{64}$/i.test(v) ? v.toLowerCase() : "";
export function validEndpoint(raw: string) {
  try {
    const u = new URL(raw);
    return (
      !u.username &&
      !u.password &&
      !u.hash &&
      !u.search &&
      (u.protocol === "https:" ||
        (u.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(u.hostname)))
    );
  } catch {
    return false;
  }
}
export function jobAdapterReady(job: Job) {
  if (job.configurationIssue) return false;
  return job.certificateSsh
    ? existsSync(job.certificateSsh.identityFile) && existsSync(job.certificateSsh.knownHostsFile)
    : (process.env[job.tokenEnv]?.length ?? 0) >= 24;
}
function validCertificateSsh(ssh: NonNullable<Job["certificateSsh"]>) {
  return isIPv4(ssh.host) && [ssh.identityFile,ssh.knownHostsFile].every(path=>
    typeof path==="string" && isAbsolute(path) && normalize(path)===path && /^\/[^\x00-\x1f]+$/.test(path));
}
export function validateJobs(jobs: Job[], projects: string[]) {
  const keys = new Set();
  for (const j of jobs) {
    const memberCertificate = j.managedBy === "member" && j.kind === "certificate";
    const memberProject = j.project === "team-monitoring" || /^team-[a-f0-9-]{36}$/.test(j.project);
    const target =
      /^[\w.-]{1,80}$/.test(j.id) &&
      (projects.includes(j.project) || (memberCertificate && memberProject)) &&
      text(j.name) &&
      j.kind in catalog &&
      !keys.has(jobKey(j));
    const policy =
      positive(j.minutes) &&
      j.minutes <= 1440 &&
      (j.certificateSsh ? memberCertificate && j.endpoint===undefined && j.tokenEnv===undefined && validCertificateSsh(j.certificateSsh)
        : validEndpoint(j.endpoint) && /^OPS_ADAPTER_[A-Z0-9_]{1,60}$/.test(j.tokenEnv));
    const backup = ["data", "machine"].includes(j.kind);
    const managed = (j.certificateOwner===undefined || memberCertificate && /^成员\/[a-z0-9][a-z0-9._@-]{0,79}$/.test(j.certificateOwner)) &&
      (j.managedBy === undefined || (memberCertificate &&
      (j.automatic===undefined || typeof j.automatic==="boolean") &&
      typeof j.domain === "string" && domainName(j.domain.toLowerCase()) &&
      !jobs.some(other=>other!==j && other.kind==="certificate" && other.project===j.project &&
        typeof other.domain==="string" && other.domain.toLowerCase()===j.domain!.toLowerCase())));
    if (
      !target ||
      !policy ||
      !managed ||
      (j.kind === "binding" && !text(j.domain)) ||
      (j.kind === "certificate" &&
        (!positive(certificateRenewalDays(j)) ||
          (j.managedBy!=="member" && (!positive(j.handoffDays ?? 3) ||
          certificateRenewalDays(j) <= (j.handoffDays ?? 3))))) ||
      (j.kind === "image" &&
        (integer(j.retainMinutes) === null || (j.automatic && !j.window))) ||
      (j.window &&
        (j.window.length !== 2 ||
          j.window.some((h) => integer(h) === null || h > 23) ||
          j.window[0] === j.window[1])) ||
      (backup &&
        (!positive(j.rpoMinutes) ||
          !positive(j.rtoMinutes) ||
          !Array.isArray(j.affectedProjects) ||
          !j.affectedProjects.includes(j.project) ||
          j.affectedProjects.some((p) => !projects.includes(p))))
    )
      throw Error("治理任务的范围、执行入口或保护规则不完整。");
    keys.add(jobKey(j));
  }
}
type Facts = Record<string, unknown>;
type Plan = {
  status: string;
  detail: string;
  tone: Resource["tone"];
  step?: string;
  target?: string;
  ref?: string;
  fields?: [string, string][];
  alert?: boolean;
  done?: boolean;
  protection?: { point: number; at: number; state: "current" | "expired" | "missing"; detail: string };
};
const unknown = (detail: string): Plan => ({
  status: "待核查",
  tone: "warn",
  detail,
});
export function decide(j: Job, f: Facts, now: number, manual: boolean): Plan {
  if (f.complete !== true)
    return unknown("本次采集缺少完整证据，等待下一次复核。");
  if (j.kind === "certificate") {
    const remaining =
      typeof f.expiresAt === "number" ? (f.expiresAt - now) / 86400000 : NaN;
    const bindings = Array.isArray(f.bindings) ? (f.bindings as Facts[]) : null;
    if (
      !Number.isFinite(remaining) ||
      !bindings ||
      bindings.some((b) => !b || !text(b.id)) ||
      new Set(bindings.map((b) => b.id)).size !== bindings.length
    )
      return unknown("有效绑定清单或证书到期时间不完整。");
    if (!bindings.length)
      return {
        status: "已无有效绑定",
        tone: "good",
        done: true,
        detail: "已核对当前有效绑定清单为空。",
      };
    const expected = fingerprint(f.expected);
    const member = j.managedBy === "member";
    const renewDays = certificateRenewalDays(j);
    const matched = (b: Facts) => !!expected && fingerprint(b.observed)===expected &&
      (!member || b.verified===true);
    const mismatches = bindings.filter(
      (b) => !matched(b),
    );
    const entryStatus = (b: Facts) => {
      const observed = fingerprint(b.observed);
      if (!observed) return member ? "入口证据待核对" : "结果未知";
      if (matched(b)) return "新证书已生效";
      if (!member) return "当前证书待更新";
      if (expected) return observed === expected ? "目标证书 TLS 校验待核对" : "与目标证书指纹不一致";
      const expires = integer(b.expiresAt) ?? (bindings.length === 1 ? integer(f.expiresAt) : null);
      if (expires && expires <= now) return "当前证书已过期 · 等待签发目标";
      if (b.verified !== true) return "当前证书 TLS 校验待核对";
      return remaining > renewDays || expires && expires - now > renewDays * 86400000
        ? "当前证书有效" : "当前证书有效 · 等待签发目标";
    };
    const fields: [string, string][] = bindings.map(b => ["入口 " + text(b.id),entryStatus(b)]);
    if (expected && !mismatches.length)
      return {
        status: "全部生效",
        tone: "good",
        done: true,
        detail: "全部当前入口的 TLS 指纹与目标证书一致。",
        fields,
      };
    if (remaining > renewDays) {
      if (member && bindings.some(binding => !fingerprint(binding.observed) || binding.verified !== true))
        return {...unknown("至少一个登记入口未通过 TLS 信任或域名校验。"),fields};
      return {
        status: "正常",
        tone: "good",
        detail: "证书尚未进入续期窗口。",
        fields,
      };
    }
    if (!manual && j.managedBy !== "member" && remaining <= (j.handoffDays ?? 3))
      return {
        status: "转人工",
        tone: "bad",
        alert: true,
        detail:
          "已到提醒时间，自动部署停止。" +
          (!expected ? "签发尚未完成。" : "") +
          "待责任人复核的入口为 " +
          mismatches.map((b) => text(b.id)).join("、") +
          "。",
        fields,
      };
    if (!expected)
      return f.issueSafe === true
        ? {
            status: "待签发",
            tone: "warn",
            detail: "已到续期窗口，可申请新证书。",
            step: "issue",
            fields,
          }
        : {
            ...(typeof f.failureCode === "string" && Object.hasOwn(certificateFailures,f.failureCode)
              ? {...unknown(certificateFailure(f)),status:"等待签发条件"}
              : unknown("签发结果未知，需要责任人核对签发平台。")),
            alert: true,
            fields,
          };
    const safe = mismatches.find(
      (b) => fingerprint(b.observed) && b.safeRetry === true &&
        (j.managedBy!=="member" || fingerprint(b.observed)!==expected),
    );
    return {
      status: mismatches.length < bindings.length ? "部分生效" : "待部署",
      tone: "warn",
      step: safe ? "deploy" : undefined,
      target: safe ? text(safe.id) : undefined,
      ref: expected,
      alert: !safe,
      detail: safe
        ? "仅更新确认未生效且可安全重试的入口。"
        : "剩余入口状态不明或不可重试，转责任人复核。",
      fields,
    };
  }
  if (j.kind === "binding") {
    const retained = Array.isArray(f.retained) ? (f.retained as Facts[]) : null;
    if (
      !retained ||
      retained.some(
        (r) => !r || !text(r.id) || r.id === j.id || r.available !== true,
      ) ||
      new Set(retained.map((r) => r.id)).size !== retained.length ||
      f.sourceKnown !== true ||
      f.dependencies !== 0 ||
      !["present", "absent"].includes(String(f.targetState)) ||
      (!retained.length &&
        !(f.retired === true && f.noAffectedServices === true))
    )
      return unknown("依赖、配置来源、目标状态或保留入口的实测结果尚未通过。");
    const fields: [string, string][] = retained.map((r) => [
      "保留入口",
      text(r.id) + " · 业务探测通过",
    ]);
    if (f.targetState === "absent")
      return {
        status: "已解绑并复验",
        tone: "good",
        done: true,
        detail: "目标已解除，已逐项复核保留入口和影响范围。",
        fields,
      };
    if (!manual && (f.retired !== true || f.lowRisk !== true))
      return unknown("自动解除需要下线记录及低风险规则。");
    return {
      status: "待解绑",
      tone: "warn",
      step: "unbind",
      ref: JSON.stringify(retained.map((r) => r.id).sort()),
      detail: "仅解除本次指定的绑定。",
      fields,
    };
  }
  if (j.kind === "image") {
    if (
      !fingerprint(f.digest) ||
      !["present", "absent"].includes(String(f.imageState))
    )
      return unknown("镜像扫描失败或摘要无效。");
    if (f.imageState === "absent")
      return {
        status: "已确认不存在",
        tone: "good",
        done: true,
        detail: "已重新扫描镜像摘要。实际空间按执行器前后观测记录。",
      };
    if (integer(f.running) === null || integer(f.deployments) === null)
      return unknown("容器或部署引用待核实。");
    const fields: [string, string][] = [
      ["运行 / 部署引用", String(f.running) + " / " + String(f.deployments)],
      [
        "预计可回收",
        integer(f.uniqueBytes) === null
          ? "待核实"
          : String(f.uniqueBytes) + " B",
      ],
    ];
    if (Number(f.running) + Number(f.deployments) > 0)
      return {
        status: "在用保护",
        tone: "info",
        detail: "保留仍有关联的制品。",
        fields,
      };
    if (!positive(f.releasedAt) || Number(f.releasedAt) > now)
      return unknown("最后一处引用解除时间待核实。");
    if (now - Number(f.releasedAt) < Number(j.retainMinutes) * 60000)
      return {
        status: "回滚保护中",
        tone: "info",
        detail: "距最后一次解除引用仍在保留期内。",
        fields,
      };
    return {
      status: "可清理",
      tone: "warn",
      step: "remove",
      ref: fingerprint(f.digest),
      detail: "已复核容器、部署引用与回滚保留期。",
      fields,
    };
  }
  const affected = Array.isArray(f.affectedProjects)
    ? f.affectedProjects.map((v) => text(v)).sort()
    : null;
  if (
    !affected ||
    JSON.stringify(affected) !==
      JSON.stringify([...(j.affectedProjects ?? [])].sort())
  )
    return unknown("保护或恢复的项目影响范围有变化。");
  const point = integer(f.pointAt),
    fault = integer(f.faultAt),
    passed = integer(f.verifiedAt);
  if (point === null || point > now)
    return unknown("未取得有效的恢复点时间。核对备份清单，并明确是否存在恢复点。");
  if (fault === null || fault > now)
    return unknown("故障时间缺失或无效，等待执行器核对故障状态。");
  if ((f.verifiedAt !== undefined && (passed === null || passed > now)) ||
      (passed && (!fault || passed < fault)))
    return unknown("业务复验时间与本次故障不符。");
  const fields: [string, string][] = [
    ["恢复点", point ? new Date(point).toLocaleString("zh-CN", {timeZone: "Asia/Shanghai", hour12: false}) + "（北京时间）" : "尚无可验证恢复点"],
    ["最大数据损失", j.rpoMinutes + " 分钟"],
    ["最长恢复时间", j.rtoMinutes + " 分钟"],
    ["影响项目", affected.join("、")],
  ];
  if (
    fault &&
    point &&
    point <= fault &&
    passed &&
    passed >= fault &&
    passed <= now &&
    f.businessOK === true &&
    ((f.isolatedOK === true && f.switched === true) ||
      (j.allowInPlace === true && f.inPlaceVerified === true))
  ) {
    const loss = fault - point,
      elapsed = passed - fault;
    fields.push(
      [
        "实际数据损失 / RPO",
        Math.ceil(loss / 1000) + " 秒 / " + j.rpoMinutes + " 分钟",
      ],
      [
        "实际恢复用时 / RTO",
        Math.ceil(elapsed / 1000) + " 秒 / " + j.rtoMinutes + " 分钟",
      ],
    );
    const met =
      loss <= j.rpoMinutes! * 60000 && elapsed <= j.rtoMinutes! * 60000;
    return {
      status: met ? "恢复验证通过" : "已恢复 · 目标超限",
      tone: met ? "good" : "warn",
      done: true,
      detail:
        f.inPlaceVerified === true
          ? "原地恢复后业务复查通过，已核对保护目标。"
          : "切换后业务复查通过，已核对保护目标。",
      fields,
    };
  }
  if (fault && (!point || point > fault))
    return {
      ...unknown("故障前缺少可验证恢复点，需人工核查。"),
      fields,
      alert: true,
    };
  if (fault && (f.switched === true || f.inPlaceVerified === true))
    return { ...unknown("恢复操作已有记录，等待切换后的业务成功回执及其核验时间。"), fields, alert: true };
  if (fault && f.isolatedOK === true)
    return {
      status: "隔离验证通过",
      tone: "info",
      step: "switch",
      detail: "隔离恢复通过，切换需要核准受影响项目。",
      fields,
    };
  if (fault)
    return {
      status: "待隔离恢复",
      tone: "warn",
      step: "restore",
      detail: "使用故障前的恢复点，在隔离位置验证。",
      fields,
    };
  const protectedNow = point > 0 && now - point <= j.rpoMinutes! * 60000;
  const detail = protectedNow ? "最近可验证恢复点在 " + j.rpoMinutes + " 分钟的数据损失目标内。"
    : point ? "最近可验证恢复点为 " + fields[0][1] + "，已超过 " + j.rpoMinutes + " 分钟的数据损失目标。"
    : "备份清单确认当前没有可验证恢复点。";
  return {
    status: protectedNow ? "受保护" : "待备份",
    tone: protectedNow ? "good" : "warn",
    step: protectedNow ? undefined : "backup",
    detail,
    protection: { point, at: integer(f.observedAt) ?? now,
      state: protectedNow ? "current" : point ? "expired" : "missing", detail },
    fields,
  };
}
export async function adapterCall(
  j: Job,
  op: string,
  target?: string,
  ref?: string,
  attemptId?: string,
  originalOperation?: string,
  stopSignal?: AbortSignal,
  automatic = false,
): Promise<Facts> {
  if (!jobAdapterReady(j)) throw Error("执行器凭据待配置");
  const timeout = AbortSignal.timeout(
    ["cancel", "execution-status"].includes(op)
      ? 4000
      : (j.kind === "machine" || (j.kind === "certificate" && j.managedBy === "member")) && op !== "inspect"
        ? 150000
        : 12000,
  );
  const body = JSON.stringify({
      version: 1,
      project: j.project,
      resource: j.id,
      operation: op,
      target,
      reference: ref,
      attemptId,
      originalOperation,
      ...(j.kind === "certificate" && j.managedBy === "member" ? {renewDays:certificateRenewalDays(j)} : {}),
      ...(op === "unbind" || op === "remove"
        ? { automatic, retainMinutes: j.retainMinutes }
        : {}),
    });
  const signal = stopSignal ? AbortSignal.any([stopSignal, timeout]) : timeout;
  let raw: string;
  if (j.certificateSsh) {
    const {host,identityFile,knownHostsFile} = j.certificateSsh;
    raw = await new Promise<string>((succeed,fail)=>{
      const child = execFile("ssh",["-F","/dev/null","-T","-oBatchMode=yes","-oConnectTimeout=5",
        "-oIdentitiesOnly=yes","-oIdentityAgent=none","-oStrictHostKeyChecking=yes",
        "-oUserKnownHostsFile="+knownHostsFile,"-oGlobalKnownHostsFile=/dev/null",
        "-oClearAllForwardings=yes","-i",identityFile,"root@"+host,"yunxun-certificate"],
      {signal,maxBuffer:65536},(error,stdout)=>error ? fail(Error("未取得签发执行器回执")) : succeed(stdout));
      child.stdin?.on("error",()=>{});
      child.stdin?.end(body+"\n");
    });
  } else {
    const res = await fetch(j.endpoint, {method:"POST",redirect:"error",body,signal,headers:{
      "content-type":"application/json",authorization:"Bearer "+process.env[j.tokenEnv],
    }});
    if (!res.ok) throw Error("执行器返回 HTTP " + res.status);
    raw = await res.text();
  }
  if (raw.length > 65536) throw Error("执行器证据超长");
  const f = JSON.parse(raw);
  if (
    !f ||
    f.project !== j.project ||
    f.resource !== j.id ||
    !Number.isSafeInteger(f.observedAt) ||
    f.observedAt > Date.now() + 2000 ||
    Date.now() - f.observedAt > 60000
  )
    throw Error("执行器证据的对象或时效不符");
  return f;
}
const active = new Set<string>();
const checking = new Set<string>();
const certificateFailures: Record<string,string> = {
  dns:"公网 DNS 未解析到该签发入口，等待域名校验条件恢复。",
  dnsMissing:"域名没有可用于 HTTP-01 的公网地址记录。",
  dnsMismatch:"公网解析地址与登记的 HTTP-01 入口不一致。",
  dnsUnavailable:"暂未取得可靠的 DNS 解析结果，等待下一轮核对。",
  challenge:"域名校验失败，等待下一轮尝试。",
  rate:"签发机构限制当前请求频率，退避后继续尝试。",
  origin:"Windows 上游证书尚未更新，等待复查。",
  deploy:"部署或入口复验未通过，已保留原证书。",
  stale:"证书或登记入口已变化，等待重新核对。",
};
const certificateFailure = (facts: Facts) => typeof facts.failureCode==="string" && Object.hasOwn(certificateFailures,facts.failureCode)
  ? certificateFailures[facts.failureCode] : "签发或部署未完成，等待下一轮尝试。";
const dnsFailureReasons = new Set(["dns","dnsMissing","dnsMismatch","dnsUnavailable"].map(code => certificateFailures[code]));
export const isCertificateDnsFailure = (reason: string | undefined) => !!reason && dnsFailureReasons.has(reason);
export async function reconcileExecutions(store: Store, c: LiveConfig) {
  const tasks = store.load("live").executing ?? [];
  await Promise.all(
    tasks.map(async (task) => {
      if (
        !task.controlled ||
        checking.has(task.id) ||
        (!task.stop && Date.now() - task.started < 160000)
      )
        return;
      const j = c.jobs?.find(
        (job) => job.project === task.project && job.id === task.resource,
      );
      if (!j) return;
      checking.add(task.id);
      try {
        const value = await adapterCall(
          j,
          task.stop ? "cancel" : "execution-status",
          task.target,
          task.reference,
          task.id,
          task.step,
        );
        const certificate = j.kind==="certificate" && j.managedBy==="member";
        const receipt = terminalReceipt(task, value, certificate);
        if (receipt) {
          store.change("live", (s)=>{
            finishTask(s,task.id,receipt);
            const row = certificate ? s.resources.find(r=>r.id===jobKey(j) && r.execution?.attempt===task.id) : undefined;
            if (!row?.execution || task.stop) return;
            row.execution.held=false;
            row.status=receipt.outcome==="failed" ? "失败待重试" : "等待入口复查";
            if (receipt.outcome==="failed") Object.assign(row.certificateEvidence ??= {},{
              failureAt:receipt.completedAt,failureReason:certificateFailure(value),
            });
            const request = s.certificateRenewalRequests?.[row.id];
            const result = s.certificateRenewalResults?.[row.id]?.[request ? "requested" : "automatic"];
            const run = result && !result.finishedAt ? s.runs.find(r => r.id === result.runId) : undefined;
            if (run?.certificate && (task.step === "issue" || task.step === "deploy")) {
              run.certificate.steps.push({id:receipt.receiptId,operation:task.step,entry:task.target,at:receipt.completedAt,
                result:receipt.outcome === "failed" ? "失败" : "成功",
                detail:receipt.outcome === "failed" ? certificateFailure(value) : "按原执行编号取得回执，继续核对登记入口。"});
            }
          });
        } else if (value.attemptId === task.id && task.stop) {
          const status =
            value.outcome === "stopping"
              ? "执行器已接收停止请求"
              : "等待执行器确认实际状态";
          if (task.stop.status !== status)
            store.change("live", (s) => {
              const current = s.executing?.find((t) => t.id === task.id);
              if (current?.stop) current.stop.status = status;
            });
        }
      } catch {
        /* 保留已提交的停止请求，按原编号重查；不重试原操作。 */
      } finally {
        checking.delete(task.id);
      }
    }),
  );
}
export async function runJob(
  store: Store,
  c: LiveConfig,
  j: Job,
  mode: "inspect" | "manual" | "auto" | "switch" | "inplace",
  actor: string,
  expected?: number,
  interactive = false,
  claim?: ScheduleClaim,
  confirmedStep?: "restore" | "backup",
  controls?: { allowWrite: (state: Workspace) => boolean; recordStep: (state: Workspace, step: CertificateRunStep) => void },
) {
  const key = jobKey(j),
    lock = j.kind === "binding" ? "domain/" + j.domain : key;
  const before = store.load("live");
  const pending = before.executing?.find((t) => t.lock === lock);
  const asset = before.resources.find((r) => r.id === key),
    unresolved = asset?.execution;
  const legacy =
    !asset &&
    before.runs.find(
      (r) =>
        r.project === j.project &&
        r.target === j.id &&
        r.name === j.name &&
        !r.schedule,
    );
  const unreviewed =
    legacy && !legacy.review && ["结果未知", "失败"].includes(legacy.result);
  if (claim && (pending || unresolved?.held || unreviewed)) {
    const facts = await adapterCall(j, "inspect");
    const fresh = decide(j, facts, Date.now(), false);
    const note =
      "独立读取当前状态为" +
      fresh.status +
      "。原写任务 " +
      (pending?.id || unresolved?.attempt || (legacy && legacy.id) || j.id) +
      " 等待核对。";
    if (!controls) store.change("live", (s) => storeOutcome(s, claim, "结果未知", note));
    return note;
  }
  if (pending) {
    if (!interactive) return "等待原任务的执行器回执";
    if (mode !== "inspect")
      throw new Problem("该对象的执行器仍有在途任务。", 409);
    return withLocalTask(
      store,
      c,
      j.project,
      j.id,
      "view",
      "复核在途对象",
      async (ctl) => {
        const facts = await adapterCall(
          j,
          "inspect",
          undefined,
          undefined,
          undefined,
          undefined,
          ctl.signal,
        );
        const observed = decide(j, facts, Date.now(), false);
        return store.change("live", (s) => {
          ctl.check(s);
          const asset = s.resources.find((r) => r.id === key);
          if (
            asset?.execution?.attempt === pending.id &&
            s.executing?.some((t) => t.id === pending.id)
          ) {
            asset.fields = asset.fields.filter(([k]) => k !== "最近独立观测");
            asset.fields.push([
              "最近独立观测",
              observed.status + " · " + observed.detail,
            ]);
          }
          audit(
            s,
            j.project,
            "复核在途对象",
            pending.id,
            c.operator,
            observed.detail,
            demand(s, c, j.project, j.id, "view"),
          );
          return (
            "已独立观测对象，当前为" +
            observed.status +
            "。任务结果按执行器回执核对。"
          );
        });
      },
    );
  }
  if (active.has(lock)) throw new Problem("同一对象正在核验。", 409);
  active.add(lock);
  const now = Date.now(),
    project = c.projects.find((p) => p.id === j.project)!;
  const memberCertificate = j.kind === "certificate" && j.managedBy === "member";
  const current = () => store.load("live").resources.find((r) => r.id === key);
  const prior = current();
  try {
    if (store.load("live").executing?.some((t) => t.lock === lock))
      throw new Problem("该对象的执行器仍有在途任务。", 409);
    if (expected !== undefined && prior?.time !== expected)
      throw new Problem("记录已经更新，请重新核对。", 409);
    let controlled = false;
    let certificateFacts: Facts | undefined;
    let operation: CertificateRunStep["operation"] = "inspect";
    let entry: string | undefined;
    const permission =
      mode === "inspect" ? "view" : mode === "manual" ? "manage" : mode;
    let assetFields: [string, string][] = [];
    const read = async (signal?: AbortSignal) => {
      if (j.configurationIssue)
        return {
          status: "待配置",
          tone: "warn",
          detail: j.configurationIssue,
        } as Plan;
      const observation = await adapterCall(
        j,
        "inspect",
        undefined,
        undefined,
        undefined,
        undefined,
        signal,
      );
      controlled = observation.taskControl === 1;
      if (j.kind === "certificate") certificateFacts=observation;
      if (j.kind === "binding")
        assetFields = [
          ["域名", j.domain ?? "待核实"],
          ["配置来源", text(observation.configSource) || "登记对象执行器"],
          [
            "下线登记",
            observation.retired === true
              ? "已登记"
              : observation.retired === false
                ? "未登记"
                : "待核实",
          ],
          [
            "有效依赖",
            integer(observation.dependencies)?.toString() ?? "待核实",
          ],
        ];
      if (j.kind === "image")
        assetFields = [
          ["镜像摘要", fingerprint(observation.digest) || "待核实"],
          [
            "回滚保留时长",
            j.retainMinutes === undefined
              ? "待配置"
              : j.retainMinutes + " 分钟",
          ],
          ["适用时段", j.window ? j.window.join("–") + " 时" : "手动复核"],
        ];
      return decide(
        j,
        observation,
        Date.now(),
        mode === "manual" || mode === "switch",
      );
    };
    const record = (
      p: Plan,
      message: string,
      hold = false,
      attempt?: string,
      transition?: (state: Workspace) => void,
      confirmedWrite = false,
    ) => {
      store.change("live", (s) => {
        if (interactive && !attempt) demand(s, c, j.project, j.id, permission);
        if (s.executing?.some((t) => t.lock === lock && t.id !== attempt))
          throw new Problem("该对象已有新的执行任务。", 409);
        let r = s.resources.find((r) => r.id === key);
        const existingTask = s.executing?.find((t) => t.id === attempt);
        if (
          attempt &&
          p.status !== "执行中" &&
          r?.execution?.attempt !== attempt
        )
          throw new Problem("执行回执已由更新的观测接管。", 409);
        transition?.(s);
        const [module, group] = catalog[j.kind];
        if (!r) {
          r = {
            id: key,
            project: j.project,
            code: j.id,
            name: j.name,
            module,
            group,
            time: now,
            tone: "muted",
            owner: project.owner,
            status: "待观测",
            fields: [],
          };
          s.resources.unshift(r);
        }
        if (j.kind === "certificate" && p.status !== "执行中") {
          const bindings = (p.fields ?? [])
            .filter(([k]) => k.startsWith("入口 "))
            .map(([k]) => k.slice(3))
            .sort();
          const previous = r.execution?.bindings;
          if (
            previous &&
            (bindings.length || p.status === "已无有效绑定") &&
            JSON.stringify(previous) !== JSON.stringify(bindings)
          )
            (r.history ??= []).push({
              at: Date.now(),
              title: "有效绑定变化",
              detail:
                previous.join("、") +
                " → " +
                (bindings.join("、") || "已无有效绑定"),
            });
        }
        r.time = Date.now();
        r.status = p.status;
        r.tone = p.tone;
        if (memberCertificate && p.status !== "执行中") {
          const evidence = r.certificateEvidence ??= {};
          const expiresAt = integer(certificateFacts?.observedExpiresAt) ?? integer(certificateFacts?.expiresAt);
          const at = integer(certificateFacts?.observedAt);
          if (certificateFacts?.complete===true && at && expiresAt && Array.isArray(certificateFacts.bindings) &&
              certificateFacts.bindings.length && certificateFacts.bindings.every((b:Facts)=>fingerprint(b.observed))) {
            Object.assign(evidence,{at,expiresAt,verified:certificateFacts.bindings.every((b:Facts)=>b.verified===true)});
          }
          if (Array.isArray(certificateFacts?.bindings)) {
            evidence.bindings = certificateFacts.bindings.flatMap((binding: Facts | null) => {
              const name = text(binding?.id), ip = text(binding?.ip, 45), port = integer(binding?.port);
              return name && isIP(ip) && port && port <= 65535 && fingerprint(binding?.observed) ? [{name, ip, port}] : [];
            });
            evidence.endpoints = certificateFacts.bindings.flatMap((binding: Facts | null) => {
              const name = text(binding?.id), ip = text(binding?.ip,45), port = integer(binding?.port);
              const proof = fingerprint(binding?.observed);
              return name ? [{
                name, ip:isIP(ip) ? ip : undefined, port:port && port <= 65535 ? port : undefined,
                fingerprint:proof || undefined, expiresAt:integer(binding?.expiresAt) || undefined,
                verified:!!proof && binding?.verified === true,
              }] : [];
            });
          }
          if (p.status === "失败待重试" || p.status === "等待签发条件" || attempt && hold) {
            evidence.failureAt=r.time;
            evidence.failureReason=p.detail;
          }
          if (p.status === "正常" || p.status === "全部生效") {
            delete evidence.failureAt;
            delete evidence.failureReason;
          }
        }
        r.fields = [
          ["观测依据", p.detail],
          ...(p.fields ?? []),
          ...assetFields,
        ];
        if ((j.kind === "data" || j.kind === "machine") && r.lastBackupPoint && !p.protection?.point &&
            !p.fields?.some(([key, value]) => key === "恢复点" && value.includes("北京时间"))) {
          r.fields.push(["上次确认的恢复点（北京时间）",
            new Date(r.lastBackupPoint.at).toLocaleString("zh-CN", {timeZone: "Asia/Shanghai", hour12: false})]);
        }
        if (p.protection) {
          const evidence = p.protection;
          const existing = s.incidents.find((a) => a.project === j.project && a.target === j.id &&
            a.rule === "关键备份保护" && (isActiveIncident(a) || (a.status === "已解除" && a.review && !a.review.resumedAt)));
          if (evidence.state === "expired" || existing || (evidence.state === "missing" && r.lastBackupPoint)) {
            const signal = observe(s, "live", project, {
              eventId: key + "/protection/" + evidence.at, project: j.project, target: j.id,
              rule: "关键备份保护", title: j.name + " · 备份保护", level: "关键",
              observedAt: evidence.at, source: "备份清单独立核验",
              status: evidence.state === "current" ? "恢复" : "异常", detail: evidence.detail,
              validUntil: evidence.state === "current" ? evidence.point + j.rpoMinutes! * 60000 : undefined,
            }, {key: c.keyMinutes, urgent: c.urgentMinutes, channels: c.notificationChannels}, r.time);
            if (signal.id) r.alertId = signal.id;
          }
          if (evidence.point && (!r.lastBackupPoint || r.lastBackupPoint.observedAt <= evidence.at))
            r.lastBackupPoint = {at: evidence.point, observedAt: evidence.at};
        }
        r.execution = {
          held: hold,
          attempt,
          bindings:
            j.kind === "certificate" &&
            (p.fields?.some(([k]) => k.startsWith("入口 ")) ||
              p.status === "已无有效绑定")
              ? (p.fields ?? [])
                  .filter(([k]) => k.startsWith("入口 "))
                  .map(([k]) => k.slice(3))
                  .sort()
              : r.execution?.bindings,
          domain: j.domain,
          lastStep: p.step,
          allowInPlace:
            j.allowInPlace === true &&
            !hold &&
            ["restore", "switch"].includes(p.step ?? ""),
        };
        if (j.kind === "data" || j.kind === "machine") {
          r.action = hold ? "重新核对恢复点" : p.step === "backup" ? "生成并校验备份" :
            p.step === "restore" ? "恢复到隔离目标" : p.step === "switch" ? "批准切换并复验" : "重新核对恢复点";
        } else {
          r.action = p.step === "switch" ? "批准切换并复验" : "复核治理对象";
        }
        (r.history ??= []).push({
          at: r.time,
          title: p.status,
          detail: message,
        });
        r.history = r.history.slice(-80);
        const outcome =
          p.status === "执行中" || hold
            ? "结果未知"
            : p.done || p.tone === "good" || memberCertificate && confirmedWrite
              ? "成功"
              : p.tone === "bad" || p.tone === "warn"
                ? "异常"
                : "成功";
        if (claim && !controls)
          storeOutcome(
            s,
            claim,
            outcome,
            message,
            r.time,
            p.status !== "执行中",
          );
        else {
          const id = "JOB-" + randomUUID();
          s.runs.unshift({
            id,
            project: j.project,
            target: j.id,
            name: j.name,
            planned: now,
            at: r.time,
            result: outcome,
            detail: message,
          });
          if (controls && p.status !== "执行中")
            controls.recordStep(s,{id,operation,entry,at:r.time,result:outcome,detail:message});
        }
        s.runs = s.runs.slice(0, 600);
        audit(
          s,
          j.project,
          j.name,
          j.id,
          actor,
          message,
          (
            existingTask ?? s.executing?.find((t) => t.id === attempt)
          )?.sources?.join("、") || "已登记的对象与治理规则",
          r.time,
        );
        if (!memberCertificate && (p.alert || (hold && p.status !== "执行中") || p.done)) {
          const signal = observe(
            s,
            "live",
            project,
            {
              eventId: randomUUID(),
              project: j.project,
              target: j.id,
              rule: "治理复核",
              title: j.name + "需要复核",
              level: "关键",
              status: p.done ? "恢复" : "异常",
              observedAt: r.time,
              detail: message,
            },
            {
              key: c.keyMinutes,
              urgent: c.urgentMinutes,
              channels: c.notificationChannels,
            },
            r.time,
          );
          const a = s.incidents.find((a) => a.id === signal.id);
          if (a) {
            r.alertId = a.id;
            if (isActiveIncident(a) && j.kind === "certificate" && p.status === "转人工") {
              const context = p.detail.slice(0, 600);
              if (!a.notices.some((n) => n.context === context)) {
                const first = a.notices.filter(
                  (n) => n.at === r.time && n.stage === "首发" && !n.context,
                );
                if (first.length) for (const n of first) n.context = context;
                else {
                  const offset = a.notices.length;
                  queueNotices(
                    a,
                    "live",
                    "证书交接",
                    a.assignee || a.owner,
                    r.time,
                    undefined,
                    String(r.time),
                  );
                  for (const n of a.notices.slice(offset)) n.context = context;
                }
              }
            }
            if (p.done && isActiveIncident(a)) verify(s, a, actor, r.time);
          }
        }
      });
      return message;
    };
    let plan: Plan;
    try {
      plan = interactive
        ? await withLocalTask(
            store,
            c,
            j.project,
            j.id,
            permission,
            "核验治理对象",
            async (ctl) => {
              const result = await read(ctl.signal);
              ctl.check(store.load("live"));
              return result;
            },
          )
        : await read();
    } catch (err) {
      if (err instanceof Problem) throw err;
      return record(
        unknown("未获得当前执行器的有效观测。"),
        "无法取得新观测，上一次执行记录已保留。",
        !!prior?.execution?.held,
      );
    }
    if (mode === "inplace") {
      if (!j.allowInPlace || !["restore", "switch"].includes(plan.step ?? ""))
        throw new Problem("原地恢复的范围或恢复点未获核验。", 409);
      plan = { ...plan, step: "restoreInPlace" };
    }
    if (confirmedStep !== undefined && plan.step !== confirmedStep) {
      return record(plan, "对象状态已变化，已刷新当前方案。请核对后重新确认。", !!prior?.execution?.held);
    }
    if (mode === "inspect" || !plan.step) {
      const held =
        !!prior?.execution?.held &&
        !plan.done &&
        (mode !== "inspect" || plan.status === "待核查");
      return record(plan, plan.detail, held);
    }
    if (
      prior?.execution?.held ||
      (j.kind === "binding" &&
        store
          .load("live")
          .resources.some(
            (r) =>
              r.id !== key &&
              r.execution?.domain === j.domain &&
              r.execution?.held,
          ))
    )
      return record(
        { ...unknown("有待核对的在途操作，先独立复查该对象。"), alert: true },
        "同域存在待核对的执行结果，复查通过后重新核验待执行对象。",
        !!prior?.execution?.held,
      );
    if (plan.step === "switch" && mode !== "switch")
      return record(plan, plan.detail);
    if (mode === "switch" && plan.step !== "switch")
      throw new Problem("当前证据不满足切换条件。", 409);
    if (
      mode === "auto" &&
      (!j.automatic || ["switch", "restore"].includes(plan.step))
    )
      return record(plan, plan.detail);
    if (mode === "auto" && j.kind === "image") {
      const hosts = (c.imageHosts ?? []).filter(
        (h) =>
          h.project === j.project &&
          (j.imageHost ? h.id === j.imageHost : h.endpoint === j.endpoint),
      );
      const snapshot = store.load("live");
      const host = hosts.length === 1 ? hosts[0] : undefined;
      const scanned = host
        ? snapshot.resources.find(
            (r) =>
              r.id ===
              "discovered/" + j.project + "/" + host.id + "/" + plan.ref,
          )
        : undefined;
      if (
        !host ||
        !scanned?.checks?.image?.scanOk ||
        Date.now() - scanned.time > host.minutes * 60000 ||
        scanned.checks.image.running !== 0 ||
        scanned.checks.image.deployments !== 0 ||
        scanned.checks.image.protectedUntil === null ||
        scanned.checks.image.protectedUntil > Date.now()
      )
        return record(
          {
            ...unknown(
              "主机扫描未证实完整、无引用且已过保护期，暂停自动清理。",
            ),
            fields: plan.fields,
          },
          "等待新的完整主机扫描",
        );
      if (
        (c.jobs ?? []).some(
          (other) =>
            other !== j &&
            other.kind === "image" &&
            other.project === j.project &&
            other.endpoint === j.endpoint &&
            snapshot.resources
              .find((r) => r.id === jobKey(other))
              ?.fields.some(([k, v]) => k === "镜像摘要" && v === plan.ref),
        )
      )
        return record(
          unknown("同一镜像命中多条治理规则，须合并范围后再执行。"),
          "暂停存在冲突的镜像规则",
        );
    }
    const attempt = randomUUID();
    const required: TaskPermission[] =
      mode === "auto"
        ? []
        : [
            ...new Set([
              j.project,
              ...(["switch", "inplace"].includes(mode) ||
              (j.kind === "machine" && plan.step === "restore")
                ? (j.affectedProjects ?? [])
                : []),
            ]),
          ].map((project) => ({
            project,
            target: j.id,
            operation: mode === "manual" ? "manage" : mode,
          }));
    const task: RunningTask = {
      id: attempt,
      lock,
      project: j.project,
      resource: j.id,
      name: j.name,
      actor: mode === "auto" ? actor : c.operator,
      step: plan.step,
      target: plan.target,
      reference: plan.ref,
      started: Date.now(),
      controlled,
      required,
    };
    if (plan.step === "issue" || plan.step === "deploy") {
      operation = plan.step;
      entry = plan.target;
    }
    record(
      {
        status: "执行中",
        tone: "info",
        detail: "已登记本次执行，等待独立复查。",
        protection: plan.protection,
        fields: plan.fields,
      },
      "执行 " + plan.step + (plan.target ? " · " + plan.target : ""),
      true,
      attempt,
      (s) => {
        const r = s.resources.find((r) => r.id === key);
        if (controls && !controls.allowWrite(s))
          throw new Problem("自动续签已关闭或已离开执行时段。", 409);
        if (
          (expected !== undefined && r?.time !== expected) ||
          r?.execution?.held
        )
          throw new Problem("对象状态已更新，请先复核。", 409);
        task.sources = [
          ...new Set(
            required.map((p) => demand(s, c, p.project, p.target, p.operation)),
          ),
        ];
        registerTask(s, task);
      },
    );
    let receipt: ExecutorReceipt | null = null;
    const finish = (s: Workspace) =>
      finishTask(s, attempt, receipt ?? undefined);
    try {
      const result = await adapterCall(
        j,
        plan.step,
        plan.target,
        plan.ref,
        attempt,
        undefined,
        undefined,
        mode === "auto",
      );
      receipt = terminalReceipt(task, result, memberCertificate);
      if (receipt?.outcome === "stopped") {
        store.change("live", finish);
        return receipt.stopMode === "immediate"
          ? "执行器确认已立即停止"
          : "执行器确认已在安全边界停止";
      }
      if (memberCertificate && receipt?.outcome === "failed") {
        const detail = certificateFailure(result);
        return record({status:"失败待重试",tone:"warn",detail},detail,false,attempt,finish);
      }
      if (result.accepted !== true || result.attemptId !== attempt)
        throw Error();
      const post = await read();
      const verifiedDeployment = certificateFacts?.complete===true && Array.isArray(certificateFacts.bindings) &&
        certificateFacts.bindings.some((binding:Facts)=>binding.id===plan.target &&
          fingerprint(binding.observed)===plan.ref && binding.verified===true);
      const progressed = memberCertificate && plan.step==="deploy" ? verifiedDeployment :
        memberCertificate && plan.step==="issue" ? post.step==="deploy" || post.status==="全部生效" :
        post.done ||
        post.status === "受保护" ||
        post.status === "隔离验证通过" ||
        (j.kind === "certificate" &&
          (post.step !== plan.step || post.target !== plan.target));
      if (
        !progressed ||
        (j.kind === "binding" &&
          plan.ref !==
            JSON.stringify(
              (post.fields ?? []).map((x) => x[1].split(" · ")[0]).sort(),
            ))
      )
        return record(
          { ...post, alert: true },
          "执行后核验未确认预期结果，暂停后续自动操作。",
          true,
          attempt,
          memberCertificate && task.controlled ? undefined : finish,
        );
      const actual = integer(result.reclaimedBytes);
      if (j.kind === "image")
        post.fields = [
          ...(post.fields ?? []),
          ["实际释放", actual === null ? "待核实" : actual + " B"],
        ];
      return record(
        post,
        "执行 " + plan.step + " 后已重新采集证据。" + post.detail,
        false,
        attempt,
        finish,
        true,
      );
    } catch {
      const saved = current();
      if (
        saved?.execution?.attempt === attempt &&
        saved.status.includes("已") &&
        saved.status.includes("停止")
      )
        return saved.status;
      return record(
        {
          status: "结果待核对",
          tone: "warn",
          detail: "执行或复查未获得确定结果。",
          alert: true,
        },
        "执行结果未知，保存本次编号，先读取实际状态再决定下一步。",
        true,
        attempt,
        (s) => {
          // 传输超时后执行器仍可能在工作。保留身份与编号，交给只读回执核对。
          if (!task.controlled || receipt && !memberCertificate) finish(s);
        },
      );
    }
  } finally {
    active.delete(lock);
  }
}
export function inWindow(j: Job, at: number) {
  if (!j.window) return true;
  const hour = Number(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Shanghai",
      hour: "2-digit",
      hourCycle: "h23",
    }).format(at),
  );
  return j.window[0] < j.window[1]
    ? hour >= j.window[0] && hour < j.window[1]
    : hour >= j.window[0] || hour < j.window[1];
}
