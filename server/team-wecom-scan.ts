import { createHash, randomBytes } from "node:crypto";
import { memberOverviewPath, wecomScanMessages, type WecomScanIssue } from "../src/domain/wecom-scan.ts";
import { singleUser, wecomToken } from "./channels.ts";
import { Problem } from "./rules.ts";
import type { TeamIdentity } from "./team-identity.ts";

export const scanCallback = "/api/team/wecom/qr/callback";
export const scanLifetime = 300;
const digest = (value:string) => createHash("sha256").update(value).digest("hex");
const isNonce = (value:unknown):value is string => typeof value==="string" && /^[\w-]{43}$/.test(value);

type Scan = {corp:string; agent:string; originalSession:string; returnTo:string};

export class WecomScanFailure extends Problem {
  readonly issue:WecomScanIssue;
  constructor(issue:WecomScanIssue, status:number) {
    super(wecomScanMessages[issue],status);
    this.issue=issue;
  }
}

export class TeamWecomScan {
  private identity:TeamIdentity;
  constructor(identity:TeamIdentity) {
    this.identity=identity;
    identity.members.db.exec(
      "CREATE TABLE IF NOT EXISTS team_wecom_scans(stateHash TEXT PRIMARY KEY, browserHash TEXT UNIQUE NOT NULL, "+
      "origin TEXT NOT NULL, corp TEXT NOT NULL, agent TEXT NOT NULL, originalSession TEXT NOT NULL, returnTo TEXT NOT NULL, expires INTEGER NOT NULL)"
    );
  }

  start(origin:string, browserCookie:string, returnPath:unknown, session:string) {
    const corp=process.env.OPS_WECOM_CORP_ID!, agent=process.env.OPS_WECOM_AGENT_ID!;
    const state=randomBytes(32).toString("base64url");
    const browser=isNonce(browserCookie) ? browserCookie : randomBytes(32).toString("base64url");
    const returnTo=session && typeof returnPath==="string" && /^\/(?:member)?#[a-z0-9%&=._+-]{1,1200}$/i.test(returnPath)
      ? returnPath : session ? "/member#ssh" : memberOverviewPath;
    const {db}=this.identity.members;
    const now=Date.now();
    this.identity.members.transaction(()=>{
      db.prepare("DELETE FROM team_wecom_scans WHERE expires<=? OR browserHash=?").run(now,digest(browser));
      db.prepare("INSERT INTO team_wecom_scans VALUES(?,?,?,?,?,?,?,?)")
        .run(digest(state),digest(browser),origin,corp,agent,session ? digest(session) : "",returnTo,now+scanLifetime*1000);
    });
    const url=new URL("https://login.work.weixin.qq.com/wwlogin/sso/login");
    url.search=new URLSearchParams({
      login_type:"CorpApp",appid:corp,agentid:agent,redirect_uri:origin+scanCallback,state,lang:"zh",
    }).toString();
    return {browser,authorizeUrl:url.href};
  }

  consume(origin:string, browser:string, state:string|null) {
    if (!isNonce(browser) || !isNonce(state)) throw new WecomScanFailure("expired",403);
    const scan=this.identity.members.db.prepare(
      "DELETE FROM team_wecom_scans WHERE stateHash=? AND browserHash=? AND origin=? AND corp=? AND agent=? AND expires>? "+
      "RETURNING corp,agent,originalSession,returnTo"
    ).get(digest(state),digest(browser),origin,process.env.OPS_WECOM_CORP_ID!,process.env.OPS_WECOM_AGENT_ID!,Date.now()) as Scan|undefined;
    if (!scan) throw new WecomScanFailure("expired",403);
    return scan;
  }

  async finish(scan:Scan, code:string|null) {
    const members=this.identity.members;
    if (scan.originalSession && !members.sessionByHash(scan.originalSession)) throw new WecomScanFailure("signedOut",403);
    const userid=await this.verifiedUser(code);
    return members.transaction(()=>{
      if (scan.corp!==process.env.OPS_WECOM_CORP_ID || scan.agent!==process.env.OPS_WECOM_AGENT_ID)
        throw new WecomScanFailure("setup",503);
      if (scan.originalSession) {
        const member=members.sessionByHash(scan.originalSession);
        if (!member) throw new WecomScanFailure("signedOut",403);
        try { this.identity.linkVerifiedMember(member,scan.corp,userid); }
        catch (err) {
          if (err instanceof Problem && err.status===409) throw new WecomScanFailure("conflict",409);
          throw err;
        }
        return {member,token:undefined};
      }
      const member=this.identity.memberForVerifiedIdentity(scan.corp,userid);
      if (!member) throw new WecomScanFailure("disabled",403);
      // 新身份使用普通账号。若已有成员主动绑定，则沿用同一账号及其权限。
      return {member,token:members.startSession(member.login,true)};
    });
  }

  private async verifiedUser(code:string|null) {
    if (!code || Buffer.byteLength(code)>512 || /[\s\x00-\x1f\x7f]/.test(code))
      throw new WecomScanFailure("expired",403);
    try {
      const auth=await wecomToken(this.identity.request);
      if (auth.code===60020) throw new WecomScanFailure("ip",502);
      if (!auth.token) throw new WecomScanFailure("unavailable",502);
      const url=new URL("https://qyapi.weixin.qq.com/cgi-bin/auth/getuserinfo");
      url.search=new URLSearchParams({access_token:auth.token,code}).toString();
      const reply=await this.identity.request(url,{redirect:"error",signal:AbortSignal.timeout(8500)});
      const result=await reply.json();
      if (result.errcode===60020) throw new WecomScanFailure("ip",502);
      if (result.errcode===50001) throw new WecomScanFailure("domain",502);
      if (result.errcode===40029) throw new WecomScanFailure("expired",403);
      if (!reply.ok || result.errcode!==0) throw new WecomScanFailure("unavailable",502);
      if (!singleUser(result.userid)) throw new WecomScanFailure("wrongCompany",403);
      return result.userid;
    } catch (err) {
      if (err instanceof WecomScanFailure) throw err;
      throw new WecomScanFailure("unavailable",502);
    }
  }
}
