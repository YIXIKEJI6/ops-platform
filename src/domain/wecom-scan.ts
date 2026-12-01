export type WecomScanStatus = "ready" | "office" | "setup";
export const memberOverviewPath = "/#mode=live";
export const memberDestinationKey = "yunxun-member-destination";
export const memberSshHostPath = (id: string) => "/member#ssh&host=" + encodeURIComponent(id);

const memberViews = new Set(["overview","alerts","resources","tasks","domains","images","backups","audit","station","verification","costs"]);
export function memberDestination(fragment: string) {
  if (!fragment.startsWith("#") || fragment.length>1200) return "";
  const requested = new URLSearchParams(fragment.slice(1));
  if (requested.has("cloud")) return "/member#cloud";
  if (requested.has("ssh")) {
    const host = requested.get("host");
    return host && /^ssh-team-[a-f0-9-]{36}$/.test(host) ? memberSshHostPath(host) : "/member#ssh";
  }
  const next = new URLSearchParams();
  const view = requested.get("view");
  if (view && !memberViews.has(view)) return "";
  if (view && view!=="overview") next.set("view",view);
  for (const key of ["project","group","id","review","trendTarget","trendMetric"]) {
    const value = requested.get(key);
    if (value && value.length<=240 && !/[\x00-\x1f\x7f]/.test(value)) next.set(key,value);
  }
  const source = requested.get("source");
  if (source && /^\d{8,24}$/.test(source)) next.set("source",source);
  if (!next.size) return "";
  next.set("mode","live");
  return "/#"+next;
}

export const wecomScanMessages = {
  office: "扫码登录需要公司的内网 HTTPS 域名。当前入口可用已有账号登录。",
  setup: "值守机尚未配置企业微信应用。",
  expired: "本次扫码已过期，请在当前浏览器重新发起。",
  ip: "企业微信未信任值守机出口 IP（60020）。请联系企微管理员配置应用的企业可信 IP。",
  domain: "企业微信未认可工作台的授权回调域。请联系企微管理员核对域名和端口。",
  wrongCompany: "请用本公司且在应用可见范围内的企业微信账号扫码。",
  signedOut: "原账号会话已失效。请重新登录后再绑定企业微信。",
  conflict: "这个云巡账号或企业微信身份已有绑定。请使用原绑定身份登录。",
  disabled: "此云巡账号已停用。",
  unavailable: "暂时无法完成企业微信登录，请重新发起扫码。",
} as const;

export type WecomScanIssue = keyof typeof wecomScanMessages;
