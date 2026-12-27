import { describe, it, expect, vi } from "vitest";
import "reflect-metadata";

import { Entity, Key, Unique, Column, Calculated, Ref, SequenceField, sequenceBoundUuid, IanaOf, ReasonOf, withColumnConstraints, getEntityPersistenceMeta, EntityBase, Auditable, Deletable, Clonable, SynchronizableField, SynchronizableFieldType, type UUID, type Decimal } from "../src/index.js";
import type { EntityMeta } from "@primebrick/core";
import { setCoreLogTransport, type CoreLogEntry } from "@primebrick/core";

@Entity("cc_rules", "job")
class CcRuleEntity {
  @Key() id!: bigint;
  @Unique() uuid!: UUID;
  @Column({ length: 200, nullable: false }) name!: string;
  @Column({ nullable: false }) event_subject!: string;
  @Column({ nullable: true }) filter?: unknown;
  @Column({ pgType: "jsonb", nullable: true }) payload_map?: unknown;
  @Column({ length: 10, nullable: false, defaultSql: "'user'" }) execution_context!: string;
  @Column({ nullable: false }) enabled!: boolean;
}

const baseMeta = (): EntityMeta => ({
  entity: "cc_rule",
  translation_key: "cc_rule",
  uid: "uuid",
  display_field: "name",
  columns: [
    { key: "name", label_key: "x.name", type: "text", order: 10 },
    { key: "event_subject", label_key: "x.event_subject", type: "text", order: 20 },
    { key: "filter", label_key: "x.filter", type: "text", order: 30 },
    { key: "payload_map", label_key: "x.payload_map", type: "text", order: 35 },
    { key: "execution_context", label_key: "x.lane", type: "badge", order: 40 },
    { key: "enabled", label_key: "x.enabled", type: "boolean", order: 50 },
  ],
});

describe("withColumnConstraints", () => {
  it("injects nullable / max_length / pg_type derived from the entity class", () => {
    const out = withColumnConstraints(baseMeta(), CcRuleEntity);
    const byKey = Object.fromEntries(out.columns.map((c) => [c.key, c]));
    expect(byKey.name).toMatchObject({ nullable: false, max_length: 200 });
    expect(byKey.event_subject).toMatchObject({ nullable: false });
    expect(byKey.event_subject?.max_length).toBeUndefined(); // text — no length
    expect(byKey.filter).toMatchObject({ nullable: true });
    expect(byKey.execution_context).toMatchObject({ nullable: false, max_length: 10 });
    for (const c of out.columns) expect(typeof c.pg_type).toBe("string");
  });

  it("throws when an authored column restates a derived prop", () => {
    const meta = baseMeta();
    meta.columns[0] = { ...meta.columns[0]!, max_length: 999 } as never;
    expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/restates derived prop/);
  });

  it("served `default` — constant `defaultSql` is derived to the column's wire type", () => {
    @Entity("cc_def", "job")
    class CcDefaultEntity {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Column({ nullable: false, jsType: "bigint", defaultSql: "1" }) step!: bigint;
      @Column({ nullable: false, defaultSql: "'user'" }) lane!: string;
      @Column({ nullable: false, defaultSql: "false" }) enabled!: boolean;
      @Column({ nullable: false, defaultSql: "now()" }) stamp!: Date;
      @Column({ nullable: false, jsType: "bigint", defaultSql: "'7'" }) quoted_int!: bigint;
    }
    const meta: EntityMeta = {
      entity: "cc_def",
      translation_key: "cc_def",
      uid: "uuid",
      display_field: "step",
      columns: [
        { key: "step", label_key: "x.step", type: "number", order: 10 },
        { key: "lane", label_key: "x.lane", type: "text", order: 20 },
        { key: "enabled", label_key: "x.enabled", type: "boolean", order: 30 },
        { key: "stamp", label_key: "x.stamp", type: "datetime", order: 40 },
        { key: "quoted_int", label_key: "x.quoted_int", type: "number", order: 50 },
      ],
    };
    const byKey = Object.fromEntries(withColumnConstraints(meta, CcDefaultEntity).columns.map((c) => [c.key, c]));
    expect(byKey.step?.default).toBe(1n);            // int8 literal → bigint
    expect(byKey.lane?.default).toBe("user");        // quoted literal → string
    expect(byKey.enabled?.default).toBe(false);      // boolean literal → boolean
    expect(byKey.quoted_int?.default).toBe(7n);      // '7' on int8 → typed, not raw string
    expect(byKey.stamp?.default).toBeUndefined();    // volatile expr → never a form prefill
  });

  it("served `default` — an AUTHORED `default` is the legal override and is never stomped", () => {
    @Entity("cc_def2", "job")
    class CcDefaultOverrideEntity {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Column({ nullable: false, jsType: "bigint", defaultSql: "1" }) step!: bigint;
    }
    const meta: EntityMeta = {
      entity: "cc_def2",
      translation_key: "cc_def2",
      uid: "uuid",
      display_field: "step",
      columns: [{ key: "step", label_key: "x.step", type: "number", order: 10, default: 5n }],
    };
    const byKey = Object.fromEntries(withColumnConstraints(meta, CcDefaultOverrideEntity).columns.map((c) => [c.key, c]));
    expect(byKey.step?.default).toBe(5n);
  });

  it("display_field convention — required + min_length 5 + max_length 255 on a nullable text column", () => {
    @Entity("cc_customer", "crm")
    class CcCustomerEntity {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Column({ nullable: true }) display_name?: string;
      @Column({ nullable: false }) code!: string;
    }
    const meta: EntityMeta = {
      entity: "cc_customer",
      translation_key: "cc_customer",
      uid: "uuid",
      display_field: "display_name",
      columns: [
        { key: "display_name", label_key: "x.display_name", type: "text", order: 10 },
        { key: "code", label_key: "x.code", type: "text", order: 20 },
      ],
    };
    const out = withColumnConstraints(meta, CcCustomerEntity);
    const byKey = Object.fromEntries(out.columns.map((c) => [c.key, c]));
    // nullable:true is a PHYSICAL fact, not a vote on requiredness — the
    // display_field write contract is required regardless.
    expect(byKey.display_name).toMatchObject({ nullable: false, min_length: 5, max_length: 255 });
    // Siblings are untouched.
    expect(byKey.code?.min_length).toBeUndefined();
    expect(byKey.code?.max_length).toBeUndefined();
  });

  it("display_field convention — @Column length wins over the 255 default; authored min_length wins over 5", () => {
    const meta = baseMeta();
    meta.columns[0] = { ...meta.columns[0]!, min_length: 10 } as never;
    const out = withColumnConstraints(meta, CcRuleEntity);
    const byKey = Object.fromEntries(out.columns.map((c) => [c.key, c]));
    expect(byKey.name).toMatchObject({ nullable: false, min_length: 10, max_length: 200 });
  });

  it("display_field convention — calculated display_fields are exempt (never on the wire)", () => {
    @Entity("cc_run", "job")
    class CcRunEntity {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Column({ pgType: "uuid", nullable: false }) trigger_uuid!: UUID;
      @Calculated(`COALESCE((SELECT jt.name FROM job.cc_triggers jt WHERE jt.uuid = {self}.trigger_uuid), {self}.trigger_uuid::text)`, {
        pgType: "text",
        nullable: true,
      })
      trigger?: string;
    }
    const meta: EntityMeta = {
      entity: "cc_run",
      translation_key: "cc_run",
      uid: "uuid",
      display_field: "trigger",
      columns: [
        { key: "trigger", label_key: "x.trigger", type: "ref", kind: "calculated", order: 10 },
        { key: "trigger_uuid", label_key: "x.trigger_uuid", type: "text", order: 20 },
      ],
    };
    const out = withColumnConstraints(meta, CcRunEntity);
    const byKey = Object.fromEntries(out.columns.map((c) => [c.key, c]));
    expect(byKey.trigger).toMatchObject({ kind: "calculated", nullable: true });
    expect(byKey.trigger?.min_length).toBeUndefined();
    expect(byKey.trigger?.max_length).toBeUndefined();
  });

  it("display_field convention — throws when @Column omits `nullable` (the default is not a declaration)", () => {
    @Entity("cc_df_default", "crm")
    class CcDfDefaultEntity {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Column({ length: 200 }) display_name!: string;
    }
    const meta: EntityMeta = {
      entity: "cc_df_default",
      translation_key: "cc_df_default",
      uid: "uuid",
      display_field: "display_name",
      columns: [{ key: "display_name", label_key: "x.display_name", type: "text", order: 10 }],
    };
    expect(() => withColumnConstraints(meta, CcDfDefaultEntity)).toThrow(
      /CcDfDefaultEntity.*display_field "display_name" does not declare nullability/s,
    );
  });

  it("display_field convention — throws on an implicit (undecorated) display_field column", () => {
    @Entity("cc_df_implicit", "crm")
    class CcDfImplicitEntity {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      display_name!: string;
    }
    const meta: EntityMeta = {
      entity: "cc_df_implicit",
      translation_key: "cc_df_implicit",
      uid: "uuid",
      display_field: "display_name",
      columns: [{ key: "display_name", label_key: "x.display_name", type: "text", order: 10 }],
    };
    expect(() => withColumnConstraints(meta, CcDfImplicitEntity)).toThrow(
      /does not declare nullability/,
    );
  });

  it("display_field convention — @Unique-injected nullable is not a declaration", () => {
    @Entity("cc_df_unique", "crm")
    class CcDfUniqueEntity {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Unique() @Column({ length: 60 }) code!: string;
    }
    const meta: EntityMeta = {
      entity: "cc_df_unique",
      translation_key: "cc_df_unique",
      uid: "uuid",
      display_field: "code",
      columns: [{ key: "code", label_key: "x.code", type: "text", order: 10 }],
    };
    expect(() => withColumnConstraints(meta, CcDfUniqueEntity)).toThrow(
      /does not declare nullability/,
    );
  });

  it("display_field convention — explicit nullable:false and nullable:true both pass", () => {
    @Entity("cc_df_explicit", "crm")
    class CcDfExplicitEntity {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Column({ length: 100, nullable: false }) code!: string;
      @Column({ nullable: true }) display_name?: string;
    }
    for (const display_field of ["code", "display_name"] as const) {
      const meta: EntityMeta = {
        entity: "cc_df_explicit",
        translation_key: "cc_df_explicit",
        uid: "uuid",
        display_field,
        columns: [
          { key: "code", label_key: "x.code", type: "text", order: 10 },
          { key: "display_name", label_key: "x.display_name", type: "text", order: 20 },
        ],
      };
      const out = withColumnConstraints(meta, CcDfExplicitEntity);
      const byKey = Object.fromEntries(out.columns.map((c) => [c.key, c]));
      // served write contract is identical either way — the authored
      // physical fact is respected, not silently rewritten.
      expect(byKey[display_field]).toMatchObject({ nullable: false, min_length: 5 });
    }
  });

  it("throws on a non-virtual column key missing from the entity class", () => {
    const meta = baseMeta();
    meta.columns.push({ key: "ghost_field", label_key: "x.ghost", type: "text", order: 60 });
    expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/no matching column/);
  });

  it("lets explicitly-virtual columns through untouched", () => {
    const meta = baseMeta();
    meta.columns.push({
      key: "run_stats", label_key: "x.stats", type: "sparkline", order: 60,
      kind: "virtual",
      sparkline: { endpoint: "/actions/x", request_field: "k", row_key: "k", series: [] },
    } as never);
    const out = withColumnConstraints(meta, CcRuleEntity);
    const stats = out.columns.find((c) => c.key === "run_stats");
    expect(stats?.nullable).toBeUndefined();
    expect(stats?.pg_type).toBeUndefined();
  });

  it("throws when a virtual column forces a query flag on", () => {
    const meta = baseMeta();
    meta.columns.push({
      key: "run_stats", label_key: "x.stats", type: "sparkline", order: 60,
      kind: "virtual", sortable: true,
    } as never);
    expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/virtual column "run_stats" forces sortable:true/);
  });

  it("throws on an options_source outside the closed vocabulary", () => {
    const meta = baseMeta();
    meta.columns[1] = { ...meta.columns[1]!, options_source: "bogus.src" } as never;
    expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/options_source "bogus.src" is not a declared vocabulary/);
  });

  it("throws on census options_source + allow_create:true (closed vocabulary)", () => {
    const meta = baseMeta();
    meta.columns[1] = { ...meta.columns[1]!, options_source: "census.emits", allow_create: true };
    expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/allow_create:true on a closed options_source/);
  });

  it("accepts census options_source with allow_create absent/false", () => {
    const meta = baseMeta();
    meta.columns[1] = { ...meta.columns[1]!, options_source: "census.emits" };
    const out = withColumnConstraints(meta, CcRuleEntity);
    expect(out.columns.find((c) => c.key === "event_subject")?.options_source).toBe("census.emits");
  });

  it("throws when kind:\"calculated\" has no @Calculated prop on the class", () => {
    const meta = baseMeta();
    meta.columns.push({ key: "ghost_calc", label_key: "x.gc", type: "number", order: 60, kind: "calculated" });
    expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/no @Calculated property/);
  });

  it("accepts kind:\"calculated\" backed by a @Calculated prop and auto-derives undeclared ones", () => {
    @Entity("cc_calc", "job")
    class CcCalcEntity {
      @Key() id!: bigint;
      @Column({ nullable: false }) name!: string;
      @Calculated(`(SELECT 'x' WHERE {self}.id IS NOT NULL)`) ghost?: string;
      @Calculated(`(SELECT count(*) FROM job.cc_calc)` , { sqlName: "total_count" }) total?: number;
    }
    const meta: EntityMeta = {
      entity: "cc_calc", translation_key: "cc_calc", uid: "id",
      display_field: "name",
      columns: [
        { key: "name", label_key: "x.name", type: "text", order: 10 },
        { key: "total_count", label_key: "x.total", type: "number", order: 20, kind: "calculated" },
      ],
    };
    const out = withColumnConstraints(meta, CcCalcEntity);
    const byKey = Object.fromEntries(out.columns.map((c) => [c.key, c]));
    expect(byKey.total_count?.kind).toBe("calculated");
    // undeclared @Calculated prop auto-derives as a hidden calculated column
    expect(byKey.ghost).toMatchObject({ kind: "calculated", default_visible: false });
  });

  it("injects declared pgType/nullable onto calculated columns — authored and auto-derived", () => {
    @Entity("cc_calc_typed", "job")
    class CcCalcTypedEntity {
      @Key() id!: bigint;
      @Column({ nullable: false }) name!: string;
      @Calculated(`(SELECT count(*)::int FROM job.cc_calc_typed)`, { pgType: "int4" })
      run_count?: number;
      @Calculated(`(SELECT max(c.created_at) FROM job.cc_calc_typed c)`, { pgType: "timestamptz", nullable: true })
      latest_at?: Date;
      @Calculated(`(SELECT 'x')`) ghost?: string;
    }
    const meta: EntityMeta = {
      entity: "cc_calc_typed", translation_key: "cc_calc_typed", uid: "id",
      display_field: "name",
      columns: [
        { key: "name", label_key: "x.name", type: "text", order: 10 },
        // authored `type` may refine the display format (ref_count over int4)
        { key: "run_count", label_key: "x.runs", type: "ref_count", order: 20, kind: "calculated" },
      ],
    };
    const out = withColumnConstraints(meta, CcCalcTypedEntity);
    const byKey = Object.fromEntries(out.columns.map((c) => [c.key, c]));
    // authored: pg_type/nullable injected from the class, authored type kept
    expect(byKey.run_count).toMatchObject({ kind: "calculated", type: "ref_count", pg_type: "int4", nullable: false });
    // auto-derived: type resolved from declared pgType, nullable honest
    expect(byKey.latest_at).toMatchObject({ kind: "calculated", type: "datetime", pg_type: "timestamptz", nullable: true });
    // undeclared pgType → "text" as before, nullable false
    expect(byKey.ghost).toMatchObject({ kind: "calculated", type: "text", nullable: false });
  });

  it("rejects authored nullable/pg_type on calculated columns — the class declares them", () => {
    @Entity("cc_calc_restate", "job")
    class CcCalcRestateEntity {
      @Key() id!: bigint;
      @Column({ nullable: false }) name!: string;
      @Calculated(`(SELECT count(*)::int FROM job.cc_calc_restate)`, { pgType: "int4", nullable: true })
      n?: number;
    }
    const meta: EntityMeta = {
      entity: "cc_calc_restate", translation_key: "cc_calc_restate", uid: "id",
      display_field: "name",
      columns: [
        { key: "name", label_key: "x.name", type: "text", order: 10 },
        { key: "n", label_key: "x.n", type: "number", order: 20, kind: "calculated", nullable: true },
      ],
    };
    expect(() => withColumnConstraints(meta, CcCalcRestateEntity)).toThrow(/authors.*nullable/);
  });
});

// ── Class → meta completeness (auto-derivation) ────────────────────────────

@Entity("cc_jobs", "job")
class CcJobEntity extends Deletable(Auditable(EntityBase)) {
  @Key() id!: bigint;
  @Unique() uuid!: UUID;
  @Column({ nullable: false }) name!: string;
  @Column({ nullable: true }) payload_map?: unknown;
}

const auditableMeta = (): EntityMeta => ({
  entity: "cc_job",
  translation_key: "cc_job",
  entities_ns: "job",
  uid: "uuid",
  display_field: "name",
  columns: [
    { key: "name", label_key: "job.entities.cc_job.fields.name", type: "text", order: 10 },
  ],
});

describe("withColumnConstraints — class→meta auto-derivation", () => {
  it("auto-derives every physical column missing from meta (audit, delete, uuid, version) — PK `id` is never emitted", () => {
    const out = withColumnConstraints(auditableMeta(), CcJobEntity);
    const keys = out.columns.map((c) => c.key);
    for (const k of ["uuid", "name", "created_at", "created_by", "updated_at", "updated_by", "version", "deleted_at", "deleted_by", "payload_map"]) {
      expect(keys, `missing ${k}`).toContain(k);
    }
    // physical PK is joins/fkey-only — never part of the FE contract
    expect(keys).not.toContain("id");
    const byKey = Object.fromEntries(out.columns.map((c) => [c.key, c]));
    // system cols: hidden-by-default, audited group, i18n key by convention
    expect(byKey.created_by).toMatchObject({ audited: true, default_visible: false, label_key: "system.common.fields.created_by" });
    expect(byKey.deleted_at).toMatchObject({ audited: true, default_visible: false, type: "datetime" });
    expect(byKey.uuid).toMatchObject({ order: -1, sticky: true, default_visible: false });
    expect(byKey.version).toMatchObject({ type: "number", audited: true });
    // non-declared field is auto-derived hidden-by-default
    expect(byKey.payload_map).toMatchObject({ default_visible: false });
    // derived physical props still injected
    expect(typeof byKey.created_by?.pg_type).toBe("string");
    expect(byKey.uuid?.managed).toBeUndefined(); // unique ≠ key
  });

  it("manual @Key stays client-writable (no managed)", () => {
    @Entity("cc_manual", "job")
    class CcManualEntity {
      @Key({ generated: "manual" }) code!: string;
      @Column({ nullable: false }) name!: string;
    }
    const meta: EntityMeta = {
      entity: "cc_manual", translation_key: "cc_manual", uid: "code",
      display_field: "name",
      columns: [{ key: "name", label_key: "x.name", type: "text", order: 10 }],
    };
    const out = withColumnConstraints(meta, CcManualEntity);
    const code = out.columns.find((c) => c.key === "code");
    expect(code?.managed).toBeUndefined();
    expect(code?.nullable).toBe(false);
  });

  it("throws when a column authors managed (class-owned derived prop)", () => {
    const meta = baseMeta();
    meta.columns[0] = { ...meta.columns[0]!, managed: true } as never;
    expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/authors managed/);
  });

  it("`hidden: true` suppresses a physical column entirely (no emission, no derivation)", () => {
    const meta = auditableMeta();
    meta.columns.push({ key: "payload_map", label_key: "x", type: "text", order: 20, hidden: true });
    const out = withColumnConstraints(meta, CcJobEntity);
    expect(out.columns.map((c) => c.key)).not.toContain("payload_map");
  });

  it("authored column wins over derivation (dedupe by key)", () => {
    const meta = auditableMeta();
    meta.columns.push({ key: "created_at", label_key: "custom.label", type: "datetime", order: 70, default_visible: true });
    const out = withColumnConstraints(meta, CcJobEntity);
    const createdAt = out.columns.filter((c) => c.key === "created_at");
    expect(createdAt).toHaveLength(1);
    expect(createdAt[0]).toMatchObject({ label_key: "custom.label", order: 70, default_visible: true });
  });
});

// ── System-column contract: facts are class-owned, semantics authorable ────
describe("withColumnConstraints — system column enforcement", () => {
  it("derived version is numeric: filterable, never searchable/sortable (optimistic-lock counter)", () => {
    const out = withColumnConstraints(auditableMeta(), CcJobEntity);
    const v = out.columns.find((c) => c.key === "version");
    expect(v).toMatchObject({
      type: "number", audited: true, default_visible: false,
      searchable: false, sortable: false,
      label_key: "system.common.fields.version",
    });
    // filterable is ON (absent flag = default ON — "changed since" filters)
    expect(v?.filterable ?? true).toBe(true);
  });

  it("audit datetimes are unsearchable; actor columns fully queryable + audit.actors vocab", () => {
    const out = withColumnConstraints(auditableMeta(), CcJobEntity);
    const byKey = Object.fromEntries(out.columns.map((c) => [c.key, c]));
    for (const k of ["created_at", "updated_at", "deleted_at"])
      expect(byKey[k]?.searchable).toBe(false);
    // actors: every flag ON (absent = ON) — uuid resolves `*_display_name`
    // via the DAL user_profile join, so they sort and search like labels
    for (const k of ["created_by", "updated_by", "deleted_by"]) {
      expect(byKey[k]?.options_source).toBe("audit.actors");
      for (const f of ["filterable", "searchable", "sortable"] as const)
        expect(byKey[k]?.[f] ?? true).toBe(true);
    }
  });

  it("throws when a system column authors a type contradicting the entity class", () => {
    const meta = auditableMeta();
    // version is int on the class — declaring it "text" is a physical lie
    meta.columns.push({ key: "version", label_key: "x", type: "text", order: 20 });
    expect(() => withColumnConstraints(meta, CcJobEntity)).toThrow(/system column "version" authors type/);
  });

  it("tolerates an authored system-column type that matches the derived type", () => {
    const meta = auditableMeta();
    meta.columns.push({ key: "created_at", label_key: "x", type: "datetime", order: 20, default_visible: true });
    const out = withColumnConstraints(meta, CcJobEntity);
    expect(out.columns.filter((c) => c.key === "created_at")).toHaveLength(1);
  });

  it("system column 'kind' is rejected by the physical-column kind check", () => {
    const meta = auditableMeta();
    meta.columns.push({ key: "version", label_key: "x", type: "number", order: 20, kind: "calculated" });
    expect(() => withColumnConstraints(meta, CcJobEntity)).toThrow(/physical column "version" declares kind/);
  });

  it.each(["options_source", "allow_create", "ref", "reverse_ref", "audited", "widget",
           "uom", "unsigned", "depends_on", "pattern", "min_length", "min", "max",
           "json_schema", "badge", "sparkline"])(
    "throws when a system column authors forbidden prop '%s'",
    (prop) => {
      const meta = auditableMeta();
      const extra: Record<string, unknown> = {};
      if (prop === "options_source") extra.options_source = "audit.actors";
      else if (prop === "ref") extra.ref = { entity: "user_profile" };
      else if (prop === "reverse_ref") extra.reverse_ref = { entity: "x", filter_field: "y" };
      else if (prop === "uom") extra.uom = { kind: "percent" };
      else if (prop === "depends_on") extra.depends_on = { field: "name" };
      else if (prop === "badge") extra.badge = { values: {} };
      else if (prop === "json_schema") extra.json_schema = {};
      else if (prop === "sparkline") extra.sparkline = { endpoint: "/a", request_field: "b", row_key: "c", series: [] };
      else if (prop === "pattern") extra.pattern = "^[a-z]+$";
      else if (["min", "max", "min_length"].includes(prop)) extra[prop] = 5;
      else extra[prop] = true;
      meta.columns.push({ key: "version", label_key: "x", type: "number", order: 20, ...extra } as never);
      expect(() => withColumnConstraints(meta, CcJobEntity)).toThrow(/system column "version" authors/);
    },
  );

  it("permits label_key overrides on system columns (domain relabeling)", () => {
    const meta = auditableMeta();
    meta.columns.push({ key: "created_at", label_key: "x.entities.cc_job.fields.started_at", type: "datetime", order: 20, default_visible: true });
    const out = withColumnConstraints(meta, CcJobEntity);
    const ca = out.columns.find((c) => c.key === "created_at");
    expect(ca).toMatchObject({ label_key: "x.entities.cc_job.fields.started_at", audited: true });
  });

  it("permits query-flag narrowing and visibility overrides on system columns", () => {
    const meta = auditableMeta();
    // uuid derives all-ON — authored `searchable:false` is a real narrowing, not a restatement
    meta.columns.push({ key: "uuid", label_key: "system.common.fields.uuid", type: "text", order: -1, sticky: true, searchable: false });
    // visibility override stays legal — on NON-uid system columns (the uid
    // contract pins default_visible:false; see identity-contract describe)
    meta.columns.push({ key: "created_at", label_key: "x.ca", type: "datetime", order: 20, default_visible: true });
    const out = withColumnConstraints(meta, CcJobEntity);
    const uuid = out.columns.find((c) => c.key === "uuid");
    expect(uuid).toMatchObject({ searchable: false, default_visible: false, sticky: true });
    expect(uuid?.filterable ?? true).toBe(true); // still ON (absent = ON)
    expect(out.columns.find((c) => c.key === "created_at")?.default_visible).toBe(true);
  });

  it("hidden:true suppresses a system column entirely", () => {
    const meta = auditableMeta();
    meta.columns.push({ key: "version", label_key: "x", type: "number", order: 20, hidden: true });
    const out = withColumnConstraints(meta, CcJobEntity);
    expect(out.columns.map((c) => c.key)).not.toContain("version");
  });

  it("throws when a meta column authors the physical PK (joins/fkey only — never FE/API)", () => {
    const meta = auditableMeta();
    meta.columns.push({ key: "id", label_key: "x", type: "number", order: 20 });
    expect(() => withColumnConstraints(meta, CcJobEntity)).toThrow(/system column "id"/);
  });

  it("throws when an authored query flag restates the derived default", () => {
    const meta = auditableMeta();
    // created_at derives sortable:true (datetime) — authoring it again is dead weight
    meta.columns.push({ key: "created_at", label_key: "x", type: "datetime", order: 20, sortable: true });
    expect(() => withColumnConstraints(meta, CcJobEntity)).toThrow(/authors sortable:true/);
  });

  it("permits authored flags that narrow a derived ON (or flip a derived OFF)", () => {
    const meta = auditableMeta();
    meta.columns.push({ key: "created_at", label_key: "x", type: "datetime", order: 20, filterable: false });
    const out = withColumnConstraints(meta, CcJobEntity);
    const ca = out.columns.find((c) => c.key === "created_at");
    expect(ca?.filterable).toBe(false);
    expect(ca?.sortable ?? true).toBe(true); // narrowing one flag leaves the others ON
  });
});

// ── uom / unsigned contract ─────────────────────────────────────────────
describe("uom + unsigned constraints", () => {
	@Entity("cc_priced", "job")
	class CcPricedEntity {
		@Column({ nullable: false }) amount!: number; // float8 → kind number
		@Column({ length: 3, nullable: false }) amount_currency!: string; // uom sibling
		@Column({ nullable: true }) qty?: Decimal; // numeric → kind decimal
		@Column({ length: 4, nullable: true }) qty_uom?: string;
	}

	// No `uid` — the fixture exercises uom semantics only (a uid would get
	// the order:-1 identity contract, irrelevant here). display_field keeps
	// the pin derivation satisfied.
	const pricedMeta = (cols: Partial<import("@primebrick/core").MetaColumn>[]): EntityMeta => ({
		entity: "cc_priced", translation_key: "cc_priced",
		display_field: "amount",
		columns: cols.map((c, i) => ({
			key: "amount", label_key: "x", type: "number", order: i + 1, ...c,
		})) as import("@primebrick/core").MetaColumn[],
	}) as unknown as EntityMeta;

	it("percent uom needs no sibling field", () => {
		const meta = pricedMeta([{ uom: { kind: "percent" } }]);
		expect(() => withColumnConstraints(meta, CcPricedEntity)).not.toThrow();
	});

	it("percent uom with a declared field throws (transform-only)", () => {
		const meta = pricedMeta([{ uom: { kind: "percent", field: "amount_currency" } as never }]);
		expect(() => withColumnConstraints(meta, CcPricedEntity)).toThrow(/uom:"percent" declares a sibling field/);
	});

	it("currency uom without a physical sibling field throws", () => {
		const meta = pricedMeta([{ uom: { kind: "currency", field: "nope_currency" } }]);
		expect(() => withColumnConstraints(meta, CcPricedEntity)).toThrow(/must name a physical column/);
	});

	it("currency uom with a real sibling passes", () => {
		const meta = pricedMeta([{ uom: { kind: "currency", field: "amount_currency" } }]);
		expect(() => withColumnConstraints(meta, CcPricedEntity)).not.toThrow();
	});

	it("currency uom with a bogus source throws", () => {
		const meta = pricedMeta([{ uom: { kind: "currency", field: "amount_currency", source: "bogus" as never } }]);
		expect(() => withColumnConstraints(meta, CcPricedEntity)).toThrow(/not a declared vocabulary/);
	});

	it("custom uom requires a valid source", () => {
		const meta = pricedMeta([{ uom: { kind: "custom", field: "qty_uom", source: "nope" as never } }]);
		expect(() => withColumnConstraints(meta, CcPricedEntity)).toThrow(/no valid source/);
		const ok = pricedMeta([
			{},
			{ key: "qty", type: "number", uom: { kind: "custom", field: "qty_uom", source: { entity: "uom" } } },
		]);
		expect(() => withColumnConstraints(ok, CcPricedEntity)).not.toThrow();
	});

	it("category kind fixed unit needs no sibling", () => {
		const meta = pricedMeta([{ uom: { kind: "time", unit: "millisecond" } }]);
		expect(() => withColumnConstraints(meta, CcPricedEntity)).not.toThrow();
	});

	it("category kind unit outside the Intl-sanctioned list throws", () => {
		const meta = pricedMeta([{ uom: { kind: "time", unit: "parsec" } as never }]);
		expect(() => withColumnConstraints(meta, CcPricedEntity)).toThrow(/not an Intl-sanctioned unit/);
	});

	it("category kind unit from a different category throws", () => {
		const meta = pricedMeta([{ uom: { kind: "time", unit: "kilogram" } as never }]);
		expect(() => withColumnConstraints(meta, CcPricedEntity)).toThrow(/belongs to a different category/);
	});

	it("category kind with neither unit nor field throws", () => {
		const meta = pricedMeta([{ uom: { kind: "volume" } as never }]);
		expect(() => withColumnConstraints(meta, CcPricedEntity)).toThrow(/exactly one of unit \| field/);
	});

	it("category kind with both unit and field throws", () => {
		const meta = pricedMeta([{ uom: { kind: "time", unit: "millisecond", field: "qty_uom" } as never }]);
		expect(() => withColumnConstraints(meta, CcPricedEntity)).toThrow(/exactly one of unit \| field/);
	});

	it("category kind per-row field must name a physical sibling", () => {
		const meta = pricedMeta([{ uom: { kind: "length", field: "nope_uom" } }]);
		expect(() => withColumnConstraints(meta, CcPricedEntity)).toThrow(/must name a physical column/);
		const ok = pricedMeta([{ uom: { kind: "length", field: "qty_uom" } }]);
		expect(() => withColumnConstraints(ok, CcPricedEntity)).not.toThrow();
	});

	it("custom unit (fixed Intl unit) now throws — category kinds own it", () => {
		const meta = pricedMeta([{ uom: { kind: "custom", unit: "millisecond" } as never }]);
		expect(() => withColumnConstraints(meta, CcPricedEntity)).toThrow(/uom:"custom" declares unit/);
	});

	it("custom symbol-only (fixed arbitrary suffix) needs no sibling", () => {
		const meta = pricedMeta([{ uom: { kind: "custom", symbol: "pz" } }]);
		expect(() => withColumnConstraints(meta, CcPricedEntity)).not.toThrow();
	});

	it("custom field+source may carry symbol as adornment override", () => {
		const meta = pricedMeta([
			{ uom: { kind: "custom", field: "qty_uom", source: { entity: "uom" }, symbol: "pz" } },
		]);
		expect(() => withColumnConstraints(meta, CcPricedEntity)).not.toThrow();
	});

	it("custom field without source (or source without field) throws", () => {
		expect(() =>
			withColumnConstraints(pricedMeta([{ uom: { kind: "custom", field: "qty_uom" } as never }]), CcPricedEntity),
		).toThrow(/field without source/);
		expect(() =>
			withColumnConstraints(
				pricedMeta([{ uom: { kind: "custom", source: { entity: "uom" } } as never }]),
				CcPricedEntity,
			),
		).toThrow(/field without source/);
	});

	it("custom with neither field nor symbol throws", () => {
		const meta = pricedMeta([{ uom: { kind: "custom" } as never }]);
		expect(() => withColumnConstraints(meta, CcPricedEntity)).toThrow(/declares no unit source/);
	});

	it("unknown uom kind throws", () => {
		const meta = pricedMeta([{ uom: { kind: "bogus" } as never }]);
		expect(() => withColumnConstraints(meta, CcPricedEntity)).toThrow(/not a declared vocabulary/);
	});

	it("uom on a non-numeric column throws", () => {
		@Entity("cc_text", "job")
		class CcTextEntity {
			@Column({ nullable: false }) name!: string;
			@Column({ length: 3, nullable: false }) name_uom!: string;
		}
		const meta: EntityMeta = {
			entity: "cc_text", translation_key: "cc_text", uid: "name",
			display_field: "name",
			columns: [{
				key: "name", label_key: "x", type: "text", order: 1,
				uom: { kind: "custom", field: "name_uom", source: { entity: "uom" } },
			} as import("@primebrick/core").MetaColumn],
		} as unknown as EntityMeta;
		expect(() => withColumnConstraints(meta, CcTextEntity)).toThrow(/non-numeric column/);
	});

	it("unsigned on a non-numeric column throws", () => {
		const meta = baseMeta();
		meta.columns[0] = { ...meta.columns[0]!, unsigned: true } as never;
		expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/non-numeric column/);
	});

	it("unsigned on a numeric column passes", () => {
		const meta = pricedMeta([{ unsigned: true }]);
		expect(() => withColumnConstraints(meta, CcPricedEntity)).not.toThrow();
	});

	// ── depends_on ─────────────────────────────────────────────────────
	it("depends_on.field naming a non-physical column throws", () => {
		const meta = baseMeta();
		meta.columns[0] = {
			...meta.columns[0]!,
			depends_on: { field: "ghost_pivot" },
		} as never;
		expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/depends_on\.field "ghost_pivot" must name a physical column/);
	});

	it("depends_on.filter_field on a non-ref column throws", () => {
		const meta = baseMeta();
		meta.columns[0] = {
			...meta.columns[0]!,
			depends_on: { field: "event_subject", filter_field: "country" },
		} as never;
		expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/filter_field on type "text"/);
	});

	it("depends_on.filter_field on a ref column passes", () => {
		const meta = baseMeta();
		meta.columns[0] = {
			...meta.columns[0]!,
			type: "ref",
			ref: { entity: "legal_form" },
			depends_on: { field: "event_subject", filter_field: "event_subject" },
		} as never;
		expect(() => withColumnConstraints(meta, CcRuleEntity)).not.toThrow();
	});

	it("depends_on.control_prop on a ref column throws", () => {
		const meta = baseMeta();
		meta.columns[0] = {
			...meta.columns[0]!,
			type: "ref",
			ref: { entity: "contact_type" },
			depends_on: { field: "event_subject", control_prop: "value_kind" },
		} as never;
		expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/control_prop on a type:"ref" column/);
	});

	it("prop-reading facets require a ref-declared pivot", () => {
		const meta = baseMeta();
		// pivot `event_subject` is a plain text column — prop reads need its ROW
		meta.columns[0] = {
			...meta.columns[0]!,
			depends_on: { field: "event_subject", control_prop: "value_kind" },
		} as never;
		expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/must be declared type:"ref" with ref\.entity/);
	});

	it("disabled_when.prop requires a ref-declared pivot too", () => {
		const meta = baseMeta();
		meta.columns[0] = {
			...meta.columns[0]!,
			depends_on: { field: "event_subject", disabled_when: { equals: "private" } },
		} as never;
		expect(() => withColumnConstraints(meta, CcRuleEntity)).not.toThrow();
		meta.columns[0] = {
			...meta.columns[0]!,
			depends_on: { field: "event_subject", disabled_when: { prop: "code", equals: "private" } },
		} as never;
		expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/must be declared type:"ref" with ref\.entity/);
	});

	it("prop facets pass when the pivot is a declared ref column", () => {
		const meta = baseMeta();
		meta.columns[1] = {
			...meta.columns[1]!,
			type: "ref",
			ref: { entity: "customer_type" },
		} as never;
		meta.columns[0] = {
			...meta.columns[0]!,
			depends_on: { field: "event_subject", disabled_when: { prop: "code", equals: "private" } },
		} as never;
		expect(() => withColumnConstraints(meta, CcRuleEntity)).not.toThrow();
	});

	it("a hidden pivot is legal for record-reading gates (set/equals)", () => {
		const meta = baseMeta();
		meta.columns[1] = { ...meta.columns[1]!, hidden: true } as never; // event_subject
		meta.columns[0] = {
			...meta.columns[0]!,
			depends_on: { field: "event_subject", disabled_when: { set: true } },
		} as never;
		expect(() => withColumnConstraints(meta, CcRuleEntity)).not.toThrow();
		meta.columns[0] = {
			...meta.columns[0]!,
			depends_on: { field: "event_subject", disabled_when: { equals: "x" } },
		} as never;
		expect(() => withColumnConstraints(meta, CcRuleEntity)).not.toThrow();
	});

	it("a hidden pivot still rejects interactive facets (filter_field/control_prop/prop)", () => {
		const mkMeta = (): EntityMeta => {
			const meta = baseMeta();
			meta.columns[1] = { ...meta.columns[1]!, hidden: true } as never; // event_subject
			return meta;
		};
		const depMeta = mkMeta();
		depMeta.columns[0] = {
			...depMeta.columns[0]!,
			type: "ref",
			ref: { entity: "legal_form" },
			depends_on: { field: "event_subject", filter_field: "event_subject" },
		} as never;
		expect(() => withColumnConstraints(depMeta, CcRuleEntity)).toThrow(/names a hidden column/);
		const propMeta = mkMeta();
		propMeta.columns[0] = {
			...propMeta.columns[0]!,
			depends_on: { field: "event_subject", disabled_when: { prop: "code", equals: "x" } },
		} as never;
		expect(() => withColumnConstraints(propMeta, CcRuleEntity)).toThrow(/names a hidden column/);
	});

	// ── searchable — the served flag resolves against the PHYSICAL pg
	//    type (the same TEXTLIKE set the wire search_in allowlist derives
	//    from) — intent and physics can never diverge ──────────────────
	it("an undeclared searchable flag on a jsonb column emits searchable:false", () => {
		// `payload_map` persists as jsonb — ILIKE-incapable, so the served
		// flag is forced off and the column never enters search_in.
		const out = withColumnConstraints(baseMeta(), CcRuleEntity);
		const mapCol = out.columns.find((c) => c.key === "payload_map");
		expect(mapCol?.searchable).toBe(false);
		// …while the textlike sibling keeps the searchable default.
		expect(out.columns.find((c) => c.key === "event_subject")?.searchable).not.toBe(false);
	});

	it("authored searchable:false on a jsonb column is restatement drift and throws", () => {
		const meta = baseMeta();
		meta.columns[3] = { ...meta.columns[3]!, searchable: false } as never; // payload_map — jsonb
		expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/the derived default/);
	});

	it("authored searchable:true on a jsonb column is a construction error", () => {
		const meta = baseMeta();
		meta.columns[3] = { ...meta.columns[3]!, searchable: true } as never; // payload_map — jsonb
		expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/non-ILIKE-safe/);
	});

	it("authored searchable:false on a textlike column remains a legal narrowing", () => {
		const meta = baseMeta();
		meta.columns[1] = { ...meta.columns[1]!, searchable: false } as never; // event_subject — varchar
		const out = withColumnConstraints(meta, CcRuleEntity);
		expect(out.columns.find((c) => c.key === "event_subject")?.searchable).toBe(false);
	});

	// ── ref.value_field — non-uid stored values can't detail-link ──────
	it("ref.value_field with route:'detail' (default) throws", () => {
		const meta = baseMeta();
		meta.columns[0] = {
			...meta.columns[0]!,
			type: "ref",
			ref: { entity: "local_address", value_field: "id" },
		} as never;
		expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/cannot feed a \[param\] detail route/);
	});

	it("ref.value_field + route:'list' without filter_field throws", () => {
		const meta = baseMeta();
		meta.columns[0] = {
			...meta.columns[0]!,
			type: "ref",
			ref: { entity: "local_address", value_field: "id", route: "list" },
		} as never;
		expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/no filter_field/);
	});

	it("ref.value_field + route:'list' + filter_field passes", () => {
		const meta = baseMeta();
		meta.columns[0] = {
			...meta.columns[0]!,
			type: "ref",
			ref: { entity: "local_address", value_field: "id", route: "list", filter_field: "id" },
		} as never;
		expect(() => withColumnConstraints(meta, CcRuleEntity)).not.toThrow();
	});

	it("ref.value_field + route:'none' passes", () => {
		const meta = baseMeta();
		meta.columns[0] = {
			...meta.columns[0]!,
			type: "ref",
			ref: { entity: "local_address", value_field: "id", route: "none" },
		} as never;
		expect(() => withColumnConstraints(meta, CcRuleEntity)).not.toThrow();
	});

	// ── ref.route / ref.presentation — closed vocabularies ──────────────
	it("ref.route outside the closed vocabulary throws", () => {
		const meta = baseMeta();
		meta.columns[0] = {
			...meta.columns[0]!,
			type: "ref",
			ref: { entity: "local_address", route: "external" },
		} as never;
		expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/closed vocabulary/);
	});

	it("ref.presentation outside the closed vocabulary throws", () => {
		const meta = baseMeta();
		meta.columns[0] = {
			...meta.columns[0]!,
			type: "ref",
			ref: { entity: "local_address", presentation: "pill" },
		} as never;
		expect(() => withColumnConstraints(meta, CcRuleEntity)).toThrow(/closed vocabulary/);
	});

	it("ref.presentation 'badge' and 'link' pass", () => {
		for (const presentation of ["badge", "link"] as const) {
			const meta = baseMeta();
			meta.columns[0] = {
				...meta.columns[0]!,
				type: "ref",
				ref: { entity: "local_address", presentation },
			} as never;
			expect(() => withColumnConstraints(meta, CcRuleEntity)).not.toThrow();
		}
	});
});

// ── @Ref contract: the class owns served-meta refs, never authored ──────
describe("withColumnConstraints — @Ref decorator → served-meta ref", () => {
  it("audit actor columns auto-derive type:'ref' + the LAZY ref (per-row user|service verdict)", () => {
    const out = withColumnConstraints(auditableMeta(), CcJobEntity);
    const byKey = Object.fromEntries(out.columns.map((c) => [c.key, c]));
    for (const k of ["created_by", "updated_by", "deleted_by"]) {
      expect(byKey[k], `missing ${k}`).toMatchObject({
        type: "ref",
        audited: true,
        options_source: "audit.actors",
        // `system:<code>` writers resolve per-row through the audit-join
        // verdict projections — a static `ref.entity` could only name
        // user_profile and leave service writers undrillable.
        ref: { entity_field: `${k}_ref_entity`, key_field: `${k}_ref_key` },
      });
    }
  });

  it("an authored entry on a @Ref column keeps the injected ref (tuning only)", () => {
    const meta = auditableMeta();
    // Making the cell visible-by-default is a legit tune — `type` is a
    // required authored field and must restate the class-derived "ref".
    meta.columns.push({ key: "created_by", label_key: "x.creator", type: "ref", order: 60, default_visible: true } as never);
    const out = withColumnConstraints(meta, CcJobEntity);
    const createdBy = out.columns.find((c) => c.key === "created_by");
    expect(createdBy).toMatchObject({
      default_visible: true,
      label_key: "x.creator",
      type: "ref",
      ref: { entity_field: "created_by_ref_entity", key_field: "created_by_ref_key" },
    });
  });

  it("throws when an authored column restates or contradicts the @Ref contract", () => {
    const byRef = auditableMeta();
    byRef.columns.push({ key: "created_by", label_key: "x", order: 1, ref: { entity: "other" } } as never);
    expect(() => withColumnConstraints(byRef, CcJobEntity)).toThrow(/authors ref\/type/);

    const byType = auditableMeta();
    byType.columns.push({ key: "updated_by", label_key: "x", type: "text", order: 1 } as never);
    expect(() => withColumnConstraints(byType, CcJobEntity)).toThrow(/authors ref\/type/);
  });

  it("@Ref on a domain column emits the same contract (meta-only, no FK)", () => {
    @Entity("cc_ref_domain", "job")
    class CcRefDomainEntity {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Column({ nullable: true })
      @Ref("local_address")
      address_uuid?: string;
    }
    const meta: EntityMeta = {
      entity: "cc_ref_domain", translation_key: "cc_ref_domain", uid: "uuid",
      display_field: "address_uuid",
      columns: [
        { key: "uuid", label_key: "x", type: "text" },
        // the R7.3 pin contract: the display_field is authored explicit and
        // visible — auto-derived columns are hidden by default and a hidden
        // pinned identity is the forbidden triple
        { key: "address_uuid", label_key: "x", order: 5 } as never,
      ],
    };
    const out = withColumnConstraints(meta, CcRefDomainEntity);
    const addr = out.columns.find((c) => c.key === "address_uuid");
    expect(addr).toMatchObject({ type: "ref", ref: { entity: "local_address" } });
  });
});

// ── Canonical audit-section order — extras → pairs → clone triple → version ──
@Entity("cc_clone_jobs", "job")
class CcCloneJobEntity extends Clonable(Deletable(Auditable(EntityBase))) {
  @Key() id!: bigint;
  @Unique() uuid!: UUID;
  @Column({ nullable: false }) name!: string;
  @SynchronizableField(SynchronizableFieldType.LAST_SYNCED_AT)
  @Column({ nullable: true })
  last_synced_at?: Date;
}

const cloneMeta = (): EntityMeta => ({
  entity: "cc_clone_job",
  translation_key: "cc_clone_job",
  entities_ns: "job",
  uid: "uuid",
  display_field: "name",
  columns: [
    { key: "name", label_key: "job.entities.cc_clone_job.fields.name", type: "text", order: 10 },
  ],
});

describe("withColumnConstraints — canonical audit order", () => {
  it("emits extras → created pair → updated pair → deleted pair → clone triple → version last", () => {
    const out = withColumnConstraints(cloneMeta(), CcCloneJobEntity);
    const auditedKeys = out.columns
      .filter((c) => c.audited === true)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .map((c) => c.key);
    expect(auditedKeys).toEqual([
      "last_synced_at",
      "created_by", "created_at",
      "updated_by", "updated_at",
      "deleted_by", "deleted_at",
      "cloned_from", "cloned_at", "cloned_by",
      "version",
    ]);
    // version is unconditional last — the mixin-declaration position
    // (inside Auditable, before Deletable/Clonable fields) must not leak.
    const version = out.columns.find((c) => c.key === "version");
    expect(version?.order).toBe(Math.max(...out.columns.map((c) => c.order ?? 0)));
  });

  it("@SynchronizableField marks audited by construction — derived AND declared paths", () => {
    const out = withColumnConstraints(cloneMeta(), CcCloneJobEntity);
    const sync = out.columns.find((c) => c.key === "last_synced_at");
    expect(sync?.audited).toBe(true);
    // extras band: first of the audit block, before created_by's rank.
    const createdBy = out.columns.find((c) => c.key === "created_by");
    expect(sync?.order).toBeLessThan(createdBy?.order ?? 0);
  });

  it("authored audited column without order joins the extras band; authored order wins (escape hatch)", () => {
    const meta = cloneMeta();
    meta.columns.push(
      { key: "name", label_key: "x.name", type: "text", audited: true } as never,
      { key: "created_at", label_key: "x.ca", type: "datetime", order: 70 } as never,
    );
    // `name` declared twice — keep one authored entry only for the test.
    meta.columns = meta.columns.filter((c, i) => c.key !== "name" || i === meta.columns.length - 2);
    const out = withColumnConstraints(meta, CcCloneJobEntity);
    const nameCol = out.columns.find((c) => c.key === "name");
    const createdBy = out.columns.find((c) => c.key === "created_by");
    const createdAt = out.columns.find((c) => c.key === "created_at");
    // extra without order → extras band (before standard audit ranks)
    expect(nameCol?.audited).toBe(true);
    expect(nameCol?.order).toBeLessThan(createdBy?.order ?? 0);
    // authored order on a system column stays — the escape hatch
    expect(createdAt?.order).toBe(70);
    expect(createdAt?.audited).toBe(true);
  });
});

// ── Identity-column contract: uid invariant + pinned-column derivation ──
describe("withColumnConstraints — identity-column contract", () => {
  it("auto-derived uid resolves the contract (order:-1, sticky, hidden-default, toggleable)", () => {
    const out = withColumnConstraints(auditableMeta(), CcJobEntity);
    expect(out.columns.find((c) => c.key === "uuid")).toMatchObject({
      order: -1, sticky: true, default_visible: false,
    });
    expect(out.columns.find((c) => c.key === "uuid")?.hideable).not.toBe(false);
  });

  it.each([
    [{ sticky: false } as never, "sticky:false"],
    [{ hideable: false } as never, "hideable:false"],
    [{ default_visible: true } as never, "default_visible:true"],
    [{ order: 5 } as never, "order:5"],
  ])("throws when the uid authors %s → %s", (extra, label) => {
    const meta = auditableMeta();
    meta.columns.push({ key: "uuid", label_key: "x", type: "text", ...extra } as never);
    expect(() => withColumnConstraints(meta, CcJobEntity)).toThrow(
      new RegExp(`uid column "uuid" authors ${label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
    );
  });

  it("throws when the uid is suppressed via hidden:true", () => {
    const meta = auditableMeta();
    meta.columns.push({ key: "uuid", label_key: "x", type: "text", hidden: true } as never);
    expect(() => withColumnConstraints(meta, CcJobEntity)).toThrow(/uid column "uuid" is not served/);
  });

  it("an authored uid conforming to the contract passes unchanged", () => {
    const meta = auditableMeta();
    meta.columns.push({ key: "uuid", label_key: "system.common.fields.uuid", type: "text", order: -1, sticky: true, default_visible: false });
    const out = withColumnConstraints(meta, CcJobEntity);
    expect(out.columns.find((c) => c.key === "uuid")).toMatchObject({ order: -1, sticky: true, default_visible: false });
  });

  it("an authored uid missing contract props gets them injected", () => {
    const meta = auditableMeta();
    meta.columns.push({ key: "uuid", label_key: "x", type: "text" });
    const out = withColumnConstraints(meta, CcJobEntity);
    expect(out.columns.find((c) => c.key === "uuid")).toMatchObject({ order: -1, sticky: true, default_visible: false });
  });

  it("derives the pin onto display_field when no column declares it", () => {
    // auditableMeta declares no pinned column — `name` must gain it
    const out = withColumnConstraints(auditableMeta(), CcJobEntity);
    expect(out.columns.find((c) => c.key === "name")).toMatchObject({ sticky: true, hideable: false });
  });

  it("leaves an explicitly pinned non-display_field column alone (author's choice)", () => {
    const meta = auditableMeta();
    meta.columns.push({ key: "created_at", label_key: "x.ca", type: "datetime", order: 20, sticky: true, hideable: false });
    const out = withColumnConstraints(meta, CcJobEntity);
    expect(out.columns.find((c) => c.key === "created_at")).toMatchObject({ sticky: true, hideable: false });
    // the pin exists → display_field `name` stays unpinned (no injection)
    const name = out.columns.find((c) => c.key === "name");
    expect(name?.hideable).not.toBe(false);
    expect(name?.sticky).not.toBe(true);
  });

  it("throws when no pin exists and display_field is absent", () => {
    const meta = auditableMeta();
    delete (meta as { display_field?: string }).display_field;
    expect(() => withColumnConstraints(meta, CcJobEntity)).toThrow(/no pinned column/);
  });

  it("throws when display_field names no served column", () => {
    const meta = auditableMeta();
    meta.display_field = "ghost_field";
    expect(() => withColumnConstraints(meta, CcJobEntity)).toThrow(/display_field "ghost_field" names no served column/);
  });

  it("throws when display_field names the uid (the uid can never carry the pin)", () => {
    const meta = auditableMeta();
    meta.display_field = "uuid";
    expect(() => withColumnConstraints(meta, CcJobEntity)).toThrow(/display_field "uuid" is the uid/);
  });

  it("throws when display_field is explicitly un-pinned with no alternative pin", () => {
    const meta = auditableMeta();
    meta.columns[0] = { ...meta.columns[0]!, hideable: true } as never;
    expect(() => withColumnConstraints(meta, CcJobEntity)).toThrow(/display_field "name" is explicitly hideable:true/);
    const stickyOff = auditableMeta();
    stickyOff.columns[0] = { ...stickyOff.columns[0]!, sticky: false } as never;
    expect(() => withColumnConstraints(stickyOff, CcJobEntity)).toThrow(/display_field "name" is explicitly sticky:false/);
  });

  it("warns at ≥4 sticky columns (allowed, discouraged)", () => {
    // Core-log entries are captured through the transport hook — pre-wiring
    // emissions buffer in core/logger and never hit the console. The capture
    // array is reset after wiring to discard any replayed cross-test backlog.
    const entries: CoreLogEntry[] = [];
    setCoreLogTransport((e) => entries.push(e));
    entries.length = 0;
    try {
      const meta = auditableMeta();
      // uuid(derived sticky) + name(derived pin) + 2 authored sticky = 4
      meta.columns.push(
        { key: "created_at", label_key: "x.ca", type: "datetime", order: 20, sticky: true },
        { key: "updated_at", label_key: "x.ua", type: "datetime", order: 21, sticky: true },
      );
      withColumnConstraints(meta, CcJobEntity);
      expect(entries.some((e) => e.level === "warn" && e.msg.includes("4 sticky columns"))).toBe(true);
    } finally {
      setCoreLogTransport(null);
    }
  });

  it("does not warn below 4 sticky columns", () => {
    const entries: CoreLogEntry[] = [];
    setCoreLogTransport((e) => entries.push(e));
    entries.length = 0;
    try {
      withColumnConstraints(auditableMeta(), CcJobEntity);
      expect(entries.some((e) => e.level === "warn" && e.msg.includes("sticky columns"))).toBe(false);
    } finally {
      setCoreLogTransport(null);
    }
  });
});

// ── @SequenceField — sequence-bound columns (seq contract) ─────────────

@Entity("cc_seq_docs")
class CcSeqDocEntity {
  @Key() id!: bigint;
  @Unique() uuid!: UUID;
  @SequenceField({ pattern: "DOC-{seq:6}", step: 1n, start: 1n })
  @Column({ length: 30, nullable: false })
  code!: string;
  @SequenceField({ pattern: "DOC-{seq:6}", step: 1n, start: 1n })
  @Column({ length: 30, nullable: true })
  alt_code?: string;
  @Column({ length: 100, nullable: true }) name?: string;
}

const seqDocMeta = (): EntityMeta => ({
  entity: "cc_seq_doc",
  translation_key: "cc_seq_doc",
  uid: "uuid",
  display_field: "code",
  columns: [
    { key: "code", label_key: "x.code", type: "text", order: 10 },
    { key: "name", label_key: "x.name", type: "text", order: 20 },
  ],
});

describe("@SequenceField", () => {
  it("emits seqBound on persistence meta with the derived <table>.<field> name + deterministic uuid", () => {
    const p = getEntityPersistenceMeta(CcSeqDocEntity);
    expect(p.columns.code.seqBound).toMatchObject({
      pattern: "DOC-{seq:6}",
      step: 1n,
      start: 1n,
      name: "cc_seq_docs.code",
      uuid: sequenceBoundUuid("cc_seq_docs.code"),
    });
    expect(p.columns.alt_code.seqBound?.name).toBe("cc_seq_docs.alt_code");
    expect(p.columns.alt_code.seqBound?.uuid).toBe(sequenceBoundUuid("cc_seq_docs.alt_code"));
    expect(p.columns.name.seqBound).toBeUndefined();
  });

  it("serves format:'sequence' + derived seq.uuid/seq.name on bound columns", () => {
    const out = withColumnConstraints(seqDocMeta(), CcSeqDocEntity);
    const code = out.columns.find((c) => c.key === "code")!;
    expect(code.format).toBe("sequence");
    expect(code.seq?.uuid).toBe(sequenceBoundUuid("cc_seq_docs.code"));
    expect(code.seq?.name).toBe("cc_seq_docs.code");
    // auto-derived (un-authored) bound column gets the contract too
    const alt = out.columns.find((c) => c.key === "alt_code")!;
    expect(alt.format).toBe("sequence");
    expect(alt.seq?.uuid).toBe(sequenceBoundUuid("cc_seq_docs.alt_code"));
  });

  it("merges authored seq surface keys under the derived identity", () => {
    const meta = seqDocMeta();
    meta.columns[0] = { ...meta.columns[0], seq: { modes: ["select"], default_mode: "select", allow_create: false } };
    const out = withColumnConstraints(meta, CcSeqDocEntity);
    const code = out.columns.find((c) => c.key === "code")!;
    expect(code.seq).toEqual({
      uuid: sequenceBoundUuid("cc_seq_docs.code"),
      name: "cc_seq_docs.code",
      modes: ["select"],
      default_mode: "select",
      allow_create: false,
    });
  });

  it("rejects authored format on a seq-bound column", () => {
    const meta = seqDocMeta();
    meta.columns[0] = { ...meta.columns[0], format: "code" };
    expect(() => withColumnConstraints(meta, CcSeqDocEntity)).toThrow(/authors format on a @SequenceField column/);
  });

  it("rejects authored seq.uuid/seq.name (derived facts)", () => {
    const meta = seqDocMeta();
    meta.columns[0] = { ...meta.columns[0], seq: { uuid: "11111111-2222-4333-8444-555555555555" } };
    expect(() => withColumnConstraints(meta, CcSeqDocEntity)).toThrow(/authors seq\.uuid/);
    const meta2 = seqDocMeta();
    meta2.columns[0] = { ...meta2.columns[0], seq: { name: "bogus.name" } };
    expect(() => withColumnConstraints(meta2, CcSeqDocEntity)).toThrow(/authors seq\.uuid\/seq\.name/);
  });

  it("rejects the sequence contract on an un-bound column", () => {
    const meta = seqDocMeta();
    meta.columns[1] = { ...meta.columns[1], format: "sequence" };
    expect(() => withColumnConstraints(meta, CcSeqDocEntity)).toThrow(/without @SequenceField/);
    const meta2 = seqDocMeta();
    meta2.columns[1] = { ...meta2.columns[1], seq: { modes: ["generate"] } };
    expect(() => withColumnConstraints(meta2, CcSeqDocEntity)).toThrow(/without @SequenceField/);
  });

  it("rejects a non-text bound column at meta construction", () => {
    @Entity("cc_seq_ints")
    class BadSeqEntity {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @SequenceField({ pattern: "N-{seq:4}", step: 1n, start: 1n })
      @Column({ pgType: "int8", nullable: false })
      num!: bigint;
    }
    expect(() => getEntityPersistenceMeta(BadSeqEntity)).toThrow(/requires text\/varchar storage/);
  });

  it("rejects seq-bound key columns", () => {
    @Entity("cc_seq_keys")
    class BadKeySeq {
      @Key()
      @SequenceField({ pattern: "K-{seq:4}", step: 1n, start: 1n })
      @Column({ length: 20, nullable: false })
      id!: string;
      @Unique() uuid!: UUID;
    }
    expect(() => getEntityPersistenceMeta(BadKeySeq)).toThrow(/@SequenceField on a key column/);
  });

  it("rejects invalid decls at decoration time", () => {
    class T {}
    expect(() => SequenceField({ pattern: "A-{seq:4}", step: 0n, start: 1n })(T.prototype, "x")).toThrow(/non-zero bigint/);
    expect(() => SequenceField({ pattern: "A-{{bad}}", step: 1n, start: 1n })(T.prototype, "x")).toThrow(/pattern is invalid/);
    expect(() => SequenceField({ pattern: "A-{seq:4}", step: 1n, start: "x" as never })(T.prototype, "x")).toThrow(/start must be a bigint/);
    expect(() => SequenceField({ pattern: "A-{seq:4}", step: 1n, start: 1n, tz: "Not/AZone" })(T.prototype, "x")).toThrow(/IANA zone/);
  });
});

// ── @IanaOf — IANA-partner bindings (datetime_iana_toggle contract) ─────

@Entity("cc_iana_events")
class CcIanaEventEntity {
  @Key() id!: bigint;
  @Unique() uuid!: UUID;
  @Column({ nullable: true, jsType: "instant" })
  onboarding_at?: Date;
  @IanaOf("onboarding_at")
  @Column({ length: 100, nullable: true })
  onboarding_time_zone?: string;
  @Column({ length: 100, nullable: true }) name?: string;
}

const ianaEventMeta = (): EntityMeta => ({
  entity: "cc_iana_event",
  translation_key: "cc_iana_event",
  uid: "uuid",
  display_field: "name",
  columns: [
    { key: "name", label_key: "x.name", type: "text", order: 10 },
    { key: "onboarding_at", label_key: "x.ob", type: "datetime", order: 20 },
  ],
});

describe("@IanaOf", () => {
  it("emits ianaOf on persistence meta naming the instant partner column", () => {
    const p = getEntityPersistenceMeta(CcIanaEventEntity);
    expect(p.columns.onboarding_time_zone.ianaOf).toBe("onboarding_at");
    expect(p.columns.onboarding_at.ianaOf).toBeUndefined();
    expect(p.columns.name.ianaOf).toBeUndefined();
  });

  it("serves datetime_iana_toggle on the instant column, derived from the class binding", () => {
    const out = withColumnConstraints(ianaEventMeta(), CcIanaEventEntity);
    const at = out.columns.find((c) => c.key === "onboarding_at")!;
    expect(at.datetime_iana_toggle).toEqual({ record_iana_field: "onboarding_time_zone" });
    // the dependent IANA column never carries the toggle itself
    const tz = out.columns.find((c) => c.key === "onboarding_time_zone")!;
    expect(tz.datetime_iana_toggle).toBeUndefined();
  });

  it("serves the toggle on auto-derived (un-authored) instant columns too", () => {
    const meta = ianaEventMeta();
    meta.columns = meta.columns.filter((c) => c.key !== "onboarding_at");
    const out = withColumnConstraints(meta, CcIanaEventEntity);
    const at = out.columns.find((c) => c.key === "onboarding_at")!;
    expect(at.type).toBe("datetime");
    expect(at.datetime_iana_toggle).toEqual({ record_iana_field: "onboarding_time_zone" });
  });

  it("rejects authored datetime_iana_toggle on the bound instant column", () => {
    const meta = ianaEventMeta();
    meta.columns[1] = { ...meta.columns[1], datetime_iana_toggle: { record_iana_field: "onboarding_time_zone" } };
    expect(() => withColumnConstraints(meta, CcIanaEventEntity)).toThrow(/authors datetime_iana_toggle on a @IanaOf-bound column/);
  });

  it("rejects authored datetime_iana_toggle without a class binding", () => {
    const meta = ianaEventMeta();
    meta.columns[0] = { ...meta.columns[0], datetime_iana_toggle: { record_iana_field: "onboarding_time_zone" } };
    expect(() => withColumnConstraints(meta, CcIanaEventEntity)).toThrow(/without @IanaOf/);
  });

  it("rejects @IanaOf naming a nonexistent partner at meta construction", () => {
    @Entity("cc_iana_missing")
    class MissingPartner {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @IanaOf("nope_at")
      @Column({ length: 100, nullable: true })
      tz?: string;
    }
    expect(() => getEntityPersistenceMeta(MissingPartner)).toThrow(/names no column/);
  });

  it("rejects @IanaOf naming a non-timestamptz partner at meta construction", () => {
    @Entity("cc_iana_nots")
    class WrongPartnerType {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Column({ length: 100, nullable: true }) label?: string;
      @IanaOf("label")
      @Column({ length: 100, nullable: true })
      tz?: string;
    }
    expect(() => getEntityPersistenceMeta(WrongPartnerType)).toThrow(/timestamptz/);
  });

  it("rejects @IanaOf on a non-text/varchar column at meta construction", () => {
    @Entity("cc_iana_intcol")
    class IntIanaColumn {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Column({ nullable: true, jsType: "instant" }) at?: Date;
      @IanaOf("at")
      @Column({ pgType: "int8", nullable: true })
      tz?: bigint;
    }
    expect(() => getEntityPersistenceMeta(IntIanaColumn)).toThrow(/requires text\/varchar storage/);
  });

  it("rejects two IANA columns binding the same instant", () => {
    @Entity("cc_iana_dup")
    class DupBinding {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Column({ nullable: true, jsType: "instant" }) at?: Date;
      @IanaOf("at")
      @Column({ length: 100, nullable: true })
      tz_a?: string;
      @IanaOf("at")
      @Column({ length: 100, nullable: true })
      tz_b?: string;
    }
    expect(() => getEntityPersistenceMeta(DupBinding)).toThrow(/already bound/);
  });

  it("rejects @IanaOf on key columns", () => {
    @Entity("cc_iana_keycol")
    class KeyIana {
      @Key()
      @IanaOf("at")
      @Column({ length: 20, nullable: false })
      id!: string;
      @Unique() uuid!: UUID;
      @Column({ nullable: true, jsType: "instant" }) at?: Date;
    }
    expect(() => getEntityPersistenceMeta(KeyIana)).toThrow(/@IanaOf on a key column/);
  });

  it("rejects @IanaOf combined with @SequenceField on the same column", () => {
    @Entity("cc_iana_seqmix")
    class SeqMix {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Column({ nullable: true, jsType: "instant" }) at?: Date;
      @IanaOf("at")
      @SequenceField({ pattern: "Z-{seq:4}", step: 1n, start: 1n })
      @Column({ length: 100, nullable: true })
      tz?: string;
    }
    expect(() => getEntityPersistenceMeta(SeqMix)).toThrow(/@SequenceField/);
  });

  it("rejects invalid decls at decoration time", () => {
    class T {}
    expect(() => IanaOf("")(T.prototype, "x")).toThrow(/requires the instant partner property name/);
    expect(() => IanaOf("   ")(T.prototype, "x")).toThrow(/requires the instant partner property name/);
    expect(() => IanaOf("x")(T.prototype, "x")).toThrow(/itself/);
  });
});

// ── writeMode:"once" — write-once lifecycle (settable while empty, frozen once set) ──

@Entity("cc_writeonce_docs")
class CcWriteOnceDocEntity {
  @Key() id!: bigint;
  @Unique() uuid!: UUID;
  @Column({ nullable: true, jsType: "instant", writeMode: "once" })
  onboarding_at?: Date;
  @Column({ length: 100, nullable: true, writeMode: "once" })
  onboarding_time_zone?: string;
  @Column({ length: 100, nullable: true }) name?: string;
}

const writeOnceMeta = (): EntityMeta => ({
  entity: "cc_writeonce_doc",
  translation_key: "cc_writeonce_doc",
  uid: "uuid",
  display_field: "name",
  columns: [
    { key: "name", label_key: "x.name", type: "text", order: 10 },
    { key: "onboarding_at", label_key: "x.ob", type: "datetime", order: 20 },
  ],
});

describe('writeMode:"once"', () => {
  it("emits writeMode on persistence meta", () => {
    const p = getEntityPersistenceMeta(CcWriteOnceDocEntity);
    expect(p.columns.onboarding_at.writeMode).toBe("once");
    expect(p.columns.onboarding_time_zone.writeMode).toBe("once");
    expect(p.columns.name.writeMode).toBeUndefined();
  });

  it("serves write_once derived on bound columns, authored and auto-derived alike", () => {
    const out = withColumnConstraints(writeOnceMeta(), CcWriteOnceDocEntity);
    const at = out.columns.find((c) => c.key === "onboarding_at")!;
    expect(at.write_once).toBe(true);
    // auto-derived (un-authored) write-once column gets the contract too
    const tz = out.columns.find((c) => c.key === "onboarding_time_zone")!;
    expect(tz.write_once).toBe(true);
    // untouched business columns carry no lifecycle flag
    const name = out.columns.find((c) => c.key === "name")!;
    expect(name.write_once).toBeUndefined();
  });

  it("rejects authored write_once — the class owns the lifecycle", () => {
    const meta = writeOnceMeta();
    meta.columns[0] = { ...meta.columns[0], write_once: true };
    expect(() => withColumnConstraints(meta, CcWriteOnceDocEntity)).toThrow(/authors write_once/);
  });

  it("rejects authored immutable on a write-once column — contradictory lifecycles", () => {
    const meta = writeOnceMeta();
    meta.columns[1] = { ...meta.columns[1], immutable: true };
    expect(() => withColumnConstraints(meta, CcWriteOnceDocEntity)).toThrow(/lifecycles contradict/);
  });

  it("rejects writeMode on key columns at meta construction", () => {
    @Entity("cc_wo_keys")
    class KeyWriteOnce {
      @Key()
      @Column({ length: 20, nullable: false, writeMode: "once" })
      id!: string;
      @Unique() uuid!: UUID;
    }
    expect(() => getEntityPersistenceMeta(KeyWriteOnce)).toThrow(/writeMode:"once" on a key column/);
  });

  it("rejects writeMode on sequence-bound columns at meta construction", () => {
    @Entity("cc_wo_seqs")
    class SeqWriteOnce {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @SequenceField({ pattern: "S-{seq:4}", step: 1n, start: 1n })
      @Column({ length: 30, nullable: false, writeMode: "once" })
      code!: string;
    }
    expect(() => getEntityPersistenceMeta(SeqWriteOnce)).toThrow(/writeMode:"once" on a sequence-bound column/);
  });
});
// ── @ReasonOf — reason-column bindings (the @ReasonOf write-path contract) ──

@Entity("cc_reason_customers")
class CcReasonCustomerEntity {
  @Key() id!: bigint;
  @Unique() uuid!: UUID;
  @Column({ length: 200, nullable: true }) name?: string;
  @Column({ nullable: true, jsType: "instant" }) deleted_at?: Date;
  @ReasonOf("deleted_at")
  @Column({ length: 200, nullable: true })
  deleted_at_reason?: string;
}

describe("@ReasonOf", () => {
  it("emits reasonOf on persistence meta naming the parent field column", () => {
    const p = getEntityPersistenceMeta(CcReasonCustomerEntity);
    expect(p.columns.deleted_at_reason.reasonOf).toBe("deleted_at");
    expect(p.columns.deleted_at.reasonOf).toBeUndefined();
    expect(p.columns.name.reasonOf).toBeUndefined();
  });

  it("rejects @ReasonOf naming a nonexistent parent at meta construction", () => {
    @Entity("cc_reason_missing")
    class MissingParent {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @ReasonOf("nope_at")
      @Column({ length: 200, nullable: true })
      reason?: string;
    }
    expect(() => getEntityPersistenceMeta(MissingParent)).toThrow(/names no column/);
  });

  it("rejects @ReasonOf binding the column to itself at declaration time", () => {
    expect(() => {
      @Entity("cc_reason_self")
      class SelfBind {
        @Key() id!: bigint;
        @Unique() uuid!: UUID;
        @ReasonOf("reason")
        @Column({ length: 200, nullable: true })
        reason?: string;
      }
      void SelfBind;
    }).toThrow(/cannot bind the column to itself/);
  });

  it("rejects @ReasonOf on a non-text/varchar column at meta construction", () => {
    @Entity("cc_reason_intcol")
    class IntReasonColumn {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Column({ nullable: true, jsType: "instant" }) at?: Date;
      @ReasonOf("at")
      @Column({ pgType: "int8", nullable: true })
      reason?: bigint;
    }
    expect(() => getEntityPersistenceMeta(IntReasonColumn)).toThrow(/requires text\/varchar storage/);
  });

  it("rejects @ReasonOf on a NOT NULL column — the reason is empty until the first change", () => {
    @Entity("cc_reason_notnull")
    class NotNullReason {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Column({ nullable: true, jsType: "instant" }) at?: Date;
      @ReasonOf("at")
      @Column({ length: 200, nullable: false })
      reason?: string;
    }
    expect(() => getEntityPersistenceMeta(NotNullReason)).toThrow(/requires a nullable column/);
  });

  it("rejects two reason columns binding the same parent field", () => {
    @Entity("cc_reason_dup")
    class DupReasonBinding {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Column({ nullable: true, jsType: "instant" }) at?: Date;
      @ReasonOf("at")
      @Column({ length: 200, nullable: true })
      reason_a?: string;
      @ReasonOf("at")
      @Column({ length: 200, nullable: true })
      reason_b?: string;
    }
    expect(() => getEntityPersistenceMeta(DupReasonBinding)).toThrow(/already bound/);
  });

  it("rejects @ReasonOf on key columns", () => {
    @Entity("cc_reason_keycol")
    class KeyReason {
      @Key()
      @ReasonOf("at")
      @Column({ length: 20, nullable: true })
      id?: string;
      @Unique() uuid!: UUID;
      @Column({ nullable: true, jsType: "instant" }) at?: Date;
    }
    expect(() => getEntityPersistenceMeta(KeyReason)).toThrow(/@ReasonOf on a key column/);
  });

  it("rejects @ReasonOf combined with @SequenceField", () => {
    @Entity("cc_reason_seq")
    class SeqReason {
      @Key() id!: bigint;
      @Unique() uuid!: UUID;
      @Column({ nullable: true, jsType: "instant" }) at?: Date;
      @ReasonOf("at")
      @SequenceField({ pattern: "R-{seq:4}", step: 1n, start: 1n })
      @Column({ length: 200, nullable: true })
      reason?: string;
    }
    expect(() => getEntityPersistenceMeta(SeqReason)).toThrow(/cannot combine with @SequenceField/);
  });
});

// ── @ReasonOf served-meta derivation (badge/write_once/managed/default_visible) ──

const reasonCustomerMeta = (): EntityMeta => ({
  entity: "cc_reason_customer",
  translation_key: "cc_reason_customer",
  uid: "uuid",
  display_field: "name",
  columns: [
    { key: "name", label_key: "x.name", type: "text", order: 10 },
    { key: "deleted_at", label_key: "x.da", type: "datetime", order: 20 },
  ],
});

describe("@ReasonOf served-meta derivation", () => {
  it("derives badge+write_once+managed+default_visible:false on the auto-derived reason column", () => {
    const out = withColumnConstraints(reasonCustomerMeta(), CcReasonCustomerEntity);
    const col = out.columns.find((c) => c.key === "deleted_at_reason")!;
    expect(col.type).toBe("badge");
    expect(col.write_once).toBe(true);
    expect(col.managed).toBe(true);
    expect(col.default_visible).toBe(false);
  });

  it("the parent field column is untouched by the derivation", () => {
    const out = withColumnConstraints(reasonCustomerMeta(), CcReasonCustomerEntity);
    const parent = out.columns.find((c) => c.key === "deleted_at")!;
    expect(parent.write_once).toBeUndefined();
    expect(parent.type).toBe("datetime");
  });

  it("serves reason_capture on the parent column — the reverse facet naming its reason column (D2, mirrors datetime_iana_toggle)", () => {
    const out = withColumnConstraints(reasonCustomerMeta(), CcReasonCustomerEntity);
    const parent = out.columns.find((c) => c.key === "deleted_at")!;
    expect(parent.reason_capture).toEqual({ record_reason_field: "deleted_at_reason" });
    // the reason column never carries the facet itself — the binding is
    // served on the watched field, mirroring the iana toggle contract.
    const reason = out.columns.find((c) => c.key === "deleted_at_reason")!;
    expect(reason.reason_capture).toBeUndefined();
    // unrelated columns never carry it either
    expect(out.columns.find((c) => c.key === "name")!.reason_capture).toBeUndefined();
  });

  it("an authored entry must carry type:badge — a mismatch is a physical lie", () => {
    const meta = reasonCustomerMeta();
    meta.columns.push({ key: "deleted_at_reason", label_key: "x.dar", type: "text", order: 30 } as never);
    expect(() => withColumnConstraints(meta, CcReasonCustomerEntity)).toThrow(/@ReasonOf derives type:"badge"/);
  });

  it("an authored entry with type:badge is legal — visibility/labels stay authorable", () => {
    const meta = reasonCustomerMeta();
    meta.columns.push({ key: "deleted_at_reason", label_key: "x.dar", type: "badge", order: 30 } as never);
    const out = withColumnConstraints(meta, CcReasonCustomerEntity);
    const col = out.columns.find((c) => c.key === "deleted_at_reason")!;
    expect(col.label_key).toBe("x.dar");
    expect(col.write_once).toBe(true);
  });

  it("authored write_once on a reason column is drift — the lifecycle is class-owned", () => {
    const meta = reasonCustomerMeta();
    meta.columns.push({ key: "deleted_at_reason", label_key: "x.dar", type: "badge", order: 30, write_once: true } as never);
    expect(() => withColumnConstraints(meta, CcReasonCustomerEntity)).toThrow(/authors write_once/);
  });

  it("authored default_visible:true wins — visibility stays in the legal authored family", () => {
    const meta = reasonCustomerMeta();
    meta.columns.push({ key: "deleted_at_reason", label_key: "x.dar", type: "badge", order: 30, default_visible: true } as never);
    const out = withColumnConstraints(meta, CcReasonCustomerEntity);
    expect(out.columns.find((c) => c.key === "deleted_at_reason")!.default_visible).toBe(true);
  });
});

describe("pinned-identity visibility contract (R7.3 — user directive 2026-12-27)", () => {
  @Entity("cc_pin", "job")
  class CcPinEntity {
    @Key() id!: bigint;
    @Unique() uuid!: UUID;
    @Column({ length: 200, nullable: false }) name!: string;
    @Column({ nullable: false }) path_key!: string;
  }

  const pinMeta = (): EntityMeta => ({
    entity: "cc_pin",
    translation_key: "cc_pin",
    uid: "uuid",
    display_field: "name",
    columns: [
      { key: "name", label_key: "x.name", type: "text", order: 10 },
      { key: "path_key", label_key: "x.path_key", type: "text", order: 20 },
    ],
  });

  it("throws on the AUTHORED forbidden triple — sticky:true + hideable:false + default_visible:false", () => {
    const meta = pinMeta();
    meta.columns[0] = { ...meta.columns[0]!, sticky: true, hideable: false, default_visible: false } as never;
    expect(() => withColumnConstraints(meta, CcPinEntity)).toThrow(/pinned identity|sticky.*hideable.*default_visible/i);
  });

  it("throws on the DERIVED forbidden triple — pin lands on a default_visible:false display_field", () => {
    // the exact R7.2 fileMeta incident shape: no pin declared anywhere, the
    // display_field column is authored default_visible:false — the derived
    // pin would create a never-visible, never-toggleable identity column
    const meta = pinMeta();
    meta.columns[0] = { ...meta.columns[0]!, default_visible: false } as never;
    expect(() => withColumnConstraints(meta, CcPinEntity)).toThrow(/pinned identity|sticky.*hideable.*default_visible/i);
  });

  it("passes when the pinned identity is visible by default (the sane contract)", () => {
    const meta = pinMeta();
    meta.columns[0] = { ...meta.columns[0]!, sticky: true, hideable: false } as never;
    expect(() => withColumnConstraints(meta, CcPinEntity)).not.toThrow();
  });

  it("passes when a sticky non-pinned column is hidden by default — the uid shape (sticky, toggleable)", () => {
    // uid is sticky:true + default_visible:false but NEVER hideable:false —
    // the combination is legal because the user can always bring it back
    const out = withColumnConstraints(pinMeta(), CcPinEntity);
    const uid = out.columns.find((c) => c.key === "uuid");
    expect(uid).toMatchObject({ sticky: true, default_visible: false });
    expect(uid?.hideable).not.toBe(false);
  });
});

