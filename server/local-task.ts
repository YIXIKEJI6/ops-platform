import { randomUUID } from "node:crypto";
import type { RunningTask, Workspace } from "../src/domain/model.ts";
import type { LiveConfig } from "./config.ts";
import type { openStore } from "./db.ts";
import { demand } from "./access.ts";
import { registerTask, finishTask, type ExecutorReceipt } from "./execution.ts";
import { Problem } from "./rules.ts";

export class ReadStopped extends Error {
  mode: "immediate" | "boundary";
  constructor(mode: "immediate" | "boundary") {
    super("撤权后已停止");
    this.mode = mode;
  }
}
export type ReadControl = {
  id: string;
  signal: AbortSignal;
  check: (s: Workspace) => void;
};

// 只读任务由所属工作台执行。网络读取、SSH 和 Codex 在实际结束后出具本机回执。
export async function withLocalTask<T>(
  store: ReturnType<typeof openStore>,
  c: LiveConfig,
  project: string,
  resource: string,
  operation: string,
  name: string,
  run: (ctl: ReadControl) => Promise<T>,
) {
  const id = randomUUID(),
    controller = new AbortController();
  const task: RunningTask = {
    id,
    lock: "local/" + id,
    project,
    resource,
    name,
    actor: c.operator,
    step: name,
    started: Date.now(),
    controlled: false,
    required: [{ project, target: resource, operation }],
  };
  store.change("live", (s) => {
    task.sources = [demand(s, c, project, resource, operation)];
    registerTask(s, task);
  });
  const check = (s: Workspace) => {
    if (s.executing?.find((t) => t.id === id)?.stop)
      throw new ReadStopped("boundary");
    demand(s, c, project, resource, operation);
  };
  const watcher = setInterval(() => {
    if (
      !controller.signal.aborted &&
      store.load("live").executing?.find((t) => t.id === id)?.stop
    )
      controller.abort(new ReadStopped("immediate"));
  }, 150);
  let outcome: ExecutorReceipt["outcome"] = "completed",
    stopMode: ExecutorReceipt["stopMode"];
  try {
    return await run({ id, signal: controller.signal, check });
  } catch (err) {
    if (err instanceof ReadStopped) {
      outcome = "stopped";
      stopMode = err.mode;
      throw new Problem("执行权限已撤销，本机任务已停止。", 403);
    }
    outcome = "failed";
    throw err;
  } finally {
    clearInterval(watcher);
    store.change("live", (s) =>
      finishTask(s, id, {
        attemptId: id,
        completedAt: Date.now(),
        receiptId: randomUUID(),
        outcome,
        stopMode,
        boundary:
          stopMode === "boundary"
            ? name + " · 写入结果前"
            : stopMode
              ? name + " · 本机执行已中断"
              : undefined,
      }),
    );
  }
}
