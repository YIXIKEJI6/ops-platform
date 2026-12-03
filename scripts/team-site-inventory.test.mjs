import assert from "node:assert/strict";
import test from "node:test";
import { certificateRecordMatches } from "../src/domain/certificate-scope.ts";
import { emptyWorkspace } from "../src/domain/model.ts";
import { recordTeamInventory } from "../server/team-host-inventory.ts";
import { isolated } from "./fixtures/team-server.mjs";

const day = 86_400_000;
function site(domain, expires) {
  return {domain,source:"Nginx",ports:[443],certs:[{expires,fingerprint:"a".repeat(64)}]};
}

test("SSH 完整空站点清单只撤下本主机的观测，部分和失败清单保留此前观测", () => {
  const state=emptyWorkspace(), at=Date.now();
  const host={id:"host-1",project:"ops",code:"host-1",name:"采集主机",owner:"成员",fields:[]};
  const other={...host,id:"host-2",code:"host-2",fields:[]};
  const first=site("a.example.org",at+day), second=site("b.example.org",at+day);
  const accept=(owner,sites,time)=>recordTeamInventory(state,owner,{sites},time);
  const rows=id=>state.resources.filter(r=>r.module==="domains" && r.sshInventoryHost===id);
  accept(host,{state:"ok",data:[first,second]},at);
  accept(other,{state:"ok",data:[first]},at);
  const registration={module:"domains",group:"证书续期",project:"ops",id:"registered",code:first.domain};
  state.resources.push(registration);
  const firstIds=rows(host.id).map(r=>r.id).sort();
  assert.equal(firstIds.length,4);

  const partialAt=at+1000;
  accept(host,{state:"ok",data:[first],partial:true,issue:"docker-sites"},partialAt);
  assert.deepEqual(rows(host.id).map(r=>r.id).sort(),firstIds);
  assert.ok(rows(host.id).every(r=>r.time===(r.code===first.domain ? partialAt : at)));
  for (const failed of [
    {state:"unavailable",issue:"timeout"},
    {state:"ok",data:[],partial:true},
    {state:"not-found",partial:true,issue:"native-sites"},
    {state:"ok",data:[{domain:"invalid"}]},
  ]) {
    accept(host,failed,at+2000);
    assert.equal(host.sshInventory.sites,"unavailable");
    assert.deepEqual(rows(host.id).map(r=>r.id).sort(),firstIds);
  }
  for (const empty of [{state:"not-found"}, {state:"ok",data:[]}]) {
    accept(host,{state:"ok",data:[first]},at+3000);
    accept(host,empty,at+4000);
    assert.equal(host.sshInventory.sites,"not-found");
    assert.equal(rows(host.id).length,0);
    assert.equal(rows(other.id).length,2);
    assert.ok(state.resources.includes(registration));
  }
});

test("采集暂停后的成员台账根据当前日期筛选 SSH 证书，保留观测时间",async t=>{
  const {app,request,host}=await isolated(t);
  const id=await host("ops","受测主机");
  await request("/api/team/pause",{id});
  const now=Date.now(), sampledAt=now-40*day;
  app.store.change("live",workspace=>{
    const row=workspace.resources.find(r=>r.id===id);
    recordTeamInventory(workspace,row,{sites:{state:"ok",data:[
      site("expired.example.org",now-day),
      site("due.example.org",now+5*day),
      site("valid.example.org",now+60*day),
    ]}},sampledAt);
  });
  const resourceRows=state=>state.resources.filter(r=>r.sshInventoryHost===id && r.group==="证书续期");
  assert.deepEqual(resourceRows(app.store.load("live")).map(r=>r.status),["有效","有效","有效"]);
  const {data}=await request("/api/state?mode=live");
  const rows=resourceRows(data);
  for (const [status,tone,domain] of [
    ["已过期","bad","expired.example.org"],
    ["即将到期","warn","due.example.org"],
    ["有效","good","valid.example.org"],
  ]) {
    const matches=rows.filter(r=>certificateRecordMatches(r,{project:"ops",query:"",status}));
    assert.deepEqual(matches.map(r=>[r.code,r.tone,r.time]),[[domain,tone,sampledAt]]);
  }
});
