import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { accountStore } from "../db.ts";
import { monitoringView, monitorRuleAction } from "../monitoring.ts";
import { listen, close } from "./fixtures.mjs";
import { workstation } from "./governance.mjs";

export async function startMonitoringLab(dir) {
  const project = "monitor-lab", instance = "i-monitorfixture", accountId = "1234567800000001";
  const primary = "项目值班人", backup = "后备值守", finance = "费用负责人", resource = "资源负责人";
  const config = {
    accountId, keyMinutes: 15, urgentMinutes: 5, administrators: ["联调管理员"], operator: "联调管理员",
    contacts: {
      联调管理员: { userId: "demo-admin" }, 项目值班人: { userId: "demo-primary" },
      后备值守: { userId: "demo-backup" }, 费用负责人: { userId: "demo-finance" }, 资源负责人: { userId: "demo-resource" },
    },
    projects: [{ id: project, name: "联调项目", owner: primary, backup }],
    ecs: [{ project, region: "cn-hangzhou", instances: [instance], cloudMonitor: true }],
    routes: [],
    roleGrants: [
      ...["view", "operate", "cost"].map((operation) => ({ member: finance, project, target: accountId, operation })),
      ...["view", "operate"].map((operation) => ({ member: resource, project, target: instance, operation })),
    ],
  };
  const calls = [], messages = [];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const action = req.headers["x-acs-action"];
    const reply = (body, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers["x-lab-transport"] !== "fixture") return reply({}, 403);
    if (action) {
      calls.push(action);
      if (!/^ACS3-HMAC-SHA256 Credential=fixture-only,/.test(req.headers.authorization ?? "")) return reply({}, 403);
    }
    if (action === "GetCallerIdentity") return reply({ AccountId: accountId });
    if (action === "QueryAccountBalance")
      return reply({ Code: "200", Success: true, Data: { AvailableAmount: "68.20", Currency: "CNY" } });
    if (action === "DescribeInstances") return reply({ Instances: { Instance: [{
      InstanceId: instance, InstanceName: "联调 ECS", Status: "Running", ZoneId: "cn-hangzhou-a",
      InstanceChargeType: "PrePaid", ExpiredTime: new Date(Date.now() + 3 * 86400000 - 60000).toISOString(),
      InternetMaxBandwidthIn: 100, PublicIpAddress: { IpAddress: ["192.0.2.20"] },
    }] } });
    if (action === "DescribeInstanceMonitorData") {
      if (url.searchParams.get("InstanceId") !== instance || url.searchParams.get("Period") !== "60") return reply({}, 400);
      const end = Date.parse(url.searchParams.get("EndTime"));
      return reply({ MonitorData: { InstanceMonitorData: Array.from({ length: 9 }, (_, i) => ({
        InstanceId: instance, TimeStamp: new Date(end - (9 - i) * 60000).toISOString(),
        InternetRX: 86 * 60000,
      })) } });
    }
    if (action === "DescribeMetricList") {
      const end = Math.floor(Date.now() / 60000) * 60000;
      const average = url.searchParams.get("MetricName") === "memory_usedutilization" ? 82 : 40;
      return reply({ Code: "200", Success: true, Datapoints: JSON.stringify(Array.from({ length: 9 }, (_, i) => ({
        instanceId: instance, userId: accountId, timestamp: end - (8 - i) * 60000, Average: average,
      }))) });
    }
    if (url.pathname.endsWith("/cgi-bin/gettoken"))
      return reply({ errcode: 0, access_token: "isolated-token", expires_in: 7200 });
    if (url.pathname.endsWith("/cgi-bin/message/send")) {
      let body = "";
      for await (const chunk of req) body += chunk;
      messages.push(JSON.parse(body));
      return reply({ errcode: 0, msgid: "isolated-" + randomUUID() });
    }
    return reply({}, 404);
  });
  try {
    const state = accountStore(dir, accountId);
    try {
      state.change("live", (s) => {
        for (const rule of monitoringView(s, config).rules) {
          const owner = rule.metric === "renewal" ? resource : ["balance", "arrears", "billingGap"].includes(rule.metric) ? finance : "";
          if (owner) monitorRuleAction(s, config, { ...rule, owner, backup: "", expected: rule.version }, Date.now() - 1000, false);
        }
      });
    } finally { state.close(); }
    const port = await listen(server);
    const token = randomBytes(32).toString("hex");
    const app = await workstation(dir, config, config.operator, token, undefined, true, {
      url: "http://127.0.0.1:" + port, cloudRead: true,
    });
    return { ...app, project, instance, token, calls, messages,
      stop: async () => { await app.stop(); await close(server); },
      snapshot: async () => (await fetch(app.origin + "/api/state?mode=live")).json(),
    };
  } catch (error) {
    await close(server);
    throw error;
  }
}
