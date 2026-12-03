import {
  RiDashboardLine as LayoutDashboard,
  RiAlarmWarningLine as BellRing,
  RiServerLine as Boxes,
  RiListCheck3 as ListChecks,
  RiGlobalLine as Globe2,
  RiBox3Line as Container,
  RiDatabase2Line as DatabaseBackup,
  RiTeamLine as UsersRound,
  RiFileList3Line as ScrollText,
  RiCpuLine as Cpu,
  RiFlaskLine as Flask,
} from "@remixicon/react";
import type { CertificateBatchSubmission, View } from "@/domain/model";
import type { ChartMonitorMetric, MonitorActionDetails } from "@/domain/monitoring";
export const navigation = [
  {
    title: "工作空间",
    items: [
      { id: "overview", name: "运维总览", icon: LayoutDashboard },
      { id: "alerts", name: "监控告警", icon: BellRing },
      { id: "resources", name: "项目资源", icon: Boxes },
      { id: "tasks", name: "巡检与任务", icon: ListChecks },
    ],
  },
  {
    title: "资源治理",
    items: [
      { id: "domains", name: "域名与证书", icon: Globe2 },
      { id: "images", name: "镜像管理", icon: Container },
      { id: "backups", name: "备份与恢复", icon: DatabaseBackup },
    ],
  },
  {
    title: "平台管理",
    items: [
      { id: "access", name: "成员与权限", icon: UsersRound },
      { id: "audit", name: "操作审计", icon: ScrollText },
      { id: "station", name: "值守与通知", icon: Cpu },
      { id: "verification", name: "场景联调", icon: Flask },
    ],
  },
] as const;
export const links = navigation.flatMap((g) => [...g.items]);
export const viewTitle = (v: View) =>
  links.find((l) => l.id === v)?.name ?? "运维总览";
export const intro: Partial<Record<View, string>> = {
  alerts: "按项目查看故障、通知回执与责任人接手进度。",
  resources: "查看服务器、业务服务的巡检结果和运维交接资料。",
  tasks: "查看巡检计划、实际运行时间和逐次执行结果。",
  domains: "查看主机配置的域名、已登记的巡检入口和证书到期时间。",
  images: "核查 Docker 镜像的引用、回滚保护和回收空间。",
  backups: "查看关键项目的恢复点、保护目标与隔离恢复结果。",
  access: "查看资源权限申请、核准范围与实际生效来源。",
  audit: "按操作人、项目和资源追溯关键操作。",
  verification: "查看本机实测证据、渠道回执与真实环境接入条件。",
  station: "查看本地进程、告警渠道和责任人路由。",
};
export const time = (at: number, seconds = false) =>
  new Date(at).toLocaleTimeString("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    ...(seconds ? { second: "2-digit" } : {}),
  });
export const dateTime = (at: number, seconds = false) =>
  !at
    ? "尚无记录"
    : new Date(at).toLocaleString("zh-CN", {
        timeZone: "Asia/Shanghai",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        ...(seconds ? { second: "2-digit" as const } : {}),
        hour12: false,
      });
export const certificateExpiry = (at: number) => new Date(at).toLocaleString("sv-SE", {
  timeZone:"Asia/Shanghai",dateStyle:"short",timeStyle:"medium",
});
export const day = (at: number) =>
  new Date(at).toLocaleDateString("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "long",
  });
export type Navigate = (
  view: View,
  opts?: { group?: string; project?: string; id?: string; trendTarget?: string; trendMetric?: ChartMonitorMetric },
) => void;
export type IncidentEntry = "review" | "close";
export type Send = (
  action: string,
  extras?: Record<string, unknown>,
  onResult?: (result: MonitorActionDetails & {certificateBatch?: CertificateBatchSubmission}) => void,
) => Promise<boolean>;
