import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { BlockList, isIPv4 } from "node:net";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startExercise } from "./session.mjs";

const [address, portText = "4320", downloadDir] = process.argv.slice(2);
const port = Number(portText);
const privateNetworks = new BlockList();
privateNetworks.addSubnet("10.0.0.0", 8);
privateNetworks.addSubnet("172.16.0.0", 12);
privateNetworks.addSubnet("192.168.0.0", 16);
const binding = () => Object.values(networkInterfaces()).flat().find(row =>
  row?.family === "IPv4" && row.address === address && !row.internal);
const cidr = binding()?.cidr;
if (!isIPv4(address) || !privateNetworks.check(address) || !cidr || !Number.isInteger(port) || port < 1 || port > 65535)
  throw Error("请选择本机已连接的局域网 IPv4 地址和端口。用法为 node scripts/share.mjs <局域网IP> [端口] [交付包目录]");
const peers = new BlockList();
peers.addSubnet(address, Number(cidr.split("/")[1]));
const authority = address + ":" + port;
const origin = "http://" + authority;
const root = fileURLToPath(new URL("../", import.meta.url));
const publications = new Map([
  ["/guide.md", join(root, "安装使用手册.md")],
  ["/features.md", join(root, "功能与闭环清单.md")],
  ["/guide.html", join(root, "app/out/guide.html")],
  ["/features.html", join(root, "app/out/features.html")],
]);
if (downloadDir) {
  for (const name of ["yunxun-internal-test.zip", "yunxun-workbench-macos.zip", "SHA256SUMS.txt"])
    publications.set("/download/" + name, join(downloadDir, name));
}

const sessions = new Map();
const idleMs = 60 * 60_000;
function newSession() {
  const id = randomBytes(24).toString("hex");
  const entry = {id, lastActive: Date.now(), ready: startExercise()};
  sessions.set(id, entry);
  entry.ready.then(exercise => exercise.closed).catch(() => {}).finally(() => sessions.delete(id));
  return entry;
}
function closeSession(session) {
  sessions.delete(session.id);
  return session.ready.then(exercise => { exercise.stop(); return exercise.closed; }).catch(() => {});
}
const assets = /^\/_next\/static\/[a-zA-Z0-9_./-]+\.(?:js|css|woff2?|png|svg|jpg|jpeg|webp|ico)$/;
function problem(res, status, message) {
  res.writeHead(status, {"Content-Type": "application/json; charset=utf-8"});
  res.end(JSON.stringify({message}));
}
const server = createServer(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Security-Policy", "frame-ancestors 'self'; base-uri 'self'; object-src 'none'");
  try {
    if (req.headers.host !== authority || binding()?.cidr !== cidr || !peers.check(req.socket.remoteAddress) ||
        (req.headers.origin && req.headers.origin !== origin))
      return problem(res, 403, "请从同网段的内测地址访问。");
    const url = new URL(req.url, origin);
    if (url.origin !== origin) return problem(res, 400, "地址无效。");
    const path = url.pathname;
    const get = req.method === "GET" || req.method === "HEAD";
    const action = req.method === "POST" && path === "/api/action" && !url.search;
    if (!get && !action) return problem(res, 405, "此入口不支持该操作。");
    if (get && publications.has(path) && !url.search) {
      const file = await readFile(publications.get(path));
      const zip = path.endsWith(".zip");
      res.setHeader("Content-Type", zip ? "application/zip" : path.endsWith(".html") ? "text/html; charset=utf-8" : "text/plain; charset=utf-8");
      if (zip) res.setHeader("Content-Disposition", 'attachment; filename="' + path.split("/").pop() + '"');
      res.setHeader("Content-Length", file.length);
      return res.end(req.method === "HEAD" ? undefined : file);
    }
    if (path === "/api/state" && url.search !== "?mode=demo")
      return problem(res, 403, "此入口只提供本人的演练数据，请使用 mode=demo。");
    const page = path === "/" && get && !url.search;
    if (get && path === "/favicon.ico") { res.writeHead(204); return res.end(); }
    if (!page && !action && !(get && (path === "/api/state" || path === "/mark.svg" || assets.test(path))))
      return problem(res, 404, "内测没有这个入口。");
    if (action && (req.headers.origin !== origin || req.headers["x-workbench"] !== "local" ||
        req.headers["content-type"]?.split(";")[0] !== "application/json"))
      return problem(res, 403, "请在当前演练会话中提交 JSON 操作。");
    const cookie = (req.headers.cookie ?? "").split(/;\s*/).find(value => value.startsWith("yunxun_practice="));
    let session = sessions.get(cookie?.slice("yunxun_practice=".length));
    if (session && Date.now() - session.lastActive >= idleMs) {
      void closeSession(session);
      session = undefined;
    }
    if (!session) {
      if (!page) return problem(res, 409, "演练已结束，请重新打开首页开始个人练习。");
      if (sessions.size >= 24) return problem(res, 503, "演练席位已满，请稍后重试或使用本地练习包。");
      session = newSession();
      res.setHeader("Set-Cookie", "yunxun_practice=" + session.id + "; Path=/; HttpOnly; SameSite=Strict");
    }
    session.lastActive = Date.now();
    const exercise = await session.ready;
    let body;
    if (action) {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 16384) return problem(res, 413, "操作内容过长。");
        chunks.push(chunk);
      }
      body = Buffer.concat(chunks);
    }
    // 上游始终是本次演练新建的回环进程。来访者的 cookie、身份和凭据均不转发。
    const response = await fetch(exercise.origin + path + url.search, {
      method: action ? "POST" : "GET", body, redirect: "error", signal: AbortSignal.timeout(12000),
      headers: action ? {"Content-Type": "application/json", "X-Workbench": "local", Origin: exercise.origin} : {},
    });
    res.statusCode = response.status;
    res.setHeader("Content-Type", response.headers.get("content-type") ?? "application/octet-stream");
    if (assets.test(path) && response.ok) res.setHeader("Cache-Control", "private,max-age=31536000,immutable");
    if (req.method === "HEAD") { await response.body?.cancel(); return res.end(); }
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch {
    problem(res, 503, "演练暂时无法使用，请重新打开首页。");
  }
});
server.requestTimeout = 20000;
server.headersTimeout = 10000;
server.listen(port, address, () => console.log("团队个人演练 " + origin + "/#view=alerts&mode=demo"));
let stopping = false;
const maintenance = setInterval(() => {
  if (binding()?.cidr !== cidr) return shutdown();
  for (const session of sessions.values()) if (Date.now() - session.lastActive >= idleMs) void closeSession(session);
}, 30_000).unref();
async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearInterval(maintenance);
  server.close();
  await Promise.all([...sessions.values()].map(closeSession));
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
