import type { Resource, Snapshot, Workspace } from "./model.ts";
import { displayStorageCapacities } from "./storage-display.ts";

const sections = ["resources", "incidents", "series", "runs"] as const;
const gzipType = "application/vnd.yunxun.snapshot+gzip";
export type MemberSnapshot = {scope: string; snapshot: Snapshot; digests?: string[]};
type SearchRecords = Pick<Workspace, "resources" | "runs">;

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export class SnapshotHttpError extends Error {
  readonly status: number;
  constructor(status: number) {
    super("无法读取工作台，请检查连接。");
    this.status = status;
  }
}

export function mergeMemberSnapshot(payload: unknown, scope: string, previous?: MemberSnapshot): MemberSnapshot {
  if (!object(payload)) throw Error("工作台快照格式无效。");
  const wrapped = Object.hasOwn(payload, "snapshot");
  const snapshot = wrapped ? payload.snapshot : payload;
  if (!object(snapshot) || !object(snapshot.station) || !object(snapshot.data) ||
      (snapshot.mode !== "live" && snapshot.mode !== "demo")) throw Error("工作台快照格式无效。");
  const data = {...snapshot.data};
  const digests = wrapped ? payload.digests : undefined;
  if (wrapped && (!Array.isArray(digests) || digests.length !== sections.length ||
      !digests.every(value => typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value)))) {
    throw Error("工作台快照摘要无效。");
  }
  for (const [i, key] of sections.entries()) {
    if (!Object.hasOwn(data, key)) {
      if (!Array.isArray(digests) || previous?.scope !== scope || previous.digests?.[i] !== digests[i])
        throw Error("工作台快照缺少对应的完整数据。");
      data[key] = previous.snapshot.data[key];
    } else if (key === "series" ? !object(data[key]) : !Array.isArray(data[key])) {
      throw Error("工作台快照数据无效。");
    } else if (key === "resources") {
      // 容量显示会替换每行的 fields。只整理本次收到的行，保留原始响应及上次已显示的数据。
      const rows = (data.resources as Resource[]).map(row => ({...row}));
      displayStorageCapacities(rows, snapshot.mode);
      data.resources = rows;
    }
  }
  return {scope, snapshot:{...snapshot, data} as Snapshot, digests:digests as string[] | undefined};
}

export async function readSnapshotPayload(response: Response): Promise<unknown> {
  if (response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== gzipType) return response.json();
  if (!response.body) throw Error("工作台响应为空。");
  return new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).json();
}

async function readState<T>(params: URLSearchParams, transfer: boolean, signal: AbortSignal,
  decode: (payload: unknown) => T, digests?: string[]): Promise<T> {
  const request = (query: URLSearchParams) => fetch("/api/state?" + query, {cache:"no-store",signal});
  if (transfer && typeof DecompressionStream === "function") {
    const compact = new URLSearchParams(params);
    compact.set("transfer","gzip-v1");
    if (digests) compact.set("known",digests.join("."));
    const response = await request(compact);
    if (response.ok) {
      try { return decode(await readSnapshotPayload(response)); }
      catch (error) { if (signal.aborted) throw error; }
    } else if (![400,406,415].includes(response.status)) throw new SnapshotHttpError(response.status);
    // 协议版本不匹配、摘要失配或压缩流损坏时，重新请求完整 JSON。
  }
  const response = await request(params);
  if (!response.ok) throw new SnapshotHttpError(response.status);
  return decode(await response.json());
}

export function readWorkbenchSnapshot(params: URLSearchParams, member: boolean, signal: AbortSignal, previous?: MemberSnapshot) {
  const scope = params.toString();
  const baseline = previous?.scope === scope ? previous : undefined;
  return readState(params, member, signal, payload => mergeMemberSnapshot(payload, scope, baseline), baseline?.digests);
}

export function readMemberSearch(params: URLSearchParams, signal: AbortSignal) {
  return readState(params, true, signal, payload => {
    if (!object(payload) || !Array.isArray(payload.resources) || !Array.isArray(payload.runs))
      throw Error("巡检与审计搜索结果无效。");
    return payload as SearchRecords;
  });
}
