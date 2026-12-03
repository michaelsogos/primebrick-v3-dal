import "reflect-metadata";
import "dotenv/config";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeTestPool, getTestPool } from "./helpers/setup.js";
import { Dal } from "../src/dal/dal.js";
import {
  Entity,
  Column,
  Key,
  Unique,
  AuditableField,
  AuditableFieldType,
  DeletableField,
  DeletableFieldType,
  ReasonOf,
  type UUID,
  type EntityService,
} from "../src/index.js";

/**
 * reason-mandate-enforcement — the entity-service write-path evaluation
 * contract (TIC-22/TIC-23):
 *
 *   - the hook evaluates the DESTINATION STATE of the watched field —
 *     never the op type; delete and restore are the same machine;
 *   - ask verdict: a missing reason is a coded validation error, zero
 *     writes; a foreign reason (outside the matched active vocabulary)
 *     is rejected the same way;
 *   - a valid reason lands verbatim in the same write;
 *   - fixed verdict: silent enrichment — the server writes the fixed
 *     reason itself, no input needed;
 *   - none verdict (restore falling into the implicit null default):
 *     the transition nulls the reason column — the column reflects the
 *     current state, the audit preserves the history.
 */

@Entity("dal_test_mandate")
class MandateRow {
  @Key()
  id!: bigint;

  @Unique()
  uuid!: UUID;

  @Column({ pgType: "varchar", length: 100 })
  code!: string;

  @AuditableField(AuditableFieldType.CREATED_AT)
  created_at!: Date;

  @AuditableField(AuditableFieldType.CREATED_BY)
  created_by!: string;

  @AuditableField(AuditableFieldType.UPDATED_AT)
  updated_at!: Date;

  @AuditableField(AuditableFieldType.UPDATED_BY)
  updated_by!: string;

  @AuditableField(AuditableFieldType.VERSION)
  version!: bigint;

  @DeletableField(DeletableFieldType.DELETED_AT)
  deleted_at?: Date;

  @DeletableField(DeletableFieldType.DELETED_BY)
  deleted_by?: string;

  @ReasonOf("deleted_at")
  @Column({ pgType: "varchar", length: 100, nullable: true })
  deleted_at_reason?: string;
}

const DDL = `
  CREATE TABLE IF NOT EXISTS dal_test_mandate (
    id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    uuid              uuid NOT NULL DEFAULT uuidv7(),
    code              varchar(100) NOT NULL,
    deleted_at        timestamptz,
    deleted_by        text,
    deleted_at_reason varchar(100),
    created_at        timestamptz NOT NULL DEFAULT now(),
    created_by        text NOT NULL DEFAULT '',
    updated_at        timestamptz NOT NULL DEFAULT now(),
    updated_by        text NOT NULL DEFAULT '',
    version           integer NOT NULL DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS dal_test_mandate_deleted_at_reasons (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    uuid       uuid NOT NULL DEFAULT uuidv7(),
    code       varchar(50) NOT NULL,
    sort       int4 NOT NULL DEFAULT 0,
    label_key  varchar(100) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    created_by text NOT NULL DEFAULT '',
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by text NOT NULL DEFAULT '',
    version    integer NOT NULL DEFAULT 1,
    deleted_at timestamptz,
    deleted_by text
  );
  CREATE TABLE IF NOT EXISTS dal_test_mandate_deleted_at_reason_graphs (
    id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    uuid       uuid NOT NULL DEFAULT uuidv7(),
    code       varchar(50) NOT NULL,
    sort       int4 NOT NULL DEFAULT 0,
    condition  jsonb,
    value      jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    created_by text NOT NULL DEFAULT '',
    updated_at timestamptz NOT NULL DEFAULT now(),
    updated_by text NOT NULL DEFAULT '',
    version    integer NOT NULL DEFAULT 1,
    deleted_at timestamptz,
    deleted_by text
  )
`;

async function insertRow(code: string): Promise<{ uuid: string; version: bigint }> {
  const db = getTestPool();
  const res = await db.query(
    `INSERT INTO dal_test_mandate (code, created_by, updated_by) VALUES ($1, 'test', 'test') RETURNING uuid, version`,
    [code],
  );
  return { uuid: res.rows[0].uuid as string, version: BigInt(res.rows[0].version) };
}

async function seedGraphAskAll(): Promise<void> {
  const db = getTestPool();
  await db.query("TRUNCATE dal_test_mandate_deleted_at_reason_graphs");
  await db.query(
    `INSERT INTO dal_test_mandate_deleted_at_reason_graphs (code, sort, condition, value, created_by, updated_by)
     VALUES ('delete-branch', 1, $1, $2, 'test', 'test')`,
    [JSON.stringify({ field: "deleted_at", op: "IS NOT NULL" }), JSON.stringify({ kind: "all" })],
  );
}

async function seedVocab(): Promise<void> {
  const db = getTestPool();
  await db.query("TRUNCATE dal_test_mandate_deleted_at_reasons");
  await db.query(
    `INSERT INTO dal_test_mandate_deleted_at_reasons (code, sort, label_key, created_by, updated_by) VALUES
     ('duplicate', 1, 'test.reasons.duplicate', 'test', 'test'),
     ('merged', 2, 'test.reasons.merged', 'test', 'test')`,
  );
}

describe("reason-mandate-enforcement — the write path evaluates the destination", () => {
  let dal: Dal;
  let svc: EntityService<MandateRow & Record<string, unknown>>;

  beforeAll(async () => {
    const db = getTestPool();
    await db.query(DDL);
    dal = new Dal({
      connectionString: process.env.DATABASE_URL!,
      schemas: ["public"],
      max: 5,
      applicationName: "dal-test-reason-mandate",
    });
    svc = dal.entityService({
      entity: MandateRow as never,
      actor: () => "test-actor",
      list: { meta: { columns: [{ key: "code", label_key: "x", type: "text" }] } as never },
    });
    await db.query("TRUNCATE dal_test_mandate");
    await seedVocab();
    await seedGraphAskAll();
  });

  afterAll(async () => {
    await dal.close();
    await closeTestPool();
  });

  it("ask verdict: a reasonless delete is a coded validation error — zero writes", async () => {
    const row = await insertRow("mandate-missing");
    await expect(svc.delete(row.uuid, row.version)).rejects.toThrow(/reason|VALIDATION/i);

    const db = getTestPool();
    const check = await db.query("SELECT deleted_at FROM dal_test_mandate WHERE uuid = $1", [row.uuid]);
    expect(check.rows[0].deleted_at, "a rejected write never lands").toBeNull();
  });

  it("ask verdict: a foreign reason — outside the matched active vocabulary — is rejected", async () => {
    const row = await insertRow("mandate-foreign");
    await expect(
      svc.delete(row.uuid, row.version, { deleted_at: "invented.not.in.the.vocabulary" }),
    ).rejects.toThrow(/reason|VALIDATION|foreign/i);

    const db = getTestPool();
    const check = await db.query("SELECT deleted_at FROM dal_test_mandate WHERE uuid = $1", [row.uuid]);
    expect(check.rows[0].deleted_at).toBeNull();
  });

  it("ask verdict: a valid reason lands verbatim in the same write", async () => {
    const row = await insertRow("mandate-valid");
    await svc.delete(row.uuid, row.version, { deleted_at: "test.reasons.duplicate" });

    const db = getTestPool();
    const check = await db.query("SELECT deleted_at, deleted_at_reason FROM dal_test_mandate WHERE uuid = $1", [
      row.uuid,
    ]);
    expect(check.rows[0].deleted_at).not.toBeNull();
    expect(check.rows[0].deleted_at_reason).toBe("test.reasons.duplicate");
  });

  it("none verdict on restore: the transition nulls the reason column — the column reflects the current state", async () => {
    const row = await insertRow("mandate-restore-nulls");
    await svc.delete(row.uuid, row.version, { deleted_at: "test.reasons.merged" });
    const mid = await getTestPool().query("SELECT version FROM dal_test_mandate WHERE uuid = $1", [row.uuid]);

    // Restore: destination NULL matches NO graph row — the implicit null
    // default governs, verdict none. No reason asked, and the deletion's
    // reason clears: the column reflects the CURRENT state.
    await svc.restore(row.uuid, BigInt(mid.rows[0].version));

    const db = getTestPool();
    const check = await db.query("SELECT deleted_at, deleted_at_reason FROM dal_test_mandate WHERE uuid = $1", [
      row.uuid,
    ]);
    expect(check.rows[0].deleted_at, "the restore landed").toBeNull();
    expect(
      check.rows[0].deleted_at_reason,
      "the reason column reflects the current state — a live row carries no deletion reason",
    ).toBeNull();
  });

  it("fixed verdict: silent enrichment — the server writes the fixed reason, no input needed", async () => {
    const db = getTestPool();
    // Repoint the graph: the delete branch fixes the duplicate reason.
    const vocabRow = await db.query(
      "SELECT uuid FROM dal_test_mandate_deleted_at_reasons WHERE code = 'duplicate'",
    );
    await db.query("UPDATE dal_test_mandate_deleted_at_reason_graphs SET value = $1", [
      JSON.stringify({ kind: "fixed", reason: vocabRow.rows[0].uuid }),
    ]);

    const row = await insertRow("mandate-fixed");
    await svc.delete(row.uuid, row.version);

    const check = await db.query("SELECT deleted_at_reason FROM dal_test_mandate WHERE uuid = $1", [row.uuid]);
    expect(
      check.rows[0].deleted_at_reason,
      "silent enrichment — the fixed reason lands without any caller input",
    ).toBe("test.reasons.duplicate");

    await seedGraphAskAll();
  });
});
