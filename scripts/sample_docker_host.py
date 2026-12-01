"""经已核对主机身份的 SSH 会话从标准输入运行。只输出工作台需要的字段。"""
import calendar
import base64
import http.client
import ipaddress
import json
import os
import platform
import re
import socket
import subprocess
import time
import urllib.parse
import urllib.request
from pathlib import Path


class LocalDocker(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(8)
        self.sock.connect("/var/run/docker.sock")


class DockerReadError(ValueError):
    def __init__(self, issue, message):
        super().__init__(message)
        self.issue = issue


def docker_read(path):
    client = LocalDocker("localhost", timeout=8)
    try:
        client.request("GET", path)
        response = client.getresponse()
        body = response.read(32 * 1024 * 1024 + 1)
        if response.status != 200:
            raise DockerReadError("engine", "Docker Engine 未返回有效清单")
        if len(body) > 32 * 1024 * 1024:
            raise DockerReadError("too-large", "Docker Engine 响应超过传输容量")
        return json.loads(body)
    finally:
        client.close()

def check_time(value):
    if not isinstance(value, str):
        return None
    stamp = re.fullmatch(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?(Z|[+-]\d\d:\d\d)", value)
    if not stamp or value.startswith("0001-"):
        return None
    try:
        seconds = calendar.timegm(time.strptime(stamp[1], "%Y-%m-%dT%H:%M:%S"))
        zone = stamp[3]
        if zone != "Z":
            minutes = int(zone[1:3]) * 60 + int(zone[4:6])
            seconds -= minutes * 60 * (1 if zone[0] == "+" else -1)
        return seconds * 1000 + int(((stamp[2] or "") + "000")[:3])
    except (ValueError, OverflowError, OSError):
        return None


def declared_health_url(test):
    # 仅提取自检里显式声明的本机健康路径。不转发命令、参数、认证信息或探测输出。
    if not isinstance(test, list) or not all(isinstance(v, str) for v in test):
        return None
    urls = re.findall(r"""https?://[^\s"'<>\\)`]+""", " ".join(test)[:8192])
    safe = set()
    for raw in urls:
        if not re.fullmatch(r"https?://(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?/[a-zA-Z0-9_/-]{1,100}", raw):
            continue
        url = urllib.parse.urlsplit(raw)
        if not re.search(r"(?:^|/)(?:health(?:z|check)?|ready(?:z|ness)?|live(?:z|ness)?|ping|status)(?:/|$)", url.path, re.I):
            continue
        try:
            if url.port == 0:
                continue
        except ValueError:
            continue
        safe.add(raw)
    return safe.pop() if len(safe) == 1 else None


def data_mount(mounts, directory):
    # 只统计登记服务目录的挂载元数据。主机路径、卷名和数据文件均不进入回执。
    if not isinstance(mounts, list):
        return None
    parents = [m for m in mounts if isinstance(m, dict) and isinstance(m.get("Destination"), str) and m["Destination"].startswith("/")
               and (m["Destination"] == directory or directory.startswith(m["Destination"].rstrip("/") + "/"))]
    if not parents:
        return None
    mount = max(parents, key=lambda m: len(m["Destination"]))
    kind = mount.get("Type")
    if kind not in ("volume", "bind", "tmpfs") or not isinstance(mount.get("RW"), bool):
        return None
    result = {"directory": directory, "kind": kind, "writable": mount["RW"]}
    source = mount.get("Source")
    if kind == "tmpfs" or not isinstance(source, str) or not os.path.isabs(source):
        return result if directory == mount["Destination"] else None
    relative = os.path.relpath(directory, mount["Destination"])
    try:
        resolved = os.path.realpath(os.path.join(source, relative))
        if os.path.commonpath([os.path.realpath(source), resolved]) != os.path.realpath(source):
            return None
        dev = os.stat(resolved).st_dev
    except (OSError, ValueError):
        return result if directory == mount["Destination"] else None
    try:
        block = Path("/sys/dev/block/%d:%d" % (os.major(dev), os.minor(dev))).resolve(strict=True)
        disk = block.parent.name if (block / "partition").exists() else block.name
        if not re.fullmatch(r"(?:vd[a-z]+|nvme[0-9]+n[0-9]+)", disk):
            return result
        result["device"] = "/dev/" + disk
        raw = subprocess.check_output(["lsblk", "-dn", "-o", "SERIAL", "--", result["device"]],
                                      stderr=subprocess.DEVNULL, timeout=2).decode("ascii").strip()
        if re.fullmatch(r"[a-z0-9]{12,32}", raw):
            result["diskId"] = "d-" + raw
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
        pass
    return result


def container_evidence(container, deadline, directories=None, include_mounts=False):
    labels = container.get("Labels") or {}
    compose = {}
    project, service = (labels.get("com.docker.compose." + k) for k in ("project", "service"))
    if all(isinstance(v, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}", v) for v in (project, service)):
        compose = {"compose": {"project": project, "service": service,
                               "oneoff": str(labels.get("com.docker.compose.oneoff", "")).lower() == "true"}}
    health = {"status": "unknown"}
    result = dict(compose, health=health)
    if container["State"] != "running":
        health["status"] = "inactive"
        return result
    if time.monotonic() >= deadline or not re.fullmatch(r"[0-9a-f]{64}", container["Id"]):
        return result
    try:
        inspected = docker_read("/containers/" + container["Id"] + "/json")
        state = inspected.get("State") or {}
        if inspected.get("Id") == container["Id"] and include_mounts and not isinstance(container.get("Mounts"), list):
            result.update(inventory_mounts(inspected))
        if inspected.get("Id") != container["Id"] or state.get("Status") != "running":
            return result
        entry = (directories or {}).get((project, service)) if compose and not compose["compose"]["oneoff"] else None
        directory = entry[0] if entry else None
        if entry and entry[1]:
            # 只接受 PGDATA，且必须位于登记目录中。其他环境变量不进入回执。
            values = [v[7:] for v in (inspected.get("Config") or {}).get("Env", []) if isinstance(v, str) and v.startswith("PGDATA=")]
            directory = values[0] if len(values) == 1 else None
            if not directory or len(directory) > 180 or not re.fullmatch(r"/(?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+", directory) or not (directory == entry[0] or directory.startswith(entry[0] + "/")):
                directory = None
        if directory:
            mounted = data_mount(inspected.get("Mounts"), directory)
            if mounted:
                result["dataMount"] = mounted
        check = (inspected.get("Config") or {}).get("Healthcheck") or {}
        info = state.get("Health") or {}
        if not info and (not check.get("Test") or check["Test"][0] == "NONE"):
            health["status"] = "none"
        if info.get("Status") in ("starting", "healthy", "unhealthy"):
            health["status"] = info["Status"]
            for field, key in (("Interval", "intervalSeconds"), ("Timeout", "timeoutSeconds")):
                nanoseconds = check.get(field) or 30000000000
                health[key] = max(1, (nanoseconds + 999999999) // 1000000000)
            log = (info.get("Log") or [None])[-1]
            if isinstance(log, dict) and type(log.get("ExitCode")) is int:
                end = check_time(log.get("End"))
                if end and 0 < end <= int(time.time() * 1000) + 2000:
                    health["checkedAt"] = end
                    health["exitCode"] = log["ExitCode"]
            endpoint = declared_health_url(check.get("Test"))
            if endpoint:
                health["endpoint"] = endpoint
    except (OSError, http.client.HTTPException, KeyError, IndexError, TypeError, ValueError):
        result["health"] = {"status": "unknown"}
    return result


def inventory_mounts(container):
    mounts = container.get("Mounts")
    if not isinstance(mounts, list):
        return {}
    return {"mounts": [{"kind": m["Type"], "directory": m["Destination"]}
        for m in mounts if isinstance(m, dict) and m.get("Type") in ("volume", "bind")
        and isinstance(m.get("Destination"), str) and len(m["Destination"]) <= 240]}


def docker_lists(include_mounts=False):
    engine = docker_read("/version")["Version"]
    for _ in range(2):
        images = [
            {"id": im["Id"], "tags": im.get("RepoTags") or [], "size": im["Size"]}
            for im in docker_read("/images/json?all=1")
        ]
        entries = docker_read("/containers/json?all=1")
        containers = [
            {"id": c["Id"], "name": c["Names"][0].lstrip("/"), "state": c["State"],
             "imageId": c["ImageID"], "imageRef": c["Image"]}
            for c in entries
        ]
        image_ids = {im["id"] for im in images}
        if all(c["imageId"] in image_ids for c in containers):
            if include_mounts:
                for row, entry in zip(containers, entries):
                    row.update(inventory_mounts(entry))
            return {"engine": engine, "images": images, "containers": containers}, entries
    raise DockerReadError("changed", "容器与镜像引用在采集期间发生变化")


def add_docker_evidence(inventory, entries, directories=None, include_mounts=False):
    deadline = time.monotonic() + 8
    for row, entry in zip(inventory["containers"], entries):
        row.update(container_evidence(entry, deadline, directories, include_mounts))
    inventory["healthVersion"] = 1


def docker_inventory(directories=None):
    inventory, entries = docker_lists()
    add_docker_evidence(inventory, entries, directories)
    inventory["at"] = int(time.time() * 1000)
    return inventory


def ecs_identity():
    dmi = Path("/sys/class/dmi/id/sys_vendor").read_text().lower()
    if "alibaba" not in dmi:
        raise ValueError("主机厂商不符")
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    base = "http://100.100.100.200/latest/"
    request = urllib.request.Request(base + "api/token", method="PUT",
        headers={"X-aliyun-ecs-metadata-token-ttl-seconds": "60"})
    with opener.open(request, timeout=3) as res:
        token = res.read(1024).decode().strip()
    identity = {}
    def read(field, timeout):
        req = urllib.request.Request(base + "meta-data/" + field,
            headers={"X-aliyun-ecs-metadata-token": token})
        with opener.open(req, timeout=timeout) as res:
            return res.read(256).decode().strip()
    for field, key in (("instance-id", "instanceId"), ("region-id", "region")):
        identity[key] = read(field, 3)
    for field, key in (("private-ipv4", "privateIp"), ("eipv4", "publicIp")):
        try:
            identity[key] = str(ipaddress.IPv4Address(read(field, 1)))
        except (OSError, ValueError):
            # 无绑定公网地址等情况不影响实例核验和本轮采样。
            pass
    return identity


def cpu_ticks():
    ticks = [int(v) for v in Path("/proc/stat").read_text().splitlines()[0].split()[1:9]]
    return sum(ticks), ticks[3] + ticks[4]


def sample(allow_partial=False, directories=None):
    identity = ecs_identity()
    inventory = None
    try:
        inventory = docker_inventory(directories)
    except (OSError, http.client.HTTPException, KeyError, IndexError, TypeError, ValueError):
        if not allow_partial:
            raise
    samples = []
    total, idle = cpu_ticks()
    for _ in range(3):
        time.sleep(1)
        new_total, new_idle = cpu_ticks()
        memory = {r.split(":")[0]: int(r.split()[1]) for r in Path("/proc/meminfo").read_text().splitlines()}
        disk = os.statvfs("/")
        memory_used = max(0, memory["MemTotal"] - memory["MemAvailable"])
        disk_used = disk.f_blocks - disk.f_bfree
        disk_usable = disk_used + max(0, disk.f_bavail)
        samples.append({"at": int(time.time() * 1000),
            "cpu": round(100 * (1 - (new_idle - idle) / (new_total - total)), 2),
            "mem": round(100 * memory_used / memory["MemTotal"], 2),
            "memoryAvailableKiB": memory["MemTotal"] - memory_used,
            "disk": round(100 * disk_used / disk_usable, 2) if disk_usable else 0})
        total, idle = new_total, new_idle
    os_name = next((line.split("=", 1)[1].strip('"') for line in
        Path("/etc/os-release").read_text().splitlines() if line.startswith("PRETTY_NAME=")), "Linux")
    return {**identity, "vendor": "Alibaba Cloud", "system": "Linux",
        "operatingSystem": os_name, "kernel": platform.release(), "vcpu": os.cpu_count(),
        "uptimeSeconds": int(float(Path("/proc/uptime").read_text().split()[0])),
        "memoryKiB": memory["MemTotal"], "memoryUsedKiB": memory_used,
        "rootDiskKiB": disk.f_blocks * disk.f_frsize // 1024,
        "rootDiskUsedKiB": disk_used * disk.f_frsize // 1024,
        "samples": samples, "observedAt": samples[-1]["at"],
        **({"docker": inventory, "runningContainers": sum(c["state"] == "running" for c in inventory["containers"])}
           if inventory is not None else {"dockerIssue": "本次未取得完整 Docker 清单"})}


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--interval', type=int, choices=range(30, 3601), metavar='SECONDS')
    parser.add_argument('--nginx-plan', help=argparse.SUPPRESS)
    parser.add_argument('--data-directories', help=argparse.SUPPRESS)
    options = parser.parse_args()
    period = options.interval
    nginx = json.loads(base64.urlsafe_b64decode(options.nginx_plan)) if options.nginx_plan else None
    directories = {(p, s): (d, pg) for p, s, d, pg in json.loads(base64.urlsafe_b64decode(options.data_directories))} if options.data_directories else {}
    next_nginx = 0
    if nginx:
        from sample_nginx_domains import timed_inventory
    while True:
        started = time.monotonic()
        try:
            reading = sample(allow_partial=bool(period), directories=directories)
            if nginx and started >= next_nginx:
                next_nginx = started + nginx["seconds"]
                identity = {key: reading[key] for key in ("instanceId", "region")}
                result = timed_inventory(identity, docker_read, nginx["address"], nginx["origins"])
                if result is not None:
                    reading["nginx"] = result
                else:
                    reading["nginxIssue"] = "本轮未能完成 Nginx 入口盘点"
        except (OSError, ValueError, KeyError, http.client.HTTPException):
            if not period:
                raise
            reading = {"sampleIssue": "未取得本次 ECS 身份或主机指标"}
        print(json.dumps(reading, ensure_ascii=True, separators=(",", ":")), flush=True)
        if not period:
            break
        time.sleep(max(1, period - (time.monotonic() - started)))
