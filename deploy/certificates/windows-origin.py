"""Install the renewed public leaf in the Windows gateway's existing lineage."""
import hashlib
import json
import os
from pathlib import Path
import re
import ssl
import subprocess
import sys
import tempfile
import time

DOMAIN = os.environ.get("YUNXUN_ORIGIN_DOMAIN", "").lower()
LIVE = Path("/etc/letsencrypt/live") / DOMAIN
ARCHIVE = (Path("/etc/letsencrypt/archive") / DOMAIN).resolve()
PEM = re.compile(rb"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", re.S)


def run(args, data=None):
    return subprocess.run(args, input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE, check=True, timeout=8).stdout


def fingerprint(pem):
    return hashlib.sha256(ssl.PEM_cert_to_DER_cert(pem.decode())).hexdigest()


def verify_target(expected):
    for _ in range(5):
        time.sleep(0.75)
        for port in ("11443", "443"):
            result = subprocess.run(["openssl", "s_client", "-connect", "127.0.0.1:" + port,
                                     "-servername", DOMAIN, "-verify_hostname", DOMAIN],
                                    input=b"", stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=3)
            match = PEM.search(result.stdout)
            if match and b"Verify return code: 0 (ok)" in result.stdout and fingerprint(match.group()) == expected:
                return
    raise ValueError("Windows TLS did not present the new leaf")


def stage(path, value, mode):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as staged:
        try:
            os.fchmod(staged.fileno(), mode)
            staged.write(value)
            staged.flush()
            os.fsync(staged.fileno())
            os.replace(staged.name, path)
        finally:
            Path(staged.name).unlink(missing_ok=True)


def main():
    labels = DOMAIN.split(".")
    if len(labels) < 2 or len(DOMAIN) > 253 or any(
        re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label) is None for label in labels
    ):
        raise ValueError("invalid configured certificate domain")
    data = json.loads(sys.stdin.buffer.readline(20001))
    if data.get("domain") != DOMAIN or data.get("pending") is not True:
        raise ValueError("invalid certificate delivery")
    chain = data["fullchain"].encode()
    key = data["privateKey"].encode()
    certs = PEM.findall(chain)
    if len(certs) < 2 or fingerprint(certs[0]) != data.get("fingerprint"):
        raise ValueError("certificate delivery did not match expected fingerprint")
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        (root / "leaf").write_bytes(certs[0] + b"\n")
        (root / "chain").write_bytes(b"\n".join(certs[1:]) + b"\n")
        run(["openssl", "verify", "-purpose", "sslserver", "-verify_hostname", DOMAIN,
             "-untrusted", str(root / "chain"), str(root / "leaf")])
    if run(["openssl", "pkey", "-pubout"], key) != run(["openssl", "x509", "-pubkey", "-noout"], certs[0]):
        raise ValueError("certificate and private key do not match")
    files = {name: (LIVE / name).resolve(strict=True) for name in ("cert.pem", "chain.pem", "fullchain.pem", "privkey.pem")}
    if any(path.parent != ARCHIVE for path in files.values()):
        raise ValueError("lineage changed")
    old = {path: (path.read_bytes(), path.stat().st_mode & 0o777) for path in files.values()}
    if fingerprint(PEM.search(old[files["fullchain.pem"]][0]).group()) == data["fingerprint"]:
        verify_target(data["fingerprint"])
        print("unchanged")
        return
    values = {"cert.pem": certs[0] + b"\n", "chain.pem": b"\n".join(certs[1:]) + b"\n",
              "fullchain.pem": chain, "privkey.pem": key}
    try:
        for name, path in files.items():
            stage(path, values[name], old[path][1])
        run(["nginx", "-t"])
        run(["nginx", "-s", "reload"])
        verify_target(data["fingerprint"])
    except (OSError, ValueError, subprocess.SubprocessError):
        for path, (value, mode) in old.items():
            stage(path, value, mode)
        run(["nginx", "-t"])
        run(["nginx", "-s", "reload"])
        raise
    print("installed")


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except (KeyError, OSError, ValueError, subprocess.SubprocessError):
        sys.exit("Windows gateway certificate update failed")
