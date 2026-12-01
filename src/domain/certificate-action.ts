import { incidentReviewLabel, isActiveIncident, type Incident, type IncidentGuide } from "./model.ts";

export const certificateActions = {
  binding: "核对域名绑定",
  afterDeployment: "已部署，复测入口",
  manual: "登记人工换证",
  job: "查看换证任务",
  recheck: "已换证，复测入口",
} as const;

export function certificateNextStep(a: Incident, guide: IncidentGuide | undefined = a.guide) {
  if (!guide || !isActiveIncident(a)) return;
  if (guide.reviewDomainBinding) {
    return {
      kind: "binding",
      message: "已确认域名待上线，点「" + incidentReviewLabel + "」选择「待上线」。状态不确定时先点「" + certificateActions.binding + "」。已完成部署可点「" + certificateActions.afterDeployment + "」。",
    } as const;
  }
  if (guide.certificateJob) {
    return {kind: "job", message: "先打开换证任务，核对部署对象和执行结果。目标入口完成部署后，回到本单复测。"} as const;
  }
  if (!guide.manualCertificate) return;
  if (a.manualPlan?.revision === guide.revision) {
    return {kind: "registered", message: "已登记人工换证。由有权限的人在实际 HTTPS 入口部署证书，完成后点「" + certificateActions.recheck + "」。"} as const;
  }
  return {kind: "manual", message: "已确认是业务入口且证书待更换时，先点「" + certificateActions.manual + "」，再由有权限的人在实际入口换证。若已经换好，直接点「" + certificateActions.recheck + "」。"} as const;
}
