"use client";
import { useState } from "react";
import { RiArrowRightLine, RiRefreshLine } from "@remixicon/react";
import { Button } from "@/components/base/buttons/button";
import { Textarea } from "@/components/base/textarea/textarea";
import { incidentPersonName, incidentReviewLabel, isActiveIncident, type Incident, type IncidentReviewOutcome } from "@/domain/model";
import { certificateActions, certificateNextStep } from "@/domain/certificate-action";
import { dateTime, type IncidentEntry, type Send } from "./catalog";
import { Segments } from "./pieces";

type Decision = { kind: "probe" | "manual" | "handoff" | IncidentEntry; revision: string; requestId?:string; target?:string };
type Props = {
  a: Incident;
  entry?: IncidentEntry;
  mayAct: boolean;
  mine: boolean;
  demo: boolean;
  busy: boolean;
  send: Send;
  open: (id: string) => void;
};

const reviewEffects: Record<IncidentReviewOutcome, string> = {
  待上线: "这个入口继续巡检，待上线期间停止告警。巡检首次通过后会自动启用告警，也可在原单手动启用。",
  误报: "巡检继续。即使中间恢复过，相同误报也只留记录。其他故障或升级为紧急时仍会提醒。可在原单重新启用。",
  确认故障: "保留这条活动告警并继续处理。修复后仍需按恢复判据复核。",
};
function ReviewForm({ a, revision, closeOnly, busy, send, cancel }: Pick<Props, "a" | "busy" | "send"> & {
  revision: string; closeOnly: boolean; cancel: () => void;
}) {
  const registered = a.guide?.registeredProbe ?? a.guide?.probe;
  const [outcome, setOutcome] = useState<IncidentReviewOutcome>(registered && a.guide?.reviewDomainBinding ? "待上线" : "确认故障");
  const [note, setNote] = useState("");
  const choices: IncidentReviewOutcome[] = registered ? ["待上线", "误报", "确认故障"] : ["误报", "确认故障"];
  const falsePositive = !closeOnly && outcome === "误报";
  const reasonRequired = closeOnly || falsePositive;
  const stale = revision !== a.guide?.reviewRevision;
  return (
    <section className="confirm-box incident-review-form" aria-label={closeOnly ? "手动关闭告警" : "核实告警"}>
      {closeOnly ? <strong>{a.target} · {a.rule}</strong> : <>
        <strong>核实结论</strong>
        <Segments label="核实结论" items={choices} value={outcome}
          onChange={(value) => setOutcome(value as IncidentReviewOutcome)} />
      </>}
      <p>{closeOnly ? "关闭这条告警，保留已有核实结论和观测。后续出现异常时仍会提醒。" : reviewEffects[outcome]}</p>
      <Textarea label={closeOnly ? "关闭原因（必填）" : falsePositive ? "误报依据（必填）" : "核实依据（选填）"}
        placeholder={falsePositive ? "填写判定误报的依据。" : undefined}
        value={note} onChange={setNote} maxLength={240} isRequired={reasonRequired} />
      {stale && <p role="status">告警或证据已变化，请返回本单重新核实。</p>}
      <div className="action-wrap">
        <Button size="small" disabled={busy || stale || (reasonRequired && note.trim().length < 2)}
          onClick={async () => {
            const args = {id: a.id, revision, note};
            const done = closeOnly ? await send("closeIncident", args) : await send("reviewIncident", {...args, outcome});
            if (done) cancel();
          }}>
          {closeOnly || falsePositive ? "确认关闭告警" : outcome === "待上线" ? "确认解除告警" : "确认继续处理"}
        </Button>
        <Button size="small" variant="secondary" disabled={busy} onClick={cancel}>取消</Button>
      </div>
    </section>
  );
}

export function IncidentResponse({
  a,
  entry,
  mayAct,
  mine,
  demo,
  busy,
  send,
  open,
}: Props) {
  const [decision, setDecision] = useState<Decision | null>(() =>
    entry && mayAct && a.guide && (a.status === "待接手" || (a.status === "处理中" && mine))
      ? {kind: entry, revision: a.guide.reviewRevision} : null);
  const [resuming, setResuming] = useState(false);
  const g = a.guide;
  const latest = a.observations.at(-1);
  const closed = !isActiveIncident(a);
  const owned = a.status === "处理中" && mine && mayAct;
  const canReview = !!g && mayAct && (a.status === "待接手" || owned);
  const certificate = certificateNextStep(a, g);
  const reviewing = decision?.kind === "review" || decision?.kind === "close";
  const requested=!!a.memberRecheck && ["等待值守机","值守机已领取"].includes(a.memberRecheck.status) && a.memberRecheck.expires>Date.now();
  const member=!!a.memberCanHandle;
  const recipientLabel=incidentPersonName(a,a.handoffTo ?? "");
  const handoffLabel=a.handoffKind==="queue" ? "交回待接手" : "转交给 "+recipientLabel;
  const revisionFor=(kind:Decision["kind"])=>kind==="review" || kind==="close" || kind==="handoff" || kind==="probe" && member ? g?.reviewRevision : g?.revision;
  const current = decision && !reviewing && owned && decision.revision === revisionFor(decision.kind) &&
    (decision.kind === "manual" ? certificate?.kind === "manual" : decision.kind === "handoff" ? !!a.handoffKind && decision.target===a.handoffTo : g?.probe);
  function choose(kind: Decision["kind"]) {
    const revision=revisionFor(kind);
    if (revision) setDecision({kind,revision,...(kind==="handoff" ? {target:a.handoffTo} : {}),...(kind==="probe" && member ? {requestId:crypto.randomUUID()} : {})});
  }
  async function confirm() {
    if (!decision || !current) return;
    const done = await send(
      decision.kind === "probe" ? "recheckIncident" : decision.kind === "handoff" ? "handoffIncident" : "adoptCertificatePlan",
      { id: a.id, revision: decision.revision, requestId:decision.requestId, ...(decision.kind==="handoff" ? {target:decision.target} : {}) },
    );
    if (done) setDecision(null);
  }
  return (
    <div className="incident-response">
      <section className="response-evidence">
        <h3>{a.status === "已恢复" ? "恢复证据" : "异常观测"}</h3>
        <p>{g?.cause || latest?.detail || "等待有效观测。"}</p>
        {latest && (
          <small>
            {latest.source} · {dateTime(latest.at, true)}
          </small>
        )}
        {g?.serviceResource && (
          <Button size="xs" variant="ghost" trailingIcon={RiArrowRightLine}
            onClick={() => open(g.serviceResource!)}>
            查看该服务自检
          </Button>
        )}
        {g?.backupJob && (
          <Button size="xs" variant="ghost" trailingIcon={RiArrowRightLine}
            onClick={() => open(g.backupJob!)}>
            查看备份任务与恢复点
          </Button>
        )}
      </section>
      {!closed && g && !decision && (
        <section className="response-strategy">
          <h3>处理步骤</h3>
          {g.steps.length ? (
            <ol>{g.steps.map((step,index)=><li key={index}>{step}</li>)}</ol>
          ) : <p>{g.strategy}</p>}
          <p className="response-verdict"><strong>恢复判据</strong>　{g.recovery}</p>
        </section>
      )}
      {a.manualClosure && (
        <section className="response-actions">
          <h3>已手动关闭</h3>
          <p>{incidentPersonName(a, a.manualClosure.actor)} 于 {dateTime(a.manualClosure.at, true)} 关闭。{a.manualClosure.note}</p>
          <p>后续出现异常时仍会提醒。</p>
        </section>
      )}
      {a.review && (
        <section className="response-actions">
          <h3>{a.review.mute ? "已手动关闭 · 误报" : "核实结果 · " + a.review.outcome}</h3>
          <p>{incidentPersonName(a, a.review.actor)} 于 {dateTime(a.review.at, true)} 核实。{a.review.note}</p>
          {a.status === "已解除" && !a.manualClosure && a.review.outcome !== "确认故障" && (
            <>
              <p>{a.review.resumedAt ? "告警已重新启用。" + a.review.resumeReason :
                a.review.outcome === "误报" && !a.review.mute ? "按原核实记录，相同异常暂时停止提醒。新的异常表现、升级或恢复后可重新告警。" : reviewEffects[a.review.outcome]}</p>
              {a.review.mute && <p>已记录 {a.review.mute.repeats} 次相同误报。
                {a.review.mute.lastMatchAt && "最近一次 " + dateTime(a.review.mute.lastMatchAt, true) + "。"}
              </p>}
              {!a.review.resumedAt && mayAct && (resuming ? (
                <div className="confirm-box" role="group" aria-label="重新启用确认">
                  <p>重新启用「{a.target}」的「{a.rule}」。后续异常将建立新告警。</p>
                  <div className="action-wrap">
                    <Button size="small" disabled={busy} onClick={async () => {
                      if (await send("resumeIncidentAlerts", {id: a.id, reviewedAt: a.review!.at})) setResuming(false);
                    }}>确认启用</Button>
                    <Button size="small" variant="secondary" disabled={busy} onClick={() => setResuming(false)}>取消</Button>
                  </div>
                </div>
              ) : (
                <Button size="small" variant="secondary" onClick={() => setResuming(true)}>重新启用告警</Button>
              ))}
            </>
          )}
        </section>
      )}
      {!closed && (
        <section className="response-actions">
          <h3>{decision?.kind === "close" ? "手动关闭告警" : reviewing ? "核实告警" : "下一步"}</h3>
          {!decision && <p>
            {!mayAct
              ? "当前身份可以查看这条告警。接手或核实需要该项目的处置权限。"
              : a.status === "待接手"
                ? (certificate?.kind === "binding" ? certificate.message : "可以先接手处理，也可以直接核实这条告警。")
                : !mine
                  ? incidentPersonName(a, a.assignee) + " 正在跟进这条告警。"
                  : certificate
                    ? certificate.message
                    : g?.probe
                      ? "运行一次当前入口的只读复测，结果会写入本单。"
                      : "处理后复核已有观测，确认是否满足恢复条件。"}
          </p>}
          {!owned && !decision && g?.reviewDomainBinding && (
            <Button size="small" variant="secondary" trailingIcon={RiArrowRightLine}
              onClick={() => open(g.reviewDomainBinding!)}>
              {certificateActions.binding}
            </Button>
          )}
          {!decision && a.memberRecheck && <p>最近原单复测 · {a.memberRecheck.status} · {dateTime(a.memberRecheck.requestedAt,true)}</p>}
          {!decision && mayAct && a.status === "待接手" && (
            <Button
              size="small"
              disabled={busy}
              onClick={() => send("claim", { id: a.id })}
            >
              接手告警
            </Button>
          )}
          {!decision && (canReview || owned) && (
            <div className="action-wrap">
              {canReview && <>
                <Button size="small" variant={g?.reviewDomainBinding ? "primary" : "secondary"} disabled={busy}
                  onClick={() => choose("review")}>{incidentReviewLabel}</Button>
                <Button size="small" variant="secondary" disabled={busy} onClick={() => choose("close")}>手动关闭</Button>
              </>}
              {owned && <>
                {certificate?.kind === "binding" && g?.reviewDomainBinding && (
                  <Button size="small" variant="secondary" trailingIcon={RiArrowRightLine} onClick={() => open(g.reviewDomainBinding!)}>
                    {certificateActions.binding}
                  </Button>
                )}
                {certificate?.kind === "manual" && (
                  <Button size="small" disabled={busy} onClick={() => choose("manual")}>
                    {certificateActions.manual}
                  </Button>
                )}
                {certificate?.kind === "job" && g?.certificateJob && (
                  <Button size="small" trailingIcon={RiArrowRightLine} onClick={() => open(g.certificateJob!)}>
                    {certificateActions.job}
                  </Button>
                )}
                {g?.probe ? (
                  <Button
                    size="small"
                    variant={certificate && certificate.kind !== "registered" ? "secondary" : "primary"}
                    leadingIcon={RiRefreshLine}
                    disabled={busy || requested}
                    onClick={() => choose("probe")}
                  >
                    {requested ? a.memberRecheck!.status : certificate?.kind === "binding" ? certificateActions.afterDeployment :
                      certificate ? certificateActions.recheck : "复测入口"}
                  </Button>
                ) : (
                  <Button
                    size="small"
                    disabled={busy}
                    onClick={() => send("verify", { id: a.id })}
                  >
                    复核恢复
                  </Button>
                )}
                {a.handoffKind && <Button size="small" variant="secondary" disabled={busy}
                  onClick={()=>choose("handoff")}>{handoffLabel}</Button>}
                {demo && latest?.status !== "恢复" && (
                  <Button
                    size="small"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => send("simulateHealthy", { id: a.id })}
                  >
                    加入演练恢复观测
                  </Button>
                )}
              </>}
            </div>
          )}
          {decision && reviewing && canReview && (
            <ReviewForm a={a} revision={decision.revision} closeOnly={decision.kind === "close"}
              busy={busy} send={send} cancel={() => setDecision(null)} />
          )}
          {decision && (!reviewing || !canReview) && (
            <div className="confirm-box" role="group" aria-label="执行确认">
              <strong>
                {current
                  ? decision.kind === "handoff" ? (a.handoffKind==="queue" ? "确认交回待接手队列？" : "确认转交给 "+recipientLabel+"？") : decision.kind === "probe"
                    ? "确认执行入口复测？"
                    : "登记由你跟进人工换证？"
                  : "方案或处理状态已有更新"}
              </strong>
              {current && (
                <p>
                  {decision.kind === "handoff" ? (a.handoffKind==="queue" ? "本单将回到待接手列表，有处置权限的同事可以在原单接手。" : "原告警和已有记录保留，接手人将更新为该值守人员。") : decision.kind === "probe"
                    ? (member ? "由原值守机重新访问 " : "将重新访问 ") +
                      a.target +
                      "，按登记的探针检查并记录结果。此步骤只读，符合恢复判据时会自动关单。"
                    : "确认后，工作台会把跟进记录写入本单。证书需要在实际入口部署，完成后再复测。"}{" "}
                </p>
              )}
              <div className="action-wrap">
                {current && (
                  <Button size="small" disabled={busy} onClick={confirm}>
                    {decision.kind === "handoff" ? "确认转交" : decision.kind === "probe" ? "确认执行" : "确认登记"}
                  </Button>
                )}
                <Button
                  size="small"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => setDecision(null)}
                >
                  {current ? "取消" : "返回方案"}
                </Button>
              </div>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
