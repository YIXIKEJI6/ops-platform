import type { Mode, Resource, Run } from "@/domain/model";
import { dateTime } from "./catalog";
export function runRecord(run: Run, mode: Mode): Resource {
  const plan = run.schedule,
    missed = plan?.missed,
    gap = plan?.kind === "漏跑记录";
  const readable = (at: number) => dateTime(at, true);
  return {
    id: run.id,
    module: "tasks",
    group: "运行记录",
    project: run.project,
    name: plan?.kind === "合并补跑" ? run.name + " · 合并补跑" : run.name,
    code: run.id,
    status: run.result,
    tone: run.result === "成功" ? "good" : "warn",
    time: run.at,
    owner: run.inspectionPlan?.startsWith("HOST-PLAN-") ? "云端采集器" : run.id.startsWith("IR-") ? "巡检调度器" : "值守机调度器",
    action:
      !run.review &&
      !gap &&
      ["未运行", "失败", "结果未知", "异常"].includes(run.result)
        ? mode === "demo" && run.retrySafe && run.result === "未运行"
          ? "补跑已确认漏跑任务"
          : "登记人工核对"
        : undefined,
    fields: [
      ["目标", run.target],
      ["计划时间", readable(run.planned)],
      [
        "实际执行",
        run.result === "未运行"
          ? "未执行"
          : readable(plan?.startedAt ?? run.at),
      ],
      ...(plan
        ? ([
            ["调度方式", plan.kind],
            ["计划周期", plan.intervalMs / 1000 + " 秒"],
          ] as Resource["fields"])
        : []),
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
      ...(run.review ? ([["后续核对", run.review]] as Resource["fields"]) : []),
    ],
  };
}
