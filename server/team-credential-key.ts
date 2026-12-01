import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";

export function protectedKey(path: string, existing: boolean) {
  if (!existsSync(path) && !existing) {
    const temp = path+"."+randomUUID();
    writeFileSync(temp,randomBytes(32),{flag:"wx",mode:0o600});
    try { linkSync(temp,path); } catch(error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    finally { unlinkSync(temp); }
  }
  const key = readFileSync(path);
  if (key.length !== 32) throw Error("值守机密钥不可用");
  return key;
}
