import type { Run } from "./model.ts";

export type InspectionKind = "host" | "probe" | "service" | "ecs" | "receipt" | "image" | "job";
export type InspectionTarget = {
  id: string; project: string; label: string; kind: InspectionKind; node: "station" | "cloud";
};
export type InspectionPlan = {
  id: string; project: string; name: string; target: string; origin: "native" | "custom";
  seconds: number; enabled: boolean; revision: string; owner: string; next?: number;
  pending?: boolean; available: boolean; canEdit?: boolean; last?: Run;
};
export type InspectionView = { targets: InspectionTarget[]; plans: InspectionPlan[]; stationSeen?: number };
export type NativeInspection = InspectionTarget & {
  name: string; seconds: number; enabled: boolean; next?: number; applied?: string; complete?: boolean; targetOnly?: boolean;
};
export type InspectionOverride = { seconds: number; enabled: boolean; revision: string; since?:number };
export type InspectionClaim = { id: string; plan: string; target: string; project: string; planned: number };
export type InspectionOutcome = { id: string; at: number; result: Run["result"]; detail: string };
export const inspectionKind: Record<InspectionKind,string> = {
  host:"主机巡检", probe:"接口巡检", service:"服务状态核验", ecs:"云主机指标核验",
  receipt:"业务任务核验", image:"镜像巡检", job:"值守机作业",
};
export const periodText = (s:number) => s%3600===0 ? s/3600+" 小时" : s%60===0 ? s/60+" 分钟" : s+" 秒";
