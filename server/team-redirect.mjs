import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BlockList } from "node:net";
const base = resolve(process.env.OPS_STATE_DIR ?? ".local");
const {address,port,network,tlsDir} = JSON.parse(readFileSync(resolve(base,"team-lan.json")));
const legacyPort = Number(process.argv[2]);
const peers = new BlockList(), [net,prefix] = network.split("/");
peers.addSubnet(net,Number(prefix),"ipv4");
const origin = "https://" + address + (port === 443 ? "" : ":" + port);
createServer((req,res) => {
  res.setHeader("Cache-Control","no-store");
  res.setHeader("Referrer-Policy","no-referrer");
  res.setHeader("X-Content-Type-Options","nosniff");
  if (!peers.check(req.socket.remoteAddress,"ipv4") || req.headers.host !== address + ":" + legacyPort) {res.writeHead(403);return res.end();}
  if (!["GET","HEAD"].includes(req.method)) {res.writeHead(405,{Allow:"GET, HEAD"});return res.end();}
  if (req.url === "/yunxun-lan-ca.crt") {
    res.writeHead(200,{"Content-Type":"application/x-x509-ca-cert","Content-Disposition":'attachment; filename="yunxun-lan-ca.crt"'});
    return res.end(req.method === "HEAD" ? undefined : readFileSync(resolve(tlsDir,"ca.crt")));
  }
  const doc = ["/guide.md","/guide.html"].includes(req.url) ? "/guide.md" : ["/features.md","/features.html"].includes(req.url) ? "/features.md" : "";
  res.writeHead(302,{Location:origin + (doc || (req.url?.endsWith("?page=billing") ? "/#group=aliyun-billing&mode=live" : "/"))});res.end();
}).listen(legacyPort,address);
