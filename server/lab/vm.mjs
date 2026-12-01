import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
const exec = promisify(execFile);
const dir = join(homedir(), ".local/share/yunxun-lab"),
  env = { ...process.env, LIMA_HOME: join(dir, "vms") };
const binary = join(dir, "binpack/bin/limactl");
export const provisioned = existsSync(binary);
export async function lima(...args) {
  const out = await exec(binary, args, {
    env,
    timeout: 160000,
    maxBuffer: 2 * 1024 * 1024,
  });
  return out.stdout.trim();
}
export const guest = (name, ...args) => lima("shell", name, "--", ...args);
const unitArgs = [
  "--host=unix:///run/yx-lab-docker.sock",
  "--pidfile=/run/yx-lab-dockerd.pid",
  "--data-root=/var/lib/yx-lab-docker",
  "--exec-root=/run/yx-lab-docker",
  "--bridge=none",
  "--iptables=false",
  "--ip-masq=false",
  "--storage-driver=vfs",
];
export const docker = (...args) =>
  guest(
    "yx-lab",
    "sudo",
    "/opt/yunxun/docker/docker",
    "-H",
    "unix:///run/yx-lab-docker.sock",
    ...args,
  );
export async function startGuest(name) {
  if (!["yx-lab", "yx-recovery"].includes(name)) throw Error("未知测试虚拟机");
  const items = (await lima("list", "--json"))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const vm = items.find((v) => v.name === name);
  if (!vm) throw Error("专用测试虚拟机尚未配置");
  if (vm.status !== "Running") await lima("start", "--tty=false", name);
}
export async function readyDocker() {
  await startGuest("yx-lab");
  try {
    return await docker("version", "--format", "{{.Server.Version}}");
  } catch {
    await guest(
      "yx-lab",
      "sudo",
      "systemd-run",
      "--unit=yx-lab-docker",
      "--property=Restart=on-failure",
      "--setenv=PATH=/opt/yunxun/docker:/usr/sbin:/usr/bin:/sbin:/bin",
      "/opt/yunxun/docker/dockerd",
      ...unitArgs,
    ).catch(() => {});
    for (let i = 0; i < 20; i++) {
      try {
        return await docker("version", "--format", "{{.Server.Version}}");
      } catch {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    throw Error("专用 Docker 引擎不可达");
  }
}
export async function imageFixture(root, id) {
  const version = await readyDocker();
  const repo = "yx-qa-" + id.toLowerCase(),
    tar = root + "/image.tar",
    source = root + "/artifact.txt";
  const fs = await import("node:fs/promises");
  await fs.writeFile(source, id);
  await fs.chmod(source, 0o644);
  await exec("/usr/bin/tar", [
    "--format",
    "ustar",
    "--no-xattrs",
    "--no-mac-metadata",
    "-cf",
    tar,
    "-C",
    root,
    "artifact.txt",
  ]);
  const copy = "/tmp/" + repo + ".tar",
    tag = repo + ":candidate",
    keep = repo + ":rollback",
    ctr = repo + "-held";
  await lima("copy", tar, "yx-lab:" + copy);
  await docker("import", copy, keep);
  const build = repo + "-build";
  await docker("create", "--name", build, keep, "/noop");
  try {
    await docker("cp", copy, build + ":/candidate.tar");
    await docker("commit", build, tag);
  } finally {
    await docker("rm", build);
  }
  const digest = (
    await docker("image", "inspect", "--format", "{{.Id}}", tag)
  ).replace("sha256:", "");
  let releasedAt = 0,
    deps = 0,
    container = false,
    removed = false;
  async function facts() {
    const images = await docker(
      "images",
      "--no-trunc",
      "--format",
      "{{.ID}} {{.Repository}}:{{.Tag}}",
    );
    const present = images
      .split("\n")
      .some((l) => l === "sha256:" + digest + " " + tag);
    const referenced = (
      await docker("ps", "-aq", "--filter", "ancestor=sha256:" + digest)
    )
      .split("\n")
      .filter(Boolean).length;
    return {
      complete: true,
      digest,
      imageState: present ? "present" : "absent",
      running: referenced,
      deployments: deps,
      releasedAt,
      uniqueBytes: null,
    };
  }
  return {
    version,
    digest,
    async size() {
      return Number(
        await docker("image", "inspect", "--format", "{{.Size}}", tag),
      );
    },
    async retained() {
      return (
        await docker("image", "inspect", "--format", "{{.Id}}", keep)
      ).startsWith("sha256:");
    },
    facts,
    async setReferenced(value) {
      if (value && !container) {
        await docker("create", "--name", ctr, tag, "/noop");
        container = true;
      }
      if (!value && container) {
        await docker("rm", ctr);
        container = false;
        releasedAt = Date.now();
      }
    },
    async protect() {
      await docker("save", "-o", copy + ".backup", tag);
    },
    async restore() {
      await docker("load", "-i", copy + ".backup");
      const restored = await docker(
        "image",
        "inspect",
        "--format",
        "{{.Id}}",
        tag,
      );
      const test = repo + "-restore";
      await docker("create", "--name", test, tag, "/noop");
      try {
        await docker("cp", test + ":/artifact.txt", copy + ".proof");
        return (
          restored === "sha256:" + digest &&
          (await guest("yx-lab", "sudo", "cat", copy + ".proof")) === id
        );
      } finally {
        await docker("rm", test);
      }
    },
    async apply(ref) {
      const before = await facts();
      if (
        before.digest !== ref ||
        before.running !== 0 ||
        deps !== 0 ||
        !before.releasedAt
      )
        throw Error("执行前引用复核失败");
      // 仅移除本次唯一标签，真实空间需单独核算共享层。
      const size = async () =>
        Number(
          (
            await guest("yx-lab", "sudo", "du", "-sk", "/var/lib/yx-lab-docker")
          ).split(/\s+/)[0],
        ) * 1024;
      const used = await size();
      await docker("image", "rm", tag);
      removed = true;
      const after = await size();
      return { reclaimedBytes: Math.max(0, used - after) };
    },
    async cleanup() {
      if (container) await docker("rm", ctr).catch(() => {});
      for (const name of [tag, keep])
        await docker("image", "rm", name).catch(() => {});
      if (removed)
        await docker("image", "rm", "sha256:" + digest).catch(() => {});
      await guest(
        "yx-lab",
        "sudo",
        "rm",
        "-f",
        copy,
        copy + ".backup",
        copy + ".proof",
      ).catch(() => {});
    },
  };
}
export async function machineFixture(id) {
  await startGuest("yx-recovery");
  const clone =
    "yx-iso-" +
    id
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "")
      .slice(-14);
  const marker = "/var/tmp/" + clone + ".txt",
    other = marker + ".peer";
  await guest(
    "yx-recovery",
    "sh",
    "-c",
    'printf "%s" "$1" > "$2"; printf "%s" "peer-ok" > "$3"; sync',
    "qa",
    id,
    marker,
    other,
  );
  let pointAt = 0,
    faultAt = 0,
    isolatedOK = false,
    switched = false,
    verifiedAt = 0,
    cloned = false;
  const read = (name, path) => guest(name, "cat", path);
  let activeGuest = "yx-recovery";
  const verify = async (name) =>
    (await read(name, marker)) === id &&
    (await read(name, other)) === "peer-ok";
  return {
    query: async () => read(activeGuest, marker),
    async facts() {
      return {
        complete: true,
        affectedProjects: ["lab", "peer"],
        pointAt,
        faultAt,
        isolatedOK,
        switched,
        verifiedAt,
        businessOK: switched ? await verify(clone) : false,
      };
    },
    async apply(op) {
      if (op === "backup") {
        await lima("stop", "yx-recovery");
        pointAt = Date.now();
        try {
          await lima("clone", "yx-recovery", clone);
          cloned = true;
        } finally {
          await lima("start", "--tty=false", "yx-recovery");
        }
      } else if (op === "restore") {
        await lima("start", "--tty=false", clone);
        isolatedOK = await verify(clone);
      } else if (op === "switch") {
        if (!isolatedOK || !(await verify(clone)))
          throw Error("隔离实例未验证");
        activeGuest = clone;
        switched = await verify(activeGuest);
        verifiedAt = Date.now();
      } else throw Error("未登记动作");
      return {};
    },
    async fault() {
      await guest(
        "yx-recovery",
        "sh",
        "-c",
        'printf "%s" "fault" > "$1"',
        "qa",
        marker,
      );
      faultAt = Date.now();
    },
    verifyPeer: async () =>
      (await read("yx-recovery", other)) === "peer-ok" &&
      (await read("yx-recovery", marker)) === "fault",
    async cleanup() {
      if (cloned) await lima("delete", "--force", clone).catch(() => {});
      await guest("yx-recovery", "rm", "-f", marker, other).catch(() => {});
    },
  };
}

export async function sshFixture(root) {
  const { readFile, writeFile } = await import("node:fs/promises");
  const file = await readFile(join(dir, "vms/yx-lab/ssh.config"), "utf8"),
    port = Number(file.match(/^\s*Port (\d+)/m)?.[1]);
  const user = (await guest("yx-lab", "id", "-un")).trim();
  // 直接从本次隔离虚拟机的控制面读取公开主机指纹。
  const pub = await guest("yx-lab", "cat", "/etc/ssh/ssh_host_ed25519_key.pub");
  const known = join(root, "qa-known-hosts");
  await writeFile(known, "[127.0.0.1]:" + port + " " + pub + "\n", {
    mode: 0o600,
  });
  return {
    project: "lab",
    target: "qa-linux",
    host: "127.0.0.1",
    port,
    user,
    identityFile: join(dir, "vms/_config/user"),
    knownHostsFile: known,
  };
}
export async function forwardEngine(root) {
  const { spawn } = await import("node:child_process"),
    { once } = await import("node:events");
  const { stat } = await import("node:fs/promises");
  const socket = join(root, "engine.sock"),
    user = await guest("yx-lab", "id", "-un");
  await guest("yx-lab", "sudo", "chown", user, "/run/yx-lab-docker.sock");
  const child = spawn(
    "/usr/bin/ssh",
    [
      "-F",
      join(dir, "vms/yx-lab/ssh.config"),
      "-o",
      "ControlMaster=no",
      "-o",
      "ControlPath=none",
      "-o",
      "ExitOnForwardFailure=yes",
      "-N",
      "-L",
      socket + ":/run/yx-lab-docker.sock",
      "lima-yx-lab",
    ],
    { stdio: "ignore" },
  );
  const done = once(child, "exit");
  for (let i = 0; i < 25; i++) {
    if (child.exitCode !== null) throw Error("专用引擎转发未就绪");
    if (
      await stat(socket)
        .then((s) => s.isSocket())
        .catch(() => false)
    )
      return {
        socket,
        close: async () => {
          child.kill();
          await done;
        },
      };
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  await done;
  throw Error("专用引擎转发超时");
}

export async function restTestGuests() {
  if (!provisioned) return;
  for (const name of ["yx-lab", "yx-recovery"])
    await lima("stop", name).catch(() => {});
}
