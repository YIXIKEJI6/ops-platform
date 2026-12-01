import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {isolated} from "./fixtures/team-server.mjs";
import {InspectionStore} from "../server/inspection-store.ts";
import {currentProjectIds} from "../server/team-directory.ts";
import {emptyWorkspace} from "../src/domain/model.ts";
import {managedHostEntries} from "../src/domain/host-observation.ts";

test("旧空项目集中管理，个人待接入只保留一项，删除主机后计划与历史各归其位",async t=>{
  const {app,request,host}=await isolated(t);
  app.members.db.prepare("INSERT INTO projects VALUES(?,?,?)").run("legacy","历史空项目","owner");
  const active=async login=>(await request("/api/team",undefined,login)).projects.map(p=>p.id);
  const directory=async login=>(await request("/api/team/projects",undefined,login)).projects;
  assert.ok(!(await active("owner")).includes("legacy"));
  assert.ok((await directory("peer")).some(p=>p.id==="legacy" && !p.used && !p.canRemove));
  await request("/api/team/projects",undefined,"anonymous",401);
  await request("/api/team/project",{id:"legacy"});
  const {id}=await request("/api/team/project",{name:"新项目"});
  assert.deepEqual(await active("owner"),[id]);assert.deepEqual(await active("peer"),[]);
  await request("/api/team/project",{id:"legacy"},"peer");
  assert.deepEqual(await active("peer"),["legacy"]);
  const hostId=await host(id,"新主机"), target="HOST-PLAN-"+hostId;
  assert.ok((await directory("peer")).find(p=>p.id===id).used);
  const plan=await request("/api/team/inspection",{action:"create",name:"读数巡检",seconds:30,target,project:id,requestId:randomUUID()});
  const book=new InspectionStore(app.store.liveDatabase);
  const [job]=book.claim([{id:target,project:id,node:"cloud",kind:"host",label:"主机"}],"cloud",Date.now()+32000);
  book.finish("cloud",{id:job.id,at:job.planned,result:"成功",detail:"已记录读数。"},job.planned);
  assert.equal(job.plan,plan.id);
  await request("/api/team/host/remove",{id:hostId});
  assert.ok(!(await active("owner")).includes(id));assert.ok(!(await active("peer")).includes(id));
  assert.ok(!(await directory("owner")).find(p=>p.id===id).used);
  const snapshot=await request("/api/state?mode=live&view=tasks");
  assert.ok(!snapshot.station.inspections.plans.some(p=>p.id===plan.id));
  assert.ok(snapshot.data.runs.some(r=>r.id===job.id && r.result==="成功"));
  assert.ok(!snapshot.data.projects.some(p=>p.id===id));
  assert.equal(snapshot.station.archivedProjectNames[id],"新项目");
  await request("/api/team/project/remove",{id},"peer",403);
  await request("/api/team/project/remove",{id});
  await request("/api/team/project",{id},"owner",404);
  assert.ok(!(await directory("owner")).some(p=>p.id===id));
  const history=await request("/api/state?mode=live&view=tasks&record="+encodeURIComponent(job.id));
  assert.ok(history.data.runs.some(r=>r.id===job.id));
});

test("接入、资源和总览用可信端点统计同一台主机，来源详情和采集权限保留",async t=>{
  const monitor={project:"ops",instanceId:"i-orders",host:"10.23.45.67",port:22,user:"monitor",seconds:120,knownHostsFile:"fixture"};
  const {request,app,host}=await isolated(t,undefined,{sshMonitors:[monitor]});
  const stale=Date.now()-3*86400000,ecsid="ecs/ops/i-orders",oldId="ecs/ops/i-other";
  app.store.change("live",s=>{
    for(const id of [ecsid,oldId])s.resources.push({id,project:"ops",module:"resources",group:"ECS 主机",code:id,name:"同名主机",owner:"值守人",
      status:"采集中",time:stale,tone:"good",fields:[],sshMonitor:{seconds:120,lastRead:stale,status:"采集中",reads:3,changedAt:stale,detail:""}});
  });
  const id=await host("ops","同名主机");
  const profile=await request("/api/team"), peer=await request("/api/team",undefined,"peer");
  assert.equal(profile.hosts.length,2);
  assert.ok(profile.hosts.some(h=>h.id===id && h.ecsId===ecsid && h.canMaintain && h.status==="采集中"));
  assert.ok(profile.hosts.some(h=>h.id===oldId && h.status==="读数已过期"));
  assert.ok(!peer.hosts.find(h=>h.id===id).canMaintain);
  const snap=await request("/api/state?mode=live&view=resources");
  assert.equal(managedHostEntries(snap.data.resources).length,profile.hosts.length);
  assert.equal(snap.data.resources.find(r=>r.id===ecsid).status,"读数已过期");
  assert.equal(snap.data.resources.find(r=>r.id===id).hostAliasOf,ecsid);
  await request("/api/team/host/remove",{id});
  const fallback=(await request("/api/team")).hosts;
  assert.equal(fallback.length,2);assert.ok(fallback.every(h=>h.status==="读数已过期"));
});

test("当前项目覆盖有效业务依赖，历史审计、已移除规则和已结束告警可收起",()=>{
  const s=emptyWorkspace();
  s.resources=[{project:"backup",module:"backups"},{project:"domain",module:"domains"},{project:"image",module:"images"},
    {project:"old",module:"audit"},{project:"acl",module:"access",status:"已限制"}];
  s.monitoring={rules:{one:{project:"rule",enabled:false},removed:{project:"old",removedAt:20}}};
  s.incidents=[{project:"duty",status:"处理中"},{project:"old",status:"已恢复"}];
  s.runs=[{project:"old"}];s.executing=[{project:"job"}];
  const ids=currentProjectIds(s,{ecs:[{project:"cloud"}],expectedServices:[{project:"service"}],handover:[{project:"handover"}]},["schedule"]);
  assert.deepEqual([...ids].sort(),["acl","backup","cloud","domain","duty","handover","image","job","rule","schedule","service"]);
});
