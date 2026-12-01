"""在已授权的 ECS 上读取运行中 Nginx 的站点与公钥证书元数据。"""
import base64
import email.utils
import glob
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import signal
import socket
import ssl
import stat
import time
from urllib.parse import urlsplit

DNS_NAME = re.compile(r"(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$")
NGINX = {"nginx", "openresty", "tengine"}
TOKENS = re.compile(r"""#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[{};]|(?:\\.|[^\s"'{};#])+""")
MAX_FILE = 2 * 1024 * 1024


def dns_name(value):
    value = value.lower().rstrip(".")
    return value if len(value) <= 253 and DNS_NAME.fullmatch(value) else None


def leaf_info(path):
    # 只处理 ssl_certificate 指向的首张公开证书；不读取 ssl_certificate_key。
    if not path.is_file() or "$" in str(path):
        return None
    try:
        with path.open("rb") as f:
            lines = []
            for _ in range(512):
                line = f.readline(4096)
                if not line or (not lines and line.strip() != b"-----BEGIN CERTIFICATE-----"):
                    return None
                lines.append(line.strip())
                if lines[-1] == b"-----END CERTIFICATE-----":
                    break
            else:
                return None
        cert = ssl._ssl._test_decode_cert(str(path))
        expiry = email.utils.parsedate_to_datetime(cert["notAfter"])
        der = base64.b64decode(b"".join(lines[1:-1]), validate=True)
        return {"expires": int(expiry.timestamp()) * 1000, "fingerprint": hashlib.sha256(der).hexdigest()}
    except (OSError, ValueError, KeyError):
        return None


def read_sites(main):
    base = main.parent
    blocks, sources_seen = [], []
    http_certs = []
    complete = True

    def read(path, parents, block, chain):
        nonlocal complete
        if len(chain) >= 32 or path in chain or len(sources_seen) >= 512:
            complete = False
            return
        try:
            if not stat.S_ISREG(path.stat().st_mode) or path.stat().st_size > MAX_FILE:
                complete = False
                return
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            complete = False
            return
        sources_seen.append(str(path))
        stack = [(parents, block)]
        args = []
        for token in TOKENS.findall(text):
            if token.startswith("#"):
                continue
            context, site = stack[-1]
            if token == "{":
                kind = args[0] if args else ""
                if kind == "server" and context == ("http",):
                    site = {"names": set(), "ports": set(), "files": set(), "certs": []}
                    blocks.append(site)
                stack.append((context + (kind,), site))
                args = []
            elif token == "}":
                if len(stack) > 1:
                    stack.pop()
                args = []
            elif token == ";":
                if args:
                    key, values = args[0], args[1:]
                    if key == "include" and len(values) == 1 and context in ((), ("http",), ("http", "server")):
                        pattern = str(base / values[0])
                        if "$" in pattern or pattern.lower().endswith((".key", ".pem", ".crt")):
                            complete = False
                        else:
                            follow = sorted(glob.glob(pattern)) if glob.has_magic(pattern) else [pattern]
                            for entry in follow:
                                read(Path(entry), context, site, chain + (path,))
                    elif key == "ssl_certificate" and values:
                        if context == ("http",):
                            http_certs.append(values[0])
                        elif context == ("http", "server"):
                            site["certs"].append(values[0])
                    elif context == ("http", "server") and site is not None:
                        if key == "server_name":
                            names = {dns_name(v) for v in values} - {None}
                            site["names"].update(names)
                            if names:
                                site["files"].add(str(path))
                        elif key == "listen" and values and not values[0].startswith("unix:"):
                            spec = values[0]
                            port = spec.rsplit(":", 1)[-1]
                            if port.isdigit() and 0 < int(port) <= 65535:
                                site["ports"].add(int(port))
                args = []
            else:
                args.append(token[1:-1] if token.startswith(("'", '"')) else token)
        if len(stack) != 1:
            complete = False

    read(main, (), None, ())
    sites = []
    cache = {}
    for block in blocks:
        if not block["names"]:
            continue
        certs = []
        for value in block["certs"] or http_certs:
            if value not in cache:
                cache[value] = leaf_info(base / value)
            if cache[value] and cache[value] not in certs:
                certs.append(cache[value])
        for name in sorted(block["names"]):
            sites.append({"domain": name, "ports": sorted(block["ports"]),
                          "files": sorted(block["files"]), "certs": certs})
    return {"complete": complete, "configFiles": len(set(sources_seen)), "serverBlocks": len(blocks),
            "unnamedBlocks": sum(not b["names"] for b in blocks), "sites": sites}


def read_process_root(pid, config):
    # 在独立的只读采集进程内解析绝对路径与容器内的符号链接。
    read_fd, write_fd = os.pipe()
    child = os.fork()
    if child == 0:
        os.close(read_fd)
        try:
            os.chroot("/proc/%s/root" % pid)
            os.chdir("/")
            paths = [config] if config else ["/etc/nginx/nginx.conf", "/usr/local/nginx/conf/nginx.conf",
                "/www/server/nginx/conf/nginx.conf", "/usr/local/openresty/nginx/conf/nginx.conf"]
            main = next((Path(p) for p in paths if Path(p).is_absolute() and Path(p).is_file()), None)
            result = read_sites(main) if main else None
            with os.fdopen(write_fd, "w") as output:
                json.dump(result, output)
            os._exit(0)
        except Exception:
            os._exit(1)
    os.close(write_fd)
    try:
        with os.fdopen(read_fd) as f:
            data = f.read()
    except BaseException:
        try:
            os.kill(child, signal.SIGKILL)
        except ProcessLookupError:
            pass
        raise
    finally:
        _, status = os.waitpid(child, 0)
    return json.loads(data) if status == 0 and data else None


def local_certificate(port, domain):
    # 只对本机已发布的 TLS 监听做握手，比较公开证书指纹，不发送 HTTP 或认证数据。
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.check_hostname = False
    context.verify_mode = ssl.CERT_NONE
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=2) as conn:
            with context.wrap_socket(conn, server_hostname=domain) as tls:
                return hashlib.sha256(tls.getpeercert(binary_form=True)).hexdigest()
    except (OSError, ValueError):
        return None


def nginx_inventory(identity, docker_read, public_address=None, registered=(), origins=()):
    containers = {}
    for c in docker_read("/containers/json"):
        pid = docker_read("/containers/" + c["Id"] + "/json")["State"]["Pid"]
        if not pid or not Path("/proc/%d/ns/mnt" % pid).exists():
            raise ValueError("容器在盘点期间发生变化")
        published = [p for p in c.get("Ports", []) if p.get("PublicPort") and p.get("Type") == "tcp"]
        ports = {p["PublicPort"] for p in published}
        local = sorted({(p["PrivatePort"], p["PublicPort"]) for p in published if p.get("IP") in ("0.0.0.0", "127.0.0.1")})
        containers[os.stat("/proc/%d/ns/mnt" % pid).st_ino] = (c["Names"][0].lstrip("/"), sorted(ports), local)
    sources, sites, listeners = [], [], []
    for proc in Path("/proc").iterdir():
        if not proc.name.isdigit():
            continue
        try:
            if (proc / "comm").read_text().strip() not in NGINX:
                continue
            cmd = (proc / "cmdline").read_bytes().replace(b"\0", b" ").decode(errors="replace")
            if "master process" not in cmd:
                continue
            scope, ports, local = containers.get(os.stat(proc / "ns/mnt").st_ino, ("宿主机", [], []))
        except FileNotFoundError:
            continue
        args = shlex.split(cmd)
        config = args[args.index("-c") + 1] if "-c" in args else None
        result = read_process_root(proc.name, config)
        if result is None:
            raise ValueError("运行中的 Nginx 配置入口无法核对")
        # 仅对这个进程所属容器发布到 IPv4 通配或回环的明确入口做同域名握手。
        for origin in origins:
            endpoint = urlsplit(origin)
            port = endpoint.port or 443
            for private_port, public_port in local:
                if port != public_port:
                    continue
                record = {"origin": origin, "source": scope, "port": port, "containerPort": private_port}
                fingerprint = local_certificate(port, endpoint.hostname)
                if fingerprint:
                    record["fingerprint"] = fingerprint
                if record not in listeners:
                    listeners.append(record)
        for site in result.pop("sites"):
            site["source"] = scope
            site["served"] = {}
            if site["certs"] and not site["domain"].startswith("*."):
                for private_port, public_port in local:
                    if private_port in site["ports"]:
                        fp = local_certificate(public_port, site["domain"])
                        if fp:
                            site["served"][str(private_port)] = fp
            sites.append(site)
        sources.append(dict(result, source=scope, published=ports))
    dns = {}
    if public_address:
        names = {s["domain"] for s in sites}.union(registered, (urlsplit(origin).hostname for origin in origins))
        for name in sorted(names):
            if not dns_name(name) or name.startswith("*."):
                continue
            try:
                ips = {r[4][0] for r in socket.getaddrinfo(name, 443, type=socket.SOCK_STREAM)}
                dns[name] = public_address in ips
            except OSError:
                dns[name] = None
    snapshot = dict(identity, at=int(time.time() * 1000), kind="nginx-sites", sources=sources, sites=sites, dns=dns)
    if origins:
        snapshot["listeners"] = listeners
    return snapshot


def timed_inventory(identity, docker_read, public_address, origins):
    class ScanTimeout(Exception):
        pass

    def deadline(*_):
        raise ScanTimeout()

    previous = signal.signal(signal.SIGALRM, deadline)
    try:
        signal.alarm(15)
        return nginx_inventory(identity, docker_read, public_address, origins=origins)
    except (ScanTimeout, OSError, KeyError, TypeError, ValueError):
        return None
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)


if __name__ == "__main__":
    import argparse
    from sample_docker_host import docker_read, ecs_identity
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--public-address", help="已核对的实例公网地址，用于与 DNS 结果比对")
    parser.add_argument("--registered-domain", action="append", default=[], help="该项目已登记的入口域名")
    options = parser.parse_args()
    print(json.dumps(nginx_inventory(ecs_identity(), docker_read, options.public_address, options.registered_domain), ensure_ascii=True))
