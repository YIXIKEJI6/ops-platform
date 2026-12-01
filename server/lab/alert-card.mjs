import assert from "node:assert/strict";

export async function verifyAlertCard({
  cfg,
  f,
  start,
  state,
  act,
  exchange,
  until,
  origin,
}) {
  const project = "card-lab",
    target = "card-service",
    rule = "入口可用性";
  const route = { project, target, rule };
  cfg.projects.push({
    id: project,
    name: "处置卡演练",
    personal: true,
    owner: "值守甲",
    backup: "",
  });
  cfg.routes.push(route);
  cfg.probes.push({
    ...route,
    url: f.url + "/card-service",
    expectedStatus: 200,
    expectedText: "dispatch-ready",
    seconds: 86400,
    level: "关键",
  });
  cfg.notificationChannels = { key: ["企业微信"], urgent: ["企业微信"] };
  await start("值守甲");
  await until(async () => {
    const s = await state();
    return (
      s.station.personalWecom?.ready &&
      s.data.resources.some(
        (r) =>
          r.project === project &&
          r.group === "项目服务" &&
          r.status === "正常",
      )
    );
  });

  Object.assign(f.cardProbe, { status: 503, ready: false, rejectSend: true });
  await act("inspect", { project });
  const current = async () =>
    (await state()).data.incidents.find((a) => a.project === project);
  const held = await until(async () => {
    const a = await current();
    return (
      f.cardProbe.rejected === 1 && a?.notices[0]?.status === "排队中" && a
    );
  });
  assert.equal(held.awaitingDispatch, true);
  assert.equal(
    (await state()).station.personalWecom.needsTrustedIp,
    "192.0.2.8",
  );
  f.cardProbe.rejectSend = false;
  await act("checkPersonalWecom", { project });
  const accepted = await until(async () => {
    const a = await current();
    return a.notices[0]?.status === "接口受理" && a;
  });
  assert.equal(accepted.notices[0].id, held.notices[0].id);
  assert.equal(accepted.notices.length, 1);
  const msg = f.messages.find(
    (m) => m.msgid === accepted.notices[0].providerId,
  );
  const card = msg.b.template_card;
  assert.equal(msg.b.touser, "qa-owner");
  assert.match(card.main_title.title, /503/);
  assert.match(card.sub_title_text, /建议.*上游/);
  const url = card.card_type === "text_notice" ? new URL(card.card_action.url) :
    new URL("/alert/" + project + "/" + accepted.id, origin);
  if (card.card_type === "button_interaction") assert(card.button_list.some((b) => b.key === "claim"));
  assert.equal(url.origin, origin);
  const opened = await fetch(url, { redirect: "manual" });
  assert.equal(opened.status, 302);
  const location = new URL(opened.headers.get("location"), origin);
  assert.deepEqual(
    Object.fromEntries(new URLSearchParams(location.hash.slice(1))),
    { view: "alerts", project, id: accepted.id, mode: "live" },
  );

  const id = accepted.id,
    revision = accepted.guide.revision;
  const recheck = (rev) => act("recheckIncident", { id, revision: rev });
  assert.equal((await current()).status, "待接手");
  const receipt = { id, noticeId: accepted.notices[0].id };
  await act("confirmWecomReceived", receipt);
  await act("confirmWecomReceived", receipt);
  const confirmed = await current();
  assert.equal(confirmed.notices[0].clientReceipt.actor, "值守甲");
  assert.equal(confirmed.notices[0].status, "接口受理");
  assert.equal(
    confirmed.history.filter((h) => h.title === "本人核实企微收件").length,
    1,
  );
  await act("claim", { id });
  await recheck(revision);
  assert.equal((await current()).status, "处理中");
  f.cardProbe.status = 200;
  await recheck(revision);
  const partial = await current();
  assert.equal(partial.status, "处理中");
  assert.match(partial.guide.headline, /业务标记/);
  assert.notEqual(partial.guide.revision, revision);
  assert.equal(
    (
      await exchange("/api/action", {
        mode: "live",
        action: "recheckIncident",
        id,
        revision,
      })
    ).code,
    409,
  );
  f.cardProbe.ready = true;
  await recheck(partial.guide.revision);
  const end = await current(),
    recovery = end.observations.at(-1);
  assert.equal(end.id, id);
  assert.equal(end.status, "已恢复");
  assert.equal(recovery.status, "恢复");
  assert(recovery.at > end.last);
  assert.match(recovery.detail, /HTTP 200.*业务标记匹配/);
  assert(end.history.some((h) => h.title === "复查通过"));
  assert.equal(end.notices.length, 1);
  assert.equal(end.notices[0].channel, "企业微信");
  return {
    detail:
      "HTTP 503 触发告警。企微明确拒绝后保留原通知，连接恢复后受理一张卡。卡片打开同一待办，接手后 HTTP 200 缺业务标记仍待处理，标记匹配后才关单。",
    evidence: [
      { label: "工作台事件", value: id },
      { label: "回环企微回执", value: msg.msgid },
      {
        label: "业务恢复观测",
        value: recovery.source + " · " + recovery.detail,
      },
    ],
  };
}
