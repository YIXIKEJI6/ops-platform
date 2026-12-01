import assert from "node:assert/strict";
import { test } from "node:test";
import { audit, verify } from "../server/rules.ts";
import { mergeTeamAudit } from "../server/team-audit.ts";
import { displayAuditRecord, recoveryAuditMessages } from "../src/domain/audit-record.ts";
import { emptyWorkspace } from "../src/domain/model.ts";
import { isolated } from "./fixtures/team-server.mjs";

test("旧巡检记录使用企微绑定补全，项目审计权限不附带他人的请求 IP", async t => {
  const { app, request } = await isolated(t);
  const db = app.members.db;
  db.prepare("INSERT INTO team_bindings(login,corp,userid,wecomName) VALUES(?,?,?,?)")
    .run("owner", "verified-corp", "lin.audit", "林晓");

  const operation = db.prepare(`INSERT INTO team_operations(at,actor,corp,wecom,wecomName,ip,action,target,result,source,project)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(Date.now(), "owner", "verified-corp", "lin.audit", "林晓", "192.0.2.21",
    "设置巡检计划", "plan-linked", "成功", "station", "ops");

  const ids = app.store.change("live", state => {
    const historical = audit(state, "ops", "设置巡检计划", "plan-old", "成员/owner", "暂停", "成员工作台");
    const linked = audit(state, "ops", "设置巡检计划", "plan-linked", "成员/owner", "启用", "成员工作台");
    linked.memberOperationId = Number(operation.lastInsertRowid);
    const unbound = audit(state, "ops", "设置巡检计划", "plan-unbound", "成员/peer", "暂停", "成员工作台");
    const platform = audit(state, "ops", "巡检调度", "plan-native", "值守机调度器", "成功", "平台");
    return { historical: historical.id, linked: linked.id, unbound: unbound.id, platform: platform.id };
  });

  for (const [viewer, ip] of [["owner", "192.0.2.21"], ["peer", undefined]]) {
    const { data } = await request("/api/state?mode=live&view=audit", undefined, viewer);
    const view = id => displayAuditRecord(data.resources.find(row => row.id === id));
    for (const id of [ids.historical, ids.linked]) {
      const person = view(id);
      assert.equal(person.name, "林晓");
      assert.equal(person.userid, "lin.audit");
      assert.ok(!person.fields.some(([, value]) => value === "成员/owner"));
    }
    assert.equal(view(ids.linked).ip, ip);
    assert.equal(view(ids.historical).ip, undefined);
    assert.equal(view(ids.unbound).name, "企微身份待核验");
    assert.equal(view(ids.platform).name, "值守机调度器");
  }
});

test("成员历史按核验身份展示，姓名补全不能跨企业或通过失败登录目标推断", () => {
  const makeOp = (id, extra) => ({ id, at: id, actor: "wx-generated", corp: "", wecom: "", wecomName: "",
    ip: "192.0.2.13", action: "登录", target: "wx-generated", result: "成功", source: "", project: "", ...extra });
  const operations = [
    makeOp(1, {}),
    makeOp(2, { corp: "corp-new", wecom: "LIN.AUDIT", wecomName: "留档姓名" }),
    makeOp(3, { corp: "corp-new", wecom: "LIN.AUDIT" }),
    makeOp(4, { corp: "corp-old", wecom: "lin.audit" }),
    makeOp(5, { actor: "", result: "失败（HTTP 401）" }),
  ];
  const data = emptyWorkspace();
  mergeTeamAudit({ data }, operations, "station", login => {
    assert.equal(login, "wx-generated");
    return { corp: "corp-new", userid: "lin.audit", wecomName: "林晓" };
  });

  const projected = data.resources.map(displayAuditRecord);
  assert.deepEqual(projected.map(row => row.name), ["林晓", "留档姓名", "林晓", "lin.audit", "未认证"]);
  assert.deepEqual(projected.map(row => row.userid), ["lin.audit", "LIN.AUDIT", "LIN.AUDIT", "lin.audit", undefined]);
  assert.ok(projected.every(row => !row.target && !JSON.stringify(row).includes("wx-generated")));
});

test("复核动作有回执时，历史和新增记录仍展示实际恢复结果", () => {
  const state=emptyWorkspace(), now=Date.now();
  const member="成员/owner", project="ops";
  const incident={id:"ALT-1",project,status:"处理中",last:now-2,observations:[],history:[],notices:[]};
  assert.equal(verify(state,incident,member,now),recoveryAuditMessages.pending);
  assert.equal(incident.status,"处理中");
  const [pending]=state.resources;
  assert.equal(pending.status,"待恢复证据");
  pending.memberOperationId=1;
  const old=audit(state,project,"复核业务恢复","ALT-2",member,recoveryAuditMessages.pending,"项目复查规则");
  old.memberOperationId=2;

  incident.observations.push({at:now-1,status:"恢复"});
  assert.equal(verify(state,incident,member,now),recoveryAuditMessages.recovered);
  assert.equal(incident.status,"已恢复");
  const [recovered]=state.resources;
  assert.equal(recovered.status,"已恢复");
  recovered.memberOperationId=3;
  const operation=(id,target)=>({id,at:now,actor:"owner",corp:"",wecom:"",wecomName:"",ip:"",action:"复核恢复",
    target,result:"成功",source:"station",project});
  mergeTeamAudit({data:state},[operation(1,incident.id),operation(2,"ALT-2"),operation(3,incident.id)],"station");
  assert.deepEqual(state.resources.map(r=>[r.status,r.tone,Object.fromEntries(r.fields)["请求结果"]]),
    [["已恢复","good","成功"],["待恢复证据","warn","成功"],["待恢复证据","warn","成功"]]);
});

test("没有原值守机心跳时，保存项目资料不会替代心跳",async t=>{
  const {app,request}=await isolated(t);
  app.store.change("live",state=>{state.updated=Date.now();});
  const {data,station}=await request("/api/state?mode=live");
  assert.ok(data.updated>0);
  assert.equal(station.worker,0);
  assert.equal(station.cloudWorker,0);
});
