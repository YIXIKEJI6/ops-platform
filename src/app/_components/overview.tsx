"use client";
import { Pressable } from "react-aria-components";
import { hostObservation, isManagedHost, managedHostGroup, managedHosts } from "@/domain/host-observation";
import { billingSectionId, connectedService, containerRecord, dockerHost } from "@/domain/project-scope";
import {
  RiAlarmWarningLine,
  RiArrowRightLine,
  RiArrowRightSLine,
  RiBox3Line,
  RiHistoryLine,
  RiServerLine,
  RiStackLine,
} from "@remixicon/react";
import { Counter } from "@/components/base/badges/counter";
import { Button } from "@/components/base/buttons/button";
import { cx } from "@/utils/cx";
import { canOperateIncident, incidentPersonName, isActiveIncident, type Incident, type Snapshot } from "@/domain/model";
import { incidentLocationLines } from "@/domain/incident-location";
import { dateTime, time, type IncidentEntry, type Navigate, type Send } from "./catalog";
import { Avatar, EmptyState, RecordTable, Status } from "./pieces";
import { HostTrends } from "./host-trends";
import { setupGroup } from "./connection-guide";
import { BillingShortcuts } from "./billing-shortcuts";

export function AlertTable({
  items,
  snapshot,
  onOpen,
}: {
  items: Incident[];
  snapshot: Snapshot;
  onOpen: (id: string, entry?: IncidentEntry) => void;
}) {
  if (!items.length)
    return (
      <EmptyState title="当前没有匹配的告警" detail="新的告警会出现在这里。" />
    );
  const rows = items.map((a) => {
    const demo = snapshot.mode === "demo", operator = snapshot.station.operator;
    const person = incidentPersonName(a, a.assignee || a.owner);
    const canReview = isActiveIncident(a) && canOperateIncident(a, operator, demo) &&
      (demo || a.status === "待接手" || a.assignee === operator);
    return {
      id: a.id,
      label: a.title,
      cells: [
        <div className="row-identity">
          <span className="record-name">{a.guide?.headline || a.title}</span>
          <small className="record-sub"><span className="alert-mobile-state">{a.status} · {person && person + " · "}</span>{a.target}{a.status === "已解除" &&
            (a.manualClosure ? " · 手动关闭" + (a.review ? " · " + a.review.outcome : "") :
              a.review && (a.review.mute ? " · 手动关闭（误报）" : " · " + a.review.outcome))}</small>
          <ul className="alert-locations" aria-label="服务器与入口">
            {incidentLocationLines(a).map((line, index) => <li key={index}>{line}</li>)}
          </ul>
        </div>,
        <Status tone={a.level === "紧急" ? "bad" : "warn"} dot>
          {a.level}
        </Status>,
        snapshot.data.projects.find((p) => p.id === a.project)?.name ?? snapshot.station.archivedProjectNames?.[a.project] ?? a.project,
        <span className="person">
          <Avatar name={person} />
          {person}
        </span>,
        <span
          className={cx(
            "state-text",
            a.status === "待接手"
              ? "amber"
              : a.status === "处理中"
                ? "blue"
                : a.status === "已解除" ? "muted" : "green",
          )}
        >
          <i />
          {a.status}
        </span>,
        <span className="mono muted">{dateTime(a.last)}</span>,
        <div className="action-wrap">
          <Pressable onPress={() => onOpen(a.id, canReview ? "review" : undefined)}>
            <Button size="xs" variant={canReview ? "secondary" : "ghost"}>
              {canReview ? "核实告警" : "查看记录"}
            </Button>
          </Pressable>
          {canReview && <Pressable onPress={() => onOpen(a.id, "close")}>
            <Button size="xs" variant="ghost">手动关闭</Button>
          </Pressable>}
        </div>,
      ],
    };
  });
  return (
    <RecordTable
      label="告警列表"
      headings={[
        "告警事项",
        "级别",
        "所属项目",
        "责任人",
        "处理状态",
        "最近触发",
        "操作",
      ]}
      rows={rows}
      open={onOpen}
      className="alert-table"
    />
  );
}
export function Overview({
  snapshot,
  project,
  trendTarget,
  go,
  send,
  busy,
}: {
  snapshot: Snapshot;
  project: string;
  trendTarget?: string;
  go: Navigate;
  send: Send;
  busy: boolean;
}) {
  const s = snapshot.data;
  const inScope = (item: { project: string }) =>
    !project || item.project === project;
  const alerts = s.incidents
    .filter((a) => inScope(a) && isActiveIncident(a))
    .sort(
      (a, b) =>
        Number(b.level === "紧急") - Number(a.level === "紧急") ||
        Number(b.status === "待接手") - Number(a.status === "待接手") ||
        b.last - a.last,
    );
  const resources = s.resources.filter(inScope);
  const notifyProject = snapshot.mode === "live" && snapshot.station.personalWecom?.needsTrustedIp
    ? s.projects.find((p) => p.personal && p.owner === snapshot.station.operator && (!project || p.id === project))
    : undefined;
  const hosts = resources.filter(isManagedHost);
  const services = resources.filter(connectedService);
  const containers = resources.filter(containerRecord);
  const dockerHosts = managedHosts(hosts.filter(dockerHost));
  const currentDocker = dockerHosts.length > 0 && dockerHosts.every((h) => hostObservation(h).currentDocker);
  const inventories = dockerHosts.flatMap((h) => {
    if (h.dockerInventory)
      return [{ at: h.dockerInventory.at, running: h.dockerInventory.running }];
    const ssh = h.sshSnapshot;
    return ssh?.runningContainers == null
      ? []
      : [{ at: ssh.at, running: ssh.runningContainers }];
  });
  const containersAt = Math.max(
    0,
    ...inventories.map((h) => h.at),
    ...containers.map((r) => r.time),
  );
  const running = containers.length
    ? containers.filter((r) => r.status === "运行中").length
    : inventories.length
      ? inventories.reduce((n, h) => n + h.running, 0)
      : undefined;
  const run = s.runs.filter(inScope).sort((a, b) => b.at - a.at)[0];
  const runResult = run?.name === "容器服务巡检" && run.result === "结果未知" ? "有服务待核实" : run?.result;
  const monitorRules = snapshot.monitoring?.rules.filter((rule) => inScope(rule) && rule.removedAt === undefined) ?? [];
  const pending = monitorRules.filter((rule) => rule.preflight.state === "pending").length;
  const interrupted = monitorRules.filter((rule) => rule.enabled && rule.preflight.state === "interrupted");
  const lastSample = Math.max(0, ...interrupted.map((rule) => rule.preflight.lastValidAt ?? 0));
  const scopedName = (pid: string) =>
    s.projects.find((p) => p.id === pid)?.name || pid;
  const totals = [
    {
      label: "纳管主机",
      value: managedHosts(hosts).length + " 台",
      icon: RiServerLine,
      view: "resources",
      group: managedHostGroup,
      sampleAt: 0,
    },
    {
      label: "已接入服务",
      value: services.length + " 个",
      icon: RiStackLine,
      view: "resources",
      group: "项目服务",
      sampleAt: 0,
    },
    {
      label: dockerHosts.length && !currentDocker ? "上次运行中容器" : "运行中容器",
      value: running === undefined ? "待采集" : running + " 个",
      icon: RiBox3Line,
      view: "images",
      group: "容器清单",
      sampleAt: containersAt,
    },
  ] as const;
  return (
    <div className="overview-content overview-focus">
      <section className="panel work-queue" aria-label="待处理告警和最近巡检">
        <div className="duty-summary">
          <div className="duty-cell">
            <div className="panel-heading">
              <span className="duty-icon"><RiAlarmWarningLine size={17} /></span>
              <h2>待处理告警</h2>
              <Counter>{alerts.length}</Counter>
            </div>
            <Button variant="ghost" size="small" trailingIcon={RiArrowRightLine} onClick={() => go("alerts")}>
              全部告警
            </Button>
          </div>
          <div className="duty-cell">
            <div className="panel-heading">
              <span className="duty-icon"><RiHistoryLine size={17} /></span>
              <h2>最近巡检</h2>
              {run ? <>
                <small className="muted">{run.name} · {time(run.at)}</small>
                <Status tone={runResult === "异常" || runResult === "失败" ? "bad" : runResult === "成功" ? "good" : "warn"}>{runResult}</Status>
              </> : <small className="muted">尚无记录</small>}
            </div>
            {run && <Button variant="ghost" size="small" trailingIcon={RiArrowRightLine}
              onClick={() => go("tasks", { project: run.project, group: "运行记录", id: run.id })}>查看巡检</Button>}
          </div>
        </div>
        {!!alerts.length && (
          <ul className="queue-list">
            {alerts.slice(0, 5).map((a) => {
              const detail = () =>
                go("alerts", { project: a.project, id: a.id });
              const canClaim =
                a.status === "待接手" &&
                (snapshot.mode === "demo" ||
                  (a.canOperate !== false &&
                    [a.owner, a.backup].includes(snapshot.station.operator)));
              return (
                <li key={a.id}>
                  <span
                    className={cx("queue-icon", a.level === "紧急" && "urgent")}
                  >
                    <RiAlarmWarningLine size={22} />
                  </span>
                  <div className="queue-main">
                    <div className="queue-meta">
                      <Status tone={a.level === "紧急" ? "bad" : "warn"}>
                        {a.level}
                      </Status>
                      <span>
                        {scopedName(a.project)} · {a.id}
                      </span>
                    </div>
                    <h3>{a.guide?.headline || a.title}</h3>
                    <p>
                      {a.target} <span>· {time(a.last)} 触发</span>
                    </p>
                    {a.monitoring && <p className="queue-evidence">{a.observations.at(-1)?.detail} · {incidentPersonName(a, a.assignee || a.owner)}</p>}
                  </div>
                  <span className="queue-state">
                    {a.status}
                    {a.assignee && " · " + incidentPersonName(a, a.assignee)}
                  </span>
                  <Button
                    variant={canClaim ? "primary" : "secondary"}
                    size="small"
                    disabled={busy}
                    trailingIcon={RiArrowRightSLine}
                    onClick={async () => {
                      if (!canClaim || (await send("claim", { id: a.id })))
                        detail();
                    }}
                  >
                    {canClaim ? "接手告警" : "查看方案"}
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        {notifyProject && (
          <div className="coverage-foot" role="status">
            <span>企微告警发送受阻 · 本次出口被拒绝（60020）</span>
            <Button variant="ghost" size="xs" trailingIcon={RiArrowRightSLine}
              onClick={() => go("station", { project: notifyProject.id, group: setupGroup })}>
              查看处理步骤
            </Button>
          </div>
        )}
      </section>
      <HostTrends key={project + "/" + (trendTarget ?? "")} snapshot={snapshot} project={project} trendTarget={trendTarget}
        coverage={<div className="coverage-stats" aria-label="监控范围">
          {totals.map(({ label, value, icon: Icon, view, group, sampleAt }) => (
            <Button
              key={label}
              variant="ghost"
              className="coverage-link"
              aria-label={label + " " + value}
              title={sampleAt ? "容器采样 " + dateTime(sampleAt) : undefined}
              onClick={() => go(view, { group })}
            >
              <Icon size={19} />
              <span>
                <small>{label}</small>
                <b>{value}</b>
              </span>
              <RiArrowRightSLine size={16} />
            </Button>
          ))}
        </div>}
        sourceStatus={interrupted.length ? <div className="monitor-source-note">
          <Status tone="warn">采集中断 {interrupted.length} 项</Status>
          {lastSample > 0 && <span>最后有效采样 {dateTime(lastSample)}</span>}
          <Button variant="ghost" size="xs" onClick={() => go("alerts", { group: "rules" })}>查看规则</Button>
        </div> : undefined}
        footer={<BillingShortcuts alerts={alerts} showAlerts={() => go("alerts", { group: billingSectionId })}
          precheck={pending ? <Button variant="ghost" size="small" trailingIcon={RiArrowRightLine}
            onClick={() => go("alerts", { group: "precheck" })}>待接入规则 <Counter>{pending}</Counter></Button> : undefined} />}
      />
    </div>
  );
}
