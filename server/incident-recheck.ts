import { demand, visibleData } from "./access.ts";
import type { LiveConfig } from "./config.ts";
import type { openStore } from "./db.ts";
import { incidentGuide, incidentProbe } from "./incident-guide.ts";
import { probe } from "./probes.ts";
import { canNotifyRisk } from "./risk-scopes.ts";
import { Problem } from "./rules.ts";

export async function recheckIncident(store: ReturnType<typeof openStore>, c: LiveConfig,
  id: string, revision: unknown, now: number, workId?: string) {
  const s = store.load("live");
  const a = s.incidents.find((item) => item.id === id);
  if (!a) throw new Problem("找不到告警。", 404);
  demand(s, c, a.project, a.target, "view");
  demand(s, c, a.project, a.target, "operate");
  if (!canNotifyRisk(s, c, a, c.operator)) throw new Problem("当前身份无权处置此告警。", 403);
  if (a.status !== "处理中" || a.assignee !== c.operator || ![a.owner, a.backup].includes(c.operator))
    throw new Problem("请先接手这条活动告警。", 409);
  visibleData(s, c);
  const p = incidentProbe(a, c);
  if (!p || revision !== incidentGuide(a, c, s.resources).revision)
    throw new Problem("探针或处置方案已变化，请重新查看当前方案。", 409);
  return probe(store, c, p, c.operator, now, true, {incidentId: a.id, wecomWorkId: workId});
}
