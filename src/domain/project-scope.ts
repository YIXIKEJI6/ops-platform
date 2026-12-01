import type { Mode, Module, Resource } from "./model.ts";
import { isManagedHost, resourceTab, resourceTabs } from "./host-observation.ts";

export const monitorRuleGroups = ["rules", "precheck", "removed", "catalog"];
export const billingSectionId = "aliyun-billing";

const groups: Record<Module, string[]> = {
  resources: resourceTabs, tasks: ["运行记录", "任务计划"], domains: ["证书续期", "域名绑定"],
  images: ["镜像清单", "容器清单", "主机扫描"], backups: ["业务数据", "整机备份"],
  costs: ["停服风险"], access: ["权限申请", "有效授权"], audit: ["操作记录"],
};
export function recordTabs(view: Module, mode: Mode, group: string) {
  let available = groups[view];
  if (view === "domains" && mode === "live") available = ["域名绑定", "证书续期"];
  if (view === "images" && mode === "demo") available = available.filter(g => g !== "容器清单");
  const tab = view === "resources" ? resourceTab(group) : available.includes(group) ? group : available[0];
  return {available, tab};
}

export const connectedService = (r: Resource) => r.module === "resources" && r.group === "项目服务" && r.status !== "未接入";
export const containerRecord = (r: Resource) => r.module === "images" && r.group === "容器清单";
export const dockerHost = (r: Resource) => isManagedHost(r) && Boolean(r.dockerInventory || r.sshSnapshot?.runningContainers !== undefined);
