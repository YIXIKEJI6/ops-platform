import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync,rmSync,readFileSync,writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { request as httpsRequest } from "node:https";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTeamServer } from "../server/team-server.ts";
import { mergeTeamAudit } from "../server/team-audit.ts";

test("同一张审计表按监控账号、项目和旧记录的实际来源合并",()=>{
  const op=(id,action,target,source="",project="")=>({id,action,target,source,project,at:id,actor:"one",corp:"",wecom:"",wecomName:"",ip:"127.0.0.1",result:"成功"});
  const operations=[op(1,"登录","one"),op(2,"接手告警","station / incident"),
    op(3,"接手告警","12345678 / incident"),op(4,"登记 SSH 主机","project / host"),
    op(5,"接手告警","station / another","station","restricted"),op(6,"退出","")];
  for (const [source,expected] of [["station",[1,2,4,6]],["12345678",[1,3,6]]]) {
    const data={projects:[{id:"project"}],resources:[],incidents:[{id:"incident",project:"project"}]};
    mergeTeamAudit({data},operations,source);
    assert.deepEqual(data.resources.map(r=>r.id),expected.map(n=>"MEMOP-"+n));
    assert.ok(data.resources.filter(r=>r.name==="接手告警").every(r=>r.project==="project"));
    assert.ok(data.resources.filter(r=>r.name==="登录" || r.name==="退出").every(r=>r.project===""));
  }
});

test("同一 IP 的成员分别归责，企微核验一次有效，管理员可查跨成员结果", async t=>{
  const base=mkdtempSync(join(tmpdir(),"yx-personal-audit-"));
  const net=createServer();
  await new Promise(r=>net.listen(0,"127.0.0.1",r));
  const {port}=net.address();await new Promise(r=>net.close(r));
  const keys={OPS_WECOM_CORP_ID:"corp-fixture",OPS_WECOM_AGENT_ID:"17",OPS_WECOM_SECRET:"fixture-only"};
  const old=Object.fromEntries(Object.keys(keys).map(k=>[k,process.env[k]]));
  Object.assign(process.env,keys);
  const sent=[],lookups=[];
  const wecomRequest=async (url,opts)=>{
    assert.equal(url.hostname,"qyapi.weixin.qq.com");
    if (url.pathname.endsWith("/gettoken")) return Response.json({errcode:0,access_token:"fixture-token",expires_in:7200});
    if (url.pathname.endsWith("/user/getuserid")) {
      assert.equal(opts.method,"POST");assert.equal(url.searchParams.size,1);
      const {mobile}=JSON.parse(opts.body);lookups.push(mobile);
      if (mobile==="13800000002") return Response.json({errcode:60020});
      if (mobile==="13800000003") return Response.json({errcode:60111});
      assert.equal(mobile,"13800000001");return Response.json({errcode:0,userid:"ALICE"});
    }
    if (url.pathname==="/cgi-bin/user/get") {
      assert.equal(url.searchParams.get("userid"),"ALICE");
      return Response.json({errcode:0,userid:"alice",name:"林晓"});
    }
    assert.equal(url.pathname,"/cgi-bin/message/send");
    const body=JSON.parse(opts.body);sent.push(body);
    return Response.json({errcode:0,msgid:"fixture-message"});
  };
  const app=buildTeamServer({base,port,address:"127.0.0.1",hostname:"localhost",tlsDir:"",localTest:true,wecomRequest,
    config:{operator:"值守",projects:[],contacts:{},routes:[],keyMinutes:10,urgentMinutes:5}});
  await new Promise(r=>app.server.listen(port,"127.0.0.1",r));
  t.after(async()=>{await new Promise(r=>app.server.close(r));app.members.db.close();app.store.close();rmSync(base,{recursive:true,force:true});
    for(const [k,v] of Object.entries(old)) {if(v===undefined) delete process.env[k];else process.env[k]=v;}});
  const origin="http://127.0.0.1:"+port;
  const req=(path,body,cookie="")=>fetch(origin+path,{method:body?"POST":"GET",headers:{"content-type":"application/json",
    "x-workbench":"team",origin,cookie,"x-real-ip":"198.51.100.80","x-forwarded-for":"198.51.100.90"},body:body?JSON.stringify(body):undefined});
  const password="fixture-passphrase-only";
  async function login(user) {const result=await req("/api/team/login",{login:user,password});assert.equal(result.status,200);return result.headers.get("set-cookie").split(";")[0];}
  for(const user of ["one","two","owner","missing","other"]) await app.members.provision({login:user,password},"fixture",user==="owner");
  assert.equal((await req("/api/team/operations")).status,401);
  assert.equal((await req("/api/team/login",{login:"two",password:"wrong"})).status,401);
  const a=await login("one"),b=await login("two"),owner=await login("owner");
  assert.equal((await req("/api/team/project",{name:"核验前项目",userid:"forged"},a)).status,200);
  assert.equal((await req("/api/team/wecom/start",{userid:"alice"},a)).status,400);
  assert.equal((await req("/api/team/wecom/start",{mobile:"@all"},a)).status,400);
  assert.equal(lookups.length,0);
  assert.equal((await req("/api/team/wecom/start",{mobile:"138 0000 0001",userid:"other"},a)).status,200);
  assert.equal((await req("/api/team/wecom/start",{mobile:"13800000001"},a)).status,429);
  assert.equal((await req("/api/team/wecom/start",{mobile:"+86 138-0000-0001"},await login("other"))).status,429);
  assert.deepEqual(lookups,["13800000001","13800000001"]);
  assert.equal(sent.length,1);assert.equal(sent[0].touser,"ALICE");
  const code=sent[0].text.content.match(/\d{8}/)[0];
  assert.equal((await req("/api/team/wecom/confirm",{code},b)).status,403);
  assert.equal((await req("/api/team/wecom/confirm",{code:"00000000"},a)).status,403);
  assert.equal((await req("/api/team/wecom/confirm",{code},a)).status,200);
  assert.equal((await req("/api/team/wecom/confirm",{code},a)).status,403);
  assert.equal((await req("/api/team/wecom/start",{mobile:"008613800000001"},b)).status,409);
  const ipError=await req("/api/team/wecom/start",{mobile:"13800000002"},owner);
  assert.equal(ipError.status,502);assert.match((await ipError.json()).message,/60020/);
  assert.equal((await req("/api/team/wecom/start",{mobile:"13800000003"},await login("missing"))).status,422);
  assert.equal(sent.length,1);assert.ok(app.members.db.prepare("SELECT userid FROM team_challenges").all().every(row=>row.userid===""));
  assert.equal((await req("/api/team/project",{name:"核验后项目"},a)).status,200);
  assert.equal((await req("/api/team/project",{name:"同出口的另一个人"},b)).status,200);
  const read=async cookie=>await (await req("/api/team/operations",null,cookie)).json();
  const own=await read(a);assert.equal(own.scope,"本人");assert.ok(own.entries.every(x=>x.actor==="one" && x.ip==="127.0.0.1"));
  assert.equal(own.entries.find(x=>x.target.includes("核验前项目")).wecom,"");
  const bound=own.entries.find(x=>x.target.includes("核验后项目"));assert.equal(bound.wecom,"ALICE");assert.equal(bound.corp,keys.OPS_WECOM_CORP_ID);
  assert.equal(bound.wecomName,"林晓");
  assert.equal(own.entries.find(x=>x.target.includes("核验前项目")).wecomName,"");
  const combined=await (await req("/api/state?mode=live&view=audit",null,a)).json();
  const rows=combined.data.resources.filter(r=>r.module==="audit");
  const created=rows.find(r=>r.code.includes("核验后项目"));
  assert.equal(Object.fromEntries(created.fields)["企微姓名"],"林晓");
  assert.equal(Object.fromEntries(created.fields)["来源 IP"],"127.0.0.1");
  assert.ok(!combined.data.projects.some(p=>p.id===created.project));
  assert.equal(combined.station.archivedProjectNames[created.project],"核验后项目");
  assert.ok(rows.some(r=>r.name==="登录" && !r.project));
  assert.ok(!rows.some(r=>r.owner==="two"));
  const otherView=await (await req("/api/state?mode=live",null,a)).json();
  assert.ok(!otherView.data.resources.some(r=>r.id.startsWith("MEMOP-")));
  const all=await read(owner);assert.equal(all.scope,"团队");
  assert.ok(all.entries.some(x=>x.action==="登录" && !x.actor && x.target==="two" && x.result.includes("401")));
  assert.ok(all.entries.some(x=>x.actor==="two" && x.ip===bound.ip && x.result==="成功"));
  assert.ok(!JSON.stringify(all).includes(code));assert.ok(!JSON.stringify(all).includes(password));
  assert.ok(!JSON.stringify(all).includes("1380000000"));
  assert.equal((await req("/api/team/operations?before=no",null,owner)).status,400);
});

test("只有配置的 HTTPS 网关能提交受限的办公网客户端 IP",async t=>{
  const base=mkdtempSync(join(tmpdir(),"yx-identity-tls-"));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  writeFileSync(join(base,"cert.cnf"),"[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=cert\n[dn]\nCN=localhost\n[cert]\nsubjectAltName=DNS:localhost\nbasicConstraints=critical,CA:TRUE\n");
  execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-config","cert.cnf","-keyout","server.key","-out","server.crt"],{cwd:base,stdio:"ignore"});
  const app=buildTeamServer({base,address:"127.0.0.1",hostname:"localhost",port:8443,tlsDir:base,network:"127.0.0.0/8",trustedProxy:"127.0.0.1",
    config:{operator:"tester",projects:[],contacts:{},routes:[],keyMinutes:10,urgentMinutes:5}});
  await new Promise(r=>app.server.listen(0,"127.0.0.1",r));
  t.after(async()=>{await new Promise(r=>app.server.close(r));app.members.db.close();app.store.close();});
  const account={login:"proxy.test",password:"isolated-test-only"};
  await app.members.provision(account,"local");
  function call(path,ip,body,cookie="") {
    return new Promise((resolve,reject)=>{
      const req=httpsRequest({hostname:"127.0.0.1",servername:"localhost",port:app.server.address().port,path,ca:readFileSync(join(base,"server.crt")),
        method:body?"POST":"GET",agent:false,headers:{host:"localhost",origin:"https://localhost","x-workbench":"team","content-type":"application/json",cookie,
          "x-forwarded-for":"198.51.100.70",...(ip===null ? {} : {"x-real-ip":ip})}},res=>{
        let data="";res.on("data",v=>data+=v);res.on("end",()=>resolve({status:res.statusCode,headers:res.headers,data:JSON.parse(data)}));
      });req.on("error",reject);req.end(body?JSON.stringify(body):undefined);
    });
  }
  for(const ip of [null,"198.51.100.5","127.0.0.2, 127.0.0.3"]) assert.equal((await call("/health",ip)).status,403);
  const ok=await call("/api/team/login","127.0.0.7",account);assert.equal(ok.status,200);
  const audit=await call("/api/team/operations","127.0.0.7",null,ok.headers["set-cookie"][0].split(";")[0]);
  assert.equal(audit.data.entries[0].ip,"127.0.0.7");assert.equal(audit.data.entries[0].actor,account.login);
});
