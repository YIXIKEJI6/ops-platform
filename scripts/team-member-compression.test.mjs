import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { buildTeamServer } from "../server/team-server.ts";
import { readWorkbenchSnapshot } from "../src/domain/member-snapshot.ts";

test("成员状态和 JS/CSS 按客户端编码协商传输，字节、鉴权和缓存语义保持一致", async t => {
  const base = mkdtempSync(join(tmpdir(), "yunxun-compression-"));
  const cwd = process.cwd();
  let app;
  t.after(async () => {
    if (app) {
      await new Promise(resolve => app.server.close(resolve));
      app.members.db.close();
      app.store.close();
    }
    process.chdir(cwd);
    rmSync(base, {recursive: true, force: true});
  });
  process.chdir(base);
  mkdirSync("out/_next/static/chunks", {recursive: true});
  const assets = {
    "fixture.js": ["application/javascript", Buffer.from("const record = '项目状态';\n".repeat(200))],
    "fixture.css": ["text/css", Buffer.from(".run { display: flex; }\n".repeat(200))],
    "047bwtz1xfpfq.js": ["application/javascript", Buffer.from("const name = 'hash';\n".repeat(100))],
    "turbopack-2u1d16houkiyo.js": ["application/javascript", Buffer.from("const data = [];\n".repeat(100))],
    "08y9fkggvc_3p.css": ["text/css", Buffer.from(".list { display: flex; }\n".repeat(100))],
    "fixture.woff2": ["font/woff2", Buffer.alloc(4096, 83)],
  };
  for (const [name, [, body]] of Object.entries(assets)) writeFileSync("out/_next/static/chunks/" + name, body);

  const probe = createServer();
  await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
  const {port} = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const origin = "http://127.0.0.1:" + port;
  const project = {id: "fixture", name: "隔离项目", owner: "值守人", backup: ""};
  const config = {operator: "值守人", projects: [project], contacts: {}, routes: [], keyMinutes: 10, urgentMinutes: 5};
  app = buildTeamServer({base, port, address: "127.0.0.1", hostname: "localhost", tlsDir: "", localTest: true, config});
  await new Promise(resolve => app.server.listen(port, "127.0.0.1", resolve));

  function getResponse(path, {method = "GET", headers = {}, body} = {}) {
    return new Promise((resolve, reject) => {
      const req = request(origin + path, {method, headers}, response => {
        const chunks = [];
        response.on("data", chunk => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => resolve({status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks)}));
      });
      req.on("error", reject);
      req.end(body);
    });
  }

  const login = "fixture-user";
  const password = "compression-test-only";
  await app.members.provision({login, password}, "local");
  app.store.change("live", workspace => {
    workspace.resources.push({id: "large-record", code: "large-record", name: "验收样本", module: "resources",
      group: "压缩隔离样本", project: project.id, owner: project.owner, fields: [["样本数据", "隔离项目资源".repeat(1024)]],
      status: "已记录", time: 1});
  });
  const endpoint = "/api/state?mode=live";
  const anonymous = await getResponse(endpoint, {headers: {"Accept-Encoding": "gzip"}});
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers["content-encoding"], undefined);
  assert.equal(anonymous.headers["cache-control"], "no-store");

  const session = await getResponse("/api/team/login", {
    method: "POST",
    headers: {Origin: origin, "X-Workbench": "local", "Content-Type": "application/json", "Accept-Encoding": "gzip"},
    body: JSON.stringify({login, password}),
  });
  assert.equal(session.status, 200);
  assert.equal(session.headers["content-encoding"], undefined);
  const cookie = session.headers["set-cookie"][0].split(";")[0];
  const plain = await getResponse(endpoint, {headers: {Cookie: cookie}});
  const compressed = await getResponse(endpoint, {headers: {Cookie: cookie, "Accept-Encoding": "br, gzip"}});
  for (const response of [plain, compressed]) {
    assert.equal(response.status, 200);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(response.headers.vary, "Accept-Encoding");
    assert.equal(Number(response.headers["content-length"]), response.body.length);
  }
  assert.equal(plain.headers["content-encoding"], undefined);
  assert.equal(compressed.headers["content-encoding"], "gzip");
  assert.ok(compressed.body.length < plain.body.length / 4);
  assert.deepEqual(gunzipSync(compressed.body), plain.body);
  assert.equal(JSON.parse(plain.body).data.resources[0].id, "large-record");

  const head = await getResponse(endpoint, {method: "HEAD", headers: {Cookie: cookie, "Accept-Encoding": "gzip"}});
  assert.equal(head.status, 200);
  assert.equal(head.headers["content-encoding"], "gzip");
  assert.equal(head.headers["content-length"], compressed.headers["content-length"]);
  assert.equal(head.body.length, 0);
  const search = await getResponse(endpoint + "&view=search", {headers: {Cookie: cookie, "Accept-Encoding": "gzip"}});
  assert.deepEqual(JSON.parse(search.body), {runs: [], resources: []});
  assert.equal(search.headers["content-encoding"], undefined);

  for (const [name, [type, body]] of Object.entries(assets)) {
    const url = "/_next/static/chunks/" + name;
    const response = await getResponse(url, {headers: {"Accept-Encoding": "*;q=0.5"}});
    assert.equal(response.status, 200);
    assert.equal(response.headers["content-type"], type);
    assert.equal(response.headers["cache-control"], name.startsWith("fixture.") ? "no-store" : "public, max-age=31536000, immutable");
    if (type === "font/woff2") {
      assert.equal(response.headers["content-encoding"], undefined);
      assert.deepEqual(response.body, body);
      continue;
    }
    assert.equal(response.headers.vary, "Accept-Encoding");
    assert.equal(response.headers["content-encoding"], "gzip");
    assert.deepEqual(gunzipSync(response.body), body);
    for (const coding of ["gzip;q=0, *;q=1", "GZIP;q=0.4, identity;q=1", "br"]) {
      const fallback = await getResponse(url, {headers: {"Accept-Encoding": coding}});
      assert.equal(fallback.headers["content-encoding"], undefined);
      assert.equal(fallback.headers.vary, "Accept-Encoding");
      assert.deepEqual(fallback.body, body);
    }
  }
});

test("显式压缩与分区刷新在网关不协商编码时保持会话、项目权限及查询边界", async t => {
  const {isolated}=await import("./fixtures/team-server.mjs");
  const account="3232323232323232";
  const {app,origin,request:api}=await isolated(t,async (_url,init)=>{
    if(init.headers["x-acs-action"]==="GetCallerIdentity")return Response.json({AccountId:account});
    return Response.json({Instances:{Instance:[]}});
  });
  app.store.change("live",state=>{
    for(let i=0;i<420;i++){
      const fields=Array.from({length:100},(_,n)=>["采样 "+n,
        JSON.stringify({at:1827600000000+i*60000+n*1000,host:"fixture-"+i,source:"SSH 历史容量记录",cpu:(i*43+n*17)%100,disk:(i+n)%100})]);
      state.resources.push({id:"fixture-"+i,code:"fixture-"+i,name:"隔离主机读数 "+i,project:"ops",module:"resources",group:"观测",owner:"值守人",
        status:"已观测",tone:"info",time:1,fields});
    }
  });
  const owner=app.members.startSession("owner"), peer=app.members.startSession("peer");
  const get=async(params,token=owner)=>{
    const response=await fetch(origin+"/api/state?"+new URLSearchParams({mode:"live",...params}),{
      headers:{"Accept-Encoding":"identity",Cookie:"yunxun_test="+token},redirect:"manual"
    });
    const body=Buffer.from(await response.arrayBuffer());
    assert.equal(response.headers.get("cache-control"),"no-store");
    assert.equal(response.headers.get("content-encoding"),null);
    const packed=response.headers.get("content-type")==="application/vnd.yunxun.snapshot+gzip";
    return {status:response.status,packed,bytes:body.length,data:JSON.parse(packed?gunzipSync(body).toString():body.toString())};
  };
  const transfer={transfer:"gzip-v1"}, keys=["resources","incidents","series","runs"];
  assert.equal((await get(transfer,"invalid")).status,401);
  const before=await get({}),first=await get(transfer);
  assert.equal(before.packed,false);
  assert.ok(first.packed && before.bytes>3_000_000 && first.bytes<before.bytes/4);
  assert.deepEqual(first.data.snapshot.data,before.data.data);
  const known=first.data.digests.join(".");
  const delta=await get({...transfer,known});
  assert.equal(delta.packed,true);
  assert.ok(delta.bytes<first.bytes/20);
  assert.deepEqual(delta.data.digests,first.data.digests);
  assert.ok(keys.every(key=>!(key in delta.data.snapshot.data)));
  const replacement={id:"SCH-transport",name:"传输样本",target:"fixture-0",project:"ops",planned:1,at:1,result:"成功",detail:"隔离回执"};
  app.store.change("live",state=>{state.runs.unshift(replacement);});
  const changed=await get({...transfer,known});
  assert.deepEqual(keys.filter(key=>key in changed.data.snapshot.data),["runs"]);
  assert.deepEqual(changed.data.snapshot.data.runs,[replacement]);
  t.diagnostic("隔离响应体字节：兼容 JSON "+before.bytes+"，首屏 gzip "+first.bytes+"，未变轮询 "+delta.bytes+"，新增 1 条回执 "+changed.bytes);

  const nativeFetch=globalThis.fetch;
  const transferred=[];
  try {
    globalThis.fetch=async (url,init)=>{
      const response=await nativeFetch(new URL(url,origin),{...init,headers:{Cookie:"yunxun_test="+owner,"Accept-Encoding":"identity"}});
      transferred.push(Number(response.headers.get("content-length")));
      return response;
    };
    const params=new URLSearchParams({mode:"live"}),signal=new AbortController().signal;
    const loaded=await readWorkbenchSnapshot(params,true,signal);
    const next=await readWorkbenchSnapshot(params,true,signal,loaded);
    assert.equal(next.snapshot.data.resources,loaded.snapshot.data.resources);
    assert.equal(next.snapshot.data.runs,loaded.snapshot.data.runs);
    assert.equal(next.snapshot.data.runs[0].id,replacement.id);
    assert.ok(transferred[1]<transferred[0]/20);
  } finally {globalThis.fetch=nativeFetch;}

  const search=await get({...transfer,known,view:"search",record:"SCH-transport",project:"ops"});
  assert.deepEqual(search.data,{runs:[replacement],resources:[]});
  assert.deepEqual((await get({...transfer,view:"search"})).data,{runs:[],resources:[]});
  for(const extra of [{view:"audit"},{view:"tasks",record:"SCH-transport"}]){
    const switched=await get({...transfer,known,...extra});
    assert.ok(keys.every(key=>key in switched.data.snapshot.data));
  }
  const other=await get({...transfer,known},peer);
  assert.ok(keys.every(key=>key in other.data.snapshot.data));
  const anotherSession=await get({...transfer,known},app.members.startSession("owner"));
  assert.ok(keys.every(key=>key in anotherSession.data.snapshot.data));
  await api("/api/team/sources",{name:"云账号",region:"cn-hangzhou",accessKeyId:"fixture",accessKeySecret:"isolated"}, "owner",201);
  const otherCloud=await get({...transfer,known,source:account});
  assert.equal(otherCloud.data.snapshot.station.sourceId,account);
  assert.ok(keys.every(key=>key in otherCloud.data.snapshot.data));
  assert.ok(!otherCloud.data.snapshot.data.resources.some(r=>r.id==="fixture-0"));
  app.store.change("live",state=>{state.resources.push({id:"deny",code:"deny",name:"禁止查看",project:"ops",module:"access",group:"有效授权",
    owner:"成员/owner",time:5,status:"已限制",fields:[],grant:{member:"成员/owner",target:"fixture-0",operation:"view",effect:"deny"}});});
  const restricted=await get({...transfer,known:changed.data.digests.join(".")});
  assert.ok(!restricted.data.snapshot.data.resources.some(row=>row.id==="fixture-0"));
  assert.deepEqual(restricted.data.snapshot.data.runs,[]);
  assert.equal((await get({...transfer,known:"d".repeat(176)})).status,400);
  assert.equal((await get({...transfer,known:"x.y.z"})).status,400);
  assert.equal((await get({...transfer,known,mode:"demo"})).status,400);
});
