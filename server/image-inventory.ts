import { storeOutcome, type ScheduleClaim } from "./operation-schedule.ts";
import { randomUUID } from "node:crypto";
import type { LiveConfig } from "./config.ts";
import type { openStore } from "./db.ts";
import type { Resource } from "../src/domain/model.ts";
import { validEndpoint } from "./operations.ts";
import type { ReadControl } from "./local-task.ts";
export type ImageHost = {
  project: string;
  id: string;
  endpoint: string;
  tokenEnv: string;
  minutes: number;
  retainMinutes: number;
};
export const validImageHost = (h: ImageHost, c: LiveConfig) =>
  c.projects.some((p) => p.id === h.project) &&
  /^[\w.-]{1,80}$/.test(h.id) &&
  validEndpoint(h.endpoint) &&
  /^OPS_ADAPTER_[A-Z0-9_]+$/.test(h.tokenEnv) &&
  Number.isInteger(h.minutes) &&
  h.minutes > 0 &&
  Number.isSafeInteger(h.retainMinutes) &&
  h.retainMinutes >= 0;
const active = new Set<string>();
export async function discoverImages(
  store: ReturnType<typeof openStore>,
  c: LiveConfig,
  h: ImageHost,
  ctl?: ReadControl,
  claim?: ScheduleClaim,
) {
  const prefix = "discovered/" + h.project + "/" + h.id + "/",
    now = Date.now();
  if (active.has(prefix)) return;
  active.add(prefix);
  let valid = false;
  const fresh: Resource[] = [];
  try {
    const token = process.env[h.tokenEnv];
    if (!token || token.length < 24) throw Error();
    const resp = await fetch(h.endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        project: h.project,
        resource: h.id,
        operation: "inspect",
        version: 1,
      }),
      signal: ctl
        ? AbortSignal.any([ctl.signal, AbortSignal.timeout(12000)])
        : AbortSignal.timeout(12000),
    });
    if (!resp.ok) throw Error();
    const f = await resp.json();
    if (
      f.project !== h.project ||
      f.resource !== h.id ||
      f.complete !== true ||
      !Number.isSafeInteger(f.observedAt) ||
      Math.abs(Date.now() - f.observedAt) > 60000 ||
      !Array.isArray(f.items) ||
      f.items.length > 10000
    )
      throw Error();
    const owner = c.projects.find((p) => p.id === h.project)!.owner,
      old = store.load("live");
    for (const i of f.items) {
      if (
        !/^[a-f0-9]{64}$/.test(i.digest) ||
        !Array.isArray(i.tags) ||
        !i.tags.length ||
        i.tags.some((t: unknown) => typeof t !== "string" || t.length > 250)
      )
        throw Error();
      const id = prefix + i.digest,
        prior = old.resources.find((r) => r.id === id);
      const count = (v: unknown) =>
        typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
      const known = count(i.running) && count(i.deployments),
        used = known && i.running + i.deployments > 0;
      const released =
        count(i.releasedAt) && i.releasedAt > 0 && i.releasedAt <= now
          ? i.releasedAt
          : null;
      const protectedUntil =
        released === null ? null : released + h.retainMinutes * 60000;
      const status = used
        ? "在用保护"
        : !known || protectedUntil === null
          ? "引用待核对"
          : protectedUntil > now
            ? "回滚保护中"
            : "可清理";
      fresh.push({
        id,
        module: "images",
        group: "镜像清单",
        project: h.project,
        owner,
        code: i.digest,
        name: i.tags.join("、"),
        status,
        tone: used ? "info" : status === "可清理" ? "good" : "warn",
        time: now,
        checks: {
          image: {
            running: count(i.running) ? i.running : null,
            deployments: count(i.deployments) ? i.deployments : null,
            protectedUntil,
            bytes: count(i.uniqueBytes) ? i.uniqueBytes : null,
            scanOk: true,
          },
        },
        fields: [
          ["主机", h.id],
          [
            "关联服务",
            Array.isArray(i.services) &&
            i.services.every((v: unknown) => typeof v === "string") &&
            i.services.length
              ? i.services.join("、")
              : "待核查",
          ],
          [
            "首次发现",
            prior?.fields.find(([k]) => k === "首次发现")?.[1] ??
              new Date(now).toISOString(),
          ],
          ["最近成功读取", new Date(now).toISOString()],
          [
            "容器 / 部署引用",
            String(i.running ?? "待核实") +
              " / " +
              String(i.deployments ?? "待核实"),
          ],
          ["预计释放", count(i.uniqueBytes) ? i.uniqueBytes + " B" : "待核实"],
        ],
      });
    }
    if (new Set(fresh.map((i) => i.id)).size !== fresh.length) throw Error();
    valid = true;
  } catch {
    ctl?.signal.throwIfAborted();
    /* 保留上一次成功读取，并明确标出本次未知 */
  } finally {
    active.delete(prefix);
  }
  store.change("live", (s) => {
    ctl?.check(s);
    const hostId = "image-scan/" + h.project + "/" + h.id,
      prior = s.resources.find((r) => r.id === hostId);
    const coverage: Resource = {
      id: hostId,
      module: "images",
      group: "主机扫描",
      project: h.project,
      code: h.id,
      name: h.id,
      owner: c.projects.find((p) => p.id === h.project)!.owner,
      time: now,
      status: valid ? "扫描完成" : "扫描失败",
      tone: valid ? "good" : "warn",
      fields: [
        ["主机", h.id],
        ["扫描周期", h.minutes + " 分钟"],
        [
          "最近成功读取",
          valid
            ? new Date(now).toISOString()
            : prior?.fields.find(([k]) => k === "最近成功读取")?.[1] || "暂无",
        ],
        [
          "本次覆盖",
          valid
            ? fresh.length + " 个镜像摘要"
            : "未取得完整清单，引用状态待核查",
        ],
      ],
    };
    if (prior) Object.assign(prior, coverage);
    else s.resources.push(coverage);
    if (valid) {
      for (const r of s.resources.filter(
        (r) => r.id.startsWith(prefix) && !fresh.some((n) => n.id === r.id),
      )) {
        r.status = "本次未发现";
        r.tone = "muted";
        r.time = now;
        if (r.checks?.image) r.checks.image.scanOk = false;
      }
      for (const r of fresh) {
        const old = s.resources.find((x) => x.id === r.id);
        if (old) Object.assign(old, r);
        else s.resources.push(r);
      }
    } else
      for (const r of s.resources.filter((r) => r.id.startsWith(prefix))) {
        r.status = "扫描失败 · 待核查";
        if (r.checks?.image?.scanOk) {
          const last = r.fields
            .filter(([k]) => ["容器 / 部署引用", "预计释放"].includes(k))
            .map(([k, v]) => ["上次成功 · " + k, v] as [string, string]);
          r.fields = [
            ...r.fields.filter(([k]) => !k.startsWith("上次成功 · ")),
            ...last,
          ];
        }
        r.fields = r.fields
          .filter(([k]) => k !== "本次扫描")
          .map(([k, v]) => [
            k,
            ["容器 / 部署引用", "预计释放"].includes(k) ? "待核实" : v,
          ]);
        r.fields.push(["本次扫描", "主机采集失败，当前引用与空间估算未知"]);
        r.tone = "warn";
        r.time = now;
        if (r.checks?.image) r.checks.image.scanOk = false;
      }
    const result = valid ? "成功" : "失败",
      detail = valid
        ? "确认 " + fresh.length + " 个镜像摘要"
        : "本次清单未知，保留上次成功观测";
    if (claim) storeOutcome(s, claim, result, detail);
    else
      s.runs.unshift({
        id: "IMG-" + randomUUID(),
        project: h.project,
        target: h.id,
        name: "Docker 镜像发现",
        planned: now,
        at: Date.now(),
        result,
        detail,
      });
    s.runs = s.runs.slice(0, 600);
  });
  return valid
    ? "已核对 " + fresh.length + " 个镜像"
    : "本次扫描未取得有效证据";
}
