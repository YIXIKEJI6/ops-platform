"use client";
import { useState } from "react";
import { Pressable } from "react-aria-components";
import {
  RiCpuLine,
  RiPhoneLine,
  RiResetLeftLine,
  RiTeamLine,
  RiTerminalBoxLine,
  RiWechat2Line,
} from "@remixicon/react";
import { Button } from "@/components/base/buttons/button";
import { Switch } from "@/components/base/switch/switch";
import { Counter } from "@/components/base/badges/counter";
import { SearchField } from "@/components/base/search-field/search-field";
import { allCertificateStatuses, certificateExpiryField, certificateRecordMatches } from "@/domain/certificate-scope";
import { isActiveIncident, type Module, type Resource, type Snapshot } from "@/domain/model";
import { incidentSearchRecord } from "@/domain/incident-search";
import { dockerHost, recordTabs } from "@/domain/project-scope";
import { HandoverFiles, HostInventory } from "./project-resources";
import { ListRefresh } from "./list-refresh";
import { serviceCoverage } from "@/domain/verification-evidence";
import { dateTime, type IncidentEntry, type Navigate, type Send } from "./catalog";
import { runRecord } from "./run-record";
import { AlertTable } from "./overview";
import { billingIncident } from "@/domain/monitoring";
import { ConnectionGuide, setupGroup } from "./connection-guide";
import { CertificateBatchControl, certificateInventoryRow } from "./certificate-controls";
import { WatchPanel } from "./watch-panel";
import {
  EmptyState,
  InfoPairs,
  RecordTable,
  RecordPager,
  Segments,
  SelectControl,
  Status,
} from "./pieces";

export function Alerts({
  snapshot,
  project,
  open,
  billingOnly = false,
  showAll,
}: {
  snapshot: Snapshot;
  project: string;
  open: (id: string, entry?: IncidentEntry) => void;
  billingOnly?: boolean;
  showAll?: () => void;
}) {
  const [tab, setTab] = useState("活动告警"),
    [level, setLevel] = useState("全部级别"),
    [query, setQuery] = useState("");
  const projectNames = new Map(Object.entries(snapshot.station.archivedProjectNames ?? {}));
  for (const { id, name } of snapshot.data.projects) projectNames.set(id, name);
  const term = query.trim().toLowerCase();
  const rows = snapshot.data.incidents
    .filter(
      (a) =>
        (!project || a.project === project) &&
        (!billingOnly || billingIncident(a)) &&
        (tab === "全部告警" ||
          (tab === "活动告警" ? isActiveIncident(a) : a.status === tab)) &&
        (level === "全部级别" || a.level === level) &&
        (!term || incidentSearchRecord(a, projectNames.get(a.project)).text.includes(term) ||
          [a.owner, a.assignee, a.review?.outcome, a.review?.actor, a.review?.note,
          ...Object.values(a.displayNames ?? {}),
          a.review?.mute && "手动关闭"]
          .join(" ")
          .toLowerCase()
          .includes(term)),
    )
    .sort(
      (a, b) =>
        Number(b.level === "紧急") - Number(a.level === "紧急") ||
        b.last - a.last,
    );
  return (
    <section className="panel">
      {billingOnly && <div className="panel-head">
        <div className="panel-heading"><h2>阿里云费用与续费</h2><ListRefresh label="告警列表"/></div>
        <Button size="small" variant="ghost" onClick={showAll}>查看全部范围</Button>
      </div>}
      <div className="list-toolbar">
        <Segments
          label="告警范围"
          items={["活动告警", "已解除", "已恢复", "全部告警"]}
          value={tab}
          onChange={setTab}
        />
        <div className="tools">
          <SearchField
            aria-label="搜索告警、项目、主机、域名或责任人"
            placeholder="搜索告警、项目、主机或域名"
            value={query}
            onChange={setQuery}
          />
          <SelectControl
            label="告警级别"
            value={level}
            onChange={setLevel}
            options={["全部级别", "紧急", "关键"].map((v) => ({
              value: v,
              label: v,
            }))}
          />
        </div>
      </div>
      <AlertTable
        items={rows}
        snapshot={snapshot}
        onOpen={open}
      />
      <div className="table-footer">共 {rows.length} 条告警</div>
    </section>
  );
}
const contextColumn: Partial<Record<string, [string, string]>> = {
  项目服务: ["巡检依据", "观测依据"],
  镜像清单: ["预计可释放", "预计释放"],
  容器清单: ["关联镜像", "关联镜像"],
  域名绑定: ["目标绑定", "目标绑定"],
  证书续期: ["证书状态", "当前处置"],
  业务数据: ["最大数据损失", "最大数据损失"],
  整机备份: ["最大数据损失", "最大数据损失"],
  停服风险: ["监测状态", "启用状态"],
  任务计划: ["计划周期", "计划周期"],
  运行记录: ["计划时间", "计划时间"],
  有效授权: ["生效来源", "来源"],
};
const field = (r: Resource, name: string) =>
  r.fields.find(([k]) => k === name)?.[1] ?? "";

function hostScanRecord(r: Resource, projectName: string, host: Resource | undefined, open: (id: string) => void) {
  const dockerVersion = field(r, "Docker Engine");
  const coverage = field(r, "本次覆盖") || "待核对";
  const lastRead = Date.parse(field(r, "最近成功读取"));
  const sampleAt = lastRead > 0 ? lastRead : r.status === "扫描完成" ? r.time : 0;
  const sampleTime = sampleAt ? dateTime(sampleAt, true) : "等待读取";
  return {
    id: r.id,
    label: r.name,
    cells: [
      <div className="row-identity">
        <span className="record-name">{r.name}</span>
        <small className="record-sub" title={r.code}>{r.code}</small>
        <small className="mobile-table-detail">{coverage}</small>
        <small className="mobile-table-detail">
          {dockerVersion && <>Docker {dockerVersion} · </>}{sampleTime}
        </small>
      </div>,
      projectName,
      <Status tone={r.tone} dot>{r.status}</Status>,
      dockerVersion || "未采集",
      coverage,
      <span className="mono muted">{sampleTime}</span>,
      host && <Pressable onPress={() => open(host.id)}>
        <Button variant="ghost" size="xs" aria-label={"查看 " + host.name + " 主机读数"}>查看主机读数</Button>
      </Pressable>,
    ],
  };
}

type RecordsProps = {
  view: Module;
  snapshot: Snapshot;
  project: string;
  group: string;
  setGroup: (g: string) => void;
  open: (id: string) => void;
  go: Navigate;
  send: Send;
  busy: boolean;
  onRemoved:(message:string)=>void;
};
export function Records({
  view,
  snapshot,
  project,
  group,
  setGroup,
  open,
  go,
  send,
  busy,
  onRemoved,
}: RecordsProps) {
  const [query, setQuery] = useState(""),
    [status, setStatus] = useState("全部状态"),
    [page, setPage] = useState(0),
    [imageSort, setImageSort] = useState("默认排序");
  const s = snapshot.data,
    {available,tab} = recordTabs(view,snapshot.mode,group),
    active = tab==="服务与资料" ? "项目服务" : tab;
  const tabs=available.length>1 && <div className="page-tabs">
    <Segments label="记录分类" items={available} value={tab} onChange={g=>{
      setQuery("");setStatus("全部状态");setPage(0);setGroup(g);
    }}/>
  </div>;
  if (view==="resources" && tab==="主机") return <section className="panel records-panel">
    {tabs}<HostInventory snapshot={snapshot} project={project} group={group} setGroup={setGroup} open={open} onRemoved={onRemoved}/>
  </section>;
  const run = active === "运行记录";
  const nameOf = (id: string) =>
    s.projects.find((p) => p.id === id)?.name || snapshot.station.archivedProjectNames?.[id] || (id || "账号级");
  const searchLabel = run ? "搜索巡检、项目或编号" : active === "项目服务" ? "搜索服务名称或编号" : "搜索名称或编号";
  const match = (p: string) => !project || p === project;
  const resources = s.resources.filter(r => r.module === view && r.group === active && match(r.project));
  const source: Resource[] = run
    ? s.runs
        .filter((r) => match(r.project))
        .map((r) => runRecord(r, snapshot.mode))
    : resources;
  const liveImages = view === "images" && snapshot.mode === "live";
  const liveContainers = liveImages && active === "容器清单";
  const liveHostScans = liveImages && active === "主机扫描";
  const liveServices = active === "项目服务" && snapshot.mode === "live";
  const liveDomains = view === "domains" && snapshot.mode === "live";
  const liveBackups = view === "backups" && snapshot.mode === "live";
  const certificates = active === "证书续期";
  const liveCertificates = liveDomains && certificates;
  const dockerHosts = liveContainers || liveHostScans
    ? s.resources.filter(host => match(host.project) && (dockerHost(host) || !!host.sshInventory))
    : [];
  const sshSites = liveDomains ? s.resources.filter(r=>match(r.project) && r.sshInventory).map(r=>r.sshInventory!) : [];
  const scans = liveImages
    ? s.resources.filter(
        (r) =>
          r.module === "images" && r.group === "主机扫描" && match(r.project),
      )
    : [];
  const emptyImageSource = liveImages && !source.length;
  const scanIssues = scans.filter(r => r.status !== "扫描完成");
  const scanReason = [...new Set(scanIssues.map(r => field(r, "采集原因") || r.status))].join("、");
  const completeScan = scans.length > 0 && scanIssues.length === 0;
  const canReviewScan = scans.length > 0 && active !== "主机扫描";
  const unknownInventory =
    emptyImageSource && (active === "主机扫描" || !completeScan);
  const statuses = [...new Set(source.map((r) => r.status))],
    filter = certificates || statuses.includes(status) ? status : "全部状态";
  if (certificates && filter !== allCertificateStatuses && !statuses.includes(filter)) statuses.push(filter);
  const certificateFilter = {project,query,status:filter};
  const rows = certificates ? source.filter(row => certificateRecordMatches(row,certificateFilter)) : source.filter(
    (r) =>
      (filter === "全部状态" || r.status === filter) &&
      [r.name, r.code, r.owner, r.status, run ? nameOf(r.project) : "", ...r.fields.map(([, v]) => v)]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  if (liveCertificates) rows.sort((a,b) =>
    Number(!!b.certificateRenewal?.registration) - Number(!!a.certificateRenewal?.registration));
  if (liveServices) {
    const priority = (r: Resource) => r.status === "异常" || r.status === "未运行" ? 0 : r.status === "正常" ? 2 : 1;
    rows.sort((a, b) => priority(a) - priority(b) || a.name.localeCompare(b.name));
  }
  if (active === "镜像清单" && imageSort !== "默认排序")
    rows.sort((a, b) => {
      const bytes = (r: Resource) =>
        r.checks?.image?.scanOk ? r.checks.image.bytes : null;
      const x = bytes(a),
        y = bytes(b);
      return x == null
        ? y == null
          ? 0
          : 1
        : y == null
          ? -1
          : imageSort === "空间从大到小"
            ? y - x
            : x - y;
    });
  const sshImages =
    liveImages &&
    active === "镜像清单" &&
    source.some((r) => field(r, "引用容器"));
  const extra = sshImages ? ["容器引用", "引用容器"] : contextColumn[active];
  const dockerRows = liveContainers || sshImages;
  const title =
    run
        ? "任务名称"
        : active === "镜像清单"
          ? "镜像 / 版本"
          : "名称 / 对象";
  const headings = liveCertificates
    ? ["域名 / 来源", "证书有效期", certificateExpiryField, "续签接入", ...(!project ? ["所属项目"] : []), "最近记录（北京时间）", "操作"]
    : liveHostScans
    ? ["主机", "所属项目", "扫描状态", "Docker 版本", "本次覆盖", "最近成功采样", "操作"]
    : liveBackups
    ? ["备份对象", "最近恢复点", "核验状态", ...(!project ? ["所属项目"] : []), "最近记录"]
    : liveServices
    ? ["服务 / 检查范围", "巡检结果", "观测依据", ...(!project ? ["所属项目"] : []), "最近采集"]
    : liveDomains
    ? [
        "域名 / 来源",
        "绑定状态",
        "绑定目标",
        "证书状态",
        ...(!project ? ["所属项目"] : []),
        "最近记录",
      ]
    : [
        title,
        "所属项目",
        "状态",
        ...(extra ? [extra[0]] : []),
        dockerRows
          ? active === "镜像清单"
            ? "镜像大小"
            : "所属主机"
          : "责任人 / 执行人",
        run ? "记录时间" : "最近记录",
      ];
  const limit = 12,
    pages = Math.max(1, Math.ceil(rows.length / limit)),
    current = Math.min(page, pages - 1);
  const records = rows
    .slice(current * limit, (current + 1) * limit)
    .map((r) => {
      if (liveCertificates) return certificateInventoryRow(r,nameOf(r.project),!project,open,send,busy);
      if (liveHostScans) {
        const host = dockerHosts.find((item) => item.project === r.project && item.code === r.code);
        return hostScanRecord(r, nameOf(r.project), host, open);
      }
      return {
      id: r.id,
      label: r.name || r.code,
      cells: liveBackups ? [
        <div className="row-identity">
          <span className="record-name">{r.name}</span>
          <small className="record-sub">{r.backupSource === "docker" ? field(r, "容器目录") : r.code}</small>
          <small className="mobile-table-detail">{r.status}</small>
        </div>,
        <span>{field(r, "恢复点") || "待核实"}</span>,
        <Status tone={r.tone} dot>{r.status}</Status>,
        ...(!project ? [nameOf(r.project)] : []),
        <span className="mono muted">{r.time ? dateTime(r.time) : "等待读取"}</span>,
      ] : liveServices ? [
        <div className="row-identity">
          <span className="record-name">{r.name || r.code}</span>
          {r.name && r.name!==r.code && <small className="record-sub">{r.code}</small>}
          <small className="record-sub">{field(r,"检查范围") || field(r,"规则") || "等待接入"}</small>
          {r.status !== "正常" && field(r,"观测依据") && <small className="mobile-table-detail">{field(r,"观测依据")}</small>}
        </div>,
        <Status tone={r.tone} dot>{r.status}</Status>,
        <span className="service-evidence">{field(r,"观测依据") || "等待首次观测"}</span>,
        ...(!project ? [nameOf(r.project)] : []),
        <span className="mono muted">{r.time ? dateTime(r.time,true) : "尚未采集"}</span>,
      ] : liveDomains
        ? [
            <div className="row-identity">
              <span className="record-name">{r.name}</span>
              <small className="record-sub">{field(r, "采集来源") || field(r, "配置来源") || r.code}</small>
            </div>,
            <div className="row-identity"><Status tone={r.tone} dot>{r.status}</Status></div>,
            <div className="row-identity"><span>{field(r,"目标绑定") || field(r,"域名") || field(r,"核验依据") || "待核实"}</span></div>,
            field(r, "证书状态") || "—",
            ...(!project ? [nameOf(r.project)] : []),
            <span className="mono muted">{dateTime(r.time)}</span>,
          ]
        : [
            <div className="row-identity">
              <span className="record-name">{r.name}</span>
              <small className="record-sub" title={r.code}>
                {dockerRows ? r.code.slice(0, 12) : r.code}
              </small>
            </div>,
            nameOf(r.project),
            <Status tone={r.tone} dot>{r.status}</Status>,
            ...(extra
              ? [
                  <span className="cell-extra" title={field(r, extra[1])}>
                    {field(r, extra[1]) ||
                      field(r, "生效来源") ||
                      field(r, "核验依据") ||
                      field(r, "观测") ||
                      "—"}
                  </span>,
                ]
              : []),
            dockerRows
              ? field(r, active === "镜像清单" ? "镜像大小" : "主机") ||
                "待核实"
              : r.owner,
            <span className="mono muted">{r.time ? dateTime(r.time) : "等待读取"}</span>,
          ],
      };
    });
  const recordSearch = <SearchField
    aria-label={searchLabel}
    placeholder={searchLabel}
    className={liveCertificates ? "certificate-search" : liveContainers || liveHostScans ? "inventory-search" : undefined}
    value={query}
    onChange={v=>{setQuery(certificates ? v.slice(0,240) : v);setPage(0);}}
  />;
  const recordStatus = <SelectControl label="记录状态" value={filter}
    onChange={v=>{setStatus(v);setPage(0);}}
    options={["全部状态", ...statuses].map(t=>({value:t,label:t}))}/>;
  return (
    <section className={liveCertificates ? "panel records-panel certificate-records-panel" : "panel records-panel"}>
      {tabs}
      {view==="resources" && <HandoverFiles snapshot={snapshot} project={project} expanded={group==="项目交接"} open={open}/>}
      <div className={liveCertificates ? "list-toolbar certificate-toolbar" : "list-toolbar"}>
        <div className="panel-heading">
          <h2>{active==="项目服务" ? "服务监控" : active}</h2>
          {!unknownInventory && <Counter>{rows.length}</Counter>}
          <ListRefresh label={active}/>
        </div>
        {emptyImageSource ? (<div className="tools">
          <Button
            size="small"
            variant="secondary"
            onClick={() => canReviewScan ? setGroup("主机扫描") : go("station", { group: setupGroup, project })}
          >
            {canReviewScan ? "查看主机扫描" : "查看接入清单"}
          </Button>
        </div>) : liveCertificates ? (
          <div className="certificate-toolbar-tools">
            <div className="certificate-filters">{recordSearch}{recordStatus}</div>
            {snapshot.station.team && <div className="certificate-batch-actions"><CertificateBatchControl
              rows={rows} filter={certificateFilter} recent={snapshot.station.recentCertificateBatches ?? []}
              nameOf={nameOf} send={send} open={open} busy={busy}/></div>}
          </div>
        ) : (
          <div className={liveServices || liveBackups || liveContainers || liveHostScans ? "tools record-filters" : "tools"}>
            {active === "镜像清单" &&
              (!sshImages ||
                source.some((r) => r.checks?.image?.bytes != null)) && (
                <SelectControl
                  label="预计释放空间排序"
                  value={imageSort}
                  onChange={(v) => {
                    setImageSort(v);
                    setPage(0);
                  }}
                  options={["默认排序", "空间从大到小", "空间从小到大"].map(
                    (v) => ({ value: v, label: v }),
                  )}
                />
              )}
            {recordSearch}{recordStatus}
          </div>
        )}
      </div>
      {liveServices && source.length > 0 && <p className="service-coverage">{serviceCoverage(source).text}</p>}
      {records.length ? (
        <RecordTable
          label={active}
          className={
            liveCertificates
              ? "certificate-inventory-table"
              : liveHostScans
              ? "host-scan-table"
              : dockerRows
              ? "docker-table"
              : liveBackups ? "backup-inventory-table"
              : liveServices
                ? "service-inventory-table"
              : liveDomains
                ? "domain-inventory-table"
                : undefined
          }
          headings={headings}
          columnClasses={liveCertificates ? ["certificate-name-col", "certificate-validity-col", "certificate-expiry-col",
            "certificate-channel-col", ...(!project ? ["certificate-project-col"] : []), "certificate-recent-col", "certificate-action-col"] : undefined}
          rows={records}
          open={open}
        />
      ) : emptyImageSource ? (
        <ImageInventoryEmpty
          group={active}
          complete={completeScan}
          reason={scanReason}
        />
      ) : (
        <EmptyState
          title={active==="项目服务" && !source.length ? "当前范围暂无服务巡检" : "当前没有匹配记录"}
          detail={
            active==="项目服务" && !source.length ? "登记接口或容器巡检后，可在这里查看结果。" : liveDomains && !source.length
              ? sshSites.some(v=>v.sites==="unavailable")
                ? "部分主机的站点配置本轮不可读。可在主机详情核对最近盘点与接入权限。"
                : sshSites.length
                  ? certificates ? "本轮未发现可读的站点配置证书。" : "本轮未发现可读的具名 Nginx 或 IIS 站点。"
                  : certificates ? "取得主机配置证书或登记 HTTPS 巡检入口后，可在此查看到期时间。" : "此范围尚无具名站点配置或已登记的 HTTPS 巡检入口。"
              : snapshot.mode === "live" && !source.length
                ? "当前接入源尚未提供这类记录。"
                : "可切换分类、项目或搜索条件。"
          }
        />
      )}
      {!unknownInventory && (
        <div className="table-footer">
          <span>共 {rows.length} 条记录</span>
          <RecordPager page={current} pages={pages} change={setPage}/>
        </div>
      )}
    </section>
  );
}

function ImageInventoryEmpty({
  group,
  complete,
  reason,
}: {
  group: string;
  complete: boolean;
  reason: string;
}) {
  if (group === "容器清单")
    return (
      <EmptyState
        title={complete ? "本次扫描未发现容器" : "尚未取得容器清单"}
        detail={reason ? reason + "。可在「主机扫描」查看最近回执。" : "容器清单按主机快照列出名称、状态和对应镜像。"}
      />
    );
  if (group === "主机扫描")
    return (
      <EmptyState
        title="尚无镜像扫描记录"
        detail="接入主机的只读镜像采集器后，可在这里查看扫描时间、结果和覆盖范围。"
      />
    );
  if (complete)
    return (
      <EmptyState
        title="已完成扫描的主机未发现镜像"
        detail="可在「主机扫描」核对本次覆盖的主机和扫描时间。"
      />
    );
  if (reason)
    return (
      <EmptyState
        title="镜像明细待核对"
        detail={reason + "。可在「主机扫描」查看最近回执。"}
      />
    );
  return (
    <EmptyState
      title="尚未采集镜像明细"
      detail="完成只读镜像扫描后，这里会列出镜像名称、版本和容器引用。"
    />
  );
}

export function Station({
  snapshot,
  project,
  group,
  setGroup,
  send,
  busy,
}: {
  snapshot: Snapshot;
  project: string;
  group: string;
  setGroup: (group: string) => void;
  send: Send;
  busy: boolean;
}) {
  const st = snapshot.station,
    [reset, setReset] = useState(false),
    demo = snapshot.mode === "demo";
  const { policy } = snapshot.data;
  const selectedProjects = snapshot.data.projects.filter((p) => !project || p.id === project);
  const phonePaused = selectedProjects.length > 0 &&
    selectedProjects.every((p) => p.personal) && st.personalVoiceEnabled === false;
  const channels = [
    {
      title: "Codex 进程",
      icon: RiTerminalBoxLine,
      value: st.codex,
      detail: st.codexVersion
        ? "本机 CLI " + st.codexVersion
        : "等待本机进程响应",
    },
    {
      title: "企业微信",
      icon: RiWechat2Line,
      value: st.wecom,
      detail: "项目责任人接收关键及紧急告警",
      receiving: !demo && st.team ? st.memberWecom : undefined,
    },
    {
      title: "语音电话",
      icon: RiPhoneLine,
      value: phonePaused ? "已停用" : st.phone,
      detail: phonePaused ? "当前个人告警通过企业微信发送" : "紧急告警同步呼叫项目责任人",
    },
  ];
  const rows = snapshot.data.projects.map((p) => {
    const config = policy?.overrides?.[p.id];
    return {
      id: p.id,
      label: p.name,
      cells: [
        p.name,
        p.owner,
        p.personal ? "个人接收" : p.backup,
        (config?.key ?? st.keyMinutes) +
          " / " +
          (config?.urgent ?? st.urgentMinutes) +
          " 分钟",
        p.personal ? "仅通知本人 · 企业微信" : "关键发企微，紧急同时拨电话",
      ],
    };
  });
  return (
    <div className="station-view">
      {!demo && (
        <div>
          <Segments
            label="值守与接入栏目"
            items={["值守状态", setupGroup]}
            value={group === setupGroup ? setupGroup : "值守状态"}
            onChange={setGroup}
          />
        </div>
      )}
      {!demo && group === setupGroup ? (
        <ConnectionGuide snapshot={snapshot} project={project} send={send} busy={busy} />
      ) : (
        <>
          {!demo && <WatchPanel station={st} send={send} busy={busy} openGuide={() => setGroup(setupGroup)} />}
          <div className="station-cards">
            {channels.map((x) => (
              <section className="panel station-cell" key={x.title}>
                <span className="tile-icon teal">
                  <x.icon size={18} />
                </span>
                <h2>{x.title}</h2>
                {x.receiving ? <>
                  <Switch size="sm" aria-label="接收我的企微告警" isSelected={x.receiving.enabled}
                    isDisabled={busy} onChange={enabled=>void send("memberWecomNotifications",{enabled})}>
                    接收告警
                  </Switch>
                  <div className="member-notification-status">
                    <Status tone={x.receiving.tone}>{x.receiving.status}</Status>
                    <span>{x.receiving.detail}</span>
                    {x.receiving.needsBinding && <a href="/member#account">绑定企业微信</a>}
                  </div>
                </> : <>
                  <Status tone={x.value === "已连接" ? "good" : "muted"}>{x.value}</Status>
                  <p>{x.detail}</p>
                </>}
              </section>
            ))}
          </div>
          <section className="panel padded">
            <div className="panel-heading">
              <RiCpuLine size={18} />
              <h2>{st.team ? "运行状态" : "本地运行状态"}</h2>
            </div>
            <InfoPairs
              items={[
                [
                  "数据来源",
                  demo
                    ? "本地演示，告警通知回执为模拟记录"
                    : st.team ? "真实数据，按所选监控账号显示采集记录"
                    : "真实数据，按当前项目权限显示云侧与业务采集记录",
                ],
                ...(st.team ? [
                  ["云端调度心跳", st.cloudWorker ? dateTime(st.cloudWorker,true) : "等待首次调度"],
                  ["原值守机心跳", st.worker ? dateTime(st.worker,true) : "等待原值守机上报"],
                ] as [string, string][] : [["后台心跳", dateTime(st.worker)] as [string, string]]),
                [
                  "已登记治理 / 服务探针",
                  (st.jobs ?? 0) + " / " + (st.probes ?? 0),
                ],
                ["启动时间", dateTime(st.since)],
                ["阿里云 ECS 清单", st.ecs],
                ["已接入规则", st.routes + " 条"],
                [
                  "默认接手时限",
                  st.keyMinutes
                    ? "关键 " +
                      st.keyMinutes +
                      " 分钟 / 紧急 " +
                      st.urgentMinutes +
                      " 分钟"
                    : "待配置",
                ],
                [
                  "巡检计划",
                  st.nextRun
                    ? "下次演示巡检 " + dateTime(st.nextRun)
                    : "等待授权采集器上报",
                ],
              ]}
            />
          </section>
          <section className="panel">
            <div className="panel-head">
              <div className="panel-heading">
                <RiTeamLine size={18} />
                <h2>通知责任人</h2>
                <ListRefresh label="通知责任人"/>
              </div>
            </div>
            {rows.length ? (
              <RecordTable
                label="通知责任人"
                headings={[
                  "项目",
                  "首位责任人",
                  "后备值守",
                  "关键 / 紧急接手时限",
                  "通知渠道",
                ]}
                rows={rows}
              />
            ) : (
              <EmptyState
                title="尚未配置项目值守人员"
                detail="接入后可查看项目责任人与后备值守。"
              />
            )}
          </section>
          <details className="panel connection-details">
            <summary>本机接入配置</summary>
            <p>
              {st.team ? "请由值守管理员在运行工作台的设备上配置。下载 " : <>本机配置目录为 <code>{st.configDir}</code>。下载 </>}
              <a
                href="/api/config/example"
                download="integrations.example.json"
              >
                当前接入配置示例
              </a>
              ，在{st.team ? "工作台配置目录" : "该目录"}保存为 <code>integrations.json</code>
              ，填写项目、运维身份和联系人。连接凭据写入同目录的{" "}
              <code>integrations.env</code>，重启工作台服务后生效。
            </p>
            <p>
              企微自建应用使用 <code>OPS_WECOM_CORP_ID</code>、
              <code>OPS_WECOM_AGENT_ID</code> 和 <code>OPS_WECOM_SECRET</code>
              。企微卡片按钮和文字指令的加密回调使用 /callbacks/wecom、OPS_WECOM_CALLBACK_TOKEN
              和 OPS_WECOM_ENCODING_AES_KEY。语音外呼使用{" "}
              <code>OPS_VOICE_KEY_ID</code>、<code>OPS_VOICE_KEY_SECRET</code>、
              <code>OPS_VOICE_TTS_CODE</code>
              ，联系人配置中填写企微成员 ID 和电话号码。
            </p>
            <p>
              ECS 只读清单使用 <code>OPS_ECS_READ_KEY_ID</code> 和{" "}
              <code>OPS_ECS_READ_KEY_SECRET</code>，临时身份还需{" "}
              <code>OPS_ECS_READ_STS_TOKEN</code>。在配置的 <code>ecs</code>{" "}
              数组按项目指定 <code>project</code>、<code>region</code> 与{" "}
              <code>instances</code>。填写 accountId
              后按五分钟间隔读取指定实例。对应 ECS 分组启用{" "}
              <code>cloudMonitor</code> 后读取 CPU 和内存。云监控阈值规则将{" "}
              <code>cloudMetric</code> 设为 <code>cpu</code> 或 <code>mem</code>
              ，阈值单位为 %。账单需另填账期和费用查阅范围。
            </p>
            <p>
              采集器用 <code>OPS_INGEST_TOKEN</code>{" "}
              向本机提交观测、服务及指标。已经核验身份和渠道回执的适配器用独立的{" "}
              <code>OPS_CALLBACK_TOKEN</code> 回写接手或通知结果。平台健康探针为{" "}
              <code>/health</code>，整机断线需由另一台设备监测。
            </p>
          </details>
        </>
      )}
      {demo && (
        <div className="reset-row">
          <span>演练记录保存在本机。</span>
          {reset ? (
            <>
              <span>恢复初始演示数据？</span>
              <Button
                size="small"
                variant="secondary"
                onClick={() => setReset(false)}
              >
                取消
              </Button>
              <Button
                size="small"
                disabled={busy}
                onClick={async () => {
                  if (await send("reset")) setReset(false);
                }}
              >
                确认重置
              </Button>
            </>
          ) : (
            <Button
              size="xs"
              variant="ghost"
              leadingIcon={RiResetLeftLine}
              onClick={() => setReset(true)}
            >
              重置演示
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
