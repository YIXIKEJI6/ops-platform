import { createServer as https } from "node:https";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer as http, type IncomingMessage, type ServerResponse } from "node:http";
import { BlockList, isIP, isIPv4 } from "node:net";
import { readFile } from "node:fs/promises";
import { displayAuditRecord } from "../src/domain/audit-record.ts";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { parseEnv, promisify } from "node:util";
import { extname, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { gzip } from "node:zlib";
import { accountStore } from "./db.ts";
import { readConfig, type LiveConfig } from "./config.ts";
import { authority } from "./access.ts";
import { actorOf, nameField, teamDirectory, TeamMembers, type TeamMember } from "./team-members.ts";
import { addTeamHost, checkNewHost, credentialBinding, passwordReading, recordTeamSample, reconcileHostRegistrations, requireUniqueEnabledHost, targetInfo, teamCollector, trustedHostKey } from "./team-hosts.ts";
import { teamInventorySummary } from "./team-host-inventory.ts";
import { mayRequestCertificate, teamAction, teamProjects, teamScope, teamSnapshot } from "./team-workspace.ts";
import { inputPassword, PasswordHosts, type PasswordTransport } from "./team-password-host.ts";
import { isManagedHost } from "../src/domain/host-observation.ts";
import { currentProjectIds } from "./team-directory.ts";
import { memberHostCards, prepareHostDirectory } from "./team-host-directory.ts";
import { TeamCloud } from "./team-cloud.ts";
import { authorizeStation, changeInspection, executeCloudInspections, inspectionProjects, projectInspections, receiveStation } from "./team-inspections.ts";
import { localStationOperator } from "./member-rechecks.ts";
import { stationTransfers } from "./inspection-transfer.ts";
import { hostRemoval } from "./team-removal.ts";
import { TeamIdentity } from "./team-identity.ts";
import { deliverMemberNotices } from "./team-notifications.ts";
import { TeamWecomScan, WecomScanFailure, scanCallback, scanLifetime } from "./team-wecom-scan.ts";
import { mergeTeamAudit, withMemberOperation } from "./team-audit.ts";
import { channelConfig } from "./channels.ts";
import { auditDays } from "./audit-policy.ts";
import { audit, Problem, scrub } from "./rules.ts";
import type { Resource, Snapshot, Station, Workspace } from "../src/domain/model.ts";
import { memberOverviewPath, type WecomScanStatus } from "../src/domain/wecom-scan.ts";
import { certificateRecipient, memberCertificateJobs, runCertificateRenewals } from "./team-certificates.ts";

type Settings = { base: string; address: string; hostname: string; port: number; tlsDir: string; network?: string; trustedProxy?:string; publicProxy?:boolean; publicPort?:number; localTest?: boolean; loopbackOnly?: boolean; config?: LiveConfig; cloudRequest?:typeof fetch; wecomRequest?:typeof fetch; passwordTransport?:PasswordTransport };
const operations:Record<string,string> = {
  "/api/team/inspection":"设置巡检计划",
  "/api/team/login":"登录","/api/team/logout":"退出","/api/team/project":"新建或选用项目",
  "/api/team/host":"登记 SSH 主机","/api/team/host/identity":"核对 SSH 主机身份","/api/team/host/password":"更新 SSH 密码","/api/team/sample":"验证并采集 SSH 主机","/api/team/pause":"暂停主机采集",
  "/api/team/host/remove":"删除 SSH 主机","/api/team/project/remove":"删除团队项目","/api/team/sources/remove":"移除阿里云监控地域",
  "/api/team/sources":"接入云账号","/api/team/sources/connect":"接入云账号","/api/team/sources/authorize":"授权阿里云接入",
  "/api/team/wecom/start":"申请企微身份核验","/api/team/wecom/confirm":"绑定企业微信"
};
const memberActions:Record<string,string> = {recheckIncident:"申请原单复测",handoffIncident:"转交值守人",claim:"接手告警",reviewIncident:"核实告警",closeIncident:"手动关闭告警",verify:"复核恢复",resumeIncidentAlerts:"恢复告警提醒",
  recordRead:"查阅记录",memberWecomNotifications:"设置本人企微告警",certificateAutoRenew:"设置证书自动续签",certificateRenewNow:"立即续签证书",
  certificateChannelCheck:"核对证书签发通道",certificateBatchRenew:"批量续签检查"};
const legacyLoginPaths = new Set(["/api/team/login","/api/team/wecom/login/start","/api/team/wecom/login/confirm",
  "/api/team/wecom/start","/api/team/wecom/confirm"]);
const mime: Record<string,string> = {".js":"application/javascript", ".css":"text/css", ".woff2":"font/woff2", ".svg":"image/svg+xml", ".png":"image/png",".ico":"image/x-icon"};
const gzipBody = promisify(gzip);

const snapshotSections = ["resources","incidents","series","runs"] as const;

function snapshotDelta(snapshot: Snapshot, token: string, scope: string, known: string[]) {
  const data: Partial<Workspace> = {...snapshot.data};
  const digests = snapshotSections.map((key,index)=>{
    // 摘要仅匹配同一会话当前有权查看的这一版数据。
    const digest = createHmac("sha256",token).update(scope).update("\0"+key+"\0")
      .update(JSON.stringify(snapshot.data[key])).digest("base64url");
    if (digest === known[index]) delete data[key];
    return digest;
  });
  return {snapshot:{...snapshot,data},digests};
}

const hashedChunk = /^\/_next\/static\/chunks\/(?:(?:turbopack-)?(?=[a-z0-9_-]*[0-9])[a-z0-9_-]{13}|(?:[a-z0-9_.-]+[-.])?[0-9a-f]{8,64})\.(?:js|css)$/i;

function acceptsGzip(header: string | undefined) {
  const qualities = new Map<string, number>();
  for (const item of header?.split(",") ?? []) {
    const [coding, weight] = item.toLowerCase().split(";");
    const quality = weight === undefined ? 1 : Number(/^\s*q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)\s*$/.exec(weight)?.[1] ?? 0);
    qualities.set(coding.trim(), quality);
  }
  const gzipQuality = qualities.get("gzip") ?? qualities.get("*") ?? 0;
  return gzipQuality > 0 && gzipQuality >= (qualities.get("identity") ?? 0);
}

async function jsonBody(req: IncomingMessage,maxBytes=16384) {
  if (!req.headers["content-type"]?.startsWith("application/json")) throw new Problem("请使用 JSON。",415);
  const parts: Buffer[] = [];
  let size = 0;
  for await (const raw of req) {
    const chunk = Buffer.from(raw); size += chunk.length;
    if (size > maxBytes) throw new Problem("内容过大。",413);
    parts.push(chunk);
  }
  let value: unknown;
  try { value = JSON.parse(Buffer.concat(parts).toString()); } catch { throw new Problem("JSON 格式无效。"); }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Problem("请求格式无效。");
  return value as Record<string,unknown>;
}
export function buildTeamServer(opts: Settings) {
  const {address,hostname,port,base,tlsDir,localTest} = opts;
  const loopback = Boolean(opts.loopbackOnly || localTest);
  if (!isIPv4(address) || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !/^[a-z0-9.-]+$/.test(hostname) || (loopback && address !== "127.0.0.1")) throw Error("成员监听配置无效");
  const keyHex=process.env.OPS_PUBLIC_GATEWAY_KEY ?? "";
  const publicPort=opts.publicPort ?? 443;
  if (opts.publicProxy && (!opts.trustedProxy || loopback || !hostname.includes(".") || isIPv4(hostname) ||
      !Number.isInteger(publicPort) || publicPort<1 || publicPort>65535 || !/^[a-f0-9]{64}$/i.test(keyHex)))
    throw Error("公网入口需要 HTTPS 域名、可信网关与独立的 32 字节验证密钥");
  const publicHost=publicPort===443 ? hostname : hostname+":"+publicPort;
  const gatewayKey=opts.publicProxy ? Buffer.from(keyHex,"hex") : undefined;
  const original = opts.config ?? readConfig(resolve(base,"integrations.json"));
  const dir = teamDirectory(base, original.accountId), members = new TeamMembers(dir), store = accountStore(base,original.accountId);
  const identity = new TeamIdentity(members,opts.wecomRequest);
  const wecomScan = new TeamWecomScan(identity);
  const readStationReport=stationTransfers();
  const pruneAudit=()=>members.db.prepare("DELETE FROM team_operations WHERE at<?").run(Date.now()-auditDays(store.load("live"))*86400000);
  pruneAudit();
  const originals = () => {
    const c = opts.config ?? readConfig(resolve(base,"integrations.json"));
    if (c.accountId !== original.accountId) throw new Problem("工作台云账号已切换，请重启成员入口。",503);
    return c;
  };
  const projects = () => teamProjects(store.load("live"),originals(),members.projects());
  const passwords = new PasswordHosts(dir,store.liveDatabase,localTest ? opts.passwordTransport : undefined);
  const removals = hostRemoval(store,dir);
  reconcileHostRegistrations(store);
  const collect = teamCollector(dir,store,projects,passwords);
  function collectDueHosts() {
    const now = Date.now();
    for (const r of store.load("live").resources)
      if (r.teamHost?.enabled && r.teamHost.next <= now) void collect(r.id).catch(() => {});
  }
  const clouds = new TeamCloud(dir,members,opts.cloudRequest);
  const cloudAuthorizations = new Map<string,{session:string;origin:string;scanOnly:boolean;expiresAt:number}>();
  const digest = (value:string) => createHash("sha256").update(value).digest("hex");
  function authorizeCloud(token:string,origin:string,scanOnly:boolean) {
    const session=digest(token), now=Date.now();
    for (const [key,grant] of cloudAuthorizations) {
      if (grant.expiresAt<=now || grant.session===session) cloudAuthorizations.delete(key);
    }
    if (cloudAuthorizations.size>=512) throw new Problem("接入授权繁忙，请稍后重试。",429);
    const code=randomBytes(32).toString("base64url"), expiresAt=now+5*60000;
    cloudAuthorizations.set(digest(code),{session,origin,scanOnly,expiresAt});
    return {code,expiresAt,message:"已生成一次性接入授权码。"};
  }
  function consumeCloudAuthorization(header:string|undefined,origin:string) {
    const code=header?.match(/^Bearer ([\w-]{43})$/)?.[1];
    const key=code ? digest(code) : "";
    const grant=cloudAuthorizations.get(key);
    if (grant && grant.origin===origin) {
      cloudAuthorizations.delete(key);
      const member=grant.expiresAt>Date.now() ? members.sessionByHash(grant.session,grant.scanOnly) : undefined;
      if (member) return member;
    }
    throw new Problem("接入授权码无效或已使用，请在云巡重新生成。",401);
  }
  function sources(member?:TeamMember) {
    const accounts=[{id:"station",name:"值守机现有监控",regions:[]},...clouds.list(member)];
    return accounts.map(a=>accounts.some(b=>b.id!==a.id && b.name===a.name) ? {...a,name:a.name+" · "+a.id} : a);
  }
  function selected(source:unknown) {
    if (source===undefined || source===null || source==="" || source==="station")
      return {id:"station",store,config:originals(),extra:members.projects()};
    if (typeof source!=="string" || !/^\d{8,24}$/.test(source)) throw new Problem("监控账号无效。",400);
    return {id:source,...clouds.workspace(source),extra:[]};
  }
  const memberOrigin=gatewayKey ? "https://"+publicHost : (loopback ? "http://"+address : "https://"+hostname)+":"+port;
  let closing=false, delivery:Promise<void>|undefined;
  let renewing:Promise<void>|undefined;
  let inspecting:Promise<void>|undefined;
  function runInspections() {
    if (!closing && !inspecting) inspecting=(async()=>{
      for (const {id} of sources()) {
        if (closing) break;
        await executeCloudInspections(selected(id),id==="station" ? collect : undefined);
      }
    })().finally(()=>{inspecting=undefined;});
    return inspecting;
  }
  function renewCertificates() {
    if (!closing && !renewing) {
      renewing=(async()=>{
        const config=originals();
        const state = store.load("live");
        if (!memberCertificateJobs(config).length && !Object.keys(state.certificateRenewalRequests ?? {}).length) return;
        const available=teamProjects(state,config,members.projects());
        await runCertificateRenewals(store,{...config,projects:available},()=>closing,
          (project,job)=>certificateRecipient(project,config,identity,job),
          (workspace,job,actor)=>mayRequestCertificate(workspace,originals(),members,actor,job));
      })().finally(()=>{renewing=undefined;});
    }
    return renewing;
  }
  function deliverNotifications() {
    if (!delivery && !closing) delivery=(async ()=>{
      for (const {id} of sources()) {
        if (closing) break;
        if (id!=="station" && !clouds.list().some(s=>s.id===id)) continue;
        await deliverMemberNotices(selected(id),identity,memberOrigin,project=>!closing &&
          (!project || id==="station" || clouds.monitors(id,project)));
      }
    })().finally(()=>{delivery=undefined;});
    return delivery;
  }
  const maintains=(member:TeamMember,r:Resource)=>!!member.admin || r.owner===actorOf(member);
  const blocks = new BlockList();
  const [net,prefix] = (loopback ? "127.0.0.1/32" : opts.network ?? address + "/24").split("/");
  if (!isIPv4(net) || !/^\d+$/.test(prefix) || +prefix < 1 || +prefix > 32) throw Error("办公网 IPv4 网段无效");
  blocks.addSubnet(net,+prefix,"ipv4");
  if (opts.trustedProxy && (loopback || !isIPv4(opts.trustedProxy) || !blocks.check(opts.trustedProxy,"ipv4"))) throw Error("审计代理必须是办公网内的固定 IPv4");
  const names = loopback ? [address,"localhost"] : [hostname,address];
  const hosts = new Set(names.map(v => v + (port === (loopback ? 80 : 443) ? "" : ":" + port)));
  if (!loopback) hosts.add(hostname);
  if (gatewayKey) hosts.add(publicHost);
  const cookie = localTest ? "yunxun_test" : loopback ? "yunxun_local_member" : "__Host-yunxun_member";
  const pendingCookie = cookie + "_wecom";
  const scanCookie = cookie + "_scan";
  function setCookie(res: ServerResponse, token: string, name=cookie, seconds=43200, sameSite:"Strict"|"Lax"="Strict") {
    res.appendHeader("Set-Cookie",name + "=" + token + "; Path=/; HttpOnly; SameSite="+sameSite+"; Max-Age=" + (token ? seconds : 0) + (loopback ? "" : "; Secure"));
  }
  function scanStatus(origin:string):WecomScanStatus {
    if (!channelConfig().wecom) return "setup";
    if (localTest && opts.wecomRequest) return "ready";
    return !loopback && hostname.includes(".") && !isIPv4(hostname) && new URL(origin).hostname===hostname ? "ready" : "office";
  }
  const attempts = new Map<string,{count:number;until:number}>();
  let authBusy = 0, station: Partial<Station> = {};
  let stationAt = 0;
  let cloudWorker = 0;
  async function stationStatus() {
    if (localTest || Date.now() - stationAt < 15000) return station;
    stationAt = Date.now();
    try {
      const r = await fetch("http://127.0.0.1:4319/api/state?mode=live",{redirect:"error",signal:AbortSignal.timeout(2500)});
      if (!r.ok) throw Error();
      const src = (await r.json()).station as Station;
      station = {ecs:src.ecs,worker:src.worker,since:src.since,wecom:src.wecom,phone:src.phone,verification:src.verification,watch:src.watch};
    } catch { station = {}; }
    return station;
  }
  function memberDirectory(member:TeamMember) {
    const source=selected("station"), state=source.store.load("live");
    const scope=teamScope(state,source.config,members,member,source.extra);
    const used=currentProjectIds(state,source.config,inspectionProjects(source));
    const intake=members.intakeProject(member.login);
    const removable=new Set(source.extra.filter(p=>member.admin || p.owner===scope.actor).map(p=>p.id));
    const entries=scope.projects.map(({id,name})=>({id,name,used:used.has(id),intake:id===intake && !used.has(id),
      canRemove:removable.has(id) && !source.config.projects.some(p=>p.id===id) || undefined}));
    return {source,state,scope,used,entries};
  }
  function profile(member:TeamMember) {
    const {source,state,scope,entries}=memberDirectory(member);
    const visible=state.resources.filter(r=>isManagedHost(r) &&
      scope.projects.some(p=>p.id===r.project) && authority(state,scope.config,scope.actor,r.project,r.code,"view"));
    prepareHostDirectory(visible,source.config.sshMonitors);
    const bound=identity.binding(member.login);
    return {member:{login:member.login,admin:!!member.admin},wecom:{enabled:channelConfig().wecom,userid:bound?.userid,name:bound?.wecomName || undefined},
      sources:sources(member),projects:entries.filter(p=>p.used || p.intake).map(({id,name,canRemove,intake})=>({id,name,canRemove,intake:intake || undefined})),
      hosts:memberHostCards(visible,r=>maintains(member,r))};
  }
  async function handle(req: IncomingMessage, res: ServerResponse) {
    let operation:number|bigint|undefined, confirmed:TeamMember|undefined, target:string|undefined;
    let auditProject:string|undefined, auditSource:string|undefined;
    const send = (status:number,type:string,value:string | Buffer) => {res.statusCode=status;res.setHeader("Content-Type",type);res.end(req.method === "HEAD" ? undefined : value);};
    const sendCompressible = async (type: string, value: string | Buffer) => {
      res.appendHeader("Vary", "Accept-Encoding");
      const size = Buffer.byteLength(value);
      if (size >= 1024 && acceptsGzip(req.headers["accept-encoding"])) {
        const compressed = await gzipBody(value, {level: 4}).catch(() => {
          console.error("成员工作台响应压缩失败。");
          return undefined;
        });
        if (compressed && compressed.length < size) {
          res.setHeader("Content-Encoding", "gzip");
          res.setHeader("Content-Length", compressed.length);
          return send(200,type,compressed);
        }
      }
      res.setHeader("Content-Length", size);
      send(200,type,value);
    };
    const finishOperation = (status:number) => {
      if (operation!==undefined) {
        const id=operation;operation=undefined;
        identity.finish(id,status,target,confirmed,auditProject,auditSource);
      }
    };
    const json = (data: unknown, status=200) => {
      finishOperation(status);
      send(status,"application/json; charset=utf-8",JSON.stringify(data));
    };
    const redirect = (url:string) => {res.writeHead(302,{Location:url});res.end();};
    res.setHeader("Cache-Control","no-store");
    res.setHeader("X-Content-Type-Options","nosniff");
    res.setHeader("Referrer-Policy","no-referrer");
    res.setHeader("Content-Security-Policy","default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'");
    try {
      const peer = req.socket.remoteAddress ?? "", host = req.headers.host ?? "";
      if (loopback && req.socket.localAddress !== "127.0.0.1") throw new Problem("请从这台值守机进入。",403);
      const localHealth=peer==="127.0.0.1" && req.url==="/health" && (req.method==="GET" || req.method==="HEAD");
      if (!hosts.has(host) || !isIPv4(peer) || (!blocks.check(peer,"ipv4") && !localHealth))
        throw new Problem("请从已配置的办公网地址进入。",403);
      const fromProxy=opts.trustedProxy===peer && !(gatewayKey && localHealth);
      const publicEntry=Boolean(gatewayKey && fromProxy);
      let clientIp=peer;
      if (fromProxy) {
        const supplied=req.headers["x-yunxun-gateway-key"];
        if (gatewayKey && (host!==publicHost || typeof supplied!=="string" || !/^[a-f0-9]{64}$/i.test(supplied) ||
            !timingSafeEqual(gatewayKey,Buffer.from(supplied,"hex"))))
          throw new Problem("公网网关验证失败。",403);
        const forwarded=req.headers["x-real-ip"];
        if (typeof forwarded!=="string" || (publicEntry ? !isIP(forwarded) : !isIPv4(forwarded) || !blocks.check(forwarded,"ipv4")))
          throw new Problem("网关须提供已核对的客户端地址。",403);
        clientIp=forwarded;
      }
      const origin = (loopback ? "http://" : "https://") + host;
      const url = new URL(req.url ?? "/",origin), path = url.pathname;
      if (url.origin !== origin || (req.headers.origin && req.headers.origin !== origin)) throw new Problem("来源无效。",403);
      const cookies=(req.headers.cookie ?? "").split(/;\s*/);
      const getCookie=(name:string)=>cookies.find(c=>c.startsWith(name+"="))?.slice(name.length+1) ?? "";
      const token=getCookie(cookie);
      let member = members.session(token,publicEntry);
      const get = req.method === "GET" || req.method === "HEAD";
      if (path==="/api/station/inspections") {
        if (req.method!=="POST" || url.search || req.headers.origin || req.headers.cookie) throw new Problem("仅允许已配对值守机同步。",403);
        authorizeStation(base,req.headers.authorization);
        const body=readStationReport(await jsonBody(req,512*1024));
        return json(body ? receiveStation(selected("station"),body,members) : {partial:true});
      }
      if (path===scanCallback && req.method==="GET") {
        let next=memberOverviewPath;
        try {
          const status=scanStatus(origin);
          if (status!=="ready") throw new WecomScanFailure(status,503);
          const scan=wecomScan.consume(origin,getCookie(scanCookie),url.searchParams.get("state"));
          if (scan.originalSession) next=scan.returnTo;
          setCookie(res,"",scanCookie,scanLifetime,"Lax");
          operation=identity.begin(undefined,clientIp,scan.originalSession ? "绑定企业微信" : "登录","企业微信扫码");
          const result=await wecomScan.finish(scan,url.searchParams.get("code"));
          confirmed=result.member;
          await identity.fillDirectoryName(confirmed.login);
          if (result.token) setCookie(res,result.token);
          finishOperation(200);
          // 先成为工作台自己的页面，再进入工作台，让浏览器带上 Strict 会话 Cookie。
          send(200,"text/html; charset=utf-8",'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>正在进入云巡</title><script>location.replace('+JSON.stringify(next)+')</script><a href="'+next.replaceAll("&","&amp;")+'">继续进入工作台</a></html>');
        } catch (error) {
          const failure=error instanceof WecomScanFailure ? error : new WecomScanFailure("unavailable",500);
          if (!(error instanceof WecomScanFailure)) console.error("企微扫码回调处理失败",(error as Error).name);
          finishOperation(failure.status);
          redirect("/member?scan="+failure.issue+new URL(next,origin).hash);
        }
        return;
      }
      if (get) {
        if (path === "/health") return json({service:"云巡成员工作台",mode:"live"});
        if (path === "/api/team") return json({...(member ? profile(member) : {member:null}),wecomScan:scanStatus(origin),...(publicEntry ? {publicEntry:true} : {})});
        if (path === "/api/team/operations") {
          if (!member) throw new Problem("请先登录。",401);
          pruneAudit();
          return json(identity.list(member,url.searchParams.get("before")));
        }
        if (path === "/api/team/projects") {
          if (!member) throw new Problem("请先登录。",401);
          return json({projects:memberDirectory(member).entries});
        }
        if (path === "/api/team/sources") {
          if (!member) throw new Problem("请先登录。",401);
          return json({sources:sources(member)});
        }
        if (path === "/api/config/example") {
          if (!member) throw new Problem("请先登录。",401);
          const example = await readFile(resolve("integrations.example.json"));
          res.setHeader("Content-Disposition", 'attachment; filename="integrations.example.json"');
          return send(200,"application/json; charset=utf-8",example);
        }
        if (path === "/api/state") {
          if (!member) throw new Problem("请先登录。",401);
          if (url.searchParams.get("mode") !== "live") throw new Problem("成员工作台使用真实数据。",400);
          const packed = url.searchParams.get("transfer") === "gzip-v1";
          const known = packed ? url.searchParams.get("known") : null;
          if (known !== null && (known.length !== 175 || url.searchParams.getAll("known").length !== 1 ||
              !/^[A-Za-z0-9_-]{43}(?:\.[A-Za-z0-9_-]{43}){3}$/.test(known)))
            throw new Problem("快照摘要格式无效。",400);
          const stateJSON = async (data: unknown) => {
            const body = JSON.stringify(data);
            if (!packed) return sendCompressible("application/json; charset=utf-8",body);
            const bytes = await gzipBody(body,{level:4});
            res.setHeader("Content-Length",bytes.length);
            return send(200,"application/vnd.yunxun.snapshot+gzip",bytes);
          };
          const view=url.searchParams.get("view"), search=view==="search";
          const record=url.searchParams.get("record")?.slice(0,240);
          const term=search ? record?.trim().toLowerCase() : undefined;
          if (search && !term) return await stateJSON({runs:[],resources:[]});
          const source=selected(url.searchParams.get("source")), accounts=sources();
          const status=source.id==="station" ? await stationStatus() :
            {ecs:accounts.find(a=>a.id===source.id)!.regions.map(r=>r.region+" · "+r.status).join("，")};
          const raw=source.store.load("live"), tasks=view==="tasks" || search;
          const used=currentProjectIds(raw,source.config,inspectionProjects(source));
          const data=teamSnapshot(tasks ? structuredClone(raw) : raw,source.config,members,member,{...status,cloudWorker},source.extra,source.id==="station" ? members.projects(true) : [],localStationOperator(source.store.liveDatabase));
          identity.projectIncidentNames(data.data.incidents,source.config);
          data.station.sourceId=source.id;
          data.station.memberWecom=identity.notificationState(member.login);
          data.station.sources=accounts.map(({id,name})=>({id,name}));
          if (view==="audit" || search) {
            pruneAudit();
            const cutoff=Date.now()-(data.data.auditPolicy?.days ?? 180)*86400000;
            mergeTeamAudit(data,identity.retainedOperations(member,cutoff),source.id,login=>identity.binding(login));
            data.station.auditIncluded=true;
          }
          if (tasks) projectInspections(source,raw,data,{member,wecom:identity.binding(member.login)?.userid},members,record);
          for (const row of data.data.resources) delete row.memberOperationId;
          if (term) {
            const project=url.searchParams.get("project");
            const matches=(...values:string[])=>values.join(" ").toLowerCase().includes(term);
            return await stateJSON({
              runs:data.data.runs.filter(r=>(!project || r.project===project) && matches(r.name,r.id,r.target)),
              resources:data.data.resources.filter(r=>(!project || r.project===project) &&
                (r.module==="audit" ? matches(r.name,r.id,displayAuditRecord(r).target || r.id) :
                  r.module==="tasks" && matches(r.name,r.id,r.code))),
            });
          }
          // 各页面共用在用目录，已收起的项目名仍供历史记录展示和搜索。
          for (const p of data.data.projects) if (!used.has(p.id)) data.station.archivedProjectNames![p.id]=p.name;
          data.data.projects=data.data.projects.filter(p=>used.has(p.id));
          if (!packed) return await stateJSON(data);
          const scope = JSON.stringify([member.login,member.admin,"live",source.id,
            view==="tasks" || view==="audit" ? view : "",view==="tasks" ? record ?? "" : ""]);
          return await stateJSON(snapshotDelta(data,token,scope,known?.split(".") ?? []));
        }
        if (!member && (path === "/features.md" || publicEntry && path === "/guide.md")) throw new Problem("请先登录。",401);
        if (path === "/guide.md" || path === "/features.md") return send(200,"text/plain; charset=utf-8",await readFile(resolve("server/team-docs",path.slice(1))));
        if (path === "/yunxun-connect.py") {
          res.setHeader("Content-Disposition",'attachment; filename="yunxun-connect.py"');
          return send(200,"text/plain; charset=utf-8",await readFile(resolve("server/yunxun-connect.py")));
        }
        if (path === "/yunxun-lan-ca.crt" && !loopback && !publicEntry) return send(200,"application/x-x509-ca-cert",await readFile(resolve(tlsDir,"ca.crt")));
        if (path === "/" && !member) return redirect("/member");
        if (["/","/member","/member/"].includes(path)) {
          const html = await readFile(resolve("out",path === "/" ? "index.html" : "member.html"),"utf8");
          return send(200,"text/html; charset=utf-8",html.replace("</head>",'<meta name="yunxun-workspace" content="team"></head>'));
        }
        if (path === "/favicon.ico") return send(204,"image/x-icon","");
        if (path === "/mark.svg" || /^\/_next\/static\/[a-zA-Z0-9_./-]+\.(?:js|css|woff2|svg|png|ico)$/.test(path)) {
          const file = resolve("out","." + path);
          if (file.startsWith(resolve("out") + sep)) {
            const data = await readFile(file).catch(() => {throw new Problem("文件不存在。",404);});
            const ext = extname(file);
            if (hashedChunk.test(path)) res.setHeader("Cache-Control","public, max-age=31536000, immutable");
            if (ext === ".js" || ext === ".css") return await sendCompressible(mime[ext],data);
            return send(200,mime[ext],data);
          }
        }
        throw new Problem("入口不存在。",404);
      }
      if (req.method !== "POST" || req.headers.origin !== origin || !["team","local"].includes(String(req.headers["x-workbench"])))
        throw new Problem("请从当前工作台提交操作。",403);
      if (!path.startsWith("/api/") || url.search) throw new Problem("入口不存在。",404);
      if (publicEntry && legacyLoginPaths.has(path)) throw new Problem("公网入口请使用企业微信扫码。",403);
      const input = await jsonBody(req);
      if (path==="/api/team/sources/connect") member=consumeCloudAuthorization(req.headers.authorization,origin);
      if (path === "/api/team/register" || path === "/api/team/join") throw new Problem("当前工作台已关闭注册与邀请。",410);
      if (path === "/api/team/wecom/qr/start") {
        const status=scanStatus(origin);
        if (status!=="ready") throw new WecomScanFailure(status,503);
        const binding=input.bind===true;
        if (binding && !member) throw new WecomScanFailure("signedOut",401);
        if (binding && member && identity.binding(member.login)) throw new WecomScanFailure("conflict",409);
        if (!binding && member) throw new Problem("当前浏览器已登录，请先退出再切换身份。",409);
        const scan=wecomScan.start(origin,getCookie(scanCookie),input.returnTo,binding ? token : "");
        setCookie(res,scan.browser,scanCookie,scanLifetime,"Lax");
        return json({authorizeUrl:scan.authorizeUrl,message:"已发起企业微信扫码。"});
      }
      if (path === "/api/team/wecom/login/start" || path === "/api/team/wecom/login/confirm") {
        if (member) throw new Problem("当前浏览器已登录，请先退出再切换身份。",409);
        const pending=getCookie(pendingCookie);
        const hasPending=/^[\w-]{43}$/.test(pending);
        if (path.endsWith("/start")) {
          const browser=hasPending ? pending : randomBytes(32).toString("base64url");
          await identity.startLogin(browser,input.mobile,clientIp);
          setCookie(res,browser,pendingCookie,300);
          return json({message:"如手机号在应用可见范围内，验证码会发到本人企业微信。"});
        }
        if (!hasPending || !identity.hasPendingLogin(pending)) throw new Problem("验证码无效或已过期，请在当前浏览器或接入工具中重新获取。",403);
        if (typeof input.code==="string" && /^\d{8}$/.test(input.code)) operation=identity.begin(undefined,clientIp,"登录","企业微信");
        const login=identity.confirmLogin(pending,input.code);
        confirmed=login.member;
        await identity.fillDirectoryName(confirmed.login);
        setCookie(res,login.token);
        setCookie(res,"",pendingCookie);
        if (getCookie(scanCookie)) setCookie(res,"",scanCookie,scanLifetime,"Lax");
        return json({message:"已通过企业微信登录。"});
      }
      const actionKey=String(input.action);
      const action=path==="/api/action" && Object.hasOwn(memberActions,actionKey) ? memberActions[actionKey] : operations[path];
      if (member && action && path!=="/api/team/login") {
        let fields:unknown[]=[];
        if (path==="/api/team/inspection") fields=[input.project,input.name ?? input.id,input.action];
        if (path==="/api/action") fields=actionKey==="memberWecomNotifications" ? [input.enabled===true ? "开启" : "关闭"] : [input.source ?? "station",input.id];
        if (path==="/api/team/host" || path==="/api/team/host/identity") fields=[input.project,input.name,input.id];
        if (path==="/api/team/host/password") fields=[input.id];
        if (path==="/api/team/project" || path==="/api/team/sources" || path==="/api/team/sources/connect") fields=[input.name];
        if (path==="/api/team/pause" || path==="/api/team/sample") fields=[input.id];
        if (path.endsWith("/remove")) fields=[input.id,input.region];
        const label=scrub(fields.filter(v=>typeof v==="string").join(" / ")).slice(0,240);
        operation=identity.begin(member,clientIp,action,label);
      }
      if (path === "/api/team/login") {
        const now = Date.now();
        const recent = attempts.get(peer);
        if (authBusy >= 4 || recent && recent.until > now && recent.count >= 20) throw new Problem("登录尝试较多，请稍后重试。",429);
        attempts.set(peer,{count:recent && recent.until > now ? recent.count+1 : 1,until:recent && recent.until>now ? recent.until : now+10*60000});
        authBusy++;
        try {
          const attempted=typeof input.login==="string" && members.member(input.login.trim().toLowerCase());
          operation=identity.begin(undefined,clientIp,"登录",attempted ? attempted.login : "");
          const result=await members.signIn(input);
          confirmed=members.session(result);
          if (confirmed) await identity.fillDirectoryName(confirmed.login);
          attempts.delete(peer);
          members.logout(token); setCookie(res,result);
          if (getCookie(pendingCookie)) setCookie(res,"",pendingCookie);
          if (getCookie(scanCookie)) setCookie(res,"",scanCookie,scanLifetime,"Lax");
          return json({message:"已登录"});
        } finally {authBusy--;}
      }
      if (!member) throw new Problem("请先登录。",401);
      if (path==="/api/team/inspection") {
        const source=selected(input.source);
        const result=changeInspection(source,members,{member,wecom:identity.binding(member.login)?.userid},input);
        auditSource=source.id;auditProject=result.project;target=result.id;
        return json(result);
      }
      if (path === "/api/team/wecom/start") {
        await identity.sendCode(member,token,input.mobile);
        return json({message:"验证消息已提交给企业微信。"});
      }
      if (path === "/api/team/wecom/confirm") {
        identity.confirm(member,token,input.code);
        await identity.fillDirectoryName(member.login);
        confirmed=member;
        return json({message:"企业微信身份已核验。"});
      }
      if (path === "/api/team/logout") {
        members.logout(token); setCookie(res,"");
        if (getCookie(scanCookie)) setCookie(res,"",scanCookie,scanLifetime,"Lax");
        return json({message:"已退出"});
      }
      if (path==="/api/team/sources/authorize") return json(authorizeCloud(token,origin,publicEntry));
      if (path==="/api/team/sources" || path==="/api/team/sources/connect") {
        const result=await clouds.register(member,input);
        auditSource=result.source;
        target=result.source+" / "+result.region;
        return json({...result,message:"监控账号已接入，所有登录成员都可以查看。"},201);
      }
      if (path === "/api/team/sources/remove") {
        const account=String(input.id),region=String(input.region);
        const name=clouds.remove(member,account,region,input.revision);
        auditSource="station";target=account+" / "+region+" / "+scrub(name);
        return json({message:"已移除「"+name+"」的 "+region+" 监控接入。"});
      }
      if (path === "/api/action") {
        if (actionKey==="memberWecomNotifications") {
          if (input.mode!=="live") throw new Problem("请在成员工作台设置企微接收偏好。",400);
          identity.setNotifications(member.login,input.enabled);
          return json({message:input.enabled ? "已开启本人企微告警。" : "已关闭本人企微告警。"});
        }
        const source=selected(input.source);
        auditSource=source.id;
        const message=source.store.change("live",s=>{
          const result=withMemberOperation(s,operation,actorOf(member),()=>teamAction(s,source.config,members,member,input,source.extra,localStationOperator(source.store.liveDatabase),
            incident=>identity.projectIncidentNames([incident],source.config)));
          const objects=input.action==="recordRead" ? s.resources : s.incidents;
          auditProject=["certificateAutoRenew","certificateRenewNow","certificateChannelCheck","certificateBatchRenew"].includes(actionKey)
            ? (typeof input.project === "string" ? input.project || undefined : undefined) : objects.find(row=>row.id===input.id)?.project;
          return result;
        });
        if (["certificateRenewNow","certificateChannelCheck","certificateBatchRenew"].includes(actionKey)) void renewCertificates()?.catch(()=>{});
        return json(typeof message === "string" ? {message} : message);
      }
      if (path === "/api/team/refresh") {
        if (input.project !== undefined && (typeof input.project !== "string" || input.project.length > 200)) throw new Problem("项目编号无效。");
        const project = String(input.project ?? ""), source = selected(input.source);
        const state = source.store.load("live"), scope = teamScope(state,source.config,members,member,source.extra);
        if (project) scope.need(project,"view");
        const visible = new Set(scope.projects.map(p=>p.id));
        const ids = new Set(state.resources.filter(r=>r.teamHost?.enabled && r.teamHost.verified && visible.has(r.project) &&
          (!project || r.project===project) && authority(state,scope.config,scope.actor,r.project,r.code,"view") &&
          (!r.teamHost.lastRead || Date.now()-r.teamHost.lastRead>3000)).map(r=>r.id));
        if (source.id!=="station" || !ids.size) return json({message:"已读取最新记录。",queued:0});
        const now = Date.now();
        store.change("live",s=>{for (const r of s.resources) if (ids.has(r.id) && r.teamHost?.enabled) r.teamHost.next=Math.min(r.teamHost.next,now);});
        collectDueHosts();
        return json({message:"已发起 "+ids.size+" 台 SSH 主机的只读刷新，结果会自动更新。",queued:ids.size});
      }
      if (path === "/api/team/project") {
        if (input.id!==undefined && (typeof input.id!=="string" || !input.id || input.id.length>200)) throw new Problem("项目编号无效。");
        const {used}=memberDirectory(member);
        const project=members.ensureProject(member.login,input.name,projects,{id:input.id as string|undefined,used});
        auditSource="station";auditProject=project.id;
        target=project.id+" / "+scrub(project.name);
        const message = project.created ? "已新建并选用「"+project.name+"」。" : (input.id ? "已选用「" : "已选用同名项目「")+project.name+"」。";
        return json({...project,intake:!used.has(project.id) || undefined,message});
      }
      const cfg = originals(), state = store.load("live"), scope = teamScope(state,cfg,members,member);
      if (path === "/api/team/project/remove") {
        const id=String(input.id);
        scope.need(id,"operate");
        if (cfg.projects.some(p=>p.id===id)) throw new Problem("值守机同步的项目由原配置维护。",403);
        const name=members.removeProject(member,id,state,currentProjectIds(state,cfg,inspectionProjects(selected("station"))).has(id));
        auditSource="station";auditProject=id;target=id+" / "+scrub(name);
        return json({message:"已删除项目「"+name+"」。"});
      }
      if (path === "/api/team/host/remove") {
        const name=store.change("live",s=>{
          const row=s.resources.find(r=>r.id===input.id && r.module==="resources" && r.group==="SSH 主机" && r.teamHost);
          if (!row) throw new Problem("找不到可删除的 SSH 主机登记。",404);
          teamScope(s,cfg,members,member).need(row.project,"operate",row.code);
          if (!maintains(member,row)) throw new Problem("请由接入人或值守管理员删除主机。",403);
          auditSource="station";auditProject=row.project;target=row.project+" / "+row.id+" / "+scrub(row.name);
          withMemberOperation(s,operation,scope.actor,()=>removals.remove(s,row,scope.actor));
          return row.name;
        });
        if (auditProject) members.finishIntake(auditProject);
        removals.cleanKeys();
        return json({message:"已删除「"+name+"」的 SSH 监控登记。"});
      }
      if (path === "/api/team/members" || path === "/api/team/invite")
        throw new Problem("当前工作台已关闭成员管理。",410);
      if (path === "/api/team/role") throw new Problem("团队已启用共享监控，刷新工作台即可查看。",410);
      if (path === "/api/team/host" || path === "/api/team/host/identity" || path === "/api/team/host/password") {
        const checking=path.endsWith("/identity");
        const editing=path.endsWith("/password") || (checking && input.id!==undefined);
        const existing=editing ? state.resources.find(r=>r.id===input.id && r.teamHost) : undefined;
        if (editing && !existing) throw new Problem("找不到主机。",404);
        const project=existing?.project ?? String(input.project);
        const p=scope.need(project,"operate",existing?.code ?? project);
        if (existing && (!maintains(member,existing) || existing.teamHost!.authMode!=="password"))
          throw new Problem("请由接入人或值守管理员维护密码接入的主机。",403);
        auditSource="station";auditProject=project;
        const original=existing?.teamHost;
        const endpoint=targetInfo(original ? {...original} : input);
        const name=existing?.name ?? nameField(input.name);
        const generation=original?.generation ?? 0;
        const binding=JSON.stringify([member.login,project,existing?.id ?? "",generation,endpoint.address,endpoint.port,endpoint.user]);
        if (!existing) checkNewHost(state,p,endpoint);
        if (checking) {
          const last=existing ?? state.resources.filter(r=>r.project===project && r.teamHost?.verified &&
            r.teamHost.address===endpoint.address && r.teamHost.port===endpoint.port)
            .sort((a,b)=>(b.teamHost!.lastRead ?? 0)-(a.teamHost!.lastRead ?? 0))[0];
          const checked=await passwords.identify(member.login,binding,endpoint,await trustedHostKey(dir,last));
          return json({...checked,message:checked.trusted ? "已匹配可信主机记录。" : "请核对服务器指纹。"});
        }
        const password=inputPassword(input.password), {key,platform}=passwords.confirm(input.ticket,binding);
        const sample=await passwords.bounded(()=>passwordReading(passwords,{...endpoint,platform},key,password));
        const {id,summary}=store.change("live",s=>{
          const current=teamScope(s,originals(),members,member).need(project,"operate",existing?.code ?? project);
          return withMemberOperation(s,operation,scope.actor,()=>{
            const row=existing ? s.resources.find(r=>r.id===existing.id) :
              addTeamHost(s,current,scope.actor,{id:"ssh-team-"+randomUUID(),name,
                host:{...endpoint,platform,authMode:"password",hostKey:key,enabled:false,verified:false,next:0,reads:0}});
            if (!row?.teamHost || (existing && (!maintains(member,row) || (row.teamHost.generation ?? 0)!==generation)))
              throw new Problem("主机配置已变化，请刷新后再试。",409);
            if (existing) {
              requireUniqueEnabledHost(s,row);
              row.teamHost.hostKey=key; row.teamHost.platform=platform; row.teamHost.generation=generation+1;
              audit(s,project,"更新 SSH 密码",row.id,scope.actor,row.name,"接入人或值守管理员");
            }
            passwords.save(row.id,credentialBinding(row),password);
            recordTeamSample(s,current,row,sample);
            return {id:row.id,summary:teamInventorySummary(row)};
          });
        });
        members.finishIntake(project);
        target=project+" / "+id+" / "+scrub(name);
        return json({id,message:(existing ? "密码已更新，已读取最新指标。" : "已接入并取得首笔读数，每两分钟采集一次。")+summary});
      }
      if (path === "/api/team/sample") {
        const receipt = await collect(String(input.id),(s,r) => {
          teamScope(s,originals(),members,member).need(r.project,"operate",r.code);
          auditSource="station";auditProject=r.project;
          if (!maintains(member,r)) throw new Problem("请由接入人或值守管理员维护这台主机。",403);
        });
        return json({message:"已取得本次读数，后续按主机计划采集。"+(receipt?.summary ?? "")});
      }
      if (path === "/api/team/pause") {
        store.change("live",s => {
          const r = s.resources.find(r => r.id === input.id && r.teamHost);
          if (!r) throw new Problem("找不到主机。",404);
          teamScope(s,cfg,members,member).need(r.project,"operate",r.code);
          auditSource="station";auditProject=r.project;
          if (!maintains(member,r)) throw new Problem("请由接入人或值守管理员维护这台主机。",403);
          r.teamHost!.enabled = false; r.teamHost!.generation = (r.teamHost!.generation ?? 0) + 1;
          r.teamHost!.planRevision=randomUUID();
          r.tone = "muted"; r.status = "已暂停"; r.time = Date.now();
          const entry=audit(s,r.project,"暂停成员主机采集",r.id,scope.actor,r.name,"项目操作权限");
          if (operation!==undefined) entry.memberOperationId=Number(operation);
        });
        return json({message:"已暂停后续采集"});
      }
      throw new Problem("入口不存在。",404);
    } catch (err) {
      const known = err instanceof Problem;
      if (!known) console.error("成员工作台请求失败", (err as Error).name, (err as NodeJS.ErrnoException).code ?? "");
      json({message:known ? err.message : "成员工作台暂时无法完成请求。"},known ? err.status : 500);
    }
  }
  const server = loopback ? http(handle) : https({key:readFileSync(resolve(tlsDir,"server.key")),cert:readFileSync(resolve(tlsDir,"server.crt")),minVersion:"TLSv1.2"},handle);
  server.requestTimeout = 20000; server.headersTimeout = 10000;
  const clock = setInterval(() => {
    cloudWorker = Date.now();
    removals.cleanKeys();
    clouds.tick();
    void runInspections()?.catch(()=>console.error("巡检调度将在下轮重试。"));
    void renewCertificates()?.catch(()=>console.error("证书续签结果待复核。"));
    void deliverNotifications()?.catch(()=>console.error("成员企微告警投递待复核。"));
    try { collectDueHosts(); }
    catch { /* 下个周期重试 */ }
    for (const [ip,a] of attempts) if (a.until <= Date.now()) attempts.delete(ip);
  },5000);
  clock.unref();
  server.once("close",() => {
    clearInterval(clock); closing=true;
    if (delivery || inspecting || renewing) void Promise.allSettled([delivery,inspecting,renewing]).then(()=>clouds.close()); else clouds.close();
  });
  return {server,members,store,clouds,deliverNotifications,runInspections,renewCertificates};
}
if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  process.umask(0o077);
  const base = resolve(process.env.OPS_STATE_DIR ?? ".local");
  const envPath=resolve(base,"integrations.env");
  if (existsSync(envPath)) {
    const saved=parseEnv(readFileSync(envPath,"utf8"));
    const jobs=memberCertificateJobs(readConfig(resolve(base,"integrations.json")));
    for (const key of ["OPS_WECOM_CORP_ID","OPS_WECOM_AGENT_ID","OPS_WECOM_SECRET","OPS_PUBLIC_GATEWAY_KEY",...jobs.flatMap(j=>j.tokenEnv ? [j.tokenEnv] : [])]) {
      if (!process.env[key] && saved[key]) process.env[key]=saved[key];
    }
  }
  const opts = process.argv[2] === "--local-only"
    ? {address:"127.0.0.1",hostname:"localhost",port:Number(process.argv[3]),tlsDir:"",loopbackOnly:true}
    : {...JSON.parse(readFileSync(resolve(base,"team-lan.json"),"utf8")) as Settings,loopbackOnly:false};
  const app = buildTeamServer({...opts,base,localTest:false,config:undefined});
  app.server.listen(opts.port,opts.address);
}
