/**
 * path-lite — pure string path manipulation, zero-dependency edition for
 * dal-pg (arch-dynamic-port-fabric R.29: the node:path purge, option A
 * bun-native). Ported byte-for-byte from sdk src/path/path-utils.ts — the
 * proven implementation — reduced to the operations dal actually uses.
 * dal-pg is a leaf dependency and cannot import the sdk, so the port is
 * deliberate duplication, the same trade-off as every zero-dep primitive.
 *
 * Forward-slash canonical: Bun.file/Bun.write/Bun.Glob accept forward
 * slashes on every platform including Windows, so these helpers NEVER
 * emit backslashes.
 */

export function isAbsolutePath(p: string): boolean {
  return p.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

/** Normalize slashes + collapse "." / ".." segments. Never emits trailing slash (except root). */
export function normalizePath(p: string): string {
  const s = p.replace(/\\/g, "/");
  const abs = isAbsolutePath(s);
  let prefix = "";
  let rest = s;
  const drive = s.match(/^([a-zA-Z]:)\//);
  if (drive) {
    prefix = `${drive[1]}/`;
    rest = s.slice(3);
  } else if (s.startsWith("//")) {
    prefix = "//";
    rest = s.slice(2);
  } else if (s.startsWith("/")) {
    prefix = "/";
    rest = s.slice(1);
  }
  const out: string[] = [];
  for (const part of rest.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length > 0 && out[out.length - 1] !== "..") out.pop();
      else if (!abs) out.push("..");
      continue;
    }
    out.push(part);
  }
  const joined = out.join("/");
  const result = prefix + joined;
  if (result === "" && abs) return prefix === "" ? "/" : prefix.replace(/\/+$/, "") || "/";
  return result === "" ? "." : result.replace(/\/+$/, "") || "/";
}

export function joinPath(...parts: string[]): string {
  const nonempty = parts.filter((x) => x !== "");
  if (nonempty.length === 0) return ".";
  return normalizePath(nonempty.join("/"));
}

export function resolvePath(...parts: string[]): string {
  let acc = "";
  for (let i = parts.length - 1; i >= 0; i--) {
    acc = acc === "" ? parts[i] : `${parts[i]}/${acc}`;
    if (isAbsolutePath(parts[i])) return normalizePath(acc);
  }
  const cwd = (typeof process !== "undefined" ? process.cwd() : "/").replace(/\\/g, "/");
  return normalizePath(`${cwd}/${acc}`);
}

export function dirnamePath(p: string): string {
  const n = normalizePath(p);
  const idx = n.lastIndexOf("/");
  if (idx < 0) return ".";
  if (idx === 0) return "/";
  return n.slice(0, idx);
}
