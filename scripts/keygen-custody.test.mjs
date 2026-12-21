/**
 * keygen-custody.test.mjs — R.46 end-user contract: after keygen the private
 * key EXISTS as a file in the canonical home without any human gesture, and
 * sign discovers it without --key. The print-once-and-hope trap is closed.
 *
 * Uses a throwaway key-id + throwaway db-meta so real provenance is untouched.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";

const CLI = join(import.meta.dirname, "..", "dist", "cli", "primebrick-db.js");
const TEST_KEY_ID = "custody-spec-throwaway";
const KEY_HOME = join(homedir(), ".primebrick", "keys");
const KEY_FILE = join(KEY_HOME, TEST_KEY_ID + ".ed25519.pkcs8.b64");
const work = mkdtempSync(join(tmpdir(), "keygen-custody-"));

after(() => {
  rmSync(work, { recursive: true, force: true });
  rmSync(KEY_FILE, { force: true });
});

function run(args) {
  return execSync(`bun "${CLI}" ${args}`, { encoding: "utf8", timeout: 30000 });
}

test("keygen writes the private key file into the canonical home by construction", () => {
  rmSync(KEY_FILE, { force: true });
  const dbMeta = join(work, "db-meta");
  mkdirSync(join(dbMeta, "patches"), { recursive: true });
  writeFileSync(join(dbMeta, "keys.json"), "[]\n");
  const out = run(`keygen --key-id ${TEST_KEY_ID} --trust dev --out "${dbMeta}"`);
  assert.ok(existsSync(KEY_FILE), `the private key must exist at ${KEY_FILE} without any human copy gesture`);
  const body = readFileSync(KEY_FILE, "utf8").trim();
  assert.match(body, /^MC4CAQAwBQYDK2VwBCIEI/, "the file must carry the ed25519 pkcs8 base64 key");
  assert.equal(out.includes("private key printed ONCE"), false, "the print-once-and-hope wording must be gone — custody no longer depends on the console");
});

test("sign auto-discovers the canonical-home key without --key", () => {
  const dbMeta = join(work, "db-meta");
  writeFileSync(join(dbMeta, "patches", "0001_probe.sql"), "select 1;\n");
  const out = run(`sign --db-meta "${dbMeta}" --key-id ${TEST_KEY_ID}`);
  assert.match(out, /signed|re-signed/, `sign must succeed using the discovered key — got: ${out}`);
  const manifest = JSON.parse(readFileSync(join(dbMeta, "MANIFEST.json"), "utf8"));
  assert.equal(manifest.key_id, TEST_KEY_ID);
  assert.ok(manifest.signature, "manifest must carry a signature");
});
