import assert from "node:assert/strict";
import { test } from "node:test";
import { hostRecordFor, isEcsRecord, isSshRecord, managedHostEntries, managedHosts, resourceTab } from "../src/domain/host-observation.ts";
import { emptyWorkspace } from "../src/domain/model.ts";
import { scopeEvidence } from "../src/domain/verification-evidence.ts";
import { isolated } from "./fixtures/team-server.mjs";

const resource=(id,group,extra={})=>({id,group,module:"resources",project:"a",code:id,name:"相同名称",owner:"同事",
  status:"正常",tone:"good",time:1,fields:[],...extra});

test("主机按项目和已确认的关联归并，两种来源各自保留详情和操作",()=>{
  const ecs=resource("ecs/a/i-instance","ECS 主机");
  const ssh=resource("ssh-team-registration","SSH 主机",{hostAliasOf:ecs.id,memberCanRemoveHost:true,sshMonitor:{lastRead:123}});
  const separate=resource("ssh-team-other","SSH 主机");
  const otherProject=resource("ssh-team-project-b","SSH 主机",{project:"b",hostAliasOf:ecs.id});
  const sshCheck=resource("ssh/a/target","ECS 主机");
  const inputs=[ecs,ssh,separate,otherProject,sshCheck,resource("handover/a","项目交接")];
  const groups=managedHostEntries(inputs),both=groups[0];
  assert.equal(groups.length,4);assert.deepEqual(both.records,[ecs,ssh]);
  assert.equal(hostRecordFor(both,"主机"),ssh);
  assert.equal(hostRecordFor(both,"SSH 主机"),ssh);
  assert.equal(hostRecordFor(both,"ECS 主机"),ecs);
  assert.equal(hostRecordFor(groups[1],"ECS 主机"),undefined);
  assert.equal(hostRecordFor(groups[3],"SSH 主机"),sshCheck);assert.equal(isEcsRecord(sshCheck),false);
  const ecsWithSsh=resource("ecs/a/observed","ECS 主机",{sshSnapshot:{at:1}});
  assert.ok(isEcsRecord(ecsWithSsh) && isSshRecord(ecsWithSsh));
  assert.deepEqual(managedHosts(inputs),groups.map(g=>g.primary));
});

test("旧的五种资源链接进入对应的两页，主机指标按去重后的 ECS 与 SSH 主机统计",()=>{
  for (const group of ["","纳管主机","ECS 主机","SSH 主机","主机"]) assert.equal(resourceTab(group),"主机");
  for (const group of ["项目服务","项目交接","服务与资料"]) assert.equal(resourceTab(group),"服务与资料");
  const data=emptyWorkspace();data.projects=[{id:"a",name:"测试项目",owner:"同事",backup:""}];
  data.resources=[
    resource("ecs/a/i-one","ECS 主机",{cloudSamples:[{at:10}]}),
    resource("one-ssh","SSH 主机",{hostAliasOf:"ecs/a/i-one",sshSnapshot:{at:20}}),
    resource("only-ssh","SSH 主机",{sshSnapshot:{at:30}})
  ];
  const row=scopeEvidence({mode:"live",data,station:{}},"a").find(r=>r.name==="主机指标");
  assert.equal(row.group,"主机");assert.match(row.detail,/2 \/ 2 台主机有观测/);assert.equal(row.at,30);
});

const workspacePath = "/api/state?mode=live";
const directoryViews = ["", "tasks", "audit"];

test("同一监控账号的常规、巡检和审计快照返回同一份有序项目目录", async t => {
  const projects = [
    {id:"a", name:"项目甲", owner:"值守人", backup:""},
    {id:"b", name:"项目乙", owner:"值守人", backup:""},
    {id:"c", name:"项目丙", owner:"值守人", backup:""},
  ];
  const {app,request} = await isolated(t, undefined, {projects});
  app.store.change("live", s => {
    s.resources.push(
      resource("container","容器清单",{module:"images"}),
      resource("host","ECS 主机",{project:"b"}),
      resource("domain","域名绑定",{module:"domains",project:"c"}),
    );
  });
  for (const view of directoryViews) {
    const snapshot = await request(workspacePath + (view ? "&view="+view : ""));
    assert.deepEqual(snapshot.data.projects.map(({id,name}) => ({id,name})), projects.map(({id,name}) => ({id,name})));
    assert.deepEqual(snapshot.data.resources.filter(r=>r.module==="images" && r.group==="容器清单").map(r=>r.project), ["a"]);
  }
});

test("仅有历史审计的项目可以追溯项目名，目录保持为空", async t => {
  const {request} = await isolated(t);
  const {id} = await request("/api/team/project",{name:"历史项目"});
  for (const view of directoryViews) {
    const snapshot = await request(workspacePath + (view ? "&view="+view : ""));
    assert.deepEqual(snapshot.data.projects, []);
    assert.equal(snapshot.station.archivedProjectNames[id], "历史项目");
    if (view==="audit") assert.ok(snapshot.data.resources.some(r => r.module==="audit" && r.project===id));
  }
});

test("各监控账号使用自己的目录，账号切换不混入其他项目", async t => {
  const account = "123456789012";
  const {app,request} = await isolated(t, async (_input,init) =>
    Response.json(init.headers["x-acs-action"]==="GetCallerIdentity" ? {AccountId:account} : {Instances:{Instance:[]}}));
  await request("/api/team/sources",{name:"隔离监控账号",accessKeyId:"test-id",accessKeySecret:"fixture-only",region:"cn-hangzhou"},"owner",201);
  app.store.change("live", s => s.resources.push(resource("station-host","ECS 主机",{project:"ops"})));
  const station = await request(workspacePath);
  const cloud = await request(workspacePath+"&source="+account);
  assert.deepEqual(station.data.projects.map(p=>p.name), ["值守项目"]);
  assert.deepEqual(cloud.data.projects.map(p=>p.name), ["隔离监控账号 · cn-hangzhou"]);
  for (const view of ["tasks","audit"]) {
    const snapshot = await request(workspacePath+"&source="+account+"&view="+view);
    assert.deepEqual(snapshot.data.projects, cloud.data.projects);
  }
});

test("成员接入首台主机后总览自动显示项目，移除最后一台后仍可重新接入",async t=>{
  const {request,host}=await isolated(t);
  const {id}=await request("/api/team/project",{name:"总览空项目验收"});
  const visible=async()=>(await request(workspacePath)).data.projects.some(p=>p.id===id);
  const available=async()=>(await request("/api/team")).projects.some(p=>p.id===id);
  assert.equal(await available(),true);assert.equal(await visible(),false);
  const registered=await host(id,"隔离验收服务器");
  assert.equal(await visible(),true);
  await request("/api/team/host/remove",{id:registered});
  assert.equal(await visible(),false);assert.equal(await available(),false);
  assert.ok((await request("/api/team/projects")).projects.some(p=>p.id===id && !p.used));
  assert.equal((await request("/api/team/project",{id})).created,false);
  assert.equal(await available(),true);
});
