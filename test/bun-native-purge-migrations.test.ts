/**
 * SPEC — DAL bun-native purge slice 2 (arch-dynamic-port-fabric lane, R.28).
 *
 * END-USER result codified: the migration system — the thing that runs at
 * EVERY service boot and gates provenance of every schema change — behaves
 * byte-identically while manifest.ts + engine.ts carry zero node: imports.
 * The critical invariant: every MANIFEST.json in the fleet was signed with
 * node-era tooling — a verification drift degrades EVERY service at boot.
 *
 * Layers: purity (RED→GREEN) + parity on a REAL fleet artifact + frozen
 * golden vectors captured from the pre-conversion implementation.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import {
  canonicalJson,
  loadKeyring,
  loadManifest,
  signManifest,
  verifyManifest,
  ManifestError,
} from "../src/migrations/manifest.js";

const SLICE2_FILES = ["src/migrations/manifest.ts", "src/migrations/engine.ts"];

describe("purity — slice-2 files carry zero node: value imports", () => {
  for (const f of SLICE2_FILES) {
    test(f, () => {
      const src = readFileSync(f, "utf8");
      const offender = src.match(/^\s*import\s[^\n]*from\s+["']node:[^"']+["']/m);
      expect(offender).toBeNull();
    });
  }
});

describe("parity — REAL fleet artifact (crm db-meta, signed era-node)", () => {
  const base = "../primebrick-us-v3/crm/db-meta";

  test("the committed MANIFEST.json verifies against the committed keyring", async () => {
    const manifest = await loadManifest(`${base}/MANIFEST.json`);
    expect(manifest).not.toBeNull();
    const keyring = await loadKeyring(`${base}/keys.json`);
    const key = await verifyManifest(manifest!, keyring, ["dev", "release"]);
    expect(key.key_id).toBe("dev-micha-3");
  });

  test("a corrupted signature still fails closed — security invariant preserved", async () => {
    const manifest = await loadManifest(`${base}/MANIFEST.json`);
    const keyring = await loadKeyring(`${base}/keys.json`);
    const sig = manifest!.signature; const flip = sig[10] === "A" ? "B" : "A"; const tampered = { ...manifest!, signature: sig.slice(0, 10) + flip + sig.slice(11) };
    await expect((async () => verifyManifest(tampered, keyring, ["dev", "release"]))()).rejects.toThrow();
  });

  test("trust filtering still excludes dev keys when only release is allowed", async () => {
    const manifest = await loadManifest(`${base}/MANIFEST.json`);
    const keyring = await loadKeyring(`${base}/keys.json`);
    await expect((async () => verifyManifest(manifest!, keyring, ["release"]))()).rejects.toThrow();
  });
});

describe("parity — frozen golden ed25519 vectors (captured pre-conversion)", () => {
  const privB64 = "MC4CAQAwBQYDK2VwBCIEIHkv+falEVDU5TtLExn3XqzXLBbulK1rwDH3sD6opm33";
  const pubB64 = "MCowBQYDK2VwAyEARczoD44kDMx2Ufhiq8jAbNiHBLZ8jBc1H6OAj0ENo0g=";
  const goldenSig = "bUpOd5Yx+hXHlzqr0Nncun5a8rzb4wv2xmbSoLenNudRUIkJCM5FjqrLmqoqsR94JTMhZMmtz+mG7W4RAd4GBA==";
  const body = {
    version: 1 as const,
    key_id: "golden-freeze",
    issued_at: "2026-01-01T00:00:00.000Z",
    patches: { alpha: "aaa", beta: "bbb" },
  };

  test("signManifest reproduces the era-node signature byte-for-byte", async () => {
    const signed = await signManifest(body, privB64);
    expect(signed.signature).toBe(goldenSig);
  });

  test("verifyManifest accepts the era-node signature", async () => {
    const keyring = [{ key_id: "golden-freeze", algo: "ed25519" as const, public_key: pubB64, trust: "dev" as const }];
    const key = await verifyManifest({ ...body, signature: goldenSig }, keyring, ["dev"]);
    expect(key.key_id).toBe("golden-freeze");
  });

  test("canonicalJson is stable — key order does not affect the signed bytes", () => {
    const a = canonicalJson({ z: 1, a: { y: 2, b: 3 } });
    const b = canonicalJson({ a: { b: 3, y: 2 }, z: 1 });
    expect(a).toBe(b);
  });
});
