import type { RunningTask, Workspace } from "../src/domain/model.ts";
import { audit, Problem } from "./rules.ts";

export type ExecutorReceipt = {
  attemptId: string;
  receiptId: string;
  completedAt: number;
  outcome: "stopped" | "completed" | "failed";
  stopMode?: "immediate" | "boundary";
  boundary?: string;
};

export function registerTask(s: Workspace, task: RunningTask) {
  const pending = (s.executing ??= []);
  if (pending.some((t) => t.lock === task.lock))
    throw new Problem("同一对象仍有在途任务，等待执行器回执。", 409);
  pending.push(task);
}

export function requestTaskStop(
  s: Workspace,
  task: RunningTask,
  grant: string,
  by: string,
  at: number,
) {
  if (task.stop) return;
  task.stop = { grant, by, at, status: "等待执行器回执" };
  const asset = s.resources.find((r) => r.execution?.attempt === task.id);
  if (asset) {
    asset.status = "撤权处理中";
    asset.fields.push(["停止请求", "等待执行器回执"]);
    (asset.history ??= []).push({
      at,
      title: "收到撤权",
      detail: by + " · " + task.actor + " · " + task.id,
    });
  }
  const entry = audit(
    s,
    task.project,
    "撤权时的在途任务",
    task.id,
    by,
    task.stop.status,
    "管理员撤权",
    at,
  );
  entry.fields.push(
    ["原操作者", task.actor],
    ["治理对象", task.resource],
    ["执行动作", task.step],
    ["在途状态", "已登记执行"],
    ["授权记录", grant],
    ["任务开始时间", new Date(task.started).toISOString()],
  );
  if (task.sources?.length)
    entry.fields.push(["原授权来源", task.sources.join("、")]);
}

export function terminalReceipt(
  task: RunningTask,
  value: Record<string, unknown>,
  acceptFailure = false,
): ExecutorReceipt | null {
  if (
    value.attemptId !== task.id ||
    typeof value.receiptId !== "string" ||
    !/^[\w-]{1,100}$/.test(value.receiptId) ||
    (value.outcome !== "stopped" && value.outcome !== "completed" && !(acceptFailure && value.outcome === "failed")) ||
    !Number.isSafeInteger(value.completedAt) ||
    Number(value.completedAt) < task.started - 2000 ||
    Number(value.completedAt) > Date.now() + 2000
  )
    return null;
  if (
    value.outcome === "stopped" &&
    ((value.stopMode !== "immediate" && value.stopMode !== "boundary") ||
      typeof value.boundary !== "string" ||
      !value.boundary ||
      value.boundary.length > 160)
  )
    return null;
  return value as ExecutorReceipt;
}

export function finishTask(
  s: Workspace,
  tid: string,
  receipt?: ExecutorReceipt,
) {
  const task = s.executing?.find((t) => t.id === tid);
  if (!task || (task.stop && !receipt)) return;
  if (task.stop && receipt) {
    const stopped = receipt.outcome === "stopped";
    const title =
      receipt.outcome === "failed"
        ? "任务结束，未取得成功结果"
        : !stopped
          ? "执行器已完成原操作"
          : receipt.stopMode === "immediate"
            ? "已立即停止"
            : "已在安全边界停止";
    const entry = audit(
      s,
      task.project,
      "撤权任务处理结果",
      tid,
      task.stop.by,
      title,
      "已登记执行器回执",
    );
    entry.status = stopped
      ? "已停止"
      : receipt.outcome === "failed"
        ? "已失败"
        : "已完成";
    entry.fields.push(
      ["撤销人", task.stop.by],
      ["原操作者", task.actor],
      ["任务编号", tid],
      ["治理对象", task.resource],
      ["执行动作", task.step],
      ["授权记录", task.stop.grant],
      ["撤销时间", new Date(task.stop.at).toISOString()],
      ["实际结果", title],
      ["完成时间", new Date(receipt.completedAt).toISOString()],
      ["执行器回执", receipt.receiptId],
    );
    if (receipt.boundary) entry.fields.push(["执行位置", receipt.boundary]);
    if (task.sources?.length)
      entry.fields.push(["原授权来源", task.sources.join("、")]);
    const asset = s.resources.find((r) => r.execution?.attempt === tid);
    if (asset && stopped) {
      asset.status = title;
      asset.tone = "muted";
      asset.time = receipt.completedAt;
      asset.execution!.held = false;
      asset.execution!.allowInPlace = false;
      asset.fields = [
        ["原操作者", task.actor],
        ["任务编号", tid],
        ["执行位置", receipt.boundary!],
        ["执行器回执", receipt.receiptId],
      ];
      (asset.history ??= []).push({
        at: receipt.completedAt,
        title,
        detail: task.stop.by + " 撤销授权 · " + receipt.boundary,
      });
    }
    if (stopped) {
      s.runs.unshift({
        id: "STOP-" + tid,
        project: task.project,
        target: task.resource,
        name: task.name,
        planned: task.started,
        at: receipt.completedAt,
        result: "已停止",
        detail: title + " · " + receipt.boundary,
      });
      s.runs = s.runs.slice(0, 600);
    }
  }
  s.executing = s.executing!.filter((t) => t.id !== tid);
}
