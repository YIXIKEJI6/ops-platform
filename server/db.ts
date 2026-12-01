import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, existsSync, copyFileSync, constants } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  emptyWorkspace,
  type Mode,
  type Workspace,
} from "../src/domain/model.ts";
import { makeDemo } from "./fixtures.ts";
export function openStore(path: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const sample = resolve("integrations.example.json"),
    destination = resolve(dirname(path), "integrations.example.json");
  if (existsSync(sample) && !existsSync(destination)) {
    try {
      copyFileSync(sample, destination, constants.COPYFILE_EXCL);
    } catch (err) {
      if (!existsSync(destination)) throw err;
    }
  }
  const db = new DatabaseSync(path);
  db.exec(
    "PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS workspace(mode TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS seen(id TEXT PRIMARY KEY, reply TEXT NOT NULL);",
  );
  const read = db.prepare("SELECT data FROM workspace WHERE mode=?");
  const write = db.prepare(
    "INSERT INTO workspace(mode,data) VALUES (?,?) ON CONFLICT(mode) DO UPDATE SET data=excluded.data",
  );
  const seen = db.prepare("SELECT reply FROM seen WHERE id=?");
  const remember = db.prepare("INSERT INTO seen(id, reply) VALUES (?,?)");
  const load = (mode: Mode): Workspace =>
    JSON.parse(read.get(mode)!.data as string);
  const seed = db.prepare("INSERT OR IGNORE INTO workspace(mode,data) VALUES (?,?)");
  for (const mode of ["demo", "live"] as const)
    if (!read.get(mode))
      seed.run(
        mode,
        JSON.stringify(mode === "demo" ? makeDemo() : emptyWorkspace()),
      );
  function change<T>(mode: Mode, edit: (s: Workspace) => T, id = ""): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (id) {
        const old = seen.get(id);
        if (old) {
          db.exec("COMMIT");
          return JSON.parse(old.reply as string) as T;
        }
      }
      const s = load(mode),
        value = edit(s);
      s.updated = Date.now();
      write.run(mode, JSON.stringify(s));
      if (id) remember.run(id, JSON.stringify(value ?? null));
      db.exec("COMMIT");
      return value;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  return { liveDatabase: db, load, change, close: () => db.close() };
}

export function accountStore(
  base: string,
  accountId?: string,
): ReturnType<typeof openStore> {
  const local = openStore(resolve(base, "workbench.sqlite"));
  if (!accountId) return local;
  if (!/^\d{8,24}$/.test(accountId)) throw Error("云账号标识无效");
  const scoped = openStore(
    resolve(base, "accounts", accountId, "workbench.sqlite"),
  );
  const namespace = createHash("sha256")
    .update("yunxun-account/" + accountId)
    .digest("hex")
    .slice(0, 10)
    .toUpperCase();
  if (!scoped.load("live").realm)
    scoped.change("live", (s) => {
      s.realm = namespace;
    });
  const select = (mode: Mode) => (mode === "live" ? scoped : local);
  return {
    liveDatabase: scoped.liveDatabase,
    load: (mode) => select(mode).load(mode),
    change: <T>(mode: Mode, edit: (s: Workspace) => T, id = "") =>
      select(mode).change(mode, edit, id),
    close: () => {
      scoped.close();
      local.close();
    },
  };
}
