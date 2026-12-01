// 隔离执行器的固定本机程序。屏障由联调进程释放，控制撤权精确落在备份的两个阶段之间。
import {
  access,
  copyFile,
  open,
  readFile,
  writeFile,
  rename,
  stat,
} from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const [dir, resource, phase] = process.argv.slice(2);
const bytes = [];
for await (const chunk of process.stdin) bytes.push(chunk);
const request = JSON.parse(Buffer.concat(bytes).toString());
if (request.project !== "lab" || request.resource !== resource) process.exit(2);
const file = (suffix) => join(dir, resource + "." + suffix);
if (phase === "inspect") {
  const pointAt = await stat(file("backup")).then(
    (s) => Math.floor(s.mtimeMs),
    (error) => { if (error.code === "ENOENT") return 0; throw error; },
  );
  console.log(
    JSON.stringify({ complete: true, affectedProjects: ["lab"], pointAt, faultAt: 0 }),
  );
} else if (phase === "prepare") {
  await copyFile(file("source"), file("partial"));
  await writeFile(
    file("began-" + process.pid),
    JSON.stringify({ pid: process.pid, id: request.attemptId }),
  );
  await rename(file("began-" + process.pid), file("began"));
  const end = Date.now() + 15000;
  while (
    !(await access(file("release")).then(
      () => true,
      () => false,
    ))
  ) {
    if (Date.now() >= end) throw Error("隔离屏障等待超时");
    await delay(25);
  }
  const handle = await open(file("partial"), "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  await writeFile(file("checkpoint"), request.attemptId);
  console.log("{}");
} else if (phase === "publish") {
  if ((await readFile(file("checkpoint"), "utf8")) !== request.attemptId)
    process.exit(3);
  await rename(file("partial"), file("backup"));
  console.log("{}");
} else process.exit(4);
