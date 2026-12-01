"""发布已构建的工作台，并由当前 macOS 用户的 launchd 保持常驻。"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

project = Path(__file__).resolve().parents[1]
support = Path.home() / "Library/Application Support/YunxunOps"
state = support / ".local"
releases = support / "releases"
current = support / "current"
label = "cn.yunxun.ops-workbench"
plist = Path.home() / "Library/LaunchAgents" / (label + ".plist")
domain = f"gui/{os.getuid()}"
job = domain + "/" + label
node, codex = shutil.which("node"), shutil.which("codex")
if sys.platform != "darwin" or not node or not codex:
    raise SystemExit("当前用户需要 macOS、Node 24 和可运行的 Codex CLI。")
if not (project / "out/index.html").is_file():
    raise SystemExit("请先构建前端。")

os.umask(0o077)
state.mkdir(parents=True, exist_ok=True)
releases.mkdir(parents=True, exist_ok=True)
install_lock = (state / "install.lock").open("a")
fcntl.flock(install_lock.fileno(), fcntl.LOCK_EX)
(state / "integrations.env").touch(exist_ok=True)
port = int(os.environ.get("OPS_PORT", "4319"))

def launch(*args, check=True):
    return subprocess.run(["launchctl", *args], capture_output=True, text=True, check=check)

def point_to(target):
    with tempfile.TemporaryDirectory(dir=support) as temp:
        link = Path(temp) / "current"
        link.symlink_to(target, target_is_directory=True)
        link.replace(current)

def unload(service):
    if launch("print", service, check=False).returncode:
        return
    result = launch("bootout", service, check=False)
    for _ in range(60):
        if launch("print", service, check=False).returncode:
            return
        time.sleep(.2)
    raise RuntimeError("本地服务仍在退出 " + service + " " + result.stderr.strip())

def start(file=plist):
    for attempt in range(40):
        result = launch("bootstrap", domain, str(file), check=False)
        if result.returncode == 0:
            return
        if attempt == 39:
            raise RuntimeError("本地服务启动失败 " + file.stem + " " + result.stderr.strip())
        time.sleep(.25)

def healthy():
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/state?mode=live", timeout=1) as response:
            snapshot = json.load(response)
        return snapshot["station"]["configDir"] == str(state) and snapshot["station"].get("release") == release.name
    except (OSError, KeyError, ValueError):
        return False

previous = current.resolve() if current.is_symlink() else None
if current.exists() and not current.is_symlink():
    raise SystemExit("运行时入口已由其他文件占用。")
if plist.exists():
    prior = plistlib.loads(plist.read_bytes())
    if prior.get("WorkingDirectory") != str(current) or prior.get("Label") != label:
        raise SystemExit("发现不同的同名启动项，原文件已保留。")

parts = ["out","server","src/domain","scripts/sample_docker_host.py","scripts/sample_nginx_domains.py","package.json","integrations.example.json","LICENSE.boardui"]
digest = hashlib.sha256()
for name in parts:
    item = project / name
    for file in sorted(item.rglob("*")) if item.is_dir() else [item]:
        if file.is_file():
            digest.update(str(file.relative_to(project)).encode())
            digest.update(file.read_bytes())
release = releases / digest.hexdigest()[:16]
if not release.exists():
    with tempfile.TemporaryDirectory(dir=releases) as temp:
        staging = Path(temp) / "release"
        staging.mkdir()
        for name in parts:
            src, dst = project / name, staging / name
            dst.parent.mkdir(parents=True, exist_ok=True)
            if src.is_dir():
                shutil.copytree(src, dst)
            else:
                shutil.copy2(src, dst)
        staging.rename(release)

config = {
    "Label": label, "WorkingDirectory": str(current),
    "ProgramArguments": [node, f"--env-file-if-exists={state / 'wecom-callback.env'}",
                         f"--env-file-if-exists={state / 'integrations.env'}", "server/start.ts"],
    "EnvironmentVariables": {"OPS_STATE_DIR": str(state), "OPS_CONFIG": str(state/"integrations.json"), "OPS_CODEX_BIN": codex, "OPS_PORT": str(port), "OPS_HOST_COLLECTOR": "independent",
                             "PATH": str(Path(codex).parent) + ":" + str(Path(node).parent) + ":/usr/bin:/bin:/usr/sbin:/sbin"},
    "RunAtLoad": True, "KeepAlive": True, "ThrottleInterval": 8,
    "StandardOutPath": str(state/"service.log"), "StandardErrorPath": str(state/"service-error.log")
}

def collector_signature(directory):
    # 按采集器实际加载的模块确定版本，页面更新不会中断已解锁的 SSH 会话。
    modules = """
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { relative } from 'node:path';
const files = new Set();
registerHooks({ resolve(specifier, context, next) {
    const result = next(specifier, context);
    if (result.url.startsWith('file:')) files.add(relative(process.cwd(), fileURLToPath(result.url)));
    return result;
}});
await import('./server/host-collector.ts');
console.log(JSON.stringify([...files]));
"""
    found = subprocess.run([node, "--input-type=module", "-e", modules], cwd=directory,
                           capture_output=True, text=True, check=True)
    files = json.loads(found.stdout) + ["server/ssh-monitor-transport.py", "scripts/sample_docker_host.py",
                                       "scripts/sample_nginx_domains.py"]
    fingerprint = hashlib.sha256()
    for name in sorted(set(files)):
        path = (directory / name).resolve()
        if directory not in path.parents:
            raise RuntimeError("主机采集器包含发行目录外的依赖。")
        fingerprint.update(name.encode() + b"\0")
        fingerprint.update(hashlib.sha256(path.read_bytes()).digest())
    return fingerprint.hexdigest()[:16]

def ensure_collector():
    name = "cn.yunxun.ops-host-collector"
    file = plist.with_name(name + ".plist")
    collector_job = domain + "/" + name
    build = collector_signature(release)
    collector = dict(config, Label=name, ProgramArguments=[node, "server/host-collector.ts"],
                     EnvironmentVariables={"OPS_STATE_DIR": str(state), "OPS_CONFIG": str(state / "integrations.json"),
                                           "OPS_HOST_COLLECTOR_BUILD": build, "PATH": "/usr/bin:/bin"},
                     StandardOutPath=str(state / "host-collector.log"), StandardErrorPath=str(state / "host-collector-error.log"))
    data = plistlib.dumps(collector)
    old = file.read_bytes() if file.exists() else None
    if old:
        prev = plistlib.loads(old)
        if prev.get("WorkingDirectory") != str(current) or prev.get("Label") != name:
            raise RuntimeError("主机采集启动项已由其他程序使用。")
    running = launch("print", collector_job, check=False)
    exists = running.returncode == 0
    if exists and not old:
        raise RuntimeError("已有同名主机采集服务，请核对其启动项。")
    changed = old != data
    if exists and changed and os.environ.get("OPS_PRESERVE_SSH_SESSION") == "1":
        record = json.loads((state / "host-collector.json").read_text())
        pid = re.search(r"^\s*pid = (\d+)\s*$", running.stdout, re.M)
        if (pid and int(pid[1]) == record.get("pid") and (record.get("sources") or 0) > 0
                and record.get("status") == "运行中"
                and record.get("build") == prev.get("EnvironmentVariables", {}).get("OPS_HOST_COLLECTOR_BUILD")):
            print("保留正在运行的独立 SSH 采集会话")
            return
        raise RuntimeError("未核实正在运行的原 SSH 采集会话。")
    if exists and changed:
        unload(collector_job)
    try:
        if changed:
            with tempfile.NamedTemporaryFile(dir=file.parent, delete=False) as tmp:
                tmp.write(data)
            os.replace(tmp.name, file)
        if changed or not exists:
            start(file)
        elif not re.search(r"^\s*pid = \d+\s*$", running.stdout, re.M):
            launch("kickstart", collector_job, check=False)
        for _ in range(48):
            try:
                status = json.loads((state / "host-collector.json").read_text())
                info = launch("print", collector_job, check=False).stdout
                pid = re.search(r"^\s*pid = (\d+)\s*$", info, re.M)
                if (pid and int(pid[1]) == status["pid"] and status.get("build") == build
                        and status["status"] == "运行中"):
                    return
            except (OSError, ValueError, KeyError):
                pass
            time.sleep(.25)
        raise RuntimeError("主机采集器未就绪，请核对接入配置和本机服务状态。")
    except Exception:
        if changed:
            unload(collector_job)
            if old:
                file.write_bytes(old)
            else:
                file.unlink(missing_ok=True)
        raise

def ensure_watchdog():
    name = "cn.yunxun.ops-watchdog"
    watch_file = plist.with_name(name + ".plist")
    watch_job = domain + "/" + name
    watch = dict(config, Label=name, ProgramArguments=[node, f"--env-file-if-exists={state / 'integrations.env'}", "server/watchdog.ts"],
                 StandardOutPath=str(state / "watchdog.log"), StandardErrorPath=str(state / "watchdog-error.log"))
    data = plistlib.dumps(watch)
    if watch_file.exists():
        old = plistlib.loads(watch_file.read_bytes())
        if old.get("WorkingDirectory") != str(current) or old.get("Label") != name:
            raise RuntimeError("独立值守启动项已被其他程序使用。")
    exists = launch("print", watch_job, check=False).returncode == 0
    if exists and watch_file.exists() and watch_file.read_bytes() == data:
        launch("kickstart", "-k", watch_job)
        return
    if exists:
        unload(watch_job)
    with tempfile.NamedTemporaryFile(dir=watch_file.parent, delete=False) as tmp:
        tmp.write(data)
    os.replace(tmp.name, watch_file)
    start(watch_file)

new_plist = plistlib.dumps(config)
old_plist = plist.read_bytes() if plist.exists() else None
if previous == release and old_plist == new_plist and healthy():
    ensure_watchdog()
    ensure_collector()
    print(f"http://127.0.0.1:{port}/")
    sys.exit()
loaded = launch("print", job, check=False).returncode == 0
reuse_job = loaded and old_plist == new_plist
if loaded and not reuse_job:
    unload(job)
plist.parent.mkdir(parents=True, exist_ok=True)
point_to(release)
try:
    with tempfile.NamedTemporaryFile(dir=plist.parent, delete=False) as tmp:
        tmp.write(new_plist)
    os.replace(tmp.name, plist)
    if reuse_job:
        launch("kickstart", "-k", job)
    else:
        start()
    for _ in range(60):
        if healthy():
            ensure_watchdog()
            ensure_collector()
            print(f"http://127.0.0.1:{port}/")
            break
        time.sleep(0.25)
    else:
        raise RuntimeError("本地服务未就绪，请核对端口与服务日志。")
except Exception:
    unload(job)
    if previous:
        point_to(previous)
    if old_plist:
        plist.write_bytes(old_plist)
        if loaded:
            start()
    elif plist.exists() and plist.read_bytes() == new_plist:
        plist.unlink()
    collector_job = domain + "/cn.yunxun.ops-host-collector"
    collector_file = plist.with_name("cn.yunxun.ops-host-collector.plist")
    if previous and collector_file.exists() and launch("print", collector_job, check=False).returncode:
        launch("bootstrap", domain, str(collector_file), check=False)
    raise
