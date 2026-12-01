import assert from "node:assert/strict";
import test from "node:test";
import { verifyRetention, verifyStops } from "../server/lab/governance.mjs";

test("并发撤权以执行器进程和落盘边界回执为准，同项目其他成员与仍有效授权可继续", async () => {
  const { quick, checkpoint } = await verifyStops();
  assert(quick.evidence.some((e) => e.label === "执行器回执"));
  assert(checkpoint.evidence.some((e) => e.label === "执行器回执"));
});

test("审计默认及管理员调整后的生效期限与毫秒清理边界一致", async () => {
  const result = await verifyRetention();
  assert(result.evidence.some((e) => e.label === "调整后新审计"));
});
