import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("../", import.meta.url));

test("个人内测使用临时数据，退出启动器后清理数据库并关闭工作台端口", {timeout: 20000}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "yunxun-handoff-test-"));
  const app = join(dir, "app");
  let child;
  try {
    await cp(join(project, "training/yunxun-internal-test/scripts"), join(dir, "scripts"), {recursive: true});
    await mkdir(join(app, "out"), {recursive: true});
    await writeFile(join(app, "out/index.html"), "<html><head></head><body></body></html>");
    for (const folder of ["server", "src"]) await symlink(join(project, folder), join(app, folder), "dir");
    await cp(join(project, "package.json"), join(app, "package.json"));
    child = spawn(process.execPath, ["scripts/start.mjs"], {
      cwd: dir, env: {...process.env, TMPDIR: dir, TEMP: dir, TMP: dir}, stdio: ["ignore", "pipe", "inherit"],
    });
    const ended = once(child, "exit");
    const lines = createInterface({input: child.stdout});
    const [message] = await Promise.race([once(lines, "line"), ended.then(() => { throw Error("启动器提前退出"); })]);
    const origin = new URL(message.split(" ")[1]).origin;
    const response = await fetch(origin + "/api/state?mode=demo");
    assert.equal((await response.json()).mode, "demo");
    assert.equal((await fetch(origin + "/api/state?mode=live")).status, 403);
    assert.ok((await readdir(dir)).some(name => name.startsWith("yunxun-training-")));
    child.kill("SIGTERM");
    assert.deepEqual(await ended, [0, null]);
    await assert.rejects(fetch(origin + "/api/state?mode=demo"));
    assert.ok(!(await readdir(dir)).some(name => name.startsWith("yunxun-training-")));
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await rm(dir, {recursive: true, force: true});
  }
});
