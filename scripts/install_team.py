"""在值守机上启动真实成员工作台，可选办公网 HTTPS 或仅本机访问。"""
import argparse
import fcntl
import hashlib
import http.client
import ipaddress
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import ssl
import subprocess
import sys
import tempfile
import time

parser = argparse.ArgumentParser()
parser.add_argument("--local-only", action="store_true", help="仅此 Mac 访问，默认 http://127.0.0.1:4321")
parser.add_argument("--address", type=ipaddress.IPv4Address)
parser.add_argument("--hostname")
parser.add_argument("--prefix", default=24, type=int)
parser.add_argument("--trusted-proxy", type=ipaddress.IPv4Address, help="重写 X-Real-IP 的办公网 HTTPS 网关地址")
parser.add_argument("--port", type=int)
parser.add_argument("--replace-shares", action="store_true", help="让旧的局域网分享入口跳转到成员入口")
args = parser.parse_args()
if args.port is None:
    args.port = 4321 if args.local_only else 8443
if sys.platform != "darwin" or not (1024 <= args.port <= 65535) or not 1 <= args.prefix <= 32:
    sys.exit("请在 macOS 值守机选择非特权端口及办公网 IPv4 网段。")
if args.local_only:
    if args.address or args.hostname or args.replace_shares or args.trusted_proxy:
        parser.error("--local-only 仅在本机启动，不能同时指定办公网入口或切换分享链接。")
    ip = "127.0.0.1"
else:
    if not args.address or not args.hostname:
        parser.error("办公网模式需要 --address 和 --hostname。")
    host, ip = args.hostname.lower().rstrip("."), str(args.address)
    if not re.fullmatch(r"(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}", host):
        sys.exit("请输入办公网使用的域名。")
    network = str(ipaddress.IPv4Network((ip, args.prefix), strict=False))
    if args.trusted_proxy and args.trusted_proxy not in ipaddress.IPv4Network(network):
        parser.error("--trusted-proxy 需要位于所配置的办公网内。")
app = Path(__file__).resolve().parents[1]
support = Path.home() / "Library/Application Support/YunxunOps"
base = support / ".local"
domain = f"gui/{os.getuid()}"
agents = Path.home() / "Library/LaunchAgents"
node = shutil.which("node")
if not node or int(subprocess.check_output([node, "-p", "process.versions.node.split('.')[0]"], text=True)) < 24:
    sys.exit("成员工作台需要 Node.js 24 或以上。")
if not (app / "out/member.html").is_file():
    sys.exit("请使用已构建的团队包，或先运行 pnpm build。")
os.umask(0o077)
base.mkdir(parents=True, exist_ok=True)
agents.mkdir(parents=True, exist_ok=True)
lock = (base / "team-install.lock").open("a")
fcntl.flock(lock, fcntl.LOCK_EX)

def atomic(file, data):
    with tempfile.NamedTemporaryFile(dir=file.parent, delete=False) as handle:
        handle.write(data)
    os.replace(handle.name, file)

def openssl(*cmd, cwd, quiet=True):
    return subprocess.run(["/usr/bin/openssl", *cmd], cwd=cwd, check=True,
                          stdout=subprocess.PIPE if quiet else None, stderr=subprocess.PIPE)

def certificate():
    root = base / "team-certificates"
    root.mkdir(exist_ok=True)
    folder = root / (host + "-" + ip + "-v2")
    with tempfile.TemporaryDirectory(dir=root) as temp:
        stage = Path(temp)
        if not folder.exists():
            ca_conf = f"""[req]
distinguished_name=dn
prompt=no
x509_extensions=ca
[dn]
CN=Yunxun Office LAN CA
[ca]
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
nameConstraints=critical,permitted;DNS:{host}
"""
            (stage / "ca.cnf").write_text(ca_conf)
            openssl("req","-x509","-newkey","rsa:3072","-nodes","-sha256","-days","1825",
                    "-keyout","ca.key","-out","ca.crt","-config","ca.cnf",cwd=stage)
            folder.mkdir()
            for name in ("ca.key","ca.crt"):
                shutil.copyfile(stage / name,folder / name)
        if (folder / "server.crt").exists() and (folder / "server.key").exists():
            valid = subprocess.run(["openssl","x509","-in",str(folder/"server.crt"),"-noout","-checkend",str(30*86400)],capture_output=True)
            if valid.returncode == 0:
                return folder
        (stage / "leaf.cnf").write_text(f"basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:{host},IP:{ip}\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n")
        openssl("req","-new","-newkey","rsa:2048","-nodes","-keyout","server.key","-out","server.csr","-subj","/CN="+host,cwd=stage)
        openssl("x509","-req","-in","server.csr","-CA",str(folder/"ca.crt"),"-CAkey",str(folder/"ca.key"),
                "-set_serial","0x"+os.urandom(16).hex(),"-days","365","-sha256","-extfile","leaf.cnf","-out","server.crt",cwd=stage)
        openssl("verify","-CAfile",str(folder/"ca.crt"),"server.crt",cwd=stage)
        for name in ("server.crt","server.key"):
            atomic(folder/name,(stage/name).read_bytes())
    return folder

def launch(*cmd):
    return subprocess.run(["launchctl",*cmd],capture_output=True,text=True)

def loaded(label):
    return launch("print",domain+"/"+label).returncode == 0

def unload(label):
    if loaded(label):
        launch("bootout",domain+"/"+label)
        for _ in range(45):
            if not loaded(label):
                return
            time.sleep(.12)
        raise RuntimeError("启动项未退出 "+label)

def start(path):
    for _ in range(40):
        if not launch("bootstrap",domain,str(path)).returncode:
            return
        time.sleep(.15)
    raise RuntimeError("启动项未就绪 "+path.stem)

tls = None if args.local_only else certificate()
wanted = []
for part in ("out","server","src/domain","package.json","integrations.example.json"):
    entry = app / part
    for item in (sorted(entry.rglob("*")) if entry.is_dir() else [entry]):
        if item.is_file() and not item.is_symlink() and "__pycache__" not in item.parts:
            wanted.append(item)
digest = hashlib.sha256()
for item in wanted:
    digest.update(str(item.relative_to(app)).encode()+b"\0"+item.read_bytes())
releases = support/"member-releases"
releases.mkdir(exist_ok=True)
release = releases / digest.hexdigest()[:16]
if not release.exists():
    with tempfile.TemporaryDirectory(dir=releases) as temp:
        dest = Path(temp)/"app"
        for item in wanted:
            path = dest/item.relative_to(app)
            path.parent.mkdir(parents=True,exist_ok=True)
            shutil.copy2(item,path)
        dest.rename(release)
settings = base/"team-lan.json"
prior_settings = settings.read_bytes() if settings.exists() else None
backup = base/"previous-lan-jobs"
backup.mkdir(exist_ok=True)
changed = []
def publish(label, entry, *argv):
    path = agents/(label+".plist")
    previous = path.read_bytes() if path.exists() else None
    was_loaded = loaded(label)
    if previous:
        old = plistlib.loads(previous)
        known = {"cn.yunxun.ops-lan-view":"lan_view.mjs","cn.yunxun.ops-lan-training":"share.mjs"}
        previous_args = old.get("ProgramArguments",[])
        allowed = {Path(entry).name,known.get(label)}
        old_view = (label == "cn.yunxun.ops-lan-view" and old.get("WorkingDirectory") == str(support/"lan-view")
                    and str(support/"lan-view/server.mjs") in previous_args)
        if old.get("Label") != label or not (old_view or any(Path(a).name in allowed for a in previous_args)):
            raise RuntimeError("同名启动项属于其他程序 "+label)
        if label in known and not (backup/path.name).exists():
            atomic(backup/path.name,previous)
    data = plistlib.dumps({"Label":label,"WorkingDirectory":str(release),"ProgramArguments":[node,entry,*argv],
        "EnvironmentVariables":{"OPS_STATE_DIR":str(base),"PATH":str(Path(node).parent)+":/usr/bin:/bin:/usr/sbin:/sbin"},
        "RunAtLoad":True,"KeepAlive":True,"ThrottleInterval":5,"StandardOutPath":str(base/(label+".log")),
        "StandardErrorPath":str(base/(label+"-error.log"))})
    changed.append((label,path,previous,was_loaded))
    unload(label)
    atomic(path,data)
    start(path)

try:
    if args.local_only:
        publish("cn.yunxun.ops-lan-members","server/team-server.ts","--local-only",str(args.port))
    else:
        config = {"address":ip,"hostname":host,"port":args.port,"network":network,"tlsDir":str(tls)}
        if args.trusted_proxy:
            config["trustedProxy"] = str(args.trusted_proxy)
        atomic(settings,(json.dumps(config,ensure_ascii=False)+"\n").encode())
        publish("cn.yunxun.ops-lan-members","server/team-server.ts")
    ctx = ssl.create_default_context(cafile=str(tls/"ca.crt")) if tls else None
    for i in range(45):
        try:
            c=(http.client.HTTPSConnection(ip,args.port,context=ctx,timeout=2) if ctx
               else http.client.HTTPConnection(ip,args.port,timeout=2))
            headers={"X-Real-IP":ip} if str(args.trusted_proxy)==ip else {}
            c.request("GET","/health",headers=headers)
            info=json.loads(c.getresponse().read())
            ok=info.get("service")=="云巡成员工作台" and info.get("mode")=="live"
            c.request("GET","/api/state?mode=live",headers=headers)
            denied=c.getresponse(); denied.read(); c.close()
            if ok and denied.status==401:
                break
        except (OSError,ValueError,KeyError,http.client.HTTPException):
            pass
        time.sleep(.2)
    else:
        raise RuntimeError("成员入口或登录保护未就绪。")
    if args.replace_shares:
        for label,old_port in (("cn.yunxun.ops-lan-view",4319),("cn.yunxun.ops-lan-training",4320)):
            publish(label,"server/team-redirect.mjs",str(old_port))
            for i in range(25):
                try:
                    c=http.client.HTTPConnection(ip,old_port,timeout=2); c.request("GET","/"); reply=c.getresponse()
                    ok=reply.status==302 and reply.getheader("Location")==f"https://{ip}:{args.port}/"; reply.read(); c.close()
                    if ok: break
                except OSError:
                    pass
                time.sleep(.15)
            else: raise RuntimeError("旧分享地址未跳转。")
except Exception:
    if not args.local_only:
        if prior_settings: atomic(settings,prior_settings)
        else: settings.unlink(missing_ok=True)
    for label,path,old,was_loaded in reversed(changed):
        unload(label)
        if old:
            atomic(path,old)
            if was_loaded: start(path)
        else: path.unlink(missing_ok=True)
    raise
if args.local_only:
    print("此 Mac 的成员入口", f"http://{ip}:{args.port}/member#ssh")
else:
    print("成员入口",f"https://{ip}:{args.port}/")
    print("域名入口（需要内网 DNS）",f"https://{host}:{args.port}/")
    print("公开 CA 证书",tls/"ca.crt")
    print("CA",openssl("x509","-in","ca.crt","-noout","-fingerprint","-sha256",cwd=tls).stdout.decode().strip())
