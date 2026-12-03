import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { emptyWorkspace } from "../src/domain/model.ts";
import { probe, validateProbes } from "../server/probes.ts";
import { incidentGuide, incidentProbe } from "../server/incident-guide.ts";
import { verify } from "../server/rules.ts";
import { receiptBinding, validTaskReceiptSource } from "../server/task-receipts.ts";
import { personalSetup } from "../src/domain/access-checklist.ts";
import { verifyTaskReceipt } from "../server/lab/task-receipt.mjs";

const target = { project: "p", target: "指定任务", rule: "结果核验", level: "关键", seconds: 60 };
const config = {
  projects: [{ id: "p", name: "测试", owner: "本人", personal: true }],
  routes: [target], keyMinutes: 10, urgentMinutes: 5,
};

test("业务回执只核对指定字段和值类型，缺失、超长和格式错误保留原告警", async (t) => {
  let body = '{"job":{"done":"false"},"other":{"done":false}}';
  const server = createServer((_req, res) => res.end(body));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const p = { ...target, url: "http://127.0.0.1:" + server.address().port, expectedJson: { path: ["job","done"], equals: false } };
  const ws = emptyWorkspace(), store = { change: (_mode, edit) => edit(ws) };
  let observedAt = Date.now();
  t.mock.method(Date, "now", () => observedAt);
  const sample = () => {
    observedAt += 1;
    return probe(store, { ...config, probes: [p] }, p, "只读巡检");
  };
  try {
    assert.match(await sample(), /未达到登记值/);
    const id = ws.incidents[0].id;
    for (const [next, message] of [
      ['{"other":{"done":false}}', /缺少业务字段/],
      ['{"job":[{"done":false}]}', /缺少业务字段/],
      ['not JSON', /有效 JSON/],
      ['{"job":{"done":false}}' + " ".repeat(32768), /超过 32 KiB/],
    ]) {
      body = next;
      assert.match(await sample(), message);
      assert.notEqual(ws.incidents[0].status, "已恢复");
    }
    body = '{"job":{"done":false}}';
    assert.match(await sample(), /业务字段 job.done 匹配登记值/);
    assert.equal(ws.incidents[0].id, id);
    assert.equal(ws.incidents[0].status, "已恢复");
    assert.equal(ws.incidents.length, 1);
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
});

test("更换 URL 或业务字段不会关闭原故障，原入口恢复才能关原单", async t => {
  const serverState = { checkout: 503, health: 200, result: "pending" };
  const server = createServer((req, res) => {
    res.statusCode = req.url === "/checkout" ? serverState.checkout : serverState.health;
    res.end(JSON.stringify({state: serverState.result}));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = "http://127.0.0.1:" + server.address().port;
  const original = { ...target, url: origin + "/checkout", expectedJson: {path:["state"], equals:"done"} };
  const health = { ...target, url: origin + "/health" };
  const workspace = emptyWorkspace();
  const store = { change: (_mode, edit) => edit(workspace) };
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const check = p => {
    now += 100;
    validateProbes([p], config);
    return probe(store, {...config, probes:[p]}, p, "隔离巡检");
  };
  await check(original);
  const old = workspace.incidents[0];
  // 现存活动单没有新版标识，但保留了首次故障的探针指纹。
  delete old.observations[0].serviceProbe;
  await check(health);
  assert.equal(old.status, "待接手");
  const updated = {...config, probes:[health]};
  assert.equal(incidentProbe(old, updated), undefined);
  assert.equal(incidentGuide(old, updated, workspace.resources).headline, "原业务入口待核实");
  serverState.health = 503;
  await check(health);
  assert.equal(workspace.incidents.length, 2);
  const changed = workspace.incidents[0];
  assert.notEqual(changed.id, old.id);
  serverState.health = 200;
  await check(health);
  assert.equal(changed.status, "已恢复");
  assert.equal(old.status, "待接手");
  serverState.checkout = 200;
  await check({...original, expectedJson:{path:["state"], equals:"pending"}});
  assert.equal(old.status, "待接手");
  await check(original);
  assert.equal(old.status, "待接手");
  const mismatch = structuredClone(old);
  mismatch.observations.push({...changed.observations.at(-1), at:now+1});
  verify(workspace, mismatch, "复核人", now+2);
  assert.equal(mismatch.status, "待接手");
  serverState.result = "done";
  await check(original);
  assert.equal(old.status, "已恢复");
});

test("受保护的查询只使用登记的 HTTPS 凭据，缺少授权时保留未知", async () => {
  const p = { ...target, url: "https://127.0.0.1", expectedJson: { path: ["job","state"], equals: "done" }, tokenEnv: "OPS_PROBE_MISSING_TEST" };
  validateProbes([p], config);
  for (const override of [{ url: "http://127.0.0.1" }, { tokenEnv: "OPS_WECOM_SECRET" }, { expectedText: "done" },
    { expectedJson: { path: [], equals: "done" } }, { expectedJson: { path: ["job"], equals: {} } }])
    assert.throws(() => validateProbes([{ ...p, ...override }], config));
  const ws = emptyWorkspace(), store = { change: (_mode, edit) => edit(ws) };
  const saved = process.env[p.tokenEnv];
  try {
    delete process.env[p.tokenEnv];
    assert.match(await probe(store, { ...config, probes: [p] }, p, "只读巡检"), /凭据尚未配置/);
    assert.equal(ws.resources.find((r) => r.group === "项目服务").status, "无数据");
    assert.equal(ws.runs[0].result, "结果未知");
    assert.equal(ws.incidents.length, 0);
  } finally {
    if (saved !== undefined) process.env[p.tokenEnv] = saved;
  }
});

test("单笔查询必须绑定任务，状态按数据类型匹配，凭据只经 HTTPS 提供", () => {
  const source = {taskId:"J-71", url:"https://jobs.example.invalid/jobs/J-71", statePath:["result","status"], success:1, failed:[0], pending:["1"]};
  assert(validTaskReceiptSource(source));
  for (const extra of [
    {url:"https://jobs.example.invalid/jobs"}, {url:"https://a:b@jobs.example.invalid/jobs/J-71"},
    {url:"https://jobs.example.invalid/jobs/J-71?secret=credential"}, {idPath:["constructor"]},
    {statePath:[]}, {pending:[1]}, {failed:[false, false]}, {seconds:0}, {tokenEnv:"OPS_WECOM_SECRET"},
    {tokenEnv:"OPS_PROBE_JOB_READ", url:"http://127.0.0.1/jobs/J-71"},
  ]) assert.equal(validTaskReceiptSource({...source, ...extra}), false);
  assert(validTaskReceiptSource({...source, url:"https://jobs.example.invalid/query?id=J-71", tokenEnv:"OPS_PROBE_JOB_READ"}));
  const service = {project:"lab", target:"worker"};
  assert.notEqual(receiptBinding(service, source), receiptBinding({...service, project:"peer"}, source));
  assert.notEqual(receiptBinding(service, source), receiptBinding(service, {...source, success:"1"}));
});

test("主机留有‘未取得任务完成回执’时，仍列出缺少的只读业务资料", () => {
  const data = emptyWorkspace();
  const service = {code:"worker", project:"p", group:"项目服务", dockerService:{}, fields:[
    ["业务核验时间（北京时间）","11/20 10:00"], ["业务核验记录","已读取日志，未取得任务完成回执。"]]};
  data.resources.push(service);
  const detail = () => personalSetup({mode:"live", station:{}, data}, "p").find((r) => r.title === "业务入口巡检").detail;
  assert.match(detail(), /请提供一笔允许核验的任务编号/);
  service.taskReceipt = {status:"待接入", detail:"待接入"};
  assert.match(detail(), /worker · 待接入/);
  assert.match(detail(), /固定 HTTPS 只读查询地址/);
  service.taskReceipt = {status:"已完成", taskId:"QA-1", detail:"状态为 done。"};
  assert.match(detail(), /任务 QA-1 · 已完成/);
  assert.doesNotMatch(detail(), /请提供一笔允许核验的任务编号/);
});

test("工作台手动与定时核验同一笔任务，保留终态、项目权限及原服务告警", async () => {
  const report = await verifyTaskReceipt();
  assert(report.evidence.some(({label}) => label === "任务完成时间"));
});
