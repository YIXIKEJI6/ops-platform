export type JsonScalar = string | number | boolean;

export function validFieldPath(path: unknown): path is string[] {
  return Array.isArray(path) && path.length >= 1 && path.length <= 8 && path.every((key) =>
    typeof key === "string" && /^[\p{L}_][\p{L}\p{N}_-]{0,47}$/u.test(key) &&
    !["__proto__", "constructor", "prototype"].includes(key));
}

export function validScalar(value: unknown): value is JsonScalar {
  return typeof value === "boolean" || (typeof value === "string" && value.length <= 128) || Number.isFinite(value);
}

export function fieldAt(root: unknown, path: string[]) {
  let value = root;
  for (const key of path) {
    if (!value || typeof value !== "object" || Array.isArray(value) || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

export async function readSmallJson(response: Response): Promise<{value: unknown} | {issue: string}> {
  const reader = response.body?.getReader();
  if (!reader) return {issue: "响应为空"};
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 32768) return {issue: "响应超过 32 KiB"};
      chunks.push(value);
    }
  } finally { await reader.cancel(); }
  try {
    return {value: JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(Buffer.concat(chunks)))};
  } catch { return {issue: "响应未返回有效 JSON"}; }
}
