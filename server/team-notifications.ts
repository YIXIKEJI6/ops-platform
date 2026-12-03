import { isActiveIncident, type Incident, type Notice, type Project, type Workspace } from "../src/domain/model.ts";
import { visibleData } from "./access.ts";
import { sendNotice } from "./channels.ts";
import type { LiveConfig } from "./config.ts";
import type { accountStore } from "./db.ts";
import { escalate, escalationDue, startNoticeClock } from "./rules.ts";
import type { TeamIdentity } from "./team-identity.ts";
import { teamScope } from "./team-workspace.ts";
import { incidentGuide } from "./incident-guide.ts";
import { certificateFailureRule, certificateRecipient, memberCertificateJobs } from "./team-certificates.ts";

type Source = {
  id: string;
  store: ReturnType<typeof accountStore>;
  config: LiveConfig;
  extra: Project[];
};

const uncertainAfter = 60_000;
const oldCancellation = "已暂停接收、原单已结束或收件人已变化。";
const failedDispatch = (notice: Notice) => ["失败","未配置","待核对","已取消"].includes(notice.status);

function ownsNotice(source: Source, workspace: Workspace, incident: Incident, notice: Notice, scope: ReturnType<typeof teamScope>, identity: TeamIdentity) {
  const role = notice.stage === "后备" ? "backup" : "owner";
  if (incident[role] !== notice.person || role === "backup" && incident.status !== "待接手") return false;
  if (source.id !== "station")
    return source.config.projects.some(project => project.id === incident.project && project[role] === scope.actor);

  if (incident.memberWecom && incident.rule === certificateFailureRule) {
    const project = scope.projects.find(row=>row.id===incident.project);
    const job = memberCertificateJobs(source.config).find(job=>job.project===incident.project && job.id===incident.target);
    return !!project && !!job && certificateRecipient(project,source.config,identity,job)[role] === scope.actor;
  }

  return role === "owner" && !!incident.memberWecom && workspace.resources.some(resource =>
    resource.teamHost && resource.code === incident.target &&
    resource.project === incident.project && resource.owner === scope.actor
  );
}

function recipientIncident(source: Source, workspace: Workspace, incident: Incident, notice: Notice, login: string, identity: TeamIdentity) {
  const member = identity.members.member(login);
  if (!member || !isActiveIncident(incident)) return;
  const scope = teamScope(workspace, source.config, identity.members, member, source.extra);
  if (!ownsNotice(source, workspace, incident, notice, scope, identity)) return;
  const view = structuredClone(workspace);
  visibleData(view, scope.config);
  const visible=view.incidents.find(row => row.id === incident.id);
  if (visible) visible.guide=incidentGuide(visible,scope.config,view.resources);
  return visible;
}

function startBackupWait(incident: Incident, notice: Notice, now: number) {
  if (incident.status !== "待接手" || !incident.awaitingDispatch || !incident.backup || notice.person !== incident.owner) return;
  incident.awaitingDispatch = false;
  incident.deadline = now + (incident.ackWindowMinutes ?? 1) * 60000;
  incident.history.push({at:now,title:"主责通知未确认",detail:"保留原通知状态，接手时限到达后通知后备值守。"});
}

function missedBackup(incident: Incident) {
  if (!incident.backup || incident.status !== "待接手" || incident.notificationPaused) return;
  return incident.notices.find(notice => notice.channel === "企业微信" && (
    incident.awaitingDispatch && notice.person === incident.owner && failedDispatch(notice) ||
    incident.memberWecom && incident.rule === certificateFailureRule && incident.escalated &&
      notice.stage === "后备" && notice.person === incident.backup && notice.status === "已取消" &&
      notice.detail === oldCancellation && !notice.providerId
  ));
}

/** SSH 告警与值守机共用原单。事务内领取和记回执，网络请求在事务外完成。 */
export async function deliverMemberNotices(source: Source, identity: TeamIdentity, origin: string, open: (project?:string) => boolean) {
  const { store } = source;
  const now = Date.now();
  const managed = (incident: Incident) => source.id !== "station" || !!incident.memberWecom;
  let incidents = store.load("live").incidents.filter(managed);
  if (open() && incidents.some(incident => escalationDue(incident, now) || missedBackup(incident))) {
    incidents = store.change("live", workspace => {
      const current = workspace.incidents.filter(managed);
      for (const incident of current) {
        const notice = missedBackup(incident);
        if (!notice) continue;
        if (notice.stage === "后备") {
          // 旧版在发送前误取消过仍在待接手的后备通知；沿用原单号及时间重新校验。
          notice.status = "排队中";
          notice.detail = "待核对当前后备接收人。";
        } else startBackupWait(incident, notice, notice.at);
      }
      escalate(workspace, "live", now, current);
      return current;
    });
  }
  const work = incidents
    .flatMap(incident => incident.notices
      .filter(notice => notice.channel === "企业微信" &&
        (notice.status === "排队中" || notice.status === "发送中" && now - notice.at > uncertainAfter))
      .map(notice => ({ incidentId: incident.id, noticeId: notice.id })))
    .slice(0, 12);

  for (const { incidentId, noticeId } of work) {
    if (!open()) return;
    const claimed = store.change("live", workspace => {
      const incident = workspace.incidents.find(row => row.id === incidentId);
      const notice = incident?.notices.find(row => row.id === noticeId);
      if (!incident || !notice) return;
      const configured = source.config.contacts[notice.person]?.userId;
      if (notice.status === "发送中" && Date.now() - notice.at > uncertainAfter) {
        notice.status = "待核对";
        notice.detail = "上次发送未得到结果，请在企微核对原卡片。";
        startBackupWait(incident, notice, Date.now());
        const target = identity.notificationTarget(notice.person, configured, notice.at);
        if (target.login && !target.blocked)
          return { state: "uncertain" as const, login: target.login, notice };
        return;
      }
      if (notice.status !== "排队中") return;
      const target = identity.notificationTarget(notice.person, configured, notice.at);
      const visible = open(incident.project) && target.login && !target.blocked &&
        recipientIncident(source, workspace, incident, notice, target.login, identity);
      if (!visible || !target.login) {
        notice.status = "已取消";
        notice.detail = "当前收件人未开启接收、已无权接收或原单状态已变化。";
        startBackupWait(incident, notice, Date.now());
        return;
      }
      if (!target.userid) {
        notice.status = "未配置";
        notice.detail = "此成员尚未绑定当前企业的企微身份。";
        startBackupWait(incident, notice, Date.now());
        return;
      }
      const queuedAt = notice.at;
      notice.status = "发送中";
      notice.at = Date.now();
      return { state: "claimed" as const, incident: visible, notice, queuedAt, login: target.login, userid: target.userid };
    });
    if (!claimed) continue;
    if (claimed.state === "uncertain") {
      identity.recordNotification(claimed.login, claimed.notice.at, "待核对", claimed.notice.detail);
      continue;
    }

    const { incident, notice, queuedAt, login, userid } = claimed;
    const params = new URLSearchParams({ view: "alerts", project: incident.project, id: incident.id, mode: "live" });
    if (source.id !== "station") params.set("source", source.id);
    const config = { ...source.config, contacts: { ...source.config.contacts, [notice.person]: { userId: userid } } };
    const allowed = () => {
      if (!open(incident.project)) return false;
      const current = store.load("live");
      const currentIncident = current.incidents.find(row => row.id === incidentId);
      const currentNotice = currentIncident?.notices.find(row => row.id === noticeId && row.status === "发送中");
      const target = identity.notificationTarget(notice.person, source.config.contacts[notice.person]?.userId, queuedAt);
      if (!currentIncident || !currentNotice || target.blocked || target.userid !== userid) return false;
      const visible = recipientIncident(source, current, currentIncident, currentNotice, login, identity);
      return !!visible && JSON.stringify(visible.location) === JSON.stringify(incident.location);
    };
    const result = await sendNotice(incident, notice, config, identity.request, false,
      { memberUrl: origin + "/#" + params }, undefined, allowed);

    const recorded = store.change("live", workspace => {
      const current = workspace.incidents.find(row => row.id === incidentId);
      const currentNotice = current?.notices.find(row => row.id === noticeId);
      if (!current || currentNotice?.status !== "发送中" || currentNotice.at !== notice.at) return;
      Object.assign(currentNotice, { status: result.status, detail: result.detail, providerId: result.providerId, at: Date.now() });
      startNoticeClock(current, currentNotice, currentNotice.at);
      if (failedDispatch(currentNotice)) startBackupWait(current, currentNotice, currentNotice.at);
      return true;
    });
    if (recorded) identity.recordNotification(login, queuedAt, result.status, result.detail);
  }
}
