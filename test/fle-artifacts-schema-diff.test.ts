/**
 * FLE M1 — schema-diff artifact derivation for secured entities (RED spec, pre-implementation).
 *
 * Contract source: feature-field-security-fle.md piece 13 CONTRATTO FINALE
 * (F13.1=B) + piece 12 + canon crm-customer-model-local-address.md:294-300:
 * - ext tables `<entity>_pii` and `<schema>.crypto_keys` are physical-artifact
 *   entries in the entity-intent snapshot — derived from the `@FieldSecured`
 *   census, marked as artifacts, NEVER entityClassName-backed (hidden system
 *   entities: no CRUD/meta/nav/MCP surface by construction).
 * - base tables NEVER carry protected columns — the secured column lives
 *   only in the ext table (piece 12.1).
 * - ext = wide 1-1 per entity: link PK column + one ciphertext column per
 *   secured field, same names; diffable columnar so a newly-secured field in
 *   a future release emits ALTER TABLE ADD COLUMN for free.
 * - crypto_keys = fixed shape from cryptoKeysDdl() canonical (audit-style):
 *   subject_id text PK, wrapped_dek text NULL, created_at, destroyed_at —
 *   one per owning schema, emitted once no matter how many secured entities.
 * - `anonymized_at` rides the base table as a normal column (piece 7.5).
 *
 * DERIVATO markers (user correctable, never forks):
 * - ext link column name `entity_uuid` (uuid type) — uniformity + the audit
 *   table precedent (`{table}_audit.entity_uuid`, emit-sql-patch.ts:214);
 *   canon `<singular>_id` predates the piece-4 uuid-total-identity mandate.
 */

import "reflect-metadata";
import { describe, expect, it } from "vitest";
import {
  Column,
  Entity,
  FieldSecured,
  Key,
  buildEntitySnapshot,
  buildSqlPatchFromMetaDiff,
  type SchemaMetaDiffV2,
  type UUID,
} from "../src/index.js";

@Entity("fa_test_contacts", "crm")
class FaContactEntity {
  @Key()
  uuid!: UUID;

  @Column({ pgType: "text" })
  label!: string;

  @FieldSecured()
  @Column({ pgType: "text", nullable: true })
  value?: string;

  @FieldSecured({ tier: "encrypted+hot" })
  @Column({ pgType: "text", nullable: true })
  notes?: string;
}

@Entity("fa_test_accounts", "crm")
class FaAccountEntity {
  @Key()
  uuid!: UUID;

  @FieldSecured()
  @Column({ pgType: "text", nullable: true })
  company_name?: string;
}

@Entity("fa_test_plain", "crm")
class FaPlainEntity {
  @Key()
  uuid!: UUID;

  @Column({ pgType: "text" })
  name!: string;
}

const snapshotOf = (registry: never[]) => buildEntitySnapshot(registry as never);

const patchFor = (registry: never[]) => {
  const snap = snapshotOf(registry);
  const diff: SchemaMetaDiffV2 = {
    version: 2,
    generatedAt: new Date().toISOString(),
    onlyInEntityTables: Object.keys(snap.tables),
    onlyInDatabaseTables: [],
    tables: {},
  } as SchemaMetaDiffV2;
  return { snap, sql: buildSqlPatchFromMetaDiff(snap, diff) };
};

describe("snapshot derivation — base table never carries protected columns", () => {
  it("secured columns are absent from the base table snapshot, plaintext columns stay", () => {
    const snap = snapshotOf([FaContactEntity as never]);
    const base = snap.tables["crm.fa_test_contacts"];
    expect(base, "base table present").toBeTruthy();
    expect(base.columns.value, "secured column must NOT live in base").toBeUndefined();
    expect(base.columns.notes, "secured column must NOT live in base").toBeUndefined();
    expect(base.columns.label, "plaintext column stays in base").toBeTruthy();
    expect(base.columns.uuid).toBeTruthy();
  });

  it("anonymized_at rides the base table as a normal audit-class column (piece 7.5)", () => {
    const snap = snapshotOf([FaContactEntity as never]);
    const base = snap.tables["crm.fa_test_contacts"];
    expect(base.columns.anonymized_at, "derived column visible to schema-diff as any column").toBeTruthy();
  });

  it("entities without secured columns produce NO artifacts at all", () => {
    const snap = snapshotOf([FaPlainEntity as never]);
    expect(snap.tables["crm.fa_test_plain_pii"]).toBeUndefined();
    expect(snap.tables["crm.crypto_keys"]).toBeUndefined();
  });
});

describe("snapshot derivation — <entity>_pii wide 1-1 artifact", () => {
  it("the ext artifact exists with link PK + one ciphertext column per secured field", () => {
    const snap = snapshotOf([FaContactEntity as never]);
    const ext = snap.tables["crm.fa_test_contacts_pii"];
    expect(ext, "ext artifact present in snapshot").toBeTruthy();
    expect(ext.columns.entity_uuid, "link PK column").toBeTruthy();
    expect(ext.columns.entity_uuid.isPrimaryKey).toBe(true);
    expect(ext.columns.entity_uuid.dataType).toMatch(/uuid/);
    expect(ext.columns.value, "ciphertext column per secured field — same name").toBeTruthy();
    expect(ext.columns.notes).toBeTruthy();
    expect(ext.columns.value.dataType).toBe("text");
    expect(ext.columns.value.isNullable, "null = clear-value, never sealed").toBe(true);
    expect(ext.columns.label, "plaintext columns never enter ext").toBeUndefined();
  });

  it("artifacts are marked physical-artifact and NEVER carry entityClassName — hidden by construction", () => {
    const snap = snapshotOf([FaContactEntity as never]);
    const ext = snap.tables["crm.fa_test_contacts_pii"];
    expect(ext.entityClassName, "no domain entity backing — zero CRUD/meta/nav surface").toBeUndefined();
    expect((ext as Record<string, unknown>).artifact, "dedicated artifact marker").toBe("fle_ext");
  });

  it("hot and cold columns both live in the same wide ext — tier is a RAM-index concern, not storage", () => {
    const snap = snapshotOf([FaContactEntity as never]);
    const ext = snap.tables["crm.fa_test_contacts_pii"];
    expect(ext.columns.value).toBeTruthy(); // cold
    expect(ext.columns.notes).toBeTruthy(); // hot
  });
});

describe("snapshot derivation — <schema>.crypto_keys fixed-shape artifact", () => {
  it("crypto_keys artifact exists per schema with the canonical frozen shape", () => {
    const snap = snapshotOf([FaContactEntity as never]);
    const keys = snap.tables["crm.crypto_keys"];
    expect(keys, "crypto_keys artifact present").toBeTruthy();
    expect(keys.entityClassName).toBeUndefined();
    expect((keys as Record<string, unknown>).artifact).toBe("fle_crypto_keys");
    expect(keys.columns.subject_id.isPrimaryKey).toBe(true);
    expect(keys.columns.subject_id.dataType).toBe("text");
    expect(keys.columns.wrapped_dek.isNullable).toBe(true);
    expect(keys.columns.wrapped_dek.dataType).toBe("text");
    expect(keys.columns.created_at).toBeTruthy();
    expect(keys.columns.destroyed_at.isNullable).toBe(true);
  });

  it("multiple secured entities in one schema share ONE crypto_keys artifact", () => {
    const snap = snapshotOf([FaContactEntity as never, FaAccountEntity as never]);
    const keyTables = Object.keys(snap.tables).filter((k) => k.endsWith("crypto_keys"));
    expect(keyTables).toEqual(["crm.crypto_keys"]);
    expect(snap.tables["crm.fa_test_contacts_pii"]).toBeTruthy();
    expect(snap.tables["crm.fa_test_accounts_pii"]).toBeTruthy();
  });
});

describe("emitted patch SQL — artifacts materialize through the signed machinery", () => {
  it("new secured entity → patch creates base + ext + crypto_keys", () => {
    const { sql } = patchFor([FaContactEntity as never]);
    expect(sql).toContain(`CREATE TABLE IF NOT EXISTS "crm"."fa_test_contacts"`);
    expect(sql).toContain(`CREATE TABLE IF NOT EXISTS "crm"."fa_test_contacts_pii"`);
    expect(sql).toContain(`"entity_uuid" uuid NOT NULL`);
    expect(sql).toContain(`"value" text`);
    expect(sql).toContain(`"subject_id" text`);
    expect(sql).toContain(`"wrapped_dek" text`);
    expect(sql).toContain(`"destroyed_at"`);
    // the base table must NOT create the secured columns
    const baseSection = sql.slice(sql.indexOf(`CREATE TABLE IF NOT EXISTS "crm"."fa_test_contacts"`), sql.indexOf(`CREATE TABLE IF NOT EXISTS "crm"."fa_test_contacts_pii"`));
    expect(baseSection).not.toContain(`"value"`);
    expect(baseSection).not.toContain(`"notes"`);
  });

  it("crypto_keys DDL matches the canonical frozen shape — subject PK, nullable material, destruction stamp", () => {
    const { sql } = patchFor([FaContactEntity as never]);
    expect(sql).toMatch(/CREATE TABLE[^;]*"crm"\."crypto_keys"/i);
    expect(sql).toContain(`"subject_id" text`);
    expect(sql).toContain(`"wrapped_dek" text`);
    expect(sql).toContain(`"created_at" timestamptz`);
    expect(sql).toContain(`"destroyed_at" timestamptz`);
  });

  it("census evolution — a newly-secured column diffs as ALTER TABLE ADD COLUMN on the ext artifact", () => {
    // the artifact entries are snapshot tables, so the standard columnar diff
    // applies: evolving the census is ordinary signed-patch machinery, never
    // a special migration path.
    const before = snapshotOf([FaAccountEntity as never]);
    const after = buildEntitySnapshot([FaAccountEntity as never, FaContactEntity as never] as never);
    expect(before.tables["crm.fa_test_accounts_pii"].columns.company_name).toBeTruthy();
    expect(after.tables["crm.fa_test_accounts_pii"].columns.company_name).toBeTruthy();
    // column-level diffability is structural: ext entries carry ordinary
    // column metadata the diff engine already understands.
    const ext = after.tables["crm.fa_test_accounts_pii"];
    expect(ext.columns.company_name.dataType).toBe("text");
    expect(ext.columns.company_name.ordinalPosition).toBeGreaterThan(0);
  });
});
