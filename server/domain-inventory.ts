import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { checkServerIdentity, connect } from "node:tls";
import type {
  DomainLeaf,
  EndpointCertificate,
  Incident,
  NginxInventory,
  Resource,
  Workspace,
} from "../src/domain/model.ts";
import type { LiveConfig } from "./config.ts";
import type { Probe } from "./probes.ts";

export const domainName = (value: string) =>
  typeof value === "string" &&
  value.length <= 253 &&
  /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(
    value,
  );

function endpointOf(url: string) {
  const u = new URL(url);
  const hostname = u.hostname.toLowerCase().replace(/\.$/, "");
  if (
    u.protocol !== "https:" ||
    u.username ||
    u.password ||
    isIP(hostname) ||
    !domainName(hostname) ||
    hostname.includes("*")
  )
    return;
  u.hostname = hostname;
  return u;
}

export const inventoryKey = (project: string, asset: string) =>
  JSON.stringify([project, asset]);
const certificateId = (project: string, domain: string, source: string) =>
  "domain-cert/" + JSON.stringify([project, domain, source]);

// 只取当前操作者在域名页能看到的同一项目、同一巡检入口。每次复测的时间单独传递，
// 用事实内容校验已保存的分析，防止权限收窄之后通过旧摘要读到关联站点。
export function incidentDomainEvidence(
  a: Pick<Incident, "project" | "target" | "rule">,
  c: LiveConfig,
  visible: Resource[],
) {
  const p = c.probes?.find(
    (p) =>
      p.project === a.project && p.target === a.target && p.rule === a.rule,
  );
  if (!p) return;
  const u = endpointOf(p.url);
  if (!u) return;
  const binding = "domain-name/" + inventoryKey(a.project, u.hostname);
  const certificate = certificateId(a.project, u.hostname, u.origin);
  const rows = visible.filter(
    (r) =>
      r.project === a.project &&
      r.module === "domains" &&
      (r.id === binding || r.id === certificate),
  );
  if (!rows.length) return;
  const facts = rows.map((r) => ({
    来源: r.id === binding ? "项目域名绑定清单" : "登记入口的 TLS 握手",
    状态: r.status,
    证据: r.fields.filter(([key]) =>
      (r.id === binding
        ? ["目标绑定", "ECS 侧 DNS 核对"]
        : [
            "到期时间（北京时间）",
            "域名与证书匹配",
            "TLS 信任校验",
            "主机证书比对",
            "同域名入口核对",
            "建议核对位置",
          ]
      ).includes(key),
    ),
  }));
  const evidence = {
    入口: u.origin,
    预期HTTP状态: p.expectedStatus ?? 200,
    还需匹配业务标记: !!(p.expectedText || p.expectedJson),
    自动关单条件: "入口探针取得一次晚于末次异常的有效恢复观测，且告警未暂停复核。",
    记录: facts,
  };
  const times: string[] = [];
  for (const r of rows) {
    if (r.id === certificate && r.time)
      times.push("入口 TLS · " + localDate(r.time));
    if (r.id === binding)
      for (const [key, value] of r.fields) {
        if (key === "主机采集（北京时间）") times.push("Nginx · " + value);
        if (key === "主机入口握手（北京时间）") times.push("主机 TLS · " + value);
        if (key === "DNS 核对对象") {
          const match = value.match(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
          if (match) times.push("ECS 侧 DNS · " + match[0]);
        }
      }
  }
  return {
    unconfirmedBinding: rows.find((r) => r.id === binding && r.status === "已登记入口")?.id,
    evidence: { ...evidence, 采集时间_北京时间: [...new Set(times)] },
    hash: createHash("sha256").update(JSON.stringify(evidence)).digest("hex"),
  };
}

export async function inspectEndpointCertificate(
  url: string,
  signal?: AbortSignal,
): Promise<EndpointCertificate | undefined> {
  const u = endpointOf(url);
  if (!u) return;
  const at = Date.now();
  if (signal?.aborted) return { at };
  return new Promise((done) => {
    // 证书观测可读取过期证书；此连接从不发送 HTTP 请求。服务可用性由启用验证的独立探针判断。
    const socket = connect({
      host: u.hostname,
      servername: u.hostname,
      port: Number(u.port || 443),
      rejectUnauthorized: false,
    });
    let finished = false;
    const end = (reading: EndpointCertificate = { at }) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      done(reading);
    };
    const onAbort = () => end();
    const timer = setTimeout(onAbort, 4200);
    signal?.addEventListener("abort", onAbort, { once: true });
    socket.once("secureConnect", () => {
      const peer = socket.getPeerCertificate();
      const expires = Date.parse(peer.valid_to);
      if (!peer.raw || !Number.isFinite(expires)) return end();
      end({
        at,
        leaf: {
          expires,
          fingerprint: createHash("sha256").update(peer.raw).digest("hex"),
        },
        trusted: socket.authorized,
        matchesName: !checkServerIdentity(u.hostname, peer),
      });
    });
    socket.once("error", onAbort);
    socket.once("close", onAbort);
  });
}

export function storeEndpointCertificate(
  s: Workspace,
  p: Probe,
  reading: EndpointCertificate | undefined,
) {
  if (!reading) return;
  const u = endpointOf(p.url);
  if (!u) return;
  const key = inventoryKey(p.project, u.origin);
  s.endpointCertificates ??= {};
  if ((s.endpointCertificates[key]?.at ?? 0) < reading.at)
    s.endpointCertificates[key] = reading;
}

type Site = NginxInventory["sites"][number];
type HostSite = { host: NginxInventory; site: Site };
type Entry = {
  project: string;
  domain: string;
  owner: string;
  hosts: HostSite[];
  probes: Map<string, Probe[]>;
};
const unique = (v: string[]) => [...new Set(v)].join("、");
const localDate = (t: number) =>
  new Date(t).toLocaleString("sv-SE", {
    timeZone: "Asia/Shanghai",
    hour12: false,
  });
const formatPorts = (v: number[]) =>
  [...new Set(v)].sort((a, b) => a - b).join(" / ") || "未显式指定";
type Fields = Resource["fields"];

function listenerEvidence(
  s: Workspace, c: LiveConfig, hosts: NginxInventory[], project: string,
  origin: string, probes: Probe[], reading: EndpointCertificate | undefined, now: number,
): Fields {
  const fields: Fields = [];
  const same: string[] = [];
  for (const host of hosts) {
    const m = c.sshMonitors?.find((v) => v.project === project && v.instanceId === host.instanceId);
    if (!m?.nginx?.origins.includes(origin)) continue;
    const monitor = s.resources.find((r) => r.project === project && r.id === "ecs/" + project + "/" + host.instanceId)?.sshMonitor;
    const freshHost = monitor?.status === "采集中" && !monitor.nginxIssue && !!monitor.lastRead &&
      now <= monitor.lastRead + (m.seconds + 45) * 1000 &&
      now <= host.at + (m.nginx.seconds + m.seconds + 45) * 1000;
    const freshEntry = reading?.leaf && now <= reading.at + (Math.min(...probes.map((p) => p.seconds)) + 45) * 1000;
    if (!freshHost || !freshEntry) {
      fields.push(["同域名入口核对", "等待本机监听与公网入口的新一轮证书观测。"]);
      continue;
    }
    const listeners = host.listeners?.filter((l) => l.origin === origin) ?? [];
    if (!listeners.length) {
      fields.push(["同域名入口核对", "本机盘点未取得登记端口对应的 Nginx 容器映射。"]);
      continue;
    }
    for (const l of listeners) {
      const where = host.instanceId + " · " + l.source + " · 端口 " + l.port +
        (l.port === l.containerPort ? "" : " → 容器 " + l.containerPort);
      const matches = l.fingerprint === reading!.leaf!.fingerprint;
      fields.push(["同域名入口核对", where + (matches ? " 与公网入口返回同一张证书（SHA-256 一致）。" :
        l.fingerprint ? " 与公网入口返回的证书指纹不同。" : " 未取得本机握手证书。")]);
      if (l.fingerprint) fields.push(["主机入口握手（北京时间）", localDate(host.at)]);
      if (matches && host.dns[new URL(origin).hostname] === true) same.push(where);
    }
  }
  if (same.length === 1) fields.push(["建议核对位置", same[0]]);
  return fields;
}

function certificateRow(
  entry: Entry,
  key: string,
  source: string,
  at: number,
  fields: Fields,
  now: number,
  leaf?: DomainLeaf,
  trusted?: boolean,
): Resource {
  let status = "待采集",
    tone: Resource["tone"] = "muted";
  if (at && !leaf) {
    status = "未取得证书";
    tone = "warn";
  }
  if (leaf) {
    if (leaf.expires <= now) {
      status = "已过期";
      tone = "bad";
    } else if (trusted === false) {
      status = "校验异常";
      tone = "bad";
    } else if (leaf.expires - now <= 30 * 86400000) {
      status = "30 天内到期";
      tone = "warn";
    } else {
      status = "未到期";
      tone = "good";
    }
  }
  return {
    id: certificateId(entry.project, entry.domain, key),
    module: "domains",
    group: "证书续期",
    project: entry.project,
    name: entry.domain,
    code: entry.domain,
    owner: entry.owner,
    status,
    tone,
    time: at,
    fields: [
      ["采集来源", source],
      ["到期时间（北京时间）", leaf ? localDate(leaf.expires) : "待取得证书"],
      ...fields,
      ...(leaf ? [["证书 SHA-256", leaf.fingerprint] as [string, string]] : []),
    ],
  };
}

// 仅从可见的实例、巡检目标和域名生成只读行。原始快照不会出现在浏览器响应中。
export function projectDomainRecords(
  s: Workspace,
  c: LiveConfig,
  canView: (project: string, target: string) => boolean,
  now = Date.now(),
) {
  const byName = new Map<string, Entry>();
  const hostsByProject = new Map<string, NginxInventory[]>();
  const get = (project: string, domain: string) => {
    const key = inventoryKey(project, domain);
    let e = byName.get(key);
    if (!e) {
      e = {
        project,
        domain,
        owner: c.projects.find((p) => p.id === project)?.owner ?? "",
        hosts: [],
        probes: new Map(),
      };
      byName.set(key, e);
    }
    return e;
  };
  for (const cfg of c.ecs ?? []) {
    for (const id of cfg.instances) {
      const host = s.nginxInventories?.[inventoryKey(cfg.project, id)];
      if (!host || host.region !== cfg.region || !canView(cfg.project, id))
        continue;
      const list = hostsByProject.get(cfg.project) ?? [];
      if (list.some((h) => h.instanceId === id)) continue;
      list.push(host);
      hostsByProject.set(cfg.project, list);
      for (const site of host.sites)
        if (canView(cfg.project, site.domain))
          get(cfg.project, site.domain).hosts.push({ host, site });
    }
  }
  for (const p of c.probes ?? []) {
    const u = endpointOf(p.url);
    if (u && canView(p.project, p.target) && canView(p.project, u.hostname)) {
      const probes = get(p.project, u.hostname).probes;
      probes.set(u.origin, [...(probes.get(u.origin) ?? []), p]);
    }
  }
  const rows: Resource[] = [];
  for (const e of byName.values()) {
    const scanned = hostsByProject.get(e.project) ?? [];
    const configSources = new Map<string, HostSite[]>();
    for (const pair of e.hosts) {
      const key = inventoryKey(pair.host.instanceId, pair.site.source);
      const set = configSources.get(key) ?? [];
      set.push(pair);
      configSources.set(key, set);
    }
    let at = 0;
    const fields: Fields = [];
    const targets: string[] = [];
    const certificates: Resource[] = [];
    for (const list of configSources.values()) {
      const { host, site } = list[0];
      at = Math.max(at, host.at);
      const target =
        site.source + " · " + formatPorts(list.flatMap((x) => x.site.ports));
      targets.push(target);
      fields.push(
        ["来源主机", host.instanceId + " · " + host.region],
        ["站点 / 监听端口", target],
        ["配置文件", unique(list.flatMap((x) => x.site.files))],
        ["主机采集（北京时间）", localDate(host.at)],
      );
      const certs = new Map<string, DomainLeaf>();
      for (const { site: part } of list)
        for (const leaf of part.certs) certs.set(leaf.fingerprint, leaf);
      for (const leaf of certs.values()) {
        const sites = list.filter((x) =>
          x.site.certs.some((l) => l.fingerprint === leaf.fingerprint),
        );
        const observed = sites.flatMap((x) => Object.entries(x.site.served));
        const matches = observed
          .filter(([, fp]) => fp === leaf.fingerprint)
          .map(([port]) => port);
        const probeResult = matches.length
          ? "端口 " + unique(matches) + " 返回的证书与配置指纹一致"
          : observed.length
            ? "监听返回了不同的证书"
            : "尚无本机握手结果";
        certificates.push(
          certificateRow(
            e,
            JSON.stringify([host.instanceId, site.source, leaf.fingerprint]),
            "ECS · Nginx 证书",
            host.at,
            [
              ["来源主机", host.instanceId],
              ["Nginx 容器 / 进程", site.source],
              ["配置文件", unique(sites.flatMap((x) => x.site.files))],
              ["本机 TLS 核对", probeResult],
            ],
            now,
            leaf,
          ),
        );
      }
    }
    for (const host of scanned)
      if (Object.hasOwn(host.dns, e.domain)) {
        const result = host.dns[e.domain];
        fields.push(
          [
            "ECS 侧 DNS 核对",
            result === null
              ? "本次未取得解析结果"
              : result
                ? "解析包含此 ECS 公网地址"
                : "本次解析未包含此 ECS 公网地址",
          ],
          ["DNS 核对对象", host.instanceId + " · " + localDate(host.at)],
        );
        at = Math.max(at, host.at);
      }
    for (const [origin, probes] of e.probes) {
      const reading = s.endpointCertificates?.[inventoryKey(e.project, origin)];
      fields.push(["巡检入口", origin]);
      for (const p of probes) {
        fields.push(["巡检周期", p.rule + " · " + p.seconds + " 秒"]);
        const service = s.resources.find(
          (r) =>
            r.id === "service/" + e.project + "/" + p.target &&
            r.fields.some(([key, value]) => key === "规则" && value === p.rule),
        );
        if (service) {
          at = Math.max(at, service.time);
          fields.push([
            "最近服务巡检",
            service.status +
              " · " +
              (service.fields.find(([k]) => k === "观测依据")?.[1] ||
                localDate(service.time)),
          ]);
        }
      }
      at = Math.max(at, reading?.at ?? 0);
      const check: Fields = [["巡检入口", origin]];
      const listener = listenerEvidence(s, c, scanned, e.project, origin, probes, reading, now);
      check.push(...listener);
      fields.push(...listener);
      if (reading?.leaf) {
        check.push(
          ["域名与证书匹配", reading.matchesName ? "匹配" : "不匹配"],
          ["TLS 信任校验", reading.trusted ? "通过" : "未通过"],
        );
        const same = scanned.flatMap((host) =>
          host.sites
            .filter(
              (site) =>
                canView(e.project, site.domain) &&
                Object.values(site.served).includes(reading.leaf!.fingerprint),
            )
            .map((site) => site.domain),
        );
        if (same.length)
          check.push([
            "主机证书比对",
            "与 " + unique(same) + " 的本机监听证书指纹相同",
          ]);
        fields.push(...check.slice(1 + listener.length));
      }
      certificates.push(
        certificateRow(
          e,
          origin,
          "HTTPS 巡检 · 入口证书",
          reading?.at ?? 0,
          check,
          now,
          reading?.leaf,
          reading?.trusted,
        ),
      );
    }
    const source = [
      e.hosts.length ? "ECS · Nginx 站点配置" : "",
      e.probes.size ? "已登记 HTTPS 巡检" : "",
    ]
      .filter(Boolean)
      .join("、");
    const target = targets.length
      ? targets.join("、")
      : scanned.length
        ? "已盘点主机未见同名 Nginx 配置"
        : "主机绑定待核实";
    rows.push(...certificates, {
      id: "domain-name/" + inventoryKey(e.project, e.domain),
      module: "domains",
      group: "域名绑定",
      name: e.domain,
      code: e.domain,
      owner: e.owner,
      project: e.project,
      status: e.hosts.length ? "主机已配置" : "已登记入口",
      tone: e.hosts.length ? "good" : "info",
      time: at,
      fields: [
        ["采集来源", source],
        ["目标绑定", target],
        [
          "证书状态",
          unique(certificates.map((r) => r.status)) || "尚无证书记录",
        ],
        ...fields,
      ],
    });
  }
  // 视图在每次读请求中重新生成，任务与其原有操作权限仍走既有资源记录。
  s.resources.push(...rows.sort((a, b) => a.name.localeCompare(b.name)));
  delete s.nginxInventories;
  delete s.endpointCertificates;
}
