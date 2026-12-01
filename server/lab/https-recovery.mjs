import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { join } from "node:path";
import { promisify } from "node:util";
import { close, listen } from "./fixtures.mjs";

const exec = promisify(execFile);

async function certificates(dir) {
  const openssl = (...args) => exec("/usr/bin/openssl", args, { cwd: dir, timeout: 10000 });
  await writeFile(join(dir, "probe-ca.cnf"), [
    "[req]", "distinguished_name=dn", "x509_extensions=ca", "[dn]", "[ca]",
    "basicConstraints=critical,CA:TRUE", "keyUsage=critical,keyCertSign,cRLSign",
  ].join("\n"));
  await openssl("req", "-new", "-x509", "-nodes", "-newkey", "rsa:2048", "-sha256",
    "-days", "2", "-subj", "/CN=Yunxun isolated probe CA", "-config", "probe-ca.cnf",
    "-keyout", "probe-ca.key", "-out", "probe-ca.crt");
  await openssl("req", "-new", "-nodes", "-newkey", "rsa:2048", "-subj", "/CN=probe",
    "-keyout", "probe-leaf.key", "-out", "probe-leaf.csr");
  const key = await readFile(join(dir, "probe-leaf.key"));
  async function sign(label, serial, names) {
    const ext = "probe-" + label + ".ext", crt = "probe-" + label + ".crt";
    await writeFile(join(dir, ext), [
      "basicConstraints=critical,CA:FALSE", "extendedKeyUsage=serverAuth",
      "keyUsage=critical,digitalSignature,keyEncipherment", "subjectAltName=" + names,
    ].join("\n"));
    await openssl("x509", "-req", "-sha256", "-days", "1", "-in", "probe-leaf.csr",
      "-CA", "probe-ca.crt", "-CAkey", "probe-ca.key", "-set_serial", serial,
      "-extfile", ext, "-out", crt);
    return { key, cert: await readFile(join(dir, crt)) };
  }
  return { wrong: await sign("wrong", "1", "DNS:other.invalid"),
    correct: await sign("correct", "2", "IP:127.0.0.1"), ca: join(dir, "probe-ca.crt") };
}

export async function verifyHttpsRecovery({ root, env, cfg, start, state, act, until }) {
  const project = "https-recovery", target = "tls-gateway", rule = "HTTPS 入口可用性";
  const material = await certificates(root);
  const token = randomBytes(32).toString("hex");
  let status = 503, allowed = false, ready = false, requests = 0;
  const endpoint = createServer(material.wrong, (request, response) => {
    requests++;
    if (request.headers.authorization !== "Bearer " + token || !allowed) {
      response.writeHead(403, { Connection: "close" }).end();
      return;
    }
    response.writeHead(status, { Connection: "close", "content-type": "application/json" });
    response.end(JSON.stringify({ other: { state: "completed" }, job: { state: ready ? "completed" : "running" } }));
  });
  try {
    const port = await listen(endpoint);
    env.NODE_EXTRA_CA_CERTS = material.ca;
    env.OPS_PROBE_LAB_JOB = token;
    cfg.projects.push({ id: project, name: "HTTPS 恢复演练", personal: true, owner: "值守甲", backup: "" });
    cfg.routes.push({ project, target, rule });
    cfg.probes.push({ project, target, rule, url: "https://127.0.0.1:" + port + "/ready",
      seconds: 86400, expectedStatus: 200, expectedJson: { path: ["job", "state"], equals: "completed" },
      tokenEnv: "OPS_PROBE_LAB_JOB", level: "关键" });
    await start("值守甲");
    const current = async () => (await state()).data.incidents.find((a) => a.project === project);
    const initial = await until(async () => {
      const a = await current();
      return a?.notices.some((n) => n.channel === "企业微信" && n.status === "接口受理") && a;
    });
    assert.match(initial.guide.headline, /域名不匹配/);
    assert.equal(requests, 0);
    const id = initial.id;
    await act("claim", { id });
    await act("adoptCertificatePlan", { id, revision: initial.guide.revision });
    const registered = await current();
    assert.equal(registered.status, "处理中");
    assert.match(registered.personalCardPreview.body, /已登记人工换证[\s\S]*部署完成后复测/);
    const recheck = async () => {
      await act("recheckIncident", { id, revision: (await current()).guide.revision });
      return current();
    };
    endpoint.setSecureContext(material.correct);
    endpoint.setTicketKeys(randomBytes(48));
    const denied = await recheck();
    assert.equal(denied.status, "处理中");
    assert.equal(denied.observations.at(-1).status, "待核实");
    assert.match(denied.observations.at(-1).detail, /HTTP 403.*只读凭据/);
    allowed = true;
    const unavailable = await recheck();
    assert.equal(unavailable.status, "处理中");
    assert.match(unavailable.observations.at(-1).detail, /HTTP 503/);
    status = 200;
    const partial = await recheck();
    assert.equal(partial.status, "处理中");
    assert.match(partial.observations.at(-1).detail, /HTTP 200.*业务字段 job\.state 未达到登记值/);
    ready = true;
    const end = await recheck(), last = end.observations.at(-1);
    assert.equal(end.id, id);
    assert.equal(end.status, "已恢复");
    assert.match(last.detail, /HTTP 200.*业务字段 job\.state 匹配登记值/);
    assert(last.at > end.last && end.history.some((h) => h.title === "复查通过"));
    assert.equal(end.notices.length, 1);
    return { detail: "证书域名不匹配触发告警，回环企微受理。接手并换证后，只读查询未授权、HTTP 503、HTTP 200 但指定任务仍在运行，均保留原单。核对指定任务的完成字段后，原单自动关闭。",
      evidence: [{ label: "隔离事件", value: id }, { label: "复测结果", value: last.detail }] };
  } finally {
    await close(endpoint);
  }
}
