import type { CertificateListFilter, Resource } from "./model.ts";

export const allCertificateStatuses = "全部状态";
export const certificateTriggerLabel = {
  automatic:"自动计划", manual:"立即续签", batch:"一键检查并续签", check:"接入核对",
} as const;

export const certificateExpiryField = "到期时间（北京时间）";

export function observedCertificateValidity(expiresAt: number, now: number): Pick<Resource, "status" | "tone"> {
  if (expiresAt <= now) return {status:"已过期",tone:"bad"};
  if (expiresAt - now <= 30 * 86400000) return {status:"即将到期",tone:"warn"};
  return {status:"有效",tone:"good"};
}

export function certificateExpiryAt(row: Pick<Resource, "certificateRenewal" | "fields">) {
  const observed = row.certificateRenewal?.expiresAt;
  if (typeof observed === "number" && Number.isFinite(new Date(observed).getTime())) return observed;
  return certificateDateAt(row.fields.find(([label]) => label === certificateExpiryField)?.[1]);
}

export function certificateDateAt(legacy?: string) {
  const input = typeof legacy === "string" ? legacy.trim() : "";
  const iso = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/.exec(input);
  let wallTime: string;
  let timestamp = input;
  if (iso) {
    wallTime = `${iso[1]}:${iso[2] ?? "00"}`;
  } else {
    // 没有时区的历史台账按字段注明的北京时间读取。
    const local = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})$/.exec(input);
    if (!local) return;
    const [year,month,day,hour,minute,second] = local.slice(1).map(value => value.padStart(2,"0"));
    wallTime = `${year}-${month}-${day}T${hour}:${minute}:${second}`;
    timestamp = `${wallTime}+08:00`;
  }
  const clock = Date.parse(`${wallTime}Z`);
  if (!Number.isFinite(clock) || new Date(clock).toISOString().slice(0,19) !== wallTime) return;
  const at = Date.parse(timestamp);
  if (Number.isFinite(at)) return at;
}

export function certificateRecordMatches(row: Resource, {project,query,status}: CertificateListFilter) {
  if (row.module !== "domains" || row.group !== "证书续期" ||
    (project && row.project !== project) || (status !== allCertificateStatuses && row.status !== status)) return false;
  const term = query.trim().toLowerCase();
  return !term || [row.certificateRenewal?.domain, row.name, row.code, row.owner, row.status, ...row.fields.map(([,value]) => value)]
    .join(" ").toLowerCase().includes(term);
}
