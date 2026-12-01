import assert from "node:assert/strict";
import test from "node:test";
import { emptyWorkspace } from "../src/domain/model.ts";
import { recordDomainSnapshot } from "../server/import-domain-snapshot.ts";
import {
  incidentDomainEvidence,
  projectDomainRecords,
  storeEndpointCertificate,
} from "../server/domain-inventory.ts";
import { visibleData } from "../server/access.ts";
import { incidentGuide } from "../server/incident-guide.ts";

const hostId = "i-readonly",
  region = "cn-shanghai",
  project = "p",
  name = "app.example.test",
  external = "check.example.test",
  stamp = Date.now() - 30000;
const fp = "a".repeat(64),
  expired = { fingerprint: fp, expires: stamp - 1000 };
const probe = (domain) => ({
  project,
  target: domain,
  url: "https://" + domain + "/health",
  rule: "HTTP 健康检查",
  seconds: 300,
  level: "关键",
});
const cfg = {
  operator: "reader",
  readers: [project],
  projects: [{ id: project, name: "算力", owner: "", backup: "" }],
  ecs: [{ project, region, instances: [hostId] }],
  probes: [probe(external)],
};
function receipt(at = stamp) {
  const site = {
    source: "nginx",
    domain: name,
    files: ["/etc/nginx/conf.d/site.conf"],
  };
  return {
    kind: "nginx-sites",
    at,
    instanceId: hostId,
    region,
    sources: [
      {
        source: "nginx",
        complete: true,
        configFiles: 2,
        serverBlocks: 2,
        unnamedBlocks: 0,
        published: [80, 443],
      },
    ],
    sites: [
      { ...site, ports: [80], certs: [], served: {} },
      { ...site, ports: [443], certs: [expired], served: { 443: fp } },
    ],
    dns: { [name]: null, [external]: true },
  };
}
function records(s, config = cfg, can = () => true) {
  const view = structuredClone(s);
  projectDomainRecords(view, config, can);
  assert.equal(view.nginxInventories, undefined);
  assert.equal(view.endpointCertificates, undefined);
  return view.resources.filter((r) => r.module === "domains");
}
const attr = (r, k) => new Map(r.fields).get(k);
test("同域名的主机监听和公网证书均新鲜、指纹一致且 DNS 包含本机时定位到容器", () => {
  const s=emptyWorkspace(stamp), origin="https://"+external;
  const c={...cfg,sshMonitors:[{project,instanceId:hostId,seconds:120,nginx:{seconds:600,origins:[origin]}}]};
  const at=Date.now(), p=c.probes[0];
  const evidence={...receipt(at),listeners:[{origin,source:"nginx",port:443,containerPort:443,fingerprint:fp}]};
  const host={id:"ecs/"+project+"/"+hostId,project,code:hostId,sshMonitor:{status:"采集中",lastRead:at}};
  s.resources.push(host);
  recordDomainSnapshot(s,c,project,evidence,at);
  storeEndpointCertificate(s,p,{at,leaf:expired,trusted:false,matchesName:false});
  const select=(rows)=>rows.find((r)=>r.name===external && r.group==="证书续期");
  assert.match(attr(select(records(s,c)),"建议核对位置"),/nginx · 端口 443/);
  const a={project,target:p.target,rule:p.rule,observations:[{status:"异常",detail:"HTTPS 的 TLS 证书已过期"}]};
  assert.match(incidentGuide(a,c,records(s,c)).strategy,/i-readonly · nginx/);
  assert.equal(attr(select(records(s,c,(_p,t)=>t!==hostId)),"建议核对位置"),undefined);
  assert.equal(attr(select(records(s,{...c,sshMonitors:[]})),"建议核对位置"),undefined);
  for (const state of [{status:"等待解锁",lastRead:at},{status:"采集中",lastRead:at-3600000},{status:"采集中",lastRead:at,nginxIssue:"读数不全"}]) {
    host.sshMonitor=state;
    assert.equal(attr(select(records(s,c)),"建议核对位置"),undefined);
  }
  host.sshMonitor={status:"采集中",lastRead:at};
  const update=(n,changes)=>recordDomainSnapshot(s,c,project,{...evidence,...changes,at:at+n},at+n);
  update(1,{dns:{[external]:false}});
  assert.equal(attr(select(records(s,c)),"建议核对位置"),undefined);
  update(2,{listeners:[{...evidence.listeners[0],fingerprint:"b".repeat(64)}]});
  assert.match(attr(select(records(s,c)),"同域名入口核对"),/指纹不同/);
  assert.equal(attr(select(records(s,c)),"建议核对位置"),undefined);
  update(3,{listeners:[]});
  assert.match(attr(select(records(s,c)),"同域名入口核对"),/未取得.*映射/);
  for (const invalid of [{origin:"https://other.test"},{source:"another"},{port:8080},{fingerprint:"malformed"}])
    assert.throws(()=>update(4,{listeners:[{...evidence.listeners[0],...invalid}]}),/主机入口/);
});
test("域名来自生效配置入口，HTTP 和 HTTPS 合并；DNS 指向实例的登记入口不会冒充具名绑定", () => {
  const s = emptyWorkspace(stamp);
  recordDomainSnapshot(s, cfg, project, receipt());
  const old = receipt(stamp - 1000);
  old.sites = [];
  recordDomainSnapshot(s, cfg, project, old);
  const rows = records(s),
    bindings = rows.filter((r) => r.group === "域名绑定");
  assert.equal(bindings.length, 2);
  assert.match(
    attr(
      bindings.find((r) => r.name === name),
      "目标绑定",
    ),
    /80 \/ 443/,
  );
  const entry = bindings.find((r) => r.name === external);
  assert.equal(entry.status, "已登记入口");
  assert.match(attr(entry, "目标绑定"), /未见同名/);
  assert.match(attr(entry, "ECS 侧 DNS 核对"), /包含此 ECS/);
  const cert = rows.find((r) => r.group === "证书续期" && r.name === name);
  assert.equal(cert.status, "已过期");
  assert.match(attr(cert, "本机 TLS 核对"), /指纹一致/);
  assert.equal(
    rows.some((r) => r.action || r.execution),
    false,
  );
  const partial = receipt(stamp + 1000);
  partial.sources[0].complete = false;
  assert.throws(() => recordDomainSnapshot(s, cfg, project, partial), /上次/);
  const later = receipt(stamp + 2000);
  later.sites = [];
  later.sources[0].unnamedBlocks = 2;
  recordDomainSnapshot(s, cfg, project, later);
  assert.equal(
    records(s).some((r) => r.name === name),
    false,
  );
});
test("入口证书观察能从过期更新到新证书，失败、乱序和取消登记均保留真实语义", () => {
  const s = emptyWorkspace(stamp),
    p = cfg.probes[0];
  const current = () => records(s).find((r) => r.group === "证书续期");
  assert.equal(current().status, "待采集");
  storeEndpointCertificate(s, p, {
    at: stamp,
    leaf: expired,
    trusted: false,
    matchesName: true,
  });
  assert.equal(current().status, "已过期");
  storeEndpointCertificate(s, p, {
    at: stamp + 1000,
    leaf: { expires: stamp + 90 * 86400000, fingerprint: "b".repeat(64) },
    trusted: true,
    matchesName: true,
  });
  storeEndpointCertificate(s, p, { at: stamp, leaf: expired, trusted: false });
  assert.equal(current().status, "未到期");
  storeEndpointCertificate(s, p, { at: stamp + 2000 });
  assert.equal(current().status, "未取得证书");
  assert.equal(records(s, { ...cfg, probes: [] }).length, 0);
});
test("同一域名合并主机与巡检证据，始终沿用域名、实例、巡检目标和项目的可见范围", () => {
  const s = emptyWorkspace(stamp),
    c = { ...cfg, probes: [probe(name)] };
  recordDomainSnapshot(s, c, project, receipt());
  assert.equal(records(s, c).filter((r) => r.group === "域名绑定").length, 1);
  assert.equal(
    records(s, c, (_p, t) => t !== hostId).find((r) => r.group === "域名绑定")
      .status,
    "已登记入口",
  );
  assert.deepEqual(
    records(s, c, (_p, t) => t !== name),
    [],
  );
  assert.throws(
    () =>
      recordDomainSnapshot(s, c, project, { ...receipt(), region: "cn-other" }),
    /地域/,
  );
  const empty = structuredClone(s);
  visibleData(empty, { ...c, readers: [] });
  assert.equal(empty.nginxInventories, undefined);
  assert.equal(
    empty.resources.some((r) => r.module === "domains"),
    false,
  );
});

test("证书复用可以追溯到具名站点，受限站点的名称不会出现在巡检详情", () => {
  const s = emptyWorkspace(stamp);
  recordDomainSnapshot(s, cfg, project, receipt());
  storeEndpointCertificate(s, probe(external), {
    at: stamp,
    leaf: expired,
    trusted: false,
    matchesName: false,
  });
  const view = records(s);
  const row = view.find((r) => r.name === external && r.group === "域名绑定");
  assert.equal(attr(row, "证书状态"), "已过期");
  assert.equal(attr(row, "域名与证书匹配"), "不匹配");
  assert.ok(attr(row, "主机证书比对").includes(name));
  const restricted = records(s, cfg, (_p, target) => target !== name);
  assert.ok(!JSON.stringify(restricted).includes(name));
});

test("Codex 只取得本单匹配的可见证据，重复采样延续建议，权限或事实变化后隐藏旧建议", () => {
  const s = emptyWorkspace(stamp);
  const p = probe(external);
  const incident = {
    id: "LIVE-1",
    project,
    target: p.target,
    rule: p.rule,
    analysis: "同一张证书",
  };
  s.incidents.push(incident);
  recordDomainSnapshot(s, cfg, project, receipt());
  const reading = {
    at: stamp,
    leaf: expired,
    trusted: false,
    matchesName: false,
  };
  storeEndpointCertificate(s, p, reading);
  const projected = (c = cfg) => {
    const view = structuredClone(s);
    visibleData(view, c);
    return view;
  };
  const rows = projected().resources;
  const ctx = incidentDomainEvidence(incident, cfg, rows);
  assert.ok(JSON.stringify(ctx.evidence).includes(name));
  assert.ok(!JSON.stringify(ctx.evidence).includes(hostId));
  assert.equal(
    incidentDomainEvidence({ ...incident, rule: "另一条规则" }, cfg, rows),
    undefined,
  );
  assert.equal(
    incidentDomainEvidence({ ...incident, project: "其他" }, cfg, rows),
    undefined,
  );
  incident.analysisEvidenceHash = ctx.hash;
  storeEndpointCertificate(s, p, { ...reading, at: stamp + 1000 });
  assert.equal(projected().incidents[0].analysis, incident.analysis);
  assert.equal(projected({ ...cfg, ecs: [] }).incidents[0].analysis, undefined);
  storeEndpointCertificate(s, p, {
    at: stamp + 2000,
    leaf: { ...expired, expires: stamp + 90 * 86400000 },
    trusted: true,
    matchesName: true,
  });
  assert.equal(projected().incidents[0].analysis, undefined);
});
