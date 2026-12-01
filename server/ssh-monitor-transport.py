#!/usr/bin/python3
"""在当前进程内维持指定实例的只读采样会话。"""
import json
import base64
from contextlib import contextmanager
import fcntl
import getpass
import ipaddress
import os
from pathlib import Path
import re
import select
import signal
import stat
import subprocess
import sys
import time


RETRY_DELAYS = (3, 10, 30, 60, 120, 120, 120)


def report(stage, **details):
    # SSH 若在一行样本中间断开，分隔符允许工作台丢弃不完整的前缀。
    print("\x1e" + json.dumps({"transport": stage, **details}), flush=True)

def disconnect_stage(errors):
    # 日志只保留分类。SSH 的原始输出可能包含用户名、主机和本机路径。
    message = errors.lower()
    for words, stage in (
        ((b"host key verification failed", b"remote host identification has changed"), "主机公钥不符"),
        ((b"traceback (most recent call last)",), "远端采样出错"),
        ((b"permission denied",), "身份验证失败"),
        ((b"timeout, server",), "SSH 心跳超时"),
        ((b"connection reset",), "SSH 连接重置"),
        ((b"connection closed", b"closed by remote host"), "远端关闭会话"),
        ((b"broken pipe", b"client_loop: send disconnect"), "SSH 连接中断"),
        ((b"connection timed out", b"connection refused", b"no route to host",
          b"network is unreachable", b"could not resolve hostname"), "主机连接失败"),
    ):
        if any(word in message for word in words):
            return stage
    return "会话已结束"


def valid_password(value):
    return 1 < len(value) <= 2048 and value.endswith(b"\n") and value.count(10) == 1 and 0 not in value and 13 not in value


def clear_password(value):
    if value is not None:
        value[:] = b"\0" * len(value)


def is_private_fifo(info):
    return stat.S_ISFIFO(info.st_mode) and info.st_uid == os.getuid() and not (info.st_mode & 0o077)


@contextmanager
def private_fifo(path):
    try:
        previous = path.lstat()
    except FileNotFoundError:
        pass
    else:
        if not is_private_fifo(previous):
            raise ValueError("采集管道的所有者或访问范围有误")
        path.unlink()
    os.mkfifo(path, 0o600)
    try:
        fd = os.open(path, os.O_RDWR | os.O_NONBLOCK | os.O_NOFOLLOW)
        try:
            yield fd
        finally:
            os.close(fd)
    finally:
        path.unlink(missing_ok=True)


def wait_for_unlock(path):
    while True:
        with private_fifo(path) as gate:
            report("等待解锁")
            select.select([gate], [], [])
            value = bytearray(os.read(gate, 2049))
            if valid_password(value):
                return value
            clear_password(value)


def unlock():
    if len(sys.argv) != 4 or not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}", sys.argv[2]) or not re.fullmatch(r"i-[a-z0-9]+", sys.argv[3]):
        raise SystemExit("请使用主机详情中对应实例的解锁命令。")
    if not sys.stdin.isatty():
        raise SystemExit("请在本机交互终端输入密码。")
    base = Path(os.environ.get("OPS_STATE_DIR", Path.home() / "Library/Application Support/YunxunOps/.local"))
    pipe = base / "ssh-sources" / sys.argv[2] / sys.argv[3] / "unlock.fifo"
    try:
        fd = os.open(pipe, os.O_WRONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    except OSError:
        raise SystemExit("主机当前没有等待解锁的采集会话，请刷新主机详情。")
    try:
        state = os.fstat(fd)
        if not is_private_fifo(state):
            raise SystemExit("解锁入口未通过所有者和权限核对。")
        value = bytearray(getpass.getpass("实例 " + sys.argv[3] + " 的 SSH 密码："), "utf-8")
        try:
            if not value or len(value) > 2047 or any(c in value for c in (0, 10, 13)):
                raise SystemExit("密码为空、过长或包含无效字符。")
            current = pipe.lstat()
            if (current.st_dev, current.st_ino) != (state.st_dev, state.st_ino):
                raise SystemExit("采集会话已更换，请刷新主机详情。")
            value.append(10)
            if os.write(fd, value) != len(value):
                raise SystemExit("本次解锁未完整提交，请核对主机采集状态。")
        finally:
            clear_password(value)
    except OSError:
        raise SystemExit("采集会话已结束，请刷新主机详情。")
    finally:
        os.close(fd)
    print("已提交本次解锁。工作台将在收到新读数后显示持续采集中。")
    return 0


def askpass():
    if len(sys.argv) != 2 or not sys.argv[1].lower().rstrip().endswith("password:"):
        return 1
    path = Path(os.environ["OPS_SSH_ASKPASS_PIPE"])
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    except OSError:
        return 1
    try:
        if not is_private_fifo(os.fstat(fd)):
            return 1
        password = bytearray(os.read(fd, 2049))
        try:
            if not valid_password(password):
                return 1
            path.unlink()
            sys.stdout.buffer.write(password)
            sys.stdout.buffer.flush()
            return 0
        finally:
            clear_password(password)
    finally:
        os.close(fd)


def monitor():
    source_dir, host, port, username, known_hosts, period, keyfile = sys.argv[1:8]
    nginx = json.loads(sys.argv[8]) if len(sys.argv) > 8 else None
    directories = json.loads(sys.argv[9]) if len(sys.argv) > 9 else []
    directory = Path(source_dir)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = directory.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise ValueError("本机解锁目录的所有者或访问范围有误")
    lease = os.open(directory / "worker.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(lease)
        return 75
    period = int(period)
    if not 30 <= period <= 3600:
        raise ValueError("采集周期无效")
    unlock_pipe = directory / "unlock.fifo"
    askpass_pipe = directory / "askpass.fifo"
    args = ["/usr/bin/ssh", "-F", "/dev/null", "-T", "-o", "StrictHostKeyChecking=yes",
            "-o", 'UserKnownHostsFile="' + known_hosts + '"', "-o", "GlobalKnownHostsFile=/dev/null",
            "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "IdentityAgent=none",
            "-o", "IdentitiesOnly=yes", "-o", "UpdateHostKeys=no", "-o", "ServerAliveInterval=15",
            "-o", "ServerAliveCountMax=3", "-o", "ConnectTimeout=8", "-p", port]
    # 仅传输 OpenSSH 所需环境。真实企微、云身份等工作台凭据均不进入子进程。
    env = {"PATH": "/usr/bin:/bin", "HOME": str(Path.home()), "LC_ALL": "C"}
    child = None
    password = None
    observed = False
    stalled = False

    def stop(*_):
        raise SystemExit(0)

    def restart_session(*_):
        nonlocal stalled
        if child is not None and child.poll() is None:
            stalled = True
            child.terminate()

    def mark_observed(*_):
        nonlocal observed
        observed = True

    def run_session():
        nonlocal child
        # 远端仅从标准输入运行固定采样脚本。
        child = subprocess.Popen(args, stdin=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
        _, errors = child.communicate(program)
        return child.returncode, "采样超时" if stalled else disconnect_stage(errors)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGUSR1, restart_session)
    signal.signal(signal.SIGUSR2, mark_observed)
    try:
        if keyfile:
            args.extend(["-o", "BatchMode=yes", "-i", keyfile])
        else:
            args.extend(["-o", "PreferredAuthentications=password", "-o", "NumberOfPasswordPrompts=1"])
            env.update(SSH_ASKPASS=str(Path(__file__).resolve()), SSH_ASKPASS_REQUIRE="force",
                       DISPLAY="local", OPS_SSH_ASKPASS_PIPE=str(askpass_pipe))
        args.extend([username + "@" + host, "python3", "-u", "-", "--interval", str(period)])
        scripts = Path(__file__).resolve().parents[1] / "scripts"
        program = (scripts / "sample_docker_host.py").read_bytes()
        if directories:
            args.extend(["--data-directories", base64.urlsafe_b64encode(json.dumps(directories).encode()).decode()])
        if nginx:
            try:
                nginx["address"] = str(ipaddress.ip_address(host))
            except ValueError:
                nginx["address"] = None
            # 配置仅作为编码数据传递，模块内容只取本地发行包中的固定文件。
            encoded = base64.urlsafe_b64encode(json.dumps(nginx).encode()).decode()
            args.extend(["--nginx-plan", encoded])
            module = repr((scripts / "sample_nginx_domains.py").read_bytes()).encode("ascii")
            program = (b"import sys,types\n_nginx=types.ModuleType('sample_nginx_domains')\n"
                       b"exec(compile(" + module + b",'sample_nginx_domains.py','exec'),_nginx.__dict__)\n"
                       b"sys.modules['sample_nginx_domains']=_nginx\n" + program)
        failures = 0
        while True:
            if not keyfile and password is None:
                password = wait_for_unlock(unlock_pipe)
                failures = 0
            observed = stalled = False
            report("正在连接", reconnecting=failures > 0)
            if keyfile:
                code, stage = run_session()
                report(stage)
                return code or 1
            with private_fifo(askpass_pipe) as gate:
                if os.write(gate, password) != len(password):
                    raise OSError("未能将凭据交给本轮 SSH 会话")
                _, stage = run_session()
            if observed:
                failures = 0
            fatal = stage in ("身份验证失败", "主机公钥不符", "远端采样出错")
            if fatal or failures >= len(RETRY_DELAYS):
                clear_password(password)
                password = None
                report(stage, exhausted=not fatal)
                continue
            delay = RETRY_DELAYS[failures]
            report(stage, retryIn=delay)
            failures += 1
            time.sleep(delay)
    finally:
        if child and child.poll() is None:
            child.terminate()
            try:
                child.wait(timeout=2)
            except subprocess.TimeoutExpired:
                child.kill()
                child.wait()
        clear_password(password)
        os.close(lease)


if __name__ == "__main__":
    if os.environ.get("OPS_SSH_ASKPASS_PIPE"):
        sys.exit(askpass())
    if sys.argv[1:2] == ["--team-sample"]:
        from team_password_sample import sample
        sys.exit(sample(Path(__file__).resolve(), private_fifo, valid_password, clear_password))
    if sys.argv[1:2] == ["--unlock"]:
        sys.exit(unlock())
    sys.exit(monitor())
