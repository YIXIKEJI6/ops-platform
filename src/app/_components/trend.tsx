"use client";
import { useEffect, useId, useMemo, useRef, useState, type PointerEvent } from "react";
import { RiPulseLine as Activity } from "@remixicon/react";
import type { CloudMetric, CloudSample, Workspace } from "@/domain/model";
import { displayTrendReading, observedTrendWindow, trendPoints } from "@/domain/resource-trend";
import { dateTime, time } from "./catalog";
import { EmptyState, Segments } from "./pieces";

export function Trend({ data, project }: { data: Workspace; project: string }) {
  const [period, setPeriod] = useState("24 小时"),
    [hover, setHover] = useState<{ index: number } | { gapAt: number }>();
  const uid = useId().replaceAll(":", ""),
    duration = period === "6 小时" ? 6 : period === "7 天" ? 168 : 24;
  const points = useMemo(() => {
    const start = Date.now() - duration * 3600000;
    const samples = new Map<
      number,
      { cpu: number; mem: number; cpuN: number; memN: number; maxGap: number }
    >();
    const seen = new Map<string, Set<number>>();
    const add = (p: CloudSample, at: number, maxGap: number) => {
      if (!Number.isFinite(at) || p.at < start) return;
      const bin = samples.get(at) ?? {
        cpu: 0,
        mem: 0,
        cpuN: 0,
        memN: 0,
        maxGap,
      };
      bin.maxGap = Math.min(bin.maxGap, maxGap);
      if (typeof p.cpu === "number" && Number.isFinite(p.cpu)) {
        bin.cpu += p.cpu;
        bin.cpuN++;
      }
      if (typeof p.mem === "number" && Number.isFinite(p.mem)) {
        bin.mem += p.mem;
        bin.memN++;
      }
      if (bin.cpuN || bin.memN) samples.set(at, bin);
    };
    for (const host of data.resources) {
      if (
        (!host.cloudSamples?.length && !host.sshSnapshot) ||
        (project && host.project !== project)
      )
        continue;
      const minutes = seen.get(host.project) ?? new Set<number>();
      const cloudMinutes = new Set<number>();
      for (const p of host.cloudSamples ?? []) {
        const at = Math.floor(p.at / 60000) * 60000;
        minutes.add(at);
        cloudMinutes.add(at);
        add(p, at, 3 * 60000);
      }
      for (const p of host.sshSnapshot?.samples ?? []) {
        const minute = Math.floor(p.at / 60000) * 60000;
        if (!cloudMinutes.has(minute))
          add(
            p,
            p.at,
            host.sshMonitor ? (host.sshMonitor.seconds + 45) * 1000 : 2500,
          );
        minutes.add(minute);
      }
      seen.set(host.project, minutes);
    }
    for (const [id, series] of Object.entries(data.series)) {
      if (project && id !== project) continue;
      const window = observedTrendWindow(series);
      for (const p of series) {
        const at = Math.floor(p.at / 60000) * 60000;
        if (!seen.get(id)?.has(at)) add(p, at, window);
      }
    }
    const times = [...samples.keys()].sort((a, b) => a - b);
    if (!times.length) return [];
    const base = times.map((at) => {
      const bin = samples.get(at)!;
      return {
        at,
        maxGap: bin.maxGap,
        cpu: bin.cpuN ? bin.cpu / bin.cpuN : undefined,
        mem: bin.memN ? bin.mem / bin.memN : undefined,
      };
    });
    return trendPoints(base);
  }, [data.series, data.resources, project, duration]);
  const chart = useRef<HTMLDivElement>(null),
    [size, setSize] = useState({ width: 620, height: 158 });
  useEffect(() => {
    const el = chart.current;
    if (!el) return;
    const resize = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0)
        setSize({ width: Math.round(width), height: Math.round(height) });
    });
    resize.observe(el);
    return () => resize.disconnect();
  }, [points.length > 0]);
  const W = size.width,
    H = size.height,
    left = 38,
    right = 12,
    top = 10,
    bottom = 22,
    plotW = W - left - right,
    plotH = H - top - bottom;
  const first = points[0]?.at ?? 0,
    span = Math.max(1, (points.at(-1)?.at ?? first) - first);
  const x = (i: number) => left + ((points[i].at - first) * plotW) / span,
    y = (n: number) => top + ((100 - n) * plotH) / 100;
  function paths(key: CloudMetric) {
    const segments: {
      line: string;
      start: number;
      end: number;
      first: number;
      last: number;
    }[] = [];
    let previous = -2;
    points.forEach((p, i) => {
      const value = p[key];
      if (value === undefined) return;
      const coords = x(i).toFixed(2) + "," + y(value).toFixed(2);
      if (previous !== i - 1 || p.breakBefore)
        segments.push({
          line: "M" + coords,
          start: x(i),
          end: x(i),
          first: i,
          last: i,
        });
      else {
        segments[segments.length - 1].line += " L" + coords;
        segments[segments.length - 1].end = x(i);
        segments[segments.length - 1].last = i;
      }
      previous = i;
    });
    return {
      line: segments.map((s) => s.line).join(" "),
      isolated: segments.filter((s) => s.first === s.last).map((s) => s.first),
      fill: segments
        .map(
          (s) =>
            s.line +
            " L" +
            s.end +
            "," +
            y(0) +
            " L" +
            s.start +
            "," +
            y(0) +
            " Z",
        )
        .join(" "),
    };
  }
  const percent = (n?: number) =>
    n === undefined ? "无样本" : displayTrendReading(n, "%");
  const focus =
    hover && "index" in hover && points.length ? Math.min(hover.index, points.length - 1) : null;
  const gapAt = hover && "gapAt" in hover ? hover.gapAt : undefined;
  const active = focus === null ? points.at(-1) : points[focus];
  const scope = data.projects.find((item) => item.id === project)?.name ?? (project || "全部项目");
  const track = (event: PointerEvent<SVGSVGElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const pointer = (event.clientX - bounds.left) / bounds.width * W;
    if (pointer < left || pointer > W - right) {
      setHover(undefined);
      return;
    }
    const nearest = points.reduce(
      (best, _, index) => Math.abs(x(index) - pointer) < Math.abs(x(best) - pointer) ? index : best, 0,
    );
    const selectedAt = first + (pointer - left) * span / plotW;
    const after = points[nearest + Number(points[nearest].at < selectedAt)];
    if (after?.breakBefore && Math.abs(x(nearest) - pointer) > 5) setHover({ gapAt: selectedAt });
    else setHover({ index: nearest });
  };
  const tickUnit =
    span < 60000 ? 1000 : span >= 2 * 86400000 ? 86400000 : 60000;
  const tickCount =
    points.length <= 1
      ? points.length
      : Math.max(
          2,
          Math.min(
            5,
            Math.floor(plotW / 85) + 1,
            Math.floor(span / tickUnit) + 1,
          ),
        );
  const axes = Array.from({ length: tickCount }, (_, i) =>
    tickCount === 1 ? 0 : i / (tickCount - 1),
  );
  return (
    <section className="panel trend">
      <div className="panel-head">
        <div className="panel-heading">
          <Activity size={18} />
          <h2>资源使用趋势</h2>
        </div>
        <Segments
          label="趋势时间范围"
          items={["6 小时", "24 小时", "7 天"]}
          value={period}
          onChange={(v) => {
            setPeriod(v);
            setHover(undefined);
          }}
        />
      </div>
      {!points.length ? (
        <EmptyState
          title="暂无指标样本"
          detail="该数据源尚未提供 CPU 和内存观测。"
        />
      ) : (
        <>
          <div className="chart-legend">
            <span>
              <i className="line-key cpu" />
              CPU 使用率 <b>{percent(active?.cpu)}</b>
            </span>
            <span>
              <i className="line-key mem" />
              内存使用率 <b>{percent(active?.mem)}</b>
            </span>
            {points.some((p) => p.breakBefore) && (
              <small>空白时段缺少连续采样</small>
            )}
          </div>
          <div
            ref={chart}
            className="chart-wrap"
            tabIndex={0}
            role="group"
            aria-label="资源指标折线图，使用左右方向键查看采样点"
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault();
                setHover({
                  index: Math.max(
                    0,
                    Math.min(
                      points.length - 1,
                      (focus ?? points.length - 1) +
                        (e.key === "ArrowLeft" ? -1 : 1),
                    ),
                  ),
                });
              } else if (e.key === "Escape") setHover(undefined);
            }}
            onBlur={() => setHover(undefined)}
          >
            <svg
              viewBox={"0 0 " + W + " " + H}
              preserveAspectRatio="none"
              aria-label={"近" + period + "的平均使用率"}
              onPointerMove={(event) => { if (event.pointerType !== "touch") track(event); }}
              onPointerUp={(event) => { if (event.pointerType === "touch") track(event); }}
              onPointerLeave={(event) => { if (event.pointerType !== "touch") setHover(undefined); }}
            >
              <defs>
                {["cpu", "mem"].map((k) => (
                  <linearGradient
                    id={uid + k}
                    key={k}
                    x1="0"
                    y1="0"
                    x2="0"
                    y2="1"
                  >
                    <stop
                      offset="0%"
                      stopColor={"var(--" + k + ")"}
                      stopOpacity={k === "cpu" ? 0.18 : 0.12}
                    />
                    <stop
                      offset="100%"
                      stopColor={"var(--" + k + ")"}
                      stopOpacity="0"
                    />
                  </linearGradient>
                ))}
              </defs>
              {[0, 25, 50, 75, 100].map((t) => (
                <g key={t}>
                  <line
                    className="grid-line"
                    x1={left}
                    y1={y(t)}
                    x2={W - right}
                    y2={y(t)}
                    strokeDasharray="3 4"
                  />
                  <text
                    className="axis-label"
                    x={left - 9}
                    y={y(t) + 3}
                    textAnchor="end"
                  >
                    {t}%
                  </text>
                </g>
              ))}
              {(["mem", "cpu"] as const).map((k) => {
                const path = paths(k);
                return (
                  <g key={k}>
                    <path d={path.fill} fill={"url(#" + uid + k + ")"} />
                    <path
                      d={path.line}
                      fill="none"
                      stroke={"var(--" + k + ")"}
                      strokeWidth="2.3"
                      strokeLinejoin="round"
                      strokeLinecap="round"
                      vectorEffect="non-scaling-stroke"
                    />
                    {path.isolated.map((index) => (
                      <circle
                        key={index}
                        cx={x(index)}
                        cy={y(points[index][k]!)}
                        r={3}
                        fill={"var(--" + k + ")"}
                      />
                    ))}
                  </g>
                );
              })}
              {axes.map((fraction, i) => (
                <text
                  key={i}
                  x={left + plotW * fraction}
                  y={H - 3}
                  className="axis-label"
                  textAnchor={
                    i === 0 ? "start" : i === axes.length - 1 ? "end" : "middle"
                  }
                >
                  {span >= 2 * 86400000
                    ? new Date(first + fraction * span).toLocaleDateString(
                        "zh-CN",
                        {
                          month: "numeric",
                          day: "numeric",
                          timeZone: "Asia/Shanghai",
                        },
                      )
                    : time(first + fraction * span, span < 60000)}
                </text>
              ))}
              {focus !== null && (
                <g>
                  <line
                    x1={x(focus)}
                    y1={top}
                    x2={x(focus)}
                    y2={y(0)}
                    stroke="var(--sub)"
                    strokeDasharray="4 4"
                  />
                  {(["cpu", "mem"] as const).map(
                    (k) =>
                      points[focus][k] !== undefined && (
                        <circle
                          key={k}
                          cx={x(focus)}
                          cy={y(points[focus][k])}
                          r={3.8}
                          fill={"var(--" + k + ")"}
                          stroke="var(--surface)"
                          strokeWidth={2}
                        />
                      ),
                  )}
                </g>
              )}
            </svg>
            {(focus !== null || gapAt !== undefined) && (
              <small className="chart-readout" role="tooltip">
                {dateTime(gapAt ?? active!.at, true)} · {scope} · {gapAt !== undefined ? "无有效采样" :
                  "CPU 使用率 " + percent(active?.cpu) + " · 内存使用率 " + percent(active?.mem)}
              </small>
            )}
          </div>
        </>
      )}
    </section>
  );
}
