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
  deriveReasonCompanionEntities,
  type UUID,
  type EntityService,
} from "../src/index.js";

/**
 * reason-anti-orphan — the write-path orphaning-prevention contract
 * (TIC-18 refined semantics + TIC-24 first-class placement):
 *
 *   - deleting a vocabulary row is blocked ONLY when the deletion leaves
 *     an ACTIVE graph path with zero active reasons — the residual-active-
 *     set rule, never a naive in-use check;
 *   - subset members with surviving active siblings delete fine — user
 *     organization freedom is preserved;
 *   - deleting THE fixed reason orphans its path always → block;
 *   - kind "all": emptying the active vocabulary orphans → block;
 *     deleting SOME rows is legitimate;
 *   - soft-deleted (inactive) graph paths neither protect nor orphan;
 *   - the purge of ACTIVE rows is the same machine (TIC-23: facts of the
 *     active set, never the op type) — purging inactive rows never blocks;
 *   - a blocked write is coded and atomic: zero rows land.
 */

@Entity("dal_test_orphan_owner")
class OrphanOwner {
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

const VOCAB = "dal_test_orphan_owner_deleted_at_reasons";
const GRAPH = "dal_test_orphan_owner_deleted_at_reason_graphs";

const DDL = `
  CREATE TABLE IF NOT EXISTS dal_test_orphan_owner (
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
  CREATE TABLE IF NOT EXISTS ${VOCAB} (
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
  CREATE TABLE IF NOT EXISTS ${GRAPH} (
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
  );
  CREATE TABLE IF NOT EXISTS ${VOCAB}_audit (
    uuid            uuid NOT NULL DEFAULT uuidv7() PRIMARY KEY,
    entity_id       bigint,
    entity_uuid     uuid,
    action          text NOT NULL,
    changed_at      timestamptz NOT NULL DEFAULT now(),
    changed_by      text NOT NULL DEFAULT '',
    changed_by_name text,
    version         integer NOT NULL DEFAULT 1,
    delta           jsonb
  )
`;

async function resetFixtures(): Promise<void> {
  const db = getTestPool();
  await db.query(`TRUNCATE ${VOCAB}`);
  await db.query(`TRUNCATE ${GRAPH}`);
  await db.query(
    `INSERT INTO ${VOCAB} (code, sort, label_key, created_by, updated_by) VALUES
     ('ra', 1, 'test.orphan.ra', 'test', 'test'),
     ('rb', 2, 'test.orphan.rb', 'test', 'test'),
     ('rc', 3, 'test.orphan.rc', 'test', 'test')`,
  );
}

async function vocabRow(code: string): Promise<{ uuid: string; version: bigint }> {
  const db = getTestPool();
  const r = await db.query(`SELECT uuid, version FROM ${VOCAB} WHERE code = $1`, [code]);
  return { uuid: r.rows[0].uuid as string, version: BigInt(r.rows[0].version) };
}

async function vocabActiveCount(): Promise<number> {
  const db = getTestPool();
  const r = await db.query(`SELECT count(*)::int AS n FROM ${VOCAB} WHERE deleted_at IS NULL`);
  return r.rows[0].n as number;
}

async function seedGraph(value: unknown): Promise<void> {
  const db = getTestPool();
  await db.query(`TRUNCATE ${GRAPH}`);
  await db.query(
    `INSERT INTO ${GRAPH} (code, sort, condition, value, created_by, updated_by)
     VALUES ('delete-branch', 1, $1, $2, 'test', 'test')`,
    [JSON.stringify({ field: "deleted_at", op: "IS NOT NULL" }), JSON.stringify(value)],
  );
}

describe("reason-anti-orphan — vocabulary deletes never orphan an active path", () => {
  let dal: Dal;
  let vocabSvc: EntityService<Record<string, unknown>>;

  beforeAll(async () => {
    const db = getTestPool();
    await db.query(DDL);
    dal = new Dal({
      connectionString: process.env.DATABASE_URL!,
      schemas: ["public"],
      max: 5,
      applicationName: "dal-test-reason-anti-orphan",
    });
    const companions = deriveReasonCompanionEntities(OrphanOwner as never);
    const vocabClass = companions.find((c) => c.name.endsWith("ReasonsEntity"));
    if (!vocabClass) throw new Error("vocabulary companion not synthesized — harness broken");
    vocabSvc = dal.entityService({
      entity: vocabClass as never,
      actor: () => "test-actor",
      list: { meta: { columns: [{ key: "code", label_key: "x", type: "text" }] } as never },
    });
    await resetFixtures();
  });

  afterAll(async () => {
    await dal.close();
    await closeTestPool();
  });

  it("subset: deleting the LAST active member is a coded error — zero writes", async () => {
    await resetFixtures();
    const db = getTestPool();
    const ra = await vocabRow("ra");
    const rb = await vocabRow("rb");
    const rc = await vocabRow("rc");
    await seedGraph({ kind: "subset", reasons: [ra.uuid, rb.uuid, rc.uuid] });
    // Prior legitimate deletions: ra and rb already gone — rc is the last active member.
    await db.query(`UPDATE ${VOCAB} SET deleted_at = now() WHERE code IN ('ra', 'rb')`);

    await expect(vocabSvc.delete(rc.uuid, rc.version)).rejects.toThrow(/orphan|reason|in.use|VALIDATION/i);
    expect(await vocabActiveCount(), "the blocked write never lands — rc survives").toBe(1);
  });

  it("subset: deleting a member with surviving active siblings is legitimate", async () => {
    await resetFixtures();
    const ra = await vocabRow("ra");
    const rb = await vocabRow("rb");
    const rc = await vocabRow("rc");
    await seedGraph({ kind: "subset", reasons: [ra.uuid, rb.uuid, rc.uuid] });

    await vocabSvc.delete(ra.uuid, ra.version);
    expect(await vocabActiveCount(), "the deletion lands — the path keeps two active reasons").toBe(2);
  });

  it("fixed: deleting THE fixed reason orphans the path always — coded error", async () => {
    await resetFixtures();
    const ra = await vocabRow("ra");
    await seedGraph({ kind: "fixed", reason: ra.uuid });

    await expect(vocabSvc.delete(ra.uuid, ra.version)).rejects.toThrow(/orphan|reason|in.use|VALIDATION/i);
    expect(await vocabActiveCount(), "zero writes — all three rows survive").toBe(3);
  });

  it("all: bulk-deleting the whole active vocabulary is a coded error — atomic zero-write", async () => {
    await resetFixtures();
    await seedGraph({ kind: "all" });
    const rows = [await vocabRow("ra"), await vocabRow("rb"), await vocabRow("rc")];

    await expect(
      vocabSvc.bulkDelete(rows.map((r) => ({ uuid: r.uuid, version: r.version })) as never),
    ).rejects.toThrow(/orphan|reason|in.use|VALIDATION/i);
    expect(await vocabActiveCount(), "the batch rejection is atomic — nothing deleted").toBe(3);
  });

  it("all: deleting SOME rows is legitimate — the path keeps the survivors", async () => {
    await resetFixtures();
    await seedGraph({ kind: "all" });
    const ra = await vocabRow("ra");

    await vocabSvc.delete(ra.uuid, ra.version);
    expect(await vocabActiveCount()).toBe(2);
  });

  it("inactive paths neither protect nor orphan — a soft-deleted path's references delete freely", async () => {
    await resetFixtures();
    const db = getTestPool();
    const ra = await vocabRow("ra");
    await seedGraph({ kind: "fixed", reason: ra.uuid });
    await db.query(`UPDATE ${GRAPH} SET deleted_at = now()`);

    // The whole vocabulary deletes fine: no ACTIVE path references it.
    const rows = [ra, await vocabRow("rb"), await vocabRow("rc")];
    await vocabSvc.bulkDelete(rows.map((r) => ({ uuid: r.uuid, version: r.version })) as never);
    expect(await vocabActiveCount()).toBe(0);
  });

  it("purge of an ACTIVE orphaning row is the same machine — coded error; purge of inactive rows never blocks", async () => {
    await resetFixtures();
    const db = getTestPool();
    const ra = await vocabRow("ra");
    await seedGraph({ kind: "fixed", reason: ra.uuid });

    // ra is active and THE fixed reason — purging it would orphan exactly like deleting.
    await expect(vocabSvc.purge(ra.uuid, ra.version)).rejects.toThrow(/orphan|reason|in.use|VALIDATION/i);
    expect(await vocabActiveCount(), "the blocked purge never lands").toBe(3);

    // Soft-delete rb first (legitimate — not referenced), then purge it: the
    // active set never changes on that purge, so nothing blocks.
    const rb = await vocabRow("rb");
    await vocabSvc.delete(rb.uuid, rb.version);
    const rbGone = await db.query(`SELECT version FROM ${VOCAB} WHERE code = 'rb'`);
    await vocabSvc.purge(rb.uuid, BigInt(rbGone.rows[0].version));
    const check = await db.query(`SELECT count(*)::int AS n FROM ${VOCAB} WHERE code = 'rb'`);
    expect(check.rows[0].n, "the purge of the inactive row lands physically").toBe(0);
  });
});
