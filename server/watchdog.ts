import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Station, WatchCheck, WatchReport } from "../src/domain/model.ts";
import { checkPersonalWecom } from "./channels.ts";
import { readConfig } from "./config.ts";
import { personalWecomExpected, validWatchLimit, watchLimit } from "./watch-health.ts";

type Name = WatchCheck["name"];
type Sample = { at: number; reason: string; failed?: boolean; since?: number; confirmed?: boolean };
type Probe = () => Promise<Station["personalWecom"]>;
const interval = (limit: number) => Math.max(250, Math.min(15000, Math.floor(limit / 4)));

function nextCheck(name: Name, sample: Sample | undefined, prev: WatchCheck | undefined, now: number, limit: number): WatchCheck {
  const history = { detectedAt: prev?.detectedAt ?? 0, recoveredAt: prev?.recoveredAt ?? 0, fallback: prev?.fallback };
  if (!sample) {
    if (prev?.firstFailure) return prev;
    return { name, ...history, status: "待核验", at: prev?.at || 0, reason: "等待工作台返回本项的最新观测", firstFailure: 0 };
  }
  if (!sample.failed) return { name, ...history, at: sample.at, status: "正常", reason: sample.reason,
    firstFailure: 0, recoveredAt: prev?.status === "异常" ? now : history.recoveredAt };
  const firstFailure = Math.min(prev?.firstFailure || now, sample.since || sample.at);
  // 为下一轮检查预留一个轮询间隔。已经过期的调度心跳从最后一次跳动计时。
  const due = sample.confirmed || prev?.status === "异常" || now - firstFailure >= limit - interval(limit);
  return { name, ...history, at: sample.at, reason: sample.reason, firstFailure,
    status: due ? "异常" : "观察中", detectedAt: due && prev?.status !== "异常" ? now : history.detectedAt };
}

async function postFallback(url: string, item: WatchCheck) {
  try {
    const u = new URL(url);
    if (u.username || u.password || (u.protocol !== "https:" && !(u.protocol === "http:" && u.hostname === "127.0.0.1")))
      return "独立通知入口地址无效";
    const eventId = item.name + "/" + item.firstFailure;
    const res = await fetch(u, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(4000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event: "yunxun-watchdog", eventId, check: item.name,
        observedAt: item.detectedAt, issue: item.reason }),
    });
    return res.ok ? "独立通知入口已受理" : "独立通知入口未受理（HTTP " + res.status + "）";
  } catch { return "独立通知结果待核对"; }
}

export function currentWatch(record: WatchReport | null, now = Date.now()): WatchReport | null {
  if (!record) return null;
  const limit = watchLimit(record.limitMs);
  if (!Number.isFinite(record.at) || record.at > now || now - record.at >= Math.min(limit, 3 * interval(limit) + 5000))
    return { ...record, status: "失联", reason: "独立值守记录已过期，请检查本机值守进程" };
  return record;
}

async function readHealth(url: string) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(2200), redirect: "error" });
    const data = await res.json();
    if (data && typeof data.active === "boolean" && (res.ok || res.status === 503)) return { ...data, active: res.ok && data.active };
  } catch { /* 此故障本身就是一次观测 */ }
  return null;
}

export async function checkWatch(base: string, url: string, override?: number, fallback?: string, probe?: Probe) {
  const path = resolve(base, "watchdog.json");
  let prev: Partial<WatchReport> = {};
  try { prev = JSON.parse(await readFile(path, "utf8")); }
  catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
  const [health, independentPersonal] = await Promise.all([readHealth(url), probe?.()]);
  const now = Date.now();
  const personal = independentPersonal ?? (process.env.OPS_WECOM_BOT_ID && process.env.OPS_WECOM_BOT_SECRET &&
    health?.personalChannel && health.personalChannel !== "unused" ? {
      at: now, ready: health.personalChannel === "ready", providerCode: undefined,
      detail: health.personalChannel === "ready" ? "本人企微机器人长连接已认证" : "请核对机器人长连接和接收成员账号",
    } : undefined);
  const limitMs = watchLimit(override ?? (validWatchLimit(health?.watchLimitMs) ? health.watchLimitMs : prev.limitMs));
  const samples: Partial<Record<Name, Sample>> = {};
  const worker = health?.worker;
  const validWorker = Number.isSafeInteger(worker) && worker > 0 && worker <= now;
  if (!health) samples["调度心跳"] = { at: now, reason: "工作台健康入口不可达", failed: true };
  else if (!validWorker || !health.active || now - worker >= limitMs - interval(limitMs))
    samples["调度心跳"] = { at: now, reason: validWorker ? "本地调度心跳超时" : "后台未返回有效的调度心跳",
      failed: true, since: validWorker ? worker : now };
  else samples["调度心跳"] = { at: now, reason: "后台调度持续更新" };
  const deliveryIssue = health?.deliveryIssue ?? health?.channelIssue;
  if (typeof deliveryIssue === "boolean") samples["告警投递"] = { at: now, failed: deliveryIssue,
    reason: deliveryIssue ? "活动告警存在失败、结果待核对或超时的通知" : "活动告警未发现投递积压或失败" };
  if (personal) samples["本人企微"] = { at: personal.at, failed: !personal.ready,
    confirmed: !!personal.providerCode, reason: personal.detail };
  const names: Name[] = ["调度心跳", "告警投递"];
  const hosts = health?.hosts;
  if (hosts?.expected > 0 || hosts?.issue) {
    const counts = [hosts.waiting ? hosts.waiting + " 台等待解锁" : "",
      hosts.missing ? hosts.missing + " 台缺少新主机读数" : "",
      hosts.partialDocker ? hosts.partialDocker + " 台缺少本轮 Docker 清单" : ""].filter(Boolean);
    samples["主机采集"] = { at: now, failed: !!hosts.issue || hosts.current !== hosts.expected, since: hosts.since,
      reason: hosts.issue || (counts.length ? counts.join("、") + (hosts.waiting ? "。请到「项目资源 → ECS 主机 → 重新连接主机」完成一次解锁。" : "，请在项目资源的 ECS 主机详情核对连接。") :
        hosts.current + " 台主机已按期取得指标和 Docker 清单") };
    names.push("主机采集");
  } else if (!health && prev.checks?.some((c) => c.name === "主机采集")) names.push("主机采集");
  if (personal) names.push("本人企微");
  const previous = (name: Name): WatchCheck | undefined => {
    if (prev.checks) return prev.checks.find((c) => c.name === name);
    // 旧版只留一项聚合故障，沿用它已有的告警回执。
    if (!prev.firstFailure || !prev.reason || !prev.at || (prev.status !== "异常" && prev.status !== "观察中")) return;
    const oldName = /通知/.test(prev.reason) ? "告警投递" : "调度心跳";
    if (name === oldName) return { name, at: prev.at, status: prev.status, reason: prev.reason,
      firstFailure: prev.firstFailure, detectedAt: prev.detectedAt || 0, recoveredAt: prev.recoveredAt || 0, fallback: prev.fallback };
  };
  const checks = names.map((name) => nextCheck(name, samples[name], previous(name), now, limitMs));
  const errors = checks.filter((c) => c.status === "异常" || c.status === "观察中");
  const unknown = checks.some((c) => c.status === "待核验");
  const status = errors.some((c) => c.status === "异常") ? "异常" : errors.length || unknown ? "观察中" : "正常";
  const detected = checks.filter((c) => c.status === "异常" && previous(c.name)?.status !== "异常");
  for (const c of detected) c.fallback = fallback ? "独立通知结果待核对" : "已写入独立值守记录";
  const result: WatchReport = {
    at: now, status, checks, limitMs, fallbackConfigured: !!fallback,
    firstFailure: errors.length ? Math.min(...errors.map((c) => c.firstFailure)) : 0,
    detectedAt: Math.max(prev.detectedAt || 0, ...checks.map((c) => c.detectedAt)),
    recoveredAt: status === "正常" && prev.status === "异常" ? now : prev.recoveredAt || 0,
    reason: errors.map((c) => c.name + " · " + c.reason).join("；") || (unknown ? "部分检查等待核验" : "本次检查通过"),
    fallback: detected.at(-1)?.fallback || prev.fallback || "尚无告警",
    episodes: prev.episodes ?? [],
  };
  await mkdir(base, { recursive: true, mode: 0o700 });
  const persist = async () => {
    const episodes = result.episodes!;
    for (const c of checks) {
      if (!c.detectedAt) continue;
      const item = episodes.find((e) => e.name === c.name && e.detectedAt === c.detectedAt);
      if (c.status === "异常") {
        if (item) item.fallback = c.fallback;
        else episodes.push({ name: c.name, firstFailure: c.firstFailure, detectedAt: c.detectedAt,
          recoveredAt: 0, reason: c.reason, fallback: c.fallback });
      } else if (item && c.recoveredAt >= c.detectedAt) item.recoveredAt = c.recoveredAt;
    }
    // 长时间未恢复的故障保留，已恢复的历史按最近发现时间保留 64 条。
    const closed = episodes.filter((e) => e.recoveredAt).slice(-64);
    result.episodes = episodes.filter((e) => !e.recoveredAt || closed.includes(e));
    const tmp = path + "." + randomUUID();
    await writeFile(tmp, JSON.stringify(result), { mode: 0o600 });
    await rename(tmp, path);
  };
  // 发出之前持久化发现记录。若发送后进程中断，保留待核对，重启不会重复投递。
  await persist();
  if (fallback && detected.length) {
    for (const c of detected) c.fallback = await postFallback(fallback, c);
    result.fallback = detected.at(-1)!.fallback!;
    await persist();
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const base = resolve(process.env.OPS_STATE_DIR ?? ".local");
  const url = process.env.OPS_WATCH_URL || "http://127.0.0.1:" + (process.env.OPS_PORT || "4319") + "/health";
  let limit = watchLimit(), cached: Station["personalWecom"];
  let config;
  try { config = readConfig(); } catch { console.error("接入配置无效，继续独立监测工作台健康入口"); }
  const personal = config && personalWecomExpected(config) && !(process.env.OPS_WECOM_BOT_ID && process.env.OPS_WECOM_BOT_SECRET) ? config : undefined;
  const probe: Probe | undefined = personal ? async () => {
    const now = Date.now();
    if (!cached || now < cached.at || now - cached.at >= Math.min(60000, limit / 2)) {
      const budget = AbortSignal.timeout(Math.min(4500, Math.max(500, Math.floor(limit / 4))));
      cached = await checkPersonalWecom(personal, (url, options) =>
        fetch(url, { ...options, signal: options?.signal ? AbortSignal.any([budget, options.signal]) : budget }));
    }
    return cached;
  } : undefined;
  const poll = async () => {
    const started = Date.now();
    try {
      const result = await checkWatch(base, url, undefined, process.env.OPS_WATCH_WEBHOOK, probe);
      limit = result.limitMs!;
    } catch { console.error("独立检查未完成"); }
    setTimeout(poll, Math.max(100, interval(limit) - (Date.now() - started)));
  };
  void poll();
}
