import { createHash } from "node:crypto";
import type { Workspace, Resource } from "../src/domain/model.ts";
import { signRpc, type AliCredentials } from "./aliyun.ts";
import type { LiveConfig } from "./config.ts";
import { Problem } from "./rules.ts";
export const readCredentials = (): AliCredentials => ({
  id: process.env.OPS_ECS_READ_KEY_ID ?? "",
  secret: process.env.OPS_ECS_READ_KEY_SECRET ?? "",
  token: process.env.OPS_ECS_READ_STS_TOKEN,
});
export async function readCloudRpc(
  host: string,
  action: string,
  version: string,
  params: Record<string, string>,
  request: typeof fetch,
  credentials: AliCredentials = readCredentials(),
) {
  const { url, headers } = signRpc(
    host,
    action,
    version,
    params,
    credentials,
  );
  const res = await request(url, {
    method: "POST",
    headers,
    redirect: "error",
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw Error("只读接口返回 HTTP " + res.status);
  return res.json();
}
export async function confirmAccount(
  account: string,
  request: typeof fetch = fetch,
) {
  const identity = await readCloudRpc(
    "sts.aliyuncs.com",
    "GetCallerIdentity",
    "2015-04-01",
    {},
    request,
  );
  if (identity.AccountId !== account)
    throw Error("账号身份与指定测试账号不符。");
}
export type BillLine = {
  id: string;
  instance: string;
  amount: number;
  product: string;
  currency: string;
};
export async function readBill(
  c: LiveConfig,
  cycle: string,
  request: typeof fetch = fetch,
): Promise<BillLine[]> {
  if (!c.accountId) throw Error("缺少测试账号标识");
  await confirmAccount(c.accountId, request);
  const lines = new Map<string, BillLine>(),
    seen = new Set<string>();
  let next = "";
  do {
    const json = await readCloudRpc(
      "business.aliyuncs.com",
      "DescribeInstanceBill",
      "2017-12-14",
      {
        BillingCycle: cycle,
        Granularity: "MONTHLY",
        IsBillingItem: "false",
        MaxResults: "300",
        BillOwnerId: c.accountId,
        ...(next ? { NextToken: next } : {}),
      },
      request,
    );
    if (
      json.Success !== true ||
      json.Data?.BillingCycle !== cycle ||
      String(json.Data.AccountID) !== c.accountId ||
      !Array.isArray(json.Data.Items)
    )
      throw Error("账期、账号或明细返回无效");
    for (const row of json.Data.Items) {
      if (row.OwnerID && String(row.OwnerID) !== c.accountId)
        throw Error("账单返回了范围外的资源归属账号");
      if (
        row.Currency !== "CNY" ||
        typeof row.PretaxAmount !== "number" ||
        !Number.isFinite(row.PretaxAmount)
      )
        throw Error("人民币应付金额不可核验");
      const dims = [
        "BillAccountID",
        "OwnerID",
        "InstanceID",
        "ProductCode",
        "ProductType",
        "CommodityCode",
        "BizType",
        "SubscriptionType",
        "Item",
        "BillingType",
        "BillingItemCode",
        "BillingDate",
        "PipCode",
        "Currency",
        "CostUnit",
        "Region",
        "Zone",
      ];
      const id = createHash("sha256")
        .update(JSON.stringify([cycle, ...dims.map((k) => row[k] ?? "")]))
        .digest("hex");
      const line = {
        id,
        instance: String(row.InstanceID ?? ""),
        product: String(row.ProductName || row.ProductCode || "云资源").slice(
          0,
          100,
        ),
        amount: row.PretaxAmount,
        currency: row.Currency,
      };
      if (lines.has(id) && lines.get(id)!.amount !== line.amount)
        throw Error("账单维度相同但金额冲突，需要核查原始明细");
      lines.set(id, line);
    }
    next = json.Data.NextToken || "";
    if (next && (seen.has(next) || seen.size >= 250))
      throw Error("分页异常或账单超出本地核对范围");
    seen.add(next);
  } while (next);
  return [...lines.values()];
}
export function saveBill(
  s: Workspace,
  c: LiveConfig,
  cycle: string,
  lines: BillLine[],
  at: number,
) {
  const prefix = "bill/" + cycle + "/";
  const unique = new Map<string, BillLine>();
  for (const l of lines) {
    if (
      unique.has(l.id) &&
      JSON.stringify(unique.get(l.id)) !== JSON.stringify(l)
    )
      throw new Problem("重复账单明细不一致。");
    unique.set(l.id, l);
  }
  const rows: Resource[] = [];
  for (const l of unique.values()) {
    const owners = [
      ...new Set(
        (c.ecs ?? [])
          .filter((x) => x.instances.includes(l.instance))
          .map((x) => x.project),
      ),
    ];
    const project = owners.length === 1 ? owners[0] : "@account",
      label =
        owners.length === 1 ? "项目独享" : owners.length ? "共享" : "未归属";
    for (const group of [
      "账号账单",
      ...(l.instance ? ["实例账单"] : []),
      ...(owners.length === 1 ? ["项目账单"] : []),
    ]) {
      rows.push({
        id: prefix + group + "/" + l.id,
        module: "costs",
        group,
        project,
        owner:
          project === "@account"
            ? "账号负责人"
            : c.projects.find((p) => p.id === project)!.owner,
        name: l.product,
        code: l.id,
        amount: l.amount,
        time: at,
        status: label,
        tone: "info",
        fields: [
          ["统计区间", cycle],
          ["云实例", l.instance || "待归属"],
          ["金额口径", "人民币应付金额"],
          ["归属口径", label],
          ["来源", "阿里云 BSS · DescribeInstanceBill"],
          ["观测时间", new Date(at).toISOString()],
        ],
      });
    }
  }
  s.resources = [
    ...s.resources.filter((r) => !r.id.startsWith(prefix)),
    ...rows,
  ];
}
export { risk } from "./cloud-risk.ts";
