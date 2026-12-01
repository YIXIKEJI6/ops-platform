import { fork } from "node:child_process";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const bundledApp = fileURLToPath(new URL("../app/", import.meta.url));

export async function startExercise(appDirectory = bundledApp) {
  if (Number(process.versions.node.split(".")[0]) < 24) throw Error("内测演练需要 Node.js 24 或更高版本。");
  const app = resolve(appDirectory);
  try {
    await access(join(app, "out/index.html"));
  } catch {
    throw Error("找不到已构建界面。使用源码时请先运行 pnpm build。");
  }
  const dir = await mkdtemp(join(tmpdir(), "yunxun-training-"));
  const config = join(dir, "training.json");
  let child;
  try {
    await writeFile(config, JSON.stringify({
      operator: "内测成员", projects: [], contacts: {}, routes: [], keyMinutes: 15, urgentMinutes: 5,
    }), {mode: 0o600});
    // 练习进程只取得空白配置、临时 HOME 和运行时路径。
    child = fork(join(app, "server/start.ts"), [], {
      cwd: app, execArgv: [], stdio: ["ignore", "ignore", "inherit", "ipc"],
      env: {
        PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, TMPDIR: dir,
        ...(process.env.SystemRoot && {SystemRoot: process.env.SystemRoot}),
        OPS_CONFIG: config, OPS_STATE_DIR: dir, OPS_PORT: "0", OPS_NO_CODEX: "1", OPS_TRAINING_ONLY: "1",
      },
    });
  } catch (err) {
    await rm(dir, {recursive: true, force: true});
    throw err;
  }
  const closed = new Promise(resolve => {
    child.once("exit", resolve);
    child.once("error", () => resolve(1));
  })
    .finally(() => rm(dir, {recursive: true, force: true}));
  const stop = () => {
    // IPC 断开也能在 Windows 和 macOS 上让子进程执行正常退出流程。
    if (child.connected) child.disconnect();
  };
  let timer;
  try {
    const origin = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error("演练工作台启动超时。")), 15000);
      child.once("error", reject);
      closed.then(() => reject(Error("演练工作台已退出。")), reject);
      child.once("message", message => {
        const port = message?.trainingPort;
        if (Number.isInteger(port) && port > 0 && port <= 65535) resolve("http://127.0.0.1:" + port);
        else reject(Error("演练端口无效。"));
      });
    });
    return {origin, stop, closed};
  } catch (err) {
    child.kill();
    await closed;
    throw err;
  } finally {
    clearTimeout(timer);
  }
}
