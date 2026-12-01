import assert from "node:assert/strict";
import test from "node:test";
import { collectDiskSnapshots, readDiskSnapshots, storeDiskSnapshots } from "../server/cloud-snapshots.ts";
import { projectBackupSources } from "../server/backup-sources.ts";
import { emptyWorkspace } from "../src/domain/model.ts";

const region = "cn-shanghai", instance = "i-lab", disk = "d-lab";
const config = {accountId:"100000000001", routes:[], ecs:[{project:"p", region, instances:[instance], snapshotDisks:{[instance]:[disk]}}]};
const point = {SnapshotId:"s-good", SourceDiskId:disk, RegionId:region, Status:"accomplished", CreationTime:"2025-06-12T12:00:00Z"};
const attached = {DiskId:disk, InstanceId:instance, RegionId:region, Status:"In_use"};
function provider(respond, device = attached) {
  return async (url, {headers}) => {
    const u = new URL(url), params = u.searchParams;
    assert.equal(u.hostname, "ecs.cn-shanghai.aliyuncs.com");
    assert.equal(params.get("InstanceId"), instance);
    assert.equal(params.get("RegionId"), region);
    if (headers["x-acs-action"] === "DescribeDisks") {
      assert.deepEqual(JSON.parse(params.get("DiskIds")), [disk]);
      return Response.json({Disks:{Disk:[device]}});
    }
    assert.equal(headers["x-acs-action"], "DescribeSnapshots");
    assert.equal(params.get("DiskId"), disk);
    return respond(params.get("NextToken"));
  };
}
const page = (rows, next = "") => Response.json({Snapshots:{Snapshot:rows}, NextToken: next});

test("快照分页按已挂载的登记源盘读取，丢页、目标漂移和冲突状态均不产生恢复点", async () => {
  const read = (request) => readDiskSnapshots(region, instance, disk, request);
  const result = await read(provider((next) => next ? page([point]) : page([point, {...point, SnapshotId:"s-pending", Status:"progressing"}], "next")));
  assert.deepEqual([result.complete,result.pending,result.failed,result.latest.id], [1,1,0,"s-good"]);
  for (const req of [
    provider(() => {throw Error("unexpected snapshots");}, {...attached, InstanceId:"i-other"}),
    provider(() => page([{...point, SourceDiskId:"d-other"}])),
    provider(() => page([{...point, RegionId:"cn-beijing"}])),
    provider(() => page([point], "loop")),
    provider((n) => n ? page([{...point,Status:"failed"}]) : page([point], "n")),
    provider(() => page([{...point, CreationTime:"2099-01-01T00:00:00Z"}])),
  ]) await assert.rejects(read(req), /挂载关系|源盘|分页|变化/);
});

test("云快照权限失败保留上次完整读数，切换账号或撤回范围时不复用旧快照", async () => {
  const s=emptyWorkspace(), id="ecs/p/"+instance;
  s.resources.push({id, project:"p",code:instance,name:"测试机",group:"ECS 主机",module:"resources",fields:[]});
  const [first]=await collectDiskSnapshots(config,true,provider(()=>page([point])));
  storeDiskSnapshots(s,[first,first]);
  assert.equal(s.runs.length,1);
  const [failed]=await collectDiskSnapshots(config,true,provider(()=>new Response("",{status:403})));
  failed.value.attempted=first.value.attempted+1;
  storeDiskSnapshots(s,[failed]);
  const entry=s.resources[0].diskSnapshots[disk];
  assert.equal(entry.reading.latest.id,point.SnapshotId);
  assert.match(entry.issue,/403/);
  const project=(settings)=>{const copy=structuredClone(s);projectBackupSources(copy,settings);return JSON.stringify(copy.resources);};
  assert.match(project(config),/上次完整清单/);
  assert(!project({...config, accountId:"100000000002"}).includes("s-good"));
  assert(!project({...config, ecs:[]}).includes("s-good"));
  let called=0;
  const [unverified]=await collectDiskSnapshots(config,false,async()=>{called++;throw Error();});
  assert.equal(called,0); assert.match(unverified.value.issue,/身份/);
});
