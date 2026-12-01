import { spawn } from "node:child_process";
import { resolve } from "node:path";
import type { LiveConfig } from "./config.ts";
import type { openStore } from "./db.ts";
import type { Resource, Workspace } from "../src/domain/model.ts";
import { recordSshSnapshot, type SshReceipt } from "./import-ssh-snapshot.ts";
import { observeHostThreshold } from "./cloud-monitor.ts";
import { storeDockerServices } from "./docker-services.ts";
import { recordDomainSnapshot } from "./import-domain-snapshot.ts";
import { audit } from "./rules.ts";

type Source = NonNullable<LiveConfig["sshMonitors"]>[number];
type Reading = NonNullable<Resource["sshMonitor"]>;
type Collector = NonNullable<Reading["collector"]>;
type Store = ReturnType<typeof openStore>;
const metricNames = {
  cpu: "CPU 使用率",
  mem: "内存使用率",
  disk: "系统盘使用率",
};
const hostId = (m: Source) => "ecs/" + m.project + "/" + m.instanceId;
const maximumLine = 4 * 1024 * 1024;

function incompleteScan(
  s: Workspace,
  c: LiveConfig,
  m: Source,
  detail: string,
  now: number,
) {
  if (
    c.imageHosts?.some((h) => h.project === m.project && h.id === m.instanceId)
  )
    return;
  const scope = m.project + "/" + m.instanceId;
  const scan = s.resources.find((r) => r.id === "image-scan/" + scope);
  if (scan) {
    scan.status = "扫描不完整";
    scan.tone = "warn";
    scan.time = now;
    scan.fields = scan.fields.filter(([k]) => k !== "本次结果");
    scan.fields.push(["本次结果", detail]);
  }
  for (const r of s.resources)
    if (r.id.startsWith("discovered/" + scope + "/") && r.checks?.image) {
      r.checks.image.scanOk = false;
      r.status = "引用待复核";
      r.tone = "warn";
    }
}

function hostResource(s: Workspace, c: LiveConfig, m: Source): Resource {
  const existing = s.resources.find((r) => r.id === hostId(m));
  if (existing) return existing;
  const project = c.projects.find((p) => p.id === m.project)!;
  const region = c.ecs!.find(
    (e) => e.project === m.project && e.instances.includes(m.instanceId),
  )!.region;
  const row: Resource = {
    id: hostId(m),
    project: m.project,
    name: project.name + " · ECS 主机",
    code: m.instanceId,
    module: "resources",
    group: "ECS 主机",
    owner: project.owner,
    status: "等待主机观测",
    time: 0,
    tone: "muted",
    fields: [
      ["地域", region],
      ["实例 ID", m.instanceId],
    ],
  };
  s.resources.push(row);
  return row;
}

export function setMonitorState(
  s: Workspace,
  c: LiveConfig,
  m: Source,
  status: Reading["status"],
  detail: string,
  now: number,
  collector?: Collector,
) {
  const host = hostResource(s, c, m),
    previous = host.sshMonitor;
  if (
    previous?.status === status &&
    previous.detail === detail &&
    previous.seconds === m.seconds &&
    previous.connectionAddress === m.host &&
    (!collector || previous.collector === collector) &&
    status !== "正在连接"
  )
    return;
  host.sshMonitor = {
    reads: 0,
    ...previous,
    status,
    detail,
    seconds: m.seconds,
    connectionAddress: m.host,
    ...(collector ? { collector } : {}),
    changedAt: now,
    ...(status === "正在连接" ? { sessionAt: now } : {}),
  };
  if (status === "采集中断" || status === "等待解锁")
    incompleteScan(
      s,
      c,
      m,
      "当前连接未取得新清单，保留上次成功读取时间。",
      now,
    );
  audit(
    s,
    m.project,
    "主机采集状态",
    m.instanceId,
    "本机只读采集器",
    status + " · " + detail,
    "固定主机公钥与实例范围",
    now,
  );
}

export function acceptHostReading(
  s: Workspace,
  c: LiveConfig,
  m: Source,
  reading: SshReceipt,
  now: number,
) {
  if (
    reading.instanceId !== m.instanceId ||
    !c.ecs?.some(
      (e) =>
        e.project === m.project &&
        e.region === reading.region &&
        e.instances.includes(m.instanceId),
    )
  )
    throw Error("远端返回的实例或地域与登记范围不符");
  if (
    !Number.isSafeInteger(reading.observedAt) ||
    reading.observedAt < now - (m.seconds + 45) * 1000 ||
    reading.observedAt > now + 2000 ||
    !Array.isArray(reading.samples) ||
    reading.samples.at(-1)?.at !== reading.observedAt ||
    (!reading.docker && !reading.dockerIssue)
  )
    throw Error("本轮未取得有效期内的完整主机观测");
  const host = hostResource(s, c, m);
  if (reading.observedAt <= (host.sshSnapshot?.at ?? 0)) return false;
  recordSshSnapshot(s, c, m.project, reading, now, true);
  const detail =
    "已核实 ECS 身份，按周期读取 CPU、内存、系统盘及 Docker 清单。";
  setMonitorState(s, c, m, "采集中", detail, now);
  const monitor = host.sshMonitor!;
  monitor.lastRead = reading.observedAt;
  monitor.reads++;
  if (m.nginx && (reading.nginx || reading.nginxIssue)) {
    monitor.nginxAttempt = now;
    try {
      const d = reading.nginx;
      if (!d || reading.nginxIssue || d.instanceId !== m.instanceId || d.region !== reading.region ||
          Math.abs(d.at - reading.observedAt) > 30000)
        throw Error("无当次完整入口读数");
      recordDomainSnapshot(s, c, m.project, d, now, true);
      delete monitor.nginxIssue;
    } catch {
      monitor.nginxIssue = "本轮入口盘点未完成，保留最近一次完整结果。";
    }
    s.runs.unshift({id:"NGINX-" + m.project + "-" + m.instanceId + "-" + reading.observedAt, project:m.project,
      target:m.instanceId, name:"Nginx 入口巡检", at:now, planned:reading.observedAt,
      result:monitor.nginxIssue ? "结果未知" : "成功",
      detail:monitor.nginxIssue || "已核对主机站点配置、DNS 及登记域名的本机 TLS 监听。"});
    s.runs=s.runs.slice(0,600);
  }
  monitor.dockerIssue = reading.docker
    ? undefined
    : "Docker 本轮读取失败，保留上次成功清单。";
  if (monitor.dockerIssue) incompleteScan(s, c, m, monitor.dockerIssue, now);
  if (
    ["已取得主机快照", "等待主机观测", "已取得主机指标"].includes(host.status)
  ) {
    host.status = "已取得主机指标";
    host.time = reading.observedAt;
    host.tone = "good";
  }
  const project = c.projects.find((p) => p.id === m.project)!;
  const last = reading.samples.at(-1)!;
  storeDockerServices(s, c, project, m, reading.docker, reading.observedAt, now);
  for (const route of c.routes) {
    if (
      route.project === m.project &&
      route.target === m.instanceId &&
      route.sshMetric
    )
      observeHostThreshold(
        s,
        c,
        project,
        route,
        { at: last.at, value: last[route.sshMetric] },
        metricNames[route.sshMetric],
        "ECS 主机 · SSH 只读采样",
        now,
      );
  }
  return true;
}

function directories(c: LiveConfig, m: Source) {
  return c.routes.flatMap((r) => {
    const h = r.dockerHealth;
    return r.project === m.project && h?.instanceId === m.instanceId && h.dataDirectory
      ? [[h.composeProject, h.service, h.dataDirectory, h.usePgdata === true]] : [];
  });
}

function listenToHost(store: Store, config: () => LiveConfig, m: Source, base: string, collector: Collector) {
  let lastIssue = "";
  const transportErrors = new Map([
    ["主机公钥不符", "主机公钥与登记记录不符，需先核对实例身份。"],
    ["身份验证失败", "SSH 身份验证未通过，请核对本次使用的主机账号。"],
    ["远端采样出错", "远端的固定采样程序未完成本轮读取。"],
    ["主机连接失败", "登记的 SSH 主机或端口未响应。"],
    ["SSH 连接中断", "SSH 传输连接中断，未收到后续主机采样。"],
    ["SSH 心跳超时", "SSH 心跳超时，采样连接已结束。"],
    ["SSH 连接重置", "SSH 连接被重置，未收到后续主机采样。"],
    ["远端关闭会话", "远端关闭了 SSH 会话。"],
    ["采样超时", "超过采集周期仍未收到新读数，保留上次成功观测。"],
    ["会话已结束", "SSH 会话结束，远端未提供可确认的断线原因。"],
  ]);
  let stopping = false,
    retry: NodeJS.Timeout | undefined,
    heartbeat: NodeJS.Timeout | undefined,
    terminateStalled: NodeJS.Timeout | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  const change = (status: Reading["status"], detail: string) => {
    if (stopping) return;
    store.change("live", (s) =>
      setMonitorState(s, config(), m, status, detail, Date.now(), collector),
    );
  };
  function connect() {
    const process = spawn(
      "/usr/bin/python3",
      [
        resolve("server/ssh-monitor-transport.py"),
        resolve(base, "ssh-sources", m.project, m.instanceId),
        m.host,
        String(m.port),
        m.user,
        m.knownHostsFile,
        String(m.seconds),
        m.identityFile ?? "",
        JSON.stringify(m.nginx ?? null),
        JSON.stringify(directories(config(), m)),
      ],
      {
        stdio: ["ignore", "pipe", "ignore"],
        env: { NODE_ENV: "production", PATH: "/usr/bin:/bin" },
      },
    );
    child = process;
    let buffer = "",
      ended = false,
      invalid = false,
      gotReading = false,
      reportedFailure = false;
    function clearReadingTimers() {
      clearTimeout(heartbeat);
      clearTimeout(terminateStalled);
    }
    function expectReading() {
      clearReadingTimers();
      heartbeat = setTimeout(
        () => {
          reportedFailure = true;
          lastIssue = "超过采集周期仍未收到新读数，保留上次成功观测。";
          change("采集中断", lastIssue);
          if (process.kill("SIGUSR1")) {
            terminateStalled = setTimeout(() => process.kill(), 5000);
          }
        },
        (m.seconds + 45) * 1000,
      );
    }
    process.stdout.setEncoding("utf8");
    process.stdout.on("data", (chunk: string) => {
      if (stopping || invalid) return;
      buffer += chunk;
      try {
        let split;
        while ((split = buffer.indexOf("\n")) !== -1) {
          const line = buffer.slice(0, split);
          buffer = buffer.slice(split + 1);
          const boundary = line.lastIndexOf("\x1e");
          const packet = line.slice(boundary + 1);
          if (packet.length > maximumLine) throw Error();
          const value = JSON.parse(packet);
          if (boundary >= 0 && value.transport === "等待解锁") {
            clearReadingTimers();
            change("等待解锁", lastIssue + "请在主机详情展开「重新连接主机」解锁。当前采集进程取得密码后，可在短时断线时自动重连。");
          } else if (boundary >= 0 && value.transport === "正在连接") {
            gotReading = reportedFailure = false;
            change("正在连接", (value.reconnecting ? "正在自动重连。" : "") + "正在核对固定主机公钥与实例身份。");
            expectReading();
          } else if (boundary >= 0 && transportErrors.has(value.transport)) {
            reportedFailure = true;
            lastIssue = transportErrors.get(value.transport)!;
            clearReadingTimers();
            if (value.exhausted) lastIssue += "自动重连未恢复，需重新解锁。";
            const retryHint = value.retryIn
              ? value.retryIn + " 秒后自动重连。"
              : m.identityFile ? "将使用已登记的采集密钥重连。" : "";
            change("采集中断", lastIssue + retryHint);
          } else if (value.sampleIssue) {
            change(
              "采集中断",
              "本次未取得有效的 ECS 身份或主机指标，已保留上次读数。",
            );
            expectReading();
          } else {
            const fresh = store.change("live", (s) =>
              acceptHostReading(s, config(), m, value, Date.now()),
            );
            if (fresh) {
              if (!gotReading) process.kill("SIGUSR2");
              gotReading = true;
              lastIssue = "";
              expectReading();
            }
          }
        }
        if (buffer.length > maximumLine) throw Error();
      } catch {
        invalid = true;
        change(
          "采集中断",
          "采样的实例、时间或数据未通过核验，已保留上次读数。",
        );
        process.kill();
      }
    });
    const end = (code?: number | null) => {
      if (ended) return;
      ended = true;
      clearReadingTimers();
      if (stopping) return;
      if (!invalid && !reportedFailure && code !== 75) {
        lastIssue = "SSH 会话已结束，保留上次成功读数。";
        change("采集中断", lastIssue);
      }
      retry = setTimeout(
        connect,
        m.identityFile && code !== 75 ? Math.max(30000, m.seconds * 1000) : 1500,
      );
    };
    process.once("error", () => end());
    process.once("close", end);
  }
  connect();
  return () => {
    stopping = true;
    clearTimeout(retry);
    clearTimeout(heartbeat);
    clearTimeout(terminateStalled);
    child?.kill();
  };
}

function retireMissing(store: Store, c: LiveConfig) {
  const sources = c.sshMonitors ?? [];
  const retired = store
    .load("live")
    .resources.filter(
      (r) =>
        r.sshMonitor &&
        r.sshMonitor.status !== "已停用" &&
        !sources.some((m) => hostId(m) === r.id),
    );
  if (retired.length)
    store.change("live", (s) => {
      const ids = new Set(retired.map((r) => r.id));
      const rows = s.resources.filter((r) => ids.has(r.id));
      const now = Date.now();
      for (const row of rows) {
        if (!row.sshMonitor || row.sshMonitor.status === "已停用") continue;
        row.sshMonitor.status = "已停用";
        row.sshMonitor.changedAt = now;
        row.sshMonitor.detail = "采集计划已移除，保留上次读数。";
        audit(s, row.project, "主机采集状态", row.code, "本机只读采集器",
          "已停用 · 当前配置已移除采集授权。", "固定主机公钥与实例范围", now);
      }
    });
}

export function manageHostMonitors(store: Store, base: string, collector: Collector) {
  const workers = new Map<string, { signature: string; stop: () => void }>();
  let current: LiveConfig;
  function sync(config: LiveConfig) {
    current = config;
    const sources = config.sshMonitors ?? [];
    const keep = new Set(sources.map(hostId));
    for (const [id, worker] of workers) {
      if (!keep.has(id)) { worker.stop(); workers.delete(id); }
    }
    retireMissing(store, config);
    for (const m of sources) {
      const id = hostId(m);
      const region = config.ecs!.find((e) => e.project === m.project && e.instances.includes(m.instanceId))!.region;
      const signature = JSON.stringify([region, m.host, m.port, m.user, m.seconds, m.knownHostsFile, m.identityFile,
        m.nginx?.seconds, m.nginx?.origins, directories(config, m)]);
      const previous = workers.get(id);
      if (previous?.signature === signature) continue;
      previous?.stop();
      workers.set(id, { signature, stop: listenToHost(store, () => current, m, base, collector) });
    }
  }
  const stop = () => {
    for (const worker of workers.values()) worker.stop();
    workers.clear();
  };
  return { sync, stop };
}

export function startSshMonitors(store: Store, c: LiveConfig, base: string) {
  const monitors = manageHostMonitors(store, base, "工作台进程");
  monitors.sync(c);
  return monitors.stop;
}
