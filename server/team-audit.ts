import type { Resource, Snapshot, Workspace } from "../src/domain/model.ts";
import { auditMemberPrefix, isAuditActorField, recoveryAuditOutcome } from "../src/domain/audit-record.ts";
import type { TeamOperation } from "./team-identity.ts";

// 关联同一请求在项目库和成员库中的记录。关联号随项目库事务一起保存。
export function withMemberOperation<T>(state:Workspace, id:number|bigint|undefined, actor:string, change:()=>T):T {
  if (id===undefined) return change();
  const existing=new Set(state.resources.filter(r=>r.module==="audit").map(r=>r.id));
  const result=change();
  for (const r of state.resources) {
    if (r.module==="audit" && r.owner===actor && !existing.has(r.id)) r.memberOperationId=Number(id);
  }
  return result;
}

const accountActions=new Set(["登录","退出","申请企微身份核验","绑定企业微信"]);
const projectActions=new Set(["新建或选用项目","登记 SSH 主机"]);
const incidentActions=new Set(["接手告警","核实告警","手动关闭告警","复核恢复","恢复告警提醒","查阅记录"]);

function operationSource(op:TeamOperation, first:string) {
  if (op.source) return op.source;
  if (accountActions.has(op.action)) return "*";
  // 老版本将监控账号和对象写入同一字段。
  if ((incidentActions.has(op.action) || op.action==="接入云账号") && /^\d{8,24}$/.test(first)) return first;
  return "station";
}

type WecomBinding = { corp: string; userid: string; wecomName: string };

function identityFields(binding: WecomBinding | undefined, op?: TeamOperation): Resource["fields"] {
  const recordedUser = op?.wecom;
  const matches = binding && (!recordedUser ||
    (op?.corp === binding.corp && recordedUser.toLowerCase() === binding.userid.toLowerCase()));
  const name = (recordedUser && op?.wecomName) || (matches ? binding.wecomName : "");
  const userid = recordedUser || binding?.userid;
  const fields: Resource["fields"] = [["操作来源", "成员操作"]];
  if (userid) fields.push(["企业微信成员", userid]);
  if (name) fields.push(["企微姓名", name]);
  if (op?.ip) fields.push(["来源 IP", op.ip]);
  if (op?.result) fields.push(["请求结果", op.result]);
  return fields;
}

function outcome(result:string):Pick<Resource,"status"|"tone"> {
  if (result==="成功") return {status:result,tone:"good"};
  if (result.startsWith("失败")) return {status:"失败",tone:"bad"};
  return {status:result,tone:"warn"};
}

// snapshot 已按成员授权裁剪，operations 也只包含本人或管理员可查的成员请求。
export function mergeTeamAudit(snapshot:Snapshot, operations:TeamOperation[], source:string,
  findBinding: (login: string) => WecomBinding | undefined = () => undefined) {
  const {resources,incidents,projects}=snapshot.data;
  const allowed=new Set([...projects.map(p=>p.id),...Object.keys(snapshot.station?.archivedProjectNames ?? {})]);
  const byObject=new Map([...resources,...incidents].map(r=>[r.id,r.project]));
  const authorized=new Map(operations.map(op=>[op.id,op]));
  const linked=new Set<number>();
  const bindings = new Map<string, WecomBinding | undefined>();
  function bindingFor(login: string) {
    if (!login) return undefined;
    if (!bindings.has(login)) bindings.set(login, findBinding(login));
    return bindings.get(login);
  }
  for (const r of resources) {
    if (r.module !== "audit") continue;
    const business = recoveryAuditOutcome(r);
    if (business) Object.assign(r,business);
    const login = r.owner.startsWith(auditMemberPrefix) ? r.owner.slice(auditMemberPrefix.length)
      : r.fields.some(([key, value]) => key === "操作来源" && value === "成员操作") ? r.owner : "";
    if (!login || login === "未认证") continue;
    const request = r.memberOperationId === undefined ? undefined : authorized.get(r.memberOperationId);
    const op = request && request.actor === login && (!request.source || request.source === source) ? request : undefined;
    r.fields = r.fields.filter(([key]) => key !== "操作来源" && !isAuditActorField(key));
    r.fields.push(...identityFields(bindingFor(login), op));
    if (op) {
      Object.assign(r,op.result==="成功" && business ? business : outcome(op.result));
      linked.add(op.id);
    }
  }
  for (const op of operations) {
    if (linked.has(op.id)) continue;
    const [first="",object=""]=op.target.split(" / ");
    const origin=operationSource(op,first);
    if (origin!=="*" && origin!==source) continue;
    const project=op.project || (origin==="*" ? "" : projectActions.has(op.action) && allowed.has(first) ? first : byObject.get(object || first)) || "";
    if (project && !allowed.has(project)) continue;
    resources.push({id:"MEMOP-"+op.id,module:"audit",group:"操作记录",name:op.action,code:op.target,
      project,owner:op.actor || "未认证",time:op.at,...outcome(op.result),
      fields:identityFields(bindingFor(op.actor),op)});
  }
}
