import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountStore } from "../db.ts";
import { checkWatch } from "../watchdog.ts";
import { waitFor, workstation } from "./governance.mjs";

export async function verifyCollectorContinuity() {
  const dir = await mkdtemp(join(tmpdir(), "yunxun-host-collector-"));
  const path = join(dir, "registrations.json");
  const host = { project: "lab", instanceId: "i-collector", host: "127.0.0.1", port: 1,
    user: "observer", knownHostsFile: join(dir, "known_hosts"), seconds: 30 };
  const config = { accountId: "10000001", operator: "本人", keyMinutes: 10, urgentMinutes: 5,
    projects: [{ id: host.project, name: "本机采集器验收", owner: "本人", personal: true }],
    contacts: { 本人: {} }, routes: [], sshMonitors: [host],
    ecs: [{ project: host.project, region: "cn-shanghai", instances: [host.instanceId] }] };
  const nextAccount = { ...config, accountId: "10000002" };
  const pipe = join(dir, "ssh-sources", host.project, host.instanceId, "unlock.fifo");
  const gate = () => lstat(pipe).catch((e) => { if (e.code !== "ENOENT") throw e; });
  const status = () => readFile(join(dir, "host-collector.json"), "utf8").then(JSON.parse).catch(() => undefined);
  async function save(value) {
    const previous = (await status())?.checkedAt ?? 0;
    await writeFile(path + ".new", typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
    await rename(path + ".new", path);
    return previous;
  }
  const readHost = (store) => store.load("live").resources.find((r) => r.id === "ecs/lab/i-collector")?.sshMonitor;
  let web, child, ended;
  const stores = [];
  try {
    await save(config);
    child = spawn(process.execPath, ["server/host-collector.ts"], { stdio: "ignore", env: {
      PATH: "/usr/bin:/bin", OPS_CONFIG: path, OPS_STATE_DIR: dir, OPS_HOST_COLLECTOR_BUILD: "test" } });
    ended = once(child, "exit");
    const original = await waitFor(gate, "隔离主机的解锁管道");
    assert.ok(original.isFIFO() && (original.mode & 0o777) === 0o600);
    const initialStatus = await status();
    assert.equal(initialStatus.pid, child.pid);
    const previousStore = accountStore(dir, config.accountId);
    stores.push(previousStore);
    const first = await waitFor(() => readHost(previousStore), "独立采集器状态");
    assert.equal(first.collector, "独立进程");
    const startWeb = () => workstation(dir, config, "本人", undefined, undefined, true);
    await waitFor(() => Date.now() - first.changedAt > 1000, "隔离值守发现时限");
    web = await startWeb();
    const stalled = await waitFor(async () => {
      const report = await checkWatch(dir, web.origin + "/health", 1000);
      const pipeline = report.checks.find((c) => c.name === "主机采集");
      return pipeline?.status === "异常" && report;
    }, "独立值守发现等待解锁的采集源");
    assert.match(stalled.reason, /1 台等待解锁/);
    assert.equal(stalled.checks.find((c) => c.name === "调度心跳").status, "正常");
    await web.stop();
    web = undefined;
    const previous = await save({ ...config, urgentMinutes: 4 });
    await waitFor(async () => (await status())?.checkedAt > previous, "采集器在工作台关闭后重新读取授权");
    web = await startWeb();
    assert.equal((await gate()).ino, original.ino);
    assert.equal((await status()).startedAt, initialStatus.startedAt);
    assert.equal(readHost(previousStore).changedAt, first.changedAt);
    await web.stop();
    web = undefined;
    await save(nextAccount);
    const newStore = accountStore(dir, nextAccount.accountId);
    stores.push(newStore);
    await waitFor(() => readHost(previousStore)?.status === "已停用" && readHost(newStore)?.status === "等待解锁",
      "旧账号撤销及新账号独立登记");
    assert.equal(readHost(newStore).reads, 0, "新账号应从零轮采样开始");
    await save("{");
    await waitFor(async () => (await status())?.status === "接入配置待核实" && !(await gate()), "配置失效后关闭旧采集入口");
    assert.equal(readHost(newStore).status, "已停用");
    await save(nextAccount);
    await waitFor(async () => (await gate()) && readHost(newStore)?.status === "等待解锁", "有效授权恢复采集入口");
    const changed = await save({ ...nextAccount, sshMonitors: [] });
    await waitFor(async () => {
      const record = await status();
      return record?.checkedAt > changed && record.sources === 0 &&
        !(await gate()) && readHost(newStore)?.status === "已停用";
    }, "采集器确认源已撤销、旧管道关闭且主机状态已落盘");
    const revocations = newStore.load("live").resources.filter((r) => r.module === "audit" &&
      r.name === "主机采集状态" && r.code === host.instanceId && r.fields.some(([, v]) => v.startsWith("已停用")));
    assert.equal(revocations.length, 2, "无效配置和最终的登记撤销各保留一笔审计");
    return "工作台有心跳时仍能独立发现主机等待解锁。工作台重启后，同一采集进程及其私有管道保留。关闭工作台后切换账号、提交无效配置或撤销主机登记，旧授权均停止；恢复有效配置后重新建立采集入口。";
  } finally {
    if (web) await web.stop();
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    if (ended) await ended;
    for (const store of stores) store.close();
    await rm(dir, { recursive: true, force: true });
  }
}
