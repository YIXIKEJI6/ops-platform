"""从成员电脑把本人指定的阿里云只读配置接入云巡。仅依赖 Python 3 标准库。"""
import argparse
import getpass
import http.client
from http.cookies import SimpleCookie
import json
import os
from pathlib import Path
import ssl
import sys
from urllib.parse import urlencode, urlsplit


def credentials(args):
    if args.profile:
        config = json.loads((Path.home() / ".aliyun/config.json").read_text(encoding="utf-8"))
        profile = next((p for p in config.get("profiles", []) if p.get("name") == args.profile), None)
        if not profile:
            raise ValueError("未找到指定的阿里云 CLI 配置名。")
        source = {"accessKeyId": profile.get("access_key_id"), "accessKeySecret": profile.get("access_key_secret"),
                  "securityToken": profile.get("sts_token")}
        if profile.get("mode") not in ("AK", "StsToken"):
            raise ValueError("该配置使用动态身份。请通过 --credentials-file 提供当前只读凭据。")
    else:
        source = json.loads(args.credentials_file.read_text(encoding="utf-8"))
    if not isinstance(source, dict) or not all(isinstance(source.get(k), str) and source[k] for k in ("accessKeyId", "accessKeySecret")):
        raise ValueError("只读配置需要 accessKeyId 和 accessKeySecret，可选 securityToken。")
    return {k: source[k] for k in ("accessKeyId", "accessKeySecret", "securityToken") if source.get(k)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--url", required=True, help="云巡 HTTPS 地址，或本机成员服务的 http://127.0.0.1:端口")
    parser.add_argument("--ca", type=Path, help="值守机发放的公开 CA，已受信任时可省略")
    auth = parser.add_mutually_exclusive_group()
    auth.add_argument("--member-code", action="store_true", help="在终端输入云巡成员页面生成的一次性接入授权码")
    auth.add_argument("--login", help="仅办公网或本机入口。使用已有云巡账号登录")
    parser.add_argument("--password-file", type=Path, help="仅一行本人登录密码。也可使用环境变量 YUNXUN_MEMBER_PASSWORD，或按提示输入")
    parser.add_argument("--name", required=True, help="同事在下拉框看到的云账号名称")
    parser.add_argument("--region", required=True, help="采集地域，例如 cn-hangzhou")
    files = parser.add_mutually_exclusive_group(required=True)
    files.add_argument("--profile", help="本人指定的阿里云 CLI AK 或 StsToken 配置名")
    files.add_argument("--credentials-file", type=Path, help="本人指定的只读凭据 JSON 文件")
    parser.add_argument("--account-id", help="预期的阿里云账号 UID，可选")
    parser.add_argument("--instance", action="append", default=[], help="只采集该实例，可重复指定。默认发现所选地域的 ECS")
    parser.add_argument("--cpu-limit", type=float, help="CPU 使用率达到该百分比时生成告警")
    parser.add_argument("--mem-limit", type=float, help="内存使用率达到该百分比时生成告警")
    args = parser.parse_args()
    url = urlsplit(args.url)
    loopback = url.scheme == "http" and url.hostname == "127.0.0.1" and url.port is not None and url.port > 0
    if (not loopback and url.scheme != "https") or not url.hostname or url.username is not None or url.password is not None or url.query or url.fragment or url.path not in ("", "/", "/member"):
        raise ValueError("请提供云巡 HTTPS 根地址，或值守机本机的 http://127.0.0.1:端口。")
    origin = url.scheme + "://" + url.netloc
    ctx = None if loopback else ssl.create_default_context(cafile=str(args.ca) if args.ca else None)
    payload = {"name": args.name, "region": args.region, "instances": args.instance, **credentials(args)}
    for key, value in (("cpuLimit", args.cpu_limit), ("memLimit", args.mem_limit), ("accountId", args.account_id)):
        if value is not None:
            payload[key] = value
    if args.password_file and not args.login:
        parser.error("--password-file 仅用于 --login 指定的已有账号")
    cookies = {}
    def request(path, data=None, code=None):
        connection = (http.client.HTTPConnection("127.0.0.1", url.port, timeout=180) if loopback
                      else http.client.HTTPSConnection(url.hostname, url.port or 443, context=ctx, timeout=180))
        headers = {"Origin": origin, "X-Workbench": "team", "Content-Type": "application/json"}
        if code:
            headers["Authorization"] = "Bearer " + code
        if cookies:
            headers["Cookie"] = "; ".join(name + "=" + value for name, value in cookies.items())
        try:
            connection.request("POST" if data is not None else "GET", path, json.dumps(data).encode() if data is not None else None, headers)
            reply = connection.getresponse()
            result = json.loads(reply.read())
            if not 200 <= reply.status < 300:
                raise ValueError("工作台返回 HTTP {}，{}".format(reply.status, result.get("message", "请核对连接。")))
            for header, value in reply.getheaders():
                if header.lower() == "set-cookie":
                    jar = SimpleCookie()
                    jar.load(value)
                    for name, item in jar.items():
                        if item["max-age"] == "0" or not item.value:
                            cookies.pop(name, None)
                        else:
                            cookies[name] = item.value
            return result
        finally:
            connection.close()

    def show_result(result, region):
        if not region or not region.get("lastRead"):
            raise ValueError("尚未取得该地域的首轮清单，请在「接入监控」核对状态。")
        print(json.dumps({**result, "status": region["status"], "lastRead": region["lastRead"],
                          "url": origin + "/#" + urlencode({"source": result["source"], "mode": "live"})}, ensure_ascii=False))

    if args.member_code:
        code = getpass.getpass("请在此终端输入云巡生成的一次性接入授权码：").strip()
        if len(code) != 43 or any(c not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-" for c in code):
            raise ValueError("接入授权码格式无效。")
        result = request("/api/team/sources/connect", payload, code)
        show_result(result, result)
        return
    if args.login:
        password = args.password_file.read_text(encoding="utf-8").rstrip("\r\n") if args.password_file else os.environ.get("YUNXUN_MEMBER_PASSWORD")
        request("/api/team/login", {"login": args.login, "password": password or getpass.getpass("云巡登录密码：")})
    else:
        mobile = input("企微登记的手机号：").strip()
        request("/api/team/wecom/login/start", {"mobile": mobile})
        code = getpass.getpass("请在企业微信「运维中心」查看并输入 8 位验证码：")
        request("/api/team/wecom/login/confirm", {"code": code.strip()})
    if not cookies or not request("/api/team").get("member"):
        raise ValueError("工作台未返回登录会话。")
    try:
        result = request("/api/team/sources", payload)
        listing = request("/api/team/sources")
        account = next((a for a in listing["sources"] if a["id"] == result["source"]), None)
        region = next((r for r in account["regions"] if r["region"] == args.region and r["lastRead"]), None) if account else None
        show_result(result, region)
    finally:
        try:
            request("/api/team/logout", {})
        except (OSError, ValueError, http.client.HTTPException):
            pass


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, http.client.HTTPException, EOFError) as error:
        sys.exit("接入未完成。{}".format(error))
