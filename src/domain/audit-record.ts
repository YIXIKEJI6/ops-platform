import type { Resource } from "./model.ts";

export const auditMemberPrefix = "成员/";
const auditActorFields = new Set(["个人账号", "操作人", "操作者", "企微姓名", "企业微信成员", "企业微信账号"]);
export const isAuditActorField = (name: string) => auditActorFields.has(name);
export const recoveryAuditMessages = {
  recovered: "新的有效观测确认恢复，已关单并停止提醒。",
  pending: "尚无新的有效恢复证据，原告警继续跟进。",
} as const;

export function recoveryAuditOutcome(row: Resource): Pick<Resource,"status"|"tone"> | undefined {
  if (row.name!=="复核业务恢复") return;
  const detail = row.fields.find(([name])=>name==="结果")?.[1];
  if (detail===recoveryAuditMessages.recovered) return {status:"已恢复",tone:"good"};
  if (detail===recoveryAuditMessages.pending) return {status:"待恢复证据",tone:"warn"};
}

const accountActions = new Set(["登录", "退出", "申请企微身份核验", "绑定企业微信"]);

export function displayAuditRecord(row: Resource) {
  const fields = Object.fromEntries(row.fields);
  const member = fields["操作来源"] === "成员操作" || row.owner.startsWith(auditMemberPrefix);
  const userid = member ? fields["企业微信成员"] : undefined;
  const name = member
    ? fields["企微姓名"] || userid || (row.owner === "未认证" ? "未认证" : "企微身份待核验")
    : row.owner || "未记录";

  return {
    member,
    name,
    userid,
    ip: fields["来源 IP"],
    target: member && accountActions.has(row.name) ? "" : row.code,
    fields: row.fields.filter(([key]) => !isAuditActorField(key)),
  };
}
