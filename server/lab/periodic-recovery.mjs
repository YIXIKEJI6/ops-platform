import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { openStore } from "../db.ts";
import { listen, close } from "./fixtures.mjs";
import { workstation, waitFor } from "./governance.mjs";

const period = 60000;
const name = {
  host: "Docker 镜像发现",
  api: "项目服务巡检",
  cert: "证书续期巡检",
  data: "数据备份巡检",
  unknown: "原写入结果待核对",
};
const prev = (target, past) => ({
  id: "LEGACY-" + target,
  project: "p",
  target,
  name: name[target],
  planned: past,
  at: past,
  result: target === "unknown" ? "结果未知" : "成功",
  detail:
    target === "cert"
      ? "此前证书签发已完成"
      : target === "data"
        ? "此前备份成功"
        : target === "unknown"
          ? "原执行器无最终回执"
          : "原计划已完成",
});
const proof = (detail, fields) => ({
  detail,
  evidence: Object.entries(fields).map(([label, value]) => ({
    label,
    value: String(value),
  })),
});
export async function verifyPeriodicRecovery(preview) {
  const dir = await mkdtemp(join(tmpdir(), "yx-periodic-")),
    db = openStore(join(dir, "workbench.sqlite")),
    services = [];
  const token = randomBytes(32).toString("hex"),
    calls = new Map(),
    writes = [];
  const count = (k) => calls.get(k) ?? 0;
  let release,
    gate = new Promise((r) => {
      release = r;
    });
  const http = createServer(async (req, res) => {
    const ok = (data) =>
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(data));
    if (req.method === "GET" && req.url === "/service") {
      calls.set("api", count("api") + 1);
      res.writeHead(503).end("down");
      return;
    }
    if (req.headers.authorization !== "Bearer " + token) {
      res.writeHead(403).end();
      return;
    }
    const chunks = [];
    for await (const buf of req) chunks.push(buf);
    const b = JSON.parse(Buffer.concat(chunks).toString());
    if (b.operation !== "inspect") {
      writes.push(b.operation + "/" + b.resource);
      ok({ accepted: true, attemptId: b.attemptId });
      return;
    }
    calls.set(b.resource, count(b.resource) + 1);
    if (b.resource === "host") await gate;
    const stamp = Date.now(),
      facts =
        b.resource === "host"
          ? { items: [] }
          : b.resource === "cert"
            ? {
                expiresAt: stamp + 4 * 86400000,
                issueSafe: true,
                bindings: [{ id: "api", observed: "b".repeat(64) }],
              }
            : { affectedProjects: ["p"], pointAt: stamp - 2 * 86400000, faultAt: 0 };
    ok({
      project: "p",
      resource: b.resource,
      complete: true,
      observedAt: stamp,
      ...facts,
    });
  });
  const start = async (c, clock) => {
    const w = await workstation(dir, c, "管理员", token, clock);
    services.push(w);
    return w;
  };
  try {
    const endpoint = "http://127.0.0.1:" + (await listen(http)),
      adapter = {
        endpoint: endpoint + "/adapter",
        tokenEnv: "OPS_ADAPTER_GOV",
      };
    const basic = {
      id: "host",
      project: "p",
      ...adapter,
      minutes: 1,
      retainMinutes: 1,
    };
    const c = {
      keyMinutes: 15,
      urgentMinutes: 5,
      administrators: ["管理员"],
      contacts: { 管理员: {}, 主责: {}, 后备: {} },
      projects: [
        { id: "p", name: "调度恢复验收", owner: "主责", backup: "后备" },
      ],
      routes: [{ project: "p", target: "api", rule: "服务可用性" }],
      imageHosts: [basic],
      probes: [
        {
          project: "p",
          target: "api",
          rule: "服务可用性",
          seconds: 60,
          level: "关键",
          url: endpoint + "/service",
          repair: { url: endpoint + "/repair", tokenEnv: "OPS_ADAPTER_GOV" },
        },
      ],
      jobs: ["cert", "data", "unknown"].map((id) => ({
        id,
        project: "p",
        name: name[id],
        kind: id === "cert" ? "certificate" : "data",
        minutes: 1,
        automatic: true,
        ...adapter,
        ...(id === "cert"
          ? {}
          : { affectedProjects: ["p"], rpoMinutes: 30, rtoMinutes: 15 }),
      })),
    };
    const past = Date.now() - 4 * period,
      first = past + period;
    const old = ["host", "api", "cert", "data", "unknown"].map((key) =>
      prev(key, past),
    );
    db.change("live", (s) => {
      s.runs.unshift(...old);
      s.resources.push({
        id: "job/p/unknown",
        project: "p",
        code: "unknown",
        module: "backups",
        group: "业务数据",
        name: name.unknown,
        status: "结果待核对",
        tone: "warn",
        time: past,
        owner: "主责",
        fields: [["原执行编号", "WRITE-OUTSTANDING"]],
        execution: { held: true, attempt: "WRITE-OUTSTANDING" },
      });
    });
    const initialResource = db
      .load("live")
      .resources.find((r) => r.id === "job/p/unknown");
    const w = await start(c);
    await waitFor(() => count("host") === 1, "原工作台已领取镜像扫描");
    const concurrent = await start(c);
    await delay(1200);
    assert.equal(count("host"), 1);
    let during = (await concurrent.state()).runs.filter(
      (r) => r.target === "host" && r.schedule,
    );
    assert.equal(during.length, 2);
    assert.equal(
      during.find((r) => r.schedule.kind === "合并补跑").result,
      "结果未知",
    );
    release();
    const completed = await waitFor(async () => {
      const view = await w.state();
      const final = view.runs.filter((r) => r.schedule?.finishedAt);
      return final.length === 5 && view;
    }, "五类计划的补跑及保留原写入结果");
    const rows = completed.runs,
      check = (key) => {
        const run = rows.find(
            (r) => r.target === key && r.schedule?.kind === "合并补跑",
          ),
          gap = rows.find(
            (r) => r.target === key && r.schedule?.kind === "漏跑记录",
          );
        assert(run && gap);
        assert.equal(run.planned, first);
        assert.equal(gap.planned, first);
        assert.equal(gap.result, "未运行");
        assert.equal(run.schedule.linkedId, gap.id);
        assert.equal(gap.schedule.linkedId, run.id);
        const m = gap.schedule.missed;
        assert.equal(m.from, first);
        assert(m.count >= 3 && m.count <= 4);
        assert.equal(m.through, first + (m.count - 1) * period);
        assert.equal(
          run.schedule.currentSlot,
          first +
            Math.floor((run.schedule.startedAt - first) / period) * period,
        );
        assert(run.schedule.startedAt >= m.through);
        assert(run.schedule.finishedAt >= run.schedule.startedAt);
        assert.deepEqual(m, run.schedule.missed);
        assert.equal(count(key), 1);
        return { run, gap };
      };
    const { run, gap } = check("host");
    assert.equal(run.result, "成功");
    assert.equal(check("api").run.result, "异常");
    for (const key of ["cert", "data"]) check(key);
    assert.equal(check("unknown").run.result, "结果未知");
    assert.equal(
      writes.length,
      0,
      "历史漏跑只补读，不重放签发、备份、服务修复",
    );
    for (const r of old)
      assert.deepEqual(
        rows.find((x) => x.id === r.id),
        r,
      );
    assert.deepEqual(
      completed.resources.find((r) => r.id === "job/p/unknown"),
      initialResource,
    );
    await w.stop();
    await concurrent.stop();
    const restarted = await start(c);
    await delay(1150);
    const after = await restarted.state();
    assert.deepEqual(
      after.runs
        .filter((r) => r.schedule)
        .map((r) => r.id)
        .sort(),
      rows
        .filter((r) => r.schedule)
        .map((r) => r.id)
        .sort(),
    );
    assert.deepEqual([...calls.values()].sort(), [1, 1, 1, 1, 1]);
    assert.equal(writes.length, 0);
    const before = await restarted.state();
    const manual = await restarted.request("discoverImages", { project: "p" });
    assert.equal(manual.code, 200);
    const withManual = await restarted.state();
    assert.equal(count("host"), 2);
    assert.equal(
      withManual.runs.filter((r) => r.schedule).length,
      before.runs.filter((r) => r.schedule).length,
    );
    assert.equal(
      withManual.runs.filter((r) => r.target === "host" && !r.schedule).length,
      2,
    );
    const next = run.schedule.currentSlot + period;
    const atNext = await start({ ...c, probes: [], jobs: [] }, next);
    const regular = await waitFor(
      async () =>
        (await atNext.state()).runs.find(
          (r) =>
            r.target === "host" &&
            r.planned === next &&
            r.schedule?.kind === "按期执行" &&
            r.schedule.finishedAt,
        ),
      "按原时间轴执行下一次计划",
    );
    await atNext.stop();
    assert.equal(count("host"), 3);
    assert.equal(regular.result, "成功");
    assert.equal(regular.schedule.missed, undefined);
    // 领取已落盘、采集尚未结束时终止。重启后不得再执行同一个计划或改写原结果。
    const crashTarget = "crash-host";
    const crashConfig = {
      ...c,
      jobs: [],
      probes: [],
      imageHosts: [{ ...basic, id: crashTarget }],
    };
    const block = createServer(async (req, res) => {
      calls.set(crashTarget, count(crashTarget) + 1);
      for await (const chunk of req) void chunk;
    });
    try {
      crashConfig.imageHosts[0].endpoint =
        "http://127.0.0.1:" + (await listen(block));
      db.change("live", (s) =>
        s.runs.unshift({
          ...prev("host", past),
          id: "LEGACY-CRASH",
          target: crashTarget,
        }),
      );
      const crash = await start(crashConfig);
      await waitFor(() => count(crashTarget) === 1, "中断前实际接到 HTTP 请求");
      const partial = (await crash.state()).runs.find(
        (r) => r.target === crashTarget && r.schedule?.kind === "合并补跑",
      );
      await crash.stop();
      const resumed = await start(crashConfig);
      const recovery = await waitFor(async () => {
        const v = (await resumed.state()).runs.find((r) => r.id === partial.id);
        return v?.detail.includes("上次领取") && v;
      }, "重启保留无回执的计划");
      await delay(1150);
      assert.equal(count(crashTarget), 1);
      assert.equal(recovery.result, "结果未知");
      assert.equal(recovery.schedule.finishedAt, undefined);
      assert.equal(
        (await resumed.state()).runs.filter(
          (r) => r.target === crashTarget && r.schedule,
        ).length,
        2,
      );
      await resumed.stop();
      if (preview) {
        await restarted.stop();
        const viewer = await start({
          ...c,
          jobs: [],
          probes: [],
          imageHosts: [],
        });
        await preview({ station: viewer, run, gap });
      }
      return {
        discovery: proof(
          "以四分钟前的一次成功扫描启动工作台。恢复后将错过的计划合并为一次当前扫描。两个进程同时唤醒及再次重启，扫描端始终只收到一次自动请求；另行手动扫描不会消耗计划。",
          {
            原计划: new Date(first).toISOString(),
            漏跑开始: new Date(gap.schedule.missed.from).toISOString(),
            漏跑截止: new Date(gap.schedule.missed.through).toISOString(),
            漏跑次数: gap.schedule.missed.count,
            实际开始: new Date(run.schedule.startedAt).toISOString(),
            完成时间: new Date(run.schedule.finishedAt).toISOString(),
            漏跑编号: gap.id,
            补跑编号: run.id,
            该时段自动扫描: "1 次",
            下一次原定时刻: new Date(next).toISOString(),
            按期执行编号: regular.id,
          },
        ),
        governance: proof(
          "服务巡检、证书、备份均保留原计划和漏跑时段。恢复时只采集当前证据，未重放服务修复、证书签发或备份。另中断一次在途扫描，再次启动后保留原编号和未知结果。",
          {
            服务: check("api").run.id,
            证书: check("cert").run.id,
            备份: check("data").run.id,
            原写任务: "WRITE-OUTSTANDING",
            旧写入结果: "已完成、结果未知均与重启前一致",
            补跑中断: partial.id,
            中断扫描接收数: count(crashTarget),
          },
        ),
      };
    } finally {
      await close(block);
    }
  } finally {
    release?.();
    await Promise.allSettled(services.map((w) => w.stop()));
    await close(http);
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
}
