import { randomBytes } from "node:crypto";
import { closeSync, openSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { readConfig } from "./config.ts";
import { teamDirectory, TeamMembers } from "./team-members.ts";

process.umask(0o077);
const base = resolve(process.env.OPS_STATE_DIR ?? ".local");
const config = readConfig(resolve(base, "integrations.json"));
const members = new TeamMembers(teamDirectory(base, config.accountId));
const [action, account, output] = process.argv.slice(2);
try {
  if (action === "disable" && account && !output) {
    members.disable(account, "本机管理员");
    console.log("成员已停用。");
  } else if ((action === "create" || action === "create-admin") && account && output) {
    const path = resolve(output);
    const password = randomBytes(21).toString("base64url");
    const fd = openSync(path, "wx", 0o600);
    try {
      writeFileSync(fd, "账号：" + account.trim().toLowerCase() + "\n密码：" + password + "\n");
      await members.provision({login:account,password}, "本机管理员", action === "create-admin");
    } catch (error) {
      unlinkSync(path);
      throw error;
    } finally {
      closeSync(fd);
    }
    console.log("个人登录信息已写入 " + path);
  } else {
    throw Error("请使用 create 或 create-admin <个人账号> <新的私有交付文件>，或 disable <账号>。");
  }
} finally {
  members.db.close();
}
