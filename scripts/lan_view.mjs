import { createHmac } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { BlockList, isIPv4 } from "node:net";
import { homedir, networkInterfaces } from "node:os";

const [device, approvedAddress, portText] = process.argv.slice(2);
const port = Number(portText);
if (!isIPv4(approvedAddress) || !Number.isInteger(port) || port < 1 || port > 65535) throw Error("公司网只读配置无效");
const peers = new BlockList();
peers.addSubnet(approvedAddress, 24, "ipv4");
function companyAddress() {
  return networkInterfaces()[device]?.find(n => n.family === "IPv4" && !n.internal &&
    n.netmask === "255.255.255.0" && peers.check(n.address, "ipv4"))?.address;
}
const address = companyAddress();
if (!address) throw Error("等待已授权的公司网接口");
const authority = address + ":" + port;
const origin = "http://" + authority;
const local = "http://127.0.0.1:4319";
const key = (await readFile(new URL("./view-key", import.meta.url), "utf8")).trim();
if (!/^[a-f0-9]{40}$/.test(key)) throw Error("查看链接配置无效");
const cookie = "yunxun_view=" + createHmac("sha256", key).update("lan-view-session-v1").digest("hex");
const entry = "/v/" + key + "/";
const readOnly = { message: "局域网预览仅支持查看。执行操作请使用本机工作台。" };

// 外层保留可转发的地址，工作台各页在同源内层导航。
const frame = (billing) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>云巡 · 局域网只读工作台</title><link rel="icon" href="/mark.svg"><style>
*{box-sizing:border-box}html,body{height:100%;margin:0}body{display:flex;flex-direction:column;background:#f4f7f6;color:#36564e;font:13px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}header{padding:5px 16px;border-bottom:1px solid #dce7e2}iframe{display:block;flex:1;min-height:0;width:100%;border:0}
</style></head><body><header>云巡运维工作台 · 局域网只读</header><iframe title="云巡运维工作台" loading="lazy" src="/#${billing ? "group=aliyun-billing" : "view=overview"}&amp;mode=live"></iframe></body></html>`;

function forViewer(snapshot) {
  const { mode, data, station } = snapshot;
  const resources = data.resources.filter(row => mode === "demo" || (
    row.module !== "access" && row.module !== "audit" && row.group !== "项目交接" &&
    (row.module !== "costs" || ["项目账单", "停服风险"].includes(row.group))
  )).map(({ action, execution, grant, application, ...row }) => row);
  const { projects, incidents, runs, series, updated, lastScheduled, sequence, policy, auditPolicy } = data;
  const visibleStation = {};
  for (const name of ["verification","watch","jobs","probes","accountBound","ecs","codex","codexVersion","since","wecom","phone","routes","worker","keyMinutes","urgentMinutes","nextRun"]) {
    visibleStation[name] = station[name];
  }
  return JSON.stringify({
    mode, data: {projects, incidents, resources, runs, series, updated, lastScheduled, sequence, policy, auditPolicy},
    station: {...visibleStation, operator:"本地只读", administratorsView:false, configDir:"工作台主机配置目录"},
  }, (_, value) => typeof value === "string" ? value.replaceAll(homedir() + "/", "~/") : value);
}

function send(req, res, status, type, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", type);
  res.end(req.method === "HEAD" ? undefined : data);
}
function problem(req, res, status, message) {
  send(req, res, status, "application/json; charset=utf-8", JSON.stringify({message}));
}
const assets = /^\/_next\/static\/[A-Za-z0-9_/.\-]+\.(?:js|css|woff2?|png|svg|jpg|jpeg|webp|ico)$/;
const server = createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Content-Security-Policy", "frame-ancestors 'self'; base-uri 'self'; form-action 'none'; object-src 'none'");
  try {
    if (companyAddress() !== address || req.headers.host !== authority || !peers.check(req.socket.remoteAddress, "ipv4") ||
        (req.headers.origin && req.headers.origin !== origin)) {
      return problem(req, res, 403, "需要从同一局域网的分享地址访问。");
    }
    if (!["GET","HEAD"].includes(req.method)) {
      res.setHeader("Allow", "GET, HEAD");
      return problem(req, res, 405, readOnly.message);
    }
    const url = new URL(req.url, origin);
    if (url.origin !== origin) return problem(req, res, 400, "地址无效。");
    const path = url.pathname;
    if (path === entry && (!url.search || url.search === "?page=billing")) {
      res.setHeader("Set-Cookie", cookie + "; Path=/; HttpOnly; SameSite=Strict");
      res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-src 'self'; img-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
      return send(req, res, 200, "text/html; charset=utf-8", frame(!!url.search));
    }
    if (!(req.headers.cookie || "").split(/;\s*/).includes(cookie)) {
      return problem(req, res, 403, "请打开收到的完整只读分享链接。");
    }
    let target;
    if (path === "/api/state") {
      const mode = url.searchParams.get("mode") ?? "live";
      if (!["live","demo"].includes(mode) || [...url.searchParams.keys()].some(k => k !== "mode"))
        return problem(req, res, 400, "数据来源无效。");
      target = "/api/state?mode=" + mode;
    } else if (path === "/favicon.ico") {
      return send(req, res, 204, "image/x-icon");
    } else if (path === "/" || path === "/mark.svg" || path === "/api/config/example" || (assets.test(path) && !path.includes(".."))) {
      target = path;
    } else {
      return problem(req, res, 404, "该入口不属于只读预览。");
    }

    // 仅向固定的本机数据源请求展示内容，来访者的身份头和请求体不进入工作台。
    const upstream = await fetch(local + target, {redirect:"error", signal:AbortSignal.timeout(8000)});
    if (!upstream.ok) {
      await upstream.body?.cancel();
      return problem(req, res, upstream.status === 404 ? 404 : 503, "工作台暂时无法提供此内容。");
    }
    if (path === "/api/state") {
      return send(req, res, 200, "application/json; charset=utf-8", forViewer(await upstream.json()));
    }
    if (assets.test(path)) res.setHeader("Cache-Control", "private,max-age=31536000,immutable");
    if (path === "/api/config/example") res.setHeader("Content-Disposition", 'attachment; filename="integrations.example.json"');
    return send(req, res, 200, upstream.headers.get("content-type") ?? "application/octet-stream", Buffer.from(await upstream.arrayBuffer()));
  } catch {
    return problem(req, res, 503, "工作台暂时无法连接，请稍后刷新。");
  }
});
server.requestTimeout = 15000;
server.headersTimeout = 12000;
server.listen(port, address, async () => {
  const link = new URL("./公司网只读链接.txt", import.meta.url);
  const staging = new URL("./.view-link-" + process.pid, import.meta.url);
  try {
    await writeFile(staging, origin + entry + "\n", {mode: 0o600});
    await rename(staging, link);
  } catch { server.close(); process.exitCode = 1; }
});
// 地址变更时交给 launchd 重新绑定。离开批准网段即停止服务。
setInterval(() => { if (companyAddress() !== address) process.exit(0); }, 5000).unref();
