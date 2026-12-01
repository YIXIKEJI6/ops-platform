"""成员工作台的一次密码认证与固定指标采样。密码只经过匿名管道和一次性 FIFO。"""
import base64
import gzip
import json
import os
from pathlib import Path
import re
import select
import subprocess
import sys
import tempfile
import time


MAX_RECEIPT_BYTES = 8 * 1024 * 1024


def completed_readings(output, error_code, issue=None):
    line, newline, _ = output.partition(b"\n")
    if line.startswith(b"\xef\xbb\xbf"):
        line = line[3:]
    if newline and len(line) <= 4096 and line.lstrip().startswith(b"{"):
        sys.stdout.buffer.write(output[:output.rindex(b"\n") + 1])
        if issue:
            sys.stdout.buffer.write(json.dumps({"transportIssue": issue}).encode("ascii") + b"\n")
        return 0
    return error_code


def read_sample(args, env, program, seconds):
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env) as child:
        streams = {child.stdout: bytearray(), child.stderr: bytearray()}

        def timed_out():
            started = b"yunxun-windows-started" in streams[child.stderr]
            return completed_readings(streams[child.stdout], 14 if started else 10, "timeout")

        try:
            pending = list(streams)
            source = memoryview(program)
            os.set_blocking(child.stdin.fileno(), False)
            deadline = time.monotonic() + seconds
            while pending:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return timed_out()
                if not source and not child.stdin.closed:
                    child.stdin.close()
                ready, writable, _ = select.select(pending, [child.stdin] if source else [], [], remaining)
                if writable:
                    try:
                        count = os.write(child.stdin.fileno(), source[:8192])
                        source = source[count:]
                    except BlockingIOError:
                        pass
                    except BrokenPipeError:
                        source = source[len(source):]
                for stream in ready:
                    chunk = os.read(stream.fileno(), 4096)
                    if not chunk:
                        pending.remove(stream)
                    elif stream is child.stderr:
                        streams[stream].extend(chunk[:max(0, 8192 - len(streams[stream]))])
                    elif len(streams[stream]) + len(chunk) > MAX_RECEIPT_BYTES:
                        return completed_readings(streams[child.stdout], 13, "too-large")
                    else:
                        streams[stream].extend(chunk)
            status = child.wait(timeout=max(0.1, deadline - time.monotonic()))
            error = bytes(streams[child.stderr]).lower()
            messages = error + bytes(streams[child.stdout]).lower() if status else b""
            if status and any(phrase in messages for phrase in (
                    b"password has expired", b"password expired", b"password change required",
                    b"required to change your password", b"password change requested")):
                return 12
            if status == 255:
                if any(s in error for s in (b"host key verification failed", b"host identification has changed", b"no matching host key type", b"host key is known")):
                    return 11
                if any(s in error for s in (b"permission denied", b"authentication failed", b"password expired", b"password change")):
                    return 12
                return completed_readings(streams[child.stdout], 10)
            if status:
                return completed_readings(streams[child.stdout], 13)
            sys.stdout.buffer.write(streams[child.stdout])
            return 0
        except subprocess.TimeoutExpired:
            return timed_out()
        except OSError:
            return completed_readings(streams[child.stdout], 10)
        finally:
            if child.poll() is None:
                child.kill()


def linux_program(folder):
    modules = [("team_capacity", folder / "team-sample.py"),
               ("sample_docker_host", folder.parent / "scripts" / "sample_docker_host.py"),
               ("sample_nginx_domains", folder.parent / "scripts" / "sample_nginx_domains.py")]
    source = ["import sys, types\n"]
    for name, path in modules:
        source.append(f"_module=types.ModuleType({name!r})\nsys.modules[{name!r}]=_module\n"
                      f"exec(compile({path.read_bytes()!r}, {path.name!r}, 'exec'), _module.__dict__)\n")
    return "".join(source).encode("ascii") + (folder / "team-linux-inventory.py").read_bytes()


def windows_command(folder):
    source = b"\n".join((folder / name).read_bytes() for name in (
        "team-windows-sample.ps1", "team-windows-nginx.ps1", "team-windows-inventory.ps1"))
    bootstrap = ("[Console]::OutputEncoding=[Text.Encoding]::UTF8;"
                 "[Console]::Error.WriteLine('yunxun-windows-started');"
                 "$bytes=[Convert]::FromBase64String([Console]::In.ReadLine());"
                 "$stream=[IO.MemoryStream]::new($bytes);"
                 "$gzip=[IO.Compression.GZipStream]::new($stream,[IO.Compression.CompressionMode]::Decompress);"
                 "$reader=[IO.StreamReader]::new($gzip,[Text.Encoding]::UTF8);"
                 "try { & ([ScriptBlock]::Create($reader.ReadToEnd())) } finally { $reader.Dispose() }")
    encoded = base64.b64encode(bootstrap.encode("utf-16le")).decode("ascii")
    # A complete input line is enough to start PowerShell even if the SSH EOF is delayed.
    program = base64.b64encode(gzip.compress(source, mtime=0)) + b"\n"
    return "powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand " + encoded, program


def sample(helper, private_fifo, valid_password, clear_password):
    request = json.load(sys.stdin)
    password = bytearray(request.pop("password"), "utf8")
    password.append(10)
    try:
        if not valid_password(password):
            return 12
        key = request["key"]
        if not re.fullmatch(r"(ssh-ed25519|ecdsa-sha2-nistp(?:256|384|521)|ssh-rsa) [A-Za-z0-9+/]+=*", key):
            return 11
        algorithm = key.split(" ", 1)[0]
        algorithms = "rsa-sha2-512,rsa-sha2-256" if algorithm == "ssh-rsa" else algorithm
        folder = Path(helper).parent
        windows = request.get("platform") == "windows"
        if windows:
            remote_command, program = windows_command(folder)
        else:
            remote_command = "python3 -I -"
            program = linux_program(folder)
        with tempfile.TemporaryDirectory(prefix="yunxun-ssh-") as folder:
            known = Path(folder) / "known_hosts"
            known.write_text("yunxun-target " + key + "\n", encoding="ascii")
            pipe = Path(folder) / "password.fifo"
            args = ["/usr/bin/ssh", "-F", "/dev/null", "-T",
                    "-o", "StrictHostKeyChecking=yes", "-o", "HostKeyAlias=yunxun-target",
                    "-o", 'UserKnownHostsFile="' + str(known) + '"', "-o", "GlobalKnownHostsFile=/dev/null",
                    "-o", "HostKeyAlgorithms=" + algorithms, "-o", "UpdateHostKeys=no", "-o", "ConnectTimeout=5",
                    "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "IdentityAgent=none",
                    "-o", "PreferredAuthentications=password", "-o", "PubkeyAuthentication=no",
                    "-o", "KbdInteractiveAuthentication=no", "-o", "PasswordAuthentication=yes",
                    "-o", "NumberOfPasswordPrompts=1", "-p", str(request["port"]),
                    "-l", request["user"], request["address"], remote_command]
            env = {"PATH": "/usr/bin:/bin", "LC_ALL": "C", "SSH_ASKPASS": str(helper),
                   "SSH_ASKPASS_REQUIRE": "force", "DISPLAY": "local", "OPS_SSH_ASKPASS_PIPE": str(pipe)}
            with private_fifo(pipe) as gate:
                os.write(gate, password)
                clear_password(password)
                return read_sample(args, env, program, 36 if windows else 21)
    finally:
        clear_password(password)
