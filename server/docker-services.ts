import { isActiveIncident, type Project, type Workspace } from "../src/domain/model.ts";
import { recordService } from "./collector.ts";
import type { LiveConfig } from "./config.ts";
import type { DockerHealth, DockerReceipt } from "./ssh-docker-inventory.ts";
import { observe } from "./rules.ts";

type Source = NonNullable<LiveConfig["sshMonitors"]>[number];
type Result = {
  status: "正常" | "异常" | "未运行" | "无数据";
  detail: string;
  at: number;
  checkedAt?: number;
  validUntil?: number;
};

function recent(h: DockerHealth | undefined, now: number) {
  if (
    !h?.checkedAt ||
    h.checkedAt > now + 2000 ||
    !h.intervalSeconds ||
    !h.timeoutSeconds
  )
    return false;
  return now <= checkExpiry(h);
}
function checkExpiry(h: DockerHealth) {
  return h.checkedAt! + (2 * h.intervalSeconds! + h.timeoutSeconds! + 5) * 1000;
}
function assess(
  rows: DockerReceipt["containers"],
  d: DockerReceipt | undefined,
  required: number,
  now: number,
): Result {
  const at = d?.at ?? now;
  if (d?.healthVersion !== 1)
    return {
      status: "无数据",
      at,
      detail: "本轮未取得带服务归属的完整容器清单。",
    };
  const running = rows.filter((r) => r.state === "running");
  if (running.length < required)
    return {
      status: running.length ? "异常" : "未运行",
      at,
      detail:
        "完整盘点发现 " +
        running.length +
        " 个运行副本，登记的最低数量为 " +
        required +
        " 个。",
    };
  const failing = running.flatMap(({ name, health }) =>
    health?.status === "unhealthy" &&
    recent(health, now) &&
    health.exitCode !== undefined &&
    health.exitCode !== 0
      ? [{ name, health }]
      : [],
  );
  if (failing.length) {
    const last = failing.reduce((a, b) =>
      a.health.checkedAt! >= b.health.checkedAt! ? a : b,
    );
    return {
      status: "异常",
      at: last.health.checkedAt!,
      checkedAt: last.health.checkedAt,
      validUntil: checkExpiry(last.health),
      detail:
        last.name +
        " 自检不健康，最近检查退出码 " +
        last.health.exitCode +
        "。",
    };
  }
  const passed = running.flatMap(({ health }) =>
    health?.status === "healthy" && health.exitCode === 0 && recent(health, now)
      ? [health]
      : [],
  );
  if (passed.length === running.length) {
    const earliest = Math.min(...passed.map((h) => h.checkedAt!));
    return {
      status: "正常",
      at: earliest,
      checkedAt: earliest,
      validUntil: Math.min(...passed.map(checkExpiry)),
      detail: running.length + " 个运行副本的最新自检全部通过，退出码均为 0。",
    };
  }
  const unchecked = running.filter((r) => r.health?.status === "none").length;
  const starting = running.filter(
    (r) => r.health?.status === "starting",
  ).length;
  const reasons = [
    unchecked ? unchecked + " 个未配置自检" : "",
    starting ? starting + " 个还在启动检查中" : "",
    running.length > passed.length + unchecked + starting
      ? "其余副本缺少近期有效的成功结果"
      : "",
  ]
    .filter(Boolean)
    .join("，");
  return {
    status: "无数据",
    at,
    detail: running.length + " 个副本在运行，" + reasons + "。",
  };
}

export function storeDockerServices(
  s: Workspace,
  c: LiveConfig,
  project: Project,
  m: Source,
  d: DockerReceipt | undefined,
  collectedAt: number,
  now: number,
) {
  const routes = c.routes.filter(
    (r) =>
      r.project === project.id && r.dockerHealth?.instanceId === m.instanceId,
  );
  if (!routes.length) return;
  const counts = { 正常: 0, 异常: 0, 未运行: 0, 无数据: 0 };
  let updated = 0;
  for (const route of routes) {
    const h = route.dockerHealth!;
    const items = (d?.containers ?? []).filter(
      (v) =>
        v.compose?.project === h.composeProject &&
        v.compose.service === h.service &&
        !v.compose.oneoff,
    );
    let outcome = assess(items, d, h.minRunning, now);
    const incident = s.incidents.find(
      (a) =>
        a.project === project.id &&
        a.target === route.target &&
        a.rule === route.rule &&
        isActiveIncident(a),
    );
    if (
      incident &&
      outcome.status === "正常" &&
      outcome.at <= (incident.observations.at(-1)?.at ?? incident.last)
    ) {
      outcome = {
        status: "无数据",
        at: collectedAt,
        detail:
          "已读到成功记录，仍有副本的自检早于最近告警观测，等待新的检查结果。",
      };
    }
    counts[outcome.status]++;
    const id = "service/" + project.id + "/" + route.target;
    const before = s.resources.find((r) => r.id === id);
    if (before && before.time >= collectedAt) continue;
    updated++;
    const name =
      c.expectedServices?.find(
        (e) => e.project === project.id && e.target === route.target,
      )?.name ?? h.service;
    recordService(
      s,
      c,
      {
        project: project.id,
        target: route.target,
        rule: route.rule,
        name,
        status: outcome.status,
        detail: outcome.detail,
        observedAt: collectedAt,
      },
      now,
      {
        planned: collectedAt,
        source: "docker",
        recordRun: before?.status !== outcome.status,
      },
    );
    const row = s.resources.find((r) => r.id === id)!;
    const checked = outcome.checkedAt ?? row.dockerService?.checkedAt;
    const previousDirectory = row.dockerService?.directoryReading;
    row.dockerService = {
      instanceId: m.instanceId,
      sampledAt: collectedAt,
      validUntil: collectedAt + (m.seconds + 45) * 1000,
      checkedAt: checked,
    };
    if (h.dataDirectory) {
      const root = h.dataDirectory;
      if (d?.healthVersion === 1) {
        const running = items.filter((i) => i.state === "running");
        row.dockerService.directoryReading = {
          at: d.at, directory: h.dataDirectory, running: running.length,
          mounts: running.flatMap(({dataMount: v}) => v && (v.directory === root || (h.usePgdata && v.directory.startsWith(root + "/")))
            ? [{directory: v.directory, kind: v.kind, writable: v.writable, device: v.device, diskId: v.diskId}] : []),
        };
      } else if (previousDirectory?.directory === h.dataDirectory) {
        row.dockerService.directoryReading = previousDirectory;
      }
    }
    const endpoints = [
      ...new Set(
        items.flatMap((i) => (i.health?.endpoint ? [i.health.endpoint] : [])),
      ),
    ];
    row.fields.push(
      ["检查范围", "容器自检"],
      ["主机", m.instanceId],
      ["Compose 项目", h.composeProject],
      ["Compose 服务", h.service],
      [
        "运行 / 最少副本",
        items.filter((v) => v.state === "running").length +
          " / " +
          h.minRunning,
      ],
    );
    if (endpoints.length)
      row.fields.push(["容器内自检入口", endpoints.join("、")]);
    if (checked)
      row.fields.push([
        "最近有效自检（北京时间）",
        new Date(checked).toLocaleString("zh-CN", {
          timeZone: "Asia/Shanghai",
          hour12: false,
        }),
      ]);
    row.fields.push(["采集周期", m.seconds + " 秒"]);
    row.fields.push([
      "恢复条件",
      "至少 " +
        h.minRunning +
        " 个副本在运行，每个运行副本在末次异常后取得新自检，退出码均为 0。",
    ]);
    const event = observe(
      s,
      "live",
      project,
      {
        project: project.id,
        target: route.target,
        rule: route.rule,
        eventId: id + "/" + outcome.at,
        title: name + " · 容器自检",
        level: h.level,
        source: "Docker Engine · 定时自检",
        status:
          outcome.status === "正常"
            ? "恢复"
            : outcome.status === "无数据"
              ? "待核实"
              : "异常",
        observedAt: outcome.at,
        validUntil: outcome.validUntil,
        detail: outcome.detail,
      },
      {
        key: c.keyMinutes,
        urgent: c.urgentMinutes,
        channels: c.notificationChannels,
      },
      now,
    );
    if (event.id) row.alertId = event.id;
  }
  if (!updated) return;
  s.runs.unshift({
    id: ["DOCKER-SERVICE", project.id, m.instanceId, collectedAt].join("-"),
    project: project.id,
    target: m.instanceId,
    name: "容器服务巡检",
    planned: collectedAt,
    at: collectedAt,
    result:
      counts.异常 || counts.未运行
        ? "异常"
        : counts.无数据
          ? "结果未知"
          : "成功",
    detail:
      "登记 " +
      routes.length +
      " 个服务，通过 " +
      counts.正常 +
      " 个，异常 " +
      counts.异常 +
      " 个，未运行 " +
      counts.未运行 +
      " 个，缺少自检依据 " +
      counts.无数据 +
      " 个。",
  });
  s.runs = s.runs.slice(0, 600);
}

/** 仅调整读取视图，保留最近一次真实检查及其时间。 */
export function projectDockerServices(
  s: Workspace,
  c: LiveConfig,
  now: number,
) {
  for (const r of s.resources) {
    const monitor = r.dockerService;
    if (!monitor) continue;
    const route = c.routes.find(
      (v) => v.project === r.project && v.target === r.code,
    );
    const host = s.resources.find(
      (v) => v.id === "ecs/" + r.project + "/" + monitor.instanceId,
    );
    const active = route?.dockerHealth?.instanceId === monitor.instanceId;
    if (
      active &&
      host?.sshMonitor?.status === "采集中" &&
      now <= monitor.validUntil
    )
      continue;
    r.status = active ? "无数据" : "未接入";
    r.tone = "warn";
    r.fields = r.fields.filter(
      ([key]) => key !== "观测依据" && key !== "巡检结果",
    );
    r.fields.unshift(
      ["巡检结果", r.status],
      [
        "观测依据",
        active
          ? "主机当前缺少新的有效读数，上次自检时间可在详情核对。"
          : "原容器自检接入已停用。",
      ],
    );
  }
}
