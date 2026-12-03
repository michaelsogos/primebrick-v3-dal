import { describe, expect, it } from "vitest";
import {
  Column,
  Entity,
  Key,
  Unique,
  ReasonOf,
  DictEntityBase,
  deriveReasonCompanionEntities,
  getEntityPersistenceMeta,
  getDictFacet,
  getTableName,
  type UUID,
} from "../src/index.js";

@Entity("rc_customers")
class RcCustomerEntity {
  @Key() id!: bigint;
  @Unique() uuid!: UUID;
  @Column({ length: 200, nullable: true }) name?: string;
  @Column({ nullable: true, jsType: "instant" }) deleted_at?: Date;
  @ReasonOf("deleted_at")
  @Column({ length: 200, nullable: true })
  deleted_at_reason?: string;
}

@Entity("rc_plain")
class RcPlainEntity {
  @Key() id!: bigint;
  @Unique() uuid!: UUID;
  @Column({ length: 200, nullable: true }) name?: string;
}

describe("deriveReasonCompanionEntities", () => {
  const companions = deriveReasonCompanionEntities(RcCustomerEntity);
  const byTable = (t: string) => companions.find((c) => getTableName(c) === t);

  it("derives exactly two companions per binding — the graph and the vocabulary", () => {
    expect(companions).toHaveLength(2);
  });

  it("names the tables deterministically from the owning table + parent field", () => {
    expect(byTable("rc_customers_deleted_at_reason_graphs")).toBeDefined();
    expect(byTable("rc_customers_deleted_at_reasons")).toBeDefined();
  });

  it("both companions carry the dict facet — dict pages/nav/DDL light up unchanged", () => {
    for (const c of companions) expect(getDictFacet(c)).toBeDefined();
  });

  it("the vocabulary mirrors customer_types — DictEntityBase shape + label_key", () => {
    const vocab = getEntityPersistenceMeta(byTable("rc_customers_deleted_at_reasons")!);
    expect(vocab.columns.label_key).toBeDefined();
    expect(vocab.columns.uuid).toBeDefined();
    expect(vocab.columns.code).toBeDefined();
    expect(vocab.columns.sort).toBeDefined();
  });

  it("the graph carries condition jsonb nullable + value jsonb not null on the dict base", () => {
    const graph = getEntityPersistenceMeta(byTable("rc_customers_deleted_at_reason_graphs")!);
    expect(graph.columns.condition.inferredPgType).toBe("jsonb");
    expect(graph.columns.condition.nullable).toBe(true);
    expect(graph.columns.value.inferredPgType).toBe("jsonb");
    expect(graph.columns.value.nullable).toBe(false);
    expect(graph.columns.sort).toBeDefined();
  });

  it("entities without bindings derive nothing", () => {
    expect(deriveReasonCompanionEntities(RcPlainEntity)).toHaveLength(0);
  });

  it("the companions are subclasses-shaped of DictEntityBase (instanceof chain)", () => {
    for (const c of companions) {
      expect((c as unknown as { prototype: unknown }).prototype).toBeInstanceOf(DictEntityBase);
    }
  });
});
