import { createHash, randomUUID } from "node:crypto";
import type { LiveConfig } from "./config.ts";
import type { openStore } from "./db.ts";
import type { Resource, Run, ServiceTaskReceipt, Workspace } from "../src/domain/model.ts";
import { fieldAt, readSmallJson, validFieldPath, validScalar, type JsonScalar } from "./json-response.ts";
import { validEndpoint } from "./operations.ts";
import { audit, Problem } from "./rules.ts";
import { storeOutcome, type PeriodicTask, type ScheduleClaim } from "./operation-schedule.ts";
import type { ReadControl } from "./local-task.ts";

export type TaskReceiptSource = {
  taskId: string;
  url: string;
  idPath?: string[];
  statePath: string[];
  success: JsonScalar;
  pending?: JsonScalar[];
  failed?: JsonScalar[];
  completedAtPath?: string[];
  tokenEnv?: string;
  seconds?: number;
};
type Service = NonNullable<LiveConfig["expectedServices"]>[number];
const needsSource = "提供一笔允许核验的任务编号、只读查询地址、状态字段和成功值。接口需要鉴权时，填写只读凭据配置名。";
const resultName = "业务任务核验";
const done = (r?: ServiceTaskReceipt) => r?.status === "已完成" || r?.status === "已失败";
const resourceId = (service: Service) => "service/" + service.project + "/" + service.target;

export function validTaskReceiptSource(source: TaskReceiptSource) {
  try {
    if (!source || typeof source.taskId !== "string" || !/^[\p{L}\p{N}][\p{L}\p{N}_.:@-]{0,127}$/u.test(source.taskId)) return false;
    const u = new URL(source.url);
    const query = [...u.searchParams];
    u.search = "";
    // 可使用单笔任务路径，或带该任务编号的固定查询参数。凭据只从服务端配置读取。
    if (!validEndpoint(u.href) || query.some(([, v]) => v !== source.taskId)) return false;
    const boundUrl = query.length > 0 || u.pathname.split("/").some((part) => decodeURIComponent(part) === source.taskId);
    if (source.idPath === undefined ? !boundUrl : !validFieldPath(source.idPath)) return false;
    if (!validFieldPath(source.statePath) || !validScalar(source.success) ||
      (source.completedAtPath !== undefined && !validFieldPath(source.completedAtPath))) return false;
    if (source.tokenEnv !== undefined && (typeof source.tokenEnv !== "string" ||
      !/^OPS_PROBE_[A-Z0-9_]{1,60}$/.test(source.tokenEnv) || u.protocol !== "https:")) return false;
    if (source.seconds !== undefined && (!Number.isSafeInteger(source.seconds) || source.seconds < 5 || source.seconds > 86400)) return false;
    const groups = [source.pending ?? [], source.failed ?? []];
    if (!groups.every((g) => Array.isArray(g) && g.length <= 32 && g.every(validScalar))) return false;
    const states = [source.success, ...groups.flat()];
    return new Set(states).size === states.length;
  } catch { return false; }
}

export function receiptBinding(service: Service, source: TaskReceiptSource) {
  return createHash("sha256").update(JSON.stringify([service.project, service.target, source.taskId, source.url,
    source.idPath, source.statePath, source.success, source.pending, source.failed, source.completedAtPath, source.tokenEnv])).digest("hex");
}

export function receiptFinished(s: Workspace, binding: string) {
  return done(s.taskReceipts?.[binding]);
}

export function receiptPlans(c: LiveConfig) {
  return (c.expectedServices ?? []).flatMap((service) => {
    const source = service.taskReceipt;
    if (!source || source === true) return [];
    const binding = receiptBinding(service, source);
    const task: PeriodicTask = {key:JSON.stringify(["taskReceipt", binding]), project:service.project,
      target:service.target, name:resultName, period:(source.seconds ?? 60) * 1000,
      rule:source.taskId, legacyAnchor:() => undefined};
    return [{service, task, binding}];
  });
}

function completionTime(v: unknown, now: number) {
  const at = typeof v === "number" && Number.isSafeInteger(v) ? (v < 1e12 ? v * 1000 : v) :
    typeof v === "string" && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(v) ? Date.parse(v) : NaN;
  return Number.isSafeInteger(at) && at > 0 && at <= now + 2000 ? at : undefined;
}
type Observation = Pick<ServiceTaskReceipt, "status" | "detail" | "completedAt">;
const unknown = (detail: string): Observation => ({status:"结果待核实", detail});
async function readReceipt(source: TaskReceiptSource, signal?: AbortSignal): Promise<Observation> {
  const token = source.tokenEnv && process.env[source.tokenEnv];
  if (source.tokenEnv && (!token || !/^[\x21-\x7e]+$/.test(token)))
    return unknown("只读凭据尚未就绪，本轮未查询任务。");
  try {
    const timeout = AbortSignal.timeout(4500);
    const r = await fetch(source.url, { method:"GET", redirect:"error", cache:"no-store",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: {accept:"application/json", ...(token ? {authorization:"Bearer " + token} : {})} });
    if (!r.ok) {
      await r.body?.cancel();
      return unknown("任务查询返回 HTTP " + r.status +
        ([401, 403].includes(r.status) ? "，请核对该笔任务的只读授权。" : r.status === 404 ? "，请核对登记的任务编号和查询入口。" : "，尚未取得任务结果。"));
    }
    const body = await readSmallJson(r);
    if ("issue" in body) return unknown(body.issue + "，无法核验本笔任务。");
    if (source.idPath) {
      const id = fieldAt(body.value, source.idPath);
      if (!((typeof id === "string" || Number.isSafeInteger(id)) && String(id) === source.taskId))
        return unknown("回执的任务编号与登记编号不一致或缺失。");
    }
    const value = fieldAt(body.value, source.statePath);
    if (!validScalar(value)) return unknown("回执缺少可核对的状态字段 " + source.statePath.join(".") + "。");
    if (value === source.success) {
      const completedAt = source.completedAtPath ? completionTime(fieldAt(body.value, source.completedAtPath), Date.now()) : undefined;
      if (source.completedAtPath && !completedAt) return unknown("成功状态已匹配，任务完成时间缺失、无效或晚于当前时间。");
      return {status:"已完成", detail:"已核对指定任务，" + source.statePath.join(".") + " 返回登记的成功值 " + JSON.stringify(value) + "。", completedAt};
    }
    if (source.failed?.includes(value)) return {status:"已失败", detail:source.statePath.join(".") + " 返回登记的失败值 " + JSON.stringify(value) + "，请按任务编号核对执行记录。"};
    if (source.pending?.includes(value)) return {status:"未完成", detail:source.statePath.join(".") + " 返回 " + JSON.stringify(value) + "，后台会按计划再次核验。"};
    return unknown("字段 " + source.statePath.join(".") + " 与已登记的成功、进行中或失败值均不匹配。");
  } catch {
    signal?.throwIfAborted();
    return unknown("固定任务查询入口未返回可用回执，请核对网络、TLS 和响应时限。");
  }
}

export async function checkTaskReceipt(store: ReturnType<typeof openStore>, service: Service, actor: string,
  options: {control?: ReadControl; claim?: ScheduleClaim} = {}) {
  const source = service.taskReceipt;
  if (!source || source === true) throw new Problem(needsSource, 409);
  const binding = receiptBinding(service, source), started = Date.now();
  const reading = await readReceipt(source, options.control?.signal);
  const now = Date.now(), result: Run["result"] = reading.status === "已完成" ? "成功" :
    reading.status === "已失败" ? "异常" : "结果未知";
  return store.change("live", (s) => {
    options.control?.check(s);
    const receipts = s.taskReceipts ??= {};
    const previous = receipts[binding];
    const detail = "任务 " + source.taskId + " · " + reading.status + "。 " + reading.detail;
    if ((previous?.checkedAt ?? 0) > started) {
      if (options.claim) storeOutcome(s, options.claim, "结果未知", "已保留同笔任务更新的查询结果。", now);
      return "已保留同笔任务更新的查询结果。";
    }
    const lastConfirmed = previous?.checkedAt && (previous.status === "已完成" || previous.status === "已失败")
      ? {status:previous.status, checkedAt:previous.checkedAt, completedAt:previous.completedAt}
      : previous?.lastConfirmed;
    receipts[binding] = { ...reading, taskId:source.taskId, checkedAt:now,
      ...(!done(reading) && lastConfirmed ? {lastConfirmed} : {}) };
    if (options.claim) storeOutcome(s, options.claim, result, detail, now);
    else {
      s.runs.unshift({id:"TASK-" + randomUUID(), project:service.project, target:service.target, name:resultName,
        planned:started, at:now, result, detail});
      s.runs = s.runs.slice(0, 600);
    }
    if (options.control || previous?.status !== reading.status)
      audit(s, service.project, resultName, service.target, actor, detail, "登记服务的只读任务查询", now);
    return detail;
  });
}

export function projectTaskReceipts(s: Workspace, c: LiveConfig, canCheck: (r: Resource) => boolean) {
  for (const service of c.expectedServices ?? []) {
    if (!service.taskReceipt) continue;
    const row = s.resources.find((r) => r.id === resourceId(service));
    if (!row) continue;
    const source = service.taskReceipt;
    if (source === true) row.taskReceipt = {status:"待接入", detail:needsSource};
    else {
      const observed = s.taskReceipts?.[receiptBinding(service, source)];
      row.taskReceipt = { ...(observed ?? {status:"待核验", taskId:source.taskId, detail:"已登记只读查询，等待首次任务回执。"}), canCheck:canCheck(row) };
    }
  }
}
