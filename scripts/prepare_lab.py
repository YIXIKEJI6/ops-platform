"""在 Apple Silicon Mac 的用户目录内准备两台专用、无宿主目录挂载的联调虚拟机。"""
import hashlib
import os
from pathlib import Path
import platform
import subprocess
import urllib.request

if platform.system() != "Darwin" or platform.machine() != "arm64":
    raise SystemExit("本机虚拟机联调使用 Apple Silicon 和 Virtualization.framework。")
os.umask(0o077)
root = Path.home() / ".local/share/yunxun-lab"
vms = root / "vms"
tools = root / "binpack"
for folder in (root, vms, tools):
    folder.mkdir(parents=True, exist_ok=True)
env = {**os.environ, "LIMA_HOME": str(vms)}
lima = tools / "bin/limactl"

def run(*args):
    subprocess.run([str(a) for a in args], check=True, env=env)

def download(name, url, digest):
    archive = root / name
    if not archive.exists() or hashlib.sha256(archive.read_bytes()).hexdigest() != digest:
        temp = archive.with_suffix(".part")
        urllib.request.urlretrieve(url, temp)
        if hashlib.sha256(temp.read_bytes()).hexdigest() != digest:
            raise RuntimeError(f"{name} 校验未通过")
        temp.replace(archive)
    return archive

if not lima.exists():
    archive = download("lima.tar.gz", "https://github.com/lima-vm/lima/releases/download/v2.3.0/lima-2.3.0-Darwin-arm64.tar.gz",
                       "b7af444bd8f91d3c307477e562f2cf3bd7595d62b9429185e4fa841563578cfc")
    run("/usr/bin/tar", "-xzf", archive, "-C", tools)

engine = download("linux-docker.tgz", "https://download.docker.com/linux/static/stable/aarch64/docker-28.5.2.tgz",
                  "9e4f82996ab790724094475ebed33a736434bfe5d45231b676fef22ffb80044d")
for name, cpus, memory, disk in (("yx-lab", 2, 2, 12), ("yx-recovery", 1, 1, 6)):
    if not (vms / name).is_dir():
        run(lima,"create","--tty=false","--name="+name,"--plain","--vm-type=vz","--cpus="+str(cpus),
            "--memory="+str(memory),"--disk="+str(disk),"template:default")
    run(lima, "start", "--tty=false", name)
    if name == "yx-lab":
        run(lima,"copy",engine,name+":/tmp/yunxun-docker.tgz")
        run(lima,"shell",name,"--","sudo","mkdir","-p","/opt/yunxun")
        run(lima,"shell",name,"--","sudo","tar","xzf","/tmp/yunxun-docker.tgz","-C","/opt/yunxun")
    run(lima,"stop",name)
print("专用测试虚拟机已准备好，可从工作台的场景联调页面启动。")
