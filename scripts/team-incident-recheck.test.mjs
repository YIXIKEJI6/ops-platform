import test from "node:test";
import assert from "node:assert/strict";
import {createHash, randomBytes, randomUUID} from "node:crypto";
import {writeFileSync, readFileSync, mkdirSync} from "node:fs";
import {setTimeout as delay} from "node:timers/promises";
import {execFileSync, spawn} from "node:child_process";
import {createServer as createHttpsServer} from "node:https";
import {join} from "node:path";
import {createServer} from "node:http";
import {isolated} from "./fixtures/team-server.mjs";
import {observe} from "../server/rules.ts";
import {probeIdentity} from "../server/incident-guide.ts";
import {startInspectionSync} from "../server/station-inspections.ts";
import {sampleRecheck} from "../server/member-rechecks.ts";

async function setup(t){
  let code=503, requests=0;
  const http=createServer((req,res)=>{requests++;res.writeHead(code);res.end(code===200?"ready":"broken");});
  await new Promise(r=>http.listen(0,"127.0.0.1",r));t.after(()=>new Promise(r=>http.close(r)));
  const project={id:"ops",name:"业务",owner:"值守人",backup:"后备"};
  const route={project:"ops",target:"业务入口",rule:"业务检查"};
  const probe={...route,url:"http://127.0.0.1:"+http.address().port+"/business",level:"关键",seconds:60,expectedStatus:200,expectedText:"ready"};
  const config={operator:project.owner,projects:[project],routes:[route],probes:[probe],contacts:{值守人:{},后备:{}},keyMinutes:10,urgentMinutes:5};
  const {app,request,origin,base}=await isolated(t,undefined,config);
  const key=randomBytes(32).toString("hex");
  writeFileSync(join(base,"inspection-station.sha256"),createHash("sha256").update(key).digest("hex"));
  const id=app.store.change("live",s=>observe(s,"live",project,{...route,title:"业务异常",level:"关键",status:"异常",detail:"HTTP 503",
    eventId:randomUUID(),observedAt:Date.now()-10_000,serviceProbe:true,source:"后台服务探针",probeKey:probeIdentity(probe)},{key:10,urgent:5}).id);
  const get=async(login="owner")=>(await request("/api/state?mode=live",undefined,login)).data.incidents.find(a=>a.id===id);
  const act=(action,input={},login="owner",status=200)=>request("/api/action",{mode:"live",id,action,...input},login,status);
  const submit=async()=>act("recheckIncident",{requestId:randomUUID(),revision:(await get()).guide.reviewRevision});
  const sync=async(rechecks=[],keyOverride=key)=>{
    const res=await fetch(origin+"/api/station/inspections",{method:"POST",headers:{"content-type":"application/json",authorization:"Bearer "+keyOverride},
      body:JSON.stringify({plans:[],runs:[],receipts:[],recheckVersion:1,rechecks})});
    if(keyOverride!==key){assert.equal(res.status,403);return;}
    const out=await res.json();assert.equal(res.status,200,JSON.stringify(out));return out.rechecks;
  };
  return {app,id,config,get,act,sync,submit,key,origin,base,requests:()=>requests,healthy:()=>{code=200;}};
}
test("成员从原单申请复测，值守机核对同一探针并回传；队列、结果和审计支持重试",async t=>{
  const f=await setup(t);
  assert.equal((await f.get()).guide.registeredProbe,true);
  await f.act("claim");
  const revision=(await f.get()).guide.reviewRevision, requestId=randomUUID(), args={revision,requestId};
  await f.act("recheckIncident",args,"peer",409);
  await Promise.all([f.act("recheckIncident",args),f.act("recheckIncident",{revision,requestId:randomUUID()})]);
  assert.equal((await f.get()).memberRecheck.status,"等待值守机");
  assert.equal(f.requests(),0);
  await f.sync([],"wrong");
  const claims=(await f.sync()).claims;assert.equal(claims.length,1);
  assert.deepEqual((await f.sync()).claims,claims);
  const wrong=await sampleRecheck({...f.config,probes:[{...f.config.probes[0],expectedText:"wrong"}]},claims[0]);
  assert.equal(wrong.status,"待核实");assert.equal(f.requests(),0);
  const failed=await sampleRecheck(f.config,claims[0]);
  assert.equal(failed.status,"异常");await f.sync([failed]);
  const a=await f.get();assert.equal(a.status,"处理中");assert.equal(a.memberRecheck.status,"完成");
  await f.act("recheckIncident",args);
  assert.equal((await f.sync()).claims.length,0);
  await f.submit();f.healthy();
  await f.act("recheckIncident",args);
  const [second]=(await f.sync()).claims;
  const healthy=await sampleRecheck(f.config,second);assert.equal(healthy.status,"恢复");
  await f.sync([healthy]);await f.sync([healthy]);
  const done=await f.get();assert.equal(done.status,"已恢复");assert.equal(done.id,f.id);
  assert.equal(done.observations.filter(x=>x.status==="恢复").length,1);
  assert.equal(done.observations.at(-1).source,"成员/owner · 定向复测");
  assert.equal(done.history.filter(h=>h.title==="值守机复测 · 完成").length,2);
});
test("交接保留原单与历史，转交后的旧请求回执不改变原单",async t=>{
  const f=await setup(t);const stop=startInspectionSync(f.app.store,f.config,f.base);t.after(stop);
  await f.act("claim");await f.submit();
  const [claim]=(await f.sync()).claims;
  const row=await f.get(),args={target:row.handoffTo,revision:row.guide.reviewRevision};
  assert.equal(args.target,"值守人");
  await f.act("handoffIncident",{...args,target:"其他人"},"owner",409);
  await f.act("handoffIncident",args,"peer",409);
  await f.act("handoffIncident",args);
  await f.sync([{id:claim.id,at:Date.now(),status:"恢复",detail:"旧接手人的请求"}]);
  const after=await f.get();assert.equal(after.status,"处理中");assert.equal(after.assignee,"值守人");
  assert.equal(after.memberRecheck.status,"已取消");assert.equal(after.observations.length,1);
  assert.ok(after.history.some(h=>h.title==="转交值守人" && h.detail.includes("成员/owner")));
  assert.ok(f.app.store.load("live").resources.some(r=>r.name==="转交值守人" && r.code===f.id));
  await f.act("handoffIncident",args,"owner",409);
});
test("独立成员库交接后，另一位有权同事可在同一告警接手",async t=>{
  const f=await setup(t);await f.act("claim");
  const row=await f.get();assert.equal(row.handoffKind,"queue");
  await f.act("handoffIncident",{target:row.handoffTo,revision:row.guide.reviewRevision});
  assert.equal((await f.get()).status,"待接手");
  await f.act("claim",{},"peer");
  const active=await f.get("peer");
  assert.equal(active.id,f.id);assert.equal(active.assignee,"成员/peer");
  assert.deepEqual(active.history.filter(h=>h.title==="已接手处理").map(h=>h.detail.startsWith("成员/")), [true,true]);
});
test("复测超时和停权均保留原异常",async t=>{
  const f=await setup(t);await f.act("claim");await f.submit();
  f.app.store.change("live",s=>{s.incidents[0].memberRecheck.expires=Date.now()-1;});
  assert.equal((await f.get()).memberRecheck.status,"结果未知");
  assert.equal((await f.sync()).claims.length,0);await f.submit();
  const [claim]=(await f.sync()).claims;f.app.members.disable("owner","fixture");
  await f.sync([{id:claim.id,at:Date.now(),status:"恢复",detail:"已停用接手人的请求"}]);
  const after=await f.get("peer");assert.equal(after.memberRecheck.status,"已取消");assert.equal(after.status,"处理中");
  assert.ok(after.history.some(h=>h.title==="值守机复测 · 结果未知"));
});
test("成员可用业务入口核实为待上线",async t=>{
  const f=await setup(t);
  const a=await f.get();assert.ok(a.guide.registeredProbe);
  await f.act("reviewIncident",{outcome:"待上线",note:"业务待发布",revision:a.guide.reviewRevision});
  assert.equal((await f.get()).review.outcome,"待上线");
});
test("独立值守进程从另一数据库通过 HTTPS 领取原单复测，执行与回执均回到成员服务",async t=>{
  const f=await setup(t), dir=join(f.base,"separate-station");mkdirSync(dir);
  const ca=join(dir,"test-cert.pem"), key=join(dir,"test-key.pem");
  execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=localhost",
    "-addext","subjectAltName=IP:127.0.0.1","-keyout",key,"-out",ca],{stdio:"ignore"});
  const gateway=createHttpsServer({key:readFileSync(key),cert:readFileSync(ca)},async(req,res)=>{
    const parts=[];for await(const chunk of req)parts.push(chunk);
    const reply=await fetch(f.origin+req.url,{method:"POST",headers:{"content-type":"application/json",authorization:req.headers.authorization},
      body:Buffer.concat(parts)});res.writeHead(reply.status,{"content-type":"application/json"});res.end(await reply.text());
  });
  await new Promise(r=>gateway.listen(0,"127.0.0.1",r));
  writeFileSync(join(dir,"inspection-sync.json"),JSON.stringify({origin:"https://127.0.0.1:"+gateway.address().port,token:f.key}));
  writeFileSync(join(dir,"test-config.json"),JSON.stringify(f.config));
  await f.act("claim");await f.submit();f.healthy();
  const worker=spawn(process.execPath,["--input-type=module","-e",`
    import {openStore} from "./server/db.ts"; import {startInspectionSync} from "./server/station-inspections.ts";
    import {readFileSync} from "node:fs"; import {join} from "node:path";
    const base=process.argv[1], cfg=JSON.parse(readFileSync(join(base,"test-config.json")));
    startInspectionSync(openStore(join(base,"station.sqlite")),cfg,base);setInterval(()=>{},20000);
  `,dir],{env:{...process.env,NODE_EXTRA_CA_CERTS:ca},stdio:["ignore","ignore","pipe"]});
  let output="";worker.stderr.on("data",chunk=>{output+=(String(chunk)).slice(0,600);});
  try {
    const until=Date.now()+18000;
    while(Date.now()<until && (await f.get()).status!=="已恢复") await delay(200);
    const a=await f.get();
    assert.equal(a.status,"已恢复",output);assert.equal(a.memberRecheck.status,"完成");
    assert.equal(f.requests(),1);assert.equal(a.observations.at(-1).detail.includes("HTTP 200"),true);
  }finally{
    if(worker.exitCode===null){const exited=new Promise(r=>worker.once("exit",r));worker.kill();await exited;}
    gateway.closeAllConnections();await new Promise(r=>gateway.close(r));
  }
});
test("姓名未同步时，交接确认、回执与接手人显示同一个可区分账号",async t=>{
  const f=await setup(t);
  f.app.store.change("live",s=>{s.incidents[0].owner="成员/peer";});
  await f.act("claim");
  const a=await f.get();
  assert.equal(a.handoffKind,"member");
  assert.equal(a.displayNames[a.handoffTo],"成员/peer");
  assert.equal(a.displayNames[a.assignee],"成员/owner");
  const result=await f.act("handoffIncident",{target:a.handoffTo,revision:a.guide.reviewRevision});
  const done=await f.get("peer");
  assert.equal(done.displayNames[done.assignee],"成员/peer");
  assert.ok(result.message.includes(done.displayNames[done.assignee]));
});
test("交给扫码创建的成员时，各人的工作台编号稳定且不显示企微 UserID",async t=>{
  const f=await setup(t), ids=["private-one","private-two"];
  const recipients=ids.map(id=>"成员/"+f.app.members.createWecomMember(id).login);
  f.app.store.change("live",s=>{s.incidents[0].owner=recipients[0];s.incidents[0].backup=recipients[1];});
  await f.act("claim");
  const a=await f.get(), first=a.displayNames[recipients[0]], second=a.displayNames[recipients[1]];
  assert.match(first,/^成员 #\d+$/);assert.match(second,/^成员 #\d+$/);assert.notEqual(first,second);
  const result=await f.act("handoffIncident",{target:a.handoffTo,revision:a.guide.reviewRevision});
  const done=await f.get();assert.equal(done.displayNames[done.assignee],first);
  for(const output of [first,second,result.message,done.history.at(-1).detail]){
    assert.ok(!ids.some(id=>output.includes(id)));
  }
  assert.ok(result.message.includes(first));
});
