"""A loopback test transport for the real edge executor. External DNS, CA and Nginx are fixtures."""
import importlib.util
import json
import os
from pathlib import Path
import socket
import sys

if sys.argv[-1] != "yunxun-certificate":
    raise ValueError("unexpected SSH command")
sys.dont_write_bytecode = True
root = Path(os.environ["YUNXUN_EDGE_TEST_ROOT"])
source = Path(__file__).resolve().parents[2] / "deploy/certificates/edge.py"
spec = importlib.util.spec_from_file_location("edge", source)
edge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(edge)
edge.ROOT = root
edge.CERTBOT = root / "certbot"
edge.CONFIG = root / "config.json"

request = json.load(sys.stdin)
state_file = root / "fixture.json"
state = json.loads(state_file.read_text())
domain = "team.example"
origin = "[2001:db8::10]:10443"
entry = "127.0.0.1:443"
marker = root / request["resource"] / "origin-deploy.json"
old = "1" * 64
new = "2" * 64


def candidate(_):
    return (new, state["newExpiry"], root) if state["issued"] else (old, state["expiry"], root)


def peer(name, address, _):
    assert name == domain and address in (origin, entry)
    if address == origin and marker.exists() and not state["upstream"]:
        state["upstream"] = True
        state["writes"].append("deploy-upstream")
    if (address == origin and state["upstream"]) or (address == entry and state["edge"]):
        return new, state["newExpiry"], True
    return old, state["expiry"], state["expiry"] > edge.now()


def resolve(name, port, **_):
    assert name == domain and port == 80
    if state.get("dnsError") == "missing":
        raise socket.gaierror(socket.EAI_NONAME, "fixture")
    if state.get("dnsError") == "unavailable":
        raise socket.gaierror(socket.EAI_AGAIN, "fixture")
    addresses = state.get("dns", ["192.0.2.13"])
    return [(None, None, None, None, (address, port)) for address in addresses]


def command(args, **_):
    assert args[0] == "certbot" and args[args.index("--preferred-challenges") + 1] == "http"
    state["issued"] = True
    state["writes"].append("issue")


def install(site, _):
    assert site["domain"] == domain and state["upstream"]
    state["edge"] = True
    state["writes"].append("deploy-edge")


edge.candidate = candidate
edge.peer = peer
edge.socket.getaddrinfo = resolve
edge.run = command
edge.install = install
edge.time.sleep = lambda _: None
state["requests"].append(request)
try:
    result = edge.operate(request)
finally:
    state_file.write_text(json.dumps(state))
print(json.dumps({**result, "project": request["project"], "resource": request["resource"], "observedAt": edge.now()}))
