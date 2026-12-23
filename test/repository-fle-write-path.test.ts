import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { randomBytes, createHash } from "node:crypto";
import type { Pool } from "pg";
import { Repository } from "../src/index.js";
import { REPO_INTERNAL } from "../src/repository/repository.js";
import type { FieldKeyCustodyPort } from "../src/index.js";
import { openFieldValue } from "../src/index.js";
import { FleTestEntity } from "./entities/fle-test-entity.js";
import { getTestPool, closeTestPool } from "./helpers/setup.js";

/**
 * FLE write-path integration — piece 4 physics against real PG:
 * split pre-INSERT, ext ciphertext, key row, audit ciphertext, clone reseal.
 * The custody port is a deterministic fake — deterministic DEK per subject,
 * recording every resolution; the wrapped store is the real crypto_keys
 * table so the atomicity assertions exercise the true tx topology.
 */

const DDL = `
CREATE TABLE IF NOT EXISTS dal_test_fle (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  uuid        uuid NOT NULL DEFAULT uuidv7(),
  name        varchar(255) NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  created_by  text NOT NULL DEFAULT '',
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text NOT NULL DEFAULT '',
  version     integer NOT NULL DEFAULT 1,
  deleted_at  timestamptz,
  deleted_by  text,
  cloned_from uuid,
  anonymized_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS dal_test_fle_uuid_idx ON dal_test_fle (uuid);
CREATE TABLE IF NOT EXISTS dal_test_fle_pii (
  entity_uuid uuid PRIMARY KEY,
  secret_email text,
  secret_note text
);
`;

// crypto_keys lives per-schema — the fixture entity rides the PUBLIC schema
// (no tableSchema override), so the store table is public.crypto_keys.
const KEYS_DDL = `
CREATE TABLE IF NOT EXISTS public.crypto_keys (
  subject_id text PRIMARY KEY,
  wrapped_dek text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  destroyed_at timestamptz
);
`;

function fakeCustody(): FieldKeyCustodyPort & { calls: Array<{ schema: string; subject: string }>; deks: Map<string, Buffer> } {
  const calls: Array<{ schema: string; subject: string }> = [];
  const deks = new Map<string, Buffer>();
  return {
    calls,
    deks,
    async resolveDek({ schema, subject, execute }) {
      calls.push({ schema, subject });
      const existing = deks.get(subject);
      if (existing) return existing;
      const dek = createHash("sha256").update(`dek-${subject}`).digest();
      deks.set(subject, dek);
      await execute(
        `INSERT INTO public.crypto_keys (subject_id, wrapped_dek) VALUES ($1, $2) ON CONFLICT (subject_id) DO NOTHING`,
        [subject, `wrapped:v1:1:fake-${subject.slice(0, 8)}`],
      );
      return dek;
    },
  };
}

describe("Repository — FLE write-path custody physics (FleTestEntity)", () => {
  let pool: Pool;
  let custody: ReturnType<typeof fakeCustody>;
  let repo: Repository;

  beforeAll(async () => {
    pool = getTestPool();
    await pool.query(DDL);
    await pool.query(KEYS_DDL);
    custody = fakeCustody();
    repo = new Repository(pool, REPO_INTERNAL, 1800000, custody);
  });

  afterAll(async () => {
    await closeTestPool();
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE dal_test_fle, dal_test_fle_pii, public.crypto_keys RESTART IDENTITY CASCADE");
    custody.calls.length = 0;
    custody.deks.clear();
  });

  it("add: base INSERT carries no secured columns; ext row sealed + key row atomically", async () => {
    const inserted = await repo.add(
      FleTestEntity,
      { name: "mario", secret_email: "mario@example.test", secret_note: "nota segreta" },
      { actor: "tester" },
    );
    expect(inserted.uuid).toBeTruthy();
    // the returned row never carries secured values (base truth only)
    expect((inserted as Record<string, unknown>).secret_email).toBeUndefined();

    const uuid = inserted.uuid as string;
    const ext = await pool.query("SELECT secret_email, secret_note FROM dal_test_fle_pii WHERE entity_uuid = $1", [uuid]);
    expect(ext.rowCount).toBe(1);
    const encEmail = ext.rows[0].secret_email as string;
    expect(encEmail).toMatch(/^enc:v1:/);
    expect(encEmail).not.toContain("mario@example.test");

    const keys = await pool.query("SELECT wrapped_dek FROM public.crypto_keys WHERE subject_id = $1", [uuid]);
    expect(keys.rowCount).toBe(1);
    expect(keys.rows[0].wrapped_dek).toMatch(/^wrapped:v1:/);

    // roundtrip: the deterministic DEK opens the ciphertext back
    const dek = custody.deks.get(uuid)!;
    expect(openFieldValue(dek, encEmail)).toBe("mario@example.test");

    // plaintext nowhere in the base row
    const base = await pool.query("SELECT * FROM dal_test_fle WHERE uuid = $1", [uuid]);
    expect(JSON.stringify(base.rows[0], (_k, v) => typeof v === "bigint" ? String(v) : v)).not.toContain("mario@example.test");
  });

  it("add: absent custody port fails closed — never a plaintext fallback", async () => {
    const bareRepo = new Repository(pool, REPO_INTERNAL);
    await expect(
      bareRepo.add(FleTestEntity, { name: "x", secret_email: "x@test" }, { actor: "tester" }),
    ).rejects.toThrow(/custody/i);
    const n = await pool.query("SELECT count(*)::int AS n FROM dal_test_fle");
    expect(n.rows[0].n).toBe(0);
  });

  it("update: re-seals with the SAME key, fresh ciphertext, ext upsert", async () => {
    const inserted = await repo.add(
      FleTestEntity,
      { name: "luigi", secret_email: "luigi@example.test" },
      { actor: "tester" },
    );
    const uuid = inserted.uuid as string;
    const before = await pool.query("SELECT secret_email FROM dal_test_fle_pii WHERE entity_uuid = $1", [uuid]);
    custody.calls.length = 0;

    await repo.update(
      FleTestEntity,
      { uuid, version: inserted.version, secret_email: "luigi2@example.test" },
      { actor: "tester" },
    );

    const after = await pool.query("SELECT secret_email FROM dal_test_fle_pii WHERE entity_uuid = $1", [uuid]);
    expect(after.rows[0].secret_email).not.toBe(before.rows[0].secret_email);
    // same key: no new key row, dek map unchanged
    const keys = await pool.query("SELECT count(*)::int AS n FROM public.crypto_keys WHERE subject_id = $1", [uuid]);
    expect(keys.rows[0].n).toBe(1);
    const dek = custody.deks.get(uuid)!;
    expect(openFieldValue(dek, after.rows[0].secret_email)).toBe("luigi2@example.test");
  });

  it("update: secured write without uuid identity fails codified", async () => {
    await expect(
      repo.update(FleTestEntity, { secret_email: "no-uuid@test" }, { actor: "tester" }),
    ).rejects.toThrow(/uuid/);
  });

  it("clone: re-seals under a NEW key — never a ciphertext copy", async () => {
    const inserted = await repo.add(
      FleTestEntity,
      { name: "source", secret_email: "source@example.test", secret_note: "clone me" },
      { actor: "tester" },
    );
    const sourceUuid = inserted.uuid as string;
    const srcExt = await pool.query("SELECT secret_email FROM dal_test_fle_pii WHERE entity_uuid = $1", [sourceUuid]);

    const clone = await repo.clone(FleTestEntity, sourceUuid, { actor: "tester" });
    const cloneUuid = clone.uuid as string;
    expect(cloneUuid).not.toBe(sourceUuid);

    const cloneExt = await pool.query("SELECT secret_email, secret_note FROM dal_test_fle_pii WHERE entity_uuid = $1", [cloneUuid]);
    expect(cloneExt.rowCount).toBe(1);
    // fresh ciphertext — never a copy
    expect(cloneExt.rows[0].secret_email).not.toBe(srcExt.rows[0].secret_email);
    // own key row
    const keys = await pool.query("SELECT count(*)::int AS n FROM public.crypto_keys WHERE subject_id = $1", [cloneUuid]);
    expect(keys.rows[0].n).toBe(1);
    // plaintext fidelity through the reseal
    const dek = custody.deks.get(cloneUuid)!;
    expect(openFieldValue(dek, cloneExt.rows[0].secret_email)).toBe("source@example.test");
    expect(openFieldValue(dek, cloneExt.rows[0].secret_note)).toBe("clone me");
  });

  it("add: null secured value persists NULL in ext — clear state, not sealed-null", async () => {
    const inserted = await repo.add(
      FleTestEntity,
      { name: "nullable", secret_email: null },
      { actor: "tester" },
    );
    const ext = await pool.query("SELECT secret_email, secret_note FROM dal_test_fle_pii WHERE entity_uuid = $1", [inserted.uuid as string]);
    expect(ext.rowCount).toBe(1);
    expect(ext.rows[0].secret_email).toBeNull();
  });
});

describe("Repository — FLE bulk write-path (addMany/updateMany)", () => {
  let pool: Pool;
  let custody: ReturnType<typeof fakeCustody>;
  let repo: Repository;

  beforeAll(async () => {
    pool = getTestPool();
    custody = fakeCustody();
    repo = new Repository(pool, REPO_INTERNAL, 1800000, custody);
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE dal_test_fle, dal_test_fle_pii, public.crypto_keys RESTART IDENTITY CASCADE");
    custody.calls.length = 0;
    custody.deks.clear();
  });

  it("addMany: every row sealed per-subject, ext rows written, base never carries secured", async () => {
    const result = await repo.addMany(
      FleTestEntity,
      [
        { name: "bulk1", secret_email: "b1@example.test" },
        { name: "bulk2", secret_email: "b2@example.test" },
        { name: "bulk3", secret_email: "b3@example.test" },
      ],
      { actor: "tester" },
    );
    expect(result.affected).toBe(3);
    const ext = await pool.query("SELECT entity_uuid, secret_email FROM dal_test_fle_pii ORDER BY entity_uuid");
    expect(ext.rowCount).toBe(3);
    for (const row of ext.rows) {
      expect(row.secret_email).toMatch(/^enc:v1:/);
      expect(row.secret_email).not.toContain("@example.test");
    }
    const keys = await pool.query("SELECT count(*)::int AS n FROM public.crypto_keys");
    expect(keys.rows[0].n).toBe(3);
    // roundtrip fidelity per subject
    const opened = ext.rows.map((r) => openFieldValue(custody.deks.get(r.entity_uuid)!, r.secret_email)).sort();
    expect(opened).toEqual(["b1@example.test", "b2@example.test", "b3@example.test"]);
  });

  it("addMany: atomicity — one failing row rolls back base AND ext AND keys", async () => {
    await expect(
      repo.addMany(
        FleTestEntity,
        [
          { name: "ok-row", secret_email: "ok@example.test" },
          { name: null as never, secret_email: "bad@example.test" }, // name NOT NULL violation
        ],
        { actor: "tester" },
      ),
    ).rejects.toThrow();
    const base = await pool.query("SELECT count(*)::int AS n FROM dal_test_fle");
    const ext = await pool.query("SELECT count(*)::int AS n FROM dal_test_fle_pii");
    const keys = await pool.query("SELECT count(*)::int AS n FROM public.crypto_keys");
    expect(base.rows[0].n).toBe(0);
    expect(ext.rows[0].n).toBe(0);
    expect(keys.rows[0].n).toBe(0);
  });

  it("updateMany: re-seals same-key per row; missing uuid on secured write fails codified", async () => {
    await repo.addMany(
      FleTestEntity,
      [{ name: "um1", secret_email: "um1@example.test" }],
      { actor: "tester" },
    );
    const extBefore = await pool.query("SELECT entity_uuid, secret_email FROM dal_test_fle_pii");
    const uuid = extBefore.rows[0].entity_uuid as string;
    const before = extBefore.rows[0].secret_email as string;
    const baseRow = await pool.query("SELECT version FROM dal_test_fle WHERE uuid = $1", [uuid]);

    await repo.updateMany(
      FleTestEntity,
      [{ uuid, version: baseRow.rows[0].version, secret_email: "um1-changed@example.test" } as never],
      { actor: "tester" },
    );
    const after = await pool.query("SELECT secret_email FROM dal_test_fle_pii WHERE entity_uuid = $1", [uuid]);
    expect(after.rows[0].secret_email).not.toBe(before);
    expect(openFieldValue(custody.deks.get(uuid)!, after.rows[0].secret_email)).toBe("um1-changed@example.test");
    // same key — no new key row
    const keys = await pool.query("SELECT count(*)::int AS n FROM public.crypto_keys WHERE subject_id = $1", [uuid]);
    expect(keys.rows[0].n).toBe(1);

    // missing uuid — codified failure, never silent skip
    await expect(
      repo.updateMany(
        FleTestEntity,
        [{ secret_email: "no-uuid@example.test" } as never],
        { actor: "tester" },
      ),
    ).rejects.toThrow(/uuid/);
  });
});
