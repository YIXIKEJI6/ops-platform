import { randomUUID } from "node:crypto";
import type {
  AlertPolicy,
  IntervalPolicy,
  Resource,
  Workspace,
} from "../src/domain/model.ts";
import { audit, observe, Problem, verify } from "./rules.ts";

export function demoPolicy(s: Workspace): AlertPolicy {
  return s.policy ?? { key: 15, urgent: 5, overrides: {} };
}
export function setPolicy(
  s: Workspace,
  project: string,
  key: number,
  urgent: number,
  live?: { actor: string; projects: string[] },
) {
  if (
    ![key, urgent].every((v) => Number.isInteger(v) && v >= 1 && v <= 1440) ||
    urgent > key
  ) {
    throw new Problem("请设置有效的关键与紧急接手时限。");
  }
  const p = demoPolicy(s);
  if (project) {
    if (
      !(live
        ? live.projects.includes(project)
        : s.projects.some((x) => x.id === project)) ||
      key > p.key ||
      urgent > p.urgent
    )
      throw new Problem("项目时限超出平台范围。");
    p.overrides[project] = { key, urgent };
  } else {
    if (
      Object.values(p.overrides).some((o) => o.key > key || o.urgent > urgent)
    )
      throw new Problem("已有项目时限超过新的默认时限，请先缩短该项目时限。");
    Object.assign(p, { key, urgent });
  }
  s.policy = p;
  for (const target of !project && live ? live.projects : [project])
    audit(
      s,
      target,
      "设置告警接手时限",
      project || "平台默认",
      live?.actor ?? "演示管理员",
      "关键 " + key + " 分钟，紧急 " + urgent + " 分钟",
      live ? "平台管理员" : "演示策略管理",
    );
  return "已保存策略，新告警将使用新的接手时限";
}
export function newApplication(
  s: Workspace,
  project: string,
  person: string,
  operation: string,
  purpose: string,
  now: number,
) {
  if (!s.projects.some((p) => p.id === project))
    throw new Problem("项目编号无效，请核对申请目标。");
  if (
    !["查阅项目审计", "查阅项目费用", "处置项目服务"].includes(operation) ||
    person.length > 40 ||
    purpose.length < 2 ||
    purpose.length > 200
  )
    throw new Problem("请核对申请人、操作与用途。");
  const code = "REQ-" + randomUUID().slice(0, 8).toUpperCase();
  const r: Resource = {
    id: code,
    code,
    project,
    name: operation,
    module: "access",
    group: "权限申请",
    status: "待审批",
    tone: "warn",
    owner: person,
    time: now,
    action: "审批申请",
    fields: [
      ["申请人", person],
      ["所需资源", project],
      ["申请动作", operation],
      ["用途", purpose],
      ["当前权限", "审批前未授予"],
    ],
    history: [
      {
        at: now,
        title: "提交申请",
        detail: person + " 申请" + operation + "，用途为" + purpose + "。",
      },
    ],
  };
  s.resources.unshift(r);
  audit(s, project, "提交权限申请", code, person, operation, "演示申请人", now);
  return "已提交 " + code;
}
export function demoSignal(
  s: Workspace,
  project: string,
  target: string,
  level: string,
  detail: string,
  now: number,
) {
  const p = s.projects.find((x) => x.id === project);
  const asset = s.resources.find(
    (r) => r.group === "项目服务" && r.project === project && r.code === target,
  );
  if (!p || !asset || (level !== "紧急" && level !== "关键"))
    throw new Problem("请选择有效的项目、服务和级别。");
  const policy = demoPolicy(s),
    interval: IntervalPolicy = policy.overrides[project] ?? policy;
  const event = observe(
    s,
    "demo",
    p,
    {
      eventId: randomUUID(),
      project,
      target,
      rule: "服务可用性",
      title: asset.name + "健康检查失败",
      level,
      observedAt: now,
      status: "异常",
      detail,
    },
    interval,
    now,
  );
  const a = s.incidents.find((x) => x.id === event.id);
  if (!a) throw new Problem("演练事件未能建立。");
  asset.alertId = a.id;
  asset.status = "异常";
  asset.tone = "bad";
  asset.time = now;
  asset.fields = asset.fields.map(([k, v]) => [
    k,
    k === "观测依据" ? detail : k === "巡检结果" ? "异常" : v,
  ]);
  const outcome = asset.fields.find(([k]) => k === "单步修复演练结果")?.[1];
  if (a.status === "已解除") return event.message;
  if (outcome && !a.repair) {
    const recovered = outcome === "成功并复验通过";
    const evidence = recovered
      ? "获准的单服务演练重启执行一次，业务探测返回 HTTP 200。"
      : "仅执行一次演练重启，结果为" +
        outcome +
        "，没有业务恢复证据，交值守处理。";
    a.repair = { result: outcome, detail: evidence };
    a.history.push({ at: now, title: "单步修复", detail: evidence });
    audit(
      s,
      project,
      "单步自动修复",
      a.id,
      "演练调度器",
      evidence,
      "项目单服务修复授权",
      now,
    );
    if (recovered) {
      asset.status = "正常";
      asset.tone = "good";
      asset.fields = asset.fields.map(([k, v]) => [
        k,
        k === "巡检结果" ? "正常" : k === "观测依据" ? evidence : v,
      ]);
      a.observations.push({
        at: now + 1,
        status: "恢复",
        source: "演练业务复验",
        detail: evidence,
      });
      verify(s, a, "业务探针", now + 1);
    }
  }
  return "已记录 " + a.id + " · " + a.level + " · " + a.status;
}
