import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listen, close } from "./fixtures.mjs";
import { waitFor } from "./governance.mjs";

export async function verifyIndependentChannel() {
  const dir = await mkdtemp(join(tmpdir(), "yunxun-watch-channel-"));
  const limit = 1800, receipts = [];
  let allowed = false, worker = 0, reads = 0, sends = 0, child, ended;
  const receiver = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    let data;
    if (path === "/health") {
      data = { active: true, ready: true, worker: worker || Date.now(), deliveryIssue: false, watchLimitMs: limit };
    } else if (path.endsWith("/gettoken")) {
      data = { errcode: 0, access_token: "isolated", expires_in: 3600 };
    } else if (path.endsWith("/agent/get")) {
      reads++;
      data = allowed ? { errcode: 0, agentid: 1 } : { errcode: 60020, errmsg: "not allowed from ip: 192.0.2.8" };
    } else if (path === "/fallback" && req.method === "POST") {
      const parts = [];
      for await (const part of req) parts.push(part);
      receipts.push(JSON.parse(Buffer.concat(parts)));
      data = { accepted: true };
    } else {
      sends++;
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
  });
  try {
    const origin = "http://127.0.0.1:" + await listen(receiver);
    const config = join(dir, "integrations.json");
    await writeFile(config, JSON.stringify({ operator: "本人", keyMinutes: 5, urgentMinutes: 1,
      projects: [{ id: "qa", name: "值守演练", owner: "本人", backup: "", personal: true }],
      contacts: { 本人: { userId: "qa-owner" } }, routes: [] }), { mode: 0o600 });
    const start = () => {
      child = spawn(process.execPath, ["--import", "./server/lab/transport.mjs", "server/watchdog.ts"], {
        stdio: "ignore", env: { PATH: process.env.PATH, OPS_STATE_DIR: dir, OPS_CONFIG: config,
          OPS_WATCH_URL: origin + "/health", OPS_WATCH_WEBHOOK: origin + "/fallback",
          OPS_LAB_TRANSPORT: origin, OPS_WECOM_CORP_ID: "fixture", OPS_WECOM_SECRET: "fixture-only",
          OPS_WECOM_AGENT_ID: "1", OPS_WATCH_LIMIT_MS: String(limit) },
      });
      ended = once(child, "exit");
    };
    const expect = (label, predicate) => waitFor(async () => {
      try {
        const state = JSON.parse(await readFile(join(dir, "watchdog.json"), "utf8"));
        const found = Object.fromEntries(state.checks.map((c) => [c.name, c]));
        return predicate(found, state) && state;
      } catch { return false; }
    }, label);
    start();
    const first = await expect("企微阻断和独立回执", (c) => c["本人企微"].fallback === "独立通知入口已受理");
    assert.equal(first.checks.find((c) => c.name === "调度心跳").status, "正常");
    assert.equal(first.checks.find((c) => c.name === "告警投递").status, "正常");
    assert.match(first.reason, /60020/);
    child.kill("SIGTERM");
    await ended;
    const before = reads;
    worker = Date.now() - limit;
    start();
    await expect("心跳与企微同时异常", (c) => reads > before &&
      c["调度心跳"].fallback === "独立通知入口已受理" && c["本人企微"].status === "异常");
    assert.deepEqual(receipts.map((r) => r.check), ["本人企微", "调度心跳"]);
    worker = 0;
    await expect("仅调度恢复", (c) => c["调度心跳"].recoveredAt && c["本人企微"].status === "异常");
    allowed = true;
    const recovered = await expect("企微独立复核恢复", (c, s) => s.status === "正常" && c["本人企微"].recoveredAt);
    assert.equal(receipts.length, 2);
    assert.equal(new Set(receipts.map((r) => r.eventId)).size, 2);
    assert.equal(recovered.episodes.length, 2);
    assert(recovered.episodes.every((e) => e.recoveredAt >= e.detectedAt && e.fallback === "独立通知入口已受理"));
    assert.match(recovered.episodes[0].reason, /60020/);
    assert.equal(sends, 0);
    return {
      detail: "调度正常且没有告警积压时，独立进程从企微获得 60020 并通知回环兜底。重启该进程后冻结心跳，两项故障各通知一次。调度、企微分别恢复后逐项清除。全程未发送业务消息。",
      evidence: [
        { label: "首次独立发现", value: first.reason },
        { label: "兜底回环受理", value: receipts.map((r) => r.check).join("、") + "各 1 次" },
        { label: "复核结果", value: recovered.status },
      ],
    };
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    if (ended) await ended;
    await close(receiver);
    await rm(dir, { recursive: true, force: true });
  }
}
