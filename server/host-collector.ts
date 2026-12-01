import { existsSync, mkdirSync, realpathSync, renameSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readConfig, type LiveConfig } from "./config.ts";
import { accountStore } from "./db.ts";
import { manageHostMonitors } from "./ssh-monitor.ts";
import { nativeId, policyFile, readInspectionPolicy } from "./inspection-policy.ts";

function run() {
  process.umask(0o077);
  const base = resolve(process.env.OPS_STATE_DIR ?? ".local");
  const path = resolve(process.env.OPS_CONFIG ?? resolve(base, "integrations.json"));
  const statusFile = resolve(base, "host-collector.json");
  mkdirSync(base, { recursive: true, mode: 0o700 });
  let active: { config: LiveConfig; store: ReturnType<typeof accountStore>;
    monitors: ReturnType<typeof manageHostMonitors> } | undefined;
  const startedAt = Date.now();
  let inspectionApplied:Record<string,string>={};
  function record(status: string) {
    const temp = statusFile + "." + process.pid;
    writeFileSync(temp, JSON.stringify({ pid: process.pid, startedAt, checkedAt: Date.now(), status, inspectionApplied,
      build: process.env.OPS_HOST_COLLECTOR_BUILD, sources: active?.config.sshMonitors?.length ?? 0 }),
    { mode: 0o600 });
    renameSync(temp, statusFile);
  }
  function close(retire: boolean) {
    if (!active) return;
    if (retire) active.monitors.sync({ ...active.config, sshMonitors: [] });
    active.monitors.stop();
    active.store.close();
    active = undefined;
  }
  function reload() {
    let config: LiveConfig;
    try { config = readConfig(path); }
    catch {
      close(true);
      record("接入配置待核实");
      return;
    }
    if (active && active.config.accountId !== config.accountId) close(true);
    if (!active) {
      const store = accountStore(base, config.accountId);
      active = { config, store, monitors: manageHostMonitors(store, base, "独立进程") };
    }
    const rules=readInspectionPolicy(base);
    inspectionApplied={};
    const sshMonitors=(config.sshMonitors ?? []).flatMap(m=>{
      const id=nativeId("host",m.project,m.instanceId),policy=rules[id];
      if(!policy)return [m];
      inspectionApplied[id]=policy.revision;
      return policy.enabled?[{...m,seconds:policy.seconds}]:[];
    });
    active.monitors.sync({...config,sshMonitors});
    active.config = config;
    record("运行中");
  }
  const stop = () => {
    unwatchFile(path, reload);
    unwatchFile(policyFile(base),reload);
    close(false);
    record("已停止");
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  // watchFile 同时覆盖原地改写和通过 rename 原子替换的授权配置。
  watchFile(path, { interval: 500 }, reload);
  watchFile(policyFile(base), { interval: 500 }, reload);
  reload();
}

if (process.argv[1] && existsSync(process.argv[1]) && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) run();
