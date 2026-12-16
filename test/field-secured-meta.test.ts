/**
 * FLE M1 — `@FieldSecured` declaration + entity-meta derivation (RED spec, pre-implementation).
 *
 * Contract source: feature-field-security-fle.md pieces 3/7/12:
 * - piece 3.1: `@FieldSecured` per column, registration-side on the entity
 *   class — same enrichment machinery as every platform decorator.
 * - piece 3.2 + M5.0 reshape (ratified hard-cut): `@FieldSecured({ hot,
 *   personal_data })` — the tier enum and the unique flag are DEAD. cold is
 *   the safe default (hot absent); cold + searchable/filterable/sortable
 *   truthy is a construction contradiction → boot error at declaration
 *   resolution (enforcement over verification). Remap piece 6.3: hot = in
 *   RAM index.
 * - piece 12.3: uniqueness is PURE COMPOSITION — `@Unique()` +
 *   `@FieldSecured()` on the same column, never a decorator option; cold +
 *   unique is a boot error (uniqueness enforcement requires the RAM plane).
 * - piece 7.5 (Q-mixin-B): `anonymized_at` is AUTO-DERIVED — any entity with
 *   at least one `@FieldSecured` column gains the system-owned write-once
 *   audit-class column during meta collection; impossible to represent the
 *   illegal state (never a mixin you can forget).
 * - piece 3.4: ownership edge = decorator on the FK column carrying the
 *   fact (name pinned at execution time: `@OwnershipEdge`).
 * - piece 3.5: served MetaColumn carries derived `secured`+tier facts —
 *   class-fact derived, never authored (precedent datetime_iana_toggle).
 */

import "reflect-metadata";
import { describe, expect, it } from "vitest";
import {
  Column,
  Entity,
  Key,
  FieldSecured,
  OwnershipEdge,
  Unique,
  getEntityPersistenceMeta,
  withColumnConstraints,
  type UUID,
} from "../src/index.js";
import type { MetaColumn } from "@primebrick/core";

@Entity("fse_test_plain", "public")
class FsePlainEntity {
  @Key()
  uuid!: UUID;

  @Column({ pgType: "text" })
  name!: string;
}

@Entity("fse_test_secured", "public")
class FseSecuredEntity {
  @Key()
  uuid!: UUID;

  @Column({ pgType: "text", nullable: false })
  name!: string;

  @FieldSecured()
  @Column({ pgType: "text", nullable: true })
  email?: string;

  @Unique()
  @FieldSecured({ hot: true })
  @Column({ pgType: "text", nullable: true })
  tax_code?: string;
}

@Entity("fse_test_owned", "public")
class FseOwnedEntity {
  @Key()
  uuid!: UUID;

  @OwnershipEdge("customer")
  @Column({ pgType: "uuid", nullable: false })
  customer_uuid!: string;

  @FieldSecured()
  @Column({ pgType: "text", nullable: true })
  value?: string;
}

describe("@FieldSecured — registration-side declaration", () => {
  it("the secured fact registers on the column with cold as the safe default", () => {
    const meta = getEntityPersistenceMeta(FseSecuredEntity);
    expect(meta.columns.email.fieldSecured).toBe(true);
    expect(meta.columns.email.securedHot ?? false).toBe(false);
  });

  it("hot + composable unique register as declared — pure composition, never a decorator option", () => {
    const meta = getEntityPersistenceMeta(FseSecuredEntity);
    expect(meta.columns.tax_code.fieldSecured).toBe(true);
    expect(meta.columns.tax_code.securedHot).toBe(true);
    expect(meta.columns.tax_code.isUnique).toBe(true);
  });

  it("non-secured columns carry no secured facts", () => {
    const meta = getEntityPersistenceMeta(FseSecuredEntity);
    expect(meta.columns.name.fieldSecured ?? false).toBe(false);
    expect(meta.columns.name.securedHot).toBeUndefined();
  });

  it("@Unique() on a COLD secured column is a boot error — uniqueness requires the RAM plane (piece 12.3)", () => {
    @Entity("fse_test_coldunique", "public")
    class FseColdUniqueEntity {
      @Key()
      uuid!: UUID;

      @Unique()
      @FieldSecured()
      @Column({ pgType: "text", nullable: true })
      cold_unique?: string;
    }
    expect(() => getEntityPersistenceMeta(FseColdUniqueEntity)).toThrowError(/hot/);
  });

  it("@OwnershipEdge registers the ownership fact on the FK column", () => {
    const meta = getEntityPersistenceMeta(FseOwnedEntity);
    expect(meta.columns.customer_uuid.ownershipEdge).toBe("customer");
  });
});

describe("anonymized_at — auto-derived, impossible to forget (piece 7.5)", () => {
  it("an entity with any @FieldSecured gains system-owned write-once anonymized_at", () => {
    const meta = getEntityPersistenceMeta(FseSecuredEntity);
    const col = meta.columns.anonymized_at;
    expect(col, "derived column present").toBeTruthy();
    expect(col.writeMode).toBe("once");
  });

  it("an entity without @FieldSecured has no anonymized_at", () => {
    const meta = getEntityPersistenceMeta(FsePlainEntity);
    expect(meta.columns.anonymized_at).toBeUndefined();
  });
});

describe("query-flag enforcement — cold columns cannot pretend query power (piece 3.2)", () => {
  const baseMeta = () => ({
    entity: "fse_test_secured",
    display_field: "name",
    columns: [
      { key: "email", type: "text", order: 1 } as MetaColumn,
      { key: "tax_code", type: "text", order: 2 } as MetaColumn,
      { key: "name", type: "text", order: 3 } as MetaColumn,
    ],
  });

  it("cold secured columns get sortable/filterable/searchable forced OFF by derivation", () => {
    const out = withColumnConstraints(baseMeta(), FseSecuredEntity);
    const email = out.columns.find((c) => c.key === "email")!;
    expect(email.sortable ?? false).toBe(false);
    expect(email.filterable ?? false).toBe(false);
    expect(email.searchable ?? false).toBe(false);
  });

  it("hot secured columns KEEP query power — the RAM index is the mechanism", () => {
    const out = withColumnConstraints(baseMeta(), FseSecuredEntity);
    const tax = out.columns.find((c) => c.key === "tax_code")!;
    expect(tax.sortable ?? true).toBe(true);
    expect(tax.filterable ?? true).toBe(true);
    expect(tax.searchable ?? true).toBe(true);
  });

  it("authoring searchable:true on a cold secured column is a boot error — construction contradiction", () => {
    const meta = baseMeta();
    meta.columns[0] = { ...meta.columns[0], searchable: true };
    expect(() => withColumnConstraints(meta, FseSecuredEntity)).toThrowError(/secured/);
  });

  it("served meta carries the derived secured+hot facts, never authored", () => {
    const out = withColumnConstraints(baseMeta(), FseSecuredEntity);
    const email = out.columns.find((c) => c.key === "email")!;
    const tax = out.columns.find((c) => c.key === "tax_code")!;
    const name = out.columns.find((c) => c.key === "name")!;
    expect((email as Record<string, unknown>).secured).toBe(true);
    expect((email as Record<string, unknown>).hot).toBe(false);
    expect((tax as Record<string, unknown>).secured).toBe(true);
    expect((tax as Record<string, unknown>).hot).toBe(true);
    expect((name as Record<string, unknown>).secured ?? false).toBe(false);
  });

  it("authoring the secured fact by hand is rejected — class-fact derivation only", () => {
    const meta = baseMeta();
    meta.columns[2] = { ...meta.columns[2], secured: true } as MetaColumn;
    expect(() => withColumnConstraints(meta, FseSecuredEntity)).toThrowError(/restates derived prop|secured/);
  });
});
