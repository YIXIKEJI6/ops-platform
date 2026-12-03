import assert from "node:assert/strict";
import { test } from "node:test";
import { allCertificateStatuses, certificateExpiryAt, certificateExpiryField, certificateRecordMatches } from "../src/domain/certificate-scope.ts";
import { another, owner, password, project, startFixture, windows } from "./fixtures/renewal-workflow.mjs";

test("证书展示读回北京时间的旧日期、标准日期与结构化到期时间",()=>{
  const at=Date.parse("2026-12-13T08:51:03.000Z");
  for (const date of ["2026/12/13 16:51:03","2026-12-13 16:51:03","2026-12-13T08:51:03.000Z",
    "2026-12-13T16:51:03+08:00","2026-12-13T03:51:03-0500"])
    assert.equal(certificateExpiryAt({fields:[[certificateExpiryField,date]]}),at);
  assert.equal(certificateExpiryAt({fields:[[certificateExpiryField,"2026-12-13T08:51Z"]]}),at-3000);
  assert.equal(certificateExpiryAt({fields:[[certificateExpiryField,"2026/2/3 08:16:08"]]}),Date.parse("2026-02-03T00:16:08Z"));
  assert.equal(certificateExpiryAt({certificateRenewal:{expiresAt:at},fields:[[certificateExpiryField,"待取得证书"]]}),at);
  for (const date of ["待取得证书","2026/2/31 08:16:08","2026-02-31T08:51:03Z",
    "2026-12-13T08:51:03","2026-12-13T16:51:03+08:61"])
    assert.equal(certificateExpiryAt({fields:[[certificateExpiryField,date]]}),undefined);
});

test("证书按项目与签发任务去重，自动、手动和批量只以各登记端口的新 TLS 握手判定生效", async t => {
  const hold=Promise.withResolvers(), reached=Promise.withResolvers();
  const fixture=await startFixture({beforeOperation:async input=>{
    if (input.resource === "manual" && input.operation === "issue") {reached.resolve();await hold.promise;}
  }});
  const {app,config,origin,requests,registration,bindings}=fixture;
  t.after(() => {hold.resolve();return fixture.stop();});
  const api=async (path,cookie,body)=>{
    const res=await fetch(origin+path,{method:body ? "POST" : "GET",
      headers:body ? {Cookie:cookie,Origin:origin,"X-Workbench":"local","Content-Type":"application/json"} : {Cookie:cookie},
      body:body ? JSON.stringify(body) : undefined});
    return {status:res.status,body:await res.json(),cookie:res.headers.get("set-cookie")?.split(";")[0]};
  };
  const login=async user=>{
    const r=await api("/api/team/login","",{login:user,password});
    assert.equal(r.status,200);
    return r.cookie;
  };
  const user=await login(owner), reader=await login("certificate-reader");
  const snapshot=async (cookie=user)=> (await api("/api/state?mode=live",cookie)).body;
  const getState=async()=> (await snapshot()).data.resources;
  const action=(cookie,op,extra)=>api("/api/action",cookie,{mode:"live",action:op,...extra});
  const find=(list,id)=>list.find(row=>row.id===registration(id));
  const ids=(...names)=>names.map(registration);
  const operations=id=>requests.filter(req=>req.id===id).map(req=>req.operation);
  const initial=await getState();

  for (const id of ["auto-due","auto-expired"]) {
    const renewal=find(initial,id).certificateRenewal.automatic;
    assert.equal(renewal.status,"已续签并生效");
    const run=(await snapshot()).data.runs.find(run=>run.id===renewal.runId);
    assert.equal(run.result,"成功");
    assert.equal(run.certificate.trigger,"automatic");
    assert.equal((await bindings(id))[0].verified,true);
    assert.equal(operations(id).filter(op=>op==="issue").length,1);
  }
  const healthy=find(initial,"healthy");
  assert.equal(healthy.certificateRenewal.state,"healthy");
  assert.equal(healthy.certificateRenewal.automatic.status,"无需续签");
  const entries=row=>row.fields.filter(([label])=>label.startsWith("入口 ")).map(([,value])=>value);
  assert.deepEqual(entries(healthy),["当前证书有效","当前证书有效"]);
  app.store.change("live",state=>{
    const copy=find(state.resources,"healthy");
    copy.fields=copy.fields.map(([label,value])=>[label,label.startsWith("入口 ")?"当前证书待更新":value]);
  });
  assert.deepEqual(entries(find(await getState(),"healthy")),["当前证书有效","当前证书有效"]);
  assert.deepEqual(entries(find(app.store.load("live").resources,"healthy")),["当前证书待更新","当前证书待更新"]);
  assert.deepEqual(operations("healthy"),["inspect"]);
  const manual=find(initial,"manual");
  assert.equal(manual.certificateRenewal.state,"due");
  assert.equal(manual.certificateRenewal.renewDays,10);
  const old=initial.find(row=>row.id==="old-manual-copy");
  assert.equal(old.status,"已过期");
  assert.equal(old.certificateRenewal.linkedRegistration,manual.id);
  assert.equal(old.certificateRenewal.canRenew,undefined);
  assert.match(old.certificateRenewal.server,/旧站点服务器.*192\.0\.2\.40/);
  const unrelated=initial.find(row=>row.id==="other-project-copy");
  assert.equal(unrelated.certificateRenewal.state,"unbound");
  assert.equal(unrelated.certificateRenewal.linkedRegistration,undefined);
  for (const domain of ["caixiao.renewal.test","maf.renewal.test"]) {
    const unbound=initial.find(row=>row.group==="证书续期" && row.code===domain);
    assert.equal(unbound.project,windows.id);
    assert.equal(unbound.status,"即将到期");
    assert.ok(certificateExpiryAt(unbound)>Date.now());
    assert.equal(unbound.certificateRenewal.state,"unbound");
    assert.equal(unbound.certificateRenewal.registration,undefined);
    assert.match(unbound.certificateRenewal.reason,/SSH 只读采集/);
    assert.match(unbound.certificateRenewal.server,/Windows 网关样例.*192\.0\.2\.45/);
    assert.equal((await action(user,"certificateRenewNow",{project:windows.id,id:unbound.id})).status,409);
    assert.equal((await action(reader,"certificateChannelCheck",{project:windows.id,id:unbound.id})).status,403);
    assert.equal((await action(user,"certificateBatchRenew",{project:windows.id,query:domain,status:"即将到期",ids:[unbound.id]})).status,403);
  }
  assert.ok(!JSON.stringify(initial).includes("workflow-fixture-local-adapter-only"));
  assert.equal(find(initial,"blocked").certificateRenewal.failureKind,"dns");

  assert.equal((await action(reader,"certificateRenewNow",{project:project.id,id:manual.id})).status,403);
  assert.equal((await action(user,"certificateRenewNow",{project:project.id,id:old.id})).status,403);
  assert.equal((await action(user,"certificateChannelCheck",{project:project.id,id:manual.id})).status,200);
  await app.renewCertificates();
  assert.ok(operations("manual").every(op=>op==="inspect"));
  assert.equal(find(await getState(),"manual").certificateRenewal.requested.status,"已核对登记入口");

  const previous=await bindings("manual");
  assert.equal(new Set(previous.map(b=>b.observed)).size,1);
  assert.equal((await action(user,"certificateRenewNow",{project:project.id,id:manual.id})).status,200);
  await reached.promise;
  const during=await snapshot(), active=find(during.data.resources,"manual").certificateRenewal.requested;
  assert.match(active.runId,/^SCH-/);
  assert.equal(during.data.runs.find(run=>run.id===active.runId).certificate.status,"检查中");
  assert.equal((await action(user,"certificateRenewNow",{project:project.id,id:manual.id})).status,409);
  hold.resolve();
  await app.renewCertificates();
  const current=await bindings("manual"), after=find(await getState(),"manual").certificateRenewal;
  assert.equal(after.requested.status,"已续签并生效");
  assert.equal(after.requested.runId,active.runId);
  assert.equal(after.requested.trigger,"manual");
  const actualRun=(await snapshot()).data.runs.find(run=>run.id===after.requested.runId);
  assert.equal(actualRun.result,"成功");
  assert.match(actualRun.detail,/执行 deploy.*全部当前入口/);
  assert.equal(actualRun.certificate.actor,project.owner);
  assert.equal(actualRun.certificate.trigger,"manual");
  assert.deepEqual(actualRun.certificate.steps.map(step=>[step.operation,step.result]),[["issue","成功"],["deploy","成功"],["deploy","成功"]]);
  assert.deepEqual(actualRun.certificate.endpoints.map(x=>x.fingerprint),after.endpoints.map(x=>x.fingerprint));
  assert.equal(after.endpoints.length,2);
  for (const endpoint of after.endpoints) {
    const live=current.find(b=>b.port===endpoint.port);
    assert.ok(live?.verified && endpoint.verified);
    assert.equal(live.observed,endpoint.fingerprint);
    assert.equal(live.expiresAt,endpoint.expiresAt);
    assert.notEqual(live.observed,previous[0].observed);
  }
  assert.equal(operations("manual").filter(op=>op==="issue").length,1);
  assert.equal(operations("manual").filter(op=>op==="deploy").length,2);
  assert.ok(requests.filter(req=>req.id==="manual").every(req=>req.renewDays===10));

  const scope={project:project.id,query:" batch ",status:allCertificateStatuses};
  const matching=initial.filter(row=>certificateRecordMatches(row,scope));
  assert.equal(matching.length,16);
  assert.deepEqual(matching.flatMap(row=>row.certificateRenewal.registration ?? []).sort(),ids("batch","batch-next").sort());
  const alternate=find(initial,"batch-next");
  assert.equal(alternate.name,"边缘签发轮换工作项");
  assert.ok(certificateRecordMatches(alternate,{...scope,query:"  BATCH-NEXT.RENEWAL.TEST  "}));
  const expired={...scope,status:"已过期"};
  assert.ok(certificateRecordMatches(find(initial,"batch"),expired));
  assert.ok(!certificateRecordMatches(alternate,expired));
  assert.equal((await action(user,"certificateBatchRenew",{...scope,project:another.id,ids:ids("batch")})).status,403);
  assert.equal((await action(user,"certificateBatchRenew",{...scope,project:"",ids:ids("batch","other")})).status,403);
  const outOfScope=await action(user,"certificateBatchRenew",{...expired,ids:ids("batch-next","blocked")});
  assert.equal(outOfScope.status,200);
  assert.ok(outOfScope.body.certificateBatch.items.every(item=>!item.queued && item.status==="已跳过"));
  assert.ok(operations("batch").every(op=>op==="inspect"));
  const payload={...expired,ids:ids("batch","batch","batch-next")};
  const submissions=await Promise.all([
    action(user,"certificateBatchRenew",payload),action(user,"certificateBatchRenew",payload),
  ]);
  for (const result of submissions) assert.equal(result.status,200);
  const posted=submissions.flatMap(x=>x.body.certificateBatch.items.filter(x=>x.queued));
  assert.deepEqual(posted.map(x=>x.registration),ids("batch"));
  await app.renewCertificates();
  const result=await getState();
  const verified=find(result,"batch").certificateRenewal.requested;
  assert.equal(verified.status,"已续签并生效");
  assert.ok(!certificateRecordMatches(find(result,"batch"),expired));
  assert.ok(operations("batch-next").every(op=>op==="inspect"));
  const saved=async()=>(await snapshot()).station.recentCertificateBatches.find(batch=>batch.id===verified.batchId);
  assert.deepEqual((await saved()).filter,{...expired,query:"batch"});
  assert.equal((await saved()).items[0].result.runId,verified.runId);
  const batchRun=(await snapshot()).data.runs.find(run=>run.id===verified.runId);
  assert.equal(batchRun.result,"成功");
  assert.match(batchRun.detail,/执行 deploy.*全部当前入口/);
  assert.equal(batchRun.certificate.trigger,"batch");
  assert.match(batchRun.id,/^SCH-/);
  assert.equal(batchRun.certificate.endpoints[0].fingerprint,(await bindings("batch"))[0].observed);
  assert.equal((await snapshot(reader)).station.recentCertificateBatches,undefined);
  assert.equal((await action(user,"certificateChannelCheck",{project:project.id,id:registration("batch")})).status,200);
  await app.renewCertificates();
  assert.notEqual(find(await getState(),"batch").certificateRenewal.requested.batchId,verified.batchId);
  assert.equal((await saved()).items[0].result.status,"已续签并生效");

  const remaining=await action(user,"certificateBatchRenew",{...scope,query:"",ids:ids("batch-next","blocked","healthy")});
  assert.equal(remaining.status,200);
  await app.renewCertificates();
  const latest=await getState();
  const failure=find(latest,"blocked").certificateRenewal.requested;
  const next=find(latest,"batch-next").certificateRenewal.requested;
  assert.equal(failure.status,"等待签发条件");
  assert.equal(next.status,"已续签并生效");
  assert.equal(next.batchId,failure.batchId);
  assert.equal((await snapshot()).station.recentCertificateBatches[0].items.find(item=>item.domain==="healthy.renewal.test").status,"无需续签");
  assert.match(failure.detail,/没有可用于 HTTP-01/);
  assert.equal(operations("batch").filter(op=>op==="issue").length,1);
  assert.ok(operations("blocked").every(op=>op==="inspect"));
  assert.ok(operations("other").every(op=>op==="inspect"));
  assert.equal((await bindings("batch"))[0].verified,true);
  assert.equal((await bindings("blocked"))[0].verified,false);
  assert.equal(find(latest,"blocked").certificateRenewal.failureKind,"dns");
  assert.equal((await action(reader,"certificateRenewNow",{project:project.id,id:registration("blocked")})).status,403);
  fixture.restoreDomainValidation("blocked");
  assert.equal((await action(user,"certificateRenewNow",{project:project.id,id:registration("blocked")})).status,200);
  await app.renewCertificates();
  const recovered=find(await getState(),"blocked").certificateRenewal;
  assert.equal(recovered.requested.status,"已续签并生效");
  assert.equal(recovered.failureKind,undefined);
  assert.equal(operations("blocked").filter(op=>op==="issue").length,1);

  for (const [id,status,result,stages] of [
    ["issue-fails","失败待重试","失败",["issue"]],
    ["partial","部分生效","异常",["issue","deploy"]],
  ]) {
    assert.equal((await action(user,"certificateRenewNow",{project:project.id,id:registration(id)})).status,200);
    await app.renewCertificates();
    const current=await snapshot(), outcome=find(current.data.resources,id).certificateRenewal.requested;
    assert.equal(outcome.status,status);
    const run=current.data.runs.find(run=>run.id===outcome.runId);
    assert.equal(run.result,result);
    assert.equal(run.certificate.status,status);
    assert.deepEqual(run.certificate.steps.map(step=>step.operation),stages);
    if (id==="partial") assert.equal(run.certificate.endpoints.filter(endpoint=>endpoint.verified).length,1);
  }
  assert.equal((await action(user,"certificateRenewNow",{project:project.id,id:registration("uncertain")})).status,200);
  await app.renewCertificates();
  const waiting=await snapshot();
  const waitingOutcome=find(waiting.data.resources,"uncertain").certificateRenewal.requested;
  assert.equal(waitingOutcome.status,"结果待核对");
  assert.equal(waiting.data.runs.find(run=>run.id===waitingOutcome.runId).result,"结果未知");
  app.store.change("live",state=>{
    const task=state.executing.find(task=>task.lock===registration("uncertain"));
    assert.ok(task);
    task.started-=161000;
    state.operationClocks[JSON.stringify([project.id,"job","uncertain",""])].next=Date.now();
  });
  await app.renewCertificates();
  const reconciled=await snapshot(), reconciledOutcome=find(reconciled.data.resources,"uncertain").certificateRenewal.requested;
  assert.equal(reconciledOutcome.runId,waitingOutcome.runId);
  assert.equal(reconciledOutcome.status,"已续签并生效");
  assert.equal(operations("uncertain").filter(op=>op==="issue").length,1);
  assert.deepEqual(reconciled.data.runs.find(run=>run.id===waitingOutcome.runId).certificate.steps.map(step=>[step.operation,step.result]),
    [["issue","结果未知"],["issue","成功"],["deploy","成功"]]);

  config.jobs.push({...config.jobs.find(job=>job.id==="blocked"),id:"duplicate",project:another.id});
  const conflicting=await getState();
  assert.equal(find(conflicting,"blocked").certificateRenewal.state,"unavailable");
  assert.match(find(conflicting,"blocked").certificateRenewal.reason,/重复登记/);
  assert.equal((await action(user,"certificateRenewNow",{project:project.id,id:registration("blocked")})).status,409);
});
