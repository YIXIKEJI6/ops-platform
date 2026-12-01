"use client";

import { RiDownload2Line, RiKey2Line } from "@remixicon/react";
import { Button } from "@/components/base/buttons/button";
import {
  firstRoundRequests,
  firstRoundSheet,
  personalSetup,
  personalSetupSheet,
  type AccessRequest,
} from "@/domain/access-checklist";
import type { Snapshot } from "@/domain/model";
import { dateTime, type Send } from "./catalog";
import { Status } from "./pieces";

export const setupGroup = "实测接入清单";

const additionalRequests: AccessRequest[] = [
  {
    title: "账单、到期与欠费",
    need: "提供一个有消费的账期、脱敏对账金额和实例归属。到期验证选一台有真实到期日的包年包月实例。欠费验证使用已有的权威状态或带时间及范围的云侧事件。",
    grant:
      "查账才需要 bssapi:DescribeInstanceBill，RAM 资源范围为 *。风险场景还需登记对应范围的主备责任人、读取来源和工作台查阅权限。",
    input: "账期 YYYY-MM／对账金额／独享或共享归属／到期实例／权威风险来源",
    docs: "https://help.aliyun.com/zh/user-center/developer-reference/api-bssopenapi-2017-12-14-describeinstancebill",
  },
  {
    title: "域名、证书与 Docker",
    need: "一个测试子域名、两个需要保留的 TLS 入口和一个待解绑的测试绑定。提供可做域名验证的 DNS 权限、指定入口部署和重载权限。镜像主机准备在用、可回滚和可清理的镜像及部署引用。",
    grant:
      "限定 DNS 记录、入口、容器和镜像范围。采用 OOS 时登记固定模板和版本，调用身份授权 oos:StartExecution、oos:ListExecutions，执行角色按模板中的实际资源授权。",
    input:
      "测试子域与 DNS 对接人／两个保留入口／待解绑对象／Docker 主机与镜像范围／OOS 模板及版本（如用）",
    docs: "https://help.aliyun.com/zh/oos/developer-reference/api-oos-2019-06-01-startexecution",
  },
  {
    title: "业务备份与整机恢复",
    need: "同一台测试机上准备两个项目和可查询的非敏感测试记录。给出独立备份位置、可接受的数据损失和恢复时长。整机演练另需隔离 VPC 或交换机、安全组和临时恢复 ECS。",
    grant:
      "限定源盘、快照、恢复目标和演练预算。按选定恢复方案授予备份存取、制作恢复点、创建或使用隔离实例以及回收测试资源的权限。切换另行限定目标和批准人。",
    input:
      "两个项目／业务记录与核验条件／备份位置／RPO、RTO／隔离网络和实例／预算、保留与清理期限",
  },
  {
    title: "成员、SSH 审计与异机值守",
    need: "提供项目管理员、审批人、审计查阅范围和一个初始无项目权限的测试身份。SSH 核查使用受限账号、主机指纹和可区分操作者的身份。",
    grant:
      "验证本机离线期间的值守，需要另一台能探测工作台心跳的设备和独立备用接收渠道。约定可中断的时间及恢复确认方式。",
    input:
      "管理员／审批人／测试身份与审计范围／SSH 用户和指纹／独立探测端及备用渠道",
  },
];
const sections = [
  { title: "首轮权限 · 按负责人申请", entries: firstRoundRequests },
  { title: "全功能验证追加资源", entries: additionalRequests },
];

function downloadText(name: string, content: string) {
  const url = URL.createObjectURL(
    new Blob(["\uFEFF" + content], { type: "text/plain;charset=utf-8" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export function ConnectionGuide({
  snapshot,
  project,
  send,
  busy,
}: {
  snapshot: Snapshot;
  project: string;
  send: Send;
  busy: boolean;
}) {
  const { station: st, data } = snapshot;
  const selected = data.projects.filter((p) => !project || p.id === project);
  const account = st.sources?.find((source) => source.id === st.sourceId)?.name;
  if (selected.length === 1 && selected[0].personal) {
    const p = selected[0];
    return (
      <section className="panel connection-guide">
        <div className="panel-head">
          <div className="panel-heading">
            <RiKey2Line size={18} />
            <h2>{p.name} · 个人实测接入</h2>
          </div>
          <Button
            size="small"
            variant="secondary"
            leadingIcon={RiDownload2Line}
            onClick={() =>
              downloadText(
                p.name + "-首轮联调权限清单.txt",
                personalSetupSheet(snapshot, p.id, account),
              )
            }
          >
            下载个人接入清单
          </Button>
        </div>
        {account && <p className="connection-path">监控账号　{account}</p>}
        <div className="connection-areas">
          {personalSetup(snapshot, p.id).map((item) => (
            <article key={item.title}>
              <h3>{item.title}</h3>
              <p>
                <strong>{item.value}</strong>
              </p>
              <p>{item.detail}</p>
              {item.steps && (
                <details className="wecom-steps">
                  <summary>企业可信 IP 设置步骤</summary>
                  <ol>{item.steps.map((step) => <li key={step}>{step}</li>)}</ol>
                  <a href="https://work.weixin.qq.com/wework_admin/frame#apps" target="_blank" rel="noreferrer">
                    打开企业微信管理后台
                  </a>
                </details>
              )}
              {item.title === "本人企业微信" && snapshot.mode === "live" && p.owner === st.operator && (
                <Button
                  size="small"
                  variant="secondary"
                  className="wecom-recheck"
                  disabled={busy}
                  onClick={() => send("checkPersonalWecom", { project: p.id })}
                >
                  复核企微连接
                </Button>
              )}
            </article>
          ))}
        </div>
      </section>
    );
  }
  const scopeName = project ? selected[0]?.name ?? "所选项目" : "可见项目";
  const projectNames = selected.map((p) => p.name).join("、") || "暂无项目";
  const scopedIds = new Set(selected.map((p) => p.id));
  const hosts = data.resources.filter((r) => r.group === "ECS 主机" && scopedIds.has(r.project));
  const cloud = hosts.filter((r) =>
    r.fields.some(
      ([k, v]) => k === "最近成功读取" && Number.isFinite(Date.parse(v)),
    ),
  );
  const latest = Math.max(
    0,
    ...hosts.map((h) => h.cloudSamples?.at(-1)?.at ?? 0),
    ...hosts.map((h) => h.sshSnapshot?.at ?? 0),
    ...selected.map((p) => data.series[p.id]?.at(-1)?.at ?? 0),
  );
  const probeRuns = data.runs.filter(
    (r) => scopedIds.has(r.project) && r.name === "项目服务巡检" && r.result !== "未运行",
  );
  const checks = [
    account ? ["监控账号", account] : ["个人云账号", st.accountBound ? "已登记 UID" : "待绑定"],
    ["项目范围", projectNames],
    ["ECS 云侧记录", cloud.length + " 台取得过读数"],
    ["最近指标样本", latest ? dateTime(latest) : "尚无采样"],
    [
      "最近业务巡检",
      probeRuns.length
        ? dateTime(Math.max(...probeRuns.map((r) => r.at)))
        : "尚无记录",
    ],
  ];
  const download = () => {
    const lines = [
      "运维工作台 · 真实场景授权回填单",
      ...(account ? ["监控账号　" + account] : []),
      "项目　" + projectNames,
      "请填写资源、配置名、有效期与测试范围。密钥留在本机的 integrations.env。",
      "",
    ];
    for (const a of [...firstRoundRequests, ...additionalRequests])
      lines.push(
        a.title,
        a.need,
        a.grant,
        ...a.input.split("／").map((f) => f.trim() + " __________"),
        "",
      );
    downloadText("运维工作台-真实场景授权回填单.txt", lines.join("\n"));
  };
  return (
    <div className="connection-guide">
      <section className="panel">
        <div className="panel-head">
          <div className="panel-heading">
            <RiKey2Line size={18} />
            <h2>真实环境接入进度</h2>
          </div>
          <Button
            size="small"
            variant="secondary"
            leadingIcon={RiDownload2Line}
            onClick={download}
          >
            下载授权回填单
          </Button>
        </div>
        <dl className="connection-stages">
          {checks.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
        <p className="connection-path">
          在本机 <code>{st.configDir}/integrations.env</code>{" "}
          填写临时凭据。三个字段分别为 <code>OPS_ECS_READ_KEY_ID</code>、
          <code>OPS_ECS_READ_KEY_SECRET</code> 和{" "}
          <code>OPS_ECS_READ_STS_TOKEN</code>。回填单只需写配置名和有效期。
        </p>
      </section>
      {sections.map(({ title, entries }) => (
        <section className="panel" key={title}>
          <div className="panel-head">
            <div className="panel-heading">
              <span className="heading-mark" />
              <h2>{title}</h2>
            </div>
            {entries === firstRoundRequests && (
              <Button
                size="small"
                variant="secondary"
                leadingIcon={RiDownload2Line}
                onClick={() =>
                  downloadText(
                    scopeName + "-首轮联调权限清单.txt",
                    firstRoundSheet(data, project, account),
                  )
                }
              >
                下载{scopeName}首轮清单
              </Button>
            )}
          </div>
          <div className="connection-areas">
            {entries.map((item) => (
              <article key={item.title}>
                <h3>{item.title}</h3>
                <p>{item.need}</p>
                <p>{item.grant}</p>
                {item.docs && (
                  <a href={item.docs} target="_blank" rel="noreferrer">
                    官方接口与授权说明 ↗
                  </a>
                )}
              </article>
            ))}
          </div>
        </section>
      ))}
      <section className="panel padded">
        <div className="panel-heading">
          <h2>现场验收记录</h2>
        </div>
        <p className="connection-evidence">
          用同一条测试告警核对巡检失败时间、通知返回的消息编号或
          CallId、责任人接手和恢复后的业务探测。当前渠道配置为企业微信{" "}
          <Status>{st.wecom}</Status>，语音电话 <Status>{st.phone}</Status>。
        </p>
      </section>
    </div>
  );
}
