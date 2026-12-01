"use client";
import { useState } from "react";
import {
  RiAlarmWarningLine,
  RiArrowRightSLine,
  RiFileCopyLine,
  RiHistoryLine,
  RiPhoneLine,
  RiRefreshLine,
  RiSparklingLine,
  RiWechat2Line,
} from "@remixicon/react";
import { IncidentResponse } from "./incident-response";
import { runRecord } from "./run-record";
import { RiskForm } from "./risk-form";
import { DetailSheet } from "@/components/lii/detail-sheet/detail-sheet";
import { Button } from "@/components/base/buttons/button";
import { Textarea } from "@/components/base/textarea/textarea";
import { Switch } from "@/components/base/switch/switch";
import { displayAuditRecord } from "@/domain/audit-record";
import { canOperateIncident, incidentClosure, incidentPersonName, isActiveIncident, type Incident, type Resource, type Snapshot } from "@/domain/model";
import { incidentLocationLines } from "@/domain/incident-location";
import { memberSshDiskRuleName } from "@/domain/monitoring";
import { clientConfirmed } from "@/domain/verification-evidence";
import { collectedAcrossRestart, hostObservation, isEcsRecord, isManagedHost, managedHostId } from "@/domain/host-observation";
import { hostCapacityDisplayRows } from "@/domain/storage-display";
import { certificateExpiry, dateTime, time, type IncidentEntry, type Navigate, type Send } from "./catalog";
import { Avatar, InfoPairs, Segments, SelectControl, Status } from "./pieces";

type Props = {
  snapshot: Snapshot;
  id: string;
  entry?: IncidentEntry;
  send: Send;
  busy: boolean;
  close: () => void;
  open: (id: string) => void;
  go: Navigate;
  inform: (s: string) => void;
};
export function Detail(props: Props) {
  const { snapshot, id, close } = props,
    s = snapshot.data;
  const incident = s.incidents.find((a) => a.id === id),
    run = s.runs.find((a) => a.id === id);
  const r: Resource | undefined =
    s.resources.find((a) => a.id === id) ||
    (run ? runRecord(run, snapshot.mode) : undefined);
  const title =
    incident?.guide?.headline ?? incident?.title ?? r?.name ?? "记录详情";
  const reference = r?.module === "audit" ? displayAuditRecord(r).target : r?.code;
  const description = [
    incident?.id || reference || id,
    s.projects.find((p) => p.id === (incident?.project ?? r?.project))?.name ??
      snapshot.station.archivedProjectNames?.[incident?.project ?? r?.project ?? ""] ??
      (r?.module==="audit" && !r.project ? "工作台" : "账号级"),
    snapshot.mode === "demo" ? "演示记录" : "接入数据",
  ].join(" · ");
  return (
    <DetailSheet
      open
      onOpenChange={(v) => {
        if (!v) close();
      }}
      title={title}
      titleAction={snapshot.mode === "live" && r?.module === "backups" && r.execution && (!r.action || (r.execution.lastStep && !r.execution.held)) && (
        <Button className="section-refresh" size="small" variant="secondary" leadingIcon={RiRefreshLine} disabled={props.busy}
          onClick={() => props.send("job", {id: r.id, operation: "inspect"})}>
          刷新备份清单
        </Button>
      )}
      description={description}
      size="lg"
      className="ops-detail"
    >
      {incident ? (
        <IncidentBody key={id + "/" + (props.entry ?? "")} a={incident} {...props} />
      ) : r ? (
        <RecordBody key={id} r={r} {...props} />
      ) : (
        <p>此数据源中没有这条记录。</p>
      )}
    </DetailSheet>
  );
}

function IncidentBody({
  a,
  snapshot,
  send,
  busy,
  inform,
  open,
  go,
  entry,
}: Props & { a: Incident }) {
  const [tab, setTab] = useState("处置概况");
  const demo = snapshot.mode === "demo",
    closed = !isActiveIncident(a);
  const mayAct = canOperateIncident(a, snapshot.station.operator, demo);
  const diskRule = a.rule === memberSshDiskRuleName && snapshot.monitoring?.rules.find(r=>
    r.memberSsh && r.project===a.project && r.target===a.target);
  const ruleLink = diskRule && <Button size="xs" variant="ghost" trailingIcon={RiArrowRightSLine}
    onClick={() => go("alerts",{project:a.project,group:diskRule.preflight.state==="pending" ? "precheck" : "rules",id:diskRule.id})}>
    查看告警规则
  </Button>;
  const act = (action: string) => send(action, { id: a.id });
  const locations = incidentLocationLines(a);
  async function copy() {
    const lines = [
      a.id + " " + a.title,
      "对象 " + a.target,
      ...locations,
      "级别 " + a.level,
      ...a.observations
        .slice(-5)
        .map((o) => dateTime(o.at) + " " + o.source + " " + o.detail),
    ];
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      inform("已复制告警证据");
    } catch {
      inform("未取得剪贴板权限，可选中观测文字复制。");
    }
  }
  const seen = a.notices.filter((n) => n.stage === "首发");
  const closure = incidentClosure(a);
  const myClosure = !snapshot.station.team && !demo && mayAct && closure?.actor === snapshot.station.operator;
  const closureReceipt = closure && a.notices.find((n) => n.stage === "关闭回执" && n.closure?.reviewedAt === closure.at);
  const notices = closureReceipt ? [closureReceipt, ...a.notices.filter((n) => n !== closureReceipt)] : a.notices;
  return (
    <div className="detail-content">
      <div className="detail-badges">
        <Status tone={a.level === "紧急" ? "bad" : "warn"} dot>
          {a.level}
        </Status>
        <Status
          tone={a.status === "已解除" ? "muted" : closed ? "good" : a.status === "处理中" ? "info" : "warn"}
        >
          {a.status}
        </Status>
      </div>
      <p className="incident-target">
        {a.target}
        {a.assignee && <span> · {incidentPersonName(a, a.assignee)}已接手</span>}
      </p>
      <ul className="alert-locations detail-locations" aria-label="服务器与入口">
        {locations.map((line, index) => <li key={index}>{line}</li>)}
      </ul>
      <Segments
        label="告警详情分类"
        items={["处置概况", "通知记录", "处理时间线", "事件信息"]}
        value={tab}
        onChange={setTab}
      />
      {tab === "事件信息" && (
        <InfoPairs
          items={[
            ["监控对象", a.target],
            ["触发规则", <>{a.monitoring ? a.title : a.rule} {ruleLink}</>],
            [
              "责任人",
              <span className="person">
                <Avatar name={incidentPersonName(a, a.owner)} />
                {incidentPersonName(a, a.owner)}
              </span>,
            ],
            ["后备值守", incidentPersonName(a, a.backup)],
            ["接手人", incidentPersonName(a, a.assignee) || "等待接手"],
            ["首次 / 最近", dateTime(a.first) + " / " + time(a.last)],
            ["累计触发", a.count + " 次"],
            [
              "接手时限",
              a.awaitingDispatch
                ? "等待通知渠道受理"
                : dateTime(a.deadline) + (a.escalated ? " · 已升级至后备" : ""),
            ],
            [
              "首发渠道",
              seen.map((n) => n.channel + " · " + n.status).join("，") ||
                "暂无首发记录",
            ],
          ]}
        />
      )}
      {tab === "处置概况" && (
        <>
          {ruleLink}
          <IncidentResponse
            a={a}
            entry={entry}
            mayAct={mayAct}
            mine={demo || a.assignee === snapshot.station.operator}
            demo={demo}
            busy={busy}
            send={send}
            open={open}
          />
          {myClosure && <div className="notice-heading">
            <span>企微关闭回执 · {closureReceipt?.status ?? "尚无发送记录"}</span>
            <Button size="xs" variant="secondary" onClick={() => setTab("通知记录")}>查看通知记录</Button>
          </div>}
          <details className="incident-extra">
            <summary>最近观测与修复记录</summary>
            <section className="detail-section">
              {a.observations
                .slice(-3)
                .reverse()
                .map((o, i) => (
                  <div className="evidence" key={o.at + "-" + i}>
                    <div>
                      <Status
                        tone={
                          o.status === "恢复"
                            ? "good"
                            : o.status === "异常"
                              ? "bad"
                              : "warn"
                        }
                      >
                        {o.status}
                      </Status>
                      <small>
                        {o.source} · {time(o.at, true)}
                      </small>
                    </div>
                    <p>{o.detail}</p>
                  </div>
                ))}
              {a.repair && (
                <div className="evidence">
                  <strong>单步自动修复 · {a.repair.result}</strong>
                  <p>{a.repair.detail}</p>
                </div>
              )}
            </section>
          </details>
          <details className="incident-extra">
            <summary>Codex 辅助排查</summary>
            <section className="detail-section">
              {a.analysis ? (
                <pre className="analysis-text">{a.analysis}</pre>
              ) : (
                <p>根据本单的观测、触发记录和处置证据生成排查摘要。</p>
              )}
              <div className="action-wrap">
                <Button
                  disabled={
                    busy || snapshot.station.codex !== "已连接" || !mayAct
                  }
                  variant="secondary"
                  leadingIcon={RiSparklingLine}
                  onClick={() => act("analyze")}
                >
                  {busy ? "处理中…" : a.analysis ? "重新分析" : "分析告警"}
                </Button>
                <Button
                  variant="ghost"
                  size="small"
                  leadingIcon={RiFileCopyLine}
                  onClick={copy}
                >
                  复制证据
                </Button>
              </div>
            </section>
          </details>
        </>
      )}
      {tab === "处置概况" &&
        !demo &&
        !snapshot.station.team && ["实例到期", "云侧欠费"].includes(a.rule) &&
        a.status === "处理中" &&
        a.assignee === snapshot.station.operator &&
        (a.handledAt ? (
          <p>已登记云侧处理，等待有效观测复核。</p>
        ) : (
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => act("riskHandled")}
          >
            登记云侧已处理
          </Button>
        ))}
      {tab === "通知记录" && (
        <section className="detail-section">
          {a.personalCardPreview && <details className="incident-extra">
            <summary>预览发给我的企微处置卡</summary>
            <section className="detail-section">
              <strong>{a.personalCardPreview.title}</strong>
              <p className="pending-card-body">{a.personalCardPreview.body}</p>
              <small>卡片按钮　{a.personalCardPreview.button}</small>
            </section>
          </details>}
          <div className="notice-heading">
            <h3>逐渠道回执</h3>
            {myClosure && (!closureReceipt || ["失败", "未配置", "已取消"].includes(closureReceipt.status)) && (
              <Button variant="secondary" size="small" disabled={busy}
                onClick={() => send("sendClosureReceipt", {id: a.id, reviewedAt: closure!.at})}>补发关闭回执给我</Button>
            )}
            {!snapshot.station.team && !demo && mayAct && !closed && a.guide && (
              <Button
                variant="secondary"
                size="small"
                disabled={busy}
                onClick={() =>
                  send("sendIncidentCard", {
                    id: a.id,
                    revision: a.guide!.revision,
                  })
                }
              >
                发送处置卡给我
              </Button>
            )}
          </div>
          {notices.map((n) => (
            <div className="notice-item" key={n.id}>
              <span className="tile-icon teal">
                {n.channel === "企业微信" ? (
                  <RiWechat2Line size={17} />
                ) : (
                  <RiPhoneLine size={17} />
                )}
              </span>
              <div>
                <strong>
                  {n.channel} · {incidentPersonName(a, n.person)}
                </strong>
                <small>
                  {n.stage} · {time(n.at, true)}
                </small>
                <p>{n.detail}</p>
                {n.clientReceipt && <small>{incidentPersonName(a, n.clientReceipt.actor)} 已于 {dateTime(n.clientReceipt.at, true)} 确认在企微收到此消息。</small>}
                {!demo && n.channel === "企业微信" && n.person === snapshot.station.operator && n.providerId &&
                  ["接口受理", "已送达"].includes(n.status) && !clientConfirmed(n) &&
                  <Button size="xs" variant="secondary" disabled={busy}
                    onClick={() => send("confirmWecomReceived", { id: a.id, noticeId: n.id })}>我已在企微收到这条通知</Button>}
                {n.pendingCard && (
                  <details className="incident-extra">
                    <summary>预览待发企微卡片</summary>
                    <strong>{n.pendingCard.title}</strong>
                    <p className="pending-card-body">{n.pendingCard.body}</p>
                  </details>
                )}
              </div>
              <Status
                tone={
                  [
                    "接口受理",
                    "模拟送达",
                    "模拟接听",
                    "已送达",
                    "已接听",
                  ].includes(n.status)
                    ? "info"
                    : "warn"
                }
              >
                {n.status}
              </Status>
            </div>
          ))}
        </section>
      )}
      {tab === "处理时间线" && (
        <section className="detail-section">
          <h3>处理与观测记录</h3>
          <ol className="timeline">
            {[
              ...a.history,
              ...a.observations.map((o) => ({
                at: o.at,
                title: o.source + " · " + o.status,
                detail: o.detail,
              })),
            ]
              .sort((x, y) => y.at - x.at)
              .map((h, i) => (
                <li key={i}>
                  <small>{dateTime(h.at)}</small>
                  <b>{h.title}</b>
                  <p>{h.detail}</p>
                </li>
              ))}
          </ol>
        </section>
      )}
    </div>
  );
}
function RecordBody({
  r,
  snapshot,
  send,
  busy,
  open,
  inform,
}: Props & { r: Resource }) {
  const receipt = r.taskReceipt;
  const summaryFields = ["观测依据", "运行 / 最少副本"];
  const logFields = ["业务核验时间（北京时间）", "业务核验记录"];
  const serviceSettings = receipt ? r.fields.filter(([key]) => !summaryFields.includes(key) && !logFields.includes(key)) : [];
  const host = r.sshSnapshot,
    last = host?.samples.at(-1);
  const observation = hostObservation(r);
  const otherHostRecords=isManagedHost(r) ? snapshot.data.resources.filter(peer=>peer.id!==r.id && peer.project===r.project &&
    isManagedHost(peer) && managedHostId(peer)===managedHostId(r)) : [];
  const network: Resource["fields"] = [];
  if (r.group === "ECS 主机") {
    const readField = (label: string) => r.fields.find(([key]) => key === label)?.[1];
    const privateIp = host?.privateIp || readField("私网 IP");
    const publicIp = host?.publicIp || readField("公网 IP");
    const connection = r.sshMonitor?.connectionAddress;
    if (privateIp) network.push(["私网 IP", privateIp]);
    if (publicIp) network.push(["公网 IP", publicIp]);
    if (connection && !network.some(([, value]) => value.split("、").includes(connection)))
      network.push(["SSH 连接地址", connection]);
    if (!network.length) network.push(["IP 地址", "暂未取得"]);
  }
  const audit = r.module === "audit" ? displayAuditRecord(r) : undefined;
  const fields = audit ? audit.fields : r.group === "ECS 主机"
    ? r.fields.filter(([key]) => key !== "私网 IP" && key !== "公网 IP")
    : r.fields;
  const unlockCommand = r.sshMonitor?.status === "等待解锁" &&
    /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(r.project) && /^i-[a-z0-9]+$/.test(r.code)
    ? `/usr/bin/python3 "$HOME/Library/Application Support/YunxunOps/current/server/ssh-monitor-transport.py" --unlock ${r.project} ${r.code}` : "";
  const plan =
    r.group === "运行记录"
      ? snapshot.data.runs.find((run) => run.id === r.id)?.schedule
      : undefined;
  const related =
    plan?.linkedId && snapshot.data.runs.some((run) => run.id === plan.linkedId)
      ? plan.linkedId
      : undefined;
  const lastInspection=snapshot.station.inspections?.plans.find(p=>p.id===r.id)?.last;
  const inspectionId=snapshot.data.runs.find(x=>x.id===r.id)?.inspectionPlan;
  const parentInspection=snapshot.station.inspections?.plans.find(p=>p.id===inspectionId);
  const [confirm, setConfirm] = useState(false),
    [choice, setChoice] = useState(""),
    [scope, setScope] = useState("申请范围");
  const [revisedOp, setRevisedOp] = useState(r.name),
    [revisedTarget, setRevisedTarget] = useState(r.application?.target ?? ""),
    [reason, setReason] = useState("");
  const [riskForm, setRiskForm] = useState(false);
  const [inPlace, setInPlace] = useState(false),
    [confirmedTarget, setConfirmedTarget] = useState("");
  const approval = r.action === "审批申请",
    decision = approval || r.action === "审批演练切换",
    modify = r.action === "修订并重提" || r.action === "登记人工核对";
  const save = async (value: string) => {
    if (
      await send(
        r.id.startsWith("ssh/")
          ? "checkHost"
          : r.execution
            ? "job"
            : r.group === "运行记录"
              ? "reviewRun"
              : "resource",
        {
          ...(r.execution
            ? {
                expectedTime: r.time,
                operation:
                  r.execution.held || (r.module === "backups" && !r.execution.lastStep) ? "inspect" : r.execution.lastStep === "switch"
                    ? "switch"
                    : "manual",
                ...(r.module === "backups" && !r.execution.held && ["restore", "backup"].includes(r.execution.lastStep ?? "")
                  ? {confirmedStep: r.execution.lastStep} : {}),
              }
            : {}),
          id: r.id,
          expected: r.action,
          project: r.project,
          target:
            r.action === "修订并重提" && snapshot.mode === "live"
              ? revisedTarget
              : r.code,
          ...(snapshot.mode === "live" && r.action === "修订并重提"
            ? { operation: revisedOp }
            : {}),
          ...(value === "拒绝" ? { reason } : {}),
          choice: value,
          scope,
        },
      )
    ) {
      setConfirm(false);
      setChoice("");
    }
  };
  return (
    <div className="detail-content">
      <div className="detail-badges">
        <Status tone={r.tone} dot>
          {r.dockerService && r.status === "无数据" ? "容器健康待核实" : r.status}
        </Status>
        {otherHostRecords.map(peer=><Button key={peer.id} size="small" variant="secondary" onClick={()=>open(peer.id)}>
          {isEcsRecord(peer) ? "查看 ECS 实例" : "查看 SSH 登记"}{otherHostRecords.length>1 && " · "+peer.name}
        </Button>)}
        {lastInspection &&
          <Button size="small" variant="secondary" onClick={()=>open(lastInspection.id)}>查看最近巡检结果</Button>}
        {parentInspection &&
          <Button size="small" variant="secondary" onClick={()=>open(parentInspection.id)}>查看所属计划</Button>}
      </div>
      {r.certificateRenewal && (
        <section className="detail-section" aria-label="证书续签">
          <div className="notice-heading">
            <h3>自动续签</h3>
            <Switch size="sm" aria-label="自动续签" isSelected={r.certificateRenewal.enabled}
              isDisabled={busy || !r.certificateRenewal.editable}
              onChange={enabled=>void send("certificateAutoRenew",{id:r.id,project:r.project,enabled})}/>
          </div>
          <InfoPairs items={[
            ["续签状态",r.certificateRenewal.status],
            ...(r.certificateRenewal.enabled && r.certificateRenewal.connected && r.certificateRenewal.renewDays !== undefined ? [
              ["续签时间","到期前 "+r.certificateRenewal.renewDays+" 天起"] as [string,string],
              ["失败告警","剩余 3 天仍未续签时通知负责人"] as [string,string],
            ] : []),
            ...(r.certificateRenewal.windowOpensAt ? [["进入续签窗口（北京时间）",certificateExpiry(r.certificateRenewal.windowOpensAt)] as [string,string]] : []),
            ...(r.certificateRenewal.nextCheckAt ? [["下一次检查（北京时间）",certificateExpiry(r.certificateRenewal.nextCheckAt)] as [string,string]] : []),
            ...(r.certificateRenewal.expiresAt && !fields.some(([key])=>key==="到期时间（北京时间）") ?
              [["到期时间（北京时间）",certificateExpiry(r.certificateRenewal.expiresAt)] as [string,string]] : []),
            ...(r.certificateRenewal.failureAt ? [["最近一次续签异常",dateTime(r.certificateRenewal.failureAt,true)] as [string,string]] : []),
            ...(r.certificateRenewal.failureReason ? [["失败原因",r.certificateRenewal.failureReason] as [string,string]] : []),
          ]}/>
          {r.certificateRenewal.canRenew && <Button size="small" variant="primary" disabled={busy}
            onClick={()=>void send("certificateRenewNow",{id:r.id,project:r.project})}>一键续签</Button>}
        </section>
      )}
      <InfoPairs
        items={[
          audit ? ["操作人", audit.name] : ["负责人 / 执行人", r.owner || "待登记"],
          ...(audit?.userid ? [["企业微信账号", audit.userid] as [string,string]] : []),
          [r.module==="audit" ? "操作时间" : "最近记录", r.time ? dateTime(r.time,r.module==="audit") : "尚无观测"],
          ...network,
          ...(receipt ? fields.filter(([key]) => summaryFields.includes(key)) : fields).map(([key,value]):[string,string]=>
            key==="到期时间（北京时间）" && r.certificateRenewal?.expiresAt ? [key,certificateExpiry(r.certificateRenewal.expiresAt)] : [key,value]),
        ]}
      />
      {host && last && (
        <section className="detail-section">
          <h3>{r.sshMonitor ? "最近主机读数" : "SSH 单次只读实测"}</h3>
          <InfoPairs items={[
            ["采样时间", dateTime(last.at, true) + (r.sshMonitor && !observation.active ? " · 历史快照" : "") +
              " · 共 " + host.samples.length + " 个样本"],
            ...hostCapacityDisplayRows(host, last),
            ["运行时长", Math.floor(host.uptimeSeconds / 86400) + " 天"],
            ...(host.runningContainers === undefined ? [] :
              [["运行中的 Docker 容器", host.runningContainers + " 个"] as [string, string]]),
          ]} />
        </section>
      )}
      {receipt && <section className="detail-section">
        <div className="notice-heading">
          <h3>业务任务核验</h3>
          <Status tone={receipt.status === "已完成" ? "good" : receipt.status === "已失败" ? "bad" : "warn"}>
            {receipt.status}
          </Status>
        </div>
        <p>{receipt.detail}</p>
        <InfoPairs items={[
          ...(receipt.taskId ? [["指定任务", receipt.taskId] as [string, string]] : []),
          ...(receipt.checkedAt ? [["最近查询", dateTime(receipt.checkedAt, true)] as [string, string]] : []),
          ...(receipt.completedAt ? [["任务完成时间", dateTime(receipt.completedAt, true)] as [string, string]] : []),
          ...(receipt.lastConfirmed ? [["上次取得的终态", dateTime(receipt.lastConfirmed.checkedAt, true) + " · " + receipt.lastConfirmed.status] as [string, string]] : []),
          ...r.fields.filter(([key]) => logFields.includes(key)),
        ]} />
        {receipt.canCheck && <Button size="small" variant="secondary" disabled={busy}
          onClick={() => send("checkTaskReceipt", {project:r.project, target:r.code, taskId:receipt.taskId})}>
          核验这笔任务
        </Button>}
      </section>}
      {serviceSettings.length > 0 && <details className="incident-extra">
        <summary>服务配置与巡检规则</summary>
        <InfoPairs items={serviceSettings} />
      </details>}
      {r.sshMonitor && <section>
        <h3>主机持续采集</h3>
        <InfoPairs items={[
          ["状态", observation.label], ["采集周期", r.sshMonitor.seconds + " 秒"],
          ...(r.sshMonitor.collector ? [["采集方式", r.sshMonitor.collector === "独立进程" ? "本机独立只读采集器" : "随工作台运行"] as [string, string]] : []),
          ...(r.sshMonitor.sessionAt ? [["最近建立连接", dateTime(r.sshMonitor.sessionAt, true)] as [string, string]] : []),
          ...(collectedAcrossRestart(r, snapshot.station.since) ? [["工作台重启后", "原连接已取得新读数"] as [string, string]] : []),
          ...(r.sshMonitor.status !== "采集中" ? [["连接情况", r.sshMonitor.detail] as [string, string]] : []),
          ["成功轮次", String(r.sshMonitor.reads)], ["最近成功", r.sshMonitor.lastRead ? dateTime(r.sshMonitor.lastRead, true) : "等待第一轮"],
          ["Docker 清单", r.sshMonitor.dockerIssue || (observation.currentDocker ? "本轮已核验" : "请核对最近成功读取的时间")],
          ...(r.sshMonitor.nginxAttempt ? [["Nginx 入口巡检", dateTime(r.sshMonitor.nginxAttempt,true) + " · " + (r.sshMonitor.nginxIssue || "已完成主机盘点") ] as [string,string]] : []),
        ]} />
        {unlockCommand && <details className="ssh-unlock">
          <summary>重新连接主机</summary>
          <p>在值守 Mac 的终端运行下方命令并输入 SSH 密码。本次采集进程仅在内存中保留密码，用于同一主机的短时断线重连。采集器重启后请重新解锁。</p>
          <code>{unlockCommand}</code>
          <Button variant="secondary" size="small" leadingIcon={RiFileCopyLine} onClick={async () => {
            try { await navigator.clipboard.writeText(unlockCommand); inform("已复制本机解锁命令"); }
            catch { inform("可选中上方命令复制。"); }
          }}>复制解锁命令</Button>
        </details>}
      </section>}
      {r.dockerInventory && (
        <section>
          <h3>主机与 Docker 环境</h3>
          <InfoPairs
            items={[
              ["操作系统", r.dockerInventory.operatingSystem],
              ["内核", r.dockerInventory.kernel],
              ["Docker Engine", r.dockerInventory.engine],
              [
                "容器",
                r.dockerInventory.containers +
                  " 个，其中 " +
                  r.dockerInventory.running +
                  " 个运行中",
              ],
              ["本机镜像", r.dockerInventory.images + " 个"],
              ["Docker 采样时间", dateTime(r.dockerInventory.at, true)],
            ]}
          />
        </section>
      )}
      {related && (
        <Button variant="secondary" onClick={() => open(related)}>
          {plan?.kind === "漏跑记录" ? "查看补跑结果" : "查看原漏跑记录"}
        </Button>
      )}
      {r.riskScope &&
        (snapshot.mode === "demo" || snapshot.station.administratorsView) && (
          <Button variant="secondary" onClick={() => setRiskForm(true)}>
            配置监测范围
          </Button>
        )}
      {riskForm && r.riskScope && (
        <RiskForm
          row={r}
          members={snapshot.station.members ?? []}
          send={send}
          busy={busy}
          close={() => setRiskForm(false)}
        />
      )}
      {r.alertId && (
        <Button
          className="linked-alert"
          variant="secondary"
          leadingIcon={RiAlarmWarningLine}
          trailingIcon={RiArrowRightSLine}
          onClick={() => open(r.alertId!)}
        >
          关联告警 {r.alertId}
        </Button>
      )}
      {snapshot.mode === "live" && r.execution?.allowInPlace && (
        <section className="detail-section">
          <h3>原地恢复</h3>
          {!inPlace ? (
            <Button
              variant="secondary"
              disabled={busy}
              onClick={() => setInPlace(true)}
            >
              核对原地恢复范围
            </Button>
          ) : (
            <div className="confirm-box">
              <p>
                这项操作会覆盖原对象。请核对上方影响项目与恢复点，输入对象编号{" "}
                {r.code} 确认。
              </p>
              <Textarea
                label="确认对象编号"
                value={confirmedTarget}
                onChange={setConfirmedTarget}
              />
              <div className="action-wrap">
                <Button
                  disabled={busy || confirmedTarget !== r.code}
                  onClick={async () => {
                    if (
                      await send("job", {
                        id: r.id,
                        expectedTime: r.time,
                        operation: "inplace",
                        confirmTarget: confirmedTarget,
                      })
                    ) {
                      setInPlace(false);
                      setConfirmedTarget("");
                    }
                  }}
                >
                  批准原地恢复
                </Button>
                <Button variant="ghost" onClick={() => setInPlace(false)}>
                  取消
                </Button>
              </div>
            </div>
          )}
        </section>
      )}
      {r.history && (
        <section className="detail-section">
          <h3>
            <RiHistoryLine size={16} />
            办理记录
          </h3>
          <ol className="timeline">
            {[...r.history].reverse().map((h, i) => (
              <li key={i}>
                <small>{dateTime(h.at)}</small>
                <b>{h.title}</b>
                <p>{h.detail}</p>
              </li>
            ))}
          </ol>
        </section>
      )}
      {r.action &&
        (snapshot.mode === "demo" ||
          r.module === "access" ||
          r.group === "运行记录" ||
          r.execution ||
          r.id.startsWith("ssh/")) && (
          <section className="detail-section">
            <h3>{snapshot.mode === "live" ? "处理记录" : "演练操作"}</h3>
            {!confirm ? (
              <Button disabled={busy} onClick={() => setConfirm(true)}>
                {r.action}
              </Button>
            ) : (
              <div className="confirm-box">
                <strong>{r.action}</strong>
                <p>
                  {snapshot.mode === "demo"
                    ? "结果会写入当前演示记录和操作审计。"
                    : r.execution
                      ? "执行前重新核验对象和授权，完成后独立复查。"
                      : r.group === "运行记录"
                        ? "核对依据和操作者会随原运行记录保存。"
                        : "本次权限变更会写入项目审计。"}
                </p>
                {r.action === "修订并重提" && snapshot.mode === "live" && (
                  <>
                    <SelectControl
                      label="修订申请动作"
                      value={revisedOp}
                      onChange={setRevisedOp}
                      options={[
                        "查询项目服务",
                        "处置项目服务",
                        "查阅项目审计",
                        "查阅项目费用",
                        "治理指定对象",
                        "切换恢复对象",
                        "原地恢复",
                        "整机操作",
                      ].map((v) => ({ label: v, value: v }))}
                    />
                    <Textarea
                      label="申请的资源编号"
                      value={revisedTarget}
                      onChange={setRevisedTarget}
                      maxLength={80}
                    />
                  </>
                )}
                {approval && snapshot.mode === "live" && (
                  <Textarea
                    label="驳回原因（驳回时填写）"
                    value={reason}
                    onChange={setReason}
                    maxLength={200}
                  />
                )}
                {modify && (
                  <Textarea
                    label={r.group === "运行记录" ? "核对依据" : "修订用途"}
                    value={choice}
                    onChange={setChoice}
                    maxLength={200}
                    placeholder={
                      r.group === "运行记录"
                        ? "填写核查证据与结果"
                        : "填写新的申请用途"
                    }
                  />
                )}
                {approval && (
                  <SelectControl
                    label="核准范围"
                    value={scope}
                    onChange={setScope}
                    options={[
                      { value: "申请范围", label: "按申请范围核准" },
                      { value: "仅查询", label: "仅核准查询" },
                    ]}
                  />
                )}
                <div className="action-wrap">
                  <Button
                    disabled={busy || (modify && choice.trim().length < 2)}
                    onClick={() => save(decision ? "批准" : choice)}
                  >
                    {decision
                      ? "批准本次操作"
                      : snapshot.mode === "live"
                        ? "确认操作"
                        : "确认演练"}
                  </Button>
                  {decision && (
                    <Button
                      disabled={busy}
                      variant="secondary"
                      onClick={() => save("拒绝")}
                    >
                      驳回
                    </Button>
                  )}
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setConfirm(false)}
                  >
                    取消
                  </Button>
                </div>
              </div>
            )}
          </section>
        )}
    </div>
  );
}
