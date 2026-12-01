import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { workstation, waitFor } from "./governance.mjs";
import { listen, close } from "./fixtures.mjs";

export async function verifyRiskScopes() {
  const dir = await mkdtemp(join(tmpdir(), "yunxun-risk-")),
    token = randomBytes(32).toString("hex"),
    services = [];
  const day = 86400000,
    epoch = Date.now(),
    calls = { alpha: [], bravo: [] };
  const data = {
    alpha: {
      valid: true,
      observedAt: epoch,
      expiresAt: new Date(epoch + 3 * day).toISOString(),
    },
    bravo: {
      valid: true,
      observedAt: epoch - 21 * 60000,
      expiresAt: new Date(epoch + 3 * day).toISOString(),
    },
  };
  const reader = createServer(async (req, res) => {
    const parts = [];
    for await (const b of req) parts.push(b);
    const q = JSON.parse(Buffer.concat(parts).toString());
    if (
      req.headers.authorization !== "Bearer " + token ||
      q.operation !== "inspect-risk" ||
      !calls[q.target]
    ) {
      res.writeHead(403).end();
      return;
    }
    calls[q.target].push(Date.now());
    const sample = data[q.target];
    if (sample.fail) {
      res.writeHead(503).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        project: "lab",
        target: q.target,
        scopeType: "instance",
        observations: [{ rule: "实例到期", ...sample }],
      }),
    );
  });
  const n = await listen(reader),
    source = {
      endpoint: "http://127.0.0.1:" + n + "/risk",
      tokenEnv: "OPS_ADAPTER_GOV",
    };
  const primary = "主责甲",
    backup = "后备乙";
  const route = (target, rule) => ({ project: "lab", target, rule });
  const config = {
    keyMinutes: 15,
    urgentMinutes: 5,
    expiryWindowDays: 7,
    operator: "管理员",
    administrators: ["管理员"],
    projects: [{ id: "lab", name: "风险验收", owner: primary, backup }],
    contacts: { 管理员: {}, [primary]: {}, [backup]: {}, 旁观者: {} },
    routes: [
      route("legacy", "实例到期"),
      route("alpha", "实例到期"),
      route("bravo", "实例到期"),
      route("account-test", "云侧欠费"),
      route("inst-test", "云侧欠费"),
    ],
    riskScopes: [
      {
        project: "lab",
        target: "alpha",
        source,
        scopeType: "instance",
        intervalSeconds: 1,
        validSeconds: 2,
        owner: primary,
        backup,
      },
      {
        project: "lab",
        target: "bravo",
        source,
        scopeType: "instance",
        intervalSeconds: 3,
        validSeconds: 1800,
        windowDays: 2,
        owner: primary,
        backup,
      },
      ...["account-test", "inst-test"].map((target) => ({
        project: "lab",
        target,
        scopeType: target === "account-test" ? "account" : "instance",
        intervalSeconds: 30,
        validSeconds: 600,
        windowDays: 5,
        owner: primary,
        backup,
      })),
    ],
  };
  const launch = async (name) => {
    const w = await workstation(dir, config, name, token);
    services.push(w);
    return w;
  };
  try {
    const admin = await launch("管理员"),
      member = await launch(primary),
      nobody = await launch("旁观者");
    const row = async (target, who = admin) =>
      (await who.state()).resources.find(
        (r) => r.group === "停服风险" && r.code === target,
      );
    const events = async (target) =>
      (await admin.state()).incidents.filter((i) => i.target === target);
    const push = async (target, rule, extra) => {
      const r = await fetch(admin.origin + "/api/collector/risk", {
        method: "POST",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          eventId: randomUUID(),
          project: "lab",
          target,
          rule,
          valid: true,
          observedAt: Date.now(),
          ...extra,
        }),
      });
      return { code: r.status, ...(await r.json()) };
    };
    let baseline = await row("legacy");
    assert.equal(baseline.status, "待配置");
    assert(baseline.riskScope.reasons.some((r) => r.includes("窗口")));
    assert.equal(
      (
        await push("legacy", "实例到期", {
          expiresAt: new Date(epoch + day).toISOString(),
        })
      ).status,
      "待配置",
    );
    assert.equal((await events("legacy")).length, 0);
    assert.equal(calls.alpha.length, 0);
    const missingWindow = await row("alpha");
    assert.deepEqual(missingWindow.riskScope.reasons, [
      "尚未填写到期提前提醒窗口",
    ]);
    await admin.act("recordRead", { id: missingWindow.id });
    assert.equal(
      (await push("alpha", "实例到期", data.alpha)).status,
      "待配置",
    );
    assert.equal((await events("alpha")).flatMap((a) => a.notices).length, 0);
    assert.equal((await events("alpha")).length, 0);
    assert.equal((await row("bravo")).status, "正常");
    const generic = await fetch(admin.origin + "/api/collector/observation", {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        eventId: randomUUID(),
        project: "lab",
        target: "legacy",
        rule: "实例到期",
        status: "异常",
        level: "紧急",
        observedAt: Date.now(),
        title: "风险",
        detail: "样本",
      }),
    });
    assert.equal(generic.status, 409);
    const patch = async (target, settings, who = admin) => {
      const original = await row(target);
      return who.request("riskScope", {
        project: "lab",
        target,
        settings,
        expected: original.riskScope.revision,
      });
    };
    const fast = {
      intervalSeconds: 1,
      validSeconds: 2,
      windowDays: 7,
      owner: primary,
      backup,
      scopeType: "instance",
    };
    assert.equal((await patch("alpha", fast, member)).code, 403);
    assert.equal(
      (await patch("alpha", { ...fast, backup: "旁观者" })).code,
      200,
    );
    assert(
      (await row("alpha")).riskScope.reasons.some((s) =>
        s.includes("接手权限"),
      ),
    );
    assert.equal(
      (await push("alpha", "实例到期", data.alpha)).status,
      "待配置",
    );
    assert.equal((await events("alpha")).length, 0);
    data.alpha.observedAt = Date.now();
    assert.equal((await patch("alpha", fast)).code, 200);
    const open = await waitFor(
      async () => (await events("alpha")).find((a) => a.status !== "已恢复"),
      "配置补齐后触发",
    );
    assert.equal(open.owner, primary);
    assert.equal(open.backup, backup);
    assert(
      open.notices.some(
        (n) => n.person === primary && n.channel === "企业微信",
      ),
    );
    assert.equal((await events("bravo")).length, 0);
    await member.act("claim", { id: open.id });
    await member.act("riskHandled", { id: open.id });
    await member.act("verify", { id: open.id });
    assert.equal((await events("alpha"))[0].status, "处理中");
    await waitFor(
      async () => {
        const r = await row("alpha");
        return (
          r.status === "待核对" &&
          (await events("alpha"))[0].history.some(
            (h) => h.title === "请核查风险数据",
          )
        );
      },
      "到达范围自身的两秒有效期",
      7000,
    );
    const retained = await row("alpha");
    assert(
      retained.fields.some(
        ([k, v]) => k === "最近有效结果" && v.startsWith("临期"),
      ),
    );
    assert.equal((await events("alpha"))[0].id, open.id);
    data.alpha = { fail: true };
    await waitFor(
      async () =>
        (await admin.state()).runs.some(
          (r) =>
            r.name === "实例到期巡检" &&
            r.target === "alpha" &&
            r.result === "失败",
        ),
      "采集失败仍保留待办",
    );
    assert.notEqual((await events("alpha"))[0].status, "已恢复");
    data.alpha = {
      valid: true,
      observedAt: Date.now(),
      expiresAt: new Date(epoch + 50 * day).toISOString(),
    };
    await waitFor(
      async () => (await events("alpha"))[0].status === "已恢复",
      "有效续费关闭原单",
    );
    await waitFor(
      () => calls.bravo.length >= 3 && calls.alpha.length >= 4,
      "两组实际巡检周期",
      11000,
    );
    const audit = (await admin.state()).resources.find(
      (r) => r.name === "配置停服风险监测" && r.code === "alpha",
    );
    assert(audit);
    const dues = async (target, overdue, extra = {}) =>
      push(target, "云侧欠费", { overdue, ...extra });
    assert.equal(
      (await dues("inst-test", true, { scopeType: "account" })).code,
      409,
    );
    for (const target of ["account-test", "inst-test"]) {
      await dues(target, true);
      await delay(3);
      await dues(target, true);
      const [a] = await events(target);
      assert.equal((await events(target)).length, 1);
      assert.equal(a.count, 2);
      assert.equal(a.level, "紧急");
      assert.equal(a.notices.filter((n) => n.stage === "首发").length, 2);
      assert.equal(
        (await row(target)).riskScope.scope,
        target === "account-test" ? "云账号" : "云实例",
      );
      assert.equal(await row(target, nobody), undefined);
      await delay(3);
      await dues(target, false);
      assert.equal((await events(target))[0].status, "已恢复");
    }
    const saved = await launch("管理员");
    assert.equal((await row("alpha", saved)).riskScope.settings.windowDays, 7);
    const checked = await admin.state(),
      planned = (target) =>
        checked.runs
          .filter((r) => r.target === target && r.name === "实例到期巡检")
          .sort((a, b) => a.planned - b.planned);
    for (const [t, secs] of [
      ["alpha", 1],
      ["bravo", 3],
    ]) {
      const slots = planned(t);
      assert(slots.length >= 3);
      for (let i = 1; i < slots.length; i++)
        assert(slots[i].planned - slots[i - 1].planned >= secs * 1000 - 5);
    }
    const evidence = (o) =>
      Object.entries(o).map(([label, value]) => ({
        label,
        value: String(value),
      }));
    return {
      enable: {
        detail:
          "旧路由缺少范围配置，以及新范围仅缺提前窗口时，临期输入均产生 0 条告警、0 条通知。后备没有接手权限时同样暂停。管理员补齐后启用，同一台工作台中的另一范围照常巡检。",
        evidence: evidence({
          旧配置结果: baseline.riskScope.reasons.join("，"),
          告警与通知: "0 / 0",
          生效配置审计: audit.id,
          原风险待办: open.id,
        }),
      },
      cadence: {
        detail:
          "两组范围分别按 1 秒和 3 秒发起实际 HTTP 读取。相同的三天后到期时间分别命中 7 天窗口和落在 2 天窗口外。过期、采集失败和人工已处理都保留原待办，新的有效续费证据才关闭。",
        evidence: evidence({
          范围一: "每 1 秒巡检，有效期 2 秒，提前 7 天提醒",
          范围二: "每 3 秒巡检，有效期 1800 秒，提前 2 天提醒",
          实际读取次数: calls.alpha.length + " / " + calls.bravo.length,
          关闭待办: open.id,
          最近有效证据: retained.fields.find((x) => x[0] === "最近有效结果")[1],
        }),
      },
      debt: {
        detail:
          "分别提交账号级和实例级明确欠费。同范围重复观测归并，两个范围独立，紧急事件通知主责的两个渠道，无权成员看不到详情。云侧确认欠费消除后分别关单。",
        evidence: evidence({
          账号: (await events("account-test"))[0].id,
          实例: (await events("inst-test"))[0].id,
          不匹配的证据范围: "拒绝",
          越权可见记录: 0,
        }),
      },
    };
  } finally {
    await Promise.allSettled(services.map((w) => w.stop()));
    await close(reader);
    await rm(dir, { recursive: true, force: true });
  }
}
