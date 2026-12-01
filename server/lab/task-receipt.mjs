import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { close, listen } from "./fixtures.mjs";
import { waitFor, workstation } from "./governance.mjs";

export async function verifyTaskReceipt() {
  const dir = await mkdtemp(join(tmpdir(), "yunxun-job-receipt-"));
  const project = "lab", target = "calc-worker", taskId = "QA-CALC-1";
  const rule = "测试服务入口", route = {project, target, rule};
  const jobs = new Map([[taskId, {id:taskId, state:"running"}]]);
  const requests = [];
  let status = 200, app;
  const api = createServer((req, res) => {
    if (req.url === "/health/worker") { res.writeHead(503).end(); return; }
    requests.push({method:req.method, url:req.url});
    const id = req.url?.split("/")[2], row = jobs.get(id);
    if (req.method !== "GET" || req.url !== "/jobs/" + id || !row) { res.writeHead(404).end(); return; }
    res.writeHead(status, {"content-type":"application/json"}).end(JSON.stringify({job:row}));
  });
  try {
    const origin = "http://127.0.0.1:" + await listen(api);
    const source = {taskId, url:origin + "/jobs/" + taskId, idPath:["job","id"], statePath:["job","state"],
      success:"completed", pending:["running"], failed:["failed"], completedAtPath:["job","completedAt"], seconds:5};
    const svc = {project, target, name:"隔离算力服务", taskReceipt:source};
    const cfg = {keyMinutes:5, urgentMinutes:1, contacts:{本人:{}, 只读成员:{}},
      projects:[{id:project, name:"隔离算力项目", owner:"本人", backup:"", personal:true}],
      routes:[route], probes:[{...route, level:"关键", url:origin + "/health/worker", seconds:86400, expectedStatus:200}],
      expectedServices:[svc]};
    const open = async (operator, config = cfg) => {
      if (app) await app.stop();
      app = undefined;
      app = await workstation(dir, config, operator);
    };
    const row = async () => (await app.state()).resources.find((r) => r.code === target && r.group === "项目服务");
    const check = async () => {
      await app.act("checkTaskReceipt", {project, target, taskId});
      return (await row()).taskReceipt;
    };
    await open("本人");
    await waitFor(async () => (await row())?.taskReceipt?.status === "未完成", "后台登记的本笔任务");
    const incident = (await app.state()).incidents.find((i) => i.target === target && i.rule === rule);
    assert(incident && incident.status !== "已恢复");
    assert.equal((await app.request("checkTaskReceipt", {project, target, taskId:"其他任务"})).code, 409);
    jobs.set(taskId, {id:"其他任务", state:"completed", privateField:"由本机测试生成的未公开字段"});
    assert.match((await check()).detail, /编号.*不一致/);
    jobs.set(taskId, {id:taskId, state:"completed", completedAt:"无效日期"});
    assert.equal((await check()).status, "结果待核实");
    status = 403;
    assert.match((await check()).detail, /HTTP 403/);
    status = 200;

    // 真正执行并核对这笔隔离任务，随后由工作台通过定时只读接口取回其结果。
    const input = join(dir, "work-input");
    await writeFile(input, "abc");
    const digest = createHash("sha256").update(await readFile(input)).digest("hex");
    assert.equal(digest, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    const completedAt = new Date().toISOString();
    jobs.set(taskId, {id:taskId, state:"completed", completedAt, digest});
    const receipt = await waitFor(async () => {
      const receipt = (await row()).taskReceipt;
      return receipt.status === "已完成" && receipt;
    }, "后台核对真实本机任务回执", 12000);
    assert.equal(receipt.completedAt, Date.parse(completedAt));
    assert(receipt.checkedAt >= receipt.completedAt);
    const s = await app.state();
    assert.equal(s.taskReceipts, undefined);
    assert(!JSON.stringify(s).includes(digest) && !JSON.stringify(s).includes("由本机测试生成的未公开字段"));
    assert.equal((await row()).status, "异常");
    assert.notEqual(s.incidents.find((i) => i.id === incident.id).status, "已恢复");
    assert(s.runs.some((r) => r.name === "业务任务核验" && r.result === "成功" && r.schedule?.finishedAt));

    const count = requests.length;
    await open("只读成员", {...cfg, readers:[project]});
    assert.equal((await row()).taskReceipt.status, "已完成");
    assert.equal((await row()).taskReceipt.canCheck, false);
    assert.equal((await app.request("checkTaskReceipt", {project, target, taskId})).code, 403);
    await delay(5200);
    assert.equal(requests.length, count);
    await open("本人");
    status = 403;
    const degraded = await check();
    assert.equal(degraded.status, "结果待核实");
    assert.equal(degraded.lastConfirmed?.completedAt, receipt.completedAt);
    status = 200;
    const nextId = "QA-CALC-2";
    jobs.set(nextId, {id:nextId, state:"failed"});
    svc.taskReceipt = {...source, taskId:nextId, url:origin + "/jobs/" + nextId};
    await open("本人");
    const next = await waitFor(async () => {
      const result = (await row()).taskReceipt;
      return result.taskId === nextId && result.status === "已失败" && result;
    }, "新任务的独立失败回执");
    assert.equal(next.lastConfirmed, undefined);
    assert(requests.every((r) => r.method === "GET" && ["/jobs/" + taskId, "/jobs/" + nextId].includes(r.url)));
    return {detail:"隔离算力任务实际计算并校验了文件 SHA-256，后台按任务编号读取完成时间。其他任务、无效时间、权限不足均保留待核实。同一服务的 HTTP 503 告警继续处理，新任务取得独立失败回执。",
      evidence:[{label:"隔离任务", value:taskId}, {label:"任务完成时间", value:completedAt}, {label:"未受影响的告警", value:incident.id}]};
  } finally {
    await app?.stop();
    await close(api);
    await rm(dir, {recursive:true, force:true});
  }
}
