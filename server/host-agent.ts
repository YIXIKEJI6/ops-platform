import { createServer, request as httpRequest } from "node:http";
import {
  createHash,
  randomUUID,
  timingSafeEqual,
  X509Certificate,
} from "node:crypto";
import { checkServerIdentity, connect as tlsConnect } from "node:tls";
import { readFile, mkdir, lstat, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  beforeWrite,
  hook,
  performAction,
  Stopped,
  type Control,
  type Hook,
  type HostAction,
} from "./host-stages.ts";
import { validEndpoint } from "./operations.ts";

type Entry = {
  id: string;
  host: string;
  port: number;
  servername: string;
  caFile?: string;
  deploy?: Hook;
};
type Resource = {
  project: string;
  id: string;
  kind:
    | "certificate"
    | "binding"
    | "images"
    | "image"
    | "data"
    | "machine"
    | "repair";
  sourceCert?: string;
  newCert?: string;
  entries?: Entry[];
  issuer?: Hook;
  socket?: string;
  repoPrefix?: string;
  reference?: string;
  manifest?: string;
  link?: string;
  afterUnbind?: Hook;
  inspect?: Hook;
  actions?: Record<string, HostAction>;
};
type AgentConfig = { port: number; stateDir: string; resources: Resource[] };
type Facts = Record<string, any>;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
async function jsonFile(file?: string) {
  if (!file || !isAbsolute(file)) throw Error("未登记本机资料路径");
  return JSON.parse(await readFile(file, "utf8"));
}
async function manifest(file: string | undefined) {
  const m = await jsonFile(file);
  if (
    !Number.isSafeInteger(m.at) ||
    m.at > Date.now() + 2000 ||
    Date.now() - m.at > 900000
  )
    throw Error("部署或依赖清单时效不足");
  return m;
}
async function certificatePeer(entry: Entry, known: string) {
  const ca = entry.caFile ? await readFile(entry.caFile) : undefined;
  const missing = {observed:null,verified:false};
  return new Promise<{observed:string | null;verified:boolean}>((yes) => {
    const socket = tlsConnect(
      {
        host: entry.host,
        port: entry.port,
        servername: entry.servername,
        ca,
        rejectUnauthorized: false,
      },
      () => {
        const cert = socket.getPeerCertificate();
        const fingerprint = cert.raw && sha(cert.raw);
        const matchesName = !!cert.raw && !checkServerIdentity(entry.servername,cert);
        const verified = socket.authorized && matchesName;
        yes(fingerprint && matchesName && (verified || fingerprint===known) ? {observed:fingerprint,verified} : missing);
        socket.destroy();
      },
    );
    socket.setTimeout(3500, () => socket.destroy());
    socket.once("error", () => yes(missing));
    socket.once("close", () => yes(missing));
  });
}
async function readCert(file?: string) {
  if (!file || !isAbsolute(file)) return null;
  try {
    return new X509Certificate(await readFile(file));
  } catch {
    return null;
  }
}
async function statusOf(url: string, code: number, contains?: string) {
  if (!validEndpoint(url)) return false;
  try {
    const r = await fetch(url, {
      signal: AbortSignal.timeout(3500),
      redirect: "error",
    });
    if (!contains || r.status !== code) {
      await r.body?.cancel();
      return r.status === code && !contains;
    }
    const text = await r.text();
    return text.includes(contains);
  } catch {
    return false;
  }
}
async function engine(
  socket: string | undefined,
  path: string,
  method = "GET",
): Promise<any> {
  if (!socket || !isAbsolute(socket)) throw Error("未登记 Docker 套接字");
  return new Promise((yes, no) => {
    const req = httpRequest(
      { socketPath: socket, path, method, timeout: 7000 },
      (res) => {
        let size = 0;
        const buffers: Buffer[] = [];
        res.on("data", (b) => {
          size += b.length;
          if (size > 8_000_000) {
            res.destroy();
            no(Error("镜像清单过大"));
          } else buffers.push(b);
        });
        res.on("error", no);
        res.on("end", () => {
          if ((res.statusCode ?? 500) >= 400)
            return no(Error("Docker 请求失败"));
          try {
            const body = Buffer.concat(buffers).toString();
            yes(body ? JSON.parse(body) : null);
          } catch {
            no(Error("Docker 返回格式无效"));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", no);
    req.end();
  });
}
const digest = (id: string) => id.replace(/^sha256:/, "");
type ImageHistory = (
  r: Resource,
  id: string,
  used: number | null,
  released: number | null,
) => number | null;
export async function inspectHost(
  r: Resource,
  remember?: ImageHistory,
): Promise<Facts> {
  if (r.kind === "certificate") {
    const [old, newer] = await Promise.all([
      readCert(r.sourceCert),
      readCert(r.newCert),
    ]);
    if (!old || !r.entries) return { complete: false };
    const candidate =
      newer && Date.parse(newer.validTo) > Date.parse(old.validTo)
        ? newer
        : null;
    const now = Date.now();
    if (candidate && (!(Date.parse(candidate.validFrom)<=now && Date.parse(candidate.validTo)>now) ||
      r.entries.some(e=>!candidate.checkHost(e.servername)))) return {complete:false};
    const previous = sha(old.raw), expected = candidate ? sha(candidate.raw) : undefined;
    return {
      complete: true,
      expiresAt: Date.parse(old.validTo),
      expected,
      issueSafe: !!r.issuer,
      bindings: await Promise.all(
        r.entries.map(async (e) => {
          const evidence=await certificatePeer(e,previous);
          return {id:e.id,...evidence,safeRetry:!!e.deploy && evidence.observed!==expected};
        }),
      ),
    };
  }
  if (r.kind === "binding") {
    const m = await manifest(r.manifest);
    if (
      !Array.isArray(m.retained) ||
      !r.link ||
      !isAbsolute(r.link) ||
      !m.targetURL
    )
      return { complete: false };
    let link = "present";
    try {
      if (!(await lstat(r.link)).isSymbolicLink()) return { complete: false };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT")
        return { complete: false };
      link = "absent";
    }
    const targetOK = await statusOf(
      m.targetURL,
      link === "present" ? 200 : Number(m.removedStatus ?? 404),
      link === "present" ? m.expectedText : undefined,
    );
    return {
      complete: true,
      targetState: targetOK ? link : "unknown",
      sourceKnown: m.sourceKnown === true,
      dependencies: m.dependencies,
      retired: m.retired === true,
      lowRisk: m.lowRisk === true,
      noAffectedServices: m.noAffectedServices === true,
      configSource:
        typeof m.sourceName === "string" ? m.sourceName : "主机部署清单",
      retained: await Promise.all(
        m.retained.map(async (e: Facts) => ({
          id: e.id,
          available: await statusOf(e.url, 200, e.expectedText),
        })),
      ),
    };
  }
  if (r.kind === "images" || r.kind === "image") {
    const [images, containers, m, usage] = await Promise.all([
      engine(r.socket, "/images/json?all=0"),
      engine(r.socket, "/containers/json?all=1"),
      manifest(r.manifest),
      engine(r.socket, "/system/df").catch(() => null),
    ]);
    if (
      !Array.isArray(images) ||
      !Array.isArray(containers) ||
      !Array.isArray(m.entries)
    )
      return { complete: false };
    const items = images.flatMap((im: Facts) => {
      const id = digest(String(im.Id)),
        tags = (im.RepoTags ?? []).filter(
          (t: string) =>
            typeof t === "string" &&
            (!r.repoPrefix || t.startsWith(r.repoPrefix)),
        );
      if (!tags.length) return [];
      const deployments = m.entries.filter((d: Facts) => d.digest === id);
      const refs =
        deployments.length &&
        deployments.every(
          (d: Facts) => Number.isSafeInteger(d.references) && d.references >= 0,
        )
          ? deployments.reduce((a: number, d: Facts) => a + d.references, 0)
          : null;
      const running = containers.filter(
        (c: Facts) => c.ImageID === im.Id,
      ).length;
      const stamps = deployments
        .map((d: Facts) => d.lastReleasedAt)
        .filter(
          (at: unknown) =>
            Number.isSafeInteger(at) &&
            Number(at) > 0 &&
            Number(at) <= Date.now(),
        );
      const release = stamps.length ? Math.max(...stamps) : null;
      const disk = usage?.Images?.find((d: Facts) => d.Id === im.Id);
      return [
        {
          digest: id,
          tags,
          services: [
            ...new Set(
              deployments.flatMap((d: Facts) =>
                typeof d.service === "string" ? [d.service] : [],
              ),
            ),
          ],
          running,
          deployments: refs,
          releasedAt: remember
            ? remember(r, id, refs === null ? null : running + refs, release)
            : release,
          uniqueBytes:
            disk &&
            Number.isSafeInteger(disk.SharedSize) &&
            disk.SharedSize >= 0 &&
            disk.Size >= disk.SharedSize
              ? disk.Size - disk.SharedSize
              : null,
        },
      ];
    });
    if (r.kind === "images") return { complete: true, items };
    if (!r.reference || !/^sha256:[a-f0-9]{64}$/.test(r.reference))
      return { complete: false };
    const item = items.find((im: Facts) => im.digest === digest(r.reference!));
    if (!item && images.some((im: Facts) => im.Id === r.reference))
      return { complete: false };
    return item
      ? { ...item, complete: true, imageState: "present" }
      : { complete: true, digest: digest(r.reference), imageState: "absent" };
  }
  const facts = await hook(r.inspect, {
    project: r.project,
    resource: r.id,
    operation: "inspect",
  });
  return facts;
}
async function applyHost(
  r: Resource,
  b: Facts,
  control: Control,
  remember: ImageHistory,
) {
  const f = await inspectHost(r, remember);
  if (f.complete !== true) throw Error("执行前证据不完整");
  beforeWrite(control);
  if (r.kind === "certificate") {
    if (b.operation === "issue" && !f.expected && f.issueSafe)
      return performAction(r.issuer, b, control);
    const e = r.entries?.find((e) => e.id === b.target),
      state = f.bindings?.find((v: Facts) => v.id === b.target);
    if (
      b.operation === "deploy" &&
      e?.deploy &&
      state?.observed &&
      state.observed !== f.expected &&
      f.expected === b.reference
    )
      return performAction(e.deploy, b, control);
  } else if (
    r.kind === "binding" &&
    b.operation === "unbind" &&
    f.targetState === "present" &&
    f.sourceKnown &&
    (!b.automatic || (f.retired === true && f.lowRisk === true)) &&
    f.dependencies === 0 &&
    f.retained.every((e: Facts) => e.available) &&
    (f.retained.length || (f.retired && f.noAffectedServices)) &&
    JSON.stringify(f.retained.map((e: Facts) => e.id).sort()) === b.reference &&
    r.link
  ) {
    if (!(await lstat(r.link)).isSymbolicLink()) throw Error();
    beforeWrite(control);
    await unlink(r.link);
    if (r.afterUnbind) await hook(r.afterUnbind, b);
    return {};
  } else if (
    r.kind === "image" &&
    b.operation === "remove" &&
    f.imageState === "present" &&
    f.digest === b.reference &&
    f.running === 0 &&
    f.deployments === 0 &&
    Number.isSafeInteger(f.releasedAt) &&
    Number.isSafeInteger(b.retainMinutes) &&
    b.retainMinutes >= 0 &&
    Date.now() - f.releasedAt >= b.retainMinutes * 60000
  ) {
    const before = await engine(r.socket, "/system/df").catch(() => null);
    await engine(
      r.socket,
      "/images/" +
        encodeURIComponent(r.reference!) +
        "?force=false&noprune=true",
      "DELETE",
    );
    const after = await engine(r.socket, "/system/df").catch(() => null);
    const rest = (df: Facts) =>
      Array.isArray(df?.Images)
        ? df.Images.map((i: Facts) => i.Id)
            .filter((id: string) => id !== r.reference)
            .sort()
        : null;
    const stable =
      Array.isArray(before?.Images) &&
      Array.isArray(after?.Images) &&
      JSON.stringify(rest(before)) === JSON.stringify(rest(after)) &&
      before.Images.some((x: Facts) => x.Id === r.reference) &&
      !after.Images.some((x: Facts) => x.Id === r.reference);
    return stable &&
      Number.isSafeInteger(before.LayersSize) &&
      Number.isSafeInteger(after.LayersSize) &&
      before.LayersSize >= after.LayersSize &&
      after.LayersSize >= 0
      ? { reclaimedBytes: before.LayersSize - after.LayersSize }
      : {};
  } else if (
    ["machine", "data"].includes(r.kind) &&
    ["backup", "restore", "switch", "restoreInPlace"].includes(b.operation) &&
    r.actions?.[b.operation]
  )
    return performAction(r.actions[b.operation], b, control);
  throw Error("动作或目标未通过当前执行器范围核对");
}
export function startHostAgent(config: AgentConfig, token: string) {
  if (
    !token ||
    token.length < 24 ||
    !isAbsolute(config.stateDir) ||
    !Number.isInteger(config.port) ||
    config.port < 1 ||
    config.port > 65535
  )
    throw Error("主机执行器配置不完整");
  const ids = new Set(config.resources.map((r) => r.project + "/" + r.id));
  if (ids.size !== config.resources.length) throw Error("执行资源重复");
  const db = new DatabaseSync(join(config.stateDir, "attempts.sqlite"));
  db.exec(
    "CREATE TABLE IF NOT EXISTS attempt(id TEXT PRIMARY KEY, scope TEXT, receipt TEXT)",
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS image_ref(scope TEXT PRIMARY KEY, used INTEGER, checked INTEGER, released INTEGER)",
  );
  const remember: ImageHistory = (r, id, used, raw) => {
    const key = JSON.stringify([r.project, r.socket, id]),
      now = Date.now();
    const prior = db
      .prepare("SELECT used,checked,released FROM image_ref WHERE scope=?")
      .get(key);
    let release = raw;
    if (used !== 0) release = null;
    else if (prior && Number(prior.used) !== 0)
      release = raw && raw >= Number(prior.checked) ? raw : now;
    else if (prior?.released)
      release = Math.max(Number(prior.released), raw ?? 0);
    db.prepare("INSERT OR REPLACE INTO image_ref VALUES(?,?,?,?)").run(
      key,
      used ?? -1,
      now,
      release,
    );
    return release;
  };
  const locks = new Set<string>();
  const controllers = new Map<string, Control>();
  const server = createServer(async (req, res) => {
    const reply = (code: number, j: Facts) => {
      res.writeHead(code, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify(j));
    };
    const auth = Buffer.from(req.headers.authorization ?? ""),
      expected = Buffer.from("Bearer " + token);
    if (
      req.method !== "POST" ||
      req.url !== "/v1/operations" ||
      req.headers.origin ||
      auth.length !== expected.length ||
      !timingSafeEqual(auth, expected)
    ) {
      reply(403, {});
      return;
    }
    let lock = "";
    try {
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 16000) throw Error();
        chunks.push(chunk);
      }
      const b = JSON.parse(Buffer.concat(chunks).toString()),
        r = config.resources.find(
          (r) => r.project === b.project && r.id === b.resource,
        );
      if (!r) {
        reply(404, {});
        return;
      }
      const base = { project: r.project, resource: r.id };
      if (b.operation === "inspect") {
        reply(200, {
          ...(await inspectHost(r, remember)),
          ...base,
          taskControl: 1,
          observedAt: Date.now(),
        });
        return;
      }
      if (
        typeof b.attemptId !== "string" ||
        !/^[a-zA-Z0-9-]{1,100}$/.test(b.attemptId)
      )
        throw Error();
      const inquiry =
        b.operation === "cancel" || b.operation === "execution-status";
      const scope = JSON.stringify([
          r.project,
          r.id,
          inquiry ? b.originalOperation : b.operation,
          b.target,
          b.reference,
        ]),
        key = r.project + "/" + r.id,
        prior = db
          .prepare("SELECT scope,receipt FROM attempt WHERE id=?")
          .get(b.attemptId);
      const replyReceipt = (value: Facts) =>
        reply(200, { ...value, ...base, observedAt: Date.now() });
      if (inquiry) {
        if (
          typeof b.originalOperation !== "string" ||
          !b.originalOperation ||
          (prior && prior.scope !== scope)
        ) {
          reply(409, {});
          return;
        }
        if (prior?.receipt) {
          replyReceipt(JSON.parse(String(prior.receipt)));
          return;
        }
        const control = controllers.get(b.attemptId);
        if (control && b.operation === "cancel") {
          control.requested = true;
          control.interrupt?.();
        }
        if (!prior && b.operation === "cancel") {
          // 撤权可能先于写请求到达。保存终态使稍后到达的同编号写请求直接返回本回执。
          const receipt = {
            accepted: false,
            attemptId: b.attemptId,
            receiptId: randomUUID(),
            completedAt: Date.now(),
            outcome: "stopped",
            stopMode: "immediate",
            boundary: "任务尚未启动",
          };
          db.prepare("INSERT INTO attempt VALUES(?,?,?)").run(
            b.attemptId,
            scope,
            JSON.stringify(receipt),
          );
          replyReceipt(receipt);
          return;
        }
        replyReceipt({
          attemptId: b.attemptId,
          outcome: control
            ? control.requested
              ? "stopping"
              : "running"
            : "unknown",
        });
        return;
      }
      if (prior) {
        if (prior.scope !== scope || !prior.receipt) {
          reply(409, {});
          return;
        }
        reply(200, {
          ...JSON.parse(String(prior.receipt)),
          ...base,
          observedAt: Date.now(),
        });
        return;
      }
      if (locks.has(key)) {
        reply(409, {});
        return;
      }
      lock = key;
      locks.add(lock);
      db.prepare("INSERT INTO attempt VALUES(?,?,NULL)").run(
        b.attemptId,
        scope,
      );
      const control: Control = { requested: false };
      controllers.set(b.attemptId, control);
      let outcome: Facts;
      try {
        const result =
          r.kind === "repair" && b.operation === "repair"
            ? await performAction(r.actions?.repair, b, control)
            : await applyHost(r, b, control, remember);
        outcome = {
          accepted: true,
          outcome: "completed",
          ...(Number.isSafeInteger(result.reclaimedBytes)
            ? { reclaimedBytes: result.reclaimedBytes }
            : {}),
        };
      } catch (err) {
        if (!(err instanceof Stopped)) throw err;
        outcome = {
          accepted: false,
          outcome: "stopped",
          stopMode: err.mode,
          boundary: err.boundary,
        };
      } finally {
        controllers.delete(b.attemptId);
      }
      const receipt = {
        ...outcome,
        attemptId: b.attemptId,
        completedAt: Date.now(),
        receiptId: randomUUID(),
      };
      db.prepare("UPDATE attempt SET receipt=? WHERE id=?").run(
        JSON.stringify(receipt),
        b.attemptId,
      );
      reply(200, { ...receipt, ...base, observedAt: Date.now() });
    } catch {
      reply(503, { message: "对象执行或核验尚无确定结果" });
    } finally {
      if (lock) locks.delete(lock);
    }
  });
  server.once("close", () => db.close());
  return server.listen(config.port, "127.0.0.1");
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  process.umask(0o077);
  const config = await jsonFile(process.env.OPS_HOST_CONFIG);
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  startHostAgent(config, process.env.OPS_HOST_TOKEN ?? "");
}
