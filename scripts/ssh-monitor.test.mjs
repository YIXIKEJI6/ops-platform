import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readConfig } from "../server/config.ts";
import { acceptHostReading, setMonitorState } from "../server/ssh-monitor.ts";
import { collectedAcrossRestart, hostObservation } from "../src/domain/host-observation.ts";
import { displayStorageCapacities, hostCapacityDisplayRows } from "../src/domain/storage-display.ts";
import { verifyCollectorContinuity } from "../server/lab/collector-continuity.mjs";
import { workstationHealth } from "../server/watch-health.ts";
import {
  observedTrendWindow,
  trendPoints,
} from "../src/domain/resource-trend.ts";
import { emptyWorkspace } from "../src/domain/model.ts";

const project = {
  id: "test",
  name: "隔离主机",
  owner: "值守员",
  personal: true,
};
const source = {
  project: project.id,
  instanceId: "i-test",
  host: "127.0.0.1",
  port: 22,
  user: "observer",
  seconds: 120,
  knownHostsFile: "/test/known_hosts",
};
const route = {
  project: project.id,
  target: source.instanceId,
  rule: "系统盘使用率",
  sshMetric: "disk",
  threshold: { key: 85, urgent: 95, direction: "above", unit: "%" },
};
const config = {
  projects: [project],
  operator: project.owner,
  contacts: { 值守员: {} },
  keyMinutes: 15,
  urgentMinutes: 5,
  sshMonitors: [source],
  routes: [route],
  ecs: [
    {
      project: project.id,
      region: "cn-shanghai",
      instances: [source.instanceId],
    },
  ],
};
const image = "sha256:" + "a".repeat(64);

test("同一次解锁可处理传输断线，认证失败时清空凭据并等待重新解锁", {
  skip: process.platform === "win32",
}, () => {
  const script = fileURLToPath(new URL("../server/ssh-monitor-transport.py", import.meta.url));
  const run = spawnSync(
    "/usr/bin/python3",
    ["-B", "-c", String.raw`
import importlib.util
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile

script = sys.argv[1]
spec = importlib.util.spec_from_file_location("collector_transport", script)
transport = importlib.util.module_from_spec(spec)
spec.loader.exec_module(transport)
real_popen = subprocess.Popen
secret = bytearray(b"test-readonly-session\n")
reports, waits, delays, attempts = [], [], [], []


def unlock(path):
    waits.append(path)
    if len(waits) > 1:
        raise StopIteration
    return secret


class Session:
    returncode = None

    def __init__(self, args, **options):
        env = options["env"]
        assert "StrictHostKeyChecking=yes" in args
        gate = Path(env["OPS_SSH_ASKPASS_PIPE"])
        assert gate.stat().st_mode & 0o077 == 0
        with real_popen([sys.executable, script, "observer password:"], env=env,
                        stdout=subprocess.PIPE, stderr=subprocess.PIPE) as prompt:
            answer, detail = prompt.communicate(timeout=2)
            assert prompt.returncode == 0, detail
        assert answer == secret and not gate.exists()
        attempts.append(args)

    def communicate(self, program):
        assert b"sample(allow_partial=" in program
        if len(attempts) <= 2:
            os.kill(os.getpid(), signal.SIGUSR2)
        if len(attempts) == 1:
            self.returncode = 255
            return None, b"client_loop: send disconnect: Broken pipe"
        if len(attempts) == 2:
            os.kill(os.getpid(), signal.SIGUSR1)
            return None, b""
        self.returncode = 255
        return None, b"Permission denied (password)."

    def terminate(self):
        self.returncode = -15

    def poll(self):
        return self.returncode


with tempfile.TemporaryDirectory() as tmp:
    transport.subprocess.Popen = Session
    transport.wait_for_unlock = unlock
    transport.report = lambda name, **data: reports.append((name, data))
    transport.time.sleep = delays.append
    sys.argv = [script, tmp, "127.0.0.1", "22", "observer", "/test/hosts", "30", ""]
    try:
        transport.monitor()
        raise AssertionError("应该等待重新解锁")
    except StopIteration:
        pass
    assert len(attempts) == 3 and len(waits) == 2 and delays == [3, 3]
    assert ("SSH 连接中断", {"retryIn": 3}) in reports
    assert ("采样超时", {"retryIn": 3}) in reports
    assert reports[-1] == ("身份验证失败", {"exhausted": False})
    assert not any(secret) and not list(Path(tmp).glob("*.fifo"))
`, script],
    { encoding: "utf8", timeout: 10000 },
  );
  assert.equal(run.status, 0, run.stderr || run.error?.message);
});

test("主机容量按原始读数换算为 GB，旧快照保留估算和缺失状态", () => {
  const now = Date.now(), state = emptyWorkspace();
  const data = reading(now, 60);
  Object.assign(data, {
    memoryKiB: 4 * 1048576, memoryUsedKiB: 2 * 1048576,
    rootDiskKiB: 10 * 1048576, rootDiskUsedKiB: 5 * 1048576,
    privateIp: "10.0.0.15", publicIp: "192.0.2.5",
  });
  for (const sample of data.samples) sample.mem = 50;
  assert(acceptHostReading(state, config, source, data, now));
  const host = state.resources.find((r) => r.sshSnapshot);
  const captured = host.sshSnapshot;
  assert.equal(host.sshMonitor.connectionAddress, source.host);
  assert.equal(captured.privateIp, "10.0.0.15");
  assert.equal(captured.publicIp, "192.0.2.5");
  const last = captured.samples.at(-1);
  assert.deepEqual(hostCapacityDisplayRows(captured, last), [
    ["CPU", "总量 2 vCPU · 折算已用 0.18 vCPU · 使用率 9.00%"],
    ["内存", "总量 4.29 GB · 已用 2.15 GB · 使用率 50.00%"],
    ["系统盘 /", "总量 10.74 GB · 已用 5.37 GB · 使用率 60.00%（按可用空间）"],
  ]);
  delete captured.memoryUsedKiB;
  delete captured.rootDiskUsedKiB;
  const legacy = Object.fromEntries(hostCapacityDisplayRows(captured, last));
  assert.match(legacy["内存"], /已用 约 2\.15 GB/);
  assert.match(legacy["系统盘 /"], /已用 待采集/);
});

test("界面按十进制显示旧镜像和备份容量，保留采集字节及未知状态", () => {
  const host = { project: "p", code: "i-test", sshSnapshot: { rootDiskKiB: 40_910_000 },
    fields: [["规格", "4 vCPU / 8 GiB"]] };
  const backup = { project: host.project, code: host.code, backupSource: "ecs",
    fields: [["根文件系统容量", "39.0 GiB"]] };
  const bytes = 486 * 1_048_576;
  const image = { checks: { image: { scanOk: true, bytes } }, fields: [
    ["镜像大小", "1,523.4 MiB"],
    ["预计释放", "486 MB"],
    ["实际释放", "486 MB · 演练观测"],
  ] };
  const stale = { checks: { image: { scanOk: false, bytes: 181_234_567 } }, fields: [
    ["预计释放", "待核实"],
    ["上次成功 · 预计释放", "181234567 B"],
  ] };
  displayStorageCapacities([host, backup, image, stale], "demo");
  assert.deepEqual(host.fields, [["规格", "4 vCPU / 8.59 GB"]]);
  assert.deepEqual(backup.fields, [["根文件系统容量", "41.89 GB"]]);
  assert.deepEqual(image.fields, [
    ["镜像大小", "1.6 GB"],
    ["预计释放", "509.61 MB"],
    ["实际释放", "509.61 MB · 演练观测"],
  ]);
  assert.deepEqual(stale.fields, [
    ["预计释放", "待核实"],
    ["上次成功 · 预计释放", "181.23 MB"],
  ]);
  assert.equal(image.checks.image.bytes, bytes);
  assert.equal(host.sshSnapshot.rootDiskKiB, 40_910_000);
});

test(
  "本机终端解锁只向当前实例的私有管道写入一次，终端输出不含输入值",
  { skip: process.platform !== "darwin" },
  () => {
    const script = fileURLToPath(
      new URL("../server/ssh-monitor-transport.py", import.meta.url),
    );
    const run = spawnSync(
      "/usr/bin/python3",
      [
        "-c",
        String.raw`
import os, pty, select, sys, tempfile, time
from pathlib import Path
with tempfile.TemporaryDirectory() as base:
    folder=Path(base)/'ssh-sources/test/i-test'
    folder.mkdir(parents=True, mode=0o700)
    pipe=folder/'unlock.fifo'
    os.mkfifo(pipe, 0o600)
    fd=os.open(pipe, os.O_RDWR | os.O_NONBLOCK)
    child, screen=pty.fork()
    if child==0:
        os.execve(sys.executable,[sys.executable,sys.argv[1],'--unlock','test','i-test'],dict(os.environ,OPS_STATE_DIR=base))
    output=b''
    submitted=False
    fixture=b'isolated-input-only'
    try:
        until=time.monotonic()+6
        while time.monotonic()<until and select.select([screen],[],[],2)[0]:
            try:
                part=os.read(screen,4096)
            except OSError:
                break
            if not part: break
            output+=part
            if not submitted and b'SSH' in output:
                os.write(screen,fixture+b'\n')
                submitted=True
        assert submitted and select.select([fd],[],[],0)[0]
        assert os.read(fd,4096)==fixture+b'\n' and fixture not in output
        assert os.waitpid(child,0)[1]==0
    finally:
        os.close(fd)
        os.close(screen)
`,
        script,
      ],
      { encoding: "utf8", timeout: 10000 },
    );
    assert.equal(run.status, 0, run.stderr || run.error?.message);
  },
);

test("缩减趋势数据时保留停采前后、单指标缺测和独立快照", () => {
  const minute = 60000,
    gap = 8 * 60 * minute;
  const times = [
    0,
    gap,
    ...Array.from({ length: 160 }, (_, i) => gap + (i + 1) * 2 * minute),
  ];
  const samples = times.map((at, i) => ({
    at,
    cpu: i === 91 ? undefined : 50,
    mem: 60,
    maxGap: 165000,
  }));
  const points = trendPoints(samples, 8);
  assert.equal(points[0].at, 0);
  assert.equal(points[1].at, gap);
  assert.equal(points[1].breakBefore, true);
  assert.equal(points.filter((p) => p.breakBefore).length, 1);
  assert.deepEqual(
    points
      .filter((p) => p.at >= times[90] && p.at <= times[92])
      .map((p) => p.at),
    times.slice(90, 93),
  );
  assert.equal(points.at(-1).at, times.at(-1));
  assert.equal(observedTrendWindow(samples.slice(0, 2)), 0);
  assert.equal(observedTrendWindow(samples), 3 * minute);
  assert.equal(
    observedTrendWindow([0, 30, 60, 90].map((t) => ({ at: t * minute }))),
    45 * minute,
  );
});
function reading(at, disk = 60) {
  return {
    vendor: "Alibaba Cloud",
    system: "Linux",
    instanceId: source.instanceId,
    region: "cn-shanghai",
    operatingSystem: "Linux",
    kernel: "6",
    vcpu: 2,
    memoryKiB: 3600000,
    rootDiskKiB: 40000000,
    uptimeSeconds: 7500,
    runningContainers: 1,
    observedAt: at,
    samples: [at - 1000, at].map((time) => ({
      at: time,
      mem: 35,
      cpu: 9,
      disk,
    })),
    docker: {
      at: at - 2000,
      engine: "26",
      images: [{ id: image, tags: ["service:v1"], size: 1024 }],
      containers: [
        {
          id: "b".repeat(64),
          name: "service",
          imageRef: "service:v1",
          imageId: image,
          state: "running",
        },
      ],
    },
  };
}
function hostIn(state) {
  return state.resources.find((r) => r.group === "ECS 主机");
}

test("工作台重启保留独立采集器，同时服从源撤销、账号变更及无效配置", {timeout: 30000}, verifyCollectorContinuity);

test("重启后只以原独立连接取得的新鲜读数核验持续采集", () => {
  const now = Date.now(), since = now - 60000;
  const host = { sshMonitor: { collector: "独立进程", sessionAt: since - 9000, lastRead: now - 1000,
    status: "采集中", seconds: 120 } };
  assert.equal(collectedAcrossRestart(host, since, now), true);
  for (const change of [{collector: "工作台进程"}, {sessionAt: since}, {lastRead: since}, {lastRead: now + 10000},
    {lastRead: now - 180000}, {status: "采集中断"}]) {
    assert.equal(collectedAcrossRestart({sshMonitor:{...host.sshMonitor, ...change}}, since, now), false);
  }
});

test("值守区分当轮主机与 Docker 读数、过期、范围撤销和采集配置错误", () => {
  const s = emptyWorkspace(), t = Date.now();
  const health = (now, sources, issue) => workstationHealth(s, config, now, {ready:true, at:now}, now, sources, issue);
  assert.equal(health(t).hosts.missing, 1);
  acceptHostReading(s, config, source, reading(t), t);
  assert.equal(health(t).ready, true);
  const bad = reading(t + 120000);
  delete bad.docker;
  bad.dockerIssue = "无法读取";
  acceptHostReading(s, config, source, bad, bad.observedAt);
  assert.equal(health(bad.observedAt).hosts.partialDocker, 1);
  assert.equal(health(bad.observedAt).ready, false);
  const expired = health(bad.observedAt + 180000);
  assert.equal(expired.active, true);
  assert.equal(expired.hosts.missing, 1);
  assert.equal(expired.hosts.since, bad.observedAt + 165000);
  assert.equal(health(bad.observedAt, []).ready, true);
  assert.equal(health(bad.observedAt, [], "接入配置变更").ready, false);
});

test("入口盘点失败独立留痕，保留旧配置证据，CPU 和 Docker 继续采样",()=>{
  const t=Date.now(),s=emptyWorkspace(t), origin="https://service.example.test";
  const m={...source,nginx:{seconds:600,origins:[origin]}},c={...config,sshMonitors:[m]};
  const good=reading(t);
  good.nginx={kind:"nginx-sites",region:good.region,instanceId:m.instanceId,at:t,sources:[],sites:[],dns:{},listeners:[]};
  acceptHostReading(s,c,m,good,t+1);
  let h=hostIn(s);
  assert.equal(h.sshMonitor.nginxAttempt,t+1);
  assert.equal(h.sshMonitor.nginxIssue,undefined);
  const key=JSON.stringify([m.project,m.instanceId]);
  assert.equal(s.nginxInventories[key].at,t);
  acceptHostReading(s,c,m,{...reading(t+120000),nginxIssue:"不完整"},t+120001);
  h=hostIn(s);
  assert.equal(h.sshMonitor.status,"采集中");
  assert.equal(h.sshMonitor.reads,2);
  assert.match(h.sshMonitor.nginxIssue,/保留/);
  assert.equal(s.nginxInventories[key].at,t);
  const later=reading(t+240000);
  later.nginx={...good.nginx,at:later.observedAt,instanceId:"i-else"};
  acceptHostReading(s,c,m,later,later.observedAt+1);
  assert.equal(s.nginxInventories[key].at,t);
  acceptHostReading(s,c,m,reading(t+360000),t+360001);
  assert.equal(s.runs.filter((r)=>r.name==="Nginx 入口巡检").length,3);
  const restored=reading(t+600000);
  restored.nginx={...good.nginx,at:restored.observedAt};
  acceptHostReading(s,c,m,restored,restored.observedAt+1);
  assert.equal(h.sshMonitor.nginxIssue,undefined);
  assert.equal(s.nginxInventories[key].at,restored.observedAt);
});

test("后台采样保留真实时间与历史，过期或中断不会显示为当前状态", () => {
  const t = Date.now();
  const state = emptyWorkspace(t);
  setMonitorState(state, config, source, "等待解锁", "等待", t);
  assert.equal(hostObservation(hostIn(state), t).active, false);
  setMonitorState(state, config, source, "正在连接", "连接", t + 1);
  const read = (at, disk) =>
    acceptHostReading(state, config, source, reading(at, disk), at + 1);
  read(t + 10, 92);
  read(t + 10, 92);
  assert.equal(state.incidents.length, 1);
  assert.equal(state.incidents[0].level, "关键");
  assert.equal(state.incidents[0].notices.length, 1);
  assert.equal(state.incidents[0].notices[0].channel, "企业微信");
  assert.equal(hostIn(state).sshMonitor.reads, 1);
  assert.equal(hostObservation(hostIn(state), t + 120000).currentDocker, true);
  assert.equal(hostObservation(hostIn(state), t + 200000).label, "读数已过期");
  read(t + 120000, 96);
  assert.equal(state.incidents[0].level, "紧急");
  read(t + 240000, 61);
  assert.equal(state.incidents.length, 1);
  assert.equal(state.incidents[0].status, "已恢复");
  assert.equal(hostIn(state).sshMonitor.reads, 3);
  assert.equal(
    state.runs.filter((r) => r.name === "SSH 主机定时巡检").length,
    3,
  );
  assert.equal(
    state.runs.filter((r) => r.name === "Docker 只读盘点").length,
    3,
  );
  assert.ok(hostIn(state).sshSnapshot.samples.some((s) => s.at === t + 10));
  setMonitorState(state, config, source, "采集中断", "连接断开", t + 240001);
  assert.equal(hostObservation(hostIn(state), t + 240002).currentDocker, false);
  assert.equal(hostIn(state).dockerInventory.running, 1);
  assert.equal(
    state.resources.find((r) => r.group === "镜像清单").checks.image.scanOk,
    false,
  );
});

test("拒收错误实例、错误地域和过期数据，Docker 单独中断后可以恢复", () => {
  const t = Date.now();
  const state = emptyWorkspace(t);
  for (const invalid of [
    { instanceId: "i-another" },
    { region: "cn-beijing" },
    { observedAt: t - 240000 },
  ])
    assert.throws(() =>
      acceptHostReading(
        state,
        config,
        source,
        { ...reading(t), ...invalid },
        t,
      ),
    );
  assert.equal(state.resources.length, 0);
  acceptHostReading(state, config, source, reading(t), t);
  const partial = reading(t + 120000);
  delete partial.docker;
  delete partial.runningContainers;
  partial.dockerIssue = "读取中断";
  acceptHostReading(state, config, source, partial, partial.observedAt);
  const host = hostIn(state);
  assert.equal(host.sshSnapshot.at, partial.observedAt);
  assert.equal(host.dockerInventory.at, t - 2000);
  assert.equal(hostObservation(host, partial.observedAt).currentDocker, false);
  const next = t + 240000;
  acceptHostReading(state, config, source, reading(next), next);
  assert.equal(hostObservation(host, next).currentDocker, true);
  assert.equal(
    state.resources.find((r) => r.group === "镜像清单").checks.image.scanOk,
    true,
  );
});

test("同时启用独立镜像适配器时，主机采集保留适配器核实过的部署与回滚引用", () => {
  const t = Date.now();
  const state = emptyWorkspace(t);
  acceptHostReading(state, config, source, reading(t), t);
  const imageRow = state.resources.find((r) => r.group === "镜像清单");
  imageRow.checks.image.deployments = 2;
  const separate = {
    ...config,
    imageHosts: [{ project: project.id, id: source.instanceId }],
  };
  setMonitorState(state, separate, source, "采集中断", "暂时中断", t + 1);
  const next = t + 120000;
  acceptHostReading(state, separate, source, reading(next), next);
  assert.equal(hostIn(state).dockerInventory.at, next - 2000);
  assert.equal(
    state.resources.find((r) => r.id === imageRow.id).checks.image.deployments,
    2,
  );
  assert.equal(imageRow.checks.image.scanOk, true);
});

test("持续采集配置约束实例范围、固定公钥、周期和阈值规则", () => {
  const directory = mkdtempSync(join(tmpdir(), "yunxun-monitor-"));
  const file = join(directory, "config.json");
  function load(c) {
    writeFileSync(file, JSON.stringify(c));
    return readConfig(file);
  }
  try {
    assert.equal(load(config).sshMonitors[0].seconds, 120);
    for (const overrides of [
      { seconds: 0 },
      { instanceId: "i-other" },
      { knownHostsFile: "relative" },
      { user: "-f" },
    ])
      assert.throws(
        () => load({ ...config, sshMonitors: [{ ...source, ...overrides }] }),
        /SSH/,
      );
    assert.throws(() => load({ ...config, routes: [route, route] }), /阈值/);
    assert.throws(
      () => load({ ...config, routes: [{ ...route, cloudMetric: "cpu" }] }),
      /阈值/,
    );
    assert.throws(() => load({ ...config, sshMonitors: [] }), /阈值/);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
});
