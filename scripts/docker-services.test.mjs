import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { recordService } from "../server/collector.ts";
import { visibleData } from "../server/access.ts";
import { readConfig } from "../server/config.ts";
import {
  storeDockerServices,
  projectDockerServices,
} from "../server/docker-services.ts";
import { incidentGuide } from "../server/incident-guide.ts";
import { observe } from "../server/rules.ts";
import { validateDocker } from "../server/ssh-docker-inventory.ts";
import { emptyWorkspace } from "../src/domain/model.ts";
import { serviceCoverage } from "../src/domain/verification-evidence.ts";

const project = {
  id: "lab",
  name: "隔离测试",
  owner: "值守员",
  personal: true,
};
const monitor = {
  project: "lab",
  instanceId: "i-lab",
  seconds: 120,
  host: "127.0.0.1",
  port: 22,
  user: "observer",
  knownHostsFile: "/test/known_hosts",
};
const route = (service, minRunning = 1) => ({
  project: "lab",
  target: service,
  rule: "容器服务健康",
  dockerHealth: {
    instanceId: monitor.instanceId,
    composeProject: "platform",
    service,
    minRunning,
    level: "关键",
  },
});
const config = {
  operator: project.owner,
  projects: [project],
  contacts: { 值守员: {} },
  keyMinutes: 5,
  urgentMinutes: 1,
  ecs: [
    { project: "lab", region: "cn-shanghai", instances: [monitor.instanceId] },
  ],
  sshMonitors: [monitor],
  routes: [route("api"), route("worker")],
};
const image = "sha256:" + "a".repeat(64);
const container = (hex, service, health, overrides = {}) => ({
  id: hex.repeat(64),
  state: "running",
  name: service + "-" + hex,
  imageId: image,
  imageRef: "test:v1",
  compose: { project: "platform", service, oneoff: false },
  health,
  ...overrides,
});
const checked = (at, ok = true) => ({
  status: ok ? "healthy" : "unhealthy",
  exitCode: ok ? 0 : 1,
  checkedAt: at,
  intervalSeconds: 20,
  timeoutSeconds: 10,
  endpoint: "http://127.0.0.1:4000/health/ready",
});
const receipt = (at, containers) => ({
  at,
  engine: "test",
  healthVersion: 1,
  images: [{ id: image, tags: ["test:v1"], size: 1024 }],
  containers,
});
const sample = (s, c, at, containers) =>
  storeDockerServices(
    s,
    c,
    project,
    monitor,
    containers ? receipt(at, containers) : undefined,
    at,
    at,
  );
const service = (s, name) =>
  s.resources.find((r) => r.group === "项目服务" && r.code === name);
const pendingProbe = (s, t) =>
  observe(
    s,
    "live",
    project,
    {
      project: project.id,
      target: "site",
      rule: "入口可用性",
      title: "入口证书失效",
      level: "关键",
      observedAt: t,
      status: "异常",
      detail: "TLS 校验失败",
      source: "入口探针",
      eventId: "p",
    },
    { key: 5, urgent: 1 },
    t,
  ).id;

test("备份来源按已登记服务和主机权限显示挂载，失联后的旧读数保留时间", () => {
  const t = Date.now(), r = route("db");
  r.dockerHealth.dataDirectory = "/data";
  const c = {...config, routes: [r]}, s = emptyWorkspace(t);
  s.resources.push({
    id: "ecs/lab/i-lab", project: "lab", group: "ECS 主机", module: "resources", name: "测试机", code: "i-lab",
    fields: [], sshSnapshot: {at: t, rootDiskKiB: 1048576},
    dockerInventory: {at: t}, sshMonitor: {status: "采集中", seconds: 120, lastRead: t},
  });
  const mount = {directory: "/data", kind: "volume", writable: true, device: "/dev/vdb", diskId: "d-" + "a".repeat(20)};
  sample(s, c, t, [container("a", "db", checked(t), {dataMount: {...mount, source: "private-host-path"}})]);
  const snapshot = (cfg) => { const copy = structuredClone(s); visibleData(copy, cfg); return copy; };
  const visible = snapshot(c), source = visible.resources.find((v) => v.backupSource === "docker");
  assert.equal(source.status, "已定位数据目录");
  assert.equal(new Map(source.fields).get("恢复点"), "待核实");
  assert.equal(new Map(source.fields).get("已识别磁盘 ID"), mount.diskId);
  assert(!source.execution && !source.action && !JSON.stringify(visible).includes("private-host-path"));
  for (const allowed of ["db", "i-lab"]) {
    const limited = snapshot({...c, operator: "reader",
      roleGrants: [{member: "reader", project: "lab", target: allowed, operation: "view"}]});
    assert(!limited.resources.some((v) => v.backupSource === "docker"));
    assert(!JSON.stringify(limited).includes(mount.diskId));
  }
  s.resources.find((v) => v.sshMonitor).sshMonitor.status = "采集中断";
  const stale = snapshot(c).resources.find((v) => v.backupSource === "docker");
  assert.equal(stale.status, "历史挂载 · 待复核");
  assert.equal(stale.time, t);
});

test("登记范围、无自检、一次性容器和公网入口独立计数", () => {
  const t = Date.now(),
    s = emptyWorkspace(t);
  const publicId = pendingProbe(s, t - 100);
  const rows = [
    container("a", "api", checked(t - 10)),
    container("b", "worker", { status: "none" }),
    container("c", "api", checked(t - 8, false), {
      compose: { project: "other", service: "api", oneoff: false },
    }),
    container("d", "api", checked(t - 8, false), {
      compose: { project: "platform", service: "api", oneoff: true },
    }),
    container("e", "setup", { status: "inactive" }, { state: "exited" }),
  ];
  sample(s, config, t, rows);
  assert.equal(service(s, "api").status, "正常");
  assert.match(
    Object.fromEntries(service(s, "api").fields)["容器内自检入口"],
    /health\/ready$/,
  );
  assert.equal(service(s, "worker").status, "无数据");
  assert.match(
    Object.fromEntries(service(s, "worker").fields)["观测依据"],
    /未配置自检/,
  );
  assert.equal(s.resources.filter((r) => r.group === "项目服务").length, 2);
  assert.deepEqual(
    s.incidents.map((a) => [a.id, a.status]),
    [[publicId, "待接手"]],
  );
  const count = s.runs.length;
  sample(s, config, t, rows);
  assert.equal(s.runs.length, count);
  assert.equal(
    serviceCoverage([
      service(s, "api"),
      service(s, "worker"),
      { status: "未运行", time: 0 },
    ]).pending,
    2,
  );
});

test("丢失副本触发告警，跨副本、旧退出码、半次盘点和来源不符都不能关闭", () => {
  const t = Date.now(),
    s = emptyWorkspace(t);
  const c = { ...config, routes: [route("api", 2)] };
  const first = pendingProbe(s, t - 100);
  const api = (hex, at, ok = true) => container(hex, "api", checked(at, ok));
  sample(s, c, t, [api("a", t - 10)]);
  const a = s.incidents.find((v) => v.target === "api");
  assert.equal(a.notices.length, 1);
  assert.match(incidentGuide(a, c, s.resources).headline, /副本不足/);
  sample(s, c, t + 10, [api("a", t - 10), api("b", t + 8)]);
  assert.equal(service(s, "api").status, "无数据");
  sample(s, c, t + 20, undefined);
  assert.equal(a.status, "待接手");
  sample(s, c, t + 30, [
    api("a", t + 24),
    container("b", "api", { ...checked(t + 26), exitCode: 1 }),
  ]);
  assert.equal(service(s, "api").status, "无数据");
  sample(s, c, t + 40, [api("a", t - 60000), api("b", t + 38)]);
  assert.equal(service(s, "api").status, "无数据");
  sample(s, c, t + 50, [api("a", t + 45, false), api("b", t + 46)]);
  assert.match(incidentGuide(a, c, s.resources).cause, /退出码 1/);
  assert.equal(a.notices.length, 1);
  sample(s, c, t + 60, [api("a", t + 45, false), api("b", t + 57)]);
  assert.equal(a.last, t + 45);
  sample(s, c, t + 80, [api("a", t + 70), api("b", t + 75)]);
  assert.equal(a.status, "已恢复");
  assert.equal(a.observations.at(-1).at, t + 70);
  assert.equal(s.incidents.find((i) => i.id === first).status, "待接手");
});

test("轮询中断、停用接入及旧版主机回执保留实际最后一次检查", () => {
  const t = Date.now(),
    s = emptyWorkspace(t);
  const c = { ...config, routes: [route("api")] };
  sample(s, c, t, [container("a", "api", checked(t - 10))]);
  s.resources.push({ id: "ecs/lab/i-lab", sshMonitor: { status: "采集中" } });
  const view = (cfg, at) => {
    const v = structuredClone(s);
    projectDockerServices(v, cfg, at);
    return service(v, "api");
  };
  assert.equal(view(c, t + 1000).status, "正常");
  assert.equal(view(c, t + 166000).status, "无数据");
  assert.equal(view({ ...c, routes: [] }, t + 10).status, "未接入");
  const old = receipt(t + 120000, [container("a", "api", checked(t - 10))]);
  delete old.healthVersion;
  storeDockerServices(s, c, project, monitor, old, t + 120000, t + 120000);
  assert.equal(service(s, "api").status, "无数据");
  assert.equal(service(s, "api").dockerService.checkedAt, t - 10);
  assert.equal(s.incidents.length, 0);
});

test("固定采集器与入口探针拥有各自的恢复判定，拒绝交叉来源和重复声明", () => {
  const t = Date.now(),
    s = emptyWorkspace(t);
  const generic = {
    project: "lab",
    target: "api",
    name: "api",
    rule: "容器服务健康",
    status: "正常",
    detail: "外部文字",
    observedAt: t,
  };
  assert.throws(() => recordService(s, config, generic, t), /登记主机/);
  const probe = {
    project: "lab",
    target: "site",
    rule: "服务可用性",
    level: "关键",
    seconds: 60,
    url: "http://127.0.0.1/health",
  };
  const c = {
    ...config,
    probes: [probe],
    routes: [
      ...config.routes,
      { project: "lab", target: "site", rule: probe.rule },
    ],
  };
  assert.throws(
    () =>
      recordService(s, c, { ...generic, target: "site", rule: probe.rule }, t),
    /已登记的探针/,
  );
  const dir = mkdtempSync(join(tmpdir(), "yx-docker-rules-")),
    file = join(dir, "rules.json");
  const load = (cfg) => {
    writeFileSync(file, JSON.stringify(cfg));
    return readConfig(file);
  };
  try {
    assert.equal(load(config).routes.length, 2);
    for (const cfg of [
      { ...config, routes: [route("api", 0)] },
      {
        ...config,
        routes: [route("api"), { ...route("api"), target: "alias" }],
      },
      { ...config, probes: [{ ...probe, target: "api" }] },
      { ...config, sshMonitors: [] },
    ])
      assert.throws(() => load(cfg), /容器自检/);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
  for (const endpoint of [
    "http://outside.test/ready",
    "http://localhost/ready?token=test",
    "http://localhost/other",
  ]) {
    const d = receipt(t, [container("a", "api", { ...checked(t), endpoint })]);
    assert.throws(() => validateDocker(d, t, 1, "Linux", "6"), /容器与镜像/);
  }
});

test("远端采样程序只导出自检结果与已声明的本地健康路径", () => {
  const proc = spawnSync(
    "python3",
    [
      "-B",
      "-c",
      String.raw`
import json,runpy,time
s=runpy.run_path('scripts/sample_docker_host.py')
assert s['check_time']('2026-01-20T12:00:00.123456789+08:00')==s['check_time']('2026-01-20T04:00:00.123Z')
for cmd in ('http://example.test/health','http://user:test@localhost/health','http://localhost/health?token=test','http://localhost/private'):
    assert s['declared_health_url'](['CMD-SHELL',cmd]) is None
sample=s['container_evidence']
c={'Id':'c'*64,'State':'running','Labels':{'com.docker.compose.project':'test','com.docker.compose.service':'api','other':'PRIVATE_FIXTURE'}}
cfg={'Env':['PRIVATE_FIXTURE'],'Healthcheck':{'Test':['CMD-SHELL','use PRIVATE_FIXTURE http://localhost/health/ready']}}
event={'Status':'healthy','Log':[{'Output':'PRIVATE_FIXTURE','ExitCode':0,'End':'2026-01-20T12:00:00.123Z'}]}
sample.__globals__['docker_read']=lambda path:{'Id':c['Id'],'State':{'Status':'running','Health':event},'Config':cfg}
result=sample(c,time.monotonic()+3)
assert 'PRIVATE_FIXTURE' not in json.dumps(result) and result['health']['exitCode']==0
assert result['health']['endpoint']=='http://localhost/health/ready'
mount={'Destination':'/data','Source':'/PRIVATE_FIXTURE','Type':'volume','RW':True}
info={'Id':c['Id'],'State':{'Status':'running','Health':event},'Config':cfg,'Mounts':[mount]}
sample.__globals__['docker_read']=lambda path:info
assert 'dataMount' not in sample(c,time.monotonic()+3)
result=sample(c,time.monotonic()+3,{('test','api'):('/data',False)})
assert result['dataMount']=={'directory':'/data','kind':'volume','writable':True} and 'PRIVATE_FIXTURE' not in json.dumps(result)
assert 'dataMount' not in sample(c,time.monotonic()+3,{('test','api'):('/database',False)})
import tempfile,os
with tempfile.TemporaryDirectory() as tmp:
    os.mkdir(os.path.join(tmp,'instance'))
    mount['Source']=tmp
    cfg['Env']=['PASSWORD=PRIVATE_FIXTURE','PGDATA=/data/instance']
    got=sample(c,time.monotonic()+3,{('test','api'):('/data',True)})
    assert got['dataMount']['directory']=='/data/instance' and 'PRIVATE_FIXTURE' not in json.dumps(got)
    for bad in ('/other/location','/data/does-not-exist','/data/../outside'):
        cfg['Env']=['PGDATA='+bad]
        assert 'dataMount' not in sample(c,time.monotonic()+3,{('test','api'):('/data',True)})
assert s['data_mount']([mount,{'Destination':'/data/db','Type':'tmpfs','RW':True}],'/data/db')['kind']=='tmpfs'
def fail(path): raise OSError('PRIVATE_FIXTURE')
sample.__globals__['docker_read']=fail
assert sample(c,time.monotonic()+3)['health']=={'status':'unknown'}
`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(proc.status, 0, proc.stderr);
});
