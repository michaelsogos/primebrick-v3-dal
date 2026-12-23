/**
 * SPEC — DAL bun-native purge slice 3 (arch-dynamic-port-fabric lane, R.29).
 *
 * END-USER result codified: the primebrick-db CLI — the tool operators use to
 * compare/sign/apply schema patches — behaves identically while cli +
 * annotation-extract (+ the new shared path module) carry zero node: imports.
 *
 * Layers: purity (RED→GREEN) + path known-answer vectors + keygen format
 * parity (ed25519 DER shapes are fixed-size by RFC — a format drift is
 * measurable without freezing randomness).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { normalizePath, joinPath, resolvePath, dirnamePath, isAbsolutePath } from "../src/path/path-lite.js";
import { signManifest, verifyManifest } from "../src/migrations/manifest.js";

const SLICE3_FILES = [
  "src/cli/primebrick-db.ts",
  "src/meta/entity-annotation-extract.ts",
  "src/path/path-lite.ts",
];

describe("purity — slice-3 files carry zero node: value imports", () => {
  for (const f of SLICE3_FILES) {
    test(f, () => {
      const src = readFileSync(f, "utf8");
      const offender = src.match(/^\s*import\s[^\n]*from\s+["']node:[^"']+["']/m);
      expect(offender).toBeNull();
    });
  }
});

describe("parity — path primitives known-answer vectors (forward-slash canonical)", () => {
  test("normalizePath collapses dot segments and slashes", () => {
    expect(normalizePath("a/b/../c")).toBe("a/c");
    expect(normalizePath("a//b/./c")).toBe("a/b/c");
    expect(normalizePath("D:\\git\\primebrick\\x")).toBe("D:/git/primebrick/x");
    expect(normalizePath("/a/b/")).toBe("/a/b");
  });
  test("isAbsolutePath covers posix, drive-letter and UNC", () => {
    expect(isAbsolutePath("/x")).toBe(true);
    expect(isAbsolutePath("D:/x")).toBe(true);
    expect(isAbsolutePath("D:\\x")).toBe(true);
    expect(isAbsolutePath("relative/x")).toBe(false);
  });
  test("joinPath never emits backslashes", () => {
    expect(joinPath("db-meta", "patches")).toBe("db-meta/patches");
    expect(joinPath("a", "b", "..", "c")).toBe("a/c");
  });
  test("dirnamePath semantics match node for the shapes in use", () => {
    expect(dirnamePath("db-meta/patches")).toBe("db-meta");
    expect(dirnamePath("/a/b/c.sql")).toBe("/a/b");
    expect(dirnamePath("bare")).toBe(".");
  });
  test("resolvePath absolutizes against cwd", () => {
    const r = resolvePath("db-meta");
    expect(isAbsolutePath(r)).toBe(true);
    expect(r.endsWith("/db-meta")).toBe(true);
    expect(r).not.toContain("\\");
  });
});

describe("parity — keygen ed25519 DER shapes are fixed-size by construction", () => {
  test("pkcs8 private key decodes to 48 bytes, spki public to 44", async () => {
    // RFC 8410 fixed DER layouts for ed25519: the sizes are structural —
    // a wrong export format (e.g. raw vs pkcs8) is a measurable size drift.
    const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const pkcs8 = await crypto.subtle.exportKey("pkcs8", kp.privateKey);
    const spki = await crypto.subtle.exportKey("spki", kp.publicKey);
    expect(new Uint8Array(pkcs8).byteLength).toBe(48);
    expect(new Uint8Array(spki).byteLength).toBe(44);
  });

  test("a keypair generated via Web Crypto signs manifests that verify — end-to-end format contract", async () => {
    const kp = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
    const privB64 = Buffer.from(await crypto.subtle.exportKey("pkcs8", kp.privateKey)).toString("base64");
    const pubB64 = Buffer.from(await crypto.subtle.exportKey("spki", kp.publicKey)).toString("base64");
    const body = { version: 1 as const, key_id: "kg", issued_at: new Date().toISOString(), patches: { a: "x" } };
    const signed = await signManifest(body, privB64);
    const key = await verifyManifest(signed, [{ key_id: "kg", algo: "ed25519", public_key: pubB64, trust: "dev" }], ["dev"]);
    expect(key.key_id).toBe("kg");
  });
});
