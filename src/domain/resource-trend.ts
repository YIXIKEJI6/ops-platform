import type { CloudSample } from "./model.ts";
import { displayReading } from "./monitoring.ts";

type TimedSample = CloudSample & { maxGap: number };

const trendPercent = new Intl.NumberFormat("zh-CN", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function displayTrendReading(value: number, unit: string) {
  return unit === "%" ? trendPercent.format(value) + "%" : displayReading(value, unit);
}

/** Select an observed point, leaving long gaps and unobserved ends without a reading. */
export function trendReadingAt<T extends { at: number }>(points: T[], at: number, gap: number, snap: number): T | undefined {
  let low = 0, high = points.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (points[middle].at < at) low = middle + 1;
    else high = middle;
  }
  const before = points[low - 1], after = points[low];
  const nearest = !before ? after : !after || at - before.at < after.at - at ? before : after;
  if (nearest && (Math.abs(nearest.at - at) <= snap || before && after && after.at - before.at <= gap))
    return nearest;
}

/** Sources without a declared schedule need repeated intervals before a line can be drawn. */
export function observedTrendWindow(samples: CloudSample[]) {
  const intervals = samples
    .slice(1)
    .map((p, i) => p.at - samples[i].at)
    .filter((ms) => ms > 0);
  if (intervals.length < 2) return 0;
  intervals.sort((a, b) => a - b);
  return Math.max(
    90000,
    intervals[Math.floor((intervals.length - 1) / 2)] * 1.5,
  );
}

/** Keep both sides of every gap when reducing points for the chart. */
export function trendPoints(samples: TimedSample[], limit = 68) {
  const points = samples.map((p, i) => {
    const previous = samples[i - 1];
    const breakBefore =
      !!previous && p.at - previous.at > Math.min(previous.maxGap, p.maxGap);
    return { ...p, breakBefore };
  });
  const boundary = (i: number) => {
    const a = points[i - 1],
      b = points[i];
    return (
      !a ||
      !b ||
      b.breakBefore ||
      (a.cpu === undefined) !== (b.cpu === undefined) ||
      (a.mem === undefined) !== (b.mem === undefined)
    );
  };
  const stride = Math.max(1, Math.ceil(points.length / limit));
  return points.filter(
    (_, i) => i % stride === 0 || boundary(i) || boundary(i + 1),
  );
}
