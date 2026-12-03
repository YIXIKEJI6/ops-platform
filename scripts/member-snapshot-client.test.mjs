import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { emptyWorkspace } from "../src/domain/model.ts";
import { mergeMemberSnapshot, readMemberSearch, readWorkbenchSnapshot, SnapshotHttpError } from "../src/domain/member-snapshot.ts";

const signatures = ["a","b","c","d"].map(letter=>letter.repeat(43));
const params = new URLSearchParams({mode:"live",source:"station"});
const signal = new AbortController().signal;
const packed = value => new Response(gzipSync(JSON.stringify(value)),{
  headers:{"Content-Type":"application/vnd.yunxun.snapshot+gzip"},
});
function full() {
  const data = emptyWorkspace();
  data.resources.push({id:"image",fields:[["镜像大小","1 GiB"]]});
  return {mode:"live",station:{operator:"成员",sourceId:"station"},data};
}
function delta(data, digests = signatures) {
  return {digests,snapshot:{mode:"live",station:{operator:"成员",sourceId:"station"},data}};
}

test("成员端解压中文快照，复用匹配的四段数据并接受变为空清单的区块",async t=>{
  const snapshot = full(), scope = params.toString();
  const first = mergeMemberSnapshot({snapshot,digests:signatures},scope);
  assert.equal(snapshot.data.resources[0].fields[0][1],"1 GiB");
  assert.equal(first.snapshot.data.resources[0].fields[0][1],"1.07 GB");
  const changed = [...signatures]; changed[1] = "x".repeat(43);
  const oldProject = {id:"old",name:"不再可见"};
  first.snapshot.data.projects = [oldProject];
  first.snapshot.data.incidents = [{id:"旧单"}];
  t.mock.method(globalThis,"fetch",async (url, options)=>{
    const query = new URL(url,"http://localhost").searchParams;
    assert.equal(query.get("transfer"),"gzip-v1");
    assert.equal(query.get("known"),signatures.join("."));
    assert.equal(options.cache,"no-store");
    return packed(delta({projects:[],incidents:[],updated:22},changed));
  });
  const next = await readWorkbenchSnapshot(params,true,signal,first);
  assert.equal(next.snapshot.data.resources,first.snapshot.data.resources);
  assert.equal(next.snapshot.data.series,first.snapshot.data.series);
  assert.equal(next.snapshot.data.runs,first.snapshot.data.runs);
  assert.deepEqual(next.snapshot.data.incidents,[]);
  assert.deepEqual(next.snapshot.data.projects,[]);
  assert.equal(next.snapshot.data.updated,22);
  assert.equal(next.snapshot.station.operator,"成员");
  assert.deepEqual(next.digests,changed);
});

test("主快照作用域或摘要不匹配时拒绝复用，遇到损坏或无法合并的响应只重取完整 JSON",async t=>{
  const baseline=mergeMemberSnapshot({snapshot:full(),digests:signatures},params.toString());
  assert.throws(()=>mergeMemberSnapshot(delta({}),"另一个视图",baseline),/缺少/);
  assert.throws(()=>mergeMemberSnapshot(delta({},["x".repeat(43),...signatures.slice(1)]),params.toString(),baseline),/缺少/);
  const other = new URLSearchParams({mode:"live",view:"tasks",record:"另一条",source:"station"});
  const requests=[];
  t.mock.method(globalThis,"fetch",async url=>{
    const query = new URL(url,"http://localhost").searchParams;
    requests.push(query.get("transfer"));
    assert.equal(query.get("known"),null);
    return query.has("transfer") ? packed(delta({})) : Response.json(full());
  });
  const result=await readWorkbenchSnapshot(other,true,signal,baseline);
  assert.deepEqual(requests,["gzip-v1",null]);
  assert.equal(result.scope,other.toString());
  assert.equal(result.digests,undefined);
});

test("旧成员后端和不支持解压的浏览器继续使用完整 JSON，搜索传输不携带快照摘要",async t=>{
  const urls=[];
  t.mock.method(globalThis,"fetch",async url=>{
    const query=new URL(url,"http://localhost").searchParams;
    urls.push(query);
    if (query.get("view")==="search") return packed({resources:[],runs:[{id:"指定编号"}]});
    return Response.json(full());
  });
  const legacy=await readWorkbenchSnapshot(params,true,signal);
  assert.equal(legacy.digests,undefined);
  assert.equal(urls[0].get("transfer"),"gzip-v1");
  const search=await readMemberSearch(new URLSearchParams({view:"search",record:"编号"}),signal);
  assert.equal(search.runs[0].id,"指定编号");
  assert.equal(urls[1].get("transfer"),"gzip-v1");
  assert.equal(urls[1].has("known"),false);
  t.mock.property(globalThis,"DecompressionStream",undefined);
  assert.equal((await readWorkbenchSnapshot(params,true,signal)).snapshot.station.operator,"成员");
  assert.equal(urls[2].has("transfer"),false);
  assert.equal(urls.length,3);
});

test("登录失效或权限被撤销后拒绝返回缓存，也不会重试旧协议",async t=>{
  let status=401, requests=0;
  t.mock.method(globalThis,"fetch",async ()=>{ requests++;return new Response(null,{status}); });
  const cached=mergeMemberSnapshot({snapshot:full(),digests:signatures},params.toString());
  for (status of [401,403]) {
    await assert.rejects(readWorkbenchSnapshot(params,true,signal,cached),e=>e instanceof SnapshotHttpError && e.status===status);
    await assert.rejects(readMemberSearch(new URLSearchParams({view:"search"}),signal),e=>e instanceof SnapshotHttpError && e.status===status);
  }
  assert.equal(requests,4);
});
