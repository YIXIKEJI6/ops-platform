"use client";
import { useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { RiExternalLinkLine, RiPulseLine } from "@remixicon/react";
import { ListRefresh } from "./list-refresh";
import { ButtonLink } from "@/components/base/buttons/button";
import { hostMemoryCapacity, isManagedHost, managedHostId, managedHosts, sshSampleGap } from "@/domain/host-observation";
import type { Resource, Snapshot } from "@/domain/model";
import { compare, displayReading, hostKey, monitorCloudFreshness, monitorEnabled, type ChartMonitorMetric, type MonitorPoint, type MonitorRuleView } from "@/domain/monitoring";
import { displayTrendReading, trendReadingAt } from "@/domain/resource-trend";
import { Trend } from "./trend";
import { SelectControl, Segments } from "./pieces";
import { dateTime, time } from "./catalog";

export const trendSectionId = "resource-trends";
const chartLabels = { cpu: "CPU 使用率", memory: "可用内存", disk: "系统盘使用率", memoryCapacity: "可用内存容量" } as const;

function Chart({ metric, label, unit, points, gap, since, until, rule, target }: {
  metric: ChartMonitorMetric;
  label: string;
  unit: string;
  points: MonitorPoint[];
  gap: number;
  since: number;
  until: number;
  rule?: MonitorRuleView;
  target: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(340);
  const [cursor, setCursor] = useState<{ at: number; keyboard?: boolean }>();
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const resize = new ResizeObserver(([entry]) => setWidth(Math.max(150, Math.round(entry.contentRect.width))));
    resize.observe(element);
    return () => resize.disconnect();
  }, []);

  const latest = points.at(-1)!;
  const threshold = rule && monitorEnabled(rule) && rule.preflight.state === "ready" && rule.unit === unit ? rule.threshold : undefined;
  const over = threshold !== undefined && compare(latest.value, rule!.comparison, threshold);
  const height = 136, left = 44, right = 9, top = 11, bottom = 25;
  const plotWidth = width - left - right;
  const duration = until - since;
  const { x, y, max, path, markers, gaps } = useMemo(() => {
    const peak = Math.max(1, threshold ?? 0, ...points.map((p) => p.value));
    const max = unit === "%" ? Math.max(100, Math.ceil(peak / 10) * 10) : 2 ** Math.ceil(Math.log2(peak));
    const x = (at: number) => left + plotWidth * (at - since) / duration;
    const y = (v: number) => top + (height - top - bottom) * (1 - v / max);
    const gaps: { from: number; to: number }[] = [];
    const path = points.map((point, index) => {
      const before = points[index - 1];
      const missing = before && point.at - before.at > gap;
      if (missing) gaps.push({ from: before.at, to: point.at });
      const start = !before || missing;
      return (start ? "M" : "L") + x(point.at).toFixed(2) + "," + y(point.value).toFixed(2);
    }).join(" ");
    const markers = points.filter((point, i) => i === points.length - 1 ||
      (i === 0 || point.at - points[i - 1].at > gap) && points[i + 1].at - point.at > gap);
    return { x, y, max, path, markers, gaps };
  }, [points, threshold, unit, plotWidth, since, duration, gap]);

  const at = cursor && cursor.at >= since && cursor.at <= until ? cursor.at : undefined;
  const point = at === undefined ? undefined : trendReadingAt(points, at, gap, Math.min(gap / 2, 5 * duration / plotWidth));
  const cursorX = x(point?.at ?? at ?? since);
  const markY = point ? y(point.value) : 86;
  const tooltipWidth = Math.min(185, width);
  const tooltipLeft = cursorX + 10 + tooltipWidth <= width
    ? cursorX + 10 : Math.max(0, cursorX - tooltipWidth - 10);
  const reading = point ? displayTrendReading(point.value, unit) : "无有效采样";
  const move = (event: PointerEvent<SVGSVGElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const position = (event.clientX - bounds.left) / bounds.width * width;
    const vertical = (event.clientY - bounds.top) / bounds.height * height;
    setCursor(position < left || position > width - right || vertical < top || vertical > height - bottom
      ? undefined : { at: since + (position - left) / plotWidth * duration });
  };

  return (
    <section className="monitor-chart" id={trendSectionId + "-" + metric} tabIndex={-1} aria-label={label}>
      <div className="panel-head">
        <div>
          <h3>{label}</h3>
          {threshold !== undefined && <small className="monitor-legend">
            <i />{rule!.level}阈值 {displayReading(threshold, unit)}
          </small>}
          {!!gaps.length && <small className="monitor-gap-note">{gaps.length} 段缺采</small>}
        </div>
        <strong className={over ? "monitor-number amber" : "monitor-number"} title={dateTime(latest.at, true)}>
          {displayTrendReading(latest.value, unit)}
        </strong>
      </div>
      <div className="monitor-chart-body">
        <div className="monitor-plot" ref={ref} tabIndex={0} role="group"
          aria-label={label + "趋势，使用左右方向键查看采样"}
          onBlur={() => setCursor(undefined)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setCursor(undefined);
              return;
            }
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            event.preventDefault();
            const index = point ? points.indexOf(point) : points.length;
            const next = Math.max(0, Math.min(points.length - 1, index + (event.key === "ArrowLeft" ? -1 : 1)));
            setCursor({ at: points[next].at, keyboard: true });
          }}>
          <svg viewBox={"0 0 " + width + " " + height} role="img" aria-label={label + "历史读数，单位 " + unit}
            onPointerMove={(event) => { if (event.pointerType !== "touch") move(event); }}
            onPointerUp={(event) => { if (event.pointerType === "touch") move(event); }}
            onPointerLeave={(event) => { if (event.pointerType !== "touch") setCursor(undefined); }}>
            {gaps.map(({ from, to }) => <rect key={from} className="monitor-chart-gap" aria-hidden
              x={x(from)} y={top} width={x(to) - x(from)} height={y(0) - top} />)}
            {[0, max / 2, max].map((tick) => (
              <g key={tick}>
                <line className="monitor-chart-gridline" x1={left} x2={width - right} y1={y(tick)} y2={y(tick)} />
                <text className="monitor-chart-axis" x={left - 6} y={y(tick) + 3} textAnchor="end">
                  {tick}{unit === "%" ? "%" : ""}
                </text>
              </g>
            ))}
            {threshold !== undefined && <line className="monitor-chart-limit" x1={left} x2={width - right} y1={y(threshold)} y2={y(threshold)} />}
            <path className="monitor-chart-series" d={path} fill="none" />
            {markers.map((p) => (
              <circle key={p.at} className={p === latest && over ? "monitor-chart-hot" : "monitor-chart-mark"}
                cx={x(p.at)} cy={y(p.value)} r={3} />
            ))}
            {[0, 0.5, 1].map((tick) => (
              <text className="monitor-chart-axis" key={tick} x={x(since + duration * tick)}
                y={height - 7} textAnchor={tick === 0 ? "start" : tick === 1 ? "end" : "middle"}>
                {time(since + duration * tick)}
              </text>
            ))}
            {at !== undefined && <g aria-hidden pointerEvents="none">
              <line className="monitor-chart-cursor" x1={cursorX} x2={cursorX} y1={top} y2={y(0)} />
              {point && <circle className="monitor-chart-focus" cx={cursorX} cy={markY} r={4.5} />}
            </g>}
          </svg>
          {at !== undefined && (
            <div className="monitor-chart-tooltip" role="tooltip" style={{ width: tooltipWidth, left: tooltipLeft, top: Math.max(0, markY - 84) }}>
              <time>{dateTime(point?.at ?? at, true)}</time>
              <div><span>{label}</span><b>{reading}</b></div>
              <small>{target}</small>
            </div>
          )}
          <span className="sr-only" aria-live="polite">
            {cursor?.keyboard && at !== undefined ? dateTime(point?.at ?? at, true) + " " + label + " " + reading + " " + target : ""}
          </span>
        </div>
      </div>
    </section>
  );
}

function hostPoints(host: Resource, metric: keyof typeof chartLabels, source?: string) {
  if (metric === "memoryCapacity") return hostMemoryCapacity(host);
  const ssh = host.sshSnapshot?.samples;
  const cloud = host.cloudSamples;
  const useSsh = metric === "disk" || !!ssh?.length && (source?.includes("SSH") ||
    source !== "阿里云云监控" && (ssh.at(-1)?.at ?? 0) >= (cloud?.at(-1)?.at ?? 0));
  const points = (useSsh ? ssh : cloud)?.flatMap((p) => {
    const value = metric === "memory" ? p.mem === undefined ? undefined : 100 - p.mem :
      metric === "disk" ? "disk" in p ? p.disk : undefined : p.cpu;
    return typeof value === "number" && Number.isFinite(value) ? [{ at: p.at, value }] : [];
  }) ?? [];
  const gap = useSsh ? sshSampleGap(host.sshMonitor?.seconds) : 90_000;
  return { points, gap, fresh: useSsh ? 2 * gap : monitorCloudFreshness };
}

export function HostTrends({ snapshot, project, trendTarget, coverage, footer, sourceStatus }: {
  snapshot: Snapshot;
  project: string;
  trendTarget?: string;
  coverage: ReactNode;
  footer: ReactNode;
  sourceStatus?: ReactNode;
}) {
  const [selected, setSelected] = useState("");
  const [period, setPeriod] = useState("2 小时");
  const { data, monitoring } = snapshot;
  const scopedHosts = data.resources.filter(r => isManagedHost(r) && (!project || r.project === project));
  const target = scopedHosts.find(r => r.code === trendTarget);
  const targetId = target && managedHostId(target);
  const hosts = managedHosts(scopedHosts).map(r => target && managedHostId(r) === targetId ? target : r);
  const host = hosts.find(r => managedHostId(r) === selected) ?? target ?? hosts[0];
  const until = Date.now(), since = until - (period === "2 小时" ? 2 : period === "6 小时" ? 6 : 24) * 3600000;
  const rules = monitoring?.rules.filter((r) => r.project === host?.project && r.target === host?.code && r.removedAt === undefined) ?? [];
  const getRule = (metric: MonitorRuleView["metric"]) =>
    rules.find((r) => r.metric === metric && r.enabled && r.version !== "default") ??
    rules.find((r) => r.metric === metric && r.enabled) ?? rules.find((r) => r.metric === metric);
  const inbound = host ? monitoring?.inbound[hostKey(host.project, host.code)] ?? [] : [];
  const inboundRule = getRule("inbound");
  const inboundLimit = inbound.at(-1)?.limit ?? 0;
  const withLimit = inboundRule?.unit !== "Mbps" && Number.isFinite(inboundLimit) && inboundLimit > 0;
  const inboundSeries = withLimit
    ? inbound.flatMap((p) => p.limit && p.limit > 0 ? [{ at: p.at, value: p.value / p.limit * 100 }] : [])
    : inbound;
  const series = host ? [
    ...Object.entries(chartLabels).flatMap(([name, label]) => {
      const metric = name as keyof typeof chartLabels;
      const rule = getRule(metric);
      if (metric === "memoryCapacity" && !rule) return [];
      return [{ metric, label, unit: metric === "memoryCapacity" ? "GB" : "%", rule, ...hostPoints(host, metric, rule?.source) }];
    }),
    { metric: "inbound" as const, label: "公网入方向带宽", unit: withLimit ? "%" : "Mbps",
      points: inboundSeries, gap: 90_000, fresh: monitorCloudFreshness, rule: inboundRule },
  ].flatMap((chart) => {
    const points = chart.points.filter((p) => p.at >= since && p.at <= until && Number.isFinite(p.value));
    const newest = points.at(-1);
    return newest && until - newest.at <= chart.fresh ? [{ ...chart, points, newest: newest.at }] : [];
  }) : [];
  const latestAt = Math.max(0, ...series.map((chart) => chart.newest));
  const fallback = !host && Object.entries(data.series).some(([id, samples]) =>
    (!project || id === project) && samples.some((point) => point.at >= until - 86400000 && point.at <= until &&
      (Number.isFinite(point.cpu) || Number.isFinite(point.mem))));
  return (
    <section className="panel monitor-trends" id={trendSectionId} tabIndex={-1} aria-label="资源监控">
      <div className="panel-head monitor-trend-toolbar">
        <div>
          <div className="panel-heading"><RiPulseLine size={18} /><h2>资源监控</h2><ListRefresh label="资源监控"/></div>
          {latestAt > 0 && <small className="monitor-sampling muted">
            最近采样 {dateTime(latestAt)}{(host?.sshMonitor?.seconds ?? host?.sshInventory?.seconds) ? " · 每 " + (host?.sshMonitor?.seconds ?? host?.sshInventory?.seconds) + " 秒采集" : ""}
          </small>}
        </div>
        <div className="tools">
          {host && <><SelectControl label="选择主机" value={managedHostId(host)} onChange={setSelected}
            options={hosts.map(r => ({ value: managedHostId(r), label: r.name }))} />
            {!!series.length && <Segments label="趋势时间范围" items={["2 小时", "6 小时", "24 小时"]} value={period} onChange={setPeriod} />}</>}
          {monitoring?.grafana && <ButtonLink href={monitoring.grafana} variant="secondary" size="small" target="_blank"
            rel="noopener noreferrer" trailingIcon={RiExternalLinkLine}>在 Grafana 中查看</ButtonLink>}
        </div>
      </div>
      {coverage}
      {sourceStatus}
      {host && !!series.length && <div className="monitor-chart-grid" data-count={series.length}>
        {series.map((chart) => (
          <Chart key={host.id + "/" + period + "/" + chart.metric + "/" + chart.unit} {...chart} target={host.name} since={since} until={until} />
        ))}
      </div>}
      {fallback && <Trend data={data} project={project} />}
      {footer}
    </section>
  );
}
