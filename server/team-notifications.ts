import { isActiveIncident, type Incident, type Project, type Workspace } from "../src/domain/model.ts";
import { visibleData } from "./access.ts";
import { sendNotice } from "./channels.ts";
import type { LiveConfig } from "./config.ts";
import type { accountStore } from "./db.ts";
import { startNoticeClock } from "./rules.ts";
import type { TeamIdentity } from "./team-identity.ts";
import { teamScope } from "./team-workspace.ts";
import { certificateFailureRule, certificateRecipient, memberCertificateJobs } from "./team-certificates.ts";

type Source = {
  id: string;
  store: ReturnType<typeof accountStore>;
  config: LiveConfig;
  extra: Project[];
};

const uncertainAfter = 60_000;

function ownsNotice(source: Source, workspace: Workspace, incident: Incident, scope: ReturnType<typeof teamScope>, identity: TeamIdentity) {
  if (incident.owner !== scope.actor) return false;
  if (source.id !== "station")
    return source.config.projects.some(project => project.id === incident.project && project.owner === scope.actor);

  if (incident.memberWecom && incident.rule === certificateFailureRule) {
    const project = scope.projects.find(row=>row.id===incident.project);
    const job = memberCertificateJobs(source.config).find(job=>job.project===incident.project && job.id===incident.target);
    return !!project && !!job && certificateRecipient(project,source.config,identity,job).owner === scope.actor;
  }

  return !!incident.memberWecom && workspace.resources.some(resource =>
    resource.teamHost && resource.code === incident.target &&
    resource.project === incident.project && resource.owner === scope.actor
  );
}

function recipientIncident(source: Source, workspace: Workspace, incident: Incident, login: string, identity: TeamIdentity) {
  const member = identity.members.member(login);
  if (!member || !isActiveIncident(incident)) return;
  const scope = teamScope(workspace, source.config, identity.members, member, source.extra);
  if (!ownsNotice(source, workspace, incident, scope, identity)) return;
  const view = structuredClone(workspace);
  visibleData(view, scope.config);
  return view.incidents.find(row => row.id === incident.id);
}

/** SSH 告警与值守机共用原单。事务内领取和记回执，网络请求在事务外完成。 */
export async function deliverMemberNotices(source: Source, identity: TeamIdentity, origin: string, open: (project?:string) => boolean) {
  const { store } = source;
  const now = Date.now();
  const work = store.load("live").incidents
    .filter(incident => source.id !== "station" || incident.memberWecom)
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
      if (notice.status === "发送中" && Date.now() - notice.at > uncertainAfter) {
        notice.status = "待核对";
        notice.detail = "上次发送未得到结果，请在企微核对原卡片。";
        const target = identity.notificationTarget(notice.person, undefined, notice.at);
        if (target.login && !target.blocked)
          return { state: "uncertain" as const, login: target.login, notice };
        return;
      }
      if (notice.status !== "排队中") return;
      const target = identity.notificationTarget(notice.person, undefined, notice.at);
      const visible = open(incident.project) && target.login && !target.blocked &&
        recipientIncident(source, workspace, incident, target.login, identity);
      if (!visible || !target.login) {
        notice.status = "已取消";
        notice.detail = "已暂停接收、原单已结束或收件人已变化。";
        return;
      }
      if (!target.userid) {
        notice.status = "未配置";
        notice.detail = "此成员尚未绑定当前企业的企微身份。";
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
      const target = identity.notificationTarget(notice.person, undefined, queuedAt);
      return !!currentIncident && currentIncident.notices.some(row => row.id === noticeId && row.status === "发送中") &&
        target.userid === userid &&
        JSON.stringify(recipientIncident(source, current, currentIncident, login, identity)?.location) === JSON.stringify(incident.location);
    };
    const result = await sendNotice(incident, notice, config, identity.request, false,
      { memberUrl: origin + "/#" + params }, undefined, allowed);

    const recorded = store.change("live", workspace => {
      const current = workspace.incidents.find(row => row.id === incidentId);
      const currentNotice = current?.notices.find(row => row.id === noticeId);
      if (!current || currentNotice?.status !== "发送中" || currentNotice.at !== notice.at) return;
      Object.assign(currentNotice, { status: result.status, detail: result.detail, providerId: result.providerId, at: Date.now() });
      startNoticeClock(current, currentNotice, currentNotice.at);
      return true;
    });
    if (recorded) identity.recordNotification(login, queuedAt, result.status, result.detail);
  }
}
