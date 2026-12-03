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
} from "../src/index.js";

/**
 * reason-write-wiring — the @ReasonOf write-path contract (TIC-22):
 *
 *   - `reasons` on the write options rides the SAME delete statement —
 *     the row lands soft-deleted WITH the reason column set, one write,
 *     never a second statement;
 *   - the key is the SOURCE FIELD sqlName — the dal resolves the derived
 *     `{field}_reason` column via decorator meta, the caller never names
 *     columns;
 *   - a key naming a field with no @ReasonOf binding on the entity is a
 *     construction error, never a silent no-op (fail-closed);
 *   - bulk delete: one scalar reason for the whole batch (ratified Q3),
 *     riding the same UPDATE ... FROM without temp-table changes.
 */

@Entity("dal_test_reasoned")
class ReasonedRow {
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
  CREATE TABLE IF NOT EXISTS dal_test_reasoned (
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
  )
`;

async function insertRow(code: string): Promise<{ uuid: string; version: bigint }> {
  const db = getTestPool();
  const res = await db.query(
    `INSERT INTO dal_test_reasoned (code, created_by, updated_by) VALUES ($1, 'test', 'test') RETURNING uuid, version`,
    [code],
  );
  return { uuid: res.rows[0].uuid as string, version: BigInt(res.rows[0].version) };
}

describe("reason-write-wiring — @ReasonOf reasons ride the write", () => {
  let dal: Dal;

  beforeAll(async () => {
    const db = getTestPool();
    await db.query(DDL);
    await db.query("ALTER TABLE dal_test_reasoned ADD COLUMN IF NOT EXISTS deleted_at_reason varchar(100)");
    dal = new Dal({
      connectionString: process.env.DATABASE_URL!,
      schemas: ["public"],
      max: 5,
      applicationName: "dal-test-reason-write-wiring",
    });
    await db.query("TRUNCATE dal_test_reasoned");
  });

  afterAll(async () => {
    await dal.close();
    await closeTestPool();
  });

  it("delete with reasons: the reason lands in the same write, verbatim", async () => {
    const row = await insertRow("single-reason");
    await dal.delete(ReasonedRow, { uuid: row.uuid, version: row.version } as never, {
      actor: "test-actor",
      reasons: { deleted_at: "test.reasons.duplicate" },
    } as never);

    const db = getTestPool();
    const check = await db.query("SELECT deleted_at, deleted_at_reason FROM dal_test_reasoned WHERE uuid = $1", [
      row.uuid,
    ]);
    expect(check.rows[0].deleted_at, "the delete landed").not.toBeNull();
    expect(
      check.rows[0].deleted_at_reason,
      "the reason rode the same write — the verbatim label_key in the derived column",
    ).toBe("test.reasons.duplicate");
  });

  it("delete with an unbound reasons key is a construction error — never a silent no-op", async () => {
    const row = await insertRow("unbound-key");
    await expect(
      dal.delete(ReasonedRow, { uuid: row.uuid, version: row.version } as never, {
        actor: "test-actor",
        reasons: { code: "test.reasons.duplicate" },
      } as never),
    ).rejects.toThrow(/ReasonOf|binding/i);

    // Nothing wrote — a rejected write never lands.
    const db = getTestPool();
    const check = await db.query("SELECT deleted_at FROM dal_test_reasoned WHERE uuid = $1", [row.uuid]);
    expect(check.rows[0].deleted_at).toBeNull();
  });

  it("deleteMany with reasons: one scalar reason lands on every row of the batch", async () => {
    const a = await insertRow("bulk-a");
    const b = await insertRow("bulk-b");
    await dal.deleteMany(
      ReasonedRow,
      [
        { uuid: a.uuid, version: a.version },
        { uuid: b.uuid, version: b.version },
      ] as never,
      {
        actor: "test-actor",
        reasons: { deleted_at: "test.reasons.merged" },
      } as never,
    );

    const db = getTestPool();
    const check = await db.query(
      "SELECT deleted_at, deleted_at_reason FROM dal_test_reasoned WHERE uuid = ANY($1::uuid[]) ORDER BY code",
      [[a.uuid, b.uuid]],
    );
    expect(check.rowCount).toBe(2);
    for (const r of check.rows) {
      expect(r.deleted_at).not.toBeNull();
      expect(r.deleted_at_reason, "the batch scalar lands verbatim on every row").toBe("test.reasons.merged");
    }
  });

  it("delete without reasons still works — the param is optional, nothing breaks", async () => {
    const row = await insertRow("no-reason");
    await dal.delete(ReasonedRow, { uuid: row.uuid, version: row.version } as never, {
      actor: "test-actor",
    } as never);
    const db = getTestPool();
    const check = await db.query("SELECT deleted_at, deleted_at_reason FROM dal_test_reasoned WHERE uuid = $1", [
      row.uuid,
    ]);
    expect(check.rows[0].deleted_at).not.toBeNull();
    expect(check.rows[0].deleted_at_reason).toBeNull();
  });
});
