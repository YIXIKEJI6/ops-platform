// 用与网页相同的入口跑两张演练告警，并从最终状态读取处置证据。
const address = process.argv[2];
if (!address) throw Error("用法为 node scripts/practice.mjs <演练网址>");
const origin = new URL(address).origin;
const home = await fetch(origin + "/", {redirect: "error"});
if (!home.ok || !(await home.text()).includes('<meta name="yunxun-workspace" content="training">'))
  throw Error("此地址没有独立演练标记，请打开内测演练链接。");
const cookie = home.headers.getSetCookie().find(header => header.startsWith("yunxun_practice="))?.split(";")[0];
const headers = cookie ? {Cookie: cookie} : {};
async function state() {
  const response = await fetch(origin + "/api/state?mode=demo", {headers, redirect: "error"});
  if (!response.ok) throw Error("无法读取演练会话，HTTP " + response.status);
  const result = await response.json();
  if (result.mode !== "demo" || result.station.accountBound) throw Error("演练身份不匹配。");
  return result.data;
}
async function act(id, action, fields = {}) {
  const response = await fetch(origin + "/api/action", {
    method: "POST", redirect: "error",
    headers: {...headers, Origin: origin, "Content-Type": "application/json", "X-Workbench": "local"},
    body: JSON.stringify({mode: "demo", id, action, ...fields}),
  });
  if (!response.ok) throw Error(action + " 返回 HTTP " + response.status + " " + (await response.json()).message);
}
const fresh = await state();
const pending = fresh.incidents.filter(a => a.id.startsWith("ALT-") && a.status === "待接手" && a.guide);
if (pending.length < 2) throw Error("需要两条待接手的演练告警，请从新的个人练习开始。");
const [first, second] = pending;
await act(first.id, "claim");
await act(first.id, "simulateHealthy");
await act(first.id, "verify");
const latest = (await state()).incidents.find(a => a.id === second.id);
const note = "个人内测已核对模拟数据，本条为演练误报";
await act(second.id, "reviewIncident", {revision: latest.guide.reviewRevision, outcome: "误报", note});
const final = await state();
const recovered = final.incidents.find(a => a.id === first.id);
const closed = final.incidents.find(a => a.id === second.id);
if (recovered?.status !== "已恢复" || recovered.observations.at(-1)?.status !== "恢复" ||
    !recovered.history.some(h => h.title === "复查通过") || closed?.status !== "已解除" ||
    closed.review?.outcome !== "误报" || closed.review.note !== note) throw Error("未取得预期的结案证据。");
console.log(JSON.stringify({mode: "demo", incidents: [
  {id: recovered.id, status: recovered.status, observation: recovered.observations.at(-1).status,
    evidence: recovered.history.findLast(h => h.title === "复查通过").detail},
  {id: closed.id, status: closed.status, outcome: closed.review.outcome, note: closed.review.note},
]}, null, 2));
