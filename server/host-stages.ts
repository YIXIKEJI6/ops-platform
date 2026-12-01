import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";

export type Hook = {
  file: string;
  args?: string[];
  name?: string;
  interruptible?: boolean;
};
export type HostAction = Hook | { stages: Hook[] };
export type Control = { requested: boolean; interrupt?: () => void };
export class Stopped extends Error {
  mode: "immediate" | "boundary";
  boundary: string;
  constructor(mode: "immediate" | "boundary", boundary: string) {
    super("执行器已停止任务");
    this.mode = mode;
    this.boundary = boundary;
  }
}
export function beforeWrite(c: Control) {
  if (c.requested) throw new Stopped("immediate", "执行前复核完成");
}

// 立即停止仅对本机配置明确允许中断的阶段生效。等待进程组退出后才出具回执。
export async function hook(
  cmd: Hook | undefined,
  input: Record<string, unknown>,
  control?: Control,
): Promise<Record<string, any>> {
  if (!cmd || !isAbsolute(cmd.file) || !Array.isArray(cmd.args ?? []))
    throw Error("当前对象缺少固定执行程序");
  if (control) beforeWrite(control);
  return new Promise((resolve, reject) => {
    const grouped = process.platform !== "win32";
    const child = spawn(cmd.file, cmd.args ?? [], {
      detached: grouped,
      env: {
        NODE_ENV: "production",
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        LANG: process.env.LANG,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const signalGroup = (signal: NodeJS.Signals | 0) => {
      if (!child.pid) return false;
      try {
        if (grouped) process.kill(-child.pid, signal);
        else child.kill(signal);
        return true;
      } catch {
        return false;
      }
    };
    const out: Buffer[] = [];
    let size = 0,
      failed = false,
      interrupted = false;
    const fail = () => {
      failed = true;
      signalGroup("SIGKILL");
    };
    const timeout = setTimeout(fail, 120000);
    const interrupt = () => {
      interrupted = signalGroup("SIGTERM");
    };
    if (cmd.interruptible && control && grouped) control.interrupt = interrupt;
    child.stdout.on("data", (b: Buffer) => {
      size += b.length;
      if (size > 65536) fail();
      else out.push(b);
    });
    child.stderr.resume();
    child.once("error", () => {
      failed = true;
    });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(input));
    child.once("close", (code, signal) => {
      clearTimeout(timeout);
      if (control?.interrupt === interrupt) delete control.interrupt;
      if (interrupted && signal === "SIGTERM" && !signalGroup(0))
        return reject(
          new Stopped("immediate", cmd.name || String(input.operation)),
        );
      if (failed || code !== 0) return reject(Error("已登记的程序返回失败"));
      try {
        resolve(JSON.parse(Buffer.concat(out).toString().trim() || "{}"));
      } catch {
        reject(Error("执行器回执格式无效"));
      }
    });
  });
}

export async function performAction(
  action: HostAction | undefined,
  input: Record<string, unknown>,
  control: Control,
) {
  if (!action) throw Error("当前对象缺少固定执行程序");
  const stages = "stages" in action ? action.stages : [action];
  if (
    !Array.isArray(stages) ||
    !stages.length ||
    stages.some(
      (stage) =>
        !stage ||
        !isAbsolute(stage.file) ||
        (stages.length > 1 && (!stage.name || stage.name.length > 120)),
    )
  )
    throw Error("分步操作缺少已登记的程序或安全边界");
  beforeWrite(control);
  let result: Record<string, any> = {};
  for (let i = 0; i < stages.length; i++) {
    if (control.requested) throw new Stopped("boundary", stages[i - 1].name!);
    result = await hook(stages[i], input, control);
  }
  return result;
}
