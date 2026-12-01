import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { signRpc, type AliCredentials } from "./aliyun.ts";
export type OosBinding = {
  accountId: string;
  region: string;
  project: string;
  resource: string;
  operations: Record<
    string,
    {
      template: string;
      version: string;
      parameters: Record<string, unknown>;
      entries?: Record<string, Record<string, unknown>>;
    }
  >;
};
export async function runOos(
  binding: OosBinding,
  b: Record<string, unknown>,
  creds: AliCredentials,
  request: typeof fetch = fetch,
) {
  const op = String(b.operation),
    route = binding.operations[op];
  if (
    !route ||
    !Object.hasOwn(binding.operations, op) ||
    b.project !== binding.project ||
    b.resource !== binding.resource ||
    !/^\d{8,24}$/.test(binding.accountId) ||
    !/^([a-z]{2})-[a-z0-9-]+$/.test(binding.region) ||
    !creds.id ||
    !creds.secret ||
    !/^[-_A-Za-z0-9]{1,200}$/.test(route.template) ||
    !/^v[1-9]\d*$/.test(route.version)
  )
    throw Error("OOS 模板、版本、身份或对象未登记");
  if (op !== "inspect" && (typeof b.attemptId !== "string" || !b.attemptId))
    throw Error("缺少执行编号");
  if (
    route.entries &&
    (!b.target || !Object.hasOwn(route.entries, String(b.target)))
  )
    throw Error("目标入口未授权");
  const rpc = async (
    host: string,
    action: string,
    version: string,
    params: Record<string, string>,
  ) => {
    const { url, headers } = signRpc(host, action, version, params, creds),
      res = await request(url, {
        method: "POST",
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(7000),
      });
    if (!res.ok) throw Error("OOS 或身份核验返回 HTTP " + res.status);
    return res.json();
  };
  const identity = await rpc(
    "sts.aliyuncs.com",
    "GetCallerIdentity",
    "2015-04-01",
    {},
  );
  if (identity.AccountId !== binding.accountId)
    throw Error("OOS 执行身份与指定账号不符");
  const host = "oos." + binding.region + ".aliyuncs.com",
    version = "2019-06-01";
  const params = JSON.stringify({
    ...route.parameters,
    ...(route.entries?.[String(b.target)] ?? {}),
  });
  const token = createHash("sha256")
    .update(
      JSON.stringify([
        binding.project,
        binding.resource,
        op,
        b.attemptId ?? Date.now(),
        params,
      ]),
    )
    .digest("hex");
  const base = { RegionId: binding.region },
    started = await rpc(host, "StartExecution", version, {
      ...base,
      TemplateName: route.template,
      TemplateVersion: route.version,
      Parameters: params,
      ClientToken: token,
      Mode: "Automatic",
      SafetyCheck: "ConfirmEveryHighRiskAction",
    });
  const executionId = started.Execution?.ExecutionId;
  if (
    typeof executionId !== "string" ||
    !/^exec-[a-zA-Z0-9-]+$/.test(executionId)
  )
    throw Error("缺少云侧执行编号");
  // 模板的执行回执与业务恢复分别由云任务和工作台的独立检查确认。
  let x = started.Execution;
  const end = Date.now() + 90000;
  while (x.Status !== "Success") {
    if (
      [
        "Failed",
        "Cancelled",
        "Canceled",
        "WaitingForConfirm",
        "WaitingForInput",
        "Paused",
      ].includes(x.Status) ||
      Date.now() > end
    )
      throw Error("云侧任务需核对 " + executionId);
    await new Promise((r) => setTimeout(r, 1500));
    const result = await rpc(host, "ListExecutions", version, {
      ...base,
      ExecutionId: executionId,
    });
    x = (result.Executions ?? []).find(
      (v: { ExecutionId: string }) => v.ExecutionId === executionId,
    );
    if (!x) throw Error("云侧任务记录暂不可确认");
  }
  if (x.TemplateName !== route.template || x.TemplateVersion !== route.version)
    throw Error("云侧模板与授权不符");
  if (op !== "inspect") return { accepted: true, executionId };
  const out = typeof x.Outputs === "string" ? JSON.parse(x.Outputs) : x.Outputs;
  if (
    !out ||
    typeof out !== "object" ||
    out.project !== binding.project ||
    out.resource !== binding.resource ||
    !Number.isSafeInteger(out.observedAt) ||
    Math.abs(Date.now() - out.observedAt) > 60000
  )
    throw Error("云侧核验输出缺少新鲜的对象证据");
  return out;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const config = JSON.parse(await readFile(process.argv[2], "utf8"));
    let input = "";
    for await (const b of process.stdin) {
      input += b;
      if (input.length > 16384) throw Error("输入过大");
    }
    const data = await runOos(config, JSON.parse(input), {
      id: process.env.OPS_OOS_KEY_ID ?? "",
      secret: process.env.OPS_OOS_KEY_SECRET ?? "",
      token: process.env.OPS_OOS_STS_TOKEN,
    });
    process.stdout.write(JSON.stringify(data));
  } catch {
    console.error("指定的云侧执行或复查尚未完成。");
    process.exitCode = 1;
  }
}
