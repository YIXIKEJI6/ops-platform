#!/usr/bin/python3
"""Allowlisted Certbot operations for the existing Yunxun gateway."""
import fcntl
from datetime import datetime, timezone
import hashlib
from ipaddress import ip_address
import json
import os
from pathlib import Path
import re
import socket
import ssl
import subprocess
import sys
import tempfile
import time

ROOT = Path("/var/lib/yunxun-certificates")
CONFIG = Path("/etc/yunxun-certificates.json")
CERTBOT = ROOT / "certbot"
PEM = re.compile(rb"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", re.S)
HASH = re.compile(r"[a-f0-9]{64}")
ID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
DAY = 86400
DEFAULT_RENEW_DAYS = 5


class Failed(Exception):
    def __init__(self, code):
        self.code = code


def now():
    return int(time.time() * 1000)


def run(args, input_value=None, timeout=12):
    return subprocess.run(args, input=input_value, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout, check=True).stdout


def remove(path):
    try:
        path.unlink()
    except FileNotFoundError:
        pass


def write_atomic(path, value, permissions=0o600):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as staged:
        try:
            os.fchmod(staged.fileno(), permissions)
            staged.write(value)
            staged.flush()
            os.fsync(staged.fileno())
            os.replace(staged.name, path)
        finally:
            remove(Path(staged.name))


def save_json(path, value):
    write_atomic(path, json.dumps(value).encode())


def load_json(path):
    return json.loads(path.read_text())


def policy():
    return load_json(CONFIG)


def certificate(pem, domain):
    result = run(["openssl", "x509", "-noout", "-enddate", "-checkhost", domain], pem).decode()
    if "does match certificate" not in result:
        raise ValueError("certificate name mismatch")
    expires = ssl.cert_time_to_seconds(next(line[9:] for line in result.splitlines() if line.startswith("notAfter=")))
    return hashlib.sha256(ssl.PEM_cert_to_DER_cert(pem.decode())).hexdigest(), int(expires * 1000)


def peer(domain, target, known):
    try:
        proc = subprocess.run(["openssl", "s_client", "-connect", target, "-servername", domain,
                               "-verify_hostname", domain, "-showcerts"], input=b"", stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=6)
        match = PEM.search(proc.stdout)
        if match:
            fingerprint, expiry = certificate(match.group(), domain)
            verified = b"Verify return code: 0 (ok)" in proc.stdout
            if verified or fingerprint in known:
                return fingerprint, expiry, verified
    except (OSError, ValueError, StopIteration, subprocess.SubprocessError):
        pass
    return None, None, False


def candidate(site):
    path = CERTBOT / "live" / site["domain"]
    try:
        fingerprint, expiry = certificate(PEM.search((path / "fullchain.pem").read_bytes()).group(), site["domain"])
        run(["openssl", "verify", "-purpose", "sslserver", "-verify_hostname", site["domain"],
             "-untrusted", str(path / "chain.pem"), str(path / "cert.pem")])
        return fingerprint, expiry, path
    except (OSError, ValueError, AttributeError, StopIteration, subprocess.SubprocessError):
        return None, None, path


def facts(site, renew_days=DEFAULT_RENEW_DAYS):
    expected, expiry, _ = candidate(site)
    domain = site["domain"]
    known = {expected}
    for path in [site["fullchain"], *site.get("previous", [])]:
        try:
            first = PEM.search(Path(path).read_bytes()).group()
            known.add(certificate(first, domain)[0])
        except (OSError, ValueError, AttributeError, StopIteration, subprocess.SubprocessError):
            pass
    bindings, dates = [], []
    for entry, address in site["entries"].items():
        fingerprint, limit, verified = peer(domain, address, known)
        binding = {"id": entry, "observed": fingerprint, "verified": verified, "safeRetry": bool(fingerprint)}
        host, _, port = address.rpartition(":")
        try:
            ip = ip_address(host.strip("[]"))
            if not ip.is_loopback:
                binding.update(ip=str(ip), port=int(port))
        except ValueError:
            pass
        if limit:
            binding["expiresAt"] = limit
        bindings.append(binding)
        if limit:
            dates.append(limit)
    complete = len(dates) == len(bindings)
    current = min(dates) if dates else None
    pending = expected if complete and expiry and (expiry > current or
        expiry == current and current - now() > renew_days * DAY * 1000) else None
    return {"complete": complete, "expiresAt": current, "observedExpiresAt": current,
            "expected": pending, "bindings": bindings, "issueSafe": complete and not pending, "taskControl": 1}


def verify_http01_dns(site, edge):
    try:
        addresses = {ip_address(entry[4][0]) for entry in socket.getaddrinfo(site["domain"], 80, type=socket.SOCK_STREAM)}
    except socket.gaierror as error:
        missing = {socket.EAI_NONAME, getattr(socket, "EAI_NODATA", socket.EAI_NONAME)}
        raise Failed("dnsMissing" if error.errno in missing else "dnsUnavailable") from None
    if not addresses:
        raise Failed("dnsMissing")
    # 多地址必须由入口负责人显式登记且均能提供挑战文件，签发仍由 CA 验证。
    registered = {ip_address(address) for address in site.get("http01Addresses", [edge])}
    if addresses != registered:
        raise Failed("dnsMismatch")


def challenge(is_start):
    domain, token = os.environ.get("CERTBOT_DOMAIN", ""), os.environ.get("CERTBOT_TOKEN", "")
    value = os.environ.get("CERTBOT_VALIDATION", "")
    sites = policy()["sites"].values()
    site = next((site for site in sites if site["domain"] == domain), None)
    if not site or not re.fullmatch(r"[A-Za-z0-9_-]{8,200}", token) or not re.fullmatch(r"[A-Za-z0-9_-]{8,400}\.[A-Za-z0-9_-]{8,400}", value):
        raise Failed("challenge")
    if site.get("webroot"):
        directory = Path(site["webroot"]) / ".well-known/acme-challenge"
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / token
        if is_start:
            write_atomic(path, value.encode(), 0o644)
        else:
            remove(path)
    else:
        gateway = site["gatewayContainer"]
        directory = site["containerWebroot"] + "/.well-known/acme-challenge"
        path = directory + "/" + token
        if is_start:
            run(["docker", "exec", gateway, "mkdir", "-p", directory])
            run(["docker", "exec", "-i", gateway, "sh", "-c", 'umask 022; cat > "$1"', "acme", path], value.encode())
        else:
            run(["docker", "exec", gateway, "rm", "-f", path])


def issue(site, edge, observed, renew_days=DEFAULT_RENEW_DAYS):
    if not observed["complete"] or observed["expiresAt"] - now() > renew_days * DAY * 1000:
        raise Failed("stale")
    if observed["expected"]:
        return
    verify_http01_dns(site, edge)
    if (ROOT / "ca-limit.json").exists() and load_json(ROOT / "ca-limit.json")["until"] > now():
        raise Failed("rate")
    try:
        run(["certbot", "certonly", "--non-interactive", "--agree-tos", "--manual",
             "--preferred-challenges", "http", "--manual-auth-hook", "/usr/local/libexec/yunxun-certificates challenge-start",
             "--manual-cleanup-hook", "/usr/local/libexec/yunxun-certificates challenge-stop",
             "--config-dir", str(CERTBOT), "--work-dir", str(ROOT / "work"), "--logs-dir", str(ROOT / "logs"),
             "--no-directory-hooks", "--cert-name", site["domain"], "--force-renewal", "-d", site["domain"]], timeout=120)
    except subprocess.CalledProcessError as error:
        output = (error.stderr + error.output).decode(errors="replace")
        if re.search(r"rateLimited|too many|rate limit", output, re.I):
            match = re.search(r"retry after (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d) UTC", output, re.I)
            until = int(datetime.strptime(match[1], "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc).timestamp() * 1000) if match else now() + 3600000
            save_json(ROOT / "ca-limit.json", {"until": max(until, now() + 1800000)})
            raise Failed("rate") from None
        raise Failed("challenge") from None
    fingerprint, expiry, _ = candidate(site)
    if not fingerprint or expiry <= observed["expiresAt"]:
        raise Failed("challenge")


def reload_gateway(gateway):
    run(["docker", "exec", gateway, "nginx", "-t"])
    run(["docker", "exec", gateway, "nginx", "-s", "reload"])


def install(site, lineage):
    gateway = site["gatewayContainer"]
    mapped = {Path(site["fullchain"]): "fullchain.pem", Path(site["private"]): "privkey.pem"}
    for destination, source in site.get("otherFiles", {}).items():
        mapped[Path(destination)] = source
    mapped = {path.resolve(strict=True): source for path, source in mapped.items()}
    old = {path: (path.read_bytes(), path.stat().st_mode & 0o777) for path in mapped}
    if site.get("containerDeploy"):
        # This is the site's existing deploy hook. Its inputs come from the fixed Certbot lineage.
        hook = site["containerDeploy"]
        def copy_container():
            run(["env", "RENEWED_LINEAGE=" + str(Path(site["fullchain"]).parent), hook])
    else:
        def copy_container():
            return
    fingerprint, _, _ = candidate(site)
    try:
        for path, source in mapped.items():
            write_atomic(path, (lineage / source).read_bytes(), old[path][1])
        copy_container()
        reload_gateway(gateway)
        for _ in range(4):
            time.sleep(0.6)
            observed, _, trusted = peer(site["domain"], site["entries"]["公网入口"], {fingerprint})
            if trusted and observed == fingerprint:
                return
        raise Failed("deploy")
    except (OSError, Failed, subprocess.SubprocessError):
        for path, (data, permissions) in old.items():
            write_atomic(path, data, permissions)
        copy_container()
        reload_gateway(gateway)
        raise Failed("deploy") from None


def deploy(site, state, request, observed):
    target, reference = request.get("target"), request.get("reference")
    actual, _, lineage = candidate(site)
    if (not isinstance(reference, str) or not HASH.fullmatch(reference) or reference != actual or
        not observed["complete"] or observed["expected"] != reference or target not in site["entries"]):
        raise Failed("stale")
    current = next(entry for entry in observed["bindings"] if entry["id"] == target)
    if current["observed"] == reference and current["verified"]:
        return
    if target == "Windows 上游":
        marker = state / "origin-deploy.json"
        save_json(marker, {"fingerprint": reference, "until": now() + 75000})
        deadline = time.monotonic() + 65
        while time.monotonic() < deadline:
            time.sleep(4)
            fingerprint, _, verified = peer(site["domain"], site["entries"][target], {reference})
            if verified and fingerprint == reference:
                remove(marker)
                return
        raise Failed("origin")
    for entry in observed["bindings"]:
        if entry["id"] != target and (entry["observed"] != reference or not entry["verified"]):
            raise Failed("origin")
    install(site, lineage)


def export_origin():
    config = policy()
    resource = config["origin"]
    site = config["sites"][resource]
    marker = ROOT / resource / "origin-deploy.json"
    if not marker.exists():
        return {"pending": False}
    request = load_json(marker)
    if request["until"] <= now():
        return {"pending": False}
    fingerprint, _, lineage = candidate(site)
    if request["fingerprint"] != fingerprint:
        return {"pending": False}
    return {"pending": True, "fingerprint": fingerprint, "domain": site["domain"],
            "fullchain": (lineage / "fullchain.pem").read_text(),
            "privateKey": (lineage / "privkey.pem").read_text()}


def operate(request):
    config = policy()
    resource = request.get("resource")
    if request.get("version") != 1 or not isinstance(resource, str) or resource not in config["sites"]:
        raise ValueError("unregistered resource")
    site = config["sites"][resource]
    if request.get("project") != site["project"]:
        raise ValueError("project mismatch")
    renew_days = request.get("renewDays", DEFAULT_RENEW_DAYS)
    if type(renew_days) is not int or not 0 <= renew_days <= (1 << 53) - 1:
        raise ValueError("invalid renewal window")
    state = ROOT / resource
    state.mkdir(exist_ok=True)
    operation = request.get("operation")
    if operation == "inspect":
        observed = facts(site, renew_days)
        if observed["issueSafe"] and observed["expiresAt"] - now() <= renew_days * DAY * 1000:
            try:
                verify_http01_dns(site, config["edge"])
            except Failed as error:
                observed.update(issueSafe=False, failureCode=error.code)
        return {**observed, "renewDays": renew_days}
    attempt = request.get("attemptId")
    if operation not in {"issue", "deploy", "execution-status", "cancel"} or not isinstance(attempt, str) or not ID.fullmatch(attempt):
        raise ValueError("invalid operation")
    path = state / (attempt + ".json")
    with (state / "task.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {"attemptId": attempt, "outcome": "running"}
        if path.exists():
            return load_json(path)
        result = {"attemptId": attempt, "receiptId": "cert-" + attempt, "accepted": False, "outcome": "failed"}
        try:
            if operation == "issue":
                issue(site, config["edge"], facts(site, renew_days), renew_days)
            elif operation == "deploy":
                deploy(site, state, request, facts(site, renew_days))
            else:
                raise Failed("interrupted")
            result.update(accepted=True, outcome="completed")
        except Failed as error:
            result["failureCode"] = error.code
        except (OSError, ValueError, subprocess.SubprocessError):
            result["failureCode"] = "deploy" if operation == "deploy" else "challenge"
        result["completedAt"] = now()
        save_json(path, result)
        return result


def main():
    os.umask(0o077)
    if len(sys.argv) == 2 and sys.argv[1] in {"challenge-start", "challenge-stop"}:
        challenge(sys.argv[1] == "challenge-start")
        return
    if len(sys.argv) != 2:
        raise ValueError("operation unavailable")
    if sys.argv[1] == "origin" and os.environ.get("SSH_ORIGINAL_COMMAND") == "yunxun-origin-certificate":
        print(json.dumps(export_origin()))
        return
    if sys.argv[1] == "workbench" and os.environ.get("SSH_ORIGINAL_COMMAND") == "yunxun-certificate":
        raw = sys.stdin.buffer.readline(8193)
        if len(raw) > 8192:
            raise ValueError("invalid request")
        request = json.loads(raw)
        result = operate(request)
        print(json.dumps({**result, "project": request["project"], "resource": request["resource"], "observedAt": now()}))
        return
    raise ValueError("operation unavailable")


if __name__ == "__main__":
    try:
        main()
    except (Failed, OSError, ValueError, subprocess.SubprocessError):
        sys.exit("certificate executor request failed")
