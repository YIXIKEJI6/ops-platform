import { createHash, createHmac, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { channelConfig, sendWecomFeedback, singleUser, wecomToken, wecomUserByMobile } from "./channels.ts";
import { Problem } from "./rules.ts";
import { TeamMembers, type TeamMember } from "./team-members.ts";
import type { Incident, Notice, Station } from "../src/domain/model.ts";
import type { LiveConfig } from "./config.ts";

const minute = 60000;
const sessionKey = (token:string) => createHash("sha256").update(token).digest("hex");
const proof = (token:string, id:string, code:string) => createHmac("sha256",token).update(id + ":" + code).digest();

type Binding = {corp:string; userid:string;wecomName:string};
type Receiving = { enabled: number; since: number; result: string; detail: string };
type Challenge = {id:string;sessionKey:string;corp:string;userid:string;proof:Uint8Array;tries:number;at:number;ready:number};
type Verification = {member:TeamMember} | {ip:string};
// 成员账号不能包含斜线。登录挑战只属于持有临时 Cookie 的浏览器，与绑定挑战分开。
const loginChallenge = (token:string) => "wecom/login/" + sessionKey(token);
export type TeamOperation = {id:number;at:number;actor:string;corp:string;wecom:string;wecomName:string;ip:string;action:string;target:string;result:string;source:string;project:string};

function wecomMobile(value:unknown) {
  const mobile=typeof value==="string" && value.length<=36 ? value.trim().replace(/[ ()-]/g,"") : "";
  const mainland=/^(?:\+86|0086)?(1[3-9]\d{9})$/.exec(mobile);
  if (mainland) return mainland[1];
  if (/^\+(?!86)[1-9]\d{6,14}$/.test(mobile)) return mobile;
  throw new Problem("请填写在企业微信登记的手机号。");
}

function limitRequests(recent:{at:number}[], at:number) {
  if (recent.some(row=>Number(row.at)>at-minute) || (recent.length===5 && Number(recent[4].at)>at-60*minute))
    throw new Problem("验证请求较多，请稍后再试。",429);
}

const wecomIpError="企业微信尚未信任值守机当前出口 IP（60020）。请由企微管理员核对应用的企业可信 IP。";

export class TeamIdentity {
  members: TeamMembers;
  request: typeof fetch;
  constructor(members:TeamMembers, request:typeof fetch = fetch) {
    this.members=members;
    this.request=request;
    members.db.exec([
      "CREATE TABLE IF NOT EXISTS team_bindings(login TEXT PRIMARY KEY, corp TEXT NOT NULL, userid TEXT COLLATE NOCASE NOT NULL, UNIQUE(corp,userid))",
      "CREATE TABLE IF NOT EXISTS team_wecom_receiving(login TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, since INTEGER NOT NULL DEFAULT 0, result TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '')",
      "CREATE TABLE IF NOT EXISTS team_challenges(id TEXT PRIMARY KEY, login TEXT NOT NULL, sessionKey TEXT NOT NULL, corp TEXT NOT NULL, userid TEXT COLLATE NOCASE NOT NULL, proof BLOB NOT NULL, tries INTEGER DEFAULT 0, at INTEGER NOT NULL, ready INTEGER DEFAULT 0)",
      "CREATE INDEX IF NOT EXISTS team_challenge_time ON team_challenges(at)",
      "CREATE INDEX IF NOT EXISTS team_challenge_subject ON team_challenges(login,at)",
      "CREATE INDEX IF NOT EXISTS team_challenge_recipient ON team_challenges(corp,userid,at)",
      "CREATE TABLE IF NOT EXISTS team_login_requests(at INTEGER NOT NULL, mobileKey TEXT NOT NULL, ip TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS team_login_request_time ON team_login_requests(at)",
      "CREATE INDEX IF NOT EXISTS team_login_request_mobile ON team_login_requests(mobileKey,at)",
      "CREATE INDEX IF NOT EXISTS team_login_request_peer ON team_login_requests(ip,at)",
      "CREATE TABLE IF NOT EXISTS team_operations(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL, corp TEXT NOT NULL, wecom TEXT NOT NULL, ip TEXT NOT NULL, action TEXT NOT NULL, target TEXT NOT NULL, result TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS team_operations_actor ON team_operations(actor,id)",
      "CREATE INDEX IF NOT EXISTS team_operations_time ON team_operations(at)"
    ].join(";"));
    members.transaction(()=>{
      for (const [table,columns] of [
        ["team_bindings",["wecomName"]],
        ["team_operations",["wecomName","source","project"]],
      ] as const) {
        const existing=new Set(members.db.prepare("PRAGMA table_info("+table+")").all().map(row=>row.name));
        for (const column of columns) if (!existing.has(column))
          members.db.exec("ALTER TABLE "+table+" ADD COLUMN "+column+" TEXT NOT NULL DEFAULT ''");
      }
    });
  }
  binding(login:string) {
    return this.members.db.prepare("SELECT corp,userid,wecomName FROM team_bindings WHERE login=?").get(login) as Binding|undefined;
  }
  projectIncidentNames(incidents: Incident[], config: LiveConfig) {
    const corp = process.env.OPS_WECOM_CORP_ID ?? "";
    const byLogin = this.members.db.prepare("SELECT wecomName FROM team_bindings WHERE corp=? AND login=?");
    const byUser = this.members.db.prepare("SELECT wecomName FROM team_bindings WHERE corp=? AND userid=?");
    const localNumber = this.members.db.prepare("SELECT rowid AS id FROM members WHERE login=?");
    const memberFallbacks = new Map<string,string>();
    const names = new Map<string,string>();
    for (const incident of incidents) {
      const people = new Set([incident.owner, incident.backup, incident.assignee, incident.handoffTo, incident.manualClosure?.actor, incident.review?.actor]);
      for (const notice of incident.notices) {
        people.add(notice.person);
        people.add(notice.clientReceipt?.actor);
      }
      const labels: [string,string][] = [];
      for (const actor of people) {
        if (!actor) continue;
        const member = actor.startsWith("成员/");
        const contact = Object.hasOwn(config.contacts, actor) ? config.contacts[actor].userId : undefined;
        const userid = contact || config.incidentDisplayAliases?.find(alias =>
          alias.corp === corp && alias.project === incident.project && alias.actor === actor)?.userid;
        const key = member ? actor.slice("成员/".length) : userid;
        let name = "";
        if (corp && key) {
          const cacheKey = (member ? "login/" : "userid/") + key;
          if (!names.has(cacheKey)) {
            const row = (member ? byLogin : byUser).get(corp, key);
            names.set(cacheKey, String(row?.wecomName ?? ""));
          }
          name = names.get(cacheKey)!;
        }
        if (name) labels.push([actor, name]);
        else if (member) {
          // 扫码自动生成的登录名可能来自企业微信 UserID，只展示工作台成员编号。
          if (!memberFallbacks.has(actor)) {
            const login = actor.slice("成员/".length);
            const number = login.startsWith("wx-") && localNumber.get(login)?.id;
            const label = login.startsWith("wx-")
              ? "成员 #" + (number || createHash("sha256").update(actor).digest("hex").slice(0, 12)) : actor;
            memberFallbacks.set(actor, label);
          }
          labels.push([actor, memberFallbacks.get(actor)!]);
        }
        else if (actor === "本人") labels.push([actor, "项目值守人（姓名待核实）"]);
      }
      if (labels.length) incident.displayNames = Object.fromEntries(labels);
    }
  }
  private receiving(login: string): Receiving {
    return this.members.db.prepare("SELECT enabled,since,result,detail FROM team_wecom_receiving WHERE login=?").get(login) as Receiving | undefined
      ?? {enabled:1,since:0,result:"",detail:""};
  }
  notificationState(login: string): NonNullable<Station["memberWecom"]> {
    const pref=this.receiving(login), enabled=Boolean(pref.enabled), binding=this.binding(login);
    if (!enabled) return {enabled,status:"已关闭",detail:"已暂停向我的企业微信发送告警。",tone:"muted"};
    if (!channelConfig().wecom) return {enabled,status:"应用待配置",detail:"请管理员连接企业微信「运维中心」应用。",tone:"warn"};
    if (!binding || binding.corp!==process.env.OPS_WECOM_CORP_ID)
      return {enabled,status:"待绑定",detail:"用本人的企业微信扫码绑定后即可接收。",tone:"warn",needsBinding:true};
    if (pref.result==="排队中") return {enabled,status:"等待投递",detail:pref.detail,tone:"warn"};
    if (pref.result==="失败" || pref.result==="待核对" || pref.result==="未配置")
      return {enabled,status:pref.result==="待核对" ? "投递待核对" : "投递异常",detail:pref.detail,tone:"warn"};
    return {enabled,status:pref.result==="接口受理" ? "接口已受理" : "身份已绑定",
      detail:pref.result==="接口受理" ? "最近一次发送已获企微受理，可在「运维中心」核对卡片。" : "本人负责的新告警将发送至企微「运维中心」。",tone:"good"};
  }
  setNotifications(login: string, enabled: unknown, now=Date.now()) {
    if (typeof enabled!=="boolean") throw new Problem("接收开关必须为开或关。",400);
    this.members.db.prepare(`INSERT INTO team_wecom_receiving(login,enabled,since) VALUES(?,?,?)
      ON CONFLICT(login) DO UPDATE SET enabled=excluded.enabled,since=excluded.since,result='',detail=''
      WHERE enabled<>excluded.enabled`).run(login,Number(enabled),now);
  }
  /** 只用本企业已验证的绑定。值守配置中的别名按企微成员 ID 匹配，不按姓名匹配。 */
  notificationTarget(person: string, configured: string | undefined, at: number) {
    const corp=process.env.OPS_WECOM_CORP_ID;
    const login=person.startsWith("成员/") ? person.slice("成员/".length) :
      corp && configured ? this.boundAccount(corp,configured)?.login : undefined;
    if (!login) return {userid:configured};
    const binding=this.binding(login), pref=this.receiving(login);
    if (!this.members.member(login) || !pref.enabled || at<pref.since)
      return {login,blocked:true};
    if (!binding || binding.corp!==corp || !singleUser(binding.userid) ||
        (configured && configured.toLowerCase()!==binding.userid.toLowerCase())) return {login};
    return {login,userid:binding.userid};
  }
  recordNotification(login: string, at: number, result: Notice["status"], detail: string) {
    if (result==="已取消") return;
    this.members.db.prepare(`INSERT INTO team_wecom_receiving(login,result,detail) VALUES(?,?,?)
      ON CONFLICT(login) DO UPDATE SET result=excluded.result,detail=excluded.detail WHERE enabled=1 AND since<=?`)
      .run(login,result,detail,at);
  }
  private boundAccount(corp:string,userid:string) {
    return this.members.db.prepare("SELECT login FROM team_bindings WHERE corp=? AND userid=?").get(corp,userid) as {login:string}|undefined;
  }
  linkVerifiedMember(member:TeamMember,corp:string,userid:string) {
    if (this.binding(member.login) || this.boundAccount(corp,userid))
      throw new Problem("此账号或企业微信身份已有绑定。",409);
    this.members.db.prepare("INSERT INTO team_bindings(login,corp,userid) VALUES(?,?,?)").run(member.login,corp,userid);
    this.members.db.prepare(`INSERT INTO team_wecom_receiving(login,since) VALUES(?,?)
      ON CONFLICT(login) DO UPDATE SET since=excluded.since`).run(member.login,Date.now());
  }
  // 调用方在已完成企微核验的事务内使用，同一企业和成员始终复用原账号。
  memberForVerifiedIdentity(corp:string,userid:string) {
    const bound=this.boundAccount(corp,userid);
    if (bound) return this.members.member(bound.login);
    const member=this.members.createWecomMember(userid);
    this.linkVerifiedMember(member,corp,userid);
    return member;
  }
  async fillDirectoryName(login:string) {
    const bound=this.binding(login);
    if (!bound || bound.corp!==process.env.OPS_WECOM_CORP_ID || !channelConfig().wecom) return;
    // 姓名是可选通讯录字段。只有企业和成员 ID 都匹配时才保存。
    try {
      const auth=await wecomToken(this.request);
      if (!auth.token) return;
      const url=new URL("https://qyapi.weixin.qq.com/cgi-bin/user/get");
      url.searchParams.set("access_token",auth.token);
      url.searchParams.set("userid",bound.userid);
      const response=await this.request(url,{redirect:"error",signal:AbortSignal.timeout(3000)});
      const user=await response.json();
      const name=typeof user.name==="string" ? user.name.trim() : "";
      if (!response.ok || user.errcode!==0 || !singleUser(user.userid) || user.userid.toLowerCase()!==bound.userid.toLowerCase() ||
          !name || name===bound.wecomName || name.length>128 || /[\x00-\x1f\x7f]/.test(name) || name.toLowerCase()===bound.userid.toLowerCase()) return;
      this.members.db.prepare("UPDATE team_bindings SET wecomName=? WHERE login=? AND corp=? AND userid=?")
        .run(name,login,bound.corp,bound.userid);
    } catch { /* 通讯录不可用时仍保留经核验的账号身份。 */ }
  }
  sendCode(member:TeamMember,token:string,value:unknown) {
    return this.requestCode({member},token,value);
  }
  startLogin(token:string,value:unknown,ip:string) {
    return this.requestCode({ip},token,value);
  }
  private limitLoginRequests(corp:string,mobile:string,ip:string,at:number) {
    const db=this.members.db;
    const key=createHmac("sha256",process.env.OPS_WECOM_SECRET!).update("login-mobile\0"+corp+"\0"+mobile).digest("hex");
    db.prepare("DELETE FROM team_login_requests WHERE at<=?").run(at-60*minute);
    const recent=db.prepare("SELECT at FROM team_login_requests WHERE mobileKey=? ORDER BY at DESC LIMIT 5").all(key) as {at:number}[];
    limitRequests(recent,at);
    const peers=db.prepare("SELECT count(*) AS total FROM team_login_requests WHERE ip=? AND at>?").get(ip,at-10*minute)!;
    const total=db.prepare("SELECT count(*) AS total FROM team_login_requests WHERE at>?").get(at-10*minute)!;
    if (Number(peers.total)>=60 || Number(total.total)>=300) throw new Problem("验证请求较多，请稍后再试。",429);
    db.prepare("INSERT INTO team_login_requests(at,mobileKey,ip) VALUES(?,?,?)").run(at,key,ip);
  }
  private async requestCode(flow:Verification,token:string,value:unknown) {
    const mobile=wecomMobile(value);
    const corp=process.env.OPS_WECOM_CORP_ID;
    if (!corp || !channelConfig().wecom) throw new Problem("值守机尚未配置企业微信应用。",503);
    const member="member" in flow ? flow.member : undefined;
    const subject=member?.login ?? loginChallenge(token);
    const db=this.members.db, id=randomUUID(), code=String(randomInt(10000000,100000000)), at=Date.now();
    this.members.transaction(()=>{
      if (member && this.binding(member.login)) throw new Problem("此账号已绑定企业微信。",409);
      if ("ip" in flow) this.limitLoginRequests(corp,mobile,flow.ip,at);
      db.prepare("DELETE FROM team_challenges WHERE at<?").run(at-24*60*minute);
      const recent=db.prepare("SELECT at FROM team_challenges WHERE login=? ORDER BY at DESC LIMIT 5").all(subject) as {at:number}[];
      limitRequests(recent,at);
      db.prepare("UPDATE team_challenges SET tries=5 WHERE login=?").run(subject);
      db.prepare("INSERT INTO team_challenges(id,login,sessionKey,corp,userid,proof,at) VALUES(?,?,?,?,?,?,?)")
        .run(id,subject,sessionKey(token),corp,"",proof(token,id,code),at);
    });
    try {
      const auth=await wecomToken(this.request);
      if (auth.code===60020) throw new Problem(wecomIpError,502);
      if (!auth.token) throw new Problem("企业微信应用鉴权失败，请核对应用凭据与企业可信 IP。",502);
      const {ok,user}=await wecomUserByMobile(this.request,auth.token,mobile);
      if (user.errcode===60020) throw new Problem(wecomIpError,502);
      const canonical=user.userid;
      if (!ok || !singleUser(canonical)) {
        if (!member && [40003,60111,60103,60104,60121].includes(Number(user.errcode))) return;
        throw new Problem("请核对你在企微登记的手机号。如果号码正确，请管理员确认你在应用的可见范围内。",422);
      }
      this.members.transaction(()=>{
        if ((member && this.members.session(token)?.login!==member.login) || process.env.OPS_WECOM_CORP_ID!==corp || Date.now()>=at+5*minute)
          throw new Problem("验证请求已过期，请重新登录后再试。",403);
        if (member && (this.binding(member.login) || this.boundAccount(corp,canonical)))
          throw new Problem("此账号或企业微信身份已有绑定。",409);
        const recent=db.prepare("SELECT at FROM team_challenges WHERE corp=? AND userid=? ORDER BY at DESC LIMIT 5").all(corp,canonical) as {at:number}[];
        limitRequests(recent,Date.now());
        if (!db.prepare("UPDATE team_challenges SET userid=? WHERE id=? AND tries<5").run(canonical,id).changes)
          throw new Problem("验证请求已更新。请使用最近一次请求。",409);
      });
      const operation=member ? "绑定云巡账号 "+member.login : "登录云巡运维工作台";
      const sent=await sendWecomFeedback(canonical,"你正在"+operation+"。验证码 "+code+"，5 分钟内有效。请仅在你本人打开的云巡页面或接入工具中填写。",this.request);
      if (sent.code===60020) throw new Problem(wecomIpError,502);
      if (sent.status!=="接口受理") throw new Problem("企业微信未受理验证消息，请核对应用可见范围和可信 IP。",502);
    } catch (error) {
      if (error instanceof Problem) throw error;
      throw new Problem("暂时无法连接企业微信，请稍后重试。",502);
    }
    if (!db.prepare("UPDATE team_challenges SET ready=1 WHERE id=? AND tries<5 AND at>?").run(id,Date.now()-5*minute).changes)
      throw new Problem("验证请求已更新或过期，请重新获取验证码。",409);
  }
  confirm(member:TeamMember, token:string, code:unknown) {
    this.consumeCode(member.login,token,code,row=>{
      if (this.members.session(token)?.login!==member.login) throw new Problem("请重新登录并核验。",403);
      this.linkVerifiedMember(member,row.corp,row.userid);
      return true;
    });
  }
  hasPendingLogin(token:string) {
    return !!this.members.db.prepare("SELECT 1 FROM team_challenges WHERE login=? AND ready=1 AND tries<5 AND at>?").get(loginChallenge(token),Date.now()-5*minute);
  }
  confirmLogin(token:string,code:unknown) {
    const result=this.consumeCode(loginChallenge(token),token,code,row=>{
      const member=this.memberForVerifiedIdentity(row.corp,row.userid);
      if (!member) return new Problem("此身份已停用。",403);
      if (member.admin) return new Problem("请使用值守管理员已有的账号登录。",403);
      return {member,token:this.members.startSession(member.login)};
    });
    if (result instanceof Problem) throw result;
    return result;
  }
  private consumeCode<T>(subject:string,token:string,code:unknown,onVerified:(row:Challenge)=>T):T {
    if (typeof code!=="string" || !/^\d{8}$/.test(code)) throw new Problem("请填写企业微信收到的 8 位验证码。");
    const db=this.members.db;
    const result=this.members.transaction(()=>{
      const row=db.prepare("SELECT * FROM team_challenges WHERE login=? ORDER BY at DESC LIMIT 1").get(subject) as Challenge|undefined;
      if (!row || !row.ready || row.tries>=5 || row.at+5*minute<=Date.now() || row.sessionKey!==sessionKey(token) || row.corp!==process.env.OPS_WECOM_CORP_ID) return;
      if (!timingSafeEqual(proof(token,row.id,code),row.proof)) {
        db.prepare("UPDATE team_challenges SET tries=tries+1 WHERE id=?").run(row.id);
        return;
      }
      const value=onVerified(row);
      db.prepare("DELETE FROM team_challenges WHERE login=?").run(subject);
      return value;
    });
    if (result===undefined) throw new Problem("验证码无效或已过期，请在获取验证码的浏览器或接入工具中重试。",403);
    return result;
  }
  begin(actor:TeamMember|undefined, ip:string, action:string, target:string, source="") {
    const bound=actor && this.binding(actor.login);
    return this.members.db.prepare("INSERT INTO team_operations(at,actor,corp,wecom,wecomName,ip,action,target,result,source) VALUES(?,?,?,?,?,?,?,?,?,?)")
      .run(Date.now(),actor?.login ?? "",bound?.corp ?? "",bound?.userid ?? "",bound?.wecomName ?? "",ip,action,target,"待核对",source).lastInsertRowid;
  }
  finish(id:number|bigint, status:number, target?:string, verified?:TeamMember, project?:string, source?:string) {
    const result=status<400 ? "成功" : "失败（HTTP "+status+"）";
    const bound=verified && this.binding(verified.login);
    this.members.db.prepare("UPDATE team_operations SET result=?,target=coalesce(?,target),actor=coalesce(?,actor),corp=coalesce(?,corp),wecom=coalesce(?,wecom),wecomName=coalesce(?,wecomName),project=coalesce(?,project),source=coalesce(?,source) WHERE id=?")
      .run(result,target ?? null,verified?.login ?? null,bound?.corp ?? null,bound?.userid ?? null,bound?.wecomName ?? null,project ?? null,source ?? null,id);
  }
  retainedOperations(member:TeamMember, since:number) {
    const db=this.members.db;
    return (member.admin ? db.prepare("SELECT * FROM team_operations WHERE at>=?").all(since)
      : db.prepare("SELECT * FROM team_operations WHERE actor=? AND at>=?").all(member.login,since)) as TeamOperation[];
  }
  list(member:TeamMember, before:string|null) {
    if (before!==null && (!/^[1-9][0-9]*$/.test(before) || !Number.isSafeInteger(Number(before)))) throw new Problem("无效的记录页。");
    const rows=this.members.db.prepare("SELECT * FROM team_operations WHERE id<? AND (?=1 OR actor=?) ORDER BY id DESC LIMIT 51")
      .all(before===null ? Number.MAX_SAFE_INTEGER : Number(before),member.admin,member.login) as TeamOperation[];
    return {entries:rows.slice(0,50),next:rows.length>50 ? rows[49].id : null,scope:member.admin ? "团队" : "本人"};
  }
}
