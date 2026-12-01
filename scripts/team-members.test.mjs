import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { fixturePassword, fixtureReading, fixtureTransport } from "./fixtures/team-password.mjs";
import { get as httpGet } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { teamDirectory, TeamMembers } from "../server/team-members.ts";
import { buildTeamServer } from "../server/team-server.ts";
import { teamAction, teamProjects, teamSnapshot } from "../server/team-workspace.ts";
import { passwordReading, recordTeamSample, validReading } from "../server/team-hosts.ts";
import { SshFailure } from "../server/team-password-host.ts";
import { managedHosts } from "../src/domain/host-observation.ts";
import { emptyWorkspace } from "../src/domain/model.ts";
import { observe } from "../server/rules.ts";

const shared = {id:"company",name:"共享业务",owner:"值守人",backup:""};
const config = {operator:"值守人",projects:[shared],contacts:{值守人:{}},routes:[],keyMinutes:10,urgentMinutes:5};
const pw = "isolated-demo-password";

test("Windows 采集程序按换行成帧，已启动与未连接的超时使用各自回执",()=>{
  const source=String.raw`
import base64
import os
from pathlib import Path
import sys
sys.path.insert(0, 'server')
from team_password_sample import windows_command, read_sample
command, payload = windows_command(Path('server'))
bootstrap = base64.b64decode(command.split()[-1]).decode('utf-16le')
assert payload.endswith(b"\n") and payload.count(b"\n") == 1
assert '[Console]::In.ReadLine()' in bootstrap
for marker, expected in [('yunxun-windows-started', 14), ('', 10)]:
    child = 'import sys,time; print(' + repr(marker) + ', file=sys.stderr, flush=True); time.sleep(5)'
    assert read_sample([sys.executable, '-c', child], os.environ, payload, 1) == expected
`;
  execFileSync("python3",["-B","-c",source],{timeout:7000});
});

test("Windows 已连接超时后只补采一次，密码错误直接返回",async()=>{
  let attempts=0;
  const vault={transport:{sample:async()=>{
    if (++attempts===1) throw new SshFailure("timeout");
    return JSON.stringify(fixtureReading);
  }}};
  const endpoint={platform:"windows"};
  assert.deepEqual(await passwordReading(vault,endpoint,"fixture-key",fixturePassword),fixtureReading);
  assert.equal(attempts,2);
  for (const [issue,expected] of [["timeout",2],["password",1]]) {
    attempts=0;
    vault.transport.sample=async()=>{attempts++;throw new SshFailure(issue);};
    await assert.rejects(passwordReading(vault,endpoint,"fixture-key",fixturePassword),{issue});
    assert.equal(attempts,expected);
  }
});

function temp(t) {const dir=mkdtempSync(join(tmpdir(),"yx-team-")); t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir;}
async function unusedPort() {
  const server=createServer();
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const {port}=server.address();
  await new Promise(resolve=>server.close(resolve));
  return port;
}
async function users(t) {
  const members=new TeamMembers(temp(t)); t.after(()=>members.db.close());
  for (const login of ["one","two"]) await members.provision({login,password:pw},"local");
  members.ensureProject("one","已有的业务项目",()=>members.projects());
  return {members,one:members.member("one"),two:members.member("two"),own:members.projects()[0]};
}
test("预配个人账号登录、退出和停用及时生效",async t=>{
  const members=new TeamMembers(temp(t));t.after(()=>members.db.close());
  const login=await members.provision({login:"one",password:pw},"local");
  const token=await members.signIn({login,password:pw});
  assert.equal(members.projects().length,0);
  await assert.rejects(members.signIn({login,password:"wrong"}));
  const second=await members.signIn({login,password:pw});
  members.logout(token);assert.equal(members.session(token),undefined);assert.equal(members.session(second).login,login);
  members.disable(login,"local");assert.equal(members.session(second),undefined);
});
test("个人账号只能由值守端开通，并发重名和停用账号不会被覆盖",async t=>{
  const members=new TeamMembers(temp(t));
  t.after(()=>members.db.close());
  const provision=password=>members.provision({login:" Colleague ",password,admin:true},"local");
  await assert.rejects(provision("short"));
  const passwords=[pw+"-first",pw+"-second"];
  const attempts=await Promise.allSettled(passwords.map(provision));
  const index=attempts.findIndex(a=>a.status==="fulfilled");
  assert.ok(index>=0);assert.equal(attempts[index].value,"colleague");
  assert.equal(attempts[1-index].reason.status,409);
  const session=await members.signIn({login:"colleague",password:passwords[index]});
  const colleague=members.session(session);
  assert.equal(colleague.admin,0);
  assert.deepEqual(members.projects(),[]);
  await assert.rejects(members.signIn({login:"colleague",password:passwords[1-index]}),e=>e.status===401);
  const events=members.db.prepare("SELECT actor,target FROM events WHERE action='开通个人账号'").all();
  assert.equal(events.length,1);assert.equal(events[0].actor,"local");assert.equal(events[0].target,"colleague");
  members.disable("colleague","local");
  await assert.rejects(provision(pw),e=>e.status===409);
  assert.equal(members.session(session),undefined);
});
test("新增共享项目后保留默认项目和原主机；旧同名项目保持各自的编号",async t=>{
  const {members,own,one,two}=await users(t);
  const s=emptyWorkspace(), fresh={...config,projects:[]};
  const original=teamProjects(s,fresh,[])[0];
  s.resources.push({id:"old-host",code:"old-host",name:"原主机",module:"resources",group:"SSH 主机",
    project:original.id,owner:"成员/one",fields:[],status:"等待授权",time:1});
  const available=()=>teamProjects(s,fresh,members.projects());
  assert.deepEqual(available().map(p=>p.id),[original.id,own.id]);
  assert.deepEqual(members.ensureProject(two.login,original.name,available),{id:original.id,name:original.name,created:false});
  const after=teamSnapshot(structuredClone(s),config,members,one);
  assert.ok(after.data.resources.some(r=>r.id==="old-host" && r.project===original.id));
  members.db.prepare("INSERT INTO projects VALUES(?,?,?)").run("legacy-duplicate",own.name,two.login);
  assert.throws(()=>members.ensureProject(one.login,own.name,available),e=>e.status===409);
  assert.deepEqual(available().filter(p=>p.name===own.name).map(p=>p.id),[own.id,"legacy-duplicate"]);
  members.disable(two.login,"local");
  assert.throws(()=>members.ensureProject(two.login,"离职后的项目",available),e=>e.status===403);
});
test("纳管列表合并同项目同端点的已验证 SSH 和 ECS，优先使用最新读数", async t => {
  const {members, one, own} = await users(t);
  const state = emptyWorkspace();
  const monitor = {project:shared.id, instanceId:"i-compute", host:"10.2.3.4", port:22, user:"ops", seconds:120, knownHostsFile:"fixture"};
  const host = {id:"ecs/company/i-compute", code:monitor.instanceId, module:"resources", name:"旧 ECS",
    group:"ECS 主机", project:shared.id, owner:"值守人", fields:[], status:"运行中", tone:"good", time:100,
    sshMonitor:{seconds:120, lastRead:100, reads:1, status:"采集中", changedAt:100, detail:""}};
  const registered = (id, {project = shared.id, port = 22, verified = true} = {}) => ({
    id, code:id, module:"resources", name:id, group:"SSH 主机", project, owner:"成员/one",
    fields:[], status:"采集中", tone:"good", time:200,
    teamHost:{address:monitor.host, port, user:"monitor", enabled:verified, verified,
      publicKey:"fixture", reads:verified ? 1 : 0, next:0, lastRead:verified ? 200 : undefined},
  });
  state.resources.push(host, registered("live"), registered("other-port", {port:2200}),
    registered("other-project", {project:own.id}), registered("unverified", {verified:false}));

  const project = (sshMonitors, data = state) =>
    teamSnapshot(structuredClone(data), {...config, sshMonitors}, members, one).data.resources;
  const rows = project([monitor]);
  assert.equal(rows.length, 5);
  assert.equal(rows.find(row => row.id === "live").hostAliasOf, host.id);
  assert.equal(rows.find(row => row.id === "live").teamHost, undefined);
  assert.deepEqual(managedHosts(rows).map(row => row.id), ["live", "other-port", "other-project", "unverified"]);

  const second = {...host, id:"ecs/company/i-other", code:"i-other"};
  const ambiguous = project([monitor, {...monitor, instanceId:second.code}], {...state, resources:[...state.resources, second]});
  assert.equal(managedHosts(ambiguous).length, 6);

  assert.equal(managedHosts(project([])).length,5);
});
test("已登录成员共享既有项目与告警，接手与核实保留实际操作者",async t=>{
  const {members,one,two,own}=await users(t), s=emptyWorkspace();
  for(const p of [shared,own]) observe(s,"live",p,{eventId:p.id,project:p.id,target:"disk",rule:"disk",title:"disk",level:"关键",observedAt:2,status:"异常",detail:"容量超阈值"},{key:10,urgent:5,channels:{key:[],urgent:[]}},2);
  const mine=s.incidents.find(a=>a.project===own.id), common=s.incidents.find(a=>a.project===shared.id);
  const act=(user,action,id,extra={})=>teamAction(s,config,members,user,{mode:"live",action,id,...extra});
  const view=user=>teamSnapshot(structuredClone(s),config,members,user);
  assert.equal(view(two).monitoring.billing.project, shared.id);
  assert.deepEqual(new Set(view(two).data.incidents.map(i=>i.id)),new Set([common.id,mine.id]));
  assert.deepEqual(view(two).data.projects,view(one).data.projects);
  act(one,"claim",common.id);
  assert.ok(view(two).data.incidents.every(i=>i.memberCanHandle));
  act(two,"claim",mine.id);
  assert.equal(mine.assignee,"成员/two");
  assert.throws(()=>act(one,"claim",mine.id),e=>e.status===409);
  const item=view(two).data.incidents.find(a=>a.id===mine.id);
  assert.throws(()=>act(two,"reviewIncident",mine.id,{outcome:"误报",note:"有证据",revision:"stale"}),e=>e.status===409);
  act(two,"reviewIncident",mine.id,{outcome:"确认故障",note:"超过设置的阈值",revision:item.guide.reviewRevision});
  assert.equal(mine.review.actor,"成员/two");
  assert.match(act(two,"verify",mine.id),/继续跟进/);
  const confirmed=view(two).data.incidents.find(a=>a.id===mine.id);
  const close={note:"转交专项处置",revision:confirmed.guide.reviewRevision};
  assert.throws(()=>act(one,"closeIncident",mine.id,close),e=>e.status===409);
  assert.throws(()=>act(two,"closeIncident",mine.id,{...close,note:""}),e=>e.status===400);
  act(two,"closeIncident",mine.id,close);
  act(two,"closeIncident",mine.id,close);
  assert.equal(mine.status,"已解除");
  assert.deepEqual(mine.review,confirmed.review);
  assert.deepEqual(mine.observations,confirmed.observations);
  assert.equal(mine.manualClosure.note,close.note);
  assert.equal(s.resources.filter(a=>a.name==="手动关闭告警" && a.code===mine.id).length,1);
  assert.equal(observe(s,"live",own,{eventId:"old",project:own.id,target:"disk",rule:"disk",title:"disk",level:"关键",
    observedAt:mine.manualClosure.at-1,status:"异常",detail:"容量超阈值"},{key:10,urgent:5}).id,mine.id);
  const nextAt=mine.manualClosure.at+1;
  const next=observe(s,"live",own,{eventId:"again",project:own.id,target:"disk",rule:"disk",title:"disk",level:"关键",
    observedAt:nextAt,status:"异常",detail:"容量超阈值"},{key:10,urgent:5},nextAt);
  assert.notEqual(next.id,mine.id);
  assert.equal(s.incidents[0].notices[0].status,"排队中");
  assert.ok(s.resources.some(a=>a.module==="audit" && a.owner==="成员/two"));
  members.disable("two","local");
  assert.throws(()=>act(two,"verify",mine.id),e=>e.status===403);
  assert.throws(()=>view(two),e=>e.status===403);
});
test("成员主机首次失败不建单；后续中断归并；新鲜恢复证据自动关闭原单",()=>{
  const s=emptyWorkspace(), r={id:"host",module:"resources",group:"SSH 主机",project:shared.id,code:"h",name:"Linux",owner:"member",fields:[],teamHost:{address:"10.1.2.3",port:22,user:"ops",publicKey:"public",verified:false,enabled:false,reads:0,next:0}};
  const reading=validReading(JSON.stringify({cpu:12,vcpu:2,memoryKiB:1024,availableKiB:512,rootDiskKiB:1000,rootDiskUsedKiB:400,uptimeSeconds:8}));
  assert.throws(()=>validReading(JSON.stringify({...reading,availableKiB:2048})));
  recordTeamSample(s,shared,r,null,100);assert.equal(s.incidents.length,0);
  recordTeamSample(s,shared,r,reading,200);
  recordTeamSample(s,shared,r,null,300);
  recordTeamSample(s,shared,r,null,400);assert.equal(s.incidents.length,1);
  assert.equal(s.incidents[0].count,2);assert.equal(r.teamHost.lastRead,200);
  recordTeamSample(s,shared,r,reading,500);
  assert.equal(s.incidents[0].status,"已恢复");assert.equal(r.sshSnapshot.samples.length,2);
});
test("HTTP 入口隔离本机 API、演示来源、跨站请求和项目写入",async t=>{
  const base=temp(t), port=await unusedPort();
  const transport=fixtureTransport();
  const app=buildTeamServer({base,port,address:"127.0.0.1",hostname:"localhost",tlsDir:"",localTest:true,config,passwordTransport:transport});
  await new Promise(r=>app.server.listen(port,"127.0.0.1",r));t.after(async()=>{await new Promise(r=>app.server.close(r));app.members.db.close();app.store.close();});
  const origin="http://127.0.0.1:"+port;
  const req=async(path,body,cookie="",source=origin)=>fetch(origin+path,{redirect:"manual",method:body?"POST":"GET",headers:body?{"Origin":source,"Content-Type":"application/json","X-Workbench":"team","Cookie":cookie}:{Cookie:cookie},body:body?JSON.stringify(body):undefined});
  assert.equal((await req("/api/state?mode=live")).status,401);
  assert.equal((await req("/api/team/project",{name:"未登录项目"})).status,401);
  assert.equal((await req("/api/team/members",{login:"coworker",password:pw})).status,401);
  assert.equal((await req("/api/team/join",{code:"x",login:"one",password:pw},"","https://other.invalid")).status,403);
  assert.equal((await req("/api/team/register",{login:"one",password:pw},"","https://other.invalid")).status,403);
  assert.equal((await req("/api/team/register",{login:"one",password:pw,admin:true})).status,410);
  assert.equal((await req("/api/team/join",{login:"one",password:pw,code:"old"})).status,410);
  assert.equal(app.members.member("one"),undefined);
  await app.members.provision({login:"one",password:pw},"local");
  const login=await req("/api/team/login",{login:"one",password:pw});
  assert.equal(login.status,200);const cookie=login.headers.get("set-cookie").split(";")[0];
  assert.equal((await req("/api/state?mode=live",null,cookie)).status,200);
  assert.equal((await req("/api/state?mode=demo",null,cookie)).status,400);
  assert.equal((await req("/api/team/host",{project:"company"},cookie)).status,400);
  assert.equal((await req("/api/team/role",{project:"company"},cookie)).status,410);
  assert.equal((await req("/api/team/project",{name:"跨站"},cookie,"https://other.invalid")).status,403);
  for (const name of ["   ","a".repeat(65)]) assert.equal((await req("/api/team/project",{name},cookie)).status,400);
  const published=await (await req("/api/team/project",{name:" 共享业务 "},cookie)).json();
  assert.equal(published.id,shared.id);assert.equal(published.created,false);
  const creates=await Promise.all([" 订单 API ","订单 api"].map(name=>req("/api/team/project",{name},cookie)));
  assert.ok(creates.every(r=>r.status===200));
  const results=await Promise.all(creates.map(r=>r.json()));
  const project=results.find(p=>p.created);
  assert.ok(project);assert.equal(results.filter(p=>p.created).length,1);
  assert.deepEqual(results.map(p=>p.id),[project.id,project.id]);
  assert.equal(app.members.db.prepare("SELECT COUNT(*) AS n FROM events WHERE action='创建项目' AND target=?").get(project.id).n,1);
  assert.equal((await req("/api/team/invite",{},cookie)).status,410);
  assert.equal((await req("/api/team/members",{login:"coworker",password:pw},cookie)).status,410);
  const details={name:"测试主机",project:project.id,address:"192.0.2.10",port:22,user:"monitor",diskLimit:20};
  const identity=async (fields,who=cookie)=> (await req("/api/team/host/identity",fields,who)).json();
  const check=await identity(details);
  assert.equal(check.trusted,false);assert.match(check.fingerprint,/^SHA256:/);assert.equal(transport.calls,0);
  const payload={...details,password:fixturePassword,ticket:check.ticket};
  assert.equal((await req("/api/team/host",{...payload,port:23},cookie)).status,409);
  assert.equal(transport.calls,0);
  const host=await req("/api/team/host",payload,cookie);
  assert.equal(host.status,200);const added=await host.json();assert.equal(added.keyLine,undefined);
  assert.equal((await req("/api/team/host",payload,cookie)).status,409);
  assert.equal(app.store.liveDatabase.prepare("SELECT COUNT(*) n FROM ssh_host_credentials").get().n,1);
  const sealed=app.store.liveDatabase.prepare("SELECT sealed FROM ssh_host_credentials").get().sealed;
  assert.ok(!Buffer.from(sealed).includes(Buffer.from(fixturePassword)));
  const update={id:added.id};
  let confirmation=await identity(update);assert.equal(confirmation.trusted,true);
  assert.equal((await req("/api/team/host/password",{...update,ticket:confirmation.ticket,password:"wrong"},cookie)).status,422);
  assert.equal((await req("/api/team/sample",update,cookie)).status,200);
  transport.password="new fixture password";
  assert.equal((await req("/api/team/sample",update,cookie)).status,422);
  let registered=app.store.load("live").resources.find(r=>r.id===added.id);
  assert.equal(registered.teamHost.enabled,false);assert.equal(registered.teamHost.issue,"password");
  const before=transport.calls;
  assert.equal((await req("/api/team/sample",update,cookie)).status,422);assert.equal(transport.calls,before);
  confirmation=await identity(update);
  assert.equal((await req("/api/team/host/password",{...update,ticket:confirmation.ticket,password:transport.password},cookie)).status,200);
  assert.equal((await req("/api/team/sample",update,cookie)).status,200);
  transport.key=transport.key.slice(0,-1)+"B";
  assert.equal((await req("/api/team/sample",update,cookie)).status,422);
  registered=app.store.load("live").resources.find(r=>r.id===added.id);
  assert.equal(registered.teamHost.enabled,false);assert.equal(registered.teamHost.issue,"identity");
  confirmation=await identity(update);assert.equal(confirmation.trusted,false);
  assert.equal((await req("/api/team/host/password",{...update,ticket:confirmation.ticket,password:transport.password},cookie)).status,200);
  assert.ok(!JSON.stringify(app.store.load("live")).includes(transport.password));
  const sample={at:100,cpu:19,mem:42,disk:28};
  app.store.change("live",s=>{
    s.resources.push({id:"station-ecs",module:"resources",group:"ECS 主机",project:"company",code:"ecs",name:"存量 ECS",owner:"值守人",time:100,status:"已取得主机指标",fields:[],
      sshSnapshot:{at:100,samples:[sample],vcpu:2,memoryKiB:1000,rootDiskKiB:1000,uptimeSeconds:25}});
  });
  await app.members.provision({login:"manager",password:pw},"local",true);
  const admin=await req("/api/team/login",{login:"manager",password:pw});
  const adminCookie=admin.headers.get("set-cookie").split(";")[0];
  const created=await req("/api/team/members",{login:"coworker",password:pw},adminCookie);
  assert.equal(created.status,410);
  await app.members.provision({login:"coworker",password:pw},"local");
  const signedIn=await req("/api/team/login",{login:"coworker",password:pw});
  assert.equal(signedIn.status,200);
  const colleagueCookie=signedIn.headers.get("set-cookie").split(";")[0];
  const colleague=await (await req("/api/team",null,colleagueCookie)).json();
  assert.deepEqual(colleague.member,{login:"coworker",admin:false});
  assert.deepEqual(colleague.projects,[{id:"company",name:"共享业务"},{id:project.id,name:project.name}]);
  assert.equal((await (await req("/api/team/project",{name:project.name},colleagueCookie)).json()).id,project.id);
  const sharedHost=colleague.hosts.find(h=>h.id===added.id);
  assert.equal(sharedHost.project,project.id);assert.equal(sharedHost.status,"采集中");assert.equal(sharedHost.group,"SSH 主机");assert.equal(sharedHost.keyLine,undefined);
  assert.equal(sharedHost.canMaintain,false);assert.equal((await req("/api/team/host/identity",{id:added.id},colleagueCookie)).status,403);
  assert.ok(!JSON.stringify(colleague).includes(fixturePassword));
  const existing=colleague.hosts.find(h=>h.id==="station-ecs");
  assert.equal(existing.group,"ECS 主机");assert.equal(existing.lastRead,100);assert.deepEqual(existing.sample,{cpu:19,mem:42,disk:28});
  const state=await (await req("/api/state?mode=live",null,colleagueCookie)).json();
  const disk=state.monitoring.rules.find(r=>r.memberSsh?.hostId===added.id);
  assert.deepEqual([disk.project,disk.target,disk.targetName,disk.threshold,disk.latest.value],[project.id,added.id,details.name,20,28]);
  assert.equal(disk.preflight.state,"ready");
  assert.equal(disk.enabled,true);
  assert.equal(disk.editable,false);
  assert.equal(disk.memberSsh.canMaintain,false);
  assert(state.data.incidents.some(a=>a.project===disk.project && a.target===disk.target && a.rule===disk.name));
  assert.equal((await req("/api/team/pause",{id:added.id},colleagueCookie)).status,403);
  assert.equal((await req("/api/team/pause",{id:added.id},cookie)).status,200);
  const paused=await (await req("/api/state?mode=live",null,cookie)).json();
  const pausedDisk=paused.monitoring.rules.find(r=>r.id===disk.id);
  assert.equal(pausedDisk.enabled,false);
  assert.equal(pausedDisk.memberSsh.canMaintain,true);
  for (const [viewer,canReadIp] of [[cookie,true],[adminCookie,true],[colleagueCookie,false]]) {
    const audit=await (await req("/api/state?mode=live&view=audit",null,viewer)).json();
    const entries=audit.data.resources.filter(r=>r.module==="audit" && r.name==="登记 SSH 主机" && r.code.includes(added.id));
    assert.equal(entries.length,1);
    assert.equal(entries[0].project,project.id);
    assert.equal(Object.fromEntries(entries[0].fields)["来源 IP"],canReadIp ? "127.0.0.1" : undefined);
    assert.equal(entries[0].memberOperationId,undefined);
  }
  assert.ok(state.data.projects.some(p=>p.id===project.id && p.name===project.name));
  assert.ok(state.data.resources.some(r=>r.id===added.id && r.project===project.id));
  assert.equal((await (await req("/api/team",null,adminCookie)).json()).member.login,"manager");
  assert.equal((await req("/api/config/example")).status,401);
  const example=await req("/api/config/example",null,cookie);
  assert.equal(example.status,200);
  assert.equal(example.headers.get("content-type"),"application/json; charset=utf-8");
  assert.equal(example.headers.get("content-disposition"),'attachment; filename="integrations.example.json"');
  assert.deepEqual(await example.json(),JSON.parse(readFileSync(new URL("../integrations.example.json",import.meta.url),"utf8")));
  assert.ok((await req("/api/action",{mode:"live",action:"verifyLab"},cookie)).status>=400);
  await req("/api/team/logout",{},cookie);assert.equal((await req("/api/state?mode=live",null,cookie)).status,401);
});

test("Windows SSH 登记保留实际用户名和识别结果，后续采集使用相同平台", async t => {
  const base=temp(t),port=await unusedPort(),transport=fixtureTransport();
  transport.platform="windows";
  const image="sha256:"+"a".repeat(64), container="b".repeat(64);
  transport.inventorySections=[
    {os:"Windows",kernel:"10.0.20348",sites:{state:"unavailable",issue:"docker-sites"}},
    {backups:{state:"ok",data:{source:"wbadmin",count:2,latest:Date.now()-3600000}}},
    {docker:{state:"ok",data:{engine:"27.4",images:[{id:image,tags:["example/app:1"],size:1048576}],
      containers:[{id:container,imageId:image,imageRef:"example/app:1",name:"service",state:"exited",mounts:[{kind:"volume",directory:"C:\\data"}]}]}}},
    {sites:{state:"ok",data:[{domain:"site.example",source:"Nginx / Docker gateway",ports:[443],certs:[{expires:Date.now()+86400000,fingerprint:"c".repeat(64)}]}]}},
  ];
  const healthySections=transport.inventorySections;
  const app=buildTeamServer({base,port,address:"127.0.0.1",hostname:"localhost",tlsDir:"",localTest:true,config,passwordTransport:transport});
  await new Promise(resolve=>app.server.listen(port,"127.0.0.1",resolve));
  t.after(async()=>{await new Promise(resolve=>app.server.close(resolve));app.members.db.close();app.store.close();});
  const origin="http://127.0.0.1:"+port;
  let cookie="";
  const request=(path,body)=>fetch(origin+"/api/team/"+path,{method:"POST",
    headers:{Origin:origin,"Content-Type":"application/json","X-Workbench":"team",Cookie:cookie},body:JSON.stringify(body)});
  await app.members.provision({login:"one",password:pw},"local");
  cookie=(await request("login",{login:"one",password:pw})).headers.get("set-cookie").split(";")[0];

  const host={name:"Windows 主机",project:shared.id,address:"192.0.2.21",port:22,user:"Administrator",diskLimit:60};
  const identity=await request("host/identity",host);
  assert.equal(identity.status,200);
  const {ticket,platform}=await identity.json();
  assert.equal(platform,"windows");
  const registration=await request("host",{...host,ticket,password:fixturePassword,platform:"linux"});
  assert.equal(registration.status,200);
  assert.equal(transport.lastEndpoint.user,"Administrator");
  assert.equal(transport.lastEndpoint.platform,"windows");

  const {id,message}=await registration.json();
  assert.match(message,/1 个绑定 \/ 1 条证书.*1 个镜像 \/ 1 个容器.*2 个备份记录/);
  const manual=await request("sample",{id});
  assert.equal(manual.status,200);
  assert.match((await manual.json()).message,/1 个绑定 \/ 1 条证书.*1 个镜像 \/ 1 个容器/);
  assert.equal(transport.lastEndpoint.platform,"windows");
  const saved=app.store.load("live").resources.find(row=>row.id===id);
  assert.equal(saved.status,"采集中");
  assert.equal(saved.teamHost.reads,2);
  const snapshot=async()=> (await (await fetch(origin+"/api/state?mode=live",{headers:{Cookie:cookie}})).json()).data;
  const first=await snapshot();
  const groups=["域名绑定","证书续期","主机扫描","镜像清单","容器清单","整机备份","业务数据"];
  for (const group of groups) assert.ok(first.resources.some(row=>row.sshInventoryHost===id && row.group===group),group);
  assert.equal(first.resources.find(row=>row.id===id).dockerInventory.images,1);
  assert.equal(first.resources.find(row=>row.sshInventoryHost===id && row.group==="整机备份").status,"已见备份记录");

  // 手动刷新触发真正的 SSH 采集，个别清单失败时保留上次成功数据。
  transport.inventorySections=[
    {os:"Windows",kernel:"10.0.20348",sites:{state:"ok",partial:true,issue:"docker-sites",data:[
      {domain:"other.example",source:"Nginx",ports:[80,443],certs:[]}
    ]}},
    {backups:{state:"unavailable",issue:"backup-permission"}},
    {transportIssue:"timeout"},
  ];
  transport.reading={...fixtureReading,rootDiskUsedKiB:750};
  app.store.change("live",state=>{state.resources.find(row=>row.id===id).teamHost.lastRead=Date.now()-5000;});
  assert.equal((await request("refresh",{project:"unknown"})).status,404);
  const queued=await (await request("refresh",{project:shared.id})).json();
  assert.equal(queued.queued,1);
  const after=await snapshot();
  assert.equal(transport.calls,3);
  const refreshed=after.resources.find(row=>row.id===id);
  const incident=after.incidents.find(row=>row.rule==="系统盘使用率" && row.target===id);
  assert.equal(refreshed.sshInventory.docker,"unavailable");
  assert.equal(refreshed.sshInventory.sitesPartial,true);
  assert.equal(refreshed.sshSnapshot.rootDiskUsedKiB,750);
  assert.equal(refreshed.sshInventory.at,refreshed.sshSnapshot.at);
  assert.equal(incident?.last,refreshed.sshSnapshot.at);
  assert.ok(after.resources.some(row=>row.sshInventoryHost===id && row.group==="域名绑定" && row.name==="other.example"));
  assert.ok(after.resources.some(row=>row.sshInventoryHost===id && row.group==="证书续期" && row.name==="site.example"));
  assert.ok(after.resources.some(row=>row.sshInventoryHost===id && row.group==="镜像清单" && row.name==="example/app:1"));
  assert.ok(after.resources.some(row=>row.sshInventoryHost===id && row.group==="主机扫描" && row.status==="Docker 读取受限"));
  const backup=after.resources.find(row=>row.sshInventoryHost===id && row.group==="整机备份");
  assert.equal(backup.status,"备份目录待核对");
  assert.ok(backup.fields.some(([k,v])=>k==="上次已见恢复点" && !!v));
  const run=app.store.load("live").runs.find(row=>row.target===id);
  assert.equal(run?.result,"异常");
  assert.match(run?.detail,/Docker 清单读取超时.*当前 SSH 账号无法读取本机备份目录/);

  transport.inventorySections=[
    {docker:{state:"unavailable",issue:"engine-unavailable",stage:"connect",exitCode:1}},
    {sites:{state:"unavailable",issue:"docker-scan-unavailable"}},
  ];
  const stopped=await request("sample",{id});
  assert.match((await stopped.json()).message,/资源盘点有未完成项.*本机 Docker 引擎未就绪/);
  const incomplete=(await snapshot()).resources.filter(row=>row.sshInventoryHost===id);
  const scan=incomplete.find(row=>row.group==="主机扫描");
  assert.equal(scan.status,"Docker 引擎不可用");
  assert.equal(Object.fromEntries(scan.fields).失败步骤,"连接本机 Docker 引擎");
  assert.equal(Object.fromEntries(scan.fields).退出码,"1");
  assert.ok(incomplete.some(row=>row.group==="容器清单"));
  assert.ok(incomplete.some(row=>row.group==="证书续期" && row.name==="site.example"));

  transport.inventorySections=healthySections;
  assert.equal((await request("sample",{id})).status,200);
  const restored=(await snapshot()).resources.filter(row=>row.sshInventoryHost===id);
  assert.ok(restored.some(row=>row.group==="主机扫描" && row.status==="扫描完成"));
  assert.ok(restored.some(row=>row.group==="域名绑定" && row.name==="site.example"));
  assert.equal((await request("pause",{id})).status,200);
  assert.equal((await (await request("refresh",{project:shared.id})).json()).queued,0);
});

test("成员 SSH 首轮登记完整发布大清单，刷新失败保留上轮并给出原因", async t => {
  const base=temp(t), port=await unusedPort(), transport=fixtureTransport();
  const fixture=fileURLToPath(new URL("./fixtures/large-docker-inventory.py",import.meta.url));
  const inventory=JSON.parse(execFileSync("python3",["-B",fixture],{encoding:"utf8",timeout:5000}));
  transport.inventory={
    os:"Linux",kernel:"6.1",docker:{state:"ok",data:inventory},backups:{state:"not-found"},
    sites:{state:"ok",data:[{domain:"infra.example",source:"Nginx",ports:[443],certs:[
      {expires:Date.now()+86400000,fingerprint:"c".repeat(64)}
    ]}]}
  };
  const app=buildTeamServer({base,port,address:"127.0.0.1",hostname:"localhost",tlsDir:"",localTest:true,config,passwordTransport:transport});
  await new Promise(resolve=>app.server.listen(port,"127.0.0.1",resolve));
  t.after(async()=>{await new Promise(resolve=>app.server.close(resolve));app.members.db.close();app.store.close();});
  const origin="http://127.0.0.1:"+port;
  let cookie="";
  const post=(action,body)=>fetch(origin+"/api/team/"+action,{method:"POST",
    headers:{Origin:origin,"Content-Type":"application/json","X-Workbench":"team",Cookie:cookie},body:JSON.stringify(body)});
  await app.members.provision({login:"operator",password:pw},"local");
  cookie=(await post("login",{login:"operator",password:pw})).headers.get("set-cookie").split(";")[0];
  const host={name:"基础设施测试主机",project:shared.id,address:"192.0.2.21",port:22,user:"ops"};
  const {ticket}=await (await post("host/identity",host)).json();
  const registered=await post("host",{...host,ticket,password:fixturePassword});
  assert.equal(registered.status,200);
  const {id}=await registered.json();
  const state=async()=> (await (await fetch(origin+"/api/state?mode=live",{headers:{Cookie:cookie}})).json()).data;
  const count=(rows,group)=>rows.filter(row=>row.sshInventoryHost===id && row.group===group).length;
  const first=await state();
  const reading=first.resources.find(row=>row.id===id);
  assert.equal(transport.lastEndpoint.user,"ops");
  assert.equal(reading.sshSnapshot.at,reading.sshInventory.at);
  assert.equal(count(first.resources,"镜像清单"),525);
  assert.equal(count(first.resources,"容器清单"),378);
  assert.equal(count(first.resources,"域名绑定"),1);
  assert.equal(count(first.resources,"证书续期"),1);
  assert.equal(count(first.resources,"整机备份"),1);
  const backupSource=first.resources.find(row=>row.sshInventoryHost===id && row.group==="业务数据" && row.name==="service-377");
  assert.equal(new Map(backupSource?.fields).get("容器目录")?.split("、").length,74);

  transport.inventory={transportIssue:"too-large"};
  app.store.change("live",workspace=>{workspace.resources.find(row=>row.id===id).teamHost.lastRead=Date.now()-5000;});
  assert.equal((await (await post("refresh",{project:shared.id})).json()).queued,1);
  const next=await state();
  assert.equal(count(next.resources,"镜像清单"),525);
  assert.equal(count(next.resources,"容器清单"),378);
  assert.deepEqual(next.resources.find(row=>row.sshInventoryHost===id && row.group==="主机扫描").fields.find(([label])=>label==="采集原因"),
    ["采集原因","本轮清单超过回执传输容量"]);
});

test("本机入口沿用原账号与项目，接受同源登录并限制监听地址",async t=>{
  const base=temp(t),port=await unusedPort();
  const settings={base,port,address:"127.0.0.1",hostname:"localhost",tlsDir:"",loopbackOnly:true,config};
  assert.throws(()=>buildTeamServer({...settings,address:"0.0.0.0"}),/成员监听配置无效/);
  const previous=new TeamMembers(teamDirectory(base, config.accountId));
  const account={login:"existing.ops",password:pw};
  await previous.provision(account,"local");
  const project=previous.ensureProject(account.login,"已接入项目",()=>previous.projects());
  previous.db.close();

  const app=buildTeamServer(settings);
  await new Promise(resolve=>app.server.listen(port,settings.address,resolve));
  t.after(async()=>{
    await new Promise(resolve=>app.server.close(resolve));
    app.members.db.close();
    app.store.close();
  });
  const origin="http://127.0.0.1:"+port;
  assert.equal((await fetch(origin+"/api/state?mode=live")).status,401);
  assert.equal((await fetch(origin+"/yunxun-lan-ca.crt")).status,404);
  const wrongHost=await new Promise((resolve,reject)=>{
    const req=httpGet(origin+"/health",{headers:{host:"other.invalid:"+port}},res=>{
      res.resume();
      resolve(res.statusCode);
    });
    req.on("error",reject);
  });
  assert.equal(wrongHost,403);
  const signIn=source=>fetch(origin+"/api/team/login",{method:"POST",headers:{
    "Content-Type":"application/json","Origin":source,"X-Workbench":"team"
  },body:JSON.stringify(account)});
  assert.equal((await signIn("http://other.invalid")).status,403);
  const loggedIn=await signIn(origin);
  assert.equal(loggedIn.status,200);
  const cookie=loggedIn.headers.get("set-cookie");
  assert.match(cookie,/^yunxun_local_member=/);
  assert.match(cookie,/HttpOnly; SameSite=Strict/);
  const profile=await (await fetch(origin+"/api/team",{headers:{cookie:cookie.split(";")[0]}})).json();
  assert.equal(profile.member.login,account.login);
  assert.ok(!profile.projects.some(item=>item.id===project.id));
  const directory=await (await fetch(origin+"/api/team/projects",{headers:{cookie:cookie.split(";")[0]}})).json();
  assert.ok(directory.projects.some(item=>item.id===project.id && !item.used));
});
