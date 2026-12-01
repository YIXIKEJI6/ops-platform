import { spawn } from "node:child_process";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { join, resolve } from "node:path";
import type { VerificationReport } from "../src/domain/model.ts";
let running = false;
export function lastReport(base: string): VerificationReport | null {
  try {
    return JSON.parse(readFileSync(join(base, "verification.json"), "utf8"));
  } catch {
    return null;
  }
}
export function startVerification(base: string) {
  if (running) return "本机联调正在运行";
  const path = join(base, "verification.json"),
    previous = lastReport(base);
  const report: VerificationReport = {
    started: Date.now(),
    finished: 0,
    status: "运行中",
    checks: [],
    id: "LAB-" + Date.now().toString(36).toUpperCase(),
  };
  const write = () => {
    writeFileSync(path + ".new", JSON.stringify(report), { mode: 0o600 });
    renameSync(path + ".new", path);
  };
  if (previous?.finished)
    writeFileSync(
      join(base, "verification-previous.json"),
      JSON.stringify(previous),
      { mode: 0o600 },
    );
  running = true;
  write();
  // 演练子进程仅继承本机路径。云账号和通知渠道的真实凭据不进入演练。
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "production",
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    LANG: "en_US.UTF-8",
    OPS_LAB_REPORT: path,
    OPS_LAB_RUN: report.id,
  };
  const child = spawn(process.execPath, [resolve("server/lab/run.mjs")], {
    env,
    stdio: "ignore",
  });
  const end = () => {
    running = false;
    const s = lastReport(base);
    if (s?.id === report.id && !s.finished) {
      Object.assign(report, s, { finished: Date.now(), status: "中断" });
      write();
    }
  };
  child.once("error", end);
  child.once("exit", end);
  return "已启动本机联调";
}
export function recoverVerification(base: string) {
  const r = lastReport(base);
  if (r && !r.finished) {
    r.status = "中断";
    r.finished = Date.now();
    writeFileSync(join(base, "verification.json"), JSON.stringify(r), {
      mode: 0o600,
    });
  }
}
