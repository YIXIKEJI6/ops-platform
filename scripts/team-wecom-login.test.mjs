import { fixturePassword, fixtureTransport } from "./fixtures/team-password.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildTeamServer } from "../server/team-server.ts";
import { observe } from "../server/rules.ts";
import { incidentPersonName } from "../src/domain/model.ts";

const people = new Map([
  ["13800001001", {userid:"Lin",name:"林晓"}],
  ["13800001002", {userid:"Wang",name:"王宁"}],
  ["13800001003", {userid:"Duty",name:"值守人员"}],
  ["13800001004", {userid:"Hidden",name:"不可投递"}],
]);
const startPath="/api/team/wecom/login/start", confirmPath="/api/team/wecom/login/confirm";

async function serve(t) {
  const base=mkdtempSync(join(tmpdir(),"yunxun-wecom-login-"));
  const config={operator:"值守",projects:[],contacts:{},routes:[],keyMinutes:10,urgentMinutes:5};
  const env={OPS_WECOM_CORP_ID:"test-company",OPS_WECOM_AGENT_ID:"7",OPS_WECOM_SECRET:"test-app-secret"};
  const previous=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  Object.assign(process.env,env);
  const sent=new Map(), lookups=[];
  const wecomRequest=async (url,opts)=>{
    assert.equal(url.host,"qyapi.weixin.qq.com");
    switch (url.pathname) {
      case "/cgi-bin/gettoken": return Response.json({errcode:0,access_token:"fixture",expires_in:3600});
      case "/cgi-bin/user/getuserid": {
        const {mobile}=JSON.parse(opts.body);lookups.push(mobile);
        if (mobile==="13800001999") return Response.json({errcode:60020});
        const person=people.get(mobile);
        return Response.json(person ? {errcode:0,userid:person.userid} : {errcode:60111});
      }
      case "/cgi-bin/message/send": {
        const {touser,text}=JSON.parse(opts.body);
        assert.ok([...people.values()].some(p=>p.userid===touser));
        if (touser==="Hidden") return Response.json({errcode:0,invaliduser:touser});
        sent.set(touser,text.content.match(/\d{8}/)[0]);
        return Response.json({errcode:0});
      }
      case "/cgi-bin/user/get": {
        const p=[...people.values()].find(p=>p.userid===url.searchParams.get("userid"));
        return Response.json({errcode:0,...p});
      }
      default: throw Error("unexpected transport");
    }
  };
  const portCheck=createServer();
  await new Promise(resolve=>portCheck.listen(0,"127.0.0.1",resolve));
  const {port}=portCheck.address();
  await new Promise(resolve=>portCheck.close(resolve));
  const cloudRequest=async (_url,options)=>{
    const action=options.headers["x-acs-action"];
    if (action==="GetCallerIdentity") return Response.json({AccountId:"1111111111111111"});
    assert.equal(action,"DescribeInstances");
    return Response.json({Instances:{Instance:[]}});
  };
  const app=buildTeamServer({base,port,address:"127.0.0.1",hostname:"localhost",tlsDir:"",localTest:true,config,wecomRequest,cloudRequest,passwordTransport:fixtureTransport()});
  await new Promise(resolve=>app.server.listen(port,"127.0.0.1",resolve));
  t.after(async()=>{
    await new Promise(resolve=>app.server.close(resolve));
    app.members.db.close();app.store.close();rmSync(base,{force:true,recursive:true});
    for (const [k,v] of Object.entries(previous)) if (v===undefined) delete process.env[k];else process.env[k]=v;
  });
  const origin="http://127.0.0.1:"+port;
  function req(path,body,cookie="") {
    return fetch(origin+path,{method:body ? "POST" : "GET",headers:{origin,cookie,"content-type":"application/json","x-workbench":"team","x-real-ip":"192.0.2.111"},body:body && JSON.stringify(body)});
  }
  function cookie(res,name) { return res.headers.getSetCookie().find(h=>h.startsWith(name+"="))?.split(";")[0]; }
  async function begin(mobile) {
    const r=await req(startPath,{mobile});
    assert.equal(r.status,200);assert.match(r.headers.get("set-cookie"),/HttpOnly; SameSite=Strict; Max-Age=300/);
    return cookie(r,"yunxun_test_wecom");
  }
  async function signIn(mobile) {
    const browser=await begin(mobile), code=sent.get(people.get(mobile).userid);
    const verified=await req(confirmPath,{code,admin:true,userid:"Duty"},browser);
    assert.equal(verified.status,200);
    assert.ok(verified.headers.getSetCookie().some(h=>h.startsWith("yunxun_test_wecom=;") && h.includes("Max-Age=0")));
    return cookie(verified,"yunxun_test");
  }
  function advanceCooldown() {
    app.members.db.exec("UPDATE team_login_requests SET at=at-61000; UPDATE team_challenges SET at=at-61000");
  }
  return {...app,base,origin,config,sent,lookups,req,begin,signIn,advanceCooldown,cookie};
}

test("同一 IP 的两位企微员工首次进入，共享主机并接手告警，审计记录各自的姓名",async t=>{
  const {members,store,config,req,begin,signIn,sent,cookie,advanceCooldown}=await serve(t);
  const a=await begin("13800001001"), b=await begin("13800001002");
  assert.equal(members.db.prepare("SELECT COUNT(*) n FROM members").get().n,0);
  assert.equal((await req("/api/state?mode=live",undefined,a)).status,401);
  assert.equal((await req(confirmPath,{code:sent.get("Lin")})).status,403);
  assert.equal((await req(confirmPath,{code:"00000000"},b)).status,403);
  const lin=await req(confirmPath,{code:sent.get("Lin"),login:"yunxun-admin",admin:true},a);
  assert.equal(lin.status,200);
  assert.equal((await req(confirmPath,{code:sent.get("Lin")},a)).status,403);
  const wang=await req(confirmPath,{code:sent.get("Wang")},b);
  assert.equal(wang.status,200);
  const l=cookie(lin,"yunxun_test"), w=cookie(wang,"yunxun_test");
  const {member,wecom}=await (await req("/api/team",undefined,l)).json();
  assert.equal(member.admin,false);assert.equal(wecom.name,"林晓");
  assert.equal(wecom.userid,"Lin");
  await assert.rejects(members.signIn({login:member.login,password:""}),e=>e.status===401);
  const project=await (await req("/api/team/project",{name:"联合值守"},l)).json();
  const details={name:"内网测试主机",address:"192.0.2.40",port:22,user:"monitor",project:project.id};
  const {ticket}=await (await req("/api/team/host/identity",details,l)).json();
  const added=await req("/api/team/host",{...details,ticket,password:fixturePassword},l);
  assert.equal(added.status,200);
  const id=(await added.json()).id;
  const second=await (await req("/api/team",undefined,w)).json();
  assert.ok(second.hosts.some(h=>h.id===id));assert.notEqual(second.member.login,member.login);
  const now=Date.now();
  config.incidentDisplayAliases=[
    {project:project.id,actor:"本人",corp:"other-company",userid:"Wang"},
    {project:"other-project",actor:"本人",corp:"test-company",userid:"Wang"},
    {project:project.id,actor:"本人",corp:"test-company",userid:"Lin"},
  ];
  store.change("live",s=>observe(s,"live",{id:project.id,name:project.name,owner:"本人",backup:""},{eventId:"e1",project:project.id,target:id,rule:"disk",title:"系统盘告警",level:"关键",observedAt:now,status:"异常",detail:"超过阈值"},{key:10,urgent:5,channels:{key:[],urgent:[]}},now));
  const incident=store.load("live").incidents[0];
  assert.equal((await req("/api/action",{action:"claim",id:incident.id,mode:"live"},w)).status,200);
  for (const [session,name,action] of [[l,"林晓","登录"],[l,"林晓","登记 SSH 主机"],[w,"王宁","接手告警"]]) {
    const snapshot=await (await req("/api/state?mode=live&view=audit",undefined,session)).json();
    const alert=snapshot.data.incidents.find(item=>item.id===incident.id);
    assert.equal(alert.assignee,"成员/"+second.member.login);
    assert.equal(incidentPersonName(alert,alert.assignee),"王宁");
    assert.equal(incidentPersonName(alert,alert.owner),"林晓");
    assert.ok(snapshot.data.resources.some(r=>r.module==="audit" && (r.name===action || (action==="登记 SSH 主机" && r.name.includes("主机"))) && Object.fromEntries(r.fields)["企微姓名"]===name && Object.fromEntries(r.fields)["来源 IP"]==="127.0.0.1"),action);
  }
  config.incidentDisplayAliases.pop();
  const withoutAlias=(await (await req("/api/state?mode=live",undefined,w)).json()).data.incidents[0];
  assert.equal(incidentPersonName(withoutAlias,"本人"),"项目值守人（姓名待核实）");
  assert.equal(store.load("live").incidents[0].displayNames,undefined);
  await req("/api/team/logout",{},l);
  assert.equal((await req("/api/state?mode=live",undefined,l)).status,401);
  advanceCooldown();
  const again=await signIn("13800001001");
  assert.deepEqual((await (await req("/api/team",undefined,again)).json()).member,member);
  assert.equal(members.db.prepare("SELECT COUNT(*) n FROM members").get().n,2);
  const audit=JSON.stringify(members.db.prepare("SELECT * FROM team_operations").all());
  for (const value of [...sent.values(),...people.keys()]) assert.ok(!audit.includes(value));
});

test("验证码限定浏览器、用途、公司、有效期和次数；换浏览器也有发送冷却",async t=>{
  const {members,req,begin,sent,lookups,advanceCooldown}=await serve(t);
  const browser=await begin("+86 138-0000-1001");
  const code=sent.get("Lin");
  assert.equal((await req(startPath,{mobile:"13800001001"})).status,429);
  assert.deepEqual(lookups,["13800001001"]);
  assert.equal((await req("/api/team/wecom/confirm",{code},browser)).status,401);
  process.env.OPS_WECOM_CORP_ID="other-company";
  assert.equal((await req(confirmPath,{code},browser)).status,403);
  process.env.OPS_WECOM_CORP_ID="test-company";
  for (let i=0;i<5;i++) assert.equal((await req(confirmPath,{code:"00000000"},browser)).status,403);
  assert.equal((await req(confirmPath,{code},browser)).status,403);
  advanceCooldown();
  const expired=await begin("13800001001");
  members.db.prepare("UPDATE team_challenges SET at=at-300001").run();
  assert.equal((await req(confirmPath,{code:sent.get("Lin")},expired)).status,403);
  const unknown=await begin("13800001888");
  assert.equal((await req(confirmPath,{code:"12345678"},unknown)).status,403);
  const ipError=await req(startPath,{mobile:"13800001999"});
  assert.equal(ipError.status,502);assert.match((await ipError.json()).message,/60020/);
  const unavailable=await req(startPath,{mobile:"13800001004"});
  assert.equal(unavailable.status,502);assert.equal(unavailable.headers.get("set-cookie"),null);
  assert.equal(members.db.prepare("SELECT COUNT(*) n FROM members").get().n,0);
  assert.ok(!JSON.stringify(members.db.prepare("SELECT * FROM team_login_requests").all()).includes("1380000"));
});

test("复用已绑定的个人账号，不接管同名旧账号，不恢复停用或提升为管理员",async t=>{
  const {members,req,begin,sent,signIn,advanceCooldown}=await serve(t);
  const password="existing-test-password";
  await members.provision({login:"wx-lin",password},"值守",true);
  await members.provision({login:"wang",password},"值守");
  const bind=members.db.prepare("INSERT INTO team_bindings(login,corp,userid) VALUES(?,'test-company',?)");
  bind.run("wang","wang");bind.run("wx-lin","Duty");
  const a=await signIn("13800001001"), b=await signIn("13800001002");
  const first=(await (await req("/api/team",undefined,a)).json()).member;
  assert.equal(first.admin,false);assert.notEqual(first.login,"wx-lin");
  assert.equal((await (await req("/api/team",undefined,b)).json()).member.login,"wang");
  members.disable("wang","值守");advanceCooldown();
  for (const [mobile,uid] of [["13800001002","Wang"],["13800001003","Duty"]]) {
    const cookie=await begin(mobile);
    assert.equal((await req(confirmPath,{code:sent.get(uid)},cookie)).status,403);
  }
  assert.equal(members.db.prepare("SELECT COUNT(*) n FROM members").get().n,3);
  assert.equal((await members.signIn({login:"wx-lin",password})).length,43);
});

test("同事的 Codex 接入工具以企微验证会话登记云账号并回读采集状态",async t=>{
  const {base,origin,sent,members}=await serve(t);
  const credentials=join(base,"test-credentials.json");
  writeFileSync(credentials,JSON.stringify({accessKeyId:"test-key",accessKeySecret:"test-secret"}),{mode:0o600});
  const child=spawn("python3",["server/yunxun-connect.py","--url",origin,"--credentials-file",credentials,"--name","订单监控","--region","cn-shanghai"],{detached:true,stdio:["pipe","pipe","pipe"],timeout:10000});
  let stdout="",stderr="",replied=false;
  child.stdout.setEncoding("utf8").on("data",value=>{stdout+=value;});
  child.stderr.setEncoding("utf8").on("data",value=>{
    stderr+=value;
    if (!replied && stderr.includes("8 位验证码")) {
      replied=true;child.stdin.end(sent.get("Lin")+"\n");
    }
  });
  child.stdin.write("13800001001\n");
  const status=await new Promise((resolve,reject)=>{child.once("close",resolve);child.once("error",reject);});
  assert.equal(status,0,stderr);
  assert.match(stdout,/"status": "该地域暂无实例"/);
  assert.match(stdout,/"source": "1111111111111111"/);
  assert.equal(members.db.prepare("SELECT count(*) n FROM sessions").get().n,0);
  const audit=members.db.prepare("SELECT wecomName,ip FROM team_operations WHERE action='接入云账号' AND result='成功'").get();
  assert.equal(audit.wecomName,"林晓");assert.equal(audit.ip,"127.0.0.1");
});

test("Python 接入工具可用一次性授权码回读地域首轮清单",async t=>{
  const {base,origin,req,signIn,members}=await serve(t);
  const browser=await signIn("13800001001");
  const response=await req("/api/team/sources/authorize",{},browser);
  assert.equal(response.status,200);
  const grant=await response.json();
  const credentials=join(base,"test-credentials.json");
  writeFileSync(credentials,JSON.stringify({accessKeyId:"test-key",accessKeySecret:"test-secret"}),{mode:0o600});
  const child=spawn("python3",["server/yunxun-connect.py","--url",origin,"--member-code","--credentials-file",credentials,
    "--name","订单监控","--region","cn-shanghai"],{detached:true,stdio:["pipe","pipe","pipe"],timeout:10000});
  let stdout="",stderr="",replied=false;
  child.stdout.setEncoding("utf8").on("data",value=>{stdout+=value;});
  child.stderr.setEncoding("utf8").on("data",value=>{
    stderr+=value;
    if (!replied && stderr.includes("接入授权码")) {
      replied=true;child.stdin.end(grant.code+"\n");
    }
  });
  const status=await new Promise((resolve,reject)=>{child.once("close",resolve);child.once("error",reject);});
  assert.equal(status,0,stderr);
  const result=JSON.parse(stdout);
  assert.equal(result.status,"该地域暂无实例");
  assert.equal(result.instances,0);
  assert.ok(result.lastRead>0);
  assert.equal(result.url,origin+"/#source=1111111111111111&mode=live");
  assert.equal(members.db.prepare("SELECT count(*) n FROM sessions").get().n,1);
  assert.equal((await req("/api/team",undefined,browser)).status,200);
  assert.ok(!stdout.includes(grant.code) && !stderr.includes(grant.code));
});
