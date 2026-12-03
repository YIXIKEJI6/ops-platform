import type { Mode, Resource, Run } from "@/domain/model";
import { certificateTriggerLabel } from "@/domain/certificate-scope";
import { certificateExpiry, dateTime } from "./catalog";
const certificateStepLabel = {inspect:"检查登记入口",issue:"签发",deploy:"部署及 TLS 复查"} as const;
export function runRecord(run: Run, mode: Mode): Resource {
  const plan = run.schedule,
    missed = plan?.missed,
    gap = plan?.kind === "漏跑记录";
  const manual = !!run.certificate && run.certificate.trigger !== "automatic";
  const progress = run.certificate?.status;
  const status = progress === "检查中" || progress === "结果待核对" || progress === "部分生效" ? progress : run.result;
  const readable = (at: number) => dateTime(at, true);
  return {
    id: run.id,
    module: "tasks",
    group: "运行记录",
    project: run.project,
    name: !manual && plan?.kind === "合并补跑" ? run.name + " · 合并补跑" : run.name,
    code: run.id,
    status,
    tone: status === "检查中" ? "info" : run.result === "成功" ? "good" : "warn",
    time: run.at,
    owner: run.certificate?.actor ?? (run.inspectionPlan?.startsWith("HOST-PLAN-") ? "云端采集器" : run.id.startsWith("IR-") ? "巡检调度器" : "值守机调度器"),
    action:
      !run.review &&
      !run.certificate &&
      !gap &&
      ["未运行", "失败", "结果未知", "异常"].includes(run.result)
        ? mode === "demo" && run.retrySafe && run.result === "未运行"
          ? "补跑已确认漏跑任务"
          : "登记人工核对"
        : undefined,
    fields: [
      ["目标", run.target],
      ...(run.certificate ? ([
        ["发起方式",certificateTriggerLabel[run.certificate.trigger]],
        ["实际域名",run.certificate.domain],
        ["签发执行器",run.certificate.server],
        ["证书续签结果",run.certificate.status],
      ] as Resource["fields"]) : []),
      [manual ? "请求时间" : "计划时间", readable(run.planned)],
      [
        "实际执行",
        run.result === "未运行"
          ? "未执行"
          : readable(plan?.startedAt ?? run.at),
      ],
      ...(manual ? ([["调度方式", "人工发起"]] as Resource["fields"]) : plan
        ? ([["调度方式", plan.kind], ["计划周期", plan.intervalMs / 1000 + " 秒"]] as Resource["fields"]) : []),
      ...(missed
        ? ([
            [
              "漏跑时段",
              readable(missed.from) + " 至 " + readable(missed.through),
            ],
            ["漏跑次数", missed.count + " 次"],
            ["本轮计划时刻", readable(plan!.currentSlot)],
          ] as Resource["fields"])
        : []),
      ...(plan?.kind === "合并补跑"
        ? ([["补跑编号", run.id]] as Resource["fields"])
        : []),
      ...(plan?.linkedId
        ? ([
            [gap ? "补跑编号" : "关联漏跑记录", plan.linkedId],
          ] as Resource["fields"])
        : []),
      ...(plan?.finishedAt
        ? ([["完成时间", readable(plan.finishedAt)]] as Resource["fields"])
        : []),
      ["本次结果", run.detail],
      ...(run.certificate?.steps ?? []).map((step): [string,string] => ["步骤 · " + certificateStepLabel[step.operation],
        [step.entry,readable(step.at),step.id,step.result,step.detail].filter(Boolean).join(" · ")]),
      ...(run.certificate?.endpoints ?? []).map((endpoint): [string,string] => ["TLS · " + endpoint.name,
        [endpoint.ip, endpoint.port ? "端口 " + endpoint.port : "", endpoint.verified ? "信任校验通过" : "待核查",
          endpoint.expiresAt ? "到期 " + certificateExpiry(endpoint.expiresAt) : "",
          endpoint.fingerprint ? "SHA-256 " + endpoint.fingerprint : ""].filter(Boolean).join(" · ")]),
      ...(run.review ? ([["后续核对", run.review]] as Resource["fields"]) : []),
    ],
  };
}
