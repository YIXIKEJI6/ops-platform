import { randomUUID } from "node:crypto";
import type { openStore } from "./db.ts";
import type { LiveConfig } from "./config.ts";
import { inventoryReady, sampleInstances } from "./aliyun.ts";
import { confirmAccount } from "./cloud-cost.ts";
import { risk, reviewStoredRisk } from "./cloud-risk.ts";
import {
  getScope,
  riskKey,
  riskRoutes,
  scopeKey,
  syncRiskRecipients,
  type RiskRoute,
} from "./risk-scopes.ts";

type Store = ReturnType<typeof openStore>;
type Sample = Record<string, unknown>;
export async function pollRiskScopes(
  store: Store,
  c: LiveConfig,
  now = Date.now(),
) {
  const state = store.load("live"),
    groups = new Map<string, RiskRoute[]>();
  for (const r of riskRoutes(c)) {
    const key = scopeKey(r);
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  let account: Promise<void> | undefined;
  await Promise.all(
    [...groups].map(async ([key, rs]) => {
      const r = rs[0],
        p = getScope(state, c, r, now),
        old = state.riskClock?.[key];
      if (!p.enabled) return;
      const stale = rs.filter((x) => {
        const row = state.resources.find((z) => z.id === riskKey(x)),
          obs = row?.riskObservation;
        return (
          !!obs?.at &&
          row!.status !== "待核对" &&
          now > obs.at + p.settings.validSeconds! * 1000
        );
      });
      if (stale.length)
        store.change("live", (s) => {
          for (const route of stale) reviewStoredRisk(s, c, route, now);
        });
      if (old && old.version === p.revision && old.next > now) return;
      const claimed = store.change("live", (s) => {
        const latest = getScope(s, c, r, now),
          current = s.riskClock?.[key];
        if (
          !latest.enabled ||
          latest.revision !== p.revision ||
          (current?.version === p.revision && current.next > now)
        )
          return false;
        (s.riskClock ??= {})[key] = {
          at: now,
          next: now + p.settings.intervalSeconds! * 1000,
          version: p.revision,
        };
        return true;
      });
      if (!claimed) return;
      const samples = new Map<string, Sample>(),
        cfg = Array.isArray(c.riskScopes)
          ? c.riskScopes.find(
              (x) => x.project === r.project && x.target === r.target,
            )
          : undefined;
      let failure = false;
      try {
        if (cfg?.source) {
          const token = process.env[cfg.source.tokenEnv];
          if (!token || token.length < 24) throw Error();
          const res = await fetch(cfg.source.endpoint, {
            method: "POST",
            redirect: "error",
            headers: {
              authorization: "Bearer " + token,
              "content-type": "application/json",
            },
            signal: AbortSignal.timeout(6000),
            body: JSON.stringify({
              operation: "inspect-risk",
              project: r.project,
              target: r.target,
              scopeType: p.settings.scopeType,
              rules: rs.map((x) => x.rule),
            }),
          });
          if (!res.ok) throw Error();
          const v = await res.json();
          if (
            v.project !== r.project ||
            v.target !== r.target ||
            v.scopeType !== p.settings.scopeType ||
            !Array.isArray(v.observations)
          )
            throw Error();
          for (const route of rs) {
            const obs = v.observations.filter(
              (x: Sample) => x.rule === route.rule,
            );
            if (
              obs.length === 1 &&
              Number.isSafeInteger(obs[0].observedAt) &&
              obs[0].observedAt > 0 &&
              obs[0].observedAt <= Date.now() + 2000
            )
              samples.set(route.rule, { ...obs[0], source: "reader" });
            else
              samples.set(route.rule, {
                observedAt: Date.now(),
                valid: false,
                source: "reader",
              });
          }
        } else {
          const ecs = c.ecs?.find(
            (e) => e.project === r.project && e.instances.includes(r.target),
          );
          if (
            ecs &&
            rs.some((x) => x.rule === "实例到期") &&
            inventoryReady() &&
            c.accountId
          ) {
            await (account ??= confirmAccount(c.accountId));
            const item = (await sampleInstances(ecs.region, [r.target])).find(
              (x) => x.InstanceId === r.target,
            );
            samples.set("实例到期", {
              observedAt: Date.now(),
              valid: !!item,
              expiresAt: item?.ExpiredTime,
              fixedTerm:
                item?.InstanceChargeType === "PostPaid" ? false : undefined,
              source: "ecs",
            });
          }
        }
      } catch {
        failure = true;
      }
      store.change("live", (s) => {
        const current = getScope(s, c, r),
          slot = s.riskClock?.[key];
        if (
          !current.enabled ||
          slot?.at !== now ||
          current.revision !== p.revision
        )
          return;
        syncRiskRecipients(s, c, Date.now());
        for (const route of rs) {
          const raw = samples.get(route.rule);
          const readFailed =
            failure && (cfg?.source || route.rule === "实例到期");
          let outcome =
            raw || readFailed
              ? risk(s, c, {
                  ...(raw ?? {
                    observedAt: Date.now(),
                    valid: false,
                    source: cfg?.source ? "reader" : "ecs",
                  }),
                  ...route,
                  scopeType: p.settings.scopeType,
                })
              : reviewStoredRisk(s, c, route, Date.now());
          if (outcome.status === "旧观测已忽略")
            outcome = reviewStoredRisk(s, c, route, Date.now());
          const missed =
            old &&
            old.version === p.revision &&
            now - old.next >= p.settings.intervalSeconds! * 1000;
          const runId = "RISK-" + randomUUID();
          if (missed)
            s.runs.unshift({
              id: "GAP-" + randomUUID(),
              project: r.project,
              target: r.target,
              name: route.rule + "巡检",
              planned: old.next,
              at: now,
              result: "未运行",
              detail: "原计划没有被调度领取，历史采样无法回填。",
              review: "已补做当前只读检查 " + runId,
            });
          s.runs.unshift({
            id: runId,
            project: r.project,
            target: r.target,
            name: route.rule + "巡检",
            planned: old?.version === p.revision ? old.next : now,
            at: Date.now(),
            result: readFailed
              ? "失败"
              : outcome.status === "待核对"
                ? "结果未知"
                : "成功",
            detail:
              (missed ? "补跑当前只读检查 · " : "") +
              outcome.status +
              " · 配置周期 " +
              p.settings.intervalSeconds +
              " 秒",
          });
        }
        s.runs = s.runs.slice(0, 600);
      });
    }),
  );
}
