import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { signRpc } from "./aliyun.ts";
import type { Incident, Notice, Station } from "../src/domain/model.ts";
import type { LiveConfig } from "./config.ts";
import { memberFingerprint, wecomIncidentCard, wecomTextPlan } from "./wecom-plan.ts";
import { incidentGuide } from "./incident-guide.ts";
import type { WecomPush } from "./wecom-bot.ts";
export { wecomIncidentCard } from "./wecom-plan.ts";

type Result = { status: Notice["status"]; detail: string; providerId?: string; trustBlock?: { needsTrustedIp?: string } };
function trustedIpBlock(message: unknown) {
  const address = /from ip\s*[:：]?\s*([0-9a-f.:]+)/i.exec(typeof message === "string" ? message : "")?.[1];
  return address && isIP(address) ? { needsTrustedIp: address } : {};
}
export function channelConfig() {
  const e = process.env;
  return {
    wecom: !!(
      e.OPS_WECOM_CORP_ID &&
      e.OPS_WECOM_SECRET &&
      e.OPS_WECOM_AGENT_ID
    ),
    phone: !!(
      e.OPS_VOICE_KEY_ID &&
      e.OPS_VOICE_KEY_SECRET &&
      e.OPS_VOICE_TTS_CODE
    ),
  };
}

export function personalChannelAllowed(
  c: LiveConfig,
  a: Incident,
  channel: Notice["channel"],
) {
  if (!c.projects.some((p) => p.id === a.project && p.personal)) return true;
  const selected =
    c.notificationChannels?.[a.level === "紧急" ? "urgent" : "key"];
  return selected ? selected.includes(channel) : channel === "企业微信";
}

/** 个人项目的两个渠道分别就绪，保留尚未向服务商提交的通知。 */
export function pendingPersonalNoticeReason(
  c: LiveConfig,
  a: Incident,
  n: Notice,
  wecom: Station["personalWecom"],
): string {
  if (n.status !== "排队中") return "";
  const project = c.projects.find((p) => p.id === a.project && p.personal);
  if (!project) return "";
  if (n.person !== project.owner) return "待核对当前项目的本人接收身份";
  if (n.channel === "企业微信") {
    if (wecom?.ready) return "";
    return wecom?.detail || "正在核对企微应用和本人接收账号";
  }
  if (!c.contacts[n.person]?.phone) return "待登记本人语音接收号码";
  return channelConfig().phone ? "" : "等待语音服务调用凭据和已审核的语音模板";
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export function voiceRequest(phone: string, a: Incident, n: Notice) {
  const e = process.env,
    host = "dyvmsapi.aliyuncs.com";
  const params: Record<string, string> = {
    CalledNumber: phone,
    TtsCode: e.OPS_VOICE_TTS_CODE!,
    OutId: sha(n.id).slice(0, 15),
    PlayTimes: "1",
  };
  if (e.OPS_VOICE_SHOW_NUMBER)
    params.CalledShowNumber = e.OPS_VOICE_SHOW_NUMBER;
  if (e.OPS_VOICE_TEMPLATE_FIELD)
    params.TtsParam = JSON.stringify({ [e.OPS_VOICE_TEMPLATE_FIELD]: a.title });
  return signRpc(host, "SingleCallByTts", "2017-05-25", params, {
    id: e.OPS_VOICE_KEY_ID!,
    secret: e.OPS_VOICE_KEY_SECRET!,
    token: e.OPS_VOICE_STS_TOKEN,
  });
}
let tokenCache = { token: "", expires: 0, corp: "", secret: "" };
export async function wecomToken(request: typeof fetch) {
  const corp = process.env.OPS_WECOM_CORP_ID!, secret = process.env.OPS_WECOM_SECRET!;
  if (Date.now() < tokenCache.expires && tokenCache.corp === corp && tokenCache.secret === secret)
    return { token: tokenCache.token, code: 0 };
  const url = new URL("https://qyapi.weixin.qq.com/cgi-bin/gettoken");
  url.searchParams.set("corpid", process.env.OPS_WECOM_CORP_ID!);
  url.searchParams.set("corpsecret", process.env.OPS_WECOM_SECRET!);
  const res = await request(url, {
    redirect: "error",
    signal: AbortSignal.timeout(8500),
  });
  const token = await res.json();
  if (!res.ok || token.errcode !== 0 || !token.access_token)
    return {
      token: "",
      code: token.errcode,
      errmsg: typeof token.errmsg === "string" ? token.errmsg : undefined,
    };
  tokenCache = {
    corp, secret,
    token: token.access_token,
    expires: Date.now() + Math.max(0, Number(token.expires_in) - 120) * 1000,
  };
  return { token: tokenCache.token, code: 0 };
}

export async function wecomUserByMobile(request: typeof fetch, token: string, mobile: string) {
  const url = new URL("https://qyapi.weixin.qq.com/cgi-bin/user/getuserid");
  url.searchParams.set("access_token", token);
  const response = await request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mobile }),
    redirect: "error",
    signal: AbortSignal.timeout(8500),
  });
  const user = await response.json() as { errcode?: number; errmsg?: string; userid?: string };
  return { ok: response.ok && user.errcode === 0, user };
}

export async function checkPersonalWecom(
  c: LiveConfig,
  request: typeof fetch = fetch,
): Promise<Station["personalWecom"]> {
  const owners = new Set(
    c.projects.filter((p) => p.personal).map((p) => p.owner),
  );
  if (!owners.size) return;
  const owner = [...owners][0],
    contact = c.contacts[owner],
    mobile = process.env.OPS_PERSONAL_WECOM_MOBILE;
  const agentId = process.env.OPS_WECOM_AGENT_ID;
  const base = {
    at: Date.now(),
    ready: false,
    mobileKnown: !!mobile,
    ...(agentId && /^\d{1,20}$/.test(agentId) ? { agentId } : {}),
  };
  if (owners.size !== 1 || !contact)
    return { ...base, detail: "待确认唯一的本人接收身份" };
  if (!channelConfig().wecom) return { ...base, detail: "企微应用凭据待配置" };
  const failed = (out: { errcode?: number; errmsg?: string }, step: string) => {
    if (out.errcode === 60020) {
      return {
        ...base,
        detail: "待添加企业可信 IP（60020）",
        providerCode: 60020,
        ...trustedIpBlock(out.errmsg),
      };
    }
    if (out.errcode === 40014 || out.errcode === 42001) tokenCache.expires = 0;
    return {
      ...base,
      detail: step + "待核对，企微返回 " + safeCode(out.errcode),
      ...(Number.isSafeInteger(out.errcode) && out.errcode ? { providerCode: out.errcode } : {}),
    };
  };
  try {
    const auth = await wecomToken(request);
    if (!auth.token)
      return failed({ errcode: auth.code, errmsg: auth.errmsg }, "应用凭据");
    const agentUrl = new URL("https://qyapi.weixin.qq.com/cgi-bin/agent/get");
    agentUrl.searchParams.set("access_token", auth.token);
    agentUrl.searchParams.set("agentid", process.env.OPS_WECOM_AGENT_ID!);
    const appRes = await request(agentUrl, {
      redirect: "error",
      signal: AbortSignal.timeout(8500),
    });
    const app = await appRes.json();
    if (!appRes.ok || app.errcode !== 0) return failed(app, "应用读取");
    if (
      String(app.agentid) !== process.env.OPS_WECOM_AGENT_ID ||
      Number(app.close ?? 0) !== 0
    )
      return { ...base, detail: "请核对该自建应用是否已启用" };
    if (!contact.userId && mobile) {
      const { ok, user } = await wecomUserByMobile(request, auth.token, mobile);
      if (!ok) return failed(user, "本人手机号匹配");
      if (singleUser(user.userid)) contact.userId = user.userid;
    }
    if (!singleUser(contact.userId))
      return { ...base, detail: "待核对本人企微成员账号" };
    return { ...base, ready: true, detail: "应用已连通 · 本人接收账号已匹配" };
  } catch {
    return { ...base, detail: "连接企微接口失败，等待复核" };
  }
}
export function singleUser(id: unknown): id is string {
  return (
    typeof id === "string" &&
    id.toLowerCase() !== "@all" &&
    /^[\w.@-]{1,64}$/.test(id)
  );
}

async function sendWecomMessage(member: string, message: object, request: typeof fetch, allowed?: () => boolean): Promise<{status: Result["status"]; code?: number; errmsg?: string; providerId?: string}> {
  if (!singleUser(member) || !channelConfig().wecom) return {status: "未配置"};
  try {
    const auth = await wecomToken(request);
    if (!auth.token) return {status: "失败", code: auth.code, errmsg: auth.errmsg};
    if (allowed && !allowed()) return {status:"已取消"};
    const url = new URL("https://qyapi.weixin.qq.com/cgi-bin/message/send");
    url.searchParams.set("access_token", auth.token);
    const res = await request(url, {
      redirect: "error", method: "POST", signal: AbortSignal.timeout(8500),
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({touser: member, agentid: Number(process.env.OPS_WECOM_AGENT_ID), ...message,
        enable_duplicate_check: 1, duplicate_check_interval: 300}),
    });
    const result = await res.json();
    if (res.ok && result.errcode === 0 && !result.invaliduser && !result.unlicenseduser)
      return {status: "接口受理", providerId: result.msgid ? String(result.msgid) : undefined};
    if ([40014, 42001].includes(result.errcode)) tokenCache.expires = 0;
    return {status: "失败", code: result.errcode, errmsg: result.errmsg};
  } catch { return {status: "待核对"}; }
}

export async function sendWecomFeedback(member: string, body: string, request: typeof fetch = fetch, push?: WecomPush, allowed?: () => boolean) {
  if (allowed && !allowed()) return {status:"已取消" as const};
  // 企微文本消息上限为 2048 字节，保留完整字符。
  let content = "", length = 0;
  for (const ch of body) {
    length += Buffer.byteLength(ch);
    if (length > 2048) break;
    content += ch;
  }
  const message = {msgtype: "text", text: {content}};
  return push ? push(member, message) : sendWecomMessage(member, message, request, allowed);
}

export async function sendNotice(
  a: Incident,
  n: Notice,
  c: LiveConfig,
  request: typeof fetch = fetch,
  replyVerified = false,
  inbox?: { activeCount?: number; closureText?: string; memberUrl?: string },
  push?: WecomPush,
  allowed?: () => boolean,
): Promise<Result> {
  const contact = c.contacts[n.person],
    ready = channelConfig();
  const common = {
    redirect: "error" as const,
    signal: AbortSignal.timeout(8500),
  };
  const rejectedWecom = (code: unknown, message: unknown, detail: string): Result => {
    if (code === 60020 && !inbox?.memberUrl && c.projects.some((p) => p.id === a.project && p.personal && p.owner === n.person)
      && !personalChannelAllowed(c, a, "语音电话")) {
      return {
        status: "排队中", detail: "企微因企业可信 IP 拒绝本次请求（60020），已保留原通知，待连接复核。",
        trustBlock: trustedIpBlock(message),
      };
    }
    if (code===60020) return {status:"失败",detail:"企微拒绝当前出口，请管理员核对运维中心的企业可信 IP。"};
    if (code===0) return {status:"失败",detail:"企微未接受此成员，请核对应用可见范围及该成员的使用许可。"};
    return { status: "失败", detail: detail + safeCode(code) };
  };
  try {
    if (n.channel === "企业微信") {
      const cancelled = {status:"已取消" as const,detail:"成员已暂停接收，或该告警的接收权限已变化。"};
      if (allowed && !allowed()) return cancelled;
      if ((!push && !ready.wecom) || !contact?.userId)
        return {
          status: "未配置",
          detail: "需配置企业自建应用及该责任人的成员 ID。",
        };
      let result: {status: Result["status"]; code?: number; errmsg?: string; providerId?: string};
      let textFallback=false;
      if (n.stage === "关闭回执") {
        if (!inbox?.closureText || !singleUser(contact.userId) || (n.closure?.recipient && n.closure.recipient !== memberFingerprint(contact.userId)) ||
          Object.values(c.contacts).filter((v) => v.userId === contact.userId).length !== 1)
          return {status: "未配置", detail: "请核对关闭记录和处理人唯一绑定的企微成员账号。"};
        result = await sendWecomFeedback(contact.userId, inbox.closureText, request, push, allowed);
      } else {
        const message = {
          msgtype: "template_card", template_card: wecomIncidentCard(a, n, c, replyVerified, inbox?.activeCount,inbox?.memberUrl),
        };
        result = push ? await push(contact.userId, message) : await sendWecomMessage(contact.userId, message, request, allowed);
        // 仅在接口明确拒绝消息类型或模板参数后使用文字。无回执时保留原请求。
        if (result.status === "失败" && (result.code === 40008 || result.code === 40058)) {
          const card=message.template_card, link=card.card_type==="text_notice" ? card.card_action.url : undefined;
          const guide=a.guide ?? incidentGuide(a,c,[]);
          const body=wecomTextPlan(a,c,guide,n.stage,link)+(replyVerified && !link ? "\n回复「方案 "+a.id+"」查看原单进度。" : "");
          result=await sendWecomFeedback(contact.userId,body,request,push,allowed);
          textFallback=true;
        }
      }
      if (result.status === "已取消") return cancelled;
      if (result.status === "排队中") return {status: "排队中", detail: "等待内测机器人重新连接。"};
      if (result.status === "接口受理") return {status: result.status, providerId: result.providerId, detail: textFallback ?
        "企微已受理原单的文字通知，阅读状态待确认。" : "企微已接受发送请求，阅读状态待确认。"};
      if (result.status === "待核对") return {status: result.status, detail: "连接中断或无法确认回执，需核对原请求。"};
      return rejectedWecom(result.code, result.errmsg, "企微未接受该收件人或请求，错误码 ");
    }
    if (!ready.phone || !contact?.phone)
      return {
        status: "未配置",
        detail: "需配置语音服务、已审核模板和该责任人的电话号码。",
      };
    const { url, headers } = voiceRequest(contact.phone, a, n);
    const res = await request(url, { ...common, method: "POST", headers }),
      result = await res.json();
    if (res.ok && result.Code === "OK" && result.CallId)
      return {
        status: "接口受理",
        providerId: String(result.CallId),
        detail:
          "阿里云已受理外呼，接听状态待回执。调用编号 " +
          safeCode(result.CallId),
      };
    return {
      status: "失败",
      detail: "语音接口拒绝请求，错误码 " + safeCode(result.Code),
    };
  } catch {
    return {
      status: "待核对",
      detail: "连接中断或无法确认回执，需核对原请求。",
    };
  }
}
function safeCode(value: unknown) {
  return (
    String(value ?? "未知")
      .replace(/[^a-zA-Z0-9_^.\-]/g, "")
      .slice(0, 64) || "未知"
  );
}

export async function voiceReceipt(
  n: Notice,
  request: typeof fetch = fetch,
): Promise<"已接听" | "未接听" | null> {
  if (
    n.channel !== "语音电话" ||
    !n.providerId ||
    n.status !== "接口受理" ||
    !channelConfig().phone
  )
    return null;
  const date = new Date(n.at + 8 * 3600000),
    midnight =
      Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) -
      8 * 3600000;
  const { url, headers } = signRpc(
    "dyvmsapi.aliyuncs.com",
    "QueryCallDetailByCallId",
    "2017-05-25",
    {
      CallId: n.providerId,
      ProdId: "11000000300006",
      QueryDate: String(midnight),
    },
    {
      id: process.env.OPS_VOICE_KEY_ID!,
      secret: process.env.OPS_VOICE_KEY_SECRET!,
      token: process.env.OPS_VOICE_STS_TOKEN,
    },
  );
  try {
    const res = await request(url, {
        method: "POST",
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(6000),
      }),
      json = await res.json();
    if (!res.ok || json.Code !== "OK") return null;
    const d = typeof json.Data === "string" ? JSON.parse(json.Data) : json.Data;
    if (
      !d ||
      (!d.endDate && !d.bEndTime) ||
      d.duration == null ||
      String(d.duration).trim() === "" ||
      !Number.isFinite(Number(d.duration)) ||
      Number(d.duration) < 0
    )
      return null;
    return Number(d.duration) > 0 ? "已接听" : "未接听";
  } catch {
    return null;
  }
}
