"""Collect fixed read-only Linux observations using the pinned SSH session."""
import http.client
import json
import platform
import signal
from pathlib import Path

from team_capacity import capacity
from sample_docker_host import DockerReadError, add_docker_evidence, docker_lists, docker_read
from sample_nginx_domains import nginx_inventory, read_sites


class ScanTimeout(Exception):
    pass


def time_limit(*_):
    raise ScanTimeout()


def limited(read, seconds):
    previous = signal.signal(signal.SIGALRM, time_limit)
    signal.alarm(seconds)
    try:
        return read()
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)


def read_docker():
    if not Path("/var/run/docker.sock").exists():
        return {"state": "not-found"}
    try:
        inventory, entries = limited(lambda: docker_lists(include_mounts=True), 6)
    except PermissionError:
        return {"state": "unavailable", "issue": "permission"}
    except (ScanTimeout, TimeoutError):
        return {"state": "unavailable", "issue": "timeout"}
    except DockerReadError as error:
        return {"state": "unavailable", "issue": error.issue}
    except (OSError, ValueError, KeyError, TypeError, IndexError, http.client.HTTPException):
        return {"state": "unavailable", "issue": "engine"}
    try:
        # 耗时的逐容器自检只补充证据，已经读到的清单与挂载仍然入库。
        limited(lambda: add_docker_evidence(inventory, entries, include_mounts=True), 2)
    except ScanTimeout:
        pass
    return {"state": "ok", "data": inventory}


def domains(docker_state):
    read = docker_read if docker_state == "ok" else lambda path: []
    snapshot = nginx_inventory({}, read)
    sites = snapshot["sites"]
    incomplete = any(not source["complete"] for source in snapshot["sources"])
    config = Path("/etc/nginx/nginx.conf")
    if not snapshot["sources"] and config.exists():
        entries = read_sites(config)
        incomplete = not entries["complete"]
        sites = [{**site, "source": "Nginx"} for site in entries["sites"]]
    issue = ("site-limit" if len(sites) > 250 else "docker-sites" if docker_state == "unavailable"
             else "native-sites" if incomplete else None)
    if not sites:
        return {"state": "unavailable", "issue": issue} if issue else {"state": "not-found"}
    return {"state": "ok", "partial": bool(issue), "issue": issue,
            "data": [{k: site[k] for k in ("domain", "source", "ports", "certs")} for site in sites[:250]]}


print(json.dumps(capacity(), separators=(",", ":")), flush=True)
docker = read_docker()
print(json.dumps({"docker": docker}, ensure_ascii=True, separators=(",", ":")), flush=True)
try:
    sites = limited(lambda: domains(docker["state"]), 7)
except (ScanTimeout, TimeoutError):
    sites = {"state": "unavailable", "issue": "timeout"}
except (OSError, ValueError, KeyError, TypeError, IndexError, http.client.HTTPException):
    sites = {"state": "unavailable"}
inventory = {"os": "Linux", "kernel": platform.release(),
             "sites": sites,
             "backups": {"state": "not-found", "issue": "backup-source"}}
print(json.dumps(inventory, ensure_ascii=True, separators=(",", ":")), flush=True)
