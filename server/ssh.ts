import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isAbsolute } from "node:path";
import type { LiveConfig } from "./config.ts";
import type { openStore } from "./db.ts";
import { audit, Problem } from "./rules.ts";
import { demand } from "./access.ts";
import { withLocalTask } from "./local-task.ts";
const exec = promisify(execFile);
export type SshHost = {
  project: string;
  target: string;
  host: string;
  port: number;
  user: string;
  identityFile: string;
  knownHostsFile: string;
};
export const validSsh = (h: SshHost, c: LiveConfig) =>
  c.projects.some((p) => p.id === h.project) &&
  /^[a-zA-Z0-9_.-]{1,80}$/.test(h.target) &&
  /^[a-zA-Z0-9][a-zA-Z0-9.:-]{0,250}$/.test(h.host) &&
  /^[a-z_][a-z0-9_-]{0,31}$/.test(h.user) &&
  Number.isInteger(h.port) &&
  h.port > 0 &&
  h.port <= 65535 &&
  isAbsolute(h.identityFile) &&
  isAbsolute(h.knownHostsFile);
export async function checkHost(
  store: ReturnType<typeof openStore>,
  c: LiveConfig,
  project: string,
  target: string,
) {
  const source = demand(store.load("live"), c, project, target, "host");
  const h = c.ssh?.find((h) => h.project === project && h.target === target);
  if (!h) throw new Problem("未登记的 SSH 对象。", 404);
  return withLocalTask(
    store,
    c,
    project,
    target,
    "host",
    "SSH 主机核查",
    async (ctl) => {
      const sid = ctl.id;
      store.change("live", (s) =>
        audit(
          s,
          project,
          "开始 SSH 主机核查",
          sid,
          c.operator,
          target + " · uname -s",
          source,
        ),
      );
      let result = "SSH 连接或远端核查未完成",
        good = false;
      try {
        const call = exec(
          "/usr/bin/ssh",
          [
            "-F",
            "/dev/null",
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "IdentitiesOnly=yes",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "ConnectTimeout=5",
            "-o",
            "ClearAllForwardings=yes",
            "-o",
            "ForwardAgent=no",
            "-o",
            "UserKnownHostsFile=" + h.knownHostsFile,
            "-i",
            h.identityFile,
            "-p",
            String(h.port),
            h.user + "@" + h.host,
            "uname",
            "-s",
          ],
          { timeout: 9000, maxBuffer: 8192 },
        );
        const interrupt = () => {
          call.child.kill("SIGTERM");
        };
        ctl.signal.addEventListener("abort", interrupt, { once: true });
        const response = await call.finally(() =>
          ctl.signal.removeEventListener("abort", interrupt),
        );
        const os = response.stdout.trim();
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(os)) throw Error();
        good = true;
        result = "已验证远端系统 " + os;
      } catch (err) {
        if (
          ctl.signal.aborted &&
          (err as { signal?: string }).signal === "SIGTERM"
        )
          throw ctl.signal.reason;
        /* 不将凭据路径或原始连接日志写入审计 */
      }
      store.change("live", (s) => {
        ctl.check(s);
        audit(
          s,
          project,
          "结束 SSH 主机核查",
          sid,
          c.operator,
          target + " · " + result,
          source,
        );
        const r = s.resources.find(
          (r) => r.id === "ssh/" + project + "/" + target,
        );
        if (r) {
          r.status = good ? "核查通过" : "核查失败";
          r.tone = good ? "good" : "warn";
          r.time = Date.now();
          r.fields = [
            ["核查命令", "uname -s"],
            ["结果", result],
            ["最近会话", sid],
          ];
        }
      });
      if (!good) throw new Problem(result, 502);
      return result;
    },
  );
}
