import type { Incident, Notice, Snapshot, Tone, View } from "./model.ts";
import { collectedAcrossRestart, hostObservation, isManagedHost, managedHosts } from "./host-observation.ts";

export function clientConfirmed(n: Notice) {
  if (
    n.channel !== "企业微信" ||
    !n.providerId ||
    !["接口受理", "已送达"].includes(n.status)
  )
    return false;
  if (n.clientReceipt?.actor === n.person && n.clientReceipt.at > 0)
    return true;
  // 早期个人通知在该条回执的文字中保存了核实客户端的记录。
  return n.detail.includes("已在本人桌面") && n.detail.includes("核对");
}

/** 企微受理与接收人核实分别取证。 */
export function wecomReceipt(a: Incident, person?: string) {
  const notices = a.notices
    .filter(
      (n) =>
        n.channel === "企业微信" &&
        (!person || n.person === person) &&
        n.status !== "已取消",
    )
    .sort((x, y) => y.at - x.at);
  const accepted = notices.find(
    (n) => !!n.providerId && ["已送达", "接口受理"].includes(n.status),
  );
  const client = notices.find(clientConfirmed);
  return { latest: notices[0] as Notice | undefined, accepted, client };
}

export type Evidence = {
  name: string;
  state: string;
  tone: Tone;
  detail: string;
  at?: number;
};

export function incidentEvidence(a: Incident): Evidence[] {
  const latest = a.observations.at(-1);
  const receipt = wecomReceipt(a);
  const claim = a.history.findLast((entry) => entry.title === "已接手处理");
  const closed = a.history.findLast((entry) => entry.title === "复查通过");
  const recovered =
    a.status === "已恢复" &&
    latest?.status === "恢复" &&
    latest.at > a.last &&
    !!closed;
  const nextNotice =
    receipt.latest && receipt.latest !== receipt.accepted
      ? "最近一笔" +
        receipt.latest.stage +
        "通知" +
        receipt.latest.status +
        "。"
      : "";
  const dispatch = receipt.client ?? receipt.accepted;
  return [
    {
      name: "巡检发现",
      state: "已记录",
      tone: "info",
      at: a.first,
      detail:
        a.target + " · " + a.rule + "。本次故障累计 " + a.count + " 次异常。",
    },
    {
      name: "定位与建议",
      state: a.guide ? "可查看" : "待分析",
      tone: a.guide ? "info" : "muted",
      detail: a.guide
        ? a.guide.cause + " " + a.guide.strategy
        : latest?.detail || "等待故障观测。",
    },
    {
      name: "企微通知",
      state: receipt.client
        ? "客户端已核实"
        : (receipt.accepted?.status ?? receipt.latest?.status ?? "待通知"),
      tone: dispatch ? "good" : "warn",
      at: dispatch?.clientReceipt?.at ?? dispatch?.at ?? receipt.latest?.at,
      detail: dispatch
        ? nextNotice +
          dispatch.person +
          " · " +
          dispatch.stage +
          "。" +
          (dispatch.clientReceipt
            ? "接收人已在工作台确认看到这条企微消息。"
            : dispatch.detail)
        : receipt.latest?.detail || "该告警暂无企微发送记录。",
    },
    {
      name: "接手处置",
      state: claim || a.assignee ? "已接手" : "待接手",
      tone: claim || a.assignee ? "good" : "warn",
      at: claim?.at,
      detail:
        claim?.detail ??
        (a.assignee
          ? a.assignee + " 负责此事件。"
          : "在告警详情确认接手并查看处置方案。"),
    },
    a.manualClosure ? {
      name: "手动关闭",
      state: "已解除" + (a.review ? " · " + a.review.outcome : ""),
      tone: "muted",
      detail: a.manualClosure.actor + " 手动关闭。" + a.manualClosure.note,
      at: a.manualClosure.at,
    } : a.status === "已解除" && a.review ? {
      name: "核实结案",
      state: "已解除 · " + a.review.outcome,
      tone: "muted",
      detail: a.review.actor + " 核实为" + a.review.outcome + "。" + a.review.note,
      at: a.review.at,
    } : {
      name: "恢复复查",
      state: recovered
        ? "已验证关单"
        : a.status === "已恢复"
          ? "待核对关单依据"
          : "待恢复",
      tone: recovered ? "good" : "warn",
      at: latest?.at,
      detail:
        [
          latest?.detail,
          recovered
            ? closed.detail
            : a.guide?.recovery && "关单条件为" + a.guide.recovery,
        ]
          .filter(Boolean)
          .join(" ") || "等待新的有效业务观测。",
    },
  ];
}

type ScopeRow = Evidence & { view: View; group?: string };
export function serviceCoverage(services: {status: string; time?: number}[]) {
  const passed = services.filter((r) => r.status === "正常").length;
  const failed = services.filter((r) => r.status === "异常" || (r.status === "未运行" && !!r.time)).length;
  const pending = services.length - passed - failed;
  return {passed, failed, pending, text: "正常 " + passed + " 项 · 异常 " + failed + " 项 · 待核实 " + pending + " 项"};
}
export function scopeEvidence(snapshot: Snapshot, project: string): ScopeRow[] {
  if (snapshot.mode !== "live") return [];
  const visible = snapshot.data.projects.filter(
    (p) => !project || p.id === project,
  );
  if (!visible.length) return [];
  const ids = new Set(visible.map((p) => p.id));
  const rows = snapshot.data.resources.filter((r) => ids.has(r.project));
  const inGroup = (group: string) => rows.filter((r) => r.group === group);
  const hostRecords = rows.filter(isManagedHost);
  const hosts = managedHosts(hostRecords);
  const readings = hostRecords.filter((r) => r.sshSnapshot || r.cloudSamples?.length);
  const measured = managedHosts(readings);
  const cloud = hostRecords.filter((r) => r.cloudSamples?.length);
  const scheduled = managedHosts(hostRecords.filter((r) => r.sshMonitor && r.sshMonitor.status !== "已停用"));
  const collecting = scheduled.filter((r) => hostObservation(r).active);
  const containers = inGroup("容器清单"),
    images = inGroup("镜像清单");
  const domains = inGroup("域名绑定"),
    certificates = inGroup("证书续期");
  const accounts = rows.filter(
    (r) => r.module === "costs" && r.amount !== undefined,
  );
  const risks = rows.filter((r) => r.riskObservation?.valid);
  const backups = rows.filter((r) => r.module === "backups");
  const backupJobs = backups.filter((r) => !r.backupSource);
  const dataSources = backups.filter((r) => r.backupSource === "docker");
  const located = dataSources.filter((r) => r.status === "已定位数据目录").length;
  const machineSources = backups.filter((r) => r.backupSource === "ecs").length;
  const disksWithSnapshots = backups.some((r) => r.backupSource === "ecs" && r.status === "已核对磁盘快照");
  const restored = backupJobs.filter((r) => ["恢复验证通过", "已恢复 · 目标超限"].includes(r.status)).length;
  const services = inGroup("项目服务"),
    checks = snapshot.data.runs.filter(
      (r) => ids.has(r.project) && (r.name === "项目服务巡检" || r.name === "容器服务巡检"),
    );
  const latestCheck = checks.reduce<(typeof checks)[number] | undefined>(
    (last, r) => (!last || r.at > last.at ? r : last),
    undefined,
  );
  const coverage = serviceCoverage(services);
  const latestHost = readings.flatMap((r) => [
    r.sshSnapshot?.at ?? 0,
    ...(r.cloudSamples ?? []).map((s) => s.at),
  ]);
  const imageScans = inGroup("主机扫描");
  const dockerMonitors = inGroup("ECS 主机").filter(r=>r.sshMonitor && r.sshMonitor.status!=="已停用");
  const imageJobs = images.filter((r) => r.execution);
  const bindings = domains.filter((r) => r.execution);
  const renewals = certificates.filter((r) => r.execution);
  const entryLocations = certificates.flatMap((r) => r.fields
    .filter(([key]) => key === "建议核对位置")
    .map(([, place]) => r.name + " 的入口已在 " + place + " 复现。"));
  const grants = inGroup("有效授权"),
    handovers = inGroup("项目交接"),
    requests = inGroup("权限申请");
  const audits = inGroup("操作记录"),
    watch = snapshot.station.watch;
  return [
    {
      name: "主机指标",
      view: "resources",
      group: "主机",
      state: scheduled.length ? (collecting.length === scheduled.length ? "SSH 持续采集中" : "采集待核对") : cloud.length
        ? "有云监控样本"
        : measured.length
          ? "已取得快照"
          : "待采集",
      tone: measured.length ? "info" : "warn",
      at: latestHost.length ? Math.max(...latestHost) : undefined,
      detail:
        measured.length +
        " / " +
        hosts.length +
        " 台主机有观测。" +
        (scheduled.length ? scheduled.map((r) =>
          r.name + " · " + hostObservation(r).label + "，每 " + r.sshMonitor!.seconds +
          " 秒采集一次，已记录 " + r.sshMonitor!.reads + " 轮。" +
          (collectedAcrossRestart(r, snapshot.station.since) ? "工作台重启后，原 SSH 连接已取得新读数。" : "")).join(" ") : cloud.length
          ? "可在主机详情核对各次采样时间。"
          : "持续监控可接入只读采集器，或提供目标实例的 ECS 与云监控只读身份。"),
    },
    {
      name: "服务巡检",
      view: "resources",
      group: "项目服务",
      state: coverage.failed ? coverage.failed + " 项异常或未运行" : coverage.pending ? "有服务待核实" : coverage.passed ? "全部正常" : "待巡检",
      tone: coverage.failed ? "bad" : coverage.pending || !coverage.passed ? "warn" : "good",
      at: latestCheck?.at,
      detail:
        "登记 " +
        services.length +
        " 项服务。" + (services.length ? coverage.text + "。入口巡检和容器自检可分别查看。" : "登记健康入口、预期状态码和业务返回标记。") +
        services.filter((r) => r.taskReceipt).map((r) => r.code + " 的单笔任务核验" + r.taskReceipt!.status + "。").join(""),
    },
    {
      name: "Docker 盘点与清理",
      view: "images",
      group: "镜像清单",
      state: dockerMonitors.length && dockerMonitors.every((r) => hostObservation(r).currentDocker)
        ? "定时扫描中" : imageScans.length ? "有历史扫描" : "待扫描",
      tone: imageScans.length ? "info" : "warn",
      detail:
        images.length +
        " 个镜像，" +
        containers.length +
        " 个容器，其中 " +
        containers.filter((r) => r.status === "运行中").length +
        " 个运行中。" +
        (imageJobs.length
          ? "已登记清理对象，执行和回滚结果见对应记录。"
          : "验证清理还需可回收的测试镜像、部署引用及回滚保留规则。"),
    },
    {
      name: "域名绑定与证书",
      view: "domains",
      group: "域名绑定",
      state: domains.length || certificates.length ? "有入口记录" : "待接入",
      tone: domains.length || certificates.length ? "info" : "warn",
      detail:
        domains.length +
        " 条绑定记录，" +
        certificates.length +
        " 条证书记录。" +
        (renewals.length
          ? "续期执行结果见证书任务。"
          : entryLocations.length ? entryLocations.join(" ") + "换证待明确目标站点、业务上游及部署授权。"
            : "换证需明确 TLS 终止位置和该入口的部署权限。") +
        (bindings.length
          ? "解绑执行结果见绑定任务。"
          : "解绑演练需指定可下线的绑定和保留入口。"),
    },
    {
      name: "云账单与停服风险",
      view: "costs",
      group: "",
      state: accounts.length || risks.length ? "有云侧记录" : "待接入",
      tone: accounts.length || risks.length ? "info" : "warn",
      detail: [
        accounts.length
          ? "已有云侧账单记录，可在阿里云核对原始账单。"
          : "使用阿里云账单权限查看原始账单。",
        risks.length
          ? "已有可核对的到期或欠费观测。"
          : "到期与欠费需有时间和对象范围的云侧记录。",
      ].join(""),
    },
    {
      name: "数据备份与整机恢复",
      view: "backups",
      group: "业务数据",
      state: restored ? "已取得恢复回执" : backupJobs.length ? "已登记备份任务" :
        disksWithSnapshots ? "已核对磁盘快照" : backups.length ? "恢复点待核实" : "待接入",
      tone: backupJobs.length ? "info" : "warn",
      detail: [
        dataSources.length || machineSources ? "已定位 " + located + " 个服务的数据目录，识别 " + machineSources + " 台整机来源。" : "",
        disksWithSnapshots ? "已取得登记源盘的成功快照及创建时间。" : "",
        backupJobs.length ? "已登记 " + backupJobs.length + " 项备份任务，" + restored + " 项有业务恢复回执。" : "数据备份和整机恢复尚待独立验证。",
        "需核对独立备份位置、可接受的数据损失和恢复时长，再在隔离目标验证测试数据。",
      ].filter(Boolean).join(""),
    },
    {
      name: "项目权限、申请与交接",
      view: "access",
      group: "有效授权",
      state:
        grants.length || handovers.length || requests.length
          ? "有授权记录"
          : "待接入",
      tone:
        grants.length || handovers.length || requests.length ? "info" : "muted",
      detail:
        grants.length +
        " 条可见授权，" +
        requests.length +
        " 条权限申请，" +
        handovers.length +
        " 项交接资料。" +
        (requests.length && handovers.length
          ? "可逐项核对核准范围与生效记录。"
          : "团队交接验证需非敏感资源入口及第二个独立测试身份。"),
    },
    {
      name: "值守与审计",
      view: "station",
      group: "值守状态",
      state: watch ? "独立值守" + watch.status : audits.length ? "有审计记录" : "待核对",
      tone: watch?.status === "异常" || watch?.status === "失联" ? "bad" : watch?.status === "观察中" ? "warn" : audits.length ? "info" : "muted",
      at: watch?.at,
      detail:
        audits.length +
        " 条可见操作记录。本机值守" +
        (watch ? "最近检查" + watch.status + "。" + watch.reason + "。" : "尚无检查记录。") +
        "整机离线告警需另一台独立值守节点。",
    },
  ];
}
