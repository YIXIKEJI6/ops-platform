import { createHash, createHmac, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { Resource, Workspace } from "../src/domain/model.ts";
import type { LiveConfig } from "./config.ts";

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const encode = (s: string) =>
  encodeURIComponent(s).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
export interface AliCredentials {
  id: string;
  secret: string;
  token?: string;
}
export function signRpc(
  host: string,
  action: string,
  version: string,
  fields: Record<string, string>,
  credentials: AliCredentials,
) {
  const query = Object.keys(fields)
    .sort()
    .map((k) => encode(k) + "=" + encode(fields[k]))
    .join("&");
  const headers: Record<string, string> = {
    host,
    "x-acs-action": action,
    "x-acs-version": version,
    "x-acs-date": new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    "x-acs-content-sha256": digest(""),
    "x-acs-signature-nonce": randomUUID(),
  };
  if (credentials.token) headers["x-acs-security-token"] = credentials.token;
  const names = Object.keys(headers).sort(),
    signed = names.join(";");
  const canonical = [
    "POST",
    "/",
    query,
    names.map((k) => k + ":" + headers[k] + "\n").join(""),
    signed,
    digest(""),
  ].join("\n");
  const algorithm = "ACS3-HMAC-SHA256";
  const signature = createHmac("sha256", credentials.secret)
    .update(algorithm + "\n" + digest(canonical))
    .digest("hex");
  headers.authorization =
    algorithm +
    " Credential=" +
    credentials.id +
    ",SignedHeaders=" +
    signed +
    ",Signature=" +
    signature;
  return { url: "https://" + host + "/?" + query, headers };
}
export const inventoryReady = () =>
  Boolean(
    process.env.OPS_ECS_READ_KEY_ID && process.env.OPS_ECS_READ_KEY_SECRET,
  );
type AddressList = { IpAddress?: string[] };
export type CloudInstance = {
  InstanceId: string;
  InstanceName?: string;
  InstanceType?: string;
  Status?: string;
  ZoneId?: string;
  ExpiredTime?: string;
  InstanceChargeType?: string;
  InternetMaxBandwidthIn?: number;
  InnerIpAddress?: AddressList;
  VpcAttributes?: { PrivateIpAddress?: AddressList };
  PublicIpAddress?: AddressList;
  EipAddress?: { IpAddress?: string };
};

function addressList(value: AddressList | undefined) {
  return Array.isArray(value?.IpAddress) ? value.IpAddress : [];
}

function ipFields(instance: CloudInstance): Resource["fields"] {
  const format = (ips: unknown[]) => [...new Set(ips.filter((ip) => typeof ip === "string" && isIP(ip)))].join("、");
  const privateIp = format([...addressList(instance.VpcAttributes?.PrivateIpAddress), ...addressList(instance.InnerIpAddress)]);
  const publicIp = format([...addressList(instance.PublicIpAddress), instance.EipAddress?.IpAddress]);
  const fields: Resource["fields"] = [];
  if (privateIp) fields.push(["私网 IP", privateIp]);
  if (publicIp) fields.push(["公网 IP", publicIp]);
  return fields;
}
export async function sampleInstances(
  region: string,
  ids: string[],
  request: typeof fetch = fetch,
): Promise<CloudInstance[]> {
  if (!inventoryReady()) throw Error("ECS 只读凭据待配置");
  const creds = {
    id: process.env.OPS_ECS_READ_KEY_ID!,
    secret: process.env.OPS_ECS_READ_KEY_SECRET!,
    token: process.env.OPS_ECS_READ_STS_TOKEN,
  };
  const { url, headers } = signRpc(
    "ecs." + region + ".aliyuncs.com",
    "DescribeInstances",
    "2014-05-26",
    {
      RegionId: region,
      InstanceIds: JSON.stringify(ids),
      PageSize: String(Math.max(10, ids.length)),
    },
    creds,
  );
  const response = await request(url, {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(8500),
    redirect: "error",
  });
  if (!response.ok) throw Error("ECS 只读接口返回 HTTP " + response.status);
  const result = await response.json();
  if (!Array.isArray(result.Instances?.Instance))
    throw Error("ECS 未返回可识别的实例清单");
  return result.Instances.Instance.filter((r: CloudInstance) =>
    ids.includes(r.InstanceId),
  );
}

export type CloudBatch = {
  project: string;
  region: string;
  ids: string[];
  observed?: CloudInstance[];
  issue?: string;
};
export async function collectInventory(c: LiveConfig): Promise<CloudBatch[]> {
  const batches: CloudBatch[] = [];
  for (const item of c.ecs ?? []) {
    for (let i = 0; i < item.instances.length; i += 50) {
      const ids = item.instances.slice(i, i + 50);
      try {
        batches.push({
          project: item.project,
          region: item.region,
          ids,
          observed: await sampleInstances(item.region, ids),
        });
      } catch (err) {
        batches.push({
          project: item.project,
          region: item.region,
          ids,
          issue:
            err instanceof Error && err.message.startsWith("ECS ")
              ? err.message
              : "连接未完成，未取得最新云侧观测",
        });
      }
    }
  }
  return batches;
}
export function storeInventory(
  s: Workspace,
  c: LiveConfig,
  batches: CloudBatch[],
  now: number,
) {
  for (const batch of batches) {
    const p = c.projects.find((p) => p.id === batch.project)!;
    let missing = 0;
    for (const id of batch.ids) {
      const observed = batch.observed?.find((r) => r.InstanceId === id);
      const key = "ecs/" + p.id + "/" + id,
        prior = s.resources.find((r) => r.id === key);
      const code = observed?.Status,
        status =
          code === "Running"
            ? "运行中"
            : code === "Stopped"
              ? "已停止"
              : code || "无数据";
      const r: Resource = {
        id: key,
        module: "resources",
        group: "ECS 主机",
        project: p.id,
        code: id,
        name: observed?.InstanceName || prior?.name || id,
        owner: p.owner,
        time: now,
        status,
        tone: code === "Running" ? "good" : "warn",
        fields: [
          ["地域", batch.region],
          ...(observed ? ipFields(observed) :
            (prior?.fields ?? []).filter(([label]) => label === "私网 IP" || label === "公网 IP")),
          [
            "可用区",
            observed?.ZoneId ||
              prior?.fields.find(([k]) => k === "可用区")?.[1] ||
              "待核实",
          ],
          [
            "规格",
            observed?.InstanceType ||
              prior?.fields.find(([k]) => k === "规格")?.[1] ||
              "待核实",
          ],
          [
            "最近成功读取",
            observed
              ? new Date(now).toISOString()
              : prior?.fields.find(([k]) => k === "最近成功读取")?.[1] ||
                "暂无",
          ],
          ["来源", "阿里云 ECS · DescribeInstances"],
          [
            "观测依据",
            observed
              ? "云侧实例状态 " + status
              : batch.issue || "本次返回中没有该预期实例",
          ],
        ],
      };
      if (observed?.ExpiredTime)
        r.fields.push(["云侧到期时间", observed.ExpiredTime]);
      if (!observed) missing++;
      if (prior) Object.assign(prior, r);
      else s.resources.push(r);
    }
    s.runs.unshift({
      id: "ECS-" + randomUUID(),
      project: p.id,
      name: "同步 ECS 清单",
      target: batch.region,
      planned: now,
      at: now,
      result: missing ? "异常" : "成功",
      detail:
        "核对 " +
        batch.ids.length +
        " 台已配置实例，" +
        missing +
        " 台缺少有效观测。",
    });
  }
  s.runs = s.runs.slice(0, 600);
}
