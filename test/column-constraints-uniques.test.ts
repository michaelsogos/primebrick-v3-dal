/**
 * withColumnConstraints — `uniques` served projection (remote_check autowire).
 *
 * Contract (ai-plans/remote-check-autowire.md):
 *  - bare `@Unique()` → synthetic opaque group key `solo:<column>`;
 *  - `@Unique(name, order)` members → the class-level `@UniqueIndex` name;
 *  - a column may carry multiple group keys;
 *  - predicate columns of mechanically-reproducible equality-literal
 *    partitions ALSO carry the group key (they join the resolver exactly
 *    like composite members — the prospective row's values complete the
 *    filter set and the conjunction self-corrects outside the partition);
 *  - `aliveOnly` (default TRUE on Deletable) never blocks autowire — the
 *    exists probe rides the DAL's native deletedRecords semantics;
 *  - complex predicates (ranges, functions, non-flat boolean SQL) are NOT
 *    projected — authored remote_check territory;
 *  - a group is projected ONLY when every member is served (no hidden);
 *  - authoring `uniques` on a meta column throws — derived, never authored.
 */
import { describe, it, expect } from "vitest";
import "reflect-metadata";

import {
  Entity,
  Key,
  Unique,
  UniqueIndex,
  Column,
  withColumnConstraints,
  EntityBase,
  Auditable,
  Deletable,
  type UUID,
} from "../src/index.js";
import type { EntityMeta, MetaColumn } from "@primebrick/core";

function metaFor(entity: string, display: string, columns: Partial<MetaColumn>[]): EntityMeta {
  return {
    entity,
    translation_key: entity,
    uid: "uuid",
    display_field: display,
    columns: columns.map((c, i) => ({
      key: c.key!,
      label_key: `x.${c.key}`,
      type: "text",
      order: (i + 1) * 10,
      ...c,
    })) as MetaColumn[],
  };
}

function byKey(meta: EntityMeta): Record<string, MetaColumn> {
  return Object.fromEntries(meta.columns.map((c) => [c.key, c]));
}

describe("withColumnConstraints — uniques projection", () => {
  it("bare @Unique() projects a deterministic `solo:<column>` group key", () => {
    @Entity("uq_solo", "job")
    class SoloEntity extends EntityBase {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Unique() @Column({ nullable: false }) code!: string;
      @Column({ nullable: true }) note?: string;
    }
    const out = withColumnConstraints(
      metaFor("uq_solo", "code", [{ key: "code" }, { key: "note" }]),
      SoloEntity,
    );
    const cols = byKey(out);
    expect(cols.code?.uniques).toEqual(["solo:code"]);
    expect(cols.note?.uniques).toBeUndefined();
    // the plain @Key/@Unique uuid is not part of the autowire surface
    expect(cols.uuid?.uniques).toBeUndefined();
  });

  it("composite @UniqueIndex members all carry the declared index name", () => {
    @Entity("uq_comp", "job")
    @UniqueIndex({ name: "uq_comp_pair" })
    class CompEntity extends EntityBase {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Unique("uq_comp_pair", 0) @Column({ nullable: false }) org!: string;
      @Unique("uq_comp_pair", 1) @Column({ nullable: false }) slug!: string;
    }
    const out = withColumnConstraints(
      metaFor("uq_comp", "slug", [{ key: "org" }, { key: "slug" }]),
      CompEntity,
    );
    const cols = byKey(out);
    expect(cols.org?.uniques).toEqual(["uq_comp_pair"]);
    expect(cols.slug?.uniques).toEqual(["uq_comp_pair"]);
  });

  it("one column may carry multiple group keys (member of two named groups)", () => {
    @Entity("uq_multi", "job")
    @UniqueIndex({ name: "uq_multi_pair" })
    @UniqueIndex({ name: "uq_multi_lane" })
    class MultiEntity extends EntityBase {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Unique("uq_multi_pair", 0) @Unique("uq_multi_lane", 0) @Column({ nullable: false }) code!: string;
      @Unique("uq_multi_pair", 1) @Column({ nullable: false }) slug!: string;
      @Unique("uq_multi_lane", 1) @Column({ nullable: false }) lane!: string;
    }
    const cols = byKey(
      withColumnConstraints(
        metaFor("uq_multi", "code", [{ key: "code" }, { key: "slug" }, { key: "lane" }]),
        MultiEntity,
      ),
    );
    expect(cols.code?.uniques).toEqual(["uq_multi_lane", "uq_multi_pair"]);
    expect(cols.slug?.uniques).toEqual(["uq_multi_pair"]);
    expect(cols.lane?.uniques).toEqual(["uq_multi_lane"]);
  });

  it("a hidden member drops the WHOLE group from every sibling — no partial-filter checks", () => {
    @Entity("uq_hidden", "job")
    @UniqueIndex({ name: "uq_hidden_pair" })
    class HiddenEntity extends EntityBase {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Unique("uq_hidden_pair", 0) @Column({ nullable: false }) visible_key!: string;
      @Unique("uq_hidden_pair", 1) @Column({ nullable: false }) secret_key!: string;
    }
    const out = withColumnConstraints(
      metaFor("uq_hidden", "visible_key", [
        { key: "visible_key" },
        { key: "secret_key", hidden: true },
      ]),
      HiddenEntity,
    );
    const cols = byKey(out);
    expect(cols.secret_key).toBeUndefined(); // hidden — never served at all
    expect(cols.visible_key?.uniques).toBeUndefined(); // group incomplete → omitted everywhere
  });

  it("hidden solo-unique column projects nothing", () => {
    @Entity("uq_hsolo", "job")
    class HiddenSoloEntity extends EntityBase {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Unique() @Column({ nullable: false }) secret!: string;
      @Column({ nullable: false }) label!: string;
    }
    const out = withColumnConstraints(
      metaFor("uq_hsolo", "label", [{ key: "secret", hidden: true }, { key: "label" }]),
      HiddenSoloEntity,
    );
    expect(byKey(out).secret).toBeUndefined();
  });

  it("aliveOnly partial unique on a Deletable entity IS autowirable (native deletedRecords semantics)", () => {
    @Entity("uq_alive", "job")
    @UniqueIndex({ name: "uq_alive_key", aliveOnly: true })
    class AliveEntity extends Deletable(Auditable(EntityBase)) {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Unique("uq_alive_key", 0) @Column({ nullable: false }) system_key!: string;
    }
    const cols = byKey(
      withColumnConstraints(metaFor("uq_alive", "system_key", [{ key: "system_key" }]), AliveEntity),
    );
    expect(cols.system_key?.uniques).toEqual(["uq_alive_key"]);
  });

  it("equality-literal partition (`where: flag = true`) IS autowirable — predicate column carries the key too", () => {
    @Entity("uq_part", "job")
    @UniqueIndex({ name: "uq_part_scaler", where: "is_behind_scaler = true" })
    @UniqueIndex({ name: "uq_part_base", where: "is_behind_scaler = false" })
    class PartitionedEntity extends EntityBase {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Unique("uq_part_scaler", 0) @Unique("uq_part_base", 0) @Column({ nullable: false }) code!: string;
      @Unique("uq_part_base", 1) @Column({ nullable: false }) base_url!: string;
      @Column({ nullable: false }) is_behind_scaler!: boolean;
    }
    const cols = byKey(
      withColumnConstraints(
        metaFor("uq_part", "code", [{ key: "code" }, { key: "base_url" }, { key: "is_behind_scaler" }]),
        PartitionedEntity,
      ),
    );
    // member: both partitions
    expect(cols.code?.uniques).toEqual(expect.arrayContaining(["uq_part_scaler", "uq_part_base"]));
    // composite-only member: just its partition
    expect(cols.base_url?.uniques).toEqual(["uq_part_base"]);
    // predicate column joins BOTH resolvers — the form owns its value
    expect(cols.is_behind_scaler?.uniques).toEqual(expect.arrayContaining(["uq_part_scaler", "uq_part_base"]));
  });

  it("complex predicates (range SQL) are NOT projected — authored remote_check territory", () => {
    @Entity("uq_range", "job")
    @UniqueIndex({ name: "uq_range_idx", where: "score > 5" })
    class RangeEntity extends EntityBase {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Unique("uq_range_idx", 0) @Column({ nullable: false }) code!: string;
      @Column({ nullable: false }) score!: number;
    }
    const cols = byKey(
      withColumnConstraints(metaFor("uq_range", "code", [{ key: "code" }, { key: "score" }]), RangeEntity),
    );
    expect(cols.code?.uniques).toBeUndefined();
    expect(cols.score?.uniques).toBeUndefined();
  });

  it("non-Deletable full unique still projects (no deletion semantics needed)", () => {
    @Entity("uq_full", "job")
    class FullEntity extends EntityBase {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Unique() @Column({ nullable: false }) code!: string;
    }
    const cols = byKey(withColumnConstraints(metaFor("uq_full", "code", [{ key: "code" }]), FullEntity));
    expect(cols.code?.uniques).toEqual(["solo:code"]);
  });

  it("authoring `uniques` on a meta column throws — derived, never authored", () => {
    @Entity("uq_authored", "job")
    class AuthoredEntity extends EntityBase {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Unique() @Column({ nullable: false }) code!: string;
    }
    const meta = metaFor("uq_authored", "code", [{ key: "code", uniques: ["bogus"] as never }]);
    expect(() => withColumnConstraints(meta, AuthoredEntity)).toThrow(/uniques/);
  });

  it("uuid's own bare @Unique() never enters the autowire surface", () => {
    @Entity("uq_uuid", "job")
    class UuidEntity extends EntityBase {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Column({ nullable: false }) name!: string;
    }
    const out = withColumnConstraints(metaFor("uq_uuid", "name", [{ key: "name" }]), UuidEntity);
    expect(byKey(out).uuid?.uniques).toBeUndefined();
  });
});
