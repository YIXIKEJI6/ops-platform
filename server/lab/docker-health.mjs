import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { emptyWorkspace } from "../../src/domain/model.ts";
import { storeDockerServices } from "../docker-services.ts";
import { docker, guest } from "./vm.mjs";

const exec = promisify(execFile);
const sampler = fileURLToPath(
  new URL("../../scripts/sample_docker_host.py", import.meta.url),
);
// 在专用测试虚拟机内使用已有系统文件制作镜像，联调不需下载镜像。
const buildRoot = `
import os,re,subprocess,sys,tarfile
files={'/bin/sh','/bin/sleep'}
for binary in list(files):
    line=subprocess.check_output(['ldd',binary],universal_newlines=True)
    files.update(p for p in re.findall(r'(/[^\\s()]+)',line) if os.path.isfile(p))
with tarfile.open(sys.argv[1],'x',dereference=True) as archive:
    for path in sorted(files):
        archive.add(path,arcname=path.lstrip('/'),recursive=False)
`;
const readEngine = `
import json,runpy,socket,sys
sampler=runpy.run_path(sys.argv[1])
class LabDocker(sampler['LocalDocker']):
    def connect(self):
        self.sock=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
        self.sock.settimeout(5)
        self.sock.connect(sys.argv[2])
sampler['docker_read'].__globals__['LocalDocker']=LabDocker
print(json.dumps(sampler['docker_inventory']()))
`;

export async function verifyDockerHealth(socket, until) {
  const scope = "yx-health-" + randomUUID();
  const archive = "/tmp/" + scope + ".tar";
  const tag = scope + ":local";
  const project = {
    id: "lab",
    name: "隔离测试",
    owner: "验收员",
    personal: true,
  };
  const monitor = { instanceId: "i-lab", seconds: 30 };
  const config = {
    projects: [project],
    contacts: { 验收员: {} },
    keyMinutes: 5,
    urgentMinutes: 1,
    routes: [
      {
        project: project.id,
        target: "health-worker",
        rule: "容器服务健康",
        dockerHealth: {
          ...monitor,
          composeProject: scope,
          service: "worker",
          minRunning: 1,
          level: "关键",
        },
      },
    ],
  };
  const state = emptyWorkspace(Date.now());
  let createdImage = false,
    createdContainer = false;
  const collect = async () => {
    const { stdout } = await exec(
      "/usr/bin/python3",
      ["-B", "-c", readEngine, sampler, socket],
      { timeout: 12000 },
    );
    const receipt = JSON.parse(stdout);
    storeDockerServices(
      state,
      config,
      project,
      monitor,
      receipt,
      receipt.at,
      Date.now(),
    );
    return state.resources.find((r) => r.group === "项目服务");
  };
  try {
    await guest("yx-lab", "python3", "-c", buildRoot, archive);
    await docker("import", archive, tag);
    createdImage = true;
    await docker(
      "run",
      "-d",
      "--network=none",
      "--name",
      scope,
      "--label",
      "com.docker.compose.project=" + scope,
      "--label",
      "com.docker.compose.service=worker",
      "--health-cmd",
      "test -e /ready",
      "--health-interval",
      "1s",
      "--health-timeout",
      "1s",
      "--health-retries",
      "1",
      tag,
      "/bin/sleep",
      "180",
    );
    createdContainer = true;
    const failed = await until(
      async () => (await collect()).status === "异常" && state.incidents[0],
    );
    assert.equal(failed.notices.length, 1);
    assert.equal(failed.notices[0].channel, "企业微信");
    assert.match(failed.observations.at(-1).detail, /退出码 1/);
    const failedAt = failed.last;
    await docker("exec", scope, "/bin/sh", "-c", ": > /ready");
    await until(
      async () =>
        (await collect()).status === "正常" && failed.status === "已恢复",
    );
    assert.equal(state.incidents.length, 1);
    assert(failed.observations.at(-1).at > failedAt);
    assert.match(failed.observations.at(-1).detail, /退出码均为 0/);
    return "隔离容器实际自检退出码 1，工作台建立一个告警并排队一个企微通知。写入就绪标记后，同一容器完成新自检，退出码 0，原告警自动关闭。";
  } finally {
    if (createdContainer) await docker("rm", "-f", scope);
    if (createdImage) await docker("image", "rm", tag);
    await guest("yx-lab", "rm", "-f", archive);
  }
}
