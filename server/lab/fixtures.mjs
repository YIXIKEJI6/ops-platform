import { createServer } from "node:http";
import { createServer as tlsServer, connect } from "node:tls";
import { readFile, writeFile, copyFile, stat } from "node:fs/promises";
import { DatabaseSync, backup } from "node:sqlite";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
const exec = promisify(execFile);
export const listen = (server) =>
  new Promise((yes, no) => {
    server.once("error", no);
    server.listen(0, "127.0.0.1", () => yes(server.address().port));
  });
export const close = (server) =>
  new Promise((yes) => {
    if (!server.listening) {
      yes();
      return;
    }
    server.close(yes);
    server.closeAllConnections?.();
  });
const fp = (b) => createHash("sha256").update(b).digest("hex");
export async function fixtures(root, id, token) {
  const cert = async (name, days) => {
    const key = join(root, name + ".key"),
      crt = join(root, name + ".crt");
    await exec("/usr/bin/openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-subj",
      "/CN=qa.local",
      "-days",
      String(days),
      "-keyout",
      key,
      "-out",
      crt,
    ]);
    const pair = { key: await readFile(key), cert: await readFile(crt) },
      x = new X509Certificate(pair.cert);
    return { pair, hash: fp(x.raw), expiresAt: Date.parse(x.validTo) };
  };
  const old = await cert("old", 4);
  let replacement = null;
  const tlsNodes = [];
  for (const name of ["A", "B"]) {
    const server = tlsServer(old.pair, (s) => s.end());
    tlsNodes.push({ name, server, port: await listen(server) });
  }
  const readTls = (port) =>
    new Promise((yes) => {
      const socket = connect(
        {
          host: "127.0.0.1",
          port,
          servername: "qa.local",
          rejectUnauthorized: false,
        },
        () => {
          const raw = socket.getPeerCertificate().raw;
          socket.destroy();
          yes(raw ? fp(raw) : null);
        },
      );
      socket.setTimeout(1500, () => socket.destroy());
      socket.on("error", () => yes(null));
      socket.on("close", () => yes(null));
    });
  const deployed = [];
  let depends = 0,
    timeoutUnbind = false,
    repairRestores = false;
  const bindingsPath = join(root, "routes.json");
  await writeFile(
    bindingsPath,
    JSON.stringify(["retired", "primary", "secondary"]),
  );
  const appDb = join(root, "source.sqlite"),
    pointDb = join(root, "point.sqlite"),
    isoDb = join(root, "isolated.sqlite");
  const original = new DatabaseSync(appDb);
  original.exec(
    "CREATE TABLE orders(id INTEGER PRIMARY KEY, value TEXT NOT NULL)",
  );
  original.prepare("INSERT INTO orders VALUES (1,?)").run(id);
  original.close();
  let database = appDb,
    faultAt = 0,
    verifiedAt = 0,
    inPlaceVerified = false,
    isolatedOK = false;
  const readOrder = (path) => {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return (
        db.prepare("SELECT value FROM orders WHERE id=1").get()?.value ?? ""
      );
    } finally {
      db.close();
    }
  };
  let healthy = true,
    repairCount = 0,
    failPrimary = false,
    ecsStatus = "Running";
  const cardProbe = { status: 200, ready: true, rejectSend: false, rejected: 0 };
  const messages = [],
    calls = [],
    requests = [],
    attempts = new Map();
  const bill = [
    ["i-laba", 40],
    ["i-labb", 30],
    ["i-shared", 20],
    ["i-other", 10],
  ].map(([InstanceID, PretaxAmount]) => ({
    InstanceID,
    PretaxAmount,
    Currency: "CNY",
    OwnerID: "100000000001",
    ProductName: "测试云实例",
    ProductCode: "ecs",
    Item: "PayAsYouGoBill",
  }));
  const adapters = {};
  let url = "";
  const http = createServer(async (req, res) => {
    const u = new URL(req.url, url || "http://127.0.0.1"),
      path = u.pathname;
    const send = (status, data) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(data));
    };
    try {
      if (path === "/watch" && req.method === "POST")
        return send(200, { accepted: true });
      if (path === "/health-service")
        return send(healthy ? 200 : 503, {
          status: healthy ? "business-ready" : "maintenance",
        });
      if (path === "/card-service")
        return send(cardProbe.status, { status: cardProbe.ready ? "dispatch-ready" : "warming-up" });
      if (path === "/machine-business") {
        const value = await adapters.vm?.query?.();
        return send(value === id ? 200 : 503, { order: value });
      }
      if (path === "/orders")
        return send(readOrder(database) === id ? 200 : 503, {
          order: readOrder(database),
        });
      if (path.startsWith("/binding/")) {
        const bindings = JSON.parse(await readFile(bindingsPath, "utf8"));
        return send(bindings.includes(path.slice(9)) ? 200 : 404, {
          route: path.slice(9),
        });
      }
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const b = raw ? JSON.parse(raw) : {};
      if (path.startsWith("/provider/")) {
        if (req.headers["x-lab-transport"] !== "fixture") return send(403, {});
        const action = req.headers["x-acs-action"],
          uri = path.split("/")[2];
        if (
          uri.endsWith("aliyuncs.com") &&
          (!String(req.headers.authorization).startsWith("ACS3-HMAC-SHA256") ||
            !req.headers["x-acs-date"])
        )
          return send(403, {});
        requests.push(String(action || path));
        if (action === "GetCallerIdentity")
          return send(200, { AccountId: "100000000001" });
        if (
          action === "DescribeMetricList" &&
          uri === "metrics.cn-hangzhou.aliyuncs.com"
        ) {
          const [{ instanceId }] = JSON.parse(u.searchParams.get("Dimensions"));
          const cpu = u.searchParams.get("MetricName") === "CPUUtilization";
          const timestamp =
            Math.floor(Number(u.searchParams.get("EndTime")) / 60000) * 60000;
          const rows =
            cpu || instanceId !== "i-shared"
              ? [
                  {
                    instanceId,
                    userId: "100000000001",
                    timestamp,
                    Average: cpu ? 14.3 : 43.5,
                  },
                ]
              : [];
          return send(200, {
            Success: true,
            Code: "200",
            Datapoints: JSON.stringify(rows),
          });
        }
        if (action === "DescribeInstances")
          return send(200, {
            Instances: {
              Instance: JSON.parse(
                u.searchParams.get("InstanceIds") || "[]",
              ).map((InstanceId) => ({
                InstanceId,
                InstanceName: "qa-" + InstanceId,
                Status: ecsStatus,
                InstanceChargeType: "PrePaid",
                ExpiredTime: new Date(Date.now() + 2 * 86400000).toISOString(),
              })),
            },
          });
        if (action === "DescribeDisks" || action === "DescribeSnapshots") {
          const params = u.searchParams, region = "cn-hangzhou", disk = "d-labdata";
          if (uri !== "ecs." + region + ".aliyuncs.com" || params.get("RegionId") !== region ||
              params.get("InstanceId") !== "i-laba") return send(403, {});
          if (action === "DescribeDisks") return params.get("DiskIds") === JSON.stringify([disk])
            ? send(200, {Disks:{Disk:[{DiskId: disk, InstanceId:"i-laba", RegionId:region, Status:"In_use"}]}}) : send(403, {});
          if (params.get("DiskId") !== disk) return send(403, {});
          const end = params.get("NextToken") === "lab-second-page";
          return send(200, {NextToken: end ? "" : "lab-second-page", Snapshots:{Snapshot:[{
            SourceDiskId:disk, RegionId:region, SnapshotId: end ? "s-labgood" : "s-labpending",
            Status: end ? "accomplished" : "progressing", CreationTime: new Date(Date.now() - (end ? 60000 : 1000)).toISOString(),
          }]}});
        }
        if (action === "DescribeInstanceBill") {
          const next = u.searchParams.get("NextToken");
          return send(200, {
            Success: true,
            Data: {
              BillingCycle: "2026-10",
              AccountID: "100000000001",
              Items: next ? bill.slice(2) : bill.slice(0, 3),
              NextToken: next ? "" : "page2",
            },
          });
        }
        if (path.endsWith("/gettoken"))
          return send(200, {
            errcode: 0,
            access_token: "loopback-only",
            expires_in: 7200,
          });
        if (path.endsWith("/agent/get")) return send(200, { errcode: 0, agentid: 1, close: 0 });
        if (path.endsWith("/message/send")) {
          if (cardProbe.rejectSend && b.template_card?.main_title?.desc?.startsWith("card-service · ")) {
            cardProbe.rejected++;
            return send(200, { errcode: 60020, errmsg: "not allow to access from ip: 192.0.2.8" });
          }
          if (failPrimary) return send(200, { errcode: 81013 });
          const msgid = randomUUID();
          messages.push({ b, msgid });
          return send(200, { errcode: 0, msgid });
        }
        if (action === "SingleCallByTts") {
          const CallId = randomUUID();
          calls.push({ to: u.searchParams.get("CalledNumber"), CallId });
          return send(200, { Code: "OK", CallId });
        }
        return send(404, {});
      }
      if (
        req.headers.authorization !== "Bearer " + token ||
        b.project !== "lab"
      )
        return send(403, {});
      if (path === "/repair") {
        repairCount++;
        if (repairRestores) healthy = true;
        return send(200, { accepted: true, attemptId: b.attemptId });
      }
      if (path !== "/adapter") return send(404, {});
      const adapter = adapters[b.resource];
      if (!adapter) return send(404, {});
      let body = {};
      if (b.operation === "inspect") body = await adapter.facts();
      else {
        if (!b.attemptId) return send(409, {});
        const key = b.resource + "/" + b.attemptId;
        if (!attempts.has(key)) {
          const applied = await adapter.apply(
            b.operation,
            b.target,
            b.reference,
            b,
          );
          attempts.set(key, {
            ...applied,
            accepted: true,
            attemptId: b.attemptId,
          });
        }
        body = attempts.get(key);
      }
      send(200, {
        ...body,
        project: "lab",
        resource: b.resource,
        observedAt: Date.now(),
      });
    } catch {
      send(503, { message: "测试对象暂无有效结果" });
    }
  });
  url = "http://127.0.0.1:" + (await listen(http));
  adapters.cert = {
    async facts() {
      return {
        complete: true,
        expiresAt: old.expiresAt,
        expected: replacement?.hash,
        issueSafe: true,
        bindings: await Promise.all(
          tlsNodes.map(async (n) => ({
            id: n.name,
            observed: await readTls(n.port),
            safeRetry: true,
          })),
        ),
      };
    },
    async apply(op, target, reference) {
      if (op === "issue" && !replacement) {
        replacement = await cert("new", 90);
        return {};
      }
      const node = tlsNodes.find((n) => n.name === target);
      if (op !== "deploy" || !node || reference !== replacement?.hash)
        throw Error();
      node.server.setSecureContext(replacement.pair);
      deployed.push(target);
      return {};
    },
  };
  adapters.retired = {
    async facts() {
      const names = ["retired", "primary", "secondary"],
        codes = await Promise.all(
          names.map(async (n) => (await fetch(url + "/binding/" + n)).status),
        );
      return {
        complete: true,
        sourceKnown: true,
        retired: true,
        lowRisk: true,
        dependencies: depends,
        targetState:
          codes[0] === 404
            ? "absent"
            : codes[0] === 200
              ? "present"
              : "unknown",
        retained: names
          .slice(1)
          .map((n, i) => ({ id: n, available: codes[i + 1] === 200 })),
      };
    },
    async apply(op) {
      if (op !== "unbind" || depends !== 0) throw Error();
      if (timeoutUnbind) throw Error();
      const current = JSON.parse(await readFile(bindingsPath, "utf8"));
      await writeFile(
        bindingsPath,
        JSON.stringify(current.filter((x) => x !== "retired")),
      );
      return {};
    },
  };
  adapters.db = {
    async facts() {
      const ok = (await fetch(url + "/orders")).status === 200;
      const pointAt = await stat(pointDb).then(
        (entry) => readOrder(pointDb) === id ? Math.floor(entry.mtimeMs) : 0,
        (error) => { if (error.code === "ENOENT") return 0; throw error; },
      );
      return {
        complete: true,
        affectedProjects: ["lab"],
        pointAt,
        faultAt,
        inPlaceVerified,
        isolatedOK,
        switched: database === isoDb,
        verifiedAt,
        businessOK: ok,
      };
    },
    async apply(op) {
      if (op === "backup") {
        const db = new DatabaseSync(appDb);
        try {
          await backup(db, pointDb);
        } finally {
          db.close();
        }
        if (readOrder(pointDb) !== id) throw Error();
      } else if (op === "restore") {
        await copyFile(pointDb, isoDb);
        isolatedOK = readOrder(isoDb) === id && readOrder(appDb) === "";
      } else if (op === "restoreInPlace") {
        await copyFile(pointDb, appDb);
        database = appDb;
        inPlaceVerified = (await fetch(url + "/orders")).status === 200;
        if (inPlaceVerified) verifiedAt = Date.now();
      } else if (op === "switch" && isolatedOK) {
        database = isoDb;
        if ((await fetch(url + "/orders")).status === 200)
          verifiedAt = Date.now();
      } else throw Error();
      return {};
    },
  };
  return {
    url,
    adapters,
    messages,
    calls,
    requests,
    deployed,
    cardProbe,
    get repairCount() {
      return repairCount;
    },
    setHealthy(v) {
      healthy = v;
    },
    setRepair(v) {
      repairRestores = v;
    },
    setPrimaryFailure(v) {
      failPrimary = v;
    },
    setDependencies(v) {
      depends = v;
    },
    setUncertain(v) {
      timeoutUnbind = v;
    },
    faultOriginal() {
      database = appDb;
      verifiedAt = 0;
      isolatedOK = false;
      inPlaceVerified = false;
      faultAt = Date.now();
    },
    faultData() {
      const db = new DatabaseSync(appDb);
      db.exec("DELETE FROM orders");
      db.close();
      faultAt = Date.now();
    },
    hashes: () => [old.hash, replacement?.hash],
    async cleanup() {
      await Promise.all([close(http), ...tlsNodes.map((n) => close(n.server))]);
    },
  };
}

let fixtureSequence = 0;
export async function fixtureWecomRequest(origin, env, input) {
  const {createCipheriv} = await import("node:crypto");
  const key = Buffer.from(env.OPS_WECOM_ENCODING_AES_KEY + "=", "base64"),
    stamp = String(Math.floor(Date.now() / 1000)), nonce = randomUUID();
  const cdata = (value) => "<![CDATA[" + value.replaceAll("]]>", "]]]]><![CDATA[>") + "]]>";
  const envelope = (name, value) => "<" + name + ">" + cdata(value) + "</" + name + ">";
  const member = input.member ?? "qa-owner", challenge = !!input.challenge;
  const fields = input.task ? {MsgType: "event", Event: "template_card_event", TaskId: input.task, CardType: "button_interaction",
    EventKey: input.key, CreateTime: stamp, ResponseCode: randomUUID()} :
    {MsgType: "text", MsgId: String(Date.now()) + String(++fixtureSequence), Content: input.text ?? ""};
  const xml = "<xml>" + Object.entries({ToUserName: "fixture", FromUserName: member, AgentID: "1", ...fields})
    .map(([name, value]) => envelope(name, value)).join("") + "</xml>";
  const msg = Buffer.from(challenge ? "verify-local-receiver" : xml),
    len = Buffer.alloc(4);
  len.writeUInt32BE(msg.length);
  const plain = Buffer.concat([
      Buffer.alloc(16, 4),
      len,
      msg,
      Buffer.from("fixture"),
    ]),
    pad = 32 - (plain.length % 32);
  const cipher = createCipheriv("aes-256-cbc", key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  const enc = Buffer.concat([
    cipher.update(Buffer.concat([plain, Buffer.alloc(pad, pad)])),
    cipher.final(),
  ]).toString("base64");
  const signature = createHash("sha1")
    .update([env.OPS_WECOM_CALLBACK_TOKEN, stamp, nonce, enc].sort().join(""))
    .digest("hex");
  const url =
    origin +
    "/callbacks/wecom?" +
    new URLSearchParams({ msg_signature: signature, timestamp: stamp, nonce });
  if (challenge) return {url: url + "&" + new URLSearchParams({echostr: enc}), signature};
  return {url, signature, req: {method: "POST", headers: {"content-type": "application/xml"},
    body: "<xml><Encrypt><![CDATA[" + enc + "]]></Encrypt></xml>"}};
}

export async function sendWecomReply(origin, env, incident, challenge = false) {
  const { url, signature, req } = await fixtureWecomRequest(origin, env, {challenge, text: "接手 " + incident});
  if (challenge) {
    const invalid = await fetch(url.replace(signature, "0".repeat(40)));
    if (invalid.status !== 403) throw Error("错误签名的 URL 验证被接受");
    const verified = await fetch(url);
    if (!verified.ok || await verified.text() !== "verify-local-receiver") throw Error("企微接收消息 URL 验证失败");
    return;
  }
  const valid = await fetch(url, req);
  if (valid.status !== 200) throw Error("已签名的企微回复未通过验证");
  await valid.text();
  const replay = await fetch(url, req);
  if (replay.status !== 200) throw Error("企微重试未返回已处理结果");
  const bad = await fetch(url.replace(signature, "0".repeat(40)), req);
  if (bad.status !== 403) throw Error("未拒绝无效回调签名");
}
