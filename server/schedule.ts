import { randomUUID } from "node:crypto";
import type { Run, Workspace } from "../src/domain/model.ts";
import { audit, demoInspection, Problem } from "./rules.ts";

// Every defined "day" follows the projects' Asia/Shanghai operations calendar.
function todayAt(now: number, hour: number) {
  const shift = 8 * 3600000,
    day = 86400000;
  return Math.floor((now + shift) / day) * day - shift + hour * 3600000;
}
export function runDueDemoPlans(s: Workspace, now: number, interval: number) {
  const prev = s.lastScheduled,
    planned = prev + interval;
  if (now < planned) return;
  demoInspection(s, "", now, planned);
  if (now - planned >= interval) {
    for (const p of s.projects)
      s.runs.unshift({
        id: "MISSED-" + randomUUID(),
        project: p.id,
        name: "巡检调度空档",
        target: p.name,
        planned,
        at: now,
        result: "未运行",
        detail:
          "后台恢复后已补做最新只读观测。错过的采样时间保留为空档，不能回填为当时的正常状态。",
      });
  }
  for (const plan of s.resources.filter(
    (r) =>
      r.module === "tasks" && r.group === "任务计划" && r.status === "已启用",
  )) {
    const spec = plan.fields
      .find(([k]) => k === "计划周期")?.[1]
      .match(/^每天 (\d{2}):00$/);
    if (!spec) continue;
    const at = todayAt(now, Number(spec[1]));
    if (at <= prev || at > now) continue;
    const target = plan.project,
      assets = s.resources.filter((r) => r.project === target);
    let result: Run["result"] = "成功",
      detail = "";
    if (plan.code === "IMG-SCAN") {
      const images = assets.filter((r) => r.module === "images");
      if (!images.length || images.some((i) => !i.checks?.image?.scanOk))
        result = "结果未知";
      detail =
        "演练扫描核对 " + images.length + " 个镜像，引用证据不足的对象保留。";
    } else if (plan.code === "CERT-CHECK") {
      const certs = assets.filter((r) => r.group === "证书续期");
      if (certs.some((r) => r.status !== "全部生效")) result = "异常";
      detail =
        "已演练核验 " + certs.length + " 张证书的有效绑定，保留逐入口结果。";
    } else if (plan.code === "BSS-RISK") {
      if (assets.some((r) => r.group === "停服风险" && r.status !== "风险解除"))
        result = "异常";
      detail = "演练已核对所选项目的到期与欠费记录。";
    } else if (plan.code === "BACKUP") {
      const protectedItems = assets.filter((r) => r.module === "backups");
      for (const r of protectedItems) {
        const stamp = new Date(now).toISOString();
        r.fields = r.fields.map(([k, v]) => [
          k,
          k === "最近恢复点" ? stamp : v,
        ]);
        r.time = now;
      }
      detail =
        "已生成 " + protectedItems.length + " 个演示恢复点，隔离恢复另行核验。";
    } else continue;
    s.runs.unshift({
      id: "PLAN-" + randomUUID(),
      project: target,
      name: plan.name,
      target: plan.code,
      planned: at,
      at: now,
      result,
      detail,
    });
    audit(
      s,
      target,
      plan.name,
      plan.code,
      "本地调度器",
      detail,
      "演示任务计划",
      now,
    );
    plan.time = now;
  }
  s.runs = s.runs.slice(0, 600);
  s.lastScheduled = now;
}
export function reviewRun(s: Workspace, id: string, note: string, now: number) {
  const r = s.runs.find((x) => x.id === id);
  if (!r) throw new Problem("找不到原始任务记录。", 404);
  if (r.review) throw new Problem("这条运行记录已核对。", 409);
  if (r.result === "未运行" && r.retrySafe) {
    const next = "RUN-" + randomUUID().slice(0, 8);
    const detail =
      "已确认原次漏跑，按规则补做只读的" +
      r.name +
      "，当前演练采样通过；原计划结果保留。";
    r.review = detail + " 补跑编号 " + next;
    s.runs.unshift({
      id: next,
      project: r.project,
      name: r.name + " · 补跑",
      target: r.target,
      planned: r.planned,
      at: now,
      result: "成功",
      detail,
    });
  } else if (["结果未知", "失败", "异常", "未运行"].includes(r.result)) {
    if (note.trim().length < 2 || note.length > 240)
      throw new Problem("请填写人工核对的依据。");
    r.review = "人工核对：" + note.trim() + "。保留原执行状态。";
  } else throw new Problem("当前结果无需补跑或核对。", 409);
  audit(
    s,
    r.project,
    "核对任务运行",
    r.id,
    "演示值守",
    r.review,
    "项目任务授权",
    now,
  );
  return r.review;
}
