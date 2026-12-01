import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildTeamServer } from "../server/team-server.ts";
import { addTeamHost, recordTeamSample } from "../server/team-hosts.ts";
import { TeamIdentity } from "../server/team-identity.ts";
import { memberDestination } from "../src/domain/wecom-scan.ts";

const hostname="yunxun-office.test";
const start="/api/team/wecom/qr/start", callback="/api/team/wecom/qr/callback";
const password="local-fixture-password";
const people={lin:["Lin","林晓"],wang:["Wang","王宁"],duty:["Duty","值守人"]};
const fixtureGatewayKey="b".repeat(64);

async function serve(t,network="127.0.0.1/32",publicProxy=false,publicPort=443,cloudRequest) {
  const base=mkdtempSync(join(tmpdir(),"yunxun-scan-"));
  const tlsConfig=join(base,"tls.cnf");
  writeFileSync(tlsConfig,"[req]\ndistinguished_name=dn\nx509_extensions=cert\nprompt=no\n[dn]\nCN="+hostname+"\n[cert]\nsubjectAltName=DNS:"+hostname+"\n");
  execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-config",tlsConfig,
    "-keyout",join(base,"server.key"),"-out",join(base,"server.crt")],{stdio:"ignore"});
  const ca=readFileSync(join(base,"server.crt"));
  const listener=createServer();
  await new Promise(resolve=>listener.listen(0,"127.0.0.1",resolve));
  const {port}=listener.address();
  await new Promise(resolve=>listener.close(resolve));
  const authority=publicProxy && publicPort===443 ? hostname : hostname+":"+(publicProxy ? publicPort : port);
  const origin="https://"+authority;
  const env={OPS_WECOM_CORP_ID:"wecom-test-company",OPS_WECOM_AGENT_ID:"7",OPS_WECOM_SECRET:"fixture-only",
    ...(publicProxy ? {OPS_PUBLIC_GATEWAY_KEY:fixtureGatewayKey} : {})};
  const old=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
  Object.assign(process.env,env);
  const exchanges=[], messages=[], nextMessageReplies=[];
  const wecomRequest=async (url,options)=>{
    assert.equal(url.origin,"https://qyapi.weixin.qq.com");
    assert.equal(options.redirect,"error");
    if (url.pathname==="/cgi-bin/gettoken") return Response.json({errcode:0,access_token:"test-token",expires_in:7200});
    assert.equal(url.searchParams.get("access_token"),"test-token");
    if (url.pathname==="/cgi-bin/message/send") {
      messages.push(JSON.parse(options.body));
      return Response.json(nextMessageReplies.shift() ?? {errcode:0,msgid:"fixture-"+messages.length});
    }
    if (url.pathname==="/cgi-bin/auth/getuserinfo") {
      const code=url.searchParams.get("code");exchanges.push(code);
      if (code==="ip-error") return Response.json({errcode:60020});
      if (code==="domain-error") return Response.json({errcode:50001});
      if (code==="guest") return Response.json({errcode:0,openid:"outside-company"});
      return Response.json(Object.hasOwn(people,code) ? {errcode:0,userid:people[code][0]} : {errcode:40029});
    }
    assert.equal(url.pathname,"/cgi-bin/user/get");
    const entry=Object.values(people).find(([userid])=>userid===url.searchParams.get("userid"));
    return Response.json(entry ? {errcode:0,userid:entry[0],name:entry[1]} : {errcode:40003});
  };
  const config={operator:"值守",projects:[],contacts:{},routes:[],keyMinutes:10,urgentMinutes:5};
  const app=buildTeamServer({base,address:"127.0.0.1",hostname,port,tlsDir:base,config,wecomRequest,network,cloudRequest,
    ...(publicProxy ? {publicProxy,publicPort,trustedProxy:"127.0.0.1"} : {})});
  await new Promise(resolve=>app.server.listen(port,"127.0.0.1",resolve));
  t.after(async()=>{
    await new Promise(resolve=>app.server.close(resolve));
    app.members.db.close();app.store.close();rmSync(base,{recursive:true,force:true});
    for(const [k,v] of Object.entries(old)) if (v===undefined) delete process.env[k];else process.env[k]=v;
  });
  function req(path,{body,cookie="",host=authority,forwarded="192.0.2.70",gatewayKey=fixtureGatewayKey,authorization}={}) {
    return new Promise((resolve,reject)=>{
      const headers={host,cookie,connection:"close","x-real-ip":forwarded};
      if (authorization) headers.authorization=authorization;
      if (publicProxy && gatewayKey) headers["x-yunxun-gateway-key"]=gatewayKey;
      if (body) Object.assign(headers,{origin:"https://"+host,"x-workbench":"team","content-type":"application/json"});
      const request=httpsRequest({hostname:"127.0.0.1",servername:hostname,port,path,method:body ? "POST" : "GET",ca,headers},res=>{
        const chunks=[];
        res.on("data",chunk=>chunks.push(chunk));
        res.on("end",()=>{
          const content=Buffer.concat(chunks).toString("utf8");
          const cookies=res.headers["set-cookie"] ?? [];
          resolve({status:res.statusCode,headers:res.headers,text:content,json:()=>JSON.parse(content),cookies});
        });
      });
      request.on("error",reject);
      request.end(body ? JSON.stringify(body) : undefined);
    });
  }
  const sessionCookie=res=>res.cookies.find(value=>value.startsWith("__Host-yunxun_member="))?.split(";")[0];
  async function begin({body={},cookie=""}={}) {
    const res=await req(start,{body,cookie});
    assert.equal(res.status,200,res.text);
    const url=new URL(res.json().authorizeUrl);
    assert.equal(url.origin,"https://login.work.weixin.qq.com");
    assert.equal(url.pathname,"/wwlogin/sso/login");
    assert.equal(url.searchParams.get("login_type"),"CorpApp");
    assert.equal(url.searchParams.get("appid"),env.OPS_WECOM_CORP_ID);
    assert.equal(url.searchParams.get("agentid"),env.OPS_WECOM_AGENT_ID);
    assert.equal(url.searchParams.get("redirect_uri"),origin+callback);
    const state=url.searchParams.get("state");
    assert.match(state,/^[\w-]{43}$/);
    assert.match(res.cookies[0],/; HttpOnly; SameSite=Lax; Max-Age=300; Secure/);
    return {state,cookie:res.cookies[0].split(";")[0]};
  }
  function complete(scan,code,cookie=scan.cookie) {
    return req(callback+"?"+new URLSearchParams({code,state:scan.state}),{cookie});
  }
  return {...app,origin,port,exchanges,messages,nextMessageReplies,req,begin,complete,sessionCookie};
}

test("工作台深链接只保留成员版路由和筛选条件",()=>{
  assert.equal(memberDestination("#account&view=domains&project=commerce&mode=demo&next=https%3A%2F%2Felsewhere.test"),
    "/#view=domains&project=commerce&mode=live");
  assert.equal(memberDestination("#view=alerts&id=ALT-1042&review=1&source=1111111111111111"),
    "/#view=alerts&id=ALT-1042&review=1&source=1111111111111111&mode=live");
  assert.equal(memberDestination("#cloud"),"/member#cloud");
  assert.equal(memberDestination("#ssh"),"/member#ssh");
  for (const fragment of ["#mode=live","#account","#next=//elsewhere.test","#view=access","#id=%00","#source=station"])
    assert.equal(memberDestination(fragment),"");
});

test("公网扫码会话签发一次性云接入授权，核对首轮清单并拒绝越权、重放、到期和退出后的使用",async t=>{
  const actions=[];
  const {req,begin,complete,sessionCookie,members}=await serve(t,"127.0.0.1/32",true,443,async (_url,options)=>{
    const action=options.headers["x-acs-action"];
    actions.push(action);
    if (action==="GetCallerIdentity") return Response.json({AccountId:"1111111111111111"});
    if (action==="DescribeInstances")
      return Response.json({Instances:{Instance:[{InstanceId:"i-fixture123",InstanceName:"接入验收",Status:"Running",RegionId:"cn-hangzhou"}]}});
    assert.equal(action,"DescribeMetricList");
    return Response.json({Success:true,Code:"200",Datapoints:"[]"});
  });
  const authorize="/api/team/sources/authorize", connect="/api/team/sources/connect";
  const body={name:"接入验收",region:"cn-hangzhou",accessKeyId:"test-key",accessKeySecret:"test-secret"};
  const tool=await req("/yunxun-connect.py");
  assert.equal(tool.status,200);
  assert.equal(tool.headers["content-disposition"],'attachment; filename="yunxun-connect.py"');
  assert.match(tool.text,/--member-code/);
  const lin=sessionCookie(await complete(await begin(),"lin"));
  const wang=sessionCookie(await complete(await begin(),"wang"));
  const grant=async()=>{
    const r=await req(authorize,{body:{},cookie:lin});
    assert.equal(r.status,200);
    const result=r.json();
    assert.match(result.code,/^[\w-]{43}$/);
    assert.ok(result.expiresAt>Date.now());
    return result;
  };
  const use=async code=>req(connect,{body,authorization:"Bearer "+code});
  assert.equal((await req(authorize,{body:{}})).status,401);
  assert.equal((await req(connect,{body,cookie:lin})).status,401);
  const old=await grant(), current=await grant();
  const authorization="Bearer "+current.code;
  assert.equal((await use(old.code)).status,401);
  assert.equal((await req("/api/team/sources",{authorization})).status,401);
  assert.equal((await req("/api/team/project",{body:{name:"不应创建"},authorization})).status,401);
  const both=await Promise.all([use(current.code),use(current.code)]);
  assert.deepEqual(both.map(r=>r.status).sort(),[201,401]);
  const done=both.find(r=>r.status===201);
  assert.equal(done.cookies.length,0);
  const result=done.json();
  assert.equal(result.instances,1);
  assert.ok(result.lastRead>0);
  const listing=(await req("/api/team/sources",{cookie:wang})).json();
  const region=listing.sources.find(row=>row.id===result.source).regions[0];
  assert.equal(region.lastRead,result.lastRead);
  assert.equal(region.instances,1);
  assert.equal(region.removalRevision,undefined);
  assert.equal(actions.filter(action=>action==="DescribeInstances").length,1);
  const audit=members.db.prepare("SELECT wecomName,target FROM team_operations WHERE action='接入云账号' AND result='成功'").all();
  assert.deepEqual(audit.map(row=>({...row})),[{wecomName:"林晓",target:"1111111111111111 / cn-hangzhou"}]);

  const expired=await grant();
  const time=t.mock.method(Date,"now",()=>expired.expiresAt+1);
  try { assert.equal((await use(expired.code)).status,401); }
  finally { time.mock.restore(); }
  const cleared=await grant();
  assert.equal((await req("/api/team/logout",{body:{},cookie:lin})).status,200);
  assert.equal((await use(cleared.code)).status,401);
});

test("成员扫码默认收件，关闭只影响本人，重新登录与开启均按新的告警投递",async t=>{
  const {req,begin,complete,sessionCookie,store,members,origin,messages,nextMessageReplies,deliverNotifications}=await serve(t,"127.0.0.1/32",true);
  const login=async who=>sessionCookie(await complete(await begin(),who));
  let lin=await login("lin");
  const wang=await login("wang");
  const state=async cookie=>(await req("/api/state?mode=live",{cookie})).json().station.memberWecom;
  const toggle=(cookie,enabled,extra={})=>req("/api/action",{cookie,body:{mode:"live",action:"memberWecomNotifications",enabled,...extra}});
  const addAlert=(who,suffix)=>store.change("live",s=>{
    const p={id:"team-monitoring",name:"团队监控",owner:"团队值守",backup:""}, id="fixture-"+suffix;
    addTeamHost(s,p,"成员/wx-"+who,{id,name:suffix,host:{address:id+".test",port:22,user:"fixture",pin:"fixture",publicKey:"test",reads:0,enabled:false,verified:false,next:0,diskLimit:80}});
    recordTeamSample(s,p,s.resources.find(r=>r.id===id),{vcpu:2,cpu:12,memoryKiB:1000,availableKiB:800,rootDiskKiB:100,rootDiskUsedKiB:90,uptimeSeconds:60});
    return s.incidents.find(a=>a.target===id).id;
  });
  assert.deepEqual([(await state(lin)).enabled,(await state(wang)).enabled],[true,true]);
  assert.equal((await state(lin)).status,"身份已绑定");
  const first=addAlert("lin","first");
  await Promise.all([deliverNotifications(),deliverNotifications()]);
  assert.deepEqual(messages.map(m=>m.touser),["Lin"]);
  const card=messages[0].template_card, url=new URL(card.card_action.url);
  assert.equal(url.origin,origin);
  assert.equal(new URLSearchParams(url.hash.slice(1)).get("id"),first);
  assert.equal(card.quote_area.title,"判断依据");
  assert.equal((await state(lin)).status,"接口已受理");

  assert.equal((await toggle("",false)).status,401);
  assert.equal((await toggle(lin,"false")).status,400);
  assert.equal((await toggle(lin,false,{login:"wx-wang"})).status,200);
  assert.equal((await state(wang)).enabled,true);
  assert.equal(new TeamIdentity(members).notificationTarget("原值守别名","LIN",Date.now()).blocked,true);
  await req("/api/team/logout",{body:{},cookie:lin}); lin=await login("lin");
  assert.equal((await state(lin)).enabled,false);
  const muted=addAlert("lin","muted");addAlert("wang","independent");
  await deliverNotifications();
  assert.deepEqual(messages.map(m=>m.touser),["Lin","Wang"]);
  assert.equal(store.load("live").incidents.find(a=>a.id===muted).notices[0].status,"已取消");
  const pending=addAlert("lin","before-reenable");
  assert.equal((await toggle(lin,true)).status,200);
  await deliverNotifications();
  assert.equal(store.load("live").incidents.find(a=>a.id===pending).notices[0].status,"已取消");
  addAlert("lin","after-reenable"); await deliverNotifications();
  assert.deepEqual(messages.map(m=>m.touser),["Lin","Wang","Lin"]);

  nextMessageReplies.push({errcode:0,invaliduser:"Lin"});
  addAlert("lin","outside-app"); await deliverNotifications();
  assert.equal((await state(lin)).status,"投递异常");
  assert.match((await state(lin)).detail,/可见范围/);
  assert.equal((await state(wang)).status,"接口已受理");

  const interrupted=addAlert("lin","interrupted");
  store.change("live",workspace=>{workspace.incidents.find(i=>i.id===interrupted).notices[0].status="发送中";});
  const afterTimeout=Date.now()+61_000;
  t.mock.method(Date,"now",()=>afterTimeout);
  await deliverNotifications();
  assert.equal((await state(lin)).status,"投递待核对");
  assert.deepEqual(messages.map(m=>m.touser),["Lin","Wang","Lin","Lin"]);
});

test("企微扫码在同源 HTTPS 回调，用企业成员身份复用会话，地址和浏览器状态对应且一次有效",async t=>{
  const {members,req,begin,complete,sessionCookie,exchanges,port}=await serve(t);
  const badHost="127.0.0.1:"+port;
  assert.equal((await req("/api/team")).json().wecomScan,"ready");
  assert.equal((await req("/api/team",{host:badHost})).json().wecomScan,"office");
  assert.equal((await req(start,{host:badHost,body:{}})).status,503);
  const superseded=await begin(), current=await begin({cookie:superseded.cookie,body:{returnTo:"/#view=audit&mode=live"}});
  assert.equal((await complete(superseded,"lin")).status,302);
  assert.equal((await complete(current,"lin","")).status,302);
  assert.equal(exchanges.length,0);
  assert.equal(members.db.prepare("SELECT count(*) n FROM members").get().n,0);
  const results=await Promise.all([complete(current,"lin"),complete(current,"lin")]);
  assert.deepEqual(results.map(r=>r.status).sort(),[200,302]);
  const verified=results.find(r=>r.status===200);
  assert.match(verified.text,/location\.replace\("\/#mode=live"\)/);
  assert.match(verified.text,/<a href="\/#mode=live">/);
  assert.doesNotMatch(verified.text,new RegExp(current.state));
  assert.deepEqual(exchanges,["lin"]);
  const session=sessionCookie(verified);
  assert.match(verified.cookies.find(v=>v.startsWith(session)),/HttpOnly; SameSite=Strict; Max-Age=43200; Secure/);
  const first=(await req("/api/team",{cookie:session})).json();
  assert.equal(first.wecom.name,"林晓");
  assert.equal(first.member.admin,false);
  assert.equal((await req("/api/state?mode=live")).status,401);
  const retry=await complete(await begin({body:{returnTo:"//third-party.example/"}}),"lin");
  assert.doesNotMatch(retry.text,/third-party\.example/);
  assert.equal((await req("/api/team",{cookie:sessionCookie(retry)})).json().member.login,first.member.login);
  assert.equal(members.db.prepare("SELECT count(*) n FROM members").get().n,1);
});

test("原管理员扫码绑定一次后可查看全员记录，普通扫码身份保持各自可见范围",async t=>{
  const {members,req,begin,complete,sessionCookie}=await serve(t);
  await members.provision({login:"original-admin",password},"fixture",true);
  const legacy=sessionCookie(await req("/api/team/login",{body:{login:"original-admin",password}}));
  const state=async ()=>(await req("/api/state?mode=live",{cookie:legacy})).json().station.memberWecom;
  assert.equal((await state()).needsBinding,true);
  assert.equal((await state()).enabled,true);
  await req("/api/action",{cookie:legacy,body:{mode:"live",action:"memberWecomNotifications",enabled:false}});
  const binding=await begin({cookie:legacy,body:{bind:true,returnTo:"/member#cloud"}});
  const linked=await complete(binding,"duty");
  assert.equal(linked.status,200);
  assert.match(linked.text,/location\.replace\("\/member#cloud"\)/);
  assert.equal((await req("/api/team",{cookie:legacy})).json().wecom.userid,"Duty");
  assert.equal((await state()).status,"已关闭");
  const sessions={};
  for (const who of ["lin","wang","duty"]) {
    const scan=await begin({body:{userid:"Duty",admin:true}});
    sessions[who]=sessionCookie(await complete(scan,who));
    await req("/api/team/project",{cookie:sessions[who],body:{name:"企微内测 "+who}});
  }
  const admin=(await req("/api/team",{cookie:sessions.duty})).json();
  assert.deepEqual(admin.member,{login:"original-admin",admin:true});
  const path="/api/state?mode=live&view=audit";
  const audit=(await req(path,{cookie:sessions.duty})).json().data.resources.filter(r=>r.module==="audit");
  for(const name of ["林晓","王宁","值守人"]) {
    assert.ok(audit.some(r=>r.name==="登录" && Object.fromEntries(r.fields)["企微姓名"]===name &&
      Object.fromEntries(r.fields)["来源 IP"]==="127.0.0.1"),name);
  }
  const lin=(await req(path,{cookie:sessions.lin})).json();
  assert.ok(!lin.data.resources.some(r=>r.name==="登录" && Object.fromEntries(r.fields)["企微姓名"]==="王宁"));
  assert.ok(audit.some(r=>r.name==="绑定企业微信" && Object.fromEntries(r.fields)["企微姓名"]==="值守人"));
});

test("企业约束、60020、回调域和过期请求都拦截登录或绑定，保留可读的失败原因",async t=>{
  const {members,req,begin,complete,sessionCookie,exchanges}=await serve(t);
  for (const [code,issue] of [["guest","wrongCompany"],["ip-error","ip"],["domain-error","domain"],["bad","expired"]]) {
    const denied=await complete(await begin(),code);
    assert.equal(denied.status,302);assert.match(denied.headers.location,new RegExp("scan="+issue));
    assert.equal(sessionCookie(denied),undefined);
  }
  assert.equal(members.db.prepare("SELECT count(*) n FROM members").get().n,0);
  const expired=await begin();
  members.db.prepare("UPDATE team_wecom_scans SET expires=?").run(Date.now()-1);
  assert.equal((await complete(expired,"lin")).status,302);
  assert.equal(exchanges.length,4);
  await members.provision({login:"needs-bind",password},"fixture");
  const legacy=sessionCookie(await req("/api/team/login",{body:{login:"needs-bind",password}}));
  const scan=await begin({cookie:legacy,body:{bind:true}});
  await req("/api/team/logout",{cookie:legacy,body:{}});
  assert.match((await complete(scan,"lin")).headers.location,/scan=signedOut/);
  assert.equal(exchanges.length,4);
  assert.equal(members.db.prepare("SELECT count(*) n FROM team_bindings").get().n,0);
});

test("容器可从环回地址自查健康，办公网限制仍保护成员入口",async t=>{
  const {req}=await serve(t,"192.0.2.0/24");
  assert.equal((await req("/health")).status,200);
  assert.equal((await req("/health",{host:"unexpected.example"})).status,403);
  assert.equal((await req("/api/team")).status,403);
  assert.equal((await req("/api/state?mode=live")).status,403);
});

for (const publicPort of [443,10443]) test(`公网 HTTPS 网关端口 ${publicPort} 校验回调、扫码会话及来源 IP`,async t=>{
  const {members,req,begin,complete,sessionCookie,port}=await serve(t,"127.0.0.1/32",true,publicPort);
  assert.equal((await req("/api/team",{gatewayKey:""})).status,403);
  assert.equal((await req("/api/team",{gatewayKey:"c".repeat(64)})).status,403);
  assert.equal((await req("/api/team",{host:hostname+":"+port})).status,403);
  assert.equal((await req("/api/team",{host:publicPort===443 ? hostname+":10443" : hostname})).status,403);
  assert.equal((await req("/api/team",{forwarded:"192.0.2.70,192.0.2.71"})).status,403);
  assert.equal((await req("/api/team")).json().publicEntry,true);
  assert.equal((await req("/api/state?mode=live")).status,401);
  assert.equal((await req("/guide.md")).status,401);
  assert.equal((await req("/yunxun-lan-ca.crt")).status,404);
  await members.provision({login:"internal",password},"fixture",false);
  const legacy="__Host-yunxun_member="+await members.signIn({login:"internal",password});
  assert.equal((await req("/api/team/login",{body:{login:"internal",password}})).status,403);
  assert.equal((await req("/api/team/wecom/login/start",{body:{mobile:"13800001001"}})).status,403);
  assert.equal((await req("/api/state?mode=live",{cookie:legacy})).status,401);
  const pending=await begin();
  // 模拟版本更新前已发起、尚未扫码完成的登录。
  members.db.prepare("UPDATE team_wecom_scans SET returnTo=? WHERE originalSession=''")
    .run("/#view=alerts&project=compute-system&mode=live");
  const verified=await complete(pending,"lin");
  const cookie=sessionCookie(verified);
  assert.equal(verified.status,200);
  assert.match(verified.text,/location\.replace\("\/#mode=live"\)/);
  assert.equal((await req("/api/team",{cookie})).json().wecom.name,"林晓");
  const project=await req("/api/team/project",{body:{name:"公网联调项目"},cookie,forwarded:"2001:db8::42"});
  assert.equal(project.status,200);
  const data=(await req("/api/state?mode=live&view=audit",{cookie})).json().data;
  const action=data.resources.find(r=>r.name==="新建或选用项目" && r.code.includes("公网联调项目"));
  assert.equal(Object.fromEntries(action.fields)["来源 IP"],"2001:db8::42");
  assert.equal(Object.fromEntries(action.fields)["企微姓名"],"林晓");
  assert.equal((await req("/api/team/logout",{body:{},cookie})).status,200);
  assert.equal((await req("/api/state?mode=live",{cookie})).status,401);
});
