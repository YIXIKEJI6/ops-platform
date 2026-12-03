import assert from "node:assert/strict";
import {createServer} from "node:http";
import {createServer as https} from "node:https";
import {execFileSync} from "node:child_process";
import {createHash,X509Certificate} from "node:crypto";
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import test from "node:test";
import {buildTeamServer} from "../server/team-server.ts";
import {decide,jobKey,validateJobs} from "../server/operations.ts";
import {TeamIdentity} from "../server/team-identity.ts";
import {inspectHost} from "../server/host-agent.ts";
import {openStore} from "../server/db.ts";
import {runCertificateRenewals} from "../server/team-certificates.ts";
import {escalate} from "../server/rules.ts";

const project={id:"cert-fixture",name:"证书验收",owner:"成员/owner",backup:""};
const token="fixture-adapter-token-for-certificates";
const password="isolated-certificate-preview";
const domain="team.example";
const day=86400000;
const job={id:"team-tls",name:"团队证书续签",kind:"certificate",managedBy:"member",
  project:project.id,domain,minutes:10,tokenEnv:"OPS_ADAPTER_CERT_RENEW_FIXTURE"};
const row=(id,name=domain)=>({id,code:name,name,project:project.id,module:"domains",group:"证书续期",
  owner:project.owner,status:"已过期",time:Date.now(),fields:[]});

async function listen(server,port=0) {
  await new Promise(resolve=>server.listen(port,"127.0.0.1",resolve));
  return server.address().port;
}
const close=server=>new Promise(resolve=>server.close(resolve));

async function scenario(t,{trustNew=true,deferInspect,expiresAt=Date.now()-2*day,failures=0,withWecom=false,renewDays,withBackup=false}={}) {
  const old="1".repeat(64), candidate="2".repeat(64);
  let issued=false,deployed=false;
  let issueAttempts=0;
  const operations=[];
  const notifications=[];
  const env=withWecom ? {OPS_WECOM_CORP_ID:"fixture-certificate-company",OPS_WECOM_AGENT_ID:"9",OPS_WECOM_SECRET:"fixture-only"} : {};
  Object.assign(process.env,env);
  const wecomRequest=withWecom ? async (url,opts)=>{
    const path=new URL(url).pathname;
    if (path==="/cgi-bin/gettoken") return Response.json({errcode:0,access_token:"fixture-token",expires_in:7200});
    if (path==="/cgi-bin/message/send") {
      notifications.push(JSON.parse(opts.body));
      return Response.json({errcode:0,msgid:"fixture-receipt"});
    }
    return Response.json({errcode:0,name:"测试负责人"});
  } : undefined;
  const adapter=createServer(async (req,res)=>{
    try {
      assert.equal(req.headers.authorization,"Bearer "+token);
      const request=JSON.parse(await Array.fromAsync(req).then(parts=>Buffer.concat(parts).toString()));
      assert.equal(request.project,project.id);
      assert.equal(request.resource,job.id);
      operations.push(request.operation);
      const response={project:project.id,resource:job.id,observedAt:Date.now()};
      if (request.operation==="inspect") {
        if (deferInspect && operations.length===1) await deferInspect();
        Object.assign(response,{observedAt:Date.now(),complete:true,expiresAt:deployed ? Date.now()+80*day : expiresAt,issueSafe:!issued,
          expected:issued ? candidate : undefined,
          bindings:[{id:"production-entry",observed:deployed ? candidate : old,verified:deployed ? trustNew : expiresAt > Date.now(),safeRetry:!deployed}]});
      } else {
        assert.match(request.attemptId,/^[0-9a-f-]{36}$/);
        if (request.operation==="issue") {
          assert.equal(issued,false);
          if (++issueAttempts<=failures) {
            res.end(JSON.stringify({...response,accepted:false,attemptId:request.attemptId,
              receiptId:"failed-"+issueAttempts,outcome:"failed",failureCode:"challenge",completedAt:Date.now()}));
            return;
          }
          issued=true;
        } else {
          assert.equal(request.operation,"deploy");
          assert.equal(request.target,"production-entry");
          assert.equal(request.reference,candidate);
          deployed=true;
        }
        Object.assign(response,{accepted:true,attemptId:request.attemptId,receiptId:"receipt-"+operations.length,
          outcome:"completed",completedAt:Date.now()});
      }
      res.end(JSON.stringify(response));
    } catch (error) {
      res.statusCode=500;
      res.end(JSON.stringify({error:String(error)}));
    }
  });
  const adapterPort=await listen(adapter);
  const registered={...job,...(renewDays!==undefined && {renewDays}),endpoint:"http://127.0.0.1:"+adapterPort+"/v1/operations"};
  validateJobs([registered],[project.id]);
  validateJobs([{...registered,project:"team-00000000-0000-0000-0000-000000000000"}],[]);
  assert.throws(()=>validateJobs([registered,{...registered,id:"parallel",managedBy:undefined}],[project.id]));
  const config={operator:project.owner,projects:[withBackup ? {...project,backup:"项目备班"} : project],
    contacts:withBackup ? {"项目备班":{userId:"backup"}} : {},routes:[],jobs:[registered],keyMinutes:10,urgentMinutes:5};
  const base=mkdtempSync(join(tmpdir(),"yx-managed-tls-"));
  process.env[job.tokenEnv]=token;
  const portProbe=createServer();
  const port=await listen(portProbe);
  await close(portProbe);
  const app=buildTeamServer({base,port,address:"127.0.0.1",hostname:"localhost",tlsDir:"",localTest:true,config,wecomRequest});
  await listen(app.server,port);
  t.after(async()=>{
    await close(app.server);
    await close(adapter);
    app.members.db.close();app.store.close();
    delete process.env[job.tokenEnv];
    for (const key of Object.keys(env)) delete process.env[key];
    rmSync(base,{recursive:true,force:true});
  });
  app.store.change("live",s=>s.resources.push(row("managed-tls"),row("observed-tls","other.example")));
  const origin="http://127.0.0.1:"+port;
  const req=(path,body,cookie="")=>fetch(origin+path,{method:body?"POST":"GET",headers:body?
    {Origin:origin,"Content-Type":"application/json","X-Workbench":"team",Cookie:cookie}:{Cookie:cookie},
    body:body?JSON.stringify(body):undefined});
  async function login(user) {
    await app.members.provision({login:user,password},"fixture");
    if (withWecom) new TeamIdentity(app.members,wecomRequest).linkVerifiedMember(app.members.member(user),env.OPS_WECOM_CORP_ID,user);
    const response=await req("/api/team/login",{login:user,password});
    assert.equal(response.status,200);
    return response.headers.get("set-cookie").split(";")[0];
  }
  const state=async cookie=>(await (await req("/api/state?mode=live",null,cookie)).json()).data;
  const toggle=(cookie,id,enabled)=>req("/api/action",{mode:"live",action:"certificateAutoRenew",project:project.id,id,enabled},cookie);
  const renew=(cookie,id)=>req("/api/action",{mode:"live",action:"certificateRenewNow",project:project.id,id},cookie);
  const moveExpiry=at=>{expiresAt=at;};
  const due=()=>app.store.change("live",s=>{for (const clock of Object.values(s.operationClocks ?? {})) clock.next=Date.now();});
  return {app,operations,login,state,toggle,renew,moveExpiry,due,notifications,req};
}

test("入口文案区分现有健康证书、缺少证据、待签发及与目标指纹不一致",()=>{
  const now=Date.now(), old="1".repeat(64), expected="2".repeat(64);
  const expiresAt=now+30*day;
  const edge={id:"公网入口",observed:old,verified:true,safeRetry:true};
  const upstream={id:"Windows 上游",observed:old,verified:true,safeRetry:true};
  const good={complete:true,expiresAt,bindings:[edge,upstream]};
  const labels=plan=>Object.fromEntries(plan.fields);
  assert.deepEqual(labels(decide(job,good,now,false)),{"入口 公网入口":"当前证书有效","入口 Windows 上游":"当前证书有效"});
  const missing=decide(job,{...good,bindings:[{...edge,observed:undefined},upstream]},now,false);
  assert.equal(missing.status,"待核查");
  assert.equal(labels(missing)["入口 公网入口"],"入口证据待核对");
  const due={...good,expiresAt:now+2*day,issueSafe:true};
  assert.equal(labels(decide(job,due,now,false))["入口 公网入口"],"当前证书有效 · 等待签发目标");
  const partial=decide(job,{...due,expected,bindings:[edge,{...upstream,observed:expected}]},now,false);
  assert.equal(partial.status,"部分生效");
  assert.equal(partial.target,"公网入口");
  assert.deepEqual(labels(partial),{"入口 公网入口":"与目标证书指纹不一致","入口 Windows 上游":"新证书已生效"});
  const untrusted=decide(job,{...due,expected,bindings:[edge,{...upstream,observed:expected,verified:false}]},now,false);
  assert.equal(labels(untrusted)["入口 Windows 上游"],"目标证书 TLS 校验待核对");
  assert.equal(labels(decide({...job,managedBy:undefined},good,now,false))["入口 公网入口"],"当前证书待更新");
});

test("成员证书默认自动续签，过期后按登记入口签发部署并复验",async t=>{
  const {app,operations,login,state}=await scenario(t);
  const cookie=await login("owner");
  const view=await state(cookie);
  const managed=view.resources.find(r=>r.id==="managed-tls");
  const {reason,server,registration,state:disposition,...renewal}=managed.certificateRenewal;
  assert.deepEqual(renewal,{domain,enabled:true,connected:true,editable:true,status:"等待检查",renewDays:5,canRenew:true,canCheck:true});
  assert.equal(disposition,"check");
  assert.equal(registration,jobKey(job));
  assert.match(reason,/待取得当前入口/);
  assert.match(server,/127\.0\.0\.1/);
  assert.equal(view.resources.find(r=>r.id==="observed-tls").certificateRenewal.status,"签发通道未绑定");
  assert.equal(view.resources.find(r=>r.id==="observed-tls").certificateRenewal.connected,false);
  assert.equal(view.certificateAutoRenew,undefined);
  await app.renewCertificates();
  assert.deepEqual(operations.filter(op=>op!=="inspect"),["issue","deploy"]);
  assert.equal(app.store.load("live").resources.find(r=>r.id===jobKey(job)).status,"全部生效");
  assert.equal((await state(cookie)).resources.find(r=>r.id==="managed-tls").certificateRenewal.status,"全部生效");
  await app.renewCertificates();
  assert.deepEqual(operations.filter(op=>op!=="inspect"),["issue","deploy"]);
});

test("十天续签窗口同时用于详情、临期判断和首次签发",async t=>{
  const {app,operations,login,state,toggle,moveExpiry,due}=await scenario(t,{renewDays:10,expiresAt:Date.now()+11*day});
  const owner=await login("owner");
  const certificate=async ()=>(await state(owner)).resources.find(r=>r.id==="managed-tls");
  await app.renewCertificates();
  assert.deepEqual(operations,["inspect"]);
  const upcoming=await certificate();
  assert.equal(upcoming.certificateRenewal.renewDays,10);
  assert.equal(upcoming.status,"未到期");
  assert.equal(upcoming.certificateRenewal.windowOpensAt,upcoming.certificateRenewal.expiresAt-10*day);
  assert.ok(upcoming.certificateRenewal.nextCheckAt>Date.now());

  assert.equal((await toggle(owner,"managed-tls",false)).status,200);
  moveExpiry(Date.now()+10*day);
  due(); await app.renewCertificates();
  assert.equal((await certificate()).status,"即将到期");
  assert.deepEqual(operations,["inspect","inspect"]);

  const response=await toggle(owner,"managed-tls",true);
  assert.equal(response.status,200);
  assert.match((await response.json()).message,/到期前 10 天/);
  await app.renewCertificates();
  assert.deepEqual(operations.filter(op=>op!=="inspect"),["issue","deploy"]);
  assert.equal((await certificate()).certificateRenewal.status,"全部生效");
  assert.equal((await certificate()).status,"未到期");
  assert.equal(app.store.load("live").incidents.length,0);
});

function edgeFixture(t) {
  const base=mkdtempSync(join(tmpdir(),"yx-edge-adapter-"));
  const oldEnvironment={PATH:process.env.PATH,YUNXUN_EDGE_TEST_ROOT:process.env.YUNXUN_EDGE_TEST_ROOT,
    YUNXUN_EDGE_TEST_PROGRAM:process.env.YUNXUN_EDGE_TEST_PROGRAM};
  process.env.PATH=base+":"+oldEnvironment.PATH;
  process.env.YUNXUN_EDGE_TEST_ROOT=base;
  const store=openStore(join(base,"fixture.sqlite"));
  t.after(()=>{
    for (const [key,value] of Object.entries(oldEnvironment)) {
      if (value===undefined) delete process.env[key]; else process.env[key]=value;
    }
    store.close();
    rmSync(base,{recursive:true,force:true});
  });
  process.env.YUNXUN_EDGE_TEST_PROGRAM=fileURLToPath(new URL("./fixtures/certificate-edge.py",import.meta.url));
  const ssh=join(base,"ssh"), identityFile=join(base,"identity"), knownHostsFile=join(base,"known");
  writeFileSync(ssh,'#!/bin/sh\nexec python3 -B "$YUNXUN_EDGE_TEST_PROGRAM" "$@"\n',{mode:0o700});
  for (const path of [identityFile,knownHostsFile]) writeFileSync(path,"");
  const edge="192.0.2.13";
  const site={project:project.id,domain,fullchain:join(base,"previous.pem"),entries:{"Windows 上游":"[2001:db8::10]:10443","公网入口":"127.0.0.1:443"}};
  const configPath=join(base,"config.json"), fixturePath=join(base,"fixture.json");
  const policy=spec=>writeFileSync(configPath,JSON.stringify({edge,sites:{[job.id]:{...site,...spec}}}));
  policy();
  const expiry=Date.now()+8*day;
  const reset=extras=>writeFileSync(fixturePath,JSON.stringify({expiry,newExpiry:Date.now()+80*day,
    issued:false,upstream:false,edge:false,writes:[],requests:[],...extras}));
  reset();
  const registered={...job,tokenEnv:undefined,certificateSsh:{host:edge,identityFile,knownHostsFile}};
  validateJobs([registered],[project.id]);
  const config={operator:project.owner,projects:[project],contacts:{},routes:[],jobs:[registered],keyMinutes:10,urgentMinutes:5};
  const record=()=>JSON.parse(readFileSync(fixturePath,"utf8"));
  const ask=(operation,extras={})=>JSON.parse(execFileSync(ssh,["yunxun-certificate"],{encoding:"utf8",stdio:["pipe","pipe","pipe"],
    input:JSON.stringify({version:1,project:project.id,resource:job.id,operation,...extras})}));
  return {store,config,record,ask,reset,policy};
}

test("剩 8 天时真实 SSH 执行器按任务的 10 天窗口签一次并复查两个入口，缺省 5 天只检查",async t=>{
  const {store,config,record,ask}=edgeFixture(t);
  assert.equal(ask("inspect").renewDays,5);
  assert.equal(ask("inspect",{renewDays:10}).issueSafe,true);
  const direct=ask("issue",{attemptId:"10000000-0000-0000-0000-000000000001"});
  assert.equal(direct.failureCode,"stale");
  await runCertificateRenewals(store,config,()=>false);
  assert.equal(record().requests.at(-1).renewDays,5);
  assert.deepEqual(record().writes,[]);
  store.change("live",s=>{
    s.resources.push(row("cert-copy-a"),row("cert-copy-b"));
    for (const clock of Object.values(s.operationClocks)) clock.next=Date.now();
  });
  config.jobs[0].renewDays=10;
  await runCertificateRenewals(store,config,()=>false);
  const executed=record();
  assert.deepEqual(executed.writes,["issue","deploy-upstream","deploy-edge"]);
  assert.ok(executed.requests.slice(4).every(request=>request.renewDays===10));
  const receipt=store.load("live").resources.find(r=>r.id===jobKey(job));
  assert.equal(receipt.status,"全部生效");
  assert.equal(receipt.certificateEvidence.verified,true);
  assert.equal(receipt.certificateEvidence.expiresAt,executed.newExpiry);
  assert.deepEqual(receipt.certificateEvidence.bindings,[{name:"Windows 上游",ip:"2001:db8::10",port:10443}]);
  await runCertificateRenewals(store,config,()=>false);
  assert.deepEqual(record().writes,executed.writes);
  assert.throws(()=>ask("inspect",{project:"other-project"}));
  assert.throws(()=>ask("inspect",{renewDays:"10"}));
});

test("SSH 执行器区分无解析、解析不符和查询失败，只有登记的双栈入口能进入 HTTP-01",t=>{
  const {record,ask,reset,policy}=edgeFixture(t);
  let i=0;
  const request=()=>({renewDays:10,attemptId:"20000000-0000-0000-0000-00000000000"+(++i)});
  for (const [fixture,code] of [[{dnsError:"missing"},"dnsMissing"],
      [{dnsError:"unavailable"},"dnsUnavailable"],[{dns:["192.0.2.13","2001:db8::10"]},"dnsMismatch"]]) {
    reset(fixture);
    assert.equal(ask("issue",request()).failureCode,code);
    assert.deepEqual(record().writes,[]);
  }
  policy({http01Addresses:["192.0.2.13","2001:db8::10"]});
  reset({dns:["192.0.2.13","2001:0db8::10"]});
  const input=request(), receipt=ask("issue",input);
  assert.equal(receipt.outcome,"completed");
  const replay=ask("issue",input);
  assert.deepEqual({...replay,observedAt:receipt.observedAt},receipt,"重复请求应复用原回执");
  assert.deepEqual(record().writes,["issue"]);
});

test("关闭续签能挡住在途检查的写入，配置与证书指纹更换独立",async t=>{
  let start,release;
  const began=new Promise(resolve=>start=resolve);
  const wait=new Promise(resolve=>release=resolve);
  const {app,operations,login,state,toggle}=await scenario(t,{deferInspect:()=>{start();return wait;}});
  const owner=await login("owner"), reader=await login("reader");
  assert.equal((await toggle("", "managed-tls",false)).status,401);
  assert.equal((await toggle(reader,"managed-tls",false)).status,403);
  const poll=app.renewCertificates();
  await began;
  try {
    assert.equal((await toggle(owner,"managed-tls",false)).status,200);
    assert.equal((await toggle(owner,"observed-tls",false)).status,200);
  } finally {release();}
  await poll;
  assert.deepEqual(operations,["inspect"]);
  app.store.change("live",s=>{s.resources.find(r=>r.id==="observed-tls").id="new-fingerprint";});
  const view=await state(owner);
  assert.equal(view.resources.find(r=>r.id==="new-fingerprint").certificateRenewal.enabled,false);
  assert.equal(view.resources.find(r=>r.id==="managed-tls").certificateRenewal.status,"手动续签");
  assert.equal((await toggle(owner,"managed-tls",true)).status,200);
  await app.renewCertificates();
  assert.deepEqual(operations.filter(op=>op!=="inspect"),["issue","deploy"]);
});

test("前 5 天启动、剩余 3 天发送一次告警，失败后持续续签直到入口恢复",async t=>{
  const {app,operations,login,state,moveExpiry,due,notifications}=await scenario(t,{expiresAt:Date.now()+6*day,failures:4,withWecom:true});
  const owner=await login("owner");
  await login("reader");
  await app.renewCertificates();
  assert.deepEqual(operations,["inspect"]);
  assert.equal((await state(owner)).resources.find(r=>r.id==="managed-tls").certificateRenewal.canRenew,undefined);
  moveExpiry(Date.now()+4*day);
  due(); await app.renewCertificates(); await app.deliverNotifications();
  assert.equal(operations.filter(op=>op==="issue").length,1);
  assert.equal(app.store.load("live").incidents.length,0);
  moveExpiry(Date.now()+2.99*day);
  for (let i=0;i<3;i++) {
    due(); await app.renewCertificates(); await app.deliverNotifications();
  }
  assert.equal(operations.filter(op=>op==="issue").length,4);
  assert.equal(notifications.length,1);
  assert.equal(notifications[0].touser,"owner");
  let active=app.store.load("live").incidents[0];
  assert.equal(active.rule,"证书续签失败");
  assert.equal(active.notices[0].status,"接口受理");
  due(); await app.renewCertificates(); await app.deliverNotifications();
  assert.equal(notifications.length,1);
  active=app.store.load("live").incidents[0];
  assert.equal(active.status,"已恢复");
  assert.equal((await state(owner)).resources.find(r=>r.id==="managed-tls").status,"未到期");
});

test("成员独立值守在主责超时后向绑定的后备投递一次；原失败关单后只为新失败建单",async t=>{
  const {app,operations,login,state,due,notifications,req}=await scenario(t,{failures:3,withWecom:true,withBackup:true});
  const owner=await login("owner");
  await login("backup");
  await app.renewCertificates();
  await app.deliverNotifications();
  const first=app.store.load("live").incidents[0];
  assert.deepEqual(notifications.map(message=>message.touser),["owner"]);
  assert.equal(first.backup,"成员/backup");
  assert.equal(first.awaitingDispatch,false);
  app.store.change("live",s=>{s.incidents[0].deadline=Date.now()-1;});
  await app.deliverNotifications();
  await app.deliverNotifications();
  assert.deepEqual(notifications.map(message=>message.touser),["owner","backup"]);
  assert.equal(app.store.load("live").incidents[0].notices.at(-1).status,"接口受理");
  const current=(await state(owner)).incidents.find(row=>row.id===first.id);
  const closed=await req("/api/action",{mode:"live",action:"closeIncident",id:first.id,
    revision:current.guide.reviewRevision,note:"已记录本次失败的处理"},owner);
  assert.equal(closed.status,200);
  const before=operations.length;
  await app.renewCertificates();
  await app.deliverNotifications();
  const previous=app.store.load("live").incidents;
  assert.deepEqual(previous.map(row=>row.status),["已解除"]);
  assert.equal(operations.length,before);
  assert.equal(notifications.length,2);
  due();
  await app.renewCertificates();
  await app.deliverNotifications();
  const after=app.store.load("live").incidents;
  assert.deepEqual(after.map(row=>row.status),["待接手","已解除"]);
  assert.notEqual(after[0].id,first.id);
  assert.deepEqual(notifications.map(message=>message.touser),["owner","backup","owner"]);
});

test("成员主责暂停企微后启动后备计时，接手后停止升级",async t=>{
  const {app,login,notifications,req}=await scenario(t,{failures:2,withWecom:true,withBackup:true});
  const owner=await login("owner");
  const backup=await login("backup");
  assert.equal((await req("/api/action",{mode:"live",action:"memberWecomNotifications",enabled:false},owner)).status,200);
  await app.renewCertificates();
  await app.deliverNotifications();
  const first=app.store.load("live").incidents[0];
  assert.equal(first.awaitingDispatch,false);
  assert.equal(first.notices[0].status,"已取消");
  assert.deepEqual(notifications,[]);
  assert.equal((await req("/api/action",{mode:"live",action:"claim",id:first.id},backup)).status,200);
  app.store.change("live",s=>{s.incidents[0].deadline=Date.now()-1;});
  await app.deliverNotifications();
  assert.deepEqual(notifications,[]);
  assert.equal(app.store.load("live").incidents[0].escalated,false);
});

test("旧版漏发的后备通知沿用原编号补送，并尊重现有接收开关",async t=>{
  const {app,login,notifications,req}=await scenario(t,{failures:2,withWecom:true,withBackup:true});
  await login("owner");
  const backup=await login("backup");
  await app.renewCertificates();
  await app.deliverNotifications();
  const noticeId=app.store.change("live",s=>{
    const incident=s.incidents[0];
    incident.backup="项目备班";
    incident.deadline=Date.now()-1;
    escalate(s,"live",Date.now());
    const notice=incident.notices.at(-1);
    notice.status="已取消";
    notice.detail="已暂停接收、原单已结束或收件人已变化。";
    return notice.id;
  });
  await app.deliverNotifications();
  await app.deliverNotifications();
  assert.deepEqual(notifications.map(message=>message.touser),["owner","backup"]);
  assert.equal(app.store.load("live").incidents[0].notices.find(n=>n.id===noticeId).status,"接口受理");
  assert.equal((await req("/api/action",{mode:"live",action:"memberWecomNotifications",enabled:false},backup)).status,200);
  app.store.change("live",s=>{
    const notice=s.incidents[0].notices.find(n=>n.id===noticeId);
    delete notice.providerId;
    notice.status="已取消";notice.detail="已暂停接收、原单已结束或收件人已变化。";
  });
  await app.deliverNotifications();
  await app.deliverNotifications();
  assert.equal(app.store.load("live").incidents[0].notices.find(n=>n.id===noticeId).status,"已取消");
  assert.equal(notifications.length,2);
});

test("手动模式支持已过期证书一键续签并避免重复签发",async t=>{
  const {app,operations,login,state,toggle,renew}=await scenario(t);
  const owner=await login("owner"), reader=await login("reader");
  assert.equal((await renew("","managed-tls")).status,401);
  assert.equal((await renew(reader,"managed-tls")).status,403);
  assert.equal((await renew(owner,"observed-tls")).status,409);
  assert.equal((await toggle(owner,"managed-tls",false)).status,200);
  await app.renewCertificates();
  assert.equal(operations.filter(op=>op==="issue").length,0);
  const attempts=await Promise.all([renew(owner,"managed-tls"),renew(owner,"managed-tls")]);
  assert.deepEqual(attempts.map(r=>r.status).sort(),[200,409]);
  await app.renewCertificates();
  assert.deepEqual(operations.filter(op=>op!=="inspect"),["issue","deploy"]);
  const certificate=(await state(owner)).resources.find(r=>r.id==="managed-tls");
  assert.equal(certificate.status,"未到期");
  assert.equal(certificate.certificateRenewal.enabled,false);
  assert.equal(certificate.certificateRenewal.canRenew,undefined);
  assert.equal((await renew(owner,"managed-tls")).status,409);
});

test("续签回执需要目标 HTTPS 入口返回受信任的新证书",async t=>{
  const {app,operations}=await scenario(t,{trustNew:false});
  await app.renewCertificates();
  const saved=app.store.load("live").resources.find(r=>r.id===jobKey(job));
  assert.equal(saved.execution.held,true);
  assert.notEqual(saved.status,"全部生效");
  assert.deepEqual(operations.filter(op=>op!=="inspect"),["issue","deploy"]);
});

test("执行器可识别登记的过期叶证书，并拒绝域名不匹配的部署候选",async t=>{
  const base=mkdtempSync(join(tmpdir(),"yx-expired-cert-"));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const key=join(base,"test.key"), request=join(base,"test.csr"), ext=join(base,"test.ext");
  const previous=join(base,"previous.crt"), candidate=join(base,"candidate.crt");
  const ca=join(base,"ca.crt"), caKey=join(base,"ca.key"), caConfig=join(base,"ca.cnf");
  const openssl=args=>execFileSync("openssl",args,{stdio:"ignore"});
  openssl(["req","-new","-newkey","rsa:2048","-nodes","-keyout",key,"-out",request,"-subj","/CN="+domain]);
  openssl(["req","-x509","-newkey","rsa:2048","-nodes","-days","5","-keyout",caKey,"-out",ca,"-subj","/CN=fixture-issuer"]);
  writeFileSync(ext,"subjectAltName=DNS:"+domain+"\n");
  writeFileSync(join(base,"index"),"");
  writeFileSync(join(base,"serial"),"01\n");
  writeFileSync(caConfig,["[ca]","default_ca=fixture","[fixture]","database="+join(base,"index"),
    "new_certs_dir="+base,"serial="+join(base,"serial"),"default_md=sha256","policy=domain",
    "[domain]","commonName=supplied"].join("\n"));
  openssl(["ca","-batch","-config",caConfig,"-cert",ca,"-keyfile",caKey,"-in",request,"-out",previous,"-notext",
    "-startdate","200101000000Z","-enddate","200201000000Z","-extfile",ext]);
  const sign=()=>openssl(["x509","-req","-in",request,"-CA",ca,"-CAkey",caKey,"-CAcreateserial",
    "-out",candidate,"-days","5","-extfile",ext]);
  sign();
  const current=new X509Certificate(readFileSync(previous));
  const server=https({key:readFileSync(key),cert:readFileSync(previous)},(_req,res)=>res.end());
  const port=await listen(server);
  t.after(()=>close(server));
  const resource={id:job.id,project:project.id,kind:"certificate",sourceCert:previous,newCert:candidate,
    entries:[{id:"edge",host:"127.0.0.1",port,servername:domain,caFile:ca,deploy:{}}]};
  const expired=await inspectHost(resource);
  assert.equal(expired.complete,true);
  assert.equal(expired.bindings[0].observed,createHash("sha256").update(current.raw).digest("hex"));
  assert.equal(expired.bindings[0].verified,false);
  assert.equal(expired.bindings[0].safeRetry,true);
  writeFileSync(ext,"subjectAltName=DNS:wrong.example\n");
  sign();
  assert.deepEqual(await inspectHost(resource),{complete:false});
});
