import test from "node:test";
import {
  verifyAccessAndCosts,
  verifyMonitoring,
  verifyGovernanceBranches,
  verifyContinuity,
  verifyRepairOutcomes,
} from "../server/lab/acceptance.mjs";
import { verifyPeriodicRecovery } from "../server/lab/periodic-recovery.mjs";
import { verifyRiskScopes } from "../server/lab/risk-scopes.mjs";
test("两组风险监测范围独立启用与巡检", verifyRiskScopes);
test("既有申请、交接、费用与审计可见范围", verifyAccessAndCosts);
test("纳管覆盖、告警分级和通知受理计时", verifyMonitoring);
test("证书、域名和镜像治理分支", verifyGovernanceBranches);
test("漏跑、历史待办迁移和观测有效期", verifyContinuity);
test("不同修复结果均按独立业务复查处置", verifyRepairOutcomes);

test("真实调度重启后合并漏跑、跨进程去重且不重放写任务", async () => {
  await verifyPeriodicRecovery();
});
