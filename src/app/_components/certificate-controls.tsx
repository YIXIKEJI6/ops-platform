"use client";

import { useState } from "react";
import { Pressable } from "react-aria-components";
import { Button } from "@/components/base/buttons/button";
import { Modal, ModalBody, ModalFooter, ModalHeader } from "@/components/base/modal/modal";
import { Switch } from "@/components/base/switch/switch";
import { allCertificateStatuses, certificateExpiryAt, certificateExpiryField, certificateTriggerLabel } from "@/domain/certificate-scope";
import type { CertificateBatchSubmission, CertificateListFilter, CertificateRenewalResult, Resource } from "@/domain/model";
import { certificateExpiry, dateTime, type Send } from "./catalog";
import { InfoPairs, SelectControl, Status, type DataRow } from "./pieces";

type Preview = { rows: Resource[]; matched: number; filter: CertificateListFilter };
type BatchDialog = {preview: Preview} | {receipt: CertificateBatchSubmission};

export function certificateInventoryRow(row: Resource, projectName: string, showProject: boolean, open: (id: string) => void,
  send: Send, busy: boolean): DataRow {
  const certificate = row.certificateRenewal;
  const expires = certificateExpiryAt(row);
  const date = expires === undefined ? "待核实" : <time dateTime={new Date(expires).toISOString()}>{certificateExpiry(expires)}</time>;
  const validity = <Status tone={row.tone} dot>{row.status}</Status>;
  const source = row.fields.find(([label]) => label === "采集来源" || label === "配置来源")?.[1];
  const dnsFailure = certificate?.failureKind === "dns";
  const channel = certificate?.connected ? "已接入 · " + (certificate.enabled ? "自动续签" : "手动续签") : certificate?.status || "待核对";
  const status = certificate?.state === "healthy" ? "无需续签" : certificate?.status;
  const access = <>
    <span>{channel}</span>
    {certificate?.connected && status !== "手动续签" && <small className="record-sub">{status}</small>}
    {certificate?.failureReason && <small className="record-sub certificate-failure">最近失败 · {certificate.failureReason}</small>}
  </>;
  const action = dnsFailure ? "查看失败原因" : certificate?.state === "unbound" || certificate?.state === "unavailable" ? "查看接入要求" :
    certificate?.state === "observed" ? "查看观测" : certificate?.canRenew ? "立即续签" : "查看详情";
  const renew = action === "立即续签";
  return {id:row.id,label:row.name || row.code,cells:[
    <div className="certificate-identity">
      <span className="record-name">{row.name || row.code}</span>
      {certificate?.registration ? <small className="record-sub">签发任务{!row.name.includes(certificate.domain) && " · " + certificate.domain}</small> :
        source && <small className="record-sub">{source}</small>}
      {certificate?.server && <small className="record-sub">{certificate.server}</small>}
      {showProject && <small className="record-sub certificate-compact-project">项目 · {projectName}</small>}
      <div className="certificate-compact-summary">
        <div>{validity}</div>
        <small className="record-sub">到期（北京时间） · {date}</small>
        <div className="certificate-channel">{access}</div>
      </div>
    </div>,
    validity,
    date,
    <div className="certificate-channel">{access}</div>,
    ...(showProject ? [projectName] : []),
    row.time ? <time dateTime={new Date(row.time).toISOString()}>{certificateExpiry(row.time)}</time> : "尚无记录",
    <Pressable isDisabled={renew && busy} onPress={() => {
      if (renew) void send("certificateRenewNow",{id:row.id,project:row.project});
      else open(row.id);
    }}>
      <Button size="small" variant="secondary" className="certificate-row-action" disabled={renew && busy}
        aria-label={action + " " + (certificate?.domain || row.name || row.code)}>{action}</Button>
    </Pressable>,
  ]};
}

export function CertificateBatchControl({rows, filter, recent, nameOf, send, open, busy}: {
  rows: Resource[];
  filter: CertificateListFilter;
  recent: CertificateBatchSubmission[];
  nameOf: (id: string) => string;
  send: Send;
  open: (id: string) => void;
  busy: boolean;
}) {
  const [dialog,setDialog] = useState<BatchDialog>();
  const draft = dialog && "preview" in dialog ? dialog.preview : undefined;
  const submitted = dialog && "receipt" in dialog ? dialog.receipt : undefined;
  const receipt = submitted ? recent.find(batch => batch.id === submitted.id) ?? submitted : undefined;
  const close = () => setDialog(undefined);
  const checkedCount = draft?.rows.filter(row => row.certificateRenewal?.canRenew).length ?? 0;
  const shownFilter = receipt?.filter ?? draft?.filter ?? filter;
  const scope = [shownFilter.project ? nameOf(shownFilter.project) : "当前监控账号下的全部在用项目",
    shownFilter.query && "搜索「" + shownFilter.query + "」",
    shownFilter.status === allCertificateStatuses ? allCertificateStatuses : "状态「" + shownFilter.status + "」",
    "含所有分页"].filter(Boolean).join(" · ");
  const items = receipt ? receipt.items.map(item => ({...item,
    status:item.result?.status ?? item.status, detail:item.result?.detail ?? item.detail, runId:item.result?.runId,
  })) : draft?.rows.map(row => {
    const certificate = row.certificateRenewal!;
    return {registration:certificate.registration!,project:row.project,domain:certificate.domain,server:certificate.server,
      queued:!!certificate.canRenew,runId:undefined,detail:certificate.failureKind === "dns" ? certificate.failureReason ?? certificate.reason : certificate.reason,
      status:certificate.canRenew ? certificate.failureKind === "dns" ? "DNS 校验待核对" : "待检查" :
        certificate.state === "healthy" ? "无需续签" : certificate.status};
  });
  return <>
    <Button size="small" variant="secondary" disabled={busy || !rows.length} onClick={() => setDialog({preview:{
      rows:rows.filter(row => !!row.certificateRenewal?.registration),matched:rows.length,filter:{...filter,query:filter.query.trim()},
    }})}>
      一键检查并续签
    </Button>
    {!!recent.length && <Button size="small" variant="secondary" disabled={busy} onClick={() => setDialog({receipt:recent[0]})}>最近批量结果</Button>}
    {dialog && <Modal isOpen size="lg" aria-label={receipt ? "批量续签结果" : "一键检查并续签"} isDismissable={!busy || !!receipt}
      isKeyboardDismissDisabled={busy && !receipt} onOpenChange={isOpen => { if (!isOpen) close(); }}>
      <ModalHeader title={receipt ? "批量续签结果" : "一键检查并续签"} description={scope} closeLabel="关闭"
        showCloseButton={!busy || !!receipt}/>
      <ModalBody>
        {receipt && recent.length > 1 && recent.some(batch => batch.id === receipt.id) && <SelectControl
          label="批次结果" value={receipt.id} options={recent.map(batch => ({value:batch.id,
            label:dateTime(batch.at,true) + " · " + batch.items.length + " 项 · " + batch.id.slice(5,13),
          }))} onChange={id => {const batch = recent.find(item => item.id === id); if (batch) setDialog({receipt:batch});}}/>}
        {receipt && <p className="muted">{dateTime(receipt.at,true)} 提交 · {receipt.id}</p>}
        {draft && <p className="muted">匹配 {draft.matched} 条台账记录，包含 {draft.rows.length} 个签发任务，待检查 {checkedCount} 项。实际入口进入续签窗口后才会签发。</p>}
        {draft && draft.matched > draft.rows.length && <p className="muted">其余 {draft.matched - draft.rows.length} 条为站点观测或待接入记录。</p>}
        <ul className="certificate-review-list">
          {items?.map(item => <li key={item.registration}>
              <div>
                <strong>{item.domain}</strong>
                <small>{[nameOf(item.project),item.server].filter(Boolean).join(" · ")}</small>
              </div>
              <div>
                <Status tone={["已续签并生效","无需续签"].includes(item.status) ? "good" : item.queued ? "info" : "muted"}>{item.status}</Status>
                <small>{item.detail}</small>
                {item.runId && <Button size="small" variant="secondary" onClick={() => {close();open(item.runId!);}}>查看执行回执</Button>}
              </div>
            </li>)}
        </ul>
      </ModalBody>
      <ModalFooter>
        <Button variant="secondary" disabled={busy && !receipt} onClick={close}>{receipt ? "关闭" : "取消"}</Button>
        {draft && <Button variant="primary" disabled={busy || !checkedCount} onClick={() => void send(
          "certificateBatchRenew",{...draft.filter,ids:draft.rows.flatMap(row => {
            const certificate = row.certificateRenewal;
            return certificate?.editable && certificate.registration ? [certificate.registration] : [];
          })},result => {if (result.certificateBatch) setDialog({receipt:result.certificateBatch});},
        )}>确认检查并续签</Button>}
      </ModalFooter>
    </Modal>}
  </>;
}

function RenewalResult({label, result, open}: {label: string; result: CertificateRenewalResult; open: (id: string) => void}) {
  return <div className="certificate-result">
    <h4>{label} · {certificateTriggerLabel[result.trigger]}</h4>
    <p><strong>{result.status}</strong> <span className="muted">{dateTime(result.finishedAt ?? result.startedAt,true)}</span></p>
    <p>{result.detail}</p>
    {result.runId && <Button size="small" variant="secondary" onClick={() => open(result.runId!)}>查看执行回执</Button>}
  </div>;
}

export function CertificateDetail({row, projectName, busy, send, open}: {
  row: Resource;
  projectName: string;
  busy: boolean;
  send: Send;
  open: (id: string) => void;
}) {
  const certificate = row.certificateRenewal!;
  const target = {id:row.id,project:row.project};
  const expires = certificateExpiryAt(row);
  const needsAccess = certificate.state === "unbound" || certificate.state === "unavailable";
  const dnsFailure = certificate.failureKind === "dns";
  const binding = row.fields.find(([label]) => label === "绑定目标")?.[1];
  const timing: [string,string][] = [];
  timing.push([certificateExpiryField, expires === undefined ? "待核实" : certificateExpiry(expires)]);
  if (certificate.renewDays !== undefined) timing.push(["续签窗口","到期前 " + certificate.renewDays + " 天"]);
  if (certificate.enabled && certificate.connected) timing.push(["失败告警","剩余 3 天仍未续签时通知负责人"]);
  if (certificate.windowOpensAt) timing.push(["进入续签窗口（北京时间）",certificateExpiry(certificate.windowOpensAt)]);
  if (certificate.nextCheckAt) timing.push(["下一次检查（北京时间）",certificateExpiry(certificate.nextCheckAt)]);
  if (certificate.failureReason) timing.push(["最近失败原因",certificate.failureReason]);
  if (dnsFailure) timing.push(["下一步", `由域名管理员核对公网 DNS 和已登记的签发入口。确认域名校验条件恢复后可手动重试${certificate.enabled ? "，也可等待自动调度" : ""}。`]);
  if (needsAccess) timing.push(["下一步", certificate.state === "unbound" ?
    "由所属项目的值守管理员核对原签发平台、域名校验方式和实际 HTTPS 端口，再登记有权签发及部署的通道。" :
    "由所属项目的值守管理员按处理依据核对签发通道、目标入口和部署权限。"]);
  return <section className="detail-section" aria-label="证书续签">
    <div className="notice-heading">
      <h3>{needsAccess ? "续签接入要求" : "证书续签"}</h3>
      {certificate.registration && <Switch size="sm" aria-label="自动续签" isSelected={certificate.enabled}
        isDisabled={busy || !certificate.editable || !certificate.connected}
        onChange={enabled => void send("certificateAutoRenew",{...target,enabled})}/>}
      {certificate.registration && <span className="muted">自动续签</span>}
    </div>
    <InfoPairs items={[
      ...(needsAccess ? [["所属项目",projectName] as [string,string]] : []),
      ["续签接入",certificate.status],
      ...(certificate.server || needsAccess ? [[certificate.registration ? "签发执行器" : "采集服务器 / IP",certificate.server || "待核对"] as [string,string]] : []),
      ...(binding && certificate.state === "unbound" ? [["采集侧绑定",binding] as [string,string]] : []),
      [needsAccess ? "当前阻碍" : "处理依据",certificate.reason],
      ...timing,
    ]}/>
    {(certificate.canRenew || certificate.canCheck || certificate.linkedRegistration) && <div className="certificate-actions">
      {certificate.canCheck && <Button size="small" variant="secondary" disabled={busy}
        onClick={() => void send("certificateChannelCheck",target)}>核对签发通道</Button>}
      {certificate.canRenew && <Button size="small" variant={dnsFailure ? "secondary" : "primary"} disabled={busy}
        onClick={() => void send("certificateRenewNow",target)}>{dnsFailure ? "条件恢复后重试" : "立即续签"}</Button>}
      {certificate.linkedRegistration && <Button size="small" variant="secondary"
        onClick={() => open(certificate.linkedRegistration!)}>查看签发任务</Button>}
    </div>}
    {!!certificate.endpoints?.length && <div className="certificate-result" aria-label="登记入口 TLS 复查">
      <h4>登记入口 TLS 复查</h4>
      <ul className="certificate-review-list">{certificate.endpoints.map(entry => {
        const ip = entry.ip?.includes(":") ? "[" + entry.ip + "]" : entry.ip;
        const address = [ip,entry.port].filter(Boolean).join(":");
        return <li key={entry.name}>
          <div>
            <strong>{entry.name}</strong>
            <small>{[certificate.domain,address].filter(Boolean).join(" · ")}</small>
          </div>
          <div>
            <Status tone={entry.verified ? "good" : "warn"}>
              {entry.verified ? "TLS 校验通过" : entry.fingerprint ? "TLS 校验未通过" : "待取得握手证据"}
            </Status>
            {entry.expiresAt && <small>到期 {certificateExpiry(entry.expiresAt)}</small>}
            {entry.fingerprint && <small className="mono certificate-fingerprint" title="SHA-256">{entry.fingerprint}</small>}
          </div>
        </li>;
      })}</ul>
    </div>}
    {certificate.requested && <RenewalResult label="最近发起" result={certificate.requested} open={open}/>}
    {certificate.automatic && <RenewalResult label="最近自动检查" result={certificate.automatic} open={open}/>}
  </section>;
}
