import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startHostAgent } from "../host-agent.ts";
import { openStore } from "../db.ts";
import { audit } from "../rules.ts";
import { listen, close } from "./fixtures.mjs";

const common = {
  keyMinutes: 2,
  urgentMinutes: 1,
  contacts: { 管理员: {}, 成员甲: {}, 成员乙: {} },
  administrators: ["管理员"],
  routes: [],
  projects: [
    { id: "lab", name: "本机权限测试", owner: "成员甲", backup: "成员乙" },
  ],
};
const labels = {
  quick: "检验临时副本",
  checkpoint: "落盘后停止",
  same: "保留角色授权",
  peer: "同项目其他成员",
};
const exists = (path) =>
  access(path).then(
    () => true,
    () => false,
  );
export async function waitFor(fn, label, timeout = 10000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await delay(35);
  }
  throw Error("未取得" + label);
}
async function port() {
  const reservation = createServer();
  const n = await listen(reservation);
  await close(reservation);
  return n;
}
export async function workstation(dir, config, operator, token, frozen, independentCollector = false, wecomFixture) {
  const n = await port(),
    origin = "http://127.0.0.1:" + n,
    path = join(dir, n + ".json");
  await writeFile(path, JSON.stringify({ ...config, operator }), {
    mode: 0o600,
  });
  // 边界测试只为隔离的子进程固定时钟。生产服务按系统时间运行。
  const args = frozen
    ? ["--import", "data:text/javascript,Date.now%3D()%3D%3E" + frozen]
    : [];
  if (wecomFixture) args.push("--import", "./server/lab/transport.mjs");
  const child = spawn(process.execPath, [...args, "server/start.ts"], {
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      OPS_PORT: String(n),
      OPS_CONFIG: path,
      OPS_STATE_DIR: dir,
      ...(independentCollector ? { OPS_HOST_COLLECTOR: "independent" } : {}),
      ...(wecomFixture && { OPS_LAB_TRANSPORT: wecomFixture.url, OPS_WECOM_CORP_ID: "fixture", OPS_WECOM_AGENT_ID: "1",
        OPS_WECOM_SECRET: "fixture-only", OPS_WECOM_CALLBACK_TOKEN: wecomFixture.token, OPS_WECOM_ENCODING_AES_KEY: wecomFixture.aes }),
      ...(wecomFixture?.cloudRead && { OPS_ECS_READ_KEY_ID: "fixture-only", OPS_ECS_READ_KEY_SECRET: "fixture-only" }),
      ...(wecomFixture?.botSocket && {OPS_LAB_BOT_SOCKET: wecomFixture.botSocket,
        OPS_WECOM_BOT_ID: "fixture-bot", OPS_WECOM_BOT_SECRET: "fixture-only"}),
      OPS_NO_CODEX: "1",
      OPS_ADAPTER_GOV: token ?? "",
      OPS_INGEST_TOKEN: token ?? "",
      NODE_ENV: "production",
    },
  });
  let error = "";
  child.stderr.on("data", (b) => {
    error = (error + b).slice(-600);
  });
  const ended = once(child, "exit");
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGTERM");
    await ended;
  };
  try {
    await waitFor(async () => {
      if (child.exitCode !== null) throw Error("隔离工作台启动失败 " + error);
      return fetch(origin + "/health").then(
        (r) => r.ok,
        () => false,
      );
    }, "工作台心跳");
  } catch (e) {
    await stop();
    throw e;
  }
  const state = async () =>
    (await (await fetch(origin + "/api/state?mode=live")).json()).data;
  const request = async (action, params = {}) => {
    const res = await fetch(origin + "/api/action", {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/json",
        "X-Workbench": "local",
      },
      body: JSON.stringify({ mode: "live", action, ...params }),
      signal: AbortSignal.timeout(25000),
    });
    return { code: res.status, ...(await res.json()) };
  };
  const act = async (action, params = {}) => {
    const response = await request(action, params);
    assert.equal(response.code, 200, response.message);
    return response;
  };
  return { origin, state, request, act, stop };
}
const evidence = (fields) =>
  Object.entries(fields).map(([label, value]) => ({
    label,
    value: String(value),
  }));
const fields = (r) => Object.fromEntries(r.fields);

export async function verifyStops() {
  const dir = await mkdtemp(join(tmpdir(), "yunxun-revoke-")),
    services = [],
    pending = [];
  const token = randomBytes(32).toString("hex"),
    n = await port();
  const endpoint = "http://127.0.0.1:" + n + "/v1/operations";
  const ids = Object.keys(labels),
    file = (id, name) => join(dir, id + "." + name);
  const cmd = (id, phase) => ({
    file: process.execPath,
    args: [resolve("server/lab/stage-fixture.mjs"), dir, id, phase],
  });
  const resources = ids.map((id) => ({
    id,
    project: "lab",
    kind: "data",
    inspect: cmd(id, "inspect"),
    actions: {
      backup: {
        stages: [
          {
            ...cmd(id, "prepare"),
            name: "写入临时副本并同步到磁盘",
            interruptible: id === "quick",
          },
          { ...cmd(id, "publish"), name: "发布已校验的备份" },
        ],
      },
    },
  }));
  const agent = startHostAgent({ port: n, stateDir: dir, resources }, token);
  const server = async (person, config) => {
    const svc = await workstation(dir, config, person, token);
    services.push(svc);
    return svc;
  };
  try {
    await once(agent, "listening");
    const config = {
      ...common,
      roleGrants: [
        {
          project: "lab",
          member: "成员甲",
          target: "same",
          operation: "manage",
        },
        { project: "lab", member: "成员乙", target: "*", operation: "manage" },
      ],
      jobs: ids.map((id) => ({
        id,
        kind: "data",
        name: labels[id],
        project: "lab",
        minutes: 1440,
        rpoMinutes: 30,
        rtoMinutes: 15,
        affectedProjects: ["lab"],
        endpoint,
        tokenEnv: "OPS_ADAPTER_GOV",
      })),
    };
    const admin = await server("管理员", config);
    async function assets() {
      const { resources } = await admin.state();
      return new Map(
        resources.filter((r) => r.module === "backups").map((r) => [r.code, r]),
      );
    }
    const observed = await waitFor(async () => {
      const rs = await assets();
      return rs.size === ids.length && rs;
    }, "四项备份对象");
    const alice = await server("成员甲", config),
      bob = await server("成员乙", config);
    await admin.act("directGrant", {
      project: "lab",
      member: "成员甲",
      target: "*",
      operation: "manage",
      effect: "allow",
    });
    const grant = (await admin.state()).resources.find(
      (r) => r.grant?.member === "成员甲",
    );
    for (const id of ids) {
      await writeFile(file(id, "source"), randomBytes(128));
      const svc = id === "peer" ? bob : alice;
      const result = svc.request("job", {
        id: observed.get(id).id,
        expectedTime: observed.get(id).time,
        operation: "manual",
        actor: "伪造操作者",
      });
      pending.push(result);
    }
    const started = {};
    await waitFor(async () => {
      for (const id of ids)
        if (await exists(file(id, "began")))
          started[id] = JSON.parse(await readFile(file(id, "began"), "utf8"));
      return ids.every((id) => started[id]);
    }, "四个真实文件进程进入备份阶段");
    await admin.act("resource", { id: grant.id, expected: "撤销授权" });
    const denial = await alice.request("job", {
      id: observed.get("quick").id,
      operation: "manual",
      expectedTime: observed.get("quick").time,
    });
    assert.equal(denial.code, 403);
    const inquire = async (id, operation) => {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          version: 1,
          project: "lab",
          resource: id,
          operation,
          originalOperation: "backup",
          attemptId: started[id].id,
        }),
      });
      assert.equal(res.status, 200);
      return res.json();
    };
    const immediate = await waitFor(async () => {
      const r = await inquire("quick", "execution-status");
      return r.outcome === "stopped" && r;
    }, "立即停止回执");
    assert.equal(immediate.stopMode, "immediate");
    assert.throws(
      () => process.kill(started.quick.pid, 0),
      (e) => e.code === "ESRCH",
    );
    await waitFor(
      async () =>
        (await inquire("checkpoint", "execution-status")).outcome ===
        "stopping",
      "边界停止请求已到达执行器",
    );
    assert.equal(await exists(file("checkpoint", "checkpoint")), false);
    const reading = await admin.act("job", {
      id: observed.get("checkpoint").id,
      operation: "inspect",
    });
    assert.match(reading.message, /独立观测/);
    assert.equal((await assets()).get("checkpoint").execution.held, true);
    for (const id of ["same", "peer"])
      assert.equal((await inquire(id, "execution-status")).outcome, "running");
    for (const id of ids) await writeFile(file(id, "release"), "");
    const responses = await Promise.all(pending);
    for (const res of responses) assert.equal(res.code, 200, res.message);
    const boundary = await inquire("checkpoint", "execution-status");
    assert.equal(boundary.outcome, "stopped");
    assert.equal(boundary.stopMode, "boundary");
    assert.equal(
      await readFile(file("checkpoint", "checkpoint"), "utf8"),
      started.checkpoint.id,
    );
    assert.equal(await exists(file("quick", "checkpoint")), false);
    for (const id of ["quick", "checkpoint"])
      assert.equal(await exists(file(id, "backup")), false);
    for (const id of ["same", "peer"]) {
      assert.deepEqual(
        await readFile(file(id, "backup")),
        await readFile(file(id, "source")),
      );
      const completed = await inquire(id, "execution-status");
      assert.equal(completed.outcome, "completed");
      assert.equal(
        (await inquire(id, "cancel")).receiptId,
        completed.receiptId,
      );
    }
    // 验证停止与下发的竞态。按同一编号重放写请求，也必须得到原来的停止回执。
    const earlyId = randomUUID();
    const early = async (op, resource = "quick") =>
      fetch(endpoint, {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          project: "lab",
          resource,
          operation: op,
          originalOperation: "backup",
          attemptId: earlyId,
        }),
      });
    const first = await (await early("cancel")).json();
    assert.equal(first.outcome, "stopped");
    assert.equal(
      (await (await early("backup")).json()).receiptId,
      first.receiptId,
    );
    assert.equal((await early("cancel", "checkpoint")).status, 409);
    assert.equal(await exists(file("quick", "backup")), false);
    const workspace = await admin.state();
    assert.equal(
      workspace.incidents.filter((a) => ids.includes(a.target)).length,
      0,
    );
    const results = workspace.resources.filter(
      (r) => r.name === "撤权任务处理结果",
    );
    assert.equal(results.length, 2);
    const report = {};
    for (const [id, receipt] of [
      ["quick", immediate],
      ["checkpoint", boundary],
    ]) {
      const replay = await inquire(id, "cancel");
      assert.equal(replay.receiptId, receipt.receiptId);
      assert.equal(replay.completedAt, receipt.completedAt);
      const r = results.find((r) => r.code === receipt.attemptId),
        f = fields(r);
      assert.equal(r.owner, "管理员");
      assert.equal(f.原操作者, "成员甲");
      assert.equal(f.授权记录, grant.id);
      assert.equal(f.治理对象, id);
      assert.equal(f.任务编号, started[id].id);
      assert.equal(f.执行器回执, receipt.receiptId);
      assert.equal(Date.parse(f.完成时间), receipt.completedAt);
      assert(Date.parse(f.撤销时间) <= receipt.completedAt);
      assert.equal(
        f.实际结果,
        id === "quick" ? "已立即停止" : "已在安全边界停止",
      );
      const asset = (await assets()).get(id);
      assert.equal(asset.status, f.实际结果);
      assert.equal(asset.execution.held, false);
      report[id] = {
        detail:
          id === "quick"
            ? "管理员撤销成员甲的治理权后，执行器终止了正在写临时副本的进程。已核对进程退出、备份未发布，以及新操作被拒绝。"
            : "执行器在临时副本同步落盘后停止，后续发布步骤未启动。同项目成员乙，以及仍有独立角色授权的成员甲，都完成了各自备份，文件与原件一致。",
        evidence: evidence({
          审计记录: r.id,
          撤销人: r.owner,
          原操作者: f.原操作者,
          任务编号: f.任务编号,
          治理对象: id,
          实际结果: f.实际结果,
          执行位置: f.执行位置,
          撤销时间: f.撤销时间,
          完成时间: f.完成时间,
          授权记录: grant.id,
          执行器回执: receipt.receiptId,
        }),
      };
    }
    return report;
  } finally {
    for (const id of ids)
      await writeFile(file(id, "release"), "").catch(() => {});
    await Promise.allSettled(pending);
    await Promise.allSettled(services.map((s) => s.stop()));
    await close(agent);
    await rm(dir, { recursive: true, force: true });
  }
}

export async function verifyRetention() {
  const dir = await mkdtemp(join(tmpdir(), "yunxun-retention-")),
    now = Date.now();
  const db = openStore(join(dir, "workbench.sqlite")),
    services = [];
  const launch = async (who, cfg = common) => {
    const service = await workstation(dir, cfg, who, undefined, now);
    services.push(service);
    return service;
  };
  try {
    const day = 86400000;
    db.change("live", (s) => {
      for (const days of [180, 30])
        for (const offset of [-1, 0, 1])
          audit(
            s,
            "lab",
            "留存边界样本",
            days + "/" + offset,
            "管理员",
            "本机隔离记录",
            "测试授权",
            now - days * day + offset,
          );
      s.resources.push({
        id: "asset-sentinel",
        name: "跨类型样本",
        code: "asset",
        group: "项目服务",
        module: "resources",
        project: "lab",
        owner: "成员甲",
        time: now - 365 * day,
        status: "已记录",
        tone: "info",
        fields: [],
      });
    });
    const admin = await launch("管理员"),
      member = await launch("成员乙");
    async function inspect(svc, days) {
      const s = await svc.state();
      assert.equal(s.auditPolicy.days, days);
      const sample = (offset) =>
        s.resources.find(
          (r) => r.name === "留存边界样本" && r.code === days + "/" + offset,
        );
      assert(!sample(-1));
      for (const offset of [0, 1])
        assert.equal(fields(sample(offset)).保留期, days + " 天");
      assert(s.resources.some((r) => r.id === "asset-sentinel"));
      await svc.act("recordRead", { id: sample(0).id });
      const log = (await svc.state()).resources.find(
        (r) => r.name === "查看操作记录" && r.code === days + "/0",
      );
      assert(log);
      assert.equal(fields(log).保留期, days + " 天");
      return {
        cutoff: new Date(now - days * day).toISOString(),
        audit: log.id,
      };
    }
    const initial = await inspect(admin, 180);
    assert.equal(
      (await member.request("retention", { days: 30, expectedDays: 180 })).code,
      403,
    );
    const wrong = await admin.request("retention", {
      days: 30,
      expectedDays: 90,
    });
    assert.equal(wrong.code, 409);
    await admin.act("retention", { days: 30, expectedDays: 180 });
    const effective = await inspect(admin, 30);
    assert(
      !(await admin.state()).resources.some(
        (r) => r.name === "留存边界样本" && r.code.startsWith("180/"),
      ),
    );
    const change = (await admin.state()).resources.find(
      (r) => r.name === "调整审计保留期",
    );
    assert.equal(change.owner, "管理员");
    await admin.stop();
    const resumed = await launch("管理员");
    assert.equal((await resumed.state()).auditPolicy.days, 30);
    assert.equal(
      fields(
        (await resumed.state()).resources.find((r) => r.id === effective.audit),
      ).保留期,
      "30 天",
    );
    return {
      detail:
        "默认 180 天和管理员调整后的 30 天均核对到毫秒。早于截止点 1 毫秒的审计被清理，正好在截止点及晚 1 毫秒的记录保留。新旧详情同步显示生效期限，重启后仍为 30 天。",
      evidence: evidence({
        默认期限: "180 天",
        默认清理截止: initial.cutoff,
        默认期新审计: initial.audit,
        调整人: change.owner,
        调整记录: change.id,
        生效期限: "30 天",
        调整后清理截止: effective.cutoff,
        调整后新审计: effective.audit,
        两组边界读回: "截止前 1 ms 已清理，截止点和截止后 1 ms 均保留",
        同库其他业务记录: "保留",
        非管理员修改: "已拒绝",
      }),
    };
  } finally {
    await Promise.allSettled(services.map((s) => s.stop()));
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
}
