import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { buildTeamServer } from "../server/team-server.ts";
import { TeamIdentity } from "../server/team-identity.ts";

test("普通成员接入两个云账号，其他成员按账号读取、接手，后台断采和恢复可追溯",async t=>{
  const base=mkdtempSync(join(tmpdir(),"yx-cloud-members-"));
  const net=createServer();await new Promise(r=>net.listen(0,"127.0.0.1",r));const port=net.address().port;
  await new Promise(r=>net.close(r));
  const accounts={north:"1111111111111111",south:"2222222222222222"};
  const values={north:93,south:25};
  let failInventory=false, at=Date.now()-8000, calls=0;
  const cloudRequest=async (raw,init)=>{
    const url=new URL(raw), action=init.headers["x-acs-action"];
    const key=init.headers.authorization.match(/Credential=(north|south),/)[1];
    calls++;
    if (action==="GetCallerIdentity") return Response.json({AccountId:accounts[key]});
    if (action==="DescribeInstances") {
      if (failInventory) return new Response("",{status:403});
      if (url.searchParams.get("RegionId")==="cn-shanghai") return Response.json({Instances:{Instance:[]}});
      const next=url.searchParams.get("NextToken");
      return Response.json({Instances:{Instance:next ? [] : [{InstanceId:"i-shared123",InstanceName:key+"-ECS",Status:"Running",RegionId:"cn-hangzhou"}]},NextToken:next?"":"second"});
    }
    assert.equal(action,"DescribeMetricList");
    return Response.json({Success:true,Code:"200",Datapoints:JSON.stringify([{userId:accounts[key],instanceId:"i-shared123",timestamp:at,Average:values[key]}])});
  };
  const env={OPS_WECOM_CORP_ID:"fixture-cloud-company",OPS_WECOM_AGENT_ID:"7",OPS_WECOM_SECRET:"fixture-only"};
  const saved=Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));Object.assign(process.env,env);
  t.after(()=>{for (const [k,v] of Object.entries(saved)) {if(v===undefined) delete process.env[k];else process.env[k]=v;}});
  const messages=[];
  const wecomRequest=async (url,init)=>{
    if (url.pathname==="/cgi-bin/gettoken") return Response.json({errcode:0,access_token:"mock-cloud",expires_in:3600});
    assert.equal(url.pathname,"/cgi-bin/message/send");
    messages.push(JSON.parse(init.body));return Response.json({errcode:0,msgid:"cloud-test-"+messages.length});
  };
  const settings={base,port,address:"127.0.0.1",hostname:"localhost",tlsDir:"",localTest:true,cloudRequest,wecomRequest,
    config:{operator:"值守人",projects:[],contacts:{},routes:[],keyMinutes:10,urgentMinutes:5}};
  let app=buildTeamServer(settings);
  const start=()=>new Promise(r=>app.server.listen(port,"127.0.0.1",r));
  const stop=async()=>{await new Promise(r=>app.server.close(r));app.members.db.close();app.store.close();};
  await start();
  t.after(async()=>{await stop();rmSync(base,{force:true,recursive:true});});
  const origin="http://127.0.0.1:"+port, pw="test-only-workbench-key";
  const request=async(path,data,cookie="")=>fetch(origin+path,{method:data?"POST":"GET",redirect:"manual",
    headers:{"Origin":origin,"X-Workbench":"team","Content-Type":"application/json","Cookie":cookie,"Connection":"close"},body:data?JSON.stringify(data):undefined});
  async function login(user) {
    await app.members.provision({login:user,password:pw},"local");
    const r=await request("/api/team/login",{login:user,password:pw});
    assert.equal(r.status,200);return r.headers.get("set-cookie").split(";")[0];
  }
  const first=await login("member-a");
  const second=await login("member-b");
  const identity=new TeamIdentity(app.members,wecomRequest);
  for (const who of ["member-a","member-b"]) identity.linkVerifiedMember(app.members.member(who),env.OPS_WECOM_CORP_ID,who);
  const cloudKey="synthetic-only-not-a-cloud-secret";
  const input=key=>({accessKeyId:key,accessKeySecret:cloudKey,name:key+" 云",region:"cn-hangzhou",cpuLimit:80});
  const api="/api/team/sources";
  assert.equal((await request(api)).status,401);
  assert.equal((await request(api,input("north"))).status,401);
  assert.equal((await request(api,{...input("north"),accountId:accounts.south},first)).status,422);
  failInventory=true;assert.equal((await request(api,input("north"),first)).status,422);failInventory=false;
  assert.equal((await (await request(api,null,first)).json()).sources.length,1);
  const add=await Promise.all(["north","south"].map((key,i)=>request(api,input(key),i?second:first)));
  for (const response of add) {assert.equal(response.status,201);assert.equal((await response.json()).instances,1);}
  assert.equal((await request(api,input("north"),second)).status,409);
  assert.equal((await request(api,{...input("north"),region:"cn-shanghai",instances:["i-absent123"]},first)).status,422);
  const empty=await request(api,{...input("north"),region:"cn-shanghai"},first);
  assert.equal(empty.status,201);assert.equal((await empty.json()).instances,0);
  failInventory=true;
  assert.equal((await request(api,{...input("north"),accessKeySecret:"fixture-rotate"},first)).status,422);
  failInventory=false;
  const catalog=await (await request(api,null,second)).json();
  assert.deepEqual(catalog.sources.map(s=>s.id),["station",...Object.values(accounts)]);
  const regions=catalog.sources.find(s=>s.id===accounts.north).regions;
  assert.equal(regions.length,2);assert.equal(regions.find(r=>r.region==="cn-shanghai").status,"该地域暂无实例");
  assert.ok(!JSON.stringify(catalog).includes(cloudKey));
  const dbRow=app.members.db.prepare("SELECT credential FROM cloud_regions LIMIT 1").get();
  assert.ok(!Buffer.from(dbRow.credential).includes(Buffer.from(cloudKey)));
  assert.equal(statSync(join(base,"team","cloud-credentials.key")).mode & 0o777,0o600);
  const snapshot=async(source,cookie)=> (await request("/api/state?mode=live&source="+source,null,cookie)).json();
  const north=await snapshot(accounts.north,second), south=await snapshot(accounts.south,first);
  assert.equal(north.data.resources.find(r=>r.group==="ECS 主机").name,"north-ECS");
  assert.equal(south.data.resources.find(r=>r.group==="ECS 主机").name,"south-ECS");
  assert.equal(north.data.incidents.length,1);assert.equal(south.data.incidents.length,0);
  assert.equal(north.data.resources.find(r=>r.group==="ECS 主机").cloudSamples.at(-1).cpu,93);
  assert.ok(!JSON.stringify(north).includes(cloudKey));
  const id=north.data.incidents[0].id;
  await app.deliverNotifications();
  assert.deepEqual(messages.map(m=>m.touser),["member-a"]);
  const link=new URL(messages[0].template_card.card_action.url), params=new URLSearchParams(link.hash.slice(1));
  assert.equal(link.origin,origin);assert.deepEqual([params.get("source"),params.get("id")],[accounts.north,id]);
  assert.equal((await request("/api/action",{mode:"live",action:"memberWecomNotifications",enabled:false,source:accounts.north},first)).status,200);
  assert.equal((await snapshot("station",first)).station.memberWecom.enabled,false);
  assert.equal((await request("/api/action",{source:accounts.south,mode:"live",action:"claim",id},first)).status,404);
  assert.equal((await request("/api/action",{source:accounts.north,mode:"live",action:"claim",id},second)).status,200);
  assert.equal((await snapshot(accounts.north,first)).data.incidents[0].assignee,"成员/member-b");
  assert.equal((await snapshot("station",first)).data.incidents.length,0);
  assert.equal((await request("/api/state?mode=live&source=9999999999999999",null,first)).status,404);
  await stop();app=buildTeamServer(settings);await start();
  assert.equal((await snapshot(accounts.north,first)).station.memberWecom.enabled,false);
  assert.equal((await snapshot(accounts.north,second)).station.memberWecom.enabled,true);
  assert.deepEqual((await snapshot(accounts.north,second)).data.incidents.map(a=>a.id),[id]);
  async function runDue(){
    app.members.db.prepare("UPDATE cloud_regions SET nextRead=0 WHERE account=? AND region='cn-hangzhou'").run(accounts.north);
    app.clouds.tick();
    for (let i=0;i<100;i++) {
      const row=app.members.db.prepare("SELECT nextRead,status FROM cloud_regions WHERE account=? AND region='cn-hangzhou'").get(accounts.north);
      if (row.nextRead>0 && !row.status.includes("正在采集指标")) return;
      await wait(10);
    }
    assert.fail("采集任务未完成");
  }
  failInventory=true;await runDue();
  await app.deliverNotifications();
  assert.equal(messages.length,1);
  assert.equal((await snapshot(accounts.north,second)).data.incidents.find(a=>a.rule==="云账号采集可用性").status,"待接手");
  failInventory=false;at+=4000;values.north=21;await runDue();
  const renewed=await snapshot(accounts.north,first);
  assert.ok(renewed.data.incidents.every(a=>a.status==="已恢复"));
  assert.ok(calls>15);
});
