"use client";
import { useState } from "react";
import {
  RiArrowRightLine,
  RiCheckboxCircleLine,
  RiFlaskLine,
  RiKey2Line,
  RiPlayLine,
} from "@remixicon/react";
import { Button } from "@/components/base/buttons/button";
import { isActiveIncident, type Snapshot } from "@/domain/model";
import {
  incidentEvidence,
  scopeEvidence,
} from "@/domain/verification-evidence";
import { dateTime, type Navigate, type Send } from "./catalog";
import { EmptyState, InfoPairs, SelectControl, Status } from "./pieces";
import { setupGroup } from "./connection-guide";
const criteria = [
  [
    "项目、服务器及成员授权",
    [
      "撤权后立即安全停止",
      "撤权后在安全边界停止",
      "申请、部分授权、项目交接与撤销",
    ],
  ],
  [
    "项目交接信息",
    ["四笔账单、交接与审计可见范围", "申请、部分授权、项目交接与撤销"],
  ],
  [
    "已有资源的权限申请",
    ["申请修订、生效失败与无项目权限成员", "申请、部分授权、项目交接与撤销"],
  ],
  [
    "监控、巡检与告警处置",
    [
      "纳管清单、分级阈值与通知计时",
      "四类单步修复与真实业务复查",
      "从企微处置卡复测到业务恢复",
      "HTTPS 证书更换后原告警恢复",
      "人工核实解除与重新启用告警",
      "容器自检故障与原告警恢复",
      "指定算力任务的回执核验",
      "企微、电话回执与授权接手",
      "接手超时与后备值守",
    ],
  ],
  [
    "免费证书自动续期",
    ["证书签发、部分生效与定向部署", "证书交接时点与入口变更", "HTTPS 证书更换后原告警恢复"],
  ],
  [
    "Docker 镜像自动发现与清理",
    [
      "Docker 镜像引用、清理与回滚",
      "镜像扫描失败与清理规则隔离",
      "镜像发现的漏跑时段与单次补跑",
    ],
  ],
  ["域名绑定治理", ["域名解绑与两个保留入口", "同域暂停、影响复核与恢复目标"]],
  [
    "阿里云费用只读查看",
    ["费用归属、分页去重与停服风险", "四笔账单、交接与审计可见范围"],
  ],
  [
    "云实例到期和欠费风险提醒",
    [
      "按范围启用停服风险监测",
      "巡检周期、时效与续费复核",
      "账号与实例欠费的范围和接手权限",
      "只读补跑、有效期边界与旧待办迁移",
    ],
  ],
  [
    "关键项目的数据、整机保护及恢复",
    [
      "关键备份失去保护与新恢复点复核",
      "源盘快照清单与整机恢复边界",
      "业务数据隔离恢复与切换审批",
      "限定对象的原地恢复",
      "整机恢复、同机项目与批准切换",
    ],
  ],
  [
    "无人登录时的后台运行、自动化和 AI",
    [
      "后台停摆、独立发现与重启持久化",
      "企微阻断与调度停摆的独立发现",
      "工作台重启与主机采集授权回收",
      "镜像发现的漏跑时段与单次补跑",
      "巡检、证书与备份的恢复调度",
      "主渠道失败与语音兜底",
      "Codex 证据分析与业务恢复",
      "只读补跑、有效期边界与旧待办迁移",
    ],
  ],
  [
    "操作审计",
    [
      "经平台发起的 SSH 与逐人审计",
      "审计保留期与清理边界",
      "四笔账单、交接与审计可见范围",
    ],
  ],
] as const;

function LiveEvidence({
  snapshot,
  project,
  go,
}: {
  snapshot: Snapshot;
  project: string;
  go: Navigate;
}) {
  const [selected, select] = useState("");
  const projects = snapshot.data.projects.filter(
    (p) => !project || p.id === project,
  );
  const incidents = snapshot.data.incidents
    .filter((a) => projects.some((p) => p.id === a.project))
    .sort(
      (a, b) =>
        Number(isActiveIncident(b)) - Number(isActiveIncident(a)) ||
        b.last - a.last,
    );
  const incident = incidents.find((a) => a.id === selected) ?? incidents[0];
  const personalChannel = projects.some((p) => p.id === incident?.project && p.personal && p.owner === snapshot.station.operator)
    ? snapshot.station.personalWecom : undefined;
  const resources = scopeEvidence(snapshot, project);
  return (
    <>
      <section className="panel">
        <div className="panel-head">
          <div className="panel-heading">
            <RiCheckboxCircleLine size={18} />
            <h2>真实告警处置</h2>
          </div>
          {incidents.length > 1 && (
            <SelectControl
              label="选择告警"
              value={incident.id}
              onChange={select}
              options={incidents.map((a) => ({
                value: a.id,
                label: a.id + " · " + a.target,
              }))}
            />
          )}
        </div>
        {incident ? (
          <>
            <div className="verification-incident">
              <div>
                <small>
                  {projects.find((p) => p.id === incident.project)?.name} ·{" "}
                  {incident.id}
                </small>
                <h3>{incident.guide?.headline ?? incident.title}</h3>
              </div>
              <Button
                variant="primary"
                size="small"
                trailingIcon={RiArrowRightLine}
                onClick={() =>
                  go("alerts", { project: incident.project, id: incident.id })
                }
              >
                打开告警
              </Button>
            </div>
            <ol className="evidence-steps">
              {incidentEvidence(incident).map((step) => (
                <li key={step.name}>
                  <div>
                    <strong>{step.name}</strong>
                    <Status tone={step.tone}>{step.state}</Status>
                  </div>
                  <p>
                    {step.detail}
                    {step.name === "企微通知" && personalChannel && !personalChannel.ready && (
                      <span className="current-channel-issue">
                        <strong>当前通道</strong>{" "}
                        {personalChannel.needsTrustedIp
                          ? "企微拒绝了出口 " + personalChannel.needsTrustedIp + " 的请求（60020）。"
                          : personalChannel.detail}
                        {personalChannel.at && <> 最近检查 {dateTime(personalChannel.at, true)}。</>}
                        <Button size="xs" variant="ghost" trailingIcon={RiArrowRightLine}
                          onClick={() => go("station", {project:incident.project, group:setupGroup})}>查看企微配置</Button>
                      </span>
                    )}
                  </p>
                  {step.at !== undefined && (
                    <small>{dateTime(step.at, true)}</small>
                  )}
                </li>
              ))}
            </ol>
          </>
        ) : (
          <EmptyState
            title="当前范围暂无真实告警"
            detail="探针发现异常后，这里会显示该事件的通知、接手和恢复依据。"
          />
        )}
      </section>
      {!!resources.length && (
        <details className="panel padded acceptance-index">
          <summary>
            资源与权限接入 <small>查看实测记录及缺项</small>
          </summary>
          <div className="scope-evidence">
            {resources.map((row) => (
              <section key={row.name}>
                <div>
                  <h3>{row.name}</h3>
                  <Status tone={row.tone}>{row.state}</Status>
                </div>
                <p>{row.detail}</p>
                <footer>
                  {row.at !== undefined && (
                    <small>{dateTime(row.at, true)}</small>
                  )}
                  <Button
                    variant="ghost"
                    size="xs"
                    trailingIcon={RiArrowRightLine}
                    onClick={() => go(row.view, { project, group: row.group })}
                  >
                    {row.view === "costs" ? "打开阿里云入口" : "查看记录"}
                  </Button>
                </footer>
              </section>
            ))}
            {projects.some((p) => p.personal) &&
              snapshot.station.personalVoiceEnabled === false && (
                <section>
                  <div>
                    <h3>本人电话告警</h3>
                    <Status>已停用</Status>
                  </div>
                  <p>当前使用企业微信通知本人。</p>
                </section>
              )}
          </div>
        </details>
      )}
    </>
  );
}

const retiredLabRows = new Set([
  "个人阿里云账号与真实资源",
  "企业微信投递与运营商通话",
  "云端变更、整机恢复与异机值守",
]);
export function Verification({
  snapshot,
  project,
  go,
  send,
  busy,
  checklistHref,
}: {
  snapshot: Snapshot;
  project: string;
  go: Navigate;
  send: Send;
  busy: boolean;
  checklistHref: string;
}) {
  const r = snapshot.station.verification,
    checks =
      r?.checks.filter(
        (c) => !(c.status === "待接入" && retiredLabRows.has(c.name)),
      ) ?? [],
    running = r?.status === "运行中",
    pass = checks.filter((c) => c.status === "通过").length,
    fail = checks.filter((c) => c.status === "失败").length,
    pending = checks.filter((c) => c.status === "待接入").length;
  const canRunLab = !snapshot.station.team && snapshot.station.operator !== "本地只读";
  return (
    <div className="verification-view">
      {snapshot.mode === "live" && (
        <LiveEvidence snapshot={snapshot} project={project} go={go} />
      )}
      <section className="panel padded verification-summary">
        <div>
          <div className="panel-heading">
            <RiFlaskLine size={19} />
            <h2>本机隔离联调</h2>
          </div>
          <p>
            {r
              ? dateTime(r.started) +
                " 开始 · " +
                (r.finished
                  ? dateTime(r.finished) + " 结束"
                  : "正在记录各项结果")
              : "运行后可查看每项测试的实际证据。"}
          </p>
        </div>
        {canRunLab && (
          <Button
            variant="secondary"
            leadingIcon={RiPlayLine}
            disabled={busy || running}
            onClick={() => void send("verifyLab")}
          >
            {running ? "联调进行中" : "运行本机联调"}
          </Button>
        )}
        {r && (
          <div className="verification-metrics">
            <Status
              tone={
                fail || r.status === "中断" ? "bad" : running ? "info" : "good"
              }
              dot
            >
              {r.status}
            </Status>
            <b>{pass} 项通过</b>
            {fail > 0 && <span>{fail} 项失败</span>}
            {pending > 0 && <span>{pending} 项缺少演练环境</span>}
            <small>{r.id}</small>
          </div>
        )}
      </section>
      <details className="panel padded acceptance-index">
        <summary>
          PRD v0.15 验收对照 <small>12 个业务场景</small>
        </summary>
        <div>
          {criteria.map(([name, cases]) => {
            const count = cases.filter((key) =>
              r?.checks.some((c) => c.name === key && c.status === "通过"),
            ).length;
            const failed = cases.some((key) =>
              r?.checks.some((c) => c.name === key && c.status === "失败"),
            );
            return (
              <section key={name}>
                <div>
                  <h3>{name}</h3>
                  <Status
                    tone={
                      failed ? "bad" : count === cases.length ? "good" : "muted"
                    }
                  >
                    {failed
                      ? "有失败"
                      : count + " / " + cases.length + " 项隔离通过"}
                  </Status>
                </div>
                <p>
                  {cases.map((key) => (
                    <Button
                      variant="ghost"
                      size="xs"
                      key={key}
                      disabled={!r?.checks.some((c) => c.name === key)}
                      onClick={() => {
                        const item = document.getElementById("case-" + key);
                        const parent = item?.closest("details");
                        if (parent) parent.open = true;
                        item?.scrollIntoView({ block: "center" });
                      }}
                    >
                      {key}
                    </Button>
                  ))}
                </p>
                {name === "云实例到期和欠费风险提醒" && (
                  <a
                    href={
                      "#view=verification&mode=demo&group=" +
                      encodeURIComponent("停服风险")
                    }
                  >
                    查看演示范围配置
                  </a>
                )}
              </section>
            );
          })}
        </div>
      </details>
      <details
        className="panel padded acceptance-index lab-checks"
        open={fail > 0 || undefined}
      >
        <summary>
          隔离场景记录 <small>{checks.length} 项</small>
        </summary>
        {checks.length ? (
          <div className="verification-list">
            {checks.map((c) => (
              <article key={c.name} id={"case-" + c.name}>
                <div>
                  <div className="verification-title">
                    <h3>{c.name}</h3>
                    <Status
                      tone={
                        c.status === "通过"
                          ? "good"
                          : c.status === "失败"
                            ? "bad"
                            : "warn"
                      }
                    >
                      {c.status}
                    </Status>
                  </div>
                  <p>{c.detail}</p>
                  <small>
                    {c.environment}
                    {c.elapsed > 0
                      ? " · " +
                        Math.max(0.1, c.elapsed / 1000).toFixed(1) +
                        " 秒"
                      : ""}
                  </small>
                  {!!c.evidence?.length && (
                    <details className="check-evidence">
                      <summary>查看隔离验证凭据</summary>
                      <InfoPairs
                        items={c.evidence.map((e) => [e.label, e.value])}
                      />
                    </details>
                  )}
                </div>
              </article>
            ))}
          </div>
        ) : (
          <EmptyState
            title={running ? "正在启动隔离工作台" : "尚无验证记录"}
            detail={
              running ? "完成的场景将逐项显示。" : canRunLab ? "点击运行本机联调开始核验。" :
                snapshot.station.team ? "请在原值守机打开「场景联调 → 运行本机联调」。成员入口读取值守状态时会同步报告。切到「值守机现有监控」，在「场景联调 → 隔离场景记录」查看。成员入口未接入值守状态时，请在原值守机查看报告。" :
                  "请由值守人员在本机工作台打开「场景联调 → 运行本机联调」。"
            }
          />
        )}
      </details>
      <section className="panel" id="connections">
        <div className="panel-head">
          <div className="panel-heading">
            <RiKey2Line size={18} />
            <h2>真实环境接入清单</h2>
          </div>
        </div>
        <p className="connection-path">
          个人云观测、业务巡检和渠道回执保存在真实工作区。
          <a href={checklistHref}>
            查看当前接入进度与授权回填单
          </a>
        </p>
      </section>
    </div>
  );
}
