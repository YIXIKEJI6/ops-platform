import { createHash, randomUUID } from "node:crypto";
import type { OperationClock, Run, Workspace } from "../src/domain/model.ts";
import type { openStore } from "./db.ts";

type Store = ReturnType<typeof openStore>;
export type PeriodicTask = {
  key: string;
  project: string;
  target: string;
  name: string;
  period: number;
  rule?: string;
  legacyAnchor: (s: Workspace) => number | undefined;
};
export type ScheduleClaim = { key: string; run: Run; catchup: boolean };
const worker = randomUUID();
// 领取与写入原计划在同一 SQLite 事务。一个工作台退出后，其他工作台仍遵循已领取的计划时刻。
const clockKey = (
  project: string,
  kind: string,
  target: string,
  rule?: string,
) => JSON.stringify([project, kind, target, rule ?? ""]);
export function periodicTask(
  kind: "imageHost" | "probe" | "job",
  project: string,
  target: string,
  name: string,
  period: number,
  resourceId?: string,
  rule?: string,
  allowUnmarked = true,
): PeriodicTask {
  return {
    key: clockKey(project, kind, target, rule),
    project,
    target,
    name,
    period,
    rule,
    legacyAnchor(s) {
      const matches = (r: Run) =>
        r.project === project &&
        r.target === target &&
        r.name === name &&
        !r.schedule &&
        (kind !== "probe" || r.rule === rule || (!r.rule && allowUnmarked));
      // 旧数据可能乱序。已实际执行的窗口先推进至当时覆盖的最后一个计划时刻。
      const last = s.runs.reduce<Run | undefined>(
        (newest, r) =>
          matches(r) && r.at > 0 && (!newest || r.at > newest.at) ? r : newest,
        undefined,
      );
      if (last) {
        const anchor =
          last.planned > period && last.planned <= last.at
            ? last.planned
            : last.at;
        return anchor + Math.floor((last.at - anchor) / period) * period;
      }
      const row = resourceId
        ? s.resources.find((r) => r.id === resourceId)
        : undefined;
      if (
        kind === "probe" &&
        !allowUnmarked &&
        row?.fields.find(([k]) => k === "规则")?.[1] !== rule
      )
        return;
      return row?.time && row.time > 0 ? row.time : undefined;
    },
  };
}
function ownerRunning(
  active: NonNullable<OperationClock["active"]>,
  now: number,
) {
  if (active.pid === process.pid) return active.worker === worker;
  if (now >= active.until) return false;
  try {
    process.kill(active.pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
function initialDue(s: Workspace, task: PeriodicTask, now: number) {
  const clock = s.operationClocks?.[task.key];
  if (clock) return clock.period === task.period ? clock.next : now;
  const anchor = task.legacyAnchor(s);
  return anchor === undefined ? now : anchor + task.period;
}
export function available(s: Workspace, task: PeriodicTask, now: number) {
  const active = s.operationClocks?.[task.key]?.active;
  if (active) return !ownerRunning(active, now);
  return initialDue(s, task, now) <= now;
}
function claimSlot(
  store: Store,
  task: PeriodicTask,
  now: number,
): ScheduleClaim | undefined {
  return store.change("live", (s) => {
    const clocks = (s.operationClocks ??= {}),
      prior = clocks[task.key];
    if (prior?.active) {
      if (ownerRunning(prior.active, now)) return;
      const orphan = s.runs.find((r) => r.id === prior.active!.id);
      if (orphan && !orphan.schedule?.finishedAt)
        orphan.detail =
          "上次领取后未取得最终回执，原执行结果未知，需人工核对。";
      delete prior.active;
    }
    const first = initialDue(s, task, now),
      period = task.period;
    if (first > now) return;
    const elapsed = now - first,
      full = Math.floor(elapsed / period),
      slot = first + full * period;
    // 允许正常定时器的一次唤醒误差。跨过的完整周期一律保留为空档。
    const count = full + (now - slot > Math.min(2000, period / 2) ? 1 : 0);
    const missed = count
      ? { from: first, through: first + (count - 1) * period, count }
      : undefined;
    const tag = createHash("sha256")
      .update(JSON.stringify([task.key, period, first]))
      .digest("hex")
      .slice(0, 20);
    const id = "SCH-" + tag,
      gapId = "GAP-" + tag;
    clocks[task.key] = {
      period,
      next: slot + period,
      active: { id, pid: process.pid, worker, until: now + 300000 },
    };
    if (missed)
      s.runs.unshift({
        id: gapId,
        project: task.project,
        target: task.target,
        name: task.name + " · 漏跑",
        rule: task.rule,
        planned: first,
        at: now,
        result: "未运行",
        detail:
          "调度记录确认 " +
          count +
          " 个计划时刻未领取，历史结果保留为空档。当前只读检查合并执行一次。",
        schedule: {
          kind: "漏跑记录",
          currentSlot: slot,
          intervalMs: period,
          missed,
          linkedId: id,
        },
      });
    const run: Run = {
      id,
      project: task.project,
      target: task.target,
      name: task.name,
      rule: task.rule,
      planned: first,
      at: now,
      result: "结果未知",
      detail: "已领取原计划，等待本次执行结果。",
      schedule: {
        kind: missed ? "合并补跑" : "按期执行",
        currentSlot: slot,
        intervalMs: period,
        missed,
        linkedId: missed ? gapId : undefined,
        startedAt: now,
      },
    };
    s.runs.unshift(run);
    s.runs = s.runs.slice(0, 600);
    return { key: task.key, run, catchup: !!missed };
  });
}
// 业务证据和计划结果由调用方在同一事务提交。迟到的回执无法覆盖新计划。
export function storeOutcome(
  s: Workspace,
  claim: ScheduleClaim,
  result: Run["result"],
  detail: string,
  now = Date.now(),
  final = true,
) {
  const clock = s.operationClocks?.[claim.key];
  if (clock?.active?.id !== claim.run.id || clock.active.worker !== worker)
    return;
  let row = s.runs.find((r) => r.id === claim.run.id);
  if (!row) {
    row = structuredClone(claim.run);
    s.runs.unshift(row);
  }
  row.result = result;
  row.detail = detail;
  row.at = now;
  if (final) {
    row.schedule!.finishedAt = now;
    delete clock.active;
  }
}
export async function dispatchPeriodic(
  store: Store,
  snapshot: Workspace,
  task: PeriodicTask,
  execute: (claim: ScheduleClaim) => Promise<unknown>,
) {
  const now = Date.now();
  if (!available(snapshot, task, now)) return;
  const claim = claimSlot(store, task, now);
  if (!claim) return;
  let detail = "本次执行未产生独立结果，保留原计划供人工核对。";
  try {
    const response = await execute(claim);
    if (typeof response === "string") detail = response;
  } catch (error) {
    detail =
      error instanceof Error
        ? error.message.slice(0, 240)
        : "无法确认本次执行结果。";
  } finally {
    if (
      store.load("live").operationClocks?.[task.key]?.active?.id ===
      claim.run.id
    )
      store.change("live", (s) => storeOutcome(s, claim, "结果未知", detail));
  }
}
