import { describe, expect, it } from "vitest";
import {
  Column,
  Entity,
  Key,
  Unique,
  ReasonOf,
  deriveReasonCompanionEntities,
  extractEntityAnnotations,
  type UUID,
} from "../src/index.js";
import { buildEntitySnapshot } from "../src/schema-diff/build-entity-snapshot.js";
import { fileURLToPath } from "node:url";

/**
 * The schema-pipeline contract for factory-synthesized companion entities:
 * they are NOT statically discoverable (no source file), yet the snapshot
 * must resolve their fixed-shape columns exactly — the factory controls
 * every declaration, so the runtime-cascade resolution is authoritative
 * for them (the static extraction protects authored business columns).
 */

@Entity("snap_customers")
class SnapCustomerEntity {
  @Key() id!: bigint;
  @Unique() uuid!: UUID;
  @Column({ nullable: true, jsType: "instant" }) deleted_at?: Date;
  @ReasonOf("deleted_at")
  @Column({ length: 200, nullable: true })
  deleted_at_reason?: string;
}

const companions = deriveReasonCompanionEntities(SnapCustomerEntity);

describe("buildEntitySnapshot with synthesized companions", () => {
  it("resolves the companion fixed-shape columns exactly — no annotation extraction needed", async () => {
    const annotations = await extractEntityAnnotations(fileURLToPath(import.meta.url));
    // The strict path throws "No type information for code" pre-fix: the
    // companion class names exist in no source file.
    const snapshot = buildEntitySnapshot([SnapCustomerEntity, ...companions], { annotations });
    const graph = snapshot.tables["public.snap_customers_deleted_at_reason_graphs"];
    const vocab = snapshot.tables["public.snap_customers_deleted_at_reasons"];
    expect(graph).toBeDefined();
    expect(vocab).toBeDefined();
    expect(graph.columns.condition.dataType).toBe("jsonb");
    expect(graph.columns.value.dataType).toBe("jsonb");
    expect(graph.columns.code.dataType).toBe("varchar(50)");
    expect(graph.columns.sort.dataType).toBe("int4");
    expect(graph.columns.uuid.dataType).toBe("uuid");
    expect(vocab.columns.label_key.dataType).toBe("varchar(100)");
  });

  it("the owning entity still resolves through the strict authored path", async () => {
    const annotations = await extractEntityAnnotations(fileURLToPath(import.meta.url));
    const snapshot = buildEntitySnapshot([SnapCustomerEntity, ...companions], { annotations });
    const owner = snapshot.tables["public.snap_customers"];
    expect(owner.columns.deleted_at_reason.dataType).toBe("varchar(200)");
  });
});
