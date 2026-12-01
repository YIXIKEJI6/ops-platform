import type { Workspace } from "../src/domain/model.ts";

export const auditDays = (s: Workspace) => s.auditPolicy?.days ?? 180;
export const auditCutoff = (s: Workspace, now: number) =>
  now - auditDays(s) * 86_400_000;

export function applyAuditPolicy(
  s: Workspace,
  days: number,
  source: "configuration" | "administrator",
) {
  if (!Number.isSafeInteger(days) || days < 1 || days > 3650)
    throw Error("审计保留期须为 1–3650 天。");
  s.auditPolicy = { days, source };
  for (const r of s.resources) {
    if (r.module !== "audit") continue;
    const field = r.fields.find(([key]) => key === "保留期");
    if (field) field[1] = days + " 天";
    else r.fields.push(["保留期", days + " 天"]);
  }
}

export function pruneAudits(s: Workspace, now: number) {
  const cutoff = auditCutoff(s, now);
  s.resources = s.resources.filter(
    (r) => r.module !== "audit" || r.time >= cutoff,
  );
}
