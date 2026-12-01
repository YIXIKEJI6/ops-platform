import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { buildTeamServer } from "../server/team-server.ts";

test("成员状态和 JS/CSS 按客户端编码协商传输，字节、鉴权和缓存语义保持一致", async t => {
  const base = mkdtempSync(join(tmpdir(), "yunxun-compression-"));
  const cwd = process.cwd();
  let app;
  t.after(async () => {
    if (app) {
      await new Promise(resolve => app.server.close(resolve));
      app.members.db.close();
      app.store.close();
    }
    process.chdir(cwd);
    rmSync(base, {recursive: true, force: true});
  });
  process.chdir(base);
  mkdirSync("out/_next/static/chunks", {recursive: true});
  const assets = {
    "fixture.js": ["application/javascript", Buffer.from("const record = '项目状态';\n".repeat(200))],
    "fixture.css": ["text/css", Buffer.from(".run { display: flex; }\n".repeat(200))],
    "fixture.woff2": ["font/woff2", Buffer.alloc(4096, 83)],
  };
  for (const [name, [, body]] of Object.entries(assets)) writeFileSync("out/_next/static/chunks/" + name, body);

  const probe = createServer();
  await new Promise(resolve => probe.listen(0, "127.0.0.1", resolve));
  const {port} = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const origin = "http://127.0.0.1:" + port;
  const project = {id: "fixture", name: "隔离项目", owner: "值守人", backup: ""};
  const config = {operator: "值守人", projects: [project], contacts: {}, routes: [], keyMinutes: 10, urgentMinutes: 5};
  app = buildTeamServer({base, port, address: "127.0.0.1", hostname: "localhost", tlsDir: "", localTest: true, config});
  await new Promise(resolve => app.server.listen(port, "127.0.0.1", resolve));

  function getResponse(path, {method = "GET", headers = {}, body} = {}) {
    return new Promise((resolve, reject) => {
      const req = request(origin + path, {method, headers}, response => {
        const chunks = [];
        response.on("data", chunk => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => resolve({status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks)}));
      });
      req.on("error", reject);
      req.end(body);
    });
  }

  const login = "fixture-user";
  const password = "compression-test-only";
  await app.members.provision({login, password}, "local");
  app.store.change("live", workspace => {
    workspace.resources.push({id: "large-record", code: "large-record", name: "验收样本", module: "resources",
      group: "压缩隔离样本", project: project.id, owner: project.owner, fields: [["样本数据", "隔离项目资源".repeat(1024)]],
      status: "已记录", time: 1});
  });
  const endpoint = "/api/state?mode=live";
  const anonymous = await getResponse(endpoint, {headers: {"Accept-Encoding": "gzip"}});
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers["content-encoding"], undefined);
  assert.equal(anonymous.headers["cache-control"], "no-store");

  const session = await getResponse("/api/team/login", {
    method: "POST",
    headers: {Origin: origin, "X-Workbench": "local", "Content-Type": "application/json", "Accept-Encoding": "gzip"},
    body: JSON.stringify({login, password}),
  });
  assert.equal(session.status, 200);
  assert.equal(session.headers["content-encoding"], undefined);
  const cookie = session.headers["set-cookie"][0].split(";")[0];
  const plain = await getResponse(endpoint, {headers: {Cookie: cookie}});
  const compressed = await getResponse(endpoint, {headers: {Cookie: cookie, "Accept-Encoding": "br, gzip"}});
  for (const response of [plain, compressed]) {
    assert.equal(response.status, 200);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.equal(response.headers["content-type"], "application/json; charset=utf-8");
    assert.equal(response.headers.vary, "Accept-Encoding");
    assert.equal(Number(response.headers["content-length"]), response.body.length);
  }
  assert.equal(plain.headers["content-encoding"], undefined);
  assert.equal(compressed.headers["content-encoding"], "gzip");
  assert.ok(compressed.body.length < plain.body.length / 4);
  assert.deepEqual(gunzipSync(compressed.body), plain.body);
  assert.equal(JSON.parse(plain.body).data.resources[0].id, "large-record");

  const head = await getResponse(endpoint, {method: "HEAD", headers: {Cookie: cookie, "Accept-Encoding": "gzip"}});
  assert.equal(head.status, 200);
  assert.equal(head.headers["content-encoding"], "gzip");
  assert.equal(head.headers["content-length"], compressed.headers["content-length"]);
  assert.equal(head.body.length, 0);
  const search = await getResponse(endpoint + "&view=search", {headers: {Cookie: cookie, "Accept-Encoding": "gzip"}});
  assert.deepEqual(JSON.parse(search.body), {runs: [], resources: []});
  assert.equal(search.headers["content-encoding"], undefined);

  for (const [name, [type, body]] of Object.entries(assets)) {
    const url = "/_next/static/chunks/" + name;
    const response = await getResponse(url, {headers: {"Accept-Encoding": "*;q=0.5"}});
    assert.equal(response.status, 200);
    assert.equal(response.headers["content-type"], type);
    assert.equal(response.headers["cache-control"], "no-store");
    if (type === "font/woff2") {
      assert.equal(response.headers["content-encoding"], undefined);
      assert.deepEqual(response.body, body);
      continue;
    }
    assert.equal(response.headers.vary, "Accept-Encoding");
    assert.equal(response.headers["content-encoding"], "gzip");
    assert.deepEqual(gunzipSync(response.body), body);
    for (const coding of ["gzip;q=0, *;q=1", "GZIP;q=0.4, identity;q=1", "br"]) {
      const fallback = await getResponse(url, {headers: {"Accept-Encoding": coding}});
      assert.equal(fallback.headers["content-encoding"], undefined);
      assert.equal(fallback.headers.vary, "Accept-Encoding");
      assert.deepEqual(fallback.body, body);
    }
  }
});
