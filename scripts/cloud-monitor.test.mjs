import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyWorkspace } from "../src/domain/model.ts";
import { firstRoundSheet } from "../src/domain/access-checklist.ts";
import { readConfig } from "../server/config.ts";
import {
  collectCloudMetrics,
  storeCloudMetrics,
} from "../server/cloud-monitor.ts";
import { storeInventory } from "../server/aliyun.ts";
import { recordSshSnapshot } from "../server/import-ssh-snapshot.ts";

const project = { id: "test", name: "隔离核验", owner: "主责", backup: "后备" };
const accountId = "1234567890123456",
  instance = "i-test",
  region = "cn-hangzhou";
const config = {
  accountId,
  operator: "主责",
  contacts: { 主责: {}, 后备: {} },
  projects: [project],
  keyMinutes: 15,
  urgentMinutes: 5,
  ecs: [
    { project: project.id, region, instances: [instance], cloudMonitor: true },
  ],
  routes: [
    {
      project: project.id,
      target: instance,
      rule: "CPU 使用率",
      cloudMetric: "cpu",
      threshold: { key: 80, urgent: 95, direction: "above", unit: "%" },
    },
  ],
};
const batches = [
  {
    project: project.id,
    region,
    ids: [instance],
    observed: [
      { InstanceId: instance, Status: "Running" },
      { InstanceId: "i-outside", Status: "Running" },
    ],
  },
];

test("按项目导出的权限回填单只带可见主机及已知的资源标识", () => {
  const resource = {
    project: project.id,
    group: "ECS 主机",
    name: "测试主机",
    code: instance,
    fields: [
      ["地域", region],
      ["实例 ID", instance],
      ["私密备注", "excluded-note"],
    ],
  };
  const data = {
    projects: [project, { id: "other", name: "其他项目" }],
    resources: [
      resource,
      { ...resource, project: "other", name: "其他主机" },
      { ...resource, group: "项目服务", name: "其他服务" },
    ],
  };
  const sheet = firstRoundSheet(data, project.id, "当前阿里云监控账号");
  assert.ok(sheet.includes(instance) && sheet.includes(region));
  assert.match(sheet, /监控账号　当前阿里云监控账号/);
  assert.doesNotMatch(sheet, /其他主机|其他项目|其他服务|excluded-note/);
  assert.doesNotMatch(firstRoundSheet(data, "unknown"), /测试主机|其他主机/);
});

test("SSH 快照只入已登记实例，重读去重且保留云侧凭据", () => {
  const now = Date.now();
  const state = emptyWorkspace(now);
  const raw = {
    vendor: "Alibaba Cloud",
    system: "Linux",
    instanceId: instance,
    region,
    observedAt: now,
    vcpu: 2,
    memoryKiB: 3600000,
    rootDiskKiB: 40000000,
    uptimeSeconds: 7500,
    runningContainers: 0,
    samples: [{ at: now, cpu: 0, mem: 35, disk: 73 }],
  };
  assert.throws(
    () => recordSshSnapshot(state, config, "other", raw, now),
    /清单/,
  );
  assert.throws(
    () =>
      recordSshSnapshot(
        state,
        config,
        project.id,
        { ...raw, samples: [{ at: now, cpu: 105, mem: 0, disk: 0 }] },
        now,
      ),
    /样本/,
  );
  recordSshSnapshot(state, config, project.id, raw, now);
  recordSshSnapshot(state, config, project.id, raw, now);
  const row = state.resources.find(
    (r) => r.id === "ecs/" + project.id + "/" + instance,
  );
  assert.equal(state.runs.length, 1);
  assert.equal(row.status, "已取得主机快照");
  assert.equal(
    row.fields.some(([key]) => key === "最近成功读取"),
    false,
  );
  assert.equal(row.sshSnapshot.runningContainers, 0);
  storeInventory(state, config, batches, now + 1000);
  const next = {
    ...raw,
    observedAt: now + 2000,
    samples: [{ ...raw.samples[0], at: now + 2000 }],
  };
  recordSshSnapshot(state, config, project.id, next, now + 2000);
  assert.equal(row.status, "运行中");
  assert.equal(row.sshSnapshot.at, now + 2000);
  assert.equal(
    row.fields.find(([k]) => k === "最近成功读取")[1],
    new Date(now + 1000).toISOString(),
  );
});

test("云监控只读查询限定已核对实例；CPU 单独到达、重读、过期及恢复", async () => {
  const start = Math.floor(Date.now() / 60000) * 60000;
  const state = emptyWorkspace(start);
  state.projects = [project];
  storeInventory(state, config, batches, start);
  let minute = 0,
    cpu = 97,
    failMem = true,
    stale = false;
  const requests = [];
  const request = async (url, init) => {
    const parsed = new URL(url),
      q = parsed.searchParams,
      metric = q.get("MetricName");
    requests.push(metric);
    assert.equal(init.method, "POST");
    assert.equal(init.headers["x-acs-action"], "DescribeMetricList");
    assert.match(init.headers.authorization, /^ACS3-HMAC-SHA256/);
    assert.equal(parsed.host, "metrics.cn-hangzhou.aliyuncs.com");
    assert.equal(q.get("Namespace"), "acs_ecs_dashboard");
    assert.deepEqual(JSON.parse(q.get("Dimensions")), [
      { instanceId: instance },
    ]);
    if (failMem && metric === "memory_usedutilization")
      return new Response("", { status: 403 });
    const timestamp = start + (minute - (stale ? 9 : 0)) * 60000;
    const row = {
      timestamp,
      instanceId: instance,
      userId: accountId,
      Average: metric === "CPUUtilization" ? cpu : 0,
    };
    return Response.json({
      Success: true,
      Code: "200",
      Datapoints: JSON.stringify([
        row,
        { ...row, instanceId: "i-outside", Average: 1 },
        { ...row, userId: "999999999999", Average: 2 },
        { ...row, timestamp: timestamp + 3600000, Average: 4 },
        { ...row, Average: null },
      ]),
    });
  };
  const poll = async () => {
    const now = start + minute * 60000;
    storeCloudMetrics(
      state,
      config,
      await collectCloudMetrics(config, batches, now, request),
      now,
    );
  };
  await poll();
  assert.deepEqual(requests.sort(), [
    "CPUUtilization",
    "memory_usedutilization",
  ]);
  const host = state.resources.find((r) => r.code === instance);
  assert.deepEqual(host.cloudSamples, [{ at: start, cpu: 97 }]);
  assert.match(host.fields.find(([k]) => k === "内存使用率")[1], /403/);
  assert.equal(state.runs[0].result, "结果未知");
  assert.equal(state.incidents.length, 1);
  const incident = state.incidents[0];
  assert.equal(incident.level, "紧急");
  assert.equal(
    incident.observations[0].source,
    "阿里云云监控 · CPUUtilization",
  );
  await poll();
  assert.equal(incident.count, 1);
  assert.equal(host.cloudSamples.length, 1);
  minute = 1;
  cpu = 10;
  stale = true;
  await poll();
  assert.equal(incident.status, "待接手");
  minute = 2;
  stale = false;
  failMem = false;
  await poll();
  assert.equal(incident.status, "已恢复");
  assert.equal(state.runs[0].result, "成功");
  assert.deepEqual(host.cloudSamples.at(-1), {
    at: start + 120000,
    cpu: 10,
    mem: 0,
  });
  const calls = requests.length;
  for (const c of [
    { ...config, accountId: "" },
    { ...config, ecs: [{ ...config.ecs[0], cloudMonitor: false }] },
  ])
    assert.deepEqual(await collectCloudMetrics(c, batches, start, request), []);
  assert.deepEqual(
    await collectCloudMetrics(
      config,
      [{ ...batches[0], observed: undefined }],
      start,
      request,
    ),
    [],
  );
  assert.equal(requests.length, calls);
});

test("单台实例可单独只读接入，阈值必须绑定启用云监控的对象", () => {
  const dir = mkdtempSync(join(tmpdir(), "ops-monitor-config-")),
    path = join(dir, "integrations.json");
  const load = (c) => {
    writeFileSync(path, JSON.stringify(c));
    return readConfig(path);
  };
  try {
    assert.equal(load(config).routes[0].cloudMetric, "cpu");
    const inventory = {
      ...config,
      projects: [{ ...project, owner: "", backup: "" }],
      contacts: {},
      routes: [],
    };
    assert.equal(load(inventory).projects.length, 1);
    assert.throws(
      () => load({ ...inventory, routes: config.routes }),
      /值守人员/,
    );
    assert.throws(
      () =>
        load({ ...config, ecs: [{ ...config.ecs[0], cloudMonitor: false }] }),
      /云监控阈值/,
    );
    assert.throws(
      () =>
        load({
          ...config,
          routes: [{ ...config.routes[0], rule: "云侧欠费" }],
        }),
      /云监控阈值/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
