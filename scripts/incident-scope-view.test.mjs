import assert from "node:assert/strict";
import test from "node:test";
import { incidentScopeView } from "../src/domain/incident-scope-view.ts";

const domain = "compute.example.org";
const site = (name, ip) => ({name, addresses: [{label: "公网 IP", ip}], sources: ["Nginx 站点配置"]});
const alert = {
  project: "compute", target: "tls-compute", status: "处理中",
  guide: {strategy: "核对续签回执", steps: ["查询公网 DNS", "重新续签"]},
  location: {scope: "entry", certificate: true, objectName: domain, domain, projectName: "算力系统",
    hosts: [site("主入口", "192.0.2.11"), site("备用入口", "192.0.2.12")],
    entries: [
      {label: "登记入口", value: domain, role: "entry"},
      {label: "签发执行器 IP", value: "192.0.2.22", role: "issuer"},
    ]}
};

test("告警列表与总览优先显示同名站点主机、其他匹配数及第一步，详情保留各自角色", () => {
  const compact = incidentScopeView(alert);
  assert.equal(compact.project, "算力系统");
  assert.equal(compact.object, domain);
  assert.equal(compact.step, "查询公网 DNS");
  assert.equal(compact.locations.length, 1);
  assert.match(compact.locations[0], /主入口.*192\.0\.2\.11.*Nginx.*另有 1 项/);
  const full = incidentScopeView(alert, true);
  assert.deepEqual(full.locations, [
    "服务器 主入口 · 公网 IP 192.0.2.11 · Nginx 站点配置",
    "服务器 备用入口 · 公网 IP 192.0.2.12 · Nginx 站点配置",
    "签发执行器 IP 192.0.2.22",
    "证书部署入口待核对",
  ]);
});

test("未定位主机和云账号级告警显示证据边界，已结案的列表不提示下一步", () => {
  const unknown = {...alert, location: undefined, status: "已解除"};
  assert.deepEqual(incidentScopeView(unknown), {
    project: "compute", objectLabel: "监控对象编号", object: "tls-compute · 业务对象待核对", locations: ["服务器与 IP 待核对"], step: undefined,
  });
  const account = {...alert, location: {scope: "account", hosts: [], entries: []}};
  assert.equal(incidentScopeView(account).objectLabel, "云账号");
  assert.deepEqual(incidentScopeView(account).locations, ["云账号级 · 未定位到单台服务器及 IP"]);
});

test("服务告警同时显示业务名与入口域名，列表优先绑定主机并保留无分步方案的指引", () => {
  const service = {...alert, guide: {strategy: "核对上游", steps: []}, location: {
    ...alert.location, objectName: "计算接口", hosts: [
      ...alert.location.hosts, {name: "运算节点", addresses: [], sources: ["服务或采集绑定"]},
    ],
  }};
  const compact = incidentScopeView(service);
  assert.equal(compact.object, "计算接口 · " + domain);
  assert.equal(compact.step, "核对上游");
  assert.deepEqual(compact.locations, ["服务器 运算节点 · IP 待核对 · 服务或采集绑定"]);
});
