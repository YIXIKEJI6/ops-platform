import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { InspectionStore } from "../server/inspection-store.ts";
import { inspectionFrames, stationTransfers } from "../server/inspection-transfer.ts";
import { nativeId } from "../server/inspection-policy.ts";
import { isolated } from "./fixtures/team-server.mjs";
import { fixtureReading } from "./fixtures/team-password.mjs";
import { reconcileHostRegistrations } from "../server/team-hosts.ts";

const original={id:nativeId("probe","ops","api","HTTPS"),kind:"probe",project:"ops",node:"station",label:"订单接口",name:"接口可用性",enabled:true,seconds:300};
test("计划按时领取、重试幂等、改期、暂停和跨重启回查",t=>{
  const db=new DatabaseSync(":memory:");t.after(()=>db.close());
  const book=new InspectionStore(db),start=Date.now(),target={...original,node:"cloud"};
  const input={requestId:randomUUID(),name:"订单指标",seconds:30};
  const id=book.create(target,"owner",input,start);
  assert.equal(book.create(target,"owner",input,start),id);
  assert.deepEqual(book.claim([target],"cloud",start+29999),[]);
  const [job]=book.claim([target],"cloud",start+30001);
  assert.equal(job.planned,start+30000);assert.deepEqual(book.claim([target],"cloud",start+30002),[]);
  book.finish("cloud",{id:job.id,at:start+30002,result:"成功",detail:"已取得新指标。"},start+30002);
  assert.equal(book.plans([target])[0].last.id,job.id);
  const originalRevision=book.saved()[0].revision;
  book.update([target],id,{revision:originalRevision,enabled:true,seconds:60},()=>true,start+31000);
  assert.throws(()=>book.update([target],id,{revision:originalRevision,enabled:false,seconds:60},()=>true));
  assert.equal(book.saved()[0].next,start+91000);
  book.update([target],id,{revision:book.saved()[0].revision,enabled:false,seconds:60},()=>true,start+32000);
  assert.deepEqual(book.claim([target],"cloud",start+999999),[]);
  assert.equal(new InspectionStore(db).recent(job.id)[0].result,"成功");
});
test("云端同步鉴权、既有计划与运行、成员设置权限和真实执行器接口",async t=>{
  const {base,app,origin,request,host,transport}=await isolated(t);
  const token=randomBytes(32).toString("hex");
  writeFileSync(join(base,"inspection-station.sha256"),createHash("sha256").update(token).digest("hex"));
  const now=Date.now(),run={id:"SCH-checked",project:"ops",target:"api",inspectionPlan:original.id,name:"项目服务巡检",at:now,planned:now-100,result:"异常",detail:"目标返回 503。"};
  async function sync(input,auth=token){
    const res=await fetch(origin+"/api/station/inspections",{method:"POST",headers:{authorization:"Bearer "+auth,"content-type":"application/json",connection:"close"},body:JSON.stringify(input)});
    return [res.status,await res.json()];
  }
  const body={plans:[original],runs:[run],receipts:[]};
  assert.equal((await sync(body,"invalid"))[0],403);
  assert.equal((await sync({...body,runs:[{...run,project:"other"}]}))[0],400);
  assert.equal((await sync(body))[0],200);assert.equal((await sync(body))[0],200);
  const state=()=>request("/api/state?mode=live&view=tasks");
  const initial=await state();
  assert.equal(initial.data.runs.filter(r=>r.id===run.id).length,1);
  const search=(record,project,login="owner")=>request("/api/state?"+new URLSearchParams({mode:"live",view:"search",record,project}),null,login);
  assert.deepEqual((await search("sch-checked","ops")).runs,[run]);
  assert.deepEqual((await search("SCH-checked","other")).runs,[]);
  const native=initial.station.inspections.plans.find(p=>p.id===original.id);
  assert.equal(native.last.result,"异常");
  const change=(input,login,status)=>request("/api/team/inspection",input,login,status);
  await change({action:"update",id:original.id,revision:native.revision,enabled:false,seconds:60},"peer",403);
  await change({action:"update",id:original.id,revision:native.revision,enabled:false,seconds:60},"admin");
  const answers=(await sync(body))[1],desired=answers.overrides[original.id];
  assert.equal(desired.enabled,false);
  await sync({...body,plans:[{...original,enabled:false,seconds:60,applied:desired.revision}]});
  assert.equal((await state()).station.inspections.plans.find(p=>p.id===original.id).pending,false);
  const record=await host("ops","集成测试主机");
  const target="HOST-PLAN-"+record, settings={action:"create",target,project:"ops",name:"定时读取只读指标",seconds:30,requestId:randomUUID()};
  await change({...settings,project:"other"},"owner",404);
  const {id}=await change(settings);
  const found=await search(id,"ops");
  assert(found.resources.some(r=>r.id===id && r.module==="tasks"));
  const audit=(await request("/api/state?mode=live&view=audit")).data.resources.find(r=>r.module==="audit" && r.code===id);
  assert(audit);
  assert.deepEqual(found.resources.find(r=>r.id===audit.id),audit);
  const fetchPlan=async()=>(await state()).station.inspections.plans.find(p=>p.id===id);
  const first=await fetchPlan();
  await change({action:"update",id,seconds:45,enabled:true,revision:first.revision},"peer",403);
  const saved=JSON.parse(app.store.liveDatabase.prepare("SELECT payload FROM inspection_plan WHERE id=?").get(id).payload);
  saved.next=Date.now()-50;
  app.store.liveDatabase.prepare("UPDATE inspection_plan SET payload=? WHERE id=?").run(JSON.stringify(saved),id);
  const calls=transport.calls;await Promise.all([app.runInspections(),app.runInspections()]);
  assert.equal(transport.calls,calls+1);
  const latest=await fetchPlan();assert.equal(latest.last.result,"成功");assert.equal(latest.last.inspectionPlan,id);
  const exact=await request("/api/state?mode=live&view=tasks&record="+latest.last.id);
  assert.match(exact.data.runs.find(r=>r.id===latest.last.id).detail,/SSH.*CPU/);
  await change({action:"update",id,seconds:45,enabled:false,revision:latest.revision});
  assert.equal((await fetchPlan()).enabled,false);
});

test("值守机按公网 16 KiB 分片，缺片或乱序不修改数据，重传只完整提交一次",()=>{
  const assemble=stationTransfers(),payload={plans:[original],runs:Array.from({length:80},(_,i)=>({id:i,detail:"巡检结果。".repeat(60)})),receipts:[]};
  const frames=inspectionFrames(payload);
  assert.ok(frames.length>1 && frames.every(f=>Buffer.byteLength(JSON.stringify(f))<16384));
  assert.equal(assemble(frames[0]),undefined);
  assert.throws(()=>assemble(frames[2]),/重传/);
  const retry=inspectionFrames(payload);
  for(const f of retry.slice(0,-1))assert.equal(assemble(f),undefined);
  assert.deepEqual(assemble(retry.at(-1)),payload);
  assert.deepEqual(assemble({plans:[],runs:[],receipts:[]}),{plans:[],runs:[],receipts:[]});
});

test("同一端点的巡检恢复与采集互斥，已有双登记自动保留最近成功的采集", async t => {
  const {app,request,host,transport}=await isolated(t);
  const older=await host("ops","原 SSH 登记");
  await request("/api/team/pause",{id:older});
  const latest=await host("ops","重新接入");
  const plans=()=>request("/api/state?mode=live&view=tasks");
  const oldPlan=(await plans()).station.inspections.plans.find(p=>p.id==="HOST-PLAN-"+older);
  const enable={action:"update",id:oldPlan.id,revision:oldPlan.revision,enabled:true,seconds:120};
  const calls=transport.calls;
  await request("/api/team/inspection",enable,"owner",409);
  await request("/api/team/sample",{id:older},"owner",409);
  assert.equal(transport.calls,calls);
  await request("/api/team/sample",{id:latest});
  app.store.change("live",s=>{
    const previous=s.resources.find(r=>r.id===older);
    previous.teamHost.enabled=true;
    previous.status="等待采集";
    previous.teamHost.lastRead=s.resources.find(r=>r.id===latest).teamHost.lastRead-1000;
  });
  reconcileHostRegistrations(app.store);
  reconcileHostRegistrations(app.store);
  const state=await plans();
  const hosts=app.store.load("live").resources.filter(r=>r.teamHost);
  assert.equal(hosts.find(r=>r.id===older).status,"已暂停");
  assert.deepEqual(hosts.filter(r=>r.teamHost.enabled).map(r=>r.id),[latest]);
  assert.equal(state.station.inspections.plans.find(p=>p.id===oldPlan.id).enabled,false);
  assert.equal(app.store.load("live").resources.filter(r=>r.name==="暂停重复的 SSH 采集登记").length,1);
  await request("/api/team/sample",{id:latest});
  const restored=app.store.load("live").resources.find(r=>r.id===latest);
  assert.equal(restored.teamHost.reads,3);
});

test("自建 SSH 巡检共享新读数、阈值、恢复与采集异常，保留原生计划的运行时间", async t => {
  const {app,request,host,transport}=await isolated(t);
  transport.reading={...fixtureReading,rootDiskUsedKiB:20};
  const id=await host("ops","系统盘测试主机");
  const plans=await Promise.all(["业务巡检","容量巡检"].map(name=>request("/api/team/inspection",{
    action:"create",project:"ops",target:"HOST-PLAN-"+id,name,seconds:30,requestId:randomUUID()
  })));
  const run=async()=>{
    const db=app.store.liveDatabase;
    for(const plan of plans){
      const saved=JSON.parse(db.prepare("SELECT payload FROM inspection_plan WHERE id=?").get(plan.id).payload);
      saved.next=Date.now()-100;
      db.prepare("UPDATE inspection_plan SET payload=? WHERE id=?").run(JSON.stringify(saved),plan.id);
    }
    const calls=transport.calls;
    await app.runInspections();
    assert.equal(transport.calls,calls+1);
    return request("/api/state?mode=live&view=tasks");
  };
  const initial=app.store.load("live").resources.find(r=>r.id===id);
  transport.reading={...fixtureReading,rootDiskUsedKiB:860};
  const high=await run();
  const row=app.store.load("live").resources.find(r=>r.id===id);
  assert.equal(row.sshSnapshot.samples.at(-1).disk,86);
  assert.equal(row.teamHost.reads,initial.teamHost.reads+1);
  assert.equal(row.teamHost.next,initial.teamHost.next);
  assert.equal(high.data.incidents.filter(a=>a.rule==="系统盘使用率" && a.status==="待接手").length,1);
  for(const plan of plans) assert.match(high.station.inspections.plans.find(p=>p.id===plan.id).last.detail,/系统盘 86.0%/);
  const due=Date.now()-1000;
  app.store.change("live",s=>{s.resources.find(r=>r.id===id).teamHost.next=due;});
  transport.reading={...fixtureReading,rootDiskUsedKiB:20};
  const low=await run();
  assert.equal(low.data.incidents.find(a=>a.rule==="系统盘使用率").status,"已恢复");
  const native=low.data.runs.filter(r=>r.inspectionPlan==="HOST-PLAN-"+id);
  assert.equal(native.length,1);
  assert.equal(native[0].planned,due);
  assert.ok(app.store.load("live").resources.find(r=>r.id===id).teamHost.next>due);
  transport.password="changed-at-source";
  const failed=await run();
  assert.equal(failed.data.incidents.find(a=>a.rule==="SSH 采集可用性").status,"待接手");
  assert.equal(failed.data.resources.find(r=>r.id===id).status,"待更新密码");
  for(const plan of plans)assert.equal(failed.station.inspections.plans.find(p=>p.id===plan.id).last.result,"失败");
});
