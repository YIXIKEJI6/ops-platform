import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { Problem } from "./rules.ts";
import { isActiveIncident, projectNameKey, type Project, type Workspace } from "../src/domain/model.ts";

const derive = promisify(scrypt);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const secret = () => randomBytes(32).toString("base64url");
export type TeamMember = { login: string; admin: number };
export const actorOf = (member: TeamMember) => "成员/" + member.login;
export function teamDirectory(base: string, account?: string) {
  return account ? resolve(base, "accounts", account, "team") : resolve(base, "team");
}
export function nameField(value: unknown, max = 64) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max || /[\x00-\x1f\x7f]/.test(value))
    throw new Problem("请填写有效名称，最多 " + max + " 字。");
  return value.trim();
}
function loginField(value: unknown) {
  const name = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!/^[a-z0-9][a-z0-9._-]{2,39}$/.test(name)) throw new Problem("账号用 3–40 个英文字母、数字、点、横线或下划线。");
  return name;
}

async function newPasswordRecord(password: unknown) {
  if (typeof password !== "string" || password.length < 12 || password.length > 128)
    throw new Problem("密码长度为 12–128 个字符。");
  const salt = randomBytes(16).toString("hex");
  const hash = await derive(password, salt, 64) as Buffer;
  return { salt, hash: hash.toString("hex") };
}

export class TeamMembers {
  db: DatabaseSync;
  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(resolve(dir, "members.sqlite"));
    this.db.exec(`
      PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS members(login TEXT PRIMARY KEY, hash TEXT NOT NULL, salt TEXT NOT NULL, admin INTEGER DEFAULT 0, disabled INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, login TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS scan_sessions(hash TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, login TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS archived_projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, login TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS intake_projects(login TEXT PRIMARY KEY, project TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS events(at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL);
    `);
  }
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const value = fn(); this.db.exec("COMMIT"); return value; }
    catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }
  event(actor: string, action: string, target: string) {
    this.db.prepare("INSERT INTO events VALUES(?,?,?,?)").run(Date.now(), actor, action, target);
  }
  ensureProject(login: string, title: unknown, available: () => Project[], selection?:{id?:string;used:Set<string>}) {
    const name = selection?.id ? "" : nameField(title);
    const key = projectNameKey(name);
    return this.transaction(() => {
      if (!this.member(login)) throw new Problem("请使用有效的成员账号。", 403);
      const matches = available().filter(project => selection?.id ? project.id===selection.id : projectNameKey(project.name) === key);
      if (selection?.id && !matches.length) throw new Problem("这个项目已移除，请刷新目录。",404);
      if (matches.length > 1) throw new Problem("有多个同名项目。请按编号选择已有项目，或填写其他项目名称。", 409);
      const existing=matches[0], id=existing?.id ?? "team-"+randomUUID();
      if (!existing) {
        this.db.prepare("INSERT INTO projects VALUES(?,?,?)").run(id,name,login);
        this.event(login,"创建项目",id);
      }
      if (selection) {
        this.db.prepare("DELETE FROM intake_projects WHERE login=? OR expires<=?").run(login,Date.now());
        if (!selection.used.has(id)) this.db.prepare("INSERT INTO intake_projects VALUES(?,?,?)").run(login,id,Date.now()+12*3600000);
      }
      return {id,name:existing?.name ?? name,created:!existing};
    });
  }
  intakeProject(login:string) {
    return this.db.prepare("SELECT project FROM intake_projects WHERE login=? AND expires>?").get(login,Date.now())?.project;
  }
  finishIntake(id:string) { this.db.prepare("DELETE FROM intake_projects WHERE project=?").run(id); }
  projects(archived=false): Project[] {
    const table=archived ? "archived_projects" : "projects";
    return this.db.prepare("SELECT id,name,login FROM "+table+" ORDER BY rowid").all().map(p =>
      ({ id: String(p.id), name: String(p.name), owner: actorOf({login: String(p.login), admin: 0}), backup: "" }));
  }
  removeProject(member:TeamMember,id:string,state:Workspace,inUse=false) {
    return this.transaction(()=>{
      const row=this.db.prepare("SELECT name,login FROM projects WHERE id=?").get(id);
      if (!row) throw new Problem("找不到可删除的团队项目。",404);
      if (!member.admin && row.login!==member.login) throw new Problem("请由创建人或值守管理员删除项目。",403);
      const resource=state.resources.find(r=>r.project===id && r.module!=="audit");
      if (resource) throw new Problem("请先移除项目中的「"+resource.name+"」，再删除项目。",409);
      if (state.incidents.some(a=>a.project===id && isActiveIncident(a)))
        throw new Problem("项目还有活动告警，请先在监控告警中处理。",409);
      if (inUse) throw new Problem("项目还在用于监控或巡检，请先处理关联配置。",409);
      this.finishIntake(id);
      this.db.prepare("INSERT INTO archived_projects SELECT * FROM projects WHERE id=?").run(id);
      this.db.prepare("DELETE FROM projects WHERE id=?").run(id);
      this.event(member.login,"删除团队项目",id);
      return String(row.name);
    });
  }
  member(login: string) {
    return this.db.prepare("SELECT login,admin FROM members WHERE login=? AND disabled=0").get(login) as TeamMember | undefined;
  }
  disable(login: string, issuer: string) {
    this.transaction(() => {
      const member = this.member(loginField(login));
      if (!member) throw new Problem("成员不存在。", 404);
      if (member.admin && Number(this.db.prepare("SELECT count(*) n FROM members WHERE admin=1 AND disabled=0").get()!.n) <= 1)
        throw new Problem("至少需要保留一名可用管理员。", 409);
      this.db.prepare("UPDATE members SET disabled=1 WHERE login=?").run(member.login);
      this.db.prepare("DELETE FROM sessions WHERE login=?").run(member.login);
      this.event(issuer, "停用账号", member.login);
    });
  }
  createWecomMember(userid:string): TeamMember {
    const candidate = "wx-" + userid.toLowerCase();
    const available = /^[a-z0-9._-]{4,40}$/.test(candidate) && !this.db.prepare("SELECT 1 FROM members WHERE login=?").get(candidate);
    const login = available ? candidate : "wx-" + randomUUID();
    this.insertAccount(login, { salt: "", hash: "" }, false);
    return {login, admin:0};
  }
  startSession(login: string, scanned = false) {
    const token = secret(), hash = digest(token);
    this.db.prepare("DELETE FROM sessions WHERE expires<=?").run(Date.now());
    this.db.prepare("INSERT INTO sessions VALUES(?,?,?)").run(hash, login, Date.now() + 12 * 3600000);
    if (scanned) {
      this.db.prepare("DELETE FROM scan_sessions WHERE hash NOT IN (SELECT hash FROM sessions)").run();
      this.db.prepare("INSERT INTO scan_sessions VALUES(?)").run(hash);
    }
    return token;
  }
  private insertAccount(login: string, credentials: { salt: string; hash: string }, admin: boolean) {
    if (this.db.prepare("SELECT 1 FROM members WHERE login=?").get(login))
      throw new Problem("该账号名已使用。", 409);
    this.db.prepare("INSERT INTO members(login,hash,salt,admin) VALUES(?,?,?,?)")
      .run(login, credentials.hash, credentials.salt, Number(admin));
  }
  async provision(input: Record<string, unknown>, issuer: string, admin=false) {
    const login = loginField(input.login);
    const credentials = await newPasswordRecord(input.password);
    return this.transaction(() => {
      this.insertAccount(login, credentials, admin);
      this.event(issuer, "开通个人账号", login);
      return login;
    });
  }
  async signIn(input: Record<string, unknown>) {
    const login = loginField(input.login), password = input.password;
    if (typeof password !== "string" || password.length > 128) throw new Problem("账号或密码无效。", 401);
    const row = this.db.prepare("SELECT salt,hash FROM members WHERE login=? AND disabled=0").get(login);
    const pw = await derive(password, String(row?.salt || "yunxun-team-missing"), 64) as Buffer;
    const stored = Buffer.from(String(row?.hash ?? ""), "hex");
    if (stored.length !== pw.length || !timingSafeEqual(pw, stored) || !this.member(login)) throw new Problem("账号或密码无效。", 401);
    return this.startSession(login);
  }
  session(token: string, scanOnly = false): TeamMember | undefined {
    if (!/^[\w-]{43}$/.test(token)) return undefined;
    return this.sessionByHash(digest(token), scanOnly);
  }
  sessionByHash(hash: string, scanOnly = false): TeamMember | undefined {
    return this.db.prepare("SELECT m.login,m.admin FROM sessions s JOIN members m ON m.login=s.login "+
      "WHERE s.hash=? AND s.expires>? AND m.disabled=0 AND (?=0 OR EXISTS (SELECT 1 FROM scan_sessions WHERE hash=s.hash))")
      .get(hash, Date.now(), Number(scanOnly)) as TeamMember | undefined;
  }
  logout(token: string) {
    const hash = digest(token);
    this.db.prepare("DELETE FROM sessions WHERE hash=?").run(hash);
    this.db.prepare("DELETE FROM scan_sessions WHERE hash=?").run(hash);
  }
}
