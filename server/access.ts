import { randomUUID } from "node:crypto";
import type { Resource, Workspace } from "../src/domain/model.ts";
import { accountMetric, supersededMonitorRule } from "../src/domain/monitoring.ts";
import type { LiveConfig } from "./config.ts";
import { audit, Problem } from "./rules.ts";
import { requestTaskStop } from "./execution.ts";
import { projectBackupSources } from "./backup-sources.ts";
import { attachIncidentLocations } from "./incident-location.ts";
import {
  incidentDomainEvidence,
  projectDomainRecords,
} from "./domain-inventory.ts";

const names: Record<string, string> = {
  查询项目服务: "view",
  处置项目服务: "operate",
  查阅项目审计: "audit",
  查阅项目费用: "cost",
  治理指定对象: "manage",
  切换恢复对象: "switch",
  原地恢复: "inplace",
  整机操作: "host",
};
const admin = (c: LiveConfig, member: string) =>
  !!member && !!c.administrators?.includes(member);
const supportsProjectScope = (op: string) =>
  ["view", "operate", "cost", "audit"].includes(op);
const matchesTarget = (
  scope: string,
  project: string,
  target: string,
  op: string,
) =>
  scope === "*" ||
  scope === target ||
  (scope === project && supportsProjectScope(op));
export function authority(
  s: Workspace,
  c: LiveConfig,
  member: string,
  project: string,
  target: string,
  operation: string,
  now = Date.now(),
) {
  if (!member || !c.projects.some((p) => p.id === project)) return "";
  const personal = s.resources
    .filter(
      (r) =>
        r.project === project &&
        r.grant?.member === member &&
        r.grant.operation === operation &&
        matchesTarget(r.grant.target, project, target, operation) &&
        !r.grant.revoked &&
        (!r.grant.expires || r.grant.expires > now),
    )
    .sort(
      (a, b) =>
        Number(b.grant!.target === target) -
          Number(a.grant!.target === target) ||
        Number(b.grant!.target === project) -
          Number(a.grant!.target === project) ||
        b.time - a.time,
    );
  if (personal.length)
    return personal[0].grant!.effect === "allow" ? "个人授权" : "";
  if (admin(c, member)) return "平台管理员";
  if (
    c.roleGrants?.some(
      (r) =>
        r.member === member &&
        r.project === project &&
        matchesTarget(r.target, project, target, operation) &&
        r.operation === operation,
    )
  )
    return "项目角色模板";
  const p = c.projects.find((p) => p.id === project)!;
  if (
    ["view", "operate"].includes(operation) &&
    [p.owner, p.backup].includes(member)
  )
    return "项目值守授权";
  if (
    member === c.operator &&
    ((operation === "view" && c.readers?.includes(project)) ||
      (operation === "cost" && c.costReaders?.includes(project)) ||
      (operation === "audit" && c.auditProjects?.includes(project)))
  )
    return "当前身份的项目授权";
  return "";
}
export function demand(
  s: Workspace,
  c: LiveConfig,
  project: string,
  target: string,
  operation: string,
) {
  const source = authority(s, c, c.operator, project, target, operation);
  if (!source) throw new Problem("当前身份未取得该对象的操作权限。", 403);
  return source;
}
export function canReadMonitorAccount(
  s: Workspace, c: LiveConfig, project: string, target: string, member: string, now = Date.now(),
) {
  return !!c.accountId && c.accountId === target &&
    (!!authority(s, c, member, project, target, "cost", now) ||
      c.projects.some((p) => p.id === project && p.personal && p.owner === member && c.operator === member));
}
const clean = (v: unknown, n: number) =>
  typeof v === "string" && v.trim().length > 0 && v.trim().length <= n
    ? v.trim()
    : "";
function reconsiderTasks(
  s: Workspace,
  c: LiveConfig,
  record: Resource,
  now: number,
) {
  const g = record.grant!;
  let affected = 0;
  for (const task of s.executing ?? []) {
    if (task.actor !== g.member || task.stop) continue;
    const lost = task.required.some(
      (p) =>
        p.project === record.project &&
        p.operation === g.operation &&
        matchesTarget(g.target, p.project, p.target, p.operation) &&
        !authority(s, c, task.actor, p.project, p.target, p.operation, now),
    );
    if (!lost) continue;
    requestTaskStop(s, task, record.id, c.operator, now);
    affected++;
  }
  return affected;
}
function grant(
  s: Workspace,
  c: LiveConfig,
  project: string,
  member: string,
  target: string,
  operation: string,
  effect: "allow" | "deny",
  expires: number | undefined,
  source: string,
  now: number,
) {
  if (
    !c.contacts[member] ||
    !c.projects.some((p) => p.id === project) ||
    !target ||
    !Object.values(names).includes(operation) ||
    (expires !== undefined &&
      (!Number.isSafeInteger(expires) || expires <= now))
  )
    throw new Problem("授权成员、范围、操作或到期时间无效。");
  const id = "GRANT-" + randomUUID();
  for (const r of s.resources)
    if (
      r.project === project &&
      r.grant?.member === member &&
      r.grant.target === target &&
      r.grant.operation === operation &&
      !r.grant.revoked
    ) {
      r.grant.revoked = true;
      r.status = "已替代";
    }
  const record: Resource = {
    id,
    code: id,
    project,
    module: "access",
    group: "有效授权",
    name: Object.keys(names).find((k) => names[k] === operation)!,
    owner: member,
    time: now,
    status: effect === "allow" ? "已生效" : "已限制",
    tone: "info",
    grant: { member, target, operation, effect, expires },
    action: "撤销授权",
    fields: [
      ["成员", member],
      ["所需资源", target],
      ["生效来源", source],
      ["有效期", expires ? new Date(expires).toISOString() : "持续有效"],
    ],
  };
  s.resources.unshift(record);
  if (effect === "deny") reconsiderTasks(s, c, record, now);
  audit(s, project, "权限生效", id, c.operator, record.status, source, now);
}
export function manageAccess(
  s: Workspace,
  c: LiveConfig,
  action: string,
  i: Record<string, unknown>,
  now = Date.now(),
) {
  const actor = c.operator,
    project = clean(i.project, 80),
    target = clean(i.target, 80) || project,
    op = clean(i.operation, 40),
    purpose = clean(i.purpose, 200);
  if (!actor || !c.contacts[actor])
    throw new Problem("当前本机身份尚未登记。", 403);
  if (action === "directGrant") {
    if (!admin(c, actor)) throw new Problem("需要管理员权限。", 403);
    if (i.effect !== "allow" && i.effect !== "deny")
      throw new Problem("授权效果无效。");
    grant(
      s,
      c,
      project,
      clean(i.member, 80),
      target,
      names[op] ?? op,
      i.effect,
      i.expires === undefined ? undefined : Number(i.expires),
      "管理员直接授权",
      now,
    );
    return "已记录个人授权";
  }
  if (action === "request") {
    if (!c.projects.some((p) => p.id === project) || !names[op] || !purpose)
      throw new Problem("请核对已知项目编号、申请动作和用途。");
    const id = "REQ-" + randomUUID().slice(0, 12),
      operations = op === "处置项目服务" ? ["view", "operate"] : [names[op]];
    s.resources.unshift({
      id,
      code: id,
      project,
      module: "access",
      group: "权限申请",
      owner: actor,
      name: op,
      time: now,
      action: "审批申请",
      status: "待审批",
      tone: "warn",
      application: { member: actor, target, operations, purpose },
      fields: [
        ["申请人", actor],
        ["所需资源", target],
        ["申请动作", op],
        ["用途", purpose],
      ],
      history: [
        {
          at: now,
          title: "提交申请",
          detail: op + " · " + target + " · " + purpose,
        },
      ],
    });
    audit(s, project, "提交权限申请", id, actor, op, "已登记成员", now);
    return "已提交 " + id;
  }
  const r = s.resources.find((r) => r.id === i.id && r.module === "access");
  if (!r) throw new Problem("申请或授权不存在。", 404);
  if (i.expected !== r.action) throw new Problem("记录已经更新。", 409);
  if (r.action === "修订并重提" && r.application?.member === actor) {
    const revised = clean(i.choice, 200);
    if (revised.length < 2) throw new Problem("请补充申请用途。");
    if (i.operation !== undefined && !names[op])
      throw new Problem("申请动作无效。");
    if (op) {
      r.application.operations =
        op === "处置项目服务" ? ["view", "operate"] : [names[op]];
      r.name = op;
    }
    if (i.target !== undefined) {
      const wanted = clean(i.target, 80);
      if (!wanted) throw new Problem("请填写修订后的资源编号。");
      r.application.target = wanted;
    }
    r.application.purpose = revised;
    r.fields = r.fields.map(([key, value]) => [
      key,
      key === "用途"
        ? revised
        : key === "申请动作"
          ? r.name
          : key === "所需资源"
            ? r.application!.target
            : value,
    ]);
    r.status = "待审批";
    r.action = "审批申请";
    r.time = now;
    r.history?.push({
      at: now,
      title: "修订申请",
      detail: r.name + " · " + r.application.target + " · " + revised,
    });
    audit(s, r.project, "修订申请", r.id, actor, revised, "原申请人", now);
    return "原申请已重新提交";
  }
  if (!admin(c, actor)) throw new Problem("需要管理员权限。", 403);
  if (r.grant && r.action === "撤销授权") {
    r.grant.revoked = true;
    r.status = "已撤销";
    r.time = now;
    delete r.action;
    const affected = reconsiderTasks(s, c, r, now);
    audit(
      s,
      r.project,
      "撤销授权",
      r.id,
      actor,
      affected
        ? affected + " 项在途任务失去执行权限，已登记停止请求"
        : "新操作已按撤销后的权限核验",
      "管理员",
      now,
    );
    return "已撤销授权";
  }
  if (r.action !== "审批申请" || !r.application)
    throw new Problem("当前申请不可审批。", 409);
  const a = r.application;
  if (i.choice === "拒绝") {
    r.status = "已驳回";
    r.action = "修订并重提";
    r.time = now;
    r.history?.push({
      at: now,
      title: "拒绝申请",
      detail: clean(i.reason, 200) || "需补充用途或缩小范围",
    });
    audit(
      s,
      r.project,
      "拒绝权限申请",
      r.id,
      actor,
      r.history!.at(-1)!.detail,
      "管理员",
      now,
    );
    return "已退回原申请";
  }
  if (i.choice !== "批准") throw new Problem("请明确审批结果。");
  const scope =
    i.scope === "仅查询"
      ? a.operations.filter((op) => op === "view")
      : a.operations;
  if (!scope.length) throw new Problem("核准范围不在申请动作之内。");
  audit(s, r.project, "批准申请", r.id, actor, scope.join("、"), "管理员", now);
  if (
    !c.contacts[a.member] ||
    !c.projects.some((p) => p.id === r.project) ||
    !a.target
  ) {
    r.status = "生效失败";
    r.tone = "bad";
    r.time = now;
    delete r.action;
    const reason = "申请成员、项目或资源已失效，须重新核对";
    r.fields.push(["生效失败原因", reason]);
    r.history?.push({ at: now, title: "授权生效失败", detail: reason });
    audit(s, r.project, "授权生效失败", r.id, actor, reason, "权限审批", now);
    return "审批已记录，权限生效失败";
  }
  for (const op of scope)
    grant(
      s,
      c,
      r.project,
      a.member,
      a.target,
      op,
      "allow",
      undefined,
      "审批 " + r.id,
      now,
    );
  a.approved = scope;
  r.status = "已生效";
  r.tone = "good";
  r.time = now;
  delete r.action;
  r.fields.push(["核准范围", scope.join("、")]);
  r.history?.push({ at: now, title: "批准且生效", detail: scope.join("、") });
  return "核准范围已生效";
}
export function visibleData(s: Workspace, c: LiveConfig) {
  const monitoring = s.monitoring;
  delete s.monitoring;
  delete s.wecomWork;
  delete s.wecomConfirmations;
  delete s.wecomCallbackProof;
  delete s.executing;
  delete s.operationClocks;
  delete s.taskReceipts;
  const member = c.operator;
  s.projects = c.projects.filter(
    (p) => !!authority(s, c, member, p.id, p.id, "view"),
  );
  const all = s.resources;
  // 筛选前保留完整授权集，防止投影次序改变后续权限判定。
  const scope = { ...s, resources: all };
  const can = (project: string, target: string, op: string) =>
    !!authority(scope, c, member, project, target, op);
  if (s.policy && !admin(c, member))
    s.policy.overrides = Object.fromEntries(
      Object.entries(s.policy.overrides).filter(([project]) =>
        can(project, project, "view"),
      ),
    );
  s.incidents = s.incidents.filter((i) => !supersededMonitorRule(monitoring, i) && can(i.project, i.target, "view") &&
    (!i.monitoring || !accountMetric(i.monitoring.metric) || canReadMonitorAccount(scope, c, i.project, i.target, member)));
  s.runs = s.runs.filter((r) => can(r.project, r.target, "view"));
  s.series = Object.fromEntries(
    Object.entries(s.series).filter(([p]) => can(p, p, "view")),
  );
  s.resources = all.filter((r) => {
    if (r.module === "access") return admin(c, member) || r.owner === member;
    if (r.module === "audit") return can(r.project, r.project, "audit");
    if (r.module === "costs" && r.group !== "停服风险")
      return r.group === "项目账单"
        ? can(r.project, r.project, "cost")
        : c.accountBilling === true && admin(c, member);
    return can(r.project, r.code, "view");
  });
  const canView = (project: string, target: string) => can(project, target, "view");
  attachIncidentLocations(s, c, canView);
  for (const r of s.resources) if (r.certificateEvidence) {
    delete r.certificateEvidence.bindings;
    delete r.certificateEvidence.endpoints;
  }
  projectDomainRecords(s, c, canView);
  projectBackupSources(s, c);
  for (const a of s.incidents) {
    for (const n of a.notices ?? []) {
      delete n.interaction;
      if (n.closure) delete n.closure.recipient;
    }
    a.canOperate = can(a.project, a.target, "operate");
    if (!a.analysisEvidenceHash) continue;
    if (
      incidentDomainEvidence(a, c, s.resources)?.hash !== a.analysisEvidenceHash
    )
      delete a.analysis;
    delete a.analysisEvidenceHash;
  }
  for (const r of s.resources) {
    if (r.execution?.allowInPlace && !can(r.project, r.code, "inplace"))
      r.execution.allowInPlace = false;
    if (r.grant?.expires && r.grant.expires <= Date.now() && !r.grant.revoked) {
      r.status = "已到期";
      delete r.action;
    }
    if (
      r.module === "access" &&
      r.action === "修订并重提" &&
      r.owner !== member
    )
      delete r.action;
    if (r.module === "access" && r.action !== "修订并重提" && !admin(c, member))
      delete r.action;
    if (r.id.startsWith("ssh/") && !can(r.project, r.code, "host"))
      delete r.action;
    if (
      r.execution &&
      !can(
        r.project,
        r.code,
        r.execution.lastStep === "switch" ? "switch" : "manage",
      )
    )
      delete r.action;
  }
}

export function syncRoleRecords(s: Workspace, c: LiveConfig, now = Date.now()) {
  const roles = (c.roleGrants ?? []).map((g) => ({
    ...g,
    source: "项目角色模板",
  }));
  for (const p of c.projects)
    for (const member of [p.owner, p.backup])
      if (Object.hasOwn(c.contacts, member))
        for (const operation of ["view", "operate"])
          roles.push({
            project: p.id,
            member,
            target: p.id,
            operation,
            source: "项目值守授权",
          });
  const ids = new Set<string>();
  for (const g of roles) {
    const id =
      "role/" +
      JSON.stringify([g.project, g.member, g.target, g.operation, g.source]);
    ids.add(id);
    if (s.resources.some((r) => r.id === id)) continue;
    const name =
      Object.keys(names).find((n) => names[n] === g.operation) || g.operation;
    s.resources.push({
      id,
      project: g.project,
      code: g.target,
      module: "access",
      group: "有效授权",
      name,
      owner: g.member,
      status: "角色生效",
      tone: "info",
      time: now,
      fields: [
        ["成员", g.member],
        ["资源范围", g.target],
        ["生效来源", g.source],
        ["动作", name],
      ],
    });
    audit(
      s,
      g.project,
      "登记角色授权",
      g.target,
      "本机授权配置",
      g.member + " · " + name,
      g.source,
      now,
    );
  }
  for (const r of s.resources.filter(
    (r) => r.id.startsWith("role/") && !ids.has(r.id),
  ))
    audit(
      s,
      r.project,
      "移除角色授权",
      r.code,
      "本机授权配置",
      r.owner + " · " + r.name,
      "本机角色清单",
      now,
    );
  s.resources = s.resources.filter(
    (r) => !r.id.startsWith("role/") || ids.has(r.id),
  );
}
