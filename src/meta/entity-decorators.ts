import "reflect-metadata";

import { createHash } from "node:crypto";

import type { DictFacet, RelationFacet, SequenceDecl } from "@primebrick/core";
import { parseSequencePattern } from "@primebrick/core";

import { inferPgTypeFromEntityColumn, type JsType } from "./entity-ts-to-pg.js";
import type { PgColumnType } from "../types/pg-column-type.js";
import { getSchemaDomain, resolveEntitySchema } from "./schema-domain.js";

/**
 * Entity metadata via legacy TypeScript decorators (WeakMap "reflection").
 *
 * **Convention:** every "data" property on the class `prototype` is a SQL column
 * with a name equal to the property name (snake_case). `@Column()` is only needed
 * for: `sqlName` / `pgType` / `nullable`, or a short alias for the column name.
 *
 * - `@Entity()` — table name; optional argument if different from class name.
 * - `@Key()` — primary key (one column only).
 * - `@Unique()` — unique index (DDL patch).
 * - `@IsNotColumn()` — excludes the property from persistence meta & DAL queries.
 * - `@AuditableField(type)` — marks a field as audit (created_at, created_by, etc.).
 * - `@DeletableField(type)` — marks a field as soft-delete (deleted_at, deleted_by).
 * - `@CloneField()` — marks a field as clone tracking (cloned_from).
 * - `@AuditTrail()` — marks the entity as having an audit trail table.
 */

export type EntityClass = abstract new (...args: any[]) => object;

export enum AuditableFieldType {
  CREATED_AT = "CREATED_AT",
  CREATED_BY = "CREATED_BY",
  UPDATED_AT = "UPDATED_AT",
  UPDATED_BY = "UPDATED_BY",
  VERSION = "VERSION",
}

export enum DeletableFieldType {
  DELETED_AT = "DELETED_AT",
  DELETED_BY = "DELETED_BY",
}

export enum SynchronizableFieldType {
  LAST_SYNCED_AT = "LAST_SYNCED_AT",
}

export enum CloneFieldType {
  /** Source-record pointer (`cloned_from` — uuid of the record this one
   *  was cloned from; self-ref to the owning entity). */
  CLONED_FROM = "CLONED_FROM",
  /** Clone instant (`cloned_at` — timestamptz written at clone time). */
  CLONED_AT = "CLONED_AT",
  /** Clone actor (`cloned_by` — user_profile ref written at clone time). */
  CLONED_BY = "CLONED_BY",
}

export type IndexMethod = "btree" | "hash" | "gin" | "gist" | "spgist" | "brin" | "hnsw";

/** Options for `@Index()` — plain (non-unique) secondary indexes of any PG access method. */
export type IndexOptions = {
  /**
   * Index name. Columns sharing the same `name` form a composite index,
   * ordered by `order` (ascending). Omitted → single-column index
   * auto-named `<table>_<column>_idx`.
   */
  name?: string;
  /** Order within a composite index (default 0). Only meaningful with `name`. */
  order?: number;
  /** PG access method. Default `btree`. */
  using?: IndexMethod;
  /** Operator class (e.g. `vector_cosine_ops` for hnsw, `gin_trgm_ops` for gin). */
  opclass?: string;
  /** Partial-index predicate (raw SQL, e.g. `deleted_at IS NULL`). */
  where?: string;
  /**
   * Sort direction of THIS column inside the index (default `"asc"`).
   * Per-column option — each member carries its own, unlike `using`/`where`.
   * A bare `ASC` index already serves `ORDER BY col DESC` scans backward;
   * `desc` matters for composite mixed-order and NULL placement defaults.
   */
  sort?: "asc" | "desc";
  /**
   * NULL placement of THIS column (`"last"` is the asc default,
   * `"first"` the desc default). Only declare when diverging —
   * e.g. `desc`+`nulls:"last"` cannot be served by a plain asc index.
   */
  nulls?: "first" | "last";
  /**
   * Index storage parameters (`pg_class.reloptions`) — index-level, same
   * merge rule as `using`/`where` (must be identical on every member).
   * e.g. `{ m: "16", ef_construction: "64" }` for hnsw.
   */
  with?: Record<string, string | number>;
};

/** One member of a class-level {@link IndexSpec} — position in `columns` IS
 *  the index order; `sort`/`nulls` are per-column options. */
export type IndexSpecColumn = {
  /** Column property key (e.g. `created_at`) — may be a mixin-owned column. */
  name: string;
  /** Sort direction (default `"asc"`). */
  sort?: "asc" | "desc";
  /** NULL placement (default: last for asc, first for desc). */
  nulls?: "first" | "last";
};

/**
 * Class-level index spec — the form for indexes that cannot be declared
 * property-side: mixin-owned columns (`created_at`, `deleted_at`, …) or
 * spec-owned composites. A `columns` array makes it a spec; a spec name
 * must not collide with a property-level `@Index` group.
 */
export type IndexSpec = {
  /** Index name — deterministic, matches `pg_indexes.indexname`. */
  name: string;
  /** Member columns in index order — property keys; a string member is a
   *  plain asc column, an object member carries `sort`/`nulls`. */
  columns: (string | IndexSpecColumn)[];
  /** PG access method. Default `btree`. */
  using?: IndexMethod;
  /** Operator class (e.g. `vector_cosine_ops` for hnsw). */
  opclass?: string;
  /** Partial-index predicate (raw SQL — `deleted_at` predicates are allowed
   *  here: this is a filter index, not a tombstone-unique). */
  where?: string;
  /** Index storage parameters (`pg_class.reloptions`). */
  with?: Record<string, string | number>;
};

export type ForeignKeyAction = "restrict" | "cascade" | "set_null" | "set_default" | "no_action";

/** Options for `@ForeignKey()` — REFERENCES target entity column. */
export type ForeignKeyOptions = {
  /** Referenced column on the target entity — default: the target's `@Key()` column. */
  column?: string;
  /** ON DELETE action — default `restrict` (fail-fast, cannot be deferred). */
  onDelete?: ForeignKeyAction;
  /** ON UPDATE action — default `no_action`. */
  onUpdate?: ForeignKeyAction;
  /** Constraint name override — default `<table>_<column>_fkey`. */
  name?: string;
};

type ColumnRegistration = {
  sqlName: string;
  isKey: boolean;
  isUnique: boolean;
  /** `@Index()` — secondary index declaration */
  indexOpts?: IndexOptions;
  /** `@ForeignKey()` — REFERENCES declaration (lazy target thunk for circular deps) */
  foreignKey?: { target: () => EntityClass; opts: ForeignKeyOptions };
  /** `@Partition()` — this column is the RANGE partition key of the table */
  isPartition?: boolean;
  partitionOpts?: PartitionOptions;
  /** `@Retention(duration)` — this column is the expiry axis */
  isRetention?: boolean;
  retentionOpts?: { duration: string };
  /** Named unique-index memberships — `@Unique(name, order)` accumulates:
   *  one column may join N indexes (e.g. a solo-unique AND a composite).
   *  The index's options live ONLY on the matching class-level
   *  `@UniqueIndex({name, …})` declaration. */
  uniques?: { name: string; order: number }[];
  nullable?: boolean;
  /** `nullable` was explicitly declared via `@Column({ nullable })`.
   *  Decorator-imposed values (@Key/@Unique/@Partition/@DeletableField/
   *  @CloneField) and the implicit `?? false` fallback do NOT set this —
   *  it records authored intent, not the resolved value. */
  nullableAuthored?: boolean;
  pgType?: string;
  /** For varchar/char/bit varying etc. */
  length?: number;
  /** For numeric/decimal */
  precision?: number;
  scale?: number;
  /** SQL DEFAULT expression (raw, e.g. `now()` or `gen_random_uuid()`) */
  defaultSql?: string;
  /** Key generation strategy; default = identity for @Key() */
  keyGenerated?: "identity" | "manual";
  /**
   * Runtime hydration hint for JSON round-trips (cache / wire revive):
   * - `"instant"` → ISO string → `Date`
   * - `"decimal"` → `"N.Nd"` string → `Decimal`
   * - `"vector"`  → array/`"[…]"` → `Vector`
   * - `"bigint"`  → number/`"N"` → `bigint`
   * - `SomeClass` → jsonb payload revives to a real class instance
   *   (`cls.fromJson(v)` when exposed, else prototype graft; element-wise
   *   for array props) — the ctor IS the runtime JS type, same channel.
   * Also pins storage (`instant`→timestamptz, `decimal`→numeric,
   * `vector`→vector, `bigint`→int8, `Ctor`→jsonb) — it is the runtime-visible
   * counterpart of the erased TS annotation.
   * DB reads never need this — pg parsers return the right shape by OID.
   * Required (lint) on `Decimal`, `Vector`, `bigint`, and non-audit
   * `Date` props.
   */
  jsType?: JsType;
  /** Auditable field metadata */
  isAuditable?: boolean;
  auditableType?: AuditableFieldType;
  /** Deletable field metadata */
  isDeletable?: boolean;
  deletableType?: DeletableFieldType;
  /** Synchronizable field metadata */
  isSynchronizable?: boolean;
  synchronizableType?: SynchronizableFieldType;
  /** Clone field metadata */
  isClone?: boolean;
  cloneType?: CloneFieldType;
  /** `@Ref("entity_name")` — the column's value identifies a record of that
   *  entity (served-meta ref contract: `type:"ref"` + `ref.entity`). Meta-
   *  only — no DDL FK is emitted; the target may live in another schema's
   *  domain (e.g. `user_profile`). For same-schema physical FKs use
   *  `@ForeignKey` — which does NOT imply a display ref. */
  refEntity?: string;
  /** Cast type to apply when this field is used in JOIN ON clause */
  castInJoin?: string;
  /** `@SequenceField(decl)` — sequence binding declaration (data, not
   *  logic). The binding's default sequence code is NEVER authored here —
   *  it derives as `<table>.<field>` at persistence-meta resolution. */
  seqBound?: SequenceDecl;
  /** `@IanaOf("instantProp")` — the column persists the IANA zone id of the
   *  instant stored in the named partner column. The pair is coordinated
   *  by ONE widget and the binding derives the served
   *  `datetime_iana_toggle` on the partner column. */
  ianaOf?: string;
  /** `@ReasonOf("fieldProp")` — the column persists the reason (label_key
   *  verbatim) of the change of the named parent field. The binding owns
   *  the write-once + badge + no-form-widget lifecycle and auto-derives
   *  the graph/vocabulary companion dict entities. */
  reasonOf?: string;
  /** `@Column({ writeMode })` — write-path lifecycle declaration (unified
   *  enum, ratified arch-object-storage lane sessione 5g):
   *  `undefined`/`"full"` — normal write+read; `"once"` — settable while
   *  empty, frozen once set, forever (derives the served `write_once`);
   *  `"only"` — writable, NEVER readable through generic read paths
   *  (derives the served `write_only`; the value never leaves PG on
   *  list/get/stream/echoes — only explicit code-authored svc.find/query
   *  projections can read it, the OWASP automated-delivery seam). */
  writeMode?: "full" | "once" | "only";
  /** `@FieldSecured(...)` — FLE declaration (piece 3 ratified): the column
   *  value is sealed per-record before the SQL write funnel and never
   *  persists plaintext. The column physically lives in the `<table>_pii`
   *  artifact, never in the base table. */
  fieldSecured?: boolean;
  /** Hot mirror per column (piece 6 ratified): the value is ALSO mirrored
   *  plaintext in the owner-process RAM query index (exact/LIKE/sort
   *  power). Absent = cold — display-only decrypt, zero query power. It is
   *  always encrypted at rest either way: hot is never a tier of
   *  protection, only a query-power mirror. */
  securedHot?: boolean;
  /** `personal_data` marker (piece 9 ratified): the column carries data of
   *  the person — one marked column drags the row into the erasure chain.
   *  Names WHAT the data is, stable across regulations (GDPR/CCPA/…). */
  personalData?: boolean;
  /** `@OwnershipEdge("entity")` — the FK column carries the ownership edge
   *  fact: the row's data subject is owned through the named entity,
   *  cascading erasure semantics (piece 3.4 ratified). */
  ownershipEdge?: string;
};

/**
 * Closed vocabulary of accepted SQL DEFAULT expressions for generated
 * uuid columns. The enum member's value IS the emitted SQL — declaring
 * `default` guarantees the patch carries the right expression; anything
 * else is a declaration-time type error, never a runtime surprise.
 * (For non-uuid columns `defaultSql` remains the raw escape hatch.)
 */
export enum ColumnDefault {
  /** `gen_random_uuid()` — pgcrypto uuid v4. */
  UUID_V4_DEFAULT_GENERATED = "gen_random_uuid()",
  /** `uuidv7()` — native PG18 time-ordered uuid v7 (canonical for PKs). */
  UUID_V7_DEFAULT_GENERATED = "uuidv7()",
}

export type ColumnOptions = {
  sqlName?: string;
  /**
   * PostgreSQL storage type override for DDL + io. Canonical names only
   * (`PgColumnType` union) — aliases are compile errors; modifiers come from
   * `length`/`precision`/`scale`, never from the string.
   * Omit when the annotation already implies the right type
   * (`UUID`→uuid, `Date`→timestamptz, `bigint`→int8, …).
   */
  pgType?: PgColumnType;
  /** `varchar(N)` on string props, `vector(N)` on `Vector` props. */
  length?: number;
  /** `numeric(p,s)` on `Decimal` props. */
  precision?: number;
  scale?: number;
  nullable?: boolean;
  /** SQL DEFAULT expression (raw). Mutually exclusive with `default`. */
  defaultSql?: string;
  /** Closed-set DEFAULT for uuid columns — see {@link ColumnDefault}. */
  default?: ColumnDefault;
  /** Runtime hydration hint for JSON round-trips — see `ColumnRegistration.jsType`. */
  jsType?: JsType;
  /** Write-path lifecycle (unified enum — supersedes the retired `@WriteOnce`
   *  decorator, hard-cut arch-object-storage lane): `"full"` is the default
   *  (normal write+read — explicit restatement allowed but redundant);
   *  `"once"` settable while empty, frozen once set forever; `"only"` writable
   *  but NEVER served on generic read paths — the column never leaves PG on
   *  list/get/stream/export/echoes, the served meta carries the derived
   *  `write_only` fact, and only explicit code-authored svc.find/query
   *  projections read it back (the internal automated-consumer seam). */
  writeMode?: "full" | "once" | "only";
  /** Cast type to apply when this field is used in JOIN ON clause (e.g., 'uuid') */
  castInJoin?: string;
};

type CalculatedRegistration = {
  /** Result alias — defaults to the property key. */
  sqlName: string;
  /** Scalar SQL expression (correlated subquery, CASE, arithmetic, …).
   *  `{self}` inside the string is replaced with the qualified base-table
   *  ref (`"schema"."table"`) at render time — correlation-safe across
   *  schema overrides and table-name overrides. */
  expr: string;
  /** Declared SQL result type of `expr` ("int4", "timestamptz", …) — same
   *  contract as `@Column({ pgType })`: the TS annotation is erased at
   *  transpile, so the runtime type must be declared. Drives meta `type`/
   *  `pg_type` derivation and read-path hydration hints. */
  pgType?: string;
  /** Whether `expr` can evaluate to NULL — projected presence is never
   *  guaranteed (write paths don't project calculated props), so `?` on
   *  the annotation means "may be absent"; THIS flag is the NULL-value
   *  declaration feeding meta `nullable`. */
  nullable?: boolean;
};

type ClassEntityMeta = {
  tableName?: string;
  /** Optional schema override — if set, takes precedence over the Dal's default schema. */
  tableSchema?: string;
  columns: Map<PropertyKey, ColumnRegistration>;
  /** `@Calculated()` — SQL-projected expressions. Never physical columns:
   *  excluded from DDL/insert/update; injected as `Project.expr` on read. */
  calculated: Map<PropertyKey, CalculatedRegistration>;
  /** `@IsNotColumn()` — excluded from persistence meta & future DAL builders */
  notColumnKeys: Set<PropertyKey>;
  /** `@AuditTrail()` — entity has audit trail table */
  isAuditable?: boolean;
  /** Factory-synthesized `@ReasonOf` companion — fixed shape, no source file:
   *  the schema pipeline resolves its columns through the runtime cascade
   *  (exact for the factory-controlled shape), never static extraction. */
  reasonCompanion?: boolean;
  /** The binding facts a companion serves — set on BOTH companions (vocab
   *  and graph): the nav derivation builds the vertical settings path
   *  `/{ownerTable}/{parentField}/{reasons|reason_graphs}` from them
   *  (TIC-26), never from name surgery. */
  reasonCompanionOf?: { ownerTable: string; parentField: string; kind: "vocab" | "graph" };
  /** Set ONLY on the VOCABULARY companion (never the graph): the binding it
   *  serves — the write path's orphaning-prevention (TIC-18/TIC-24) resolves
   *  the sibling graph table from these facts, never from name surgery. */
  reasonVocabularyOf?: { ownerTable: string; parentField: string };
  /** `@AuditTrail({retention})` — audit-table retention override (default `"12 months"`) */
  auditRetention?: string;
  /** `@AuditTrailEntity()` — entity IS an audit trail table (read-only audit log) */
  isAuditTrailEntity?: boolean;
  /** Column name used for the `changed_by` field in audit trail entities */
  auditTrailChangedByColumn?: string;
  /** `@PartitionChildOf()` — this entity is a logical child of a partitioned
   *  parent: it participates in the parent's atomic delete + retention purge. */
  partitionChildOf?: PartitionChildOfOptions;
  /** `@Dict()` — the entity is a dictionary/enum surface: the served meta
   *  carries the `dict` facet and nav derives `kind:"dict"` routes. Set on a
   *  shared base (e.g. DictEntityBase), inherited via collectMetaChain;
   *  redeclaring on the concrete class replaces the facet wholesale. */
  dict?: DictFacet;
  /** `@Relation()` — the entity is a directed parent→child edge table: the
   *  served meta carries the `relation` facet (no display_field, no pinned
   *  column, viewpoint display) and the persistence meta derives the
   *  unordered-pair+type unique index atomically. */
  relation?: RelationFacet;
  /** `@Entity(..., {events})` — domain-event emission control.
   *  `false` silences the entity entirely; `{except:[...]}` silences the
   *  listed write actions. Absent = emitting (the default by design). */
  events?: import("../entity/events.js").EntityEventsConfig;
  /** `@UniqueIndex({name, …})` class-level unique-index declarations —
   *  the single source for index options; `@Unique(name, order)` column
   *  memberships reference these names. Merged parent-first via
   *  collectMetaChain (subclass re-declares a name to override). */
  uniqueIndexes?: Map<string, UniqueIndexSpec>;
  /** Class-level `@Index` specs — indexed by name; resolved against the
   *  merged column map at `getEntityPersistenceMeta` (mixin columns reach
   *  declaration here because they carry no property to decorate). */
  indexSpecs?: Map<string, IndexSpec>;
};

/** Options for `@Partition()` — the RANGE partition key declaration.
 *  Partitioning is SLICING only — retention is the orthogonal
 *  `@Retention()` declaration on the same column (or a sweep column). */
export type PartitionOptions = {
  /** pg_partman interval, e.g. "1 month" (default), "1 day", "1 week". */
  interval?: string;
  /** partman retention_keep_table — false = DROP (default), true = detach. */
  keepTable?: boolean;
  /** partman premake (future partitions kept ahead). Default: partman's. */
  premake?: number;
};

/** @deprecated Use `PartitionOptions` — `@PartitionField` was renamed. */
export type PartitionFieldOptions = PartitionOptions;

/** Options for `@PartitionChildOf()` — declares membership in a partitioned
 *  parent's atomic delete/retention unit. */
export type PartitionChildOfOptions = {
  /** The partitioned parent entity class. */
  parent: EntityClass;
  /** This entity's column referencing the parent (e.g. "conversation_uuid"). */
  ref: string;
  /** The parent's referenced column — default "uuid". */
  parentRef?: string;
};

/** SQL keywords/functions that may appear in a partial-index `where`
 *  predicate without being column references — used by the construction
 *  check that every remaining identifier is a declared entity column. */
const WHERE_KEYWORDS = new Set([
  "and", "or", "not", "is", "null", "true", "false", "in", "exists",
  "between", "like", "ilike", "similar", "to", "case", "when", "then",
  "else", "end", "distinct", "all", "any", "some", "array", "now",
  "current_setting", "current_date", "current_timestamp", "coalesce",
  "nullif", "cast", "count", "lower", "upper", "length",
]);

const META = new WeakMap<Function, ClassEntityMeta>();

function ensureMeta(ctor: Function): ClassEntityMeta {
  let m = META.get(ctor);
  if (!m) {
    m = { columns: new Map(), calculated: new Map(), notColumnKeys: new Set() };
    META.set(ctor, m);
  }
  return m;
}

function touchColumn(ctor: Function, key: PropertyKey): ColumnRegistration {
  const m = ensureMeta(ctor);
  let c = m.columns.get(key);
  if (!c) {
    c = { sqlName: String(key), isKey: false, isUnique: false };
    m.columns.set(key, c);
  }
  return c;
}

/** Data property names on a default instance (`new ctor()`), i.e. own enumerable props. */
function discoverInstancePropertyKeys(ctor: Function): string[] {
  const inst = new (ctor as any)();
  return Object.keys(inst);
}

/**
 * Walk the prototype chain of `ctor` and collect every ClassEntityMeta
 * registered by decorators, parent-first (subclass last → wins on conflicts).
 * Field decorators (@Column, @Key, @AuditableField, …) register on the
 * DECLARING class (e.g. a shared entity base), while @Entity(schema) lives on
 * the concrete subclass — inheritance must be resolved explicitly because
 * META is keyed by constructor.
 */
function collectMetaChain(ctor: Function): ClassEntityMeta[] {
  const chain: ClassEntityMeta[] = [];
  for (
    let p = ctor;
    p && p !== Function.prototype && p !== Object;
    p = Object.getPrototypeOf(p)
  ) {
    const m = META.get(p);
    if (m) {
      // Ensure implicit (non-decorated) columns on ancestors are synced too —
      // the parent's own meta may never have been through getEntityPersistenceMeta.
      syncImplicitEntityColumns(p);
      chain.unshift(m);
    }
  }
  return chain;
}

/** True when an ancestor class already has a registration for `key`. */
function hasInheritedColumnRegistration(ctor: Function, key: PropertyKey): boolean {
  for (
    let p = Object.getPrototypeOf(ctor);
    p && p !== Function.prototype && p !== Object;
    p = Object.getPrototypeOf(p)
  ) {
    if (META.get(p)?.columns.has(key)) return true;
  }
  return false;
}

/**
 * Merged column registrations for `ctor` across the prototype chain —
 * parent-first, subclass wins on conflicts.
 */
function collectEntityColumnRegistrations(
  ctor: Function,
): Map<PropertyKey, ColumnRegistration> {
  const merged = new Map<PropertyKey, ColumnRegistration>();
  for (const m of collectMetaChain(ctor)) {
    for (const [propKey, reg] of m.columns) merged.set(propKey, reg);
  }
  return merged;
}

/** Merged `@Calculated` registrations across the prototype chain — same
 *  parent-first/subclass-wins semantics as physical columns. */
function collectCalculatedRegistrations(
  ctor: Function,
): Map<PropertyKey, CalculatedRegistration> {
  const merged = new Map<PropertyKey, CalculatedRegistration>();
  for (const m of collectMetaChain(ctor)) {
    for (const [propKey, reg] of m.calculated) merged.set(propKey, reg);
  }
  return merged;
}

/** Unique-index member groups — named `@Unique(name)` memberships grouped by
 *  index name, plus a `__single__:<col>` group per bare `@Unique()` column.
 *  Shared by the partition-key rule and the @UniqueIndex validation. */
function collectUniqueMemberGroups(
  columns: EntityPersistenceMeta["columns"],
): Map<string, Set<string>> {
  const groups = new Map<string, Set<string>>();
  for (const c of Object.values(columns)) {
    if (!c.isUnique) continue;
    if (c.uniques?.length) {
      for (const u of c.uniques) {
        (groups.get(u.name) ?? groups.set(u.name, new Set()).get(u.name)!).add(c.sqlName);
      }
    } else {
      const g = `__single__:${c.sqlName}`;
      (groups.get(g) ?? groups.set(g, new Set()).get(g)!).add(c.sqlName);
    }
  }
  return groups;
}

/** Registers every implicit column + `design:type` / nullability when not already set by decorators. */
export function syncImplicitEntityColumns(ctor: Function): void {
  const m = META.get(ctor);
  if (!m?.tableName) return;
  const discovered = discoverInstancePropertyKeys(ctor);
  const decorated = [...m.columns.keys()].map((k) => String(k));
  const keys = [...new Set([...discovered, ...decorated])];

  for (const name of keys) {
    const key = name as PropertyKey;
    const metaKey = name as string | symbol;
    if (m.notColumnKeys.has(key)) continue;
    // Skip properties already decorated on an ancestor: their registration
    // (with @Column/@Key/@AuditableField flags) is inherited via the
    // prototype-chain merge in getEntityPersistenceMeta — creating a fresh
    // bare registration here would shadow the decorated one on merge.
    if (hasInheritedColumnRegistration(ctor, key)) continue;
    if (hasInheritedCalculatedRegistration(ctor, key)) continue;
    touchColumn(ctor, key);
  }
}

/** True when an ancestor class already has a `@Calculated` registration for `key`. */
function hasInheritedCalculatedRegistration(ctor: Function, key: PropertyKey): boolean {
  for (
    let p = Object.getPrototypeOf(ctor);
    p && p !== Function.prototype && p !== Object;
    p = Object.getPrototypeOf(p)
  ) {
    if (META.get(p)?.calculated.has(key)) return true;
  }
  return false;
}

/**
 * Maps the class to a DB table. Optional argument overrides the table name;
 * if omitted, the table name equals the class name.
 */
/** `@Entity` second argument — a schema name (existing form) or an
 *  options object: `{schema?, events?}` where `events:false` opts the
 *  entity out of domain-event emission entirely and
 *  `events:{except:[...]}` silences only the listed write actions. */
export type EntityOptions = {
  schema?: string;
  events?: import("../entity/events.js").EntityEventsConfig;
};

export function Entity(tableName?: string, schema?: string): (ctor: Function) => void;
export function Entity(tableName?: string, options?: EntityOptions): (ctor: Function) => void;
export function Entity(tableName?: string, schemaOrOptions?: string | EntityOptions) {
  return function <T extends Function>(ctor: T): T {
    const m = ensureMeta(ctor);
    m.tableName = tableName ?? ctor.name;
    const schema = typeof schemaOrOptions === "string" ? schemaOrOptions : schemaOrOptions?.schema;
    if (schema) m.tableSchema = schema;
    if (typeof schemaOrOptions === "object" && schemaOrOptions.events !== undefined) {
      m.events = schemaOrOptions.events;
    }
    // Expose table name via standard Reflect API for external consumers (no import needed).
    // Used by the SDK's CacheKeyBuilder and any other tooling that needs the table name
    // without importing @primebrick/dal-pg.
    Reflect.defineMetadata("primebrick:tableName", m.tableName, ctor);
    return ctor;
  };
}

/**
 * `@PublicEntity("user_profiles")` — declares an entity on the cross-service
 * `public` schema: the shared platform surface (shared-table contracts and
 * BE-owned business entities). This is the ONLY alternative to
 * primary-schema resolution available to module code — free-form schema
 * pins are reserved for dal-internal machinery (translation entities).
 *
 * Self-limiting by construction: a service whose declared schema domain
 * does not include `public` fails `resolveEntitySchema` at boot
 * (SchemaDomainViolationError) — microservices cannot opt into `public`.
 */
export function PublicEntity(tableName?: string): (ctor: Function) => void;
export function PublicEntity(tableName?: string, options?: Omit<EntityOptions, "schema">): (ctor: Function) => void;
export function PublicEntity(tableName?: string, options?: Omit<EntityOptions, "schema">) {
  return Entity(tableName, { ...options, schema: "public" });
}

function assertNonEmptyColumnOptions(o: ColumnOptions): void {
  if (
    o.sqlName === undefined &&
    o.pgType === undefined &&
    o.length === undefined &&
    o.precision === undefined &&
    o.scale === undefined &&
    o.nullable === undefined &&
    o.defaultSql === undefined &&
    o.default === undefined &&
    o.jsType === undefined &&
    o.castInJoin === undefined &&
    o.writeMode === undefined
  ) {
    throw new TypeError(
      "@Column({ … }) requires at least one of: sqlName, pgType, length, precision/scale, nullable, defaultSql, default, jsType, castInJoin, writeMode"
    );
  }
}

/** Override SQL name / `pgType` / `nullable` only; otherwise the property is already a column by convention. */
export function Column(sqlName: string): PropertyDecorator;
export function Column(opts: ColumnOptions): PropertyDecorator;
export function Column(sqlNameOrOpts: string | ColumnOptions): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    const ctor = (target as { constructor: Function }).constructor;
    const col = touchColumn(ctor, propertyKey);

    if (typeof sqlNameOrOpts === "string") {
      col.sqlName = sqlNameOrOpts;
    } else {
      assertNonEmptyColumnOptions(sqlNameOrOpts);
      if (sqlNameOrOpts.sqlName !== undefined) col.sqlName = sqlNameOrOpts.sqlName;
      if (sqlNameOrOpts.pgType !== undefined) col.pgType = sqlNameOrOpts.pgType;
      if (sqlNameOrOpts.length !== undefined) col.length = sqlNameOrOpts.length;
      if (sqlNameOrOpts.precision !== undefined) col.precision = sqlNameOrOpts.precision;
      if (sqlNameOrOpts.scale !== undefined) col.scale = sqlNameOrOpts.scale;
      if (sqlNameOrOpts.nullable !== undefined) {
        col.nullable = sqlNameOrOpts.nullable;
        col.nullableAuthored = true;
      }
      if (
        sqlNameOrOpts.default !== undefined &&
        sqlNameOrOpts.defaultSql !== undefined
      ) {
        throw new TypeError(
          "@Column({ … }): 'default' (ColumnDefault enum) and 'defaultSql' (raw) are mutually exclusive"
        );
      }
      if (sqlNameOrOpts.default !== undefined) col.defaultSql = sqlNameOrOpts.default;
      if (sqlNameOrOpts.defaultSql !== undefined) col.defaultSql = sqlNameOrOpts.defaultSql;
      if (sqlNameOrOpts.jsType !== undefined) col.jsType = sqlNameOrOpts.jsType;
      if (sqlNameOrOpts.castInJoin !== undefined) col.castInJoin = sqlNameOrOpts.castInJoin;
      if (sqlNameOrOpts.writeMode !== undefined && sqlNameOrOpts.writeMode !== "full") col.writeMode = sqlNameOrOpts.writeMode;
    }
  };
}

/** Options for `@Calculated()` — a SQL-projected read-only expression. */
export type CalculatedOptions = {
  /** Result alias — defaults to the property key. */
  sqlName?: string;
  /** Declared SQL result type of `expr` — e.g. `"int4"` for `count(*)::int`,
   *  `"timestamptz"` for `max(created_at)`. The annotation is erased at
   *  transpile; without it the column resolves `type:"text"` in meta and
   *  hydrates by driver default. */
  pgType?: string;
  /** `expr` may evaluate to NULL — declare it so meta `nullable` is honest.
   *  (`?` on the prop means "may be absent on non-read paths" — a different
   *  fact; both are legal together.) */
  nullable?: boolean;
};

/**
 * Marks a property as a calculated SQL projection — never a physical column.
 * The expression lives ONCE on the entity class; the DAL injects it as
 * `Project.expr` on every list/get and substitutes it into WHERE/ORDER BY,
 * so calculated columns are sortable/filterable like physical ones.
 * `expr` may reference the base table via the `{self}` token (rendered as
 * `"schema"."table"`); correlated subqueries must be scalar (≤1 row).
 */
export function Calculated(expr: string, opts?: CalculatedOptions): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    const ctor = (target as { constructor: Function }).constructor;
    const m = ensureMeta(ctor);
    // Never a physical column: block the implicit-column convention AND any
    // explicit registration — DDL can never create it.
    m.notColumnKeys.add(propertyKey);
    m.columns.delete(propertyKey);
    m.calculated.set(propertyKey, {
      sqlName: opts?.sqlName ?? String(propertyKey),
      expr,
      pgType: opts?.pgType,
      nullable: opts?.nullable,
    });
  };
}

/** Excludes the property from meta schema / migration and from future DAL queries. */
export function IsNotColumn(): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    const ctor = (target as { constructor: Function }).constructor;
    const m = ensureMeta(ctor);
    m.notColumnKeys.add(propertyKey);
    m.columns.delete(propertyKey);
  };
}

/** Class-level unique-index declaration — the ONLY place index options
 *  live. Referenced by `@Unique(name, order)` column memberships.
 *
 *  Enforcement (construction-time, in `getEntityPersistenceMeta`):
 *  - a `@Unique(name, …)` membership with no matching `@UniqueIndex({name})`
 *    throws — index options cannot be smuggled per-column;
 *  - a `@UniqueIndex` with zero member columns throws;
 *  - `where` may only reference the entity's own columns, and must NOT
 *    contain a `deleted_at` predicate (declare `aliveOnly` instead);
 *  - `aliveOnly` is only meaningful on Deletable entities. */
export type UniqueIndexSpec = {
  /** Index name — deterministic, matches `pg_indexes.indexname`. */
  name: string;
  /** Partial-index predicate (raw SQL, entity columns only, no `deleted_at`
   *  terms — those come from `aliveOnly`). Emitted as `(where) AND (deleted_at
   *  IS NULL)` when aliveOnly also resolves. */
  where?: string;
  /** Append `AND deleted_at IS NULL` — DEFAULT true on Deletable entities
   *  (a full unique would let a tombstone block re-creation of the value
   *  forever). Explicit `false` opts out; explicit `true` on a non-Deletable
   *  entity is a construction error (no `deleted_at` column to predicate). */
  aliveOnly?: boolean;
  /** PG15+ `NULLS NOT DISTINCT` — NULL members of the unique group are
   *  treated as equal (they conflict instead of stacking). */
  nullsNotDistinct?: boolean;
};

/** Unique constraint (PostgreSQL: unique index in generated patches).
 *
 *  Bare `@Unique()` → auto-named single-column index `<table>_<column>_uq`.
 *  `@Unique(name, order)` → membership in the class-level `@UniqueIndex({name})`
 *  declaration (accumulates — one column may join N indexes). */
export function Unique(): PropertyDecorator;
export function Unique(indexName: string, orderPriority: number): PropertyDecorator;
export function Unique(indexName?: string, orderPriority?: number): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    const ctor = (target as { constructor: Function }).constructor;
    const col = touchColumn(ctor, propertyKey);
    col.isUnique = true;
    // Unique columns default to NOT NULL, but an explicit
    // @Column({ nullable: true }) wins (e.g. composite uniques where a
    // member is genuinely nullable, like ai_models.dtype).
    if (col.nullable === undefined) col.nullable = false;
    if (indexName !== undefined) {
      col.uniques ??= [];
      const existing = col.uniques.find((u) => u.name === indexName);
      if (existing) existing.order = orderPriority ?? 0;
      else col.uniques.push({ name: indexName, order: orderPriority ?? 0 });
    }
  };
}

/** Class-level unique-index declaration — see {@link UniqueIndexSpec}.
 *  Repeatable: one decorator per index. */
export function UniqueIndex(spec: UniqueIndexSpec): (ctor: Function) => void {
  return function <T extends Function>(ctor: T): T {
    if (!spec?.name) throw new TypeError("@UniqueIndex requires a name");
    const m = ensureMeta(ctor);
    (m.uniqueIndexes ??= new Map()).set(spec.name, { ...spec });
    return ctor;
  };
}

export type KeyOptions = {
  /** default = 'identity' */
  generated?: "identity" | "manual";
  /** SQL DEFAULT expression (raw). Only used when `generated: 'manual'` or non-identity key. */
  defaultSql?: string;
};

/** Marks the single-column primary key. */
export function Key(): PropertyDecorator;
export function Key(opts: KeyOptions): PropertyDecorator;
export function Key(opts?: KeyOptions): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    const ctor = (target as { constructor: Function }).constructor;
    const col = touchColumn(ctor, propertyKey);
    col.isKey = true;
    col.nullable = false;
    col.keyGenerated = opts?.generated ?? col.keyGenerated ?? "identity";
    if (opts?.defaultSql !== undefined) col.defaultSql = opts.defaultSql;

    // Expose key column via standard Reflect API for external consumers (no import needed).
    // Used by the SDK's CacheKeyBuilder as the pkey fallback when no @CacheKey() and no uuid.
    Reflect.defineMetadata(
      "primebrick:keyColumn",
      { propertyKey: String(propertyKey), sqlName: col.sqlName },
      ctor,
    );
  };
}

/** Marks a field as auditable (created_at, created_by, updated_at, updated_by, version). */
export function AuditableField(what: AuditableFieldType): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    const ctor = (target as { constructor: Function }).constructor;
    const col = touchColumn(ctor, propertyKey);
    col.isAuditable = true;
    col.auditableType = what;

  };
}

/** Marks a field as deletable (deleted_at, deleted_by). */
export function DeletableField(what: DeletableFieldType): PropertyDecorator;
export function DeletableField(): PropertyDecorator;
export function DeletableField(what?: DeletableFieldType): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    const ctor = (target as { constructor: Function }).constructor;
    const col = touchColumn(ctor, propertyKey);
    col.isDeletable = true;
    col.deletableType = what ?? DeletableFieldType.DELETED_AT;
    col.nullable = true;

  };
}

/** Marks a field as synchronizable (last_synced_at). */
export function SynchronizableField(what: SynchronizableFieldType): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    const ctor = (target as { constructor: Function }).constructor;
    const col = touchColumn(ctor, propertyKey);
    col.isSynchronizable = true;
    col.synchronizableType = what;

  };
}

/** Marks a field as clone tracking. `@CloneField()` defaults to
 *  `CLONED_FROM` — the single source-record pointer (`isClone`, exactly
 *  one per entity). `CLONED_AT`/`CLONED_BY` mark the immutable
 *  clone-audit columns the write path populates at clone time. */
export function CloneField(what?: CloneFieldType): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    const ctor = (target as { constructor: Function }).constructor;
    const col = touchColumn(ctor, propertyKey);
    const type = what ?? CloneFieldType.CLONED_FROM;
    col.cloneType = type;
    col.nullable = true;
    if (type === CloneFieldType.CLONED_FROM) col.isClone = true;

  };
}

/** Declares a served-meta reference: the column's value is the uid (uuid)
 *  of a record in the named entity — the single source of truth behind
 *  `type:"ref"` + `ref.entity` on the served column. Applied once on the
 *  `Auditable`/`Deletable` mixin's `*_by` actor columns it is inherited by
 *  every entity; it is also the declaration path for domain FK display
 *  refs (replacing authored `ref:` in list-configs). */
export function Ref(entity: string): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    const ctor = (target as { constructor: Function }).constructor;
    touchColumn(ctor, propertyKey).refEntity = entity;
  };
}

/** Sequence binding declaration — DATA, not logic. The write payload of a
 *  seq-bound column is never a literal string: it carries a sequence
 *  directive resolved to a literal inside the write transaction (the row
 *  and the counter commit or roll back together — atomic by construction).
 *
 *  The binding's DEFAULT sequence is never authored: it derives at
 *  persistence-meta resolution as `<table>.<field>` (the bound NAME —
 *  display data) plus its DETERMINISTIC uuid (`sequenceBoundUuid`), so
 *  the bound row's identity is known before the row exists and
 *  materialization is idempotent on `ON CONFLICT (uuid)`. A different
 *  sequence is still reachable per-write via the `{seq:{uuid}}`
 *  directive — sequences are data, not declarations. */
/** The authored sequence definition — the canonical type lives in core
 *  (`sequence.ts`) so the `@SequenceField` decl and the wire directive's
 *  expr form are ONE shape: `{pattern, step, start, tz?}` — pattern
 *  validated by `parseSequencePattern`, bigint-only `step`/`start`,
 *  `tz` an IANA zone or null. */
export type { SequenceDecl };

/** Deterministic uuid for a self-materialized sequence row — the bound
 *  name is sha256'd under a fixed namespace and the digest is formatted
 *  as a uuid (v5-style version/variant bits; NOT RFC 4122 — a private
 *  deterministic scheme). Any replica derives the same uuid from the
 *  same seed, so `INSERT … ON CONFLICT ("uuid") DO NOTHING` is
 *  idempotent without a second functional key. The sequence `name`
 *  stays display-only. */
export function sequenceBoundUuid(seed: string): string {
  const h = createHash("sha256").update(`primebrick.sequence|${seed}`, "utf8").digest("hex");
  return (
    `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-` +
    `${((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`
  );
}

/** The resolution-time shape: the authored decl plus the derived bound
 *  identity — `name` = `<table>.<field>` (display data, never an
 *  address), `uuid` = `sequenceBoundUuid(name)` (the deterministic row
 *  identity). Carried on persistence column meta and served-meta
 *  `seq.uuid`/`seq.name`. */
export type SequenceBound = SequenceDecl & { uuid: string; name: string };

/** Marks a plain text column as sequence-bound — see {@link SequenceDecl}.
 *  Accepted shape (positive form): a physical, business-owned text/varchar
 *  column — not a key, not a ref, not a partition/retention/audit/deletable/
 *  synchronizable/clone facet, not a foreign key — carrying a valid
 *  sequence definition. Anything outside that shape is a boot error at
 *  declaration or resolution time, never a runtime surprise. */
export function SequenceField(decl: SequenceDecl): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    const ctor = (target as { constructor: Function }).constructor;
    const where = `${ctor.name}.${String(propertyKey)}`;
    if (typeof decl !== "object" || decl === null) {
      throw new TypeError(`${where}: @SequenceField requires a decl {pattern, step, start, tz?}`);
    }
    try {
      parseSequencePattern(decl.pattern);
    } catch (e) {
      throw new TypeError(`${where}: @SequenceField pattern is invalid — ${(e as Error).message}`);
    }
    if (typeof decl.step !== "bigint" || decl.step === 0n) {
      throw new TypeError(`${where}: @SequenceField step must be a non-zero bigint`);
    }
    if (typeof decl.start !== "bigint") {
      throw new TypeError(`${where}: @SequenceField start must be a bigint`);
    }
    if (decl.tz !== undefined && decl.tz !== null) {
      try {
        new Intl.DateTimeFormat("en", { timeZone: decl.tz });
      } catch {
        throw new TypeError(`${where}: @SequenceField tz must be an IANA zone or null`);
      }
    }
    touchColumn(ctor, propertyKey).seqBound = { ...decl };
  };
}

/** Marks a plain text/varchar column as the IANA-zone partner of the named
 *  instant column — `@IanaOf("onboarding_at")` on `onboarding_time_zone`.
 *  The pair shares ONE widget (the datetime wheel picker): the user picks a
 *  wall-clock time in a known zone and the write carries BOTH columns
 *  atomically — the UTC instant into the partner, the zone id here.
 *
 *  The class owns the binding: the partner's served meta derives
 *  `datetime_iana_toggle` from this declaration and hand-authoring the
 *  toggle is a construction error. A datetime column WITHOUT an IANA
 *  partner is simply UTC on the wire — never browser-zone.
 *
 *  Accepted shape (positive form): a physical, business-owned text/varchar
 *  column — not a key, not a ref, not a partition/retention/audit/deletable/
 *  synchronizable/clone facet, not sequence-bound — whose partner is a
 *  `timestamptz` instant column on the same entity. One IANA partner per
 *  instant. Anything outside that shape is a boot error at declaration or
 *  resolution time, never a runtime surprise. */
export function IanaOf(instantField: string): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    const ctor = (target as { constructor: Function }).constructor;
    const where = `${ctor.name}.${String(propertyKey)}`;
    if (typeof instantField !== "string" || instantField.trim() === "") {
      throw new TypeError(`${where}: @IanaOf requires the instant partner property name`);
    }
    if (instantField === String(propertyKey)) {
      throw new TypeError(`${where}: @IanaOf cannot bind the column to itself`);
    }
    touchColumn(ctor, propertyKey).ianaOf = instantField;
  };
}

/** Marks a class as a factory-synthesized `@ReasonOf` companion entity.
 *  Reflection metadata — survives transpilation like every class fact;
 *  the schema pipeline reads it to pick the runtime-cascade resolution. */
export function markReasonCompanion(ctor: Function, of?: { ownerTable: string; parentField: string; kind: "vocab" | "graph" }): void {
  ensureMeta(ctor).reasonCompanion = true;
  if (of) ensureMeta(ctor).reasonCompanionOf = of;
}

/** Marks the VOCABULARY companion of a @ReasonOf binding with its binding
 *  facts — the orphaning-prevention enforcement (TIC-24) is data-driven,
 *  never name-surgery-driven. Applied by the factory at synthesis time. */
export function markReasonVocabulary(ctor: Function, ownerTable: string, parentField: string): void {
  ensureMeta(ctor).reasonVocabularyOf = { ownerTable, parentField };
}

/** Marks a plain nullable text/varchar column as the REASON of the named
 *  parent field — `@ReasonOf("deleted_at")` on `deleted_at_reason`. When the
 *  parent field changes, the write path asks WHY through the merged confirm
 *  dialog; the column persists the chosen vocabulary row's `label_key`
 *  verbatim so the record is self-contained history (the badge translates
 *  through i18n, never dependent on the vocabulary row lifecycle).
 *
 *  The binding carries the full ratified contract: write-once lifecycle,
 *  badge rendering, no form widget, hidden-by-default but toggleable list
 *  column, the auto-derived graph/vocabulary companion dict entities, and
 *  the write-path interception — all derived, never hand-authored.
 *
 *  Accepted shape (positive form): a physical, business-owned, NULLABLE
 *  text/varchar column — not a key, not a ref, not a partition/retention/
 *  audit/deletable/synchronizable/clone facet, not sequence-bound — whose
 *  parent is a physical column of the same entity. One reason column per
 *  parent field. Anything outside that shape is a boot error at declaration
 *  or resolution time, never a runtime surprise. */
export function ReasonOf(parentField: string): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    const ctor = (target as { constructor: Function }).constructor;
    const where = `${ctor.name}.${String(propertyKey)}`;
    if (typeof parentField !== "string" || parentField.trim() === "") {
      throw new TypeError(`${where}: @ReasonOf requires the parent field property name`);
    }
    if (parentField === String(propertyKey)) {
      throw new TypeError(`${where}: @ReasonOf cannot bind the column to itself`);
    }
    touchColumn(ctor, propertyKey).reasonOf = parentField;
  };
}

/** Marks a plain business column as write-once — settable while EMPTY,
 *  frozen once set, forever. Lifecycle is the value's own nature: there is
 *  no correction path and permission-based edit rights (field security) are
 *  a different concept never conflated with it.
 *
 *  The class owns the lifecycle: the served `write_once` derives from this
 *  declaration and hand-authoring it is a construction error. Composition:
 *  `immutable` is stricter (frozen after create even when empty) — declaring
 *  both is contradictory and rejected at meta construction.
 *
 *  Accepted shape (positive form): a physical, business-owned column — not
 *  a key, not a partition/retention/audit/deletable/synchronizable/clone
 *  facet, not sequence-bound (server-owned values have no user write-once
 *  lifecycle). On an `@IanaOf` pair the freeze is atomic on the pair: once
 *  the instant is first written both columns freeze. */
export function WriteOnce(): PropertyDecorator {
  throw new TypeError(
    "@WriteOnce() was hard-cut — migrate to @Column({ writeMode: \"once\" }) (unified writeMode enum: full|once|only). " +
      "The decorator no longer registers anything; this throw is the migration signpost, never a runtime path",
  );
}

/** FLE declaration (piece 3 ratified) — the column is sealed per-record
 *  before the SQL write funnel; plaintext never persists. It is ALWAYS
 *  encrypted at rest: `hot` only mirrors the value plaintext in the
 *  owner-process RAM query index (exact/LIKE/sort power — piece 6);
 *  absent hot = cold, display-only decrypt, zero query power.
 *  `personal_data` marks data of the person — one marked column drags the
 *  row into the erasure chain (piece 9). Hard-uniqueness is composition,
 *  never an option here: `@Unique()` + `@FieldSecured()` on the same
 *  column — the derivation intercepts the combination (piece 12.3). */
export function FieldSecured(opts?: { hot?: boolean; personal_data?: boolean }): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    const ctor = (target as { constructor: Function }).constructor;
    const col = touchColumn(ctor, propertyKey);
    col.fieldSecured = true;
    if (opts?.hot === true) col.securedHot = true;
    if (opts?.personal_data === true) col.personalData = true;
  };
}

/** Ownership edge declaration (piece 3.4 ratified) — placed on the FK
 *  column: the row's data subject is owned through the named entity. */
export function OwnershipEdge(entity: string): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    const ctor = (target as { constructor: Function }).constructor;
    touchColumn(ctor, propertyKey).ownershipEdge = entity;
  };
}

/** Marks an entity as having an audit trail table.
 *  `options.retention` overrides the audit-table retention window —
 *  default `"12 months"` (audit is a bounded operational cost, not an
 *  archive); `partman.part_config` remains the runtime source of truth. */
export function AuditTrail(options?: { retention?: string }): ClassDecorator {
  return function <T extends Function>(target: T): T {
    const m = ensureMeta(target);
    m.isAuditable = true;
    m.auditRetention = options?.retention;
    return target;
  };
}

/**
 * Marks a class as BEING an audit trail entity (e.g., AuditLogEntity).
 * Distinct from @AuditTrail() which marks an entity as HAVING an audit trail.
 * The changedByColumn specifies which property holds the actor (default: "changed_by").
 */
export function AuditTrailEntity(options?: { changedByColumn?: string }): ClassDecorator {
  return function <T extends Function>(target: T): T {
    const m = ensureMeta(target);
    m.isAuditTrailEntity = true;
    m.auditTrailChangedByColumn = options?.changedByColumn ?? "changed_by";
    return target;
  };
}

/**
 * Marks a column as the RANGE partition key of the table (pg_partman,
 * monthly/daily/…). Exactly ONE per entity. The column must be NOT NULL and
 * date/timestamptz-typed; every unique group and the primary key emitted in
 * DDL must include it (PostgreSQL requirement) — `getEntityPersistenceMeta`
 * validates this and throws otherwise, so a partitioned entity can never
 * produce an invalid table definition.
 */
export function Partition(opts?: PartitionOptions): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    const ctor = (target as { constructor: Function }).constructor;
    const col = touchColumn(ctor, propertyKey);
    col.isPartition = true;
    col.partitionOpts = opts ?? {};
    // A partition key must be NOT NULL — a NULL would not fall into any
    // RANGE partition. Explicit @Column({nullable:true}) is overridden:
    // partitioning semantics win.
    col.nullable = false;

  };
}

/**
 * @deprecated Use `@Partition` — the name carried a `retention` option that
 * conflated slicing with expiry. Retention now lives on `@Retention`.
 */
export const PartitionField = Partition;

/**
 * Declares how long rows live — the EXPIRY policy, orthogonal to
 * `@Partition` (slicing). Property decorator on the expiry column:
 * - on a `@Partition`-ed entity it MUST sit on the partition column —
 *   retention drops aged partitions (meta validation throws otherwise);
 * - on a non-partitioned entity it drives a row-level sweep
 *   (`DELETE … WHERE col < now() - duration`) in the same maintenance run.
 * `@AuditTrail` entities carry their own audit retention (`12 months`
 * default, `AuditTrail({retention})` override) — `@Retention` targets the
 * DOMAIN table, never the audit table.
 */
export function Retention(duration: string): PropertyDecorator {
  return function (target: object, propertyKey: string | symbol) {
    const ctor = (target as { constructor: Function }).constructor;
    const col = touchColumn(ctor, propertyKey);
    col.isRetention = true;
    col.retentionOpts = { duration };
  };
}

/**
 * Declares a secondary (non-unique) index — two forms:
 *
 * **Property**: bare `@Index()` → single-column btree auto-named
 * `<table>_<col>_idx`; same `name` on multiple columns → composite ordered
 * by `order`; index-level options (`using`/`opclass`/`where`/`with`) must be
 * identical on every member; `sort`/`nulls` are per-member.
 *
 * **Class**: `@Index({ name, columns: [...], ... })` — the spec form for
 * indexes on mixin-owned columns (`created_at`, `deleted_at`, …) or
 * spec-owned composites; `columns` order IS the index order and each member
 * may carry `sort`/`nulls`. A spec name must not collide with a
 * property-level group.
 *
 * Unique indexes stay on `@Unique()`/`@UniqueIndex()`.
 */
export function Index(spec: IndexSpec): ClassDecorator;
export function Index(): PropertyDecorator;
export function Index(opts: IndexOptions): PropertyDecorator;
export function Index(opts?: IndexOptions | IndexSpec): ClassDecorator | PropertyDecorator {
  const isSpec = opts !== undefined && Array.isArray((opts as IndexSpec).columns);
  return function (target: object | Function, propertyKey?: string | symbol): unknown {
    if (propertyKey === undefined) {
      // class target — spec form
      if (!isSpec) {
        throw new TypeError(
          "class-level @Index requires a spec with `columns` — property options belong on columns",
        );
      }
      const spec = opts as IndexSpec;
      if (!spec.name) throw new TypeError("@Index spec requires a name");
      if (spec.columns.length === 0) throw new TypeError(`@Index("${spec.name}") declares no columns`);
      const m = ensureMeta(target as Function);
      if ((m.indexSpecs ??= new Map()).has(spec.name)) {
        throw new TypeError(`@Index spec "${spec.name}" is declared twice`);
      }
      m.indexSpecs.set(spec.name, { ...spec });
      return target;
    }
    // property target — membership form
    if (isSpec) {
      throw new TypeError(
        "property-level @Index does not take `columns` — a spec with columns belongs on the class",
      );
    }
    const ctor = (target as { constructor: Function }).constructor;
    const col = touchColumn(ctor, propertyKey);
    col.indexOpts = (opts ?? {}) as IndexOptions;
    return undefined;
  };
}

/**
 * Declares a FOREIGN KEY constraint referencing another entity's column.
 * `target` is a lazy thunk (`() => CustomerEntity`) so circular entity
 * references resolve at meta-read time, not class-eval time.
 * Minimal form `@ForeignKey(() => CustomerEntity)` references the target's
 * `@Key()` column with `ON DELETE RESTRICT` / `ON UPDATE NO ACTION` —
 * the zero-option path is the safest behavior.
 * Note: a partitioned parent (`@PartitionField`) cannot be a plain FK target
 * unless the referenced unique constraint includes the partition key —
 * meta validation throws and points to `@PartitionChildOf` for that shape.
 */
export function ForeignKey(target: () => EntityClass, opts?: ForeignKeyOptions): PropertyDecorator {
  return function (t: object, propertyKey: string | symbol) {
    const ctor = (t as { constructor: Function }).constructor;
    const col = touchColumn(ctor, propertyKey);
    col.foreignKey = { target, opts: opts ?? {} };
  };
}

/**
 * Declares this entity a logical child of a `@PartitionField`-partitioned
 * parent: it joins the parent's atomic delete and retention purge unit.
 * Needed because a partitioned parent cannot host a plain FOREIGN KEY
 * (unique constraints must contain the partition key) — the relationship
 * is application-level, enforced by the repository cascade and the
 * partition-maintenance purge. Entities that merely REFERENCE a parent
 * (telemetry, logs) simply don't declare this.
 */
export function PartitionChildOf(opts: PartitionChildOfOptions): ClassDecorator {
  return function <T extends Function>(target: T): T {
    const m = ensureMeta(target);
    m.partitionChildOf = opts;
    return target;
  };
}

/**
 * Marks an entity as a dictionary/enum surface — typically set ONCE on a
 * shared base class (e.g. DictEntityBase) so every subclass inherits the
 * marker through collectMetaChain. `opts` becomes the served meta `dict`
 * facet; redeclaring on a concrete class replaces it wholesale.
 */
export function Dict(opts?: DictFacet): ClassDecorator {
  return function <T extends Function>(target: T): T {
    const m = ensureMeta(target);
    m.dict = opts ?? {};
    return target;
  };
}

/**
 * The entity's resolved `dict` facet — subclass-first walk of the meta
 * chain (same precedence as every class-level flag). `undefined` when no
 * ancestor carries `@Dict()`.
 */
export function getDictFacet(ctor: EntityClass): DictFacet | undefined {
  for (
    let p = ctor as Function;
    p && p !== Function.prototype && p !== Object;
    p = Object.getPrototypeOf(p)
  ) {
    const d = META.get(p)?.dict;
    if (d !== undefined) return d;
  }
  return undefined;
}

/**
 * `@Relation()` — declares a directed parent→child edge entity (e.g.
 * `customer_link`): rows are typed arcs between two entity references,
 * never standalone page entities. The served meta carries the `relation`
 * facet (no `display_field`, no pinned column — the display is
 * viewpoint-dependent: `{type.label} {child}` from the parent's page,
 * `{type.inverse_label} {parent}` from the child's); `withColumnConstraints`
 * injects `immutable: true` on the two end columns (repointing an edge is
 * delete+create); `getEntityPersistenceMeta` derives the unordered-pair
 * unique index `UNIQUE(LEAST(p,c), GREATEST(p,c), type?)` — the atomic
 * rejection of both exact duplicates and direction-reversed duplicates
 * (a reversed row is a circular reference, not "the same edge twice" —
 * no check-insert race exists because the constraint lives in the index).
 * `type_field` points at the directional vocabulary dict carrying the
 * forward/inverse label pair; `hierarchical` opts into deep-cycle
 * (3+ hops, same-type edges) detection on insert.
 */
export function Relation(opts: RelationFacet): ClassDecorator {
  return function <T extends Function>(target: T): T {
    const m = ensureMeta(target);
    m.relation = opts;
    return target;
  };
}

/**
 * The entity's resolved `relation` facet — subclass-first walk of the
 * meta chain (same precedence as `getDictFacet`). `undefined` when no
 * ancestor carries `@Relation()`.
 */
export function getRelationFacet(ctor: EntityClass): RelationFacet | undefined {
  for (
    let p = ctor as Function;
    p && p !== Function.prototype && p !== Object;
    p = Object.getPrototypeOf(p)
  ) {
    const r = META.get(p)?.relation;
    if (r !== undefined) return r;
  }
  return undefined;
}

export function isEntityClass(value: unknown): value is EntityClass {
  return typeof value === "function" && META.get(value as Function)?.tableName !== undefined;
}

/**
 * Capability probes — the entity class is the only source of truth for
 * what a service can do. The SDK cannot inspect decorators, so services
 * expose these through the `EntityServiceLike` facet contract (same
 * pattern as `DomainService.dictFacet`) and consumers never restate them.
 */

/** `true` when the entity class carries `@AuditTrail()` — i.e. it HAS an
 *  audit-trail table. Distinct from column-level `@AuditableField`, which
 *  only marks write-path-stamped columns. Named `hasAuditTrail` so it
 *  never collides with the meta-level `isAuditableEntity` probe. */
export function hasAuditTrail(ctor: EntityClass): boolean {
  return getEntityPersistenceMeta(ctor).isAuditable === true;
}

/** `true` when the entity class declares a `@CloneField` column — the
 *  `Clonable` mixin's `cloned_from`. Entities without it must not expose
 *  `/duplicate`: a clone with no tracking columns writes an untracked copy. */
export function isClonableEntity(ctor: EntityClass): boolean {
  const meta = getEntityPersistenceMeta(ctor);
  return Object.values(meta.columns).some((c) => c.isClone === true);
}

export function getTableName(ctor: EntityClass): string {
  if (!isEntityClass(ctor)) {
    throw new TypeError("Expected a class decorated with @Entity(…) or @Entity()");
  }
  return META.get(ctor as Function)!.tableName!;
}

/**
 * Returns a schema-qualified table reference for SQL generation.
 * When the entity has an explicit @Entity("table", "schema") override,
 * returns `"schema"."table"`. Otherwise returns just `"table"` (relies on search_path).
 */
export function getQualifiedTableName(ctor: EntityClass): string {
  if (!isEntityClass(ctor)) {
    throw new TypeError("Expected a class decorated with @Entity(…) or @Entity()");
  }
  const m = META.get(ctor as Function)!;
  const table = m.tableName!;
  // Schema-domain enforcement: when a domain is configured the effective
  // schema is validated against the declared set and the ref is always
  // emitted qualified — no reliance on search_path ordering.
  if (getSchemaDomain()) {
    return `"${resolveEntitySchema(m)}"."${table}"`;
  }
  if (m.tableSchema) {
    return `"${m.tableSchema}"."${table}"`;
  }
  return `"${table}"`;
}

/** Logical entity name: the class name (e.g. `CustomerEntity`). */
export function getEntityName(ctor: EntityClass): string {
  if (!isEntityClass(ctor)) {
    throw new TypeError("Expected a class decorated with @Entity(…) or @Entity()");
  }
  return (ctor as Function).name;
}

export function getColumnName(ctor: EntityClass, propertyKey: string | symbol): string {
  if (!isEntityClass(ctor)) {
    throw new TypeError("Expected a class decorated with @Entity(…) or @Entity()");
  }
  syncImplicitEntityColumns(ctor as Function);
  const reg = collectEntityColumnRegistrations(ctor as Function).get(propertyKey);
  return reg?.sqlName ?? String(propertyKey);
}

/** `@Calculated` registration for `propertyKey`, or undefined when the prop
 *  is a physical/non-existent column. Used by the query builder to swap the
 *  column ref for the raw expression in WHERE/ORDER BY. */
export function getCalculatedColumn(
  ctor: EntityClass,
  propertyKey: string | symbol,
): CalculatedRegistration | undefined {
  if (!isEntityClass(ctor)) return undefined;
  syncImplicitEntityColumns(ctor as Function);
  return collectCalculatedRegistrations(ctor as Function).get(propertyKey);
}

export function getPrimaryKeyColumn(ctor: EntityClass): string {
  if (!isEntityClass(ctor)) {
    throw new TypeError("Expected a class decorated with @Entity(…) or @Entity()");
  }
  syncImplicitEntityColumns(ctor as Function);
  const keyCols: string[] = [];
  for (const [, v] of collectEntityColumnRegistrations(ctor as Function)) {
    if (v.isKey) keyCols.push(v.sqlName);
  }
  if (keyCols.length === 0) {
    throw new TypeError("Entity is missing @Key() on exactly one property");
  }
  if (keyCols.length > 1) {
    throw new TypeError("Entity has multiple @Key() columns; only one is supported");
  }
  return keyCols[0]!;
}

/** Property keys that map to SQL columns (implicit + decorated). */
export function listEntityPersistencePropertyKeys(ctor: EntityClass): string[] {
  if (!isEntityClass(ctor)) {
    throw new TypeError("Expected a class decorated with @Entity(…) or @Entity()");
  }
  syncImplicitEntityColumns(ctor as Function);
  return [...collectEntityColumnRegistrations(ctor as Function).keys()].map((k) => String(k));
}

/** Serializable persistence metadata (for JSON compare with DB introspection). */
export type EntityPersistenceMeta = {
  entityClassName: string;
  tableSchema: string;
  tableName: string;
  /** `@AuditTrail()` — entity has audit trail table */
  isAuditable?: boolean;
  /** Factory-synthesized `@ReasonOf` companion — fixed shape, no source file:
   *  the schema pipeline resolves its columns through the runtime cascade
   *  (exact for the factory-controlled shape), never static extraction. */
  reasonCompanion?: boolean;
  /** The binding facts a companion serves — set on BOTH companions (vocab
   *  and graph): the nav derivation builds the vertical settings path
   *  `/{ownerTable}/{parentField}/{reasons|reason_graphs}` from them
   *  (TIC-26), never from name surgery. */
  reasonCompanionOf?: { ownerTable: string; parentField: string; kind: "vocab" | "graph" };
  /** Set ONLY on the VOCABULARY companion (never the graph): the binding it
   *  serves — the write path's orphaning-prevention (TIC-18/TIC-24) resolves
   *  the sibling graph table from these facts, never from name surgery. */
  reasonVocabularyOf?: { ownerTable: string; parentField: string };
  /** `@AuditTrail({retention})` — audit-table retention override (default `"12 months"`) */
  auditRetention?: string;
  /** `@AuditTrailEntity()` — entity IS an audit trail table (read-only audit log) */
  isAuditTrailEntity?: boolean;
  /** Column name used for the `changed_by` field in audit trail entities */
  auditTrailChangedByColumn?: string;
  /** `@Entity(..., {events})` — domain-event emission control.
   *  `false` silences the entity; `{except:[...]}` silences actions.
   *  Absent = emitting (the default by design). */
  events?: import("../entity/events.js").EntityEventsConfig;
  columns: Record<
    string,
    {
      propertyKey: string;
      sqlName: string;
      isKey: boolean;
      isUnique: boolean;
      /** Named unique-index memberships (`@Unique(name, order)` accumulated
       *  — the column may join N indexes; options resolve via the class-level
       *  `@UniqueIndex({name})` decl in `uniqueIndexes`). */
      uniques?: { name: string; order: number }[];
      nullable?: boolean;
      /** `nullable` was explicitly declared via `@Column({ nullable })` —
       *  decorator-imposed values and the implicit `?? false` fallback are
       *  not a declaration (see `ColumnRegistration.nullableAuthored`). */
      nullableAuthored?: boolean;
      pgType?: string;
      jsType?: JsType;
      defaultSql?: string;
      length?: number;
      precision?: number;
      scale?: number;
      inferredPgType: string;
      usePostgresIdentity: boolean;
      isAuditable?: boolean;
      auditableType?: AuditableFieldType;
      isDeletable?: boolean;
      deletableType?: DeletableFieldType;
      isSynchronizable?: boolean;
      synchronizableType?: SynchronizableFieldType;
      isClone?: boolean;
      cloneType?: CloneFieldType;
      /** `@Ref("entity")` — served-meta ref target (meta-only, no DDL FK). */
      refEntity?: string;
      /** `@SequenceField` — resolved binding: authored decl + derived
       *  default code `<table>.<field>`. */
      seqBound?: SequenceBound;
      /** `@IanaOf` — the instant partner column (sqlName) this zone column
       *  binds to. Derives `datetime_iana_toggle` on the partner's served
       *  meta; the class owns the binding. */
      ianaOf?: string;
      /** `@ReasonOf` — the parent field column (sqlName) whose change this
       *  reason column annotates. Derives write-once + badge + no-form-widget
       *  on the served meta; the class owns the binding. */
      reasonOf?: string;
      /** `@Column({ writeMode })` — the write-path lifecycle fact, resolved.
       *  `"once"` derives the served `write_once`, `"only"` the served
       *  `write_only`; the class owns it. */
      writeMode?: "once" | "only";
      /** `@FieldSecured` — FLE declaration: sealed per-record before the
       *  write funnel; physically lives in the `<table>_pii` artifact. */
      fieldSecured?: boolean;
      /** Hot mirror (piece 6) — plaintext in the RAM query index; absent
       *  = cold, display-only. Always encrypted at rest either way. */
      securedHot?: boolean;
      /** `personal_data` marker (piece 9) — drags the row into the
       *  erasure chain. */
      personalData?: boolean;
      /** `@OwnershipEdge` — FK column carrying the ownership edge fact. */
      ownershipEdge?: string;
      castInJoin?: string;
      /** `@Partition()` — RANGE partition key marker + options. */
      isPartition?: boolean;
      partitionOpts?: PartitionOptions;
      /** `@Retention(duration)` — expiry column + duration. */
      isRetention?: boolean;
      retentionOpts?: { duration: string };
    }
  >;
  /** `@Calculated` SQL projections — keyed by **result alias** (`sqlName`).
   *  Not physical columns: absent from DDL, present in read projections.
   *  `pgType`/`nullable` are the declared result-type contract (meta + hydration). */
  calculated: Record<
    string,
    { propertyKey: string; sqlName: string; expr: string; pgType?: string; nullable?: boolean }
  >;
  /** Resolved partition declaration — present when a `@Partition` exists.
   *  Slicing only — expiry lives on `retention`. */
  partition?: {
    column: string;
    interval: string;
    keepTable: boolean;
    premake?: number;
  };
  /** Resolved retention declaration — present when `@Retention` exists.
   *  On partitioned tables `column` === `partition.column` (validated);
   *  on plain tables it marks the row-sweep expiry column. */
  retention?: {
    column: string;
    duration: string;
  };
  /** Resolved child-of declaration — present when `@PartitionChildOf` exists. */
  partitionChildOf?: {
    parentTable: string;
    parentSchema: string;
    refColumn: string;
    parentRefColumn: string;
  };
  /** Resolved `@UniqueIndex` class-level declarations — keyed by name; the
   *  single source for unique-index options (`where`/`aliveOnly`/
   *  `nullsNotDistinct`). Column `uniques[]` memberships reference these. */
  uniqueIndexes?: UniqueIndexSpec[];
  /** Resolved index declarations — from `@Index()` columns, grouped + ordered. */
  indexes?: {
    name: string;
    columns: string[];
    using: IndexMethod;
    opclass?: string;
    where?: string;
    /** Per-column sort directions parallel to `columns` — present when any
     *  member declares `sort` (absent members resolve `"asc"`). */
    sort?: ("asc" | "desc")[];
    /** Per-column NULL placement parallel to `columns` — present when any
     *  member declares `nulls`; absent members resolve the direction
     *  default (asc→last, desc→first). */
    nulls?: ("first" | "last")[];
    /** Index storage parameters — from `@Index({ with })`. */
    with?: Record<string, string | number>;
    /** Raw SQL expression keys emitted verbatim (parenthesized) BEFORE the
     *  plain columns — produced by the `@Relation` pair-unique derivation
     *  (`LEAST/GREATEST` unordered-pair keys); never authored by hand. */
    expressions?: string[];
    /** Derived unique indexes (the `@Relation` pair constraint) — plain
     *  `@Index()` entries never carry it. */
    isUnique?: boolean;
  }[];
  /** Resolved foreign keys — from `@ForeignKey()` columns. */
  foreignKeys?: {
    column: string;
    refSchema: string;
    refTable: string;
    refColumn: string;
    onDelete: ForeignKeyAction;
    onUpdate: ForeignKeyAction;
    name: string;
  }[];
};

/**
 * Snapshot fragment for one @Entity class. `schema` defaults to `public`.
 * Column map is keyed by **SQL column name** so it aligns with `information_schema.columns`.
 */
export function getEntityPersistenceMeta(ctor: EntityClass, tableSchema?: string): EntityPersistenceMeta {
  if (!isEntityClass(ctor)) {
    throw new TypeError("Expected a class decorated with @Entity(…) or @Entity()");
  }
  const fn = ctor as Function;
  syncImplicitEntityColumns(fn);
  const classMeta = META.get(fn)!;
  // Entity-level schema override takes precedence; then the declared schema
  // domain primary; then the caller default (legacy `public`). Throws
  // SchemaDomainViolationError when the result is outside the domain.
  const effectiveSchema = resolveEntitySchema(classMeta, tableSchema ?? "public");
  const tableName = classMeta.tableName!;
  const entityClassName = fn.name;
  const columns: EntityPersistenceMeta["columns"] = {};
  // Merge column registrations + class-level flags across the prototype
  // chain — decorators register on the declaring class (e.g. a shared entity
  // base) while @Entity(schema) lives on the concrete subclass.
  const chain = collectMetaChain(fn);
  const colMap = collectEntityColumnRegistrations(fn);
  const inherited = <T>(pick: (m: ClassEntityMeta) => T | undefined): T | undefined => {
    for (let i = chain.length - 1; i >= 0; i--) {
      const v = pick(chain[i]);
      if (v !== undefined) return v;
    }
    return undefined;
  };
  for (const [propKey, reg] of colMap) {
    const propertyKey = String(propKey);
    // Semantic defaults — decorator/type driven, never name driven:
    //   @AuditableField(CREATED_AT|UPDATED_AT) → clock_timestamp()
    //   @AuditableField(CREATED_BY|UPDATED_BY) → 'system'  (a write that
    //     somehow lacks actor attribution blames 'system' — the safety net
    //     the physical schema has carried since 0001, now entity-declared)
    //   @AuditableField(VERSION)               → 1
    //   resolved type `uuid` on a key/unique col → gen_random_uuid() (below,
    //   after type resolution — it needs the effective pgType).
    if (reg.defaultSql === undefined) {
      if (
        reg.auditableType === AuditableFieldType.CREATED_AT ||
        reg.auditableType === AuditableFieldType.UPDATED_AT
      ) {
        reg.defaultSql = "clock_timestamp()";
      } else if (
        reg.auditableType === AuditableFieldType.CREATED_BY ||
        reg.auditableType === AuditableFieldType.UPDATED_BY
      ) {
        reg.defaultSql = "'system'";
      } else if (reg.auditableType === AuditableFieldType.VERSION) {
        reg.defaultSql = "1";
      }
    }
    const inferredPgType = inferPgTypeFromEntityColumn({
      sqlName: reg.sqlName,
      propertyKey,
      isKey: reg.isKey,
      explicitPgType: reg.pgType,
      length: reg.length,
      precision: reg.precision,
      scale: reg.scale,
      auditableType: reg.auditableType,
      deletableType: reg.deletableType,
      synchronizableType: reg.synchronizableType,
      keyGenerated: reg.keyGenerated,
      jsType: reg.jsType,
    });
    if (
      reg.defaultSql === undefined &&
      inferredPgType === "uuid" &&
      (reg.isKey || (reg.isUnique && reg.uniques === undefined))
    ) {
      // uuid key/unique columns always default to uuidv7() — the
      // canonical generated identity (PG18 native, time-ordered).
      // `default: ColumnDefault.UUID_V4_DEFAULT_GENERATED` remains
      // available for columns that explicitly need v4.
      reg.defaultSql = ColumnDefault.UUID_V7_DEFAULT_GENERATED;
    }
    // GENERATED … AS IDENTITY is integer-family only — a uuid @Key
    // (the uuid-PK end state) carries its default via `defaultSql`
    // (uuidv7()), never via an identity clause.
    const usePostgresIdentity = Boolean(
      reg.isKey &&
        (reg.keyGenerated ?? "identity") === "identity" &&
        ["int2", "int4", "int8"].includes(inferredPgType),
    );
    const entry: EntityPersistenceMeta["columns"][string] = {
      propertyKey,
      sqlName: reg.sqlName,
      isKey: reg.isKey,
      isUnique: reg.isUnique,
      inferredPgType,
      usePostgresIdentity,
    };
    if (reg.uniques !== undefined) entry.uniques = [...reg.uniques];
    if (reg.pgType !== undefined) entry.pgType = reg.pgType;
    // NOT NULL by default: `design:type` inference was removed because it is
    // transpiler-dependent (esbuild/tsx never emits it; bun collapses unions).
    // Nullable columns must declare @Column({ nullable: true }) or use a
    // decorator that implies it (@DeletableField / @CloneField). Keys and
    // uniques already set nullable=false in their decorators.
    entry.nullable = reg.nullable ?? false;
    if (reg.nullableAuthored !== undefined) entry.nullableAuthored = reg.nullableAuthored;
    if (reg.defaultSql !== undefined) entry.defaultSql = reg.defaultSql;
    if (reg.length !== undefined) entry.length = reg.length;
    if (reg.precision !== undefined) entry.precision = reg.precision;
    if (reg.scale !== undefined) entry.scale = reg.scale;
    if (reg.jsType !== undefined) entry.jsType = reg.jsType;
    if (reg.isAuditable !== undefined) entry.isAuditable = reg.isAuditable;
    if (reg.auditableType !== undefined) entry.auditableType = reg.auditableType;
    if (reg.isDeletable !== undefined) entry.isDeletable = reg.isDeletable;
    if (reg.deletableType !== undefined) entry.deletableType = reg.deletableType;
    if (reg.isSynchronizable !== undefined) entry.isSynchronizable = reg.isSynchronizable;
    if (reg.synchronizableType !== undefined) entry.synchronizableType = reg.synchronizableType;
    if (reg.isClone !== undefined) entry.isClone = reg.isClone;
    if (reg.cloneType !== undefined) entry.cloneType = reg.cloneType;
    if (reg.refEntity !== undefined) entry.refEntity = reg.refEntity;
    if (reg.seqBound !== undefined) {
      // Positive-form enforcement at resolution: a seq-bound column is a
      // plain business-owned text/varchar column — nothing else.
      const facet = reg.refEntity !== undefined ? "ref"
        : reg.foreignKey !== undefined ? "foreignKey"
        : reg.isKey ? "key"
        : reg.isPartition ? "partition"
        : reg.isRetention ? "retention"
        : reg.isAuditable ? "auditable"
        : reg.isDeletable ? "deletable"
        : reg.isSynchronizable ? "synchronizable"
        : reg.isClone ? "clone"
        : undefined;
      if (facet !== undefined) {
        throw new TypeError(
          `${entityClassName}.${propertyKey}: @SequenceField on a ${facet} column — ` +
            `seq-bound columns are plain business text columns`,
        );
      }
      if (inferredPgType !== "text" && !inferredPgType.startsWith("varchar")) {
        throw new TypeError(
          `${entityClassName}.${propertyKey}: @SequenceField requires text/varchar storage, got "${inferredPgType}"`,
        );
      }
      const boundName = `${tableName}.${reg.sqlName}`;
      entry.seqBound = { ...reg.seqBound, name: boundName, uuid: sequenceBoundUuid(boundName) };
    }
    if (reg.writeMode !== undefined) {
      // Positive-form enforcement: write lifecycles are USER-write contracts —
      // server-owned values (keys, audit/deletion/sync/clone bookkeeping,
      // partition/retention structure, sequence-generated) have no such
      // nature and the combination is a boot error, never a runtime surprise.
      const facet = reg.isKey ? "key"
        : reg.isPartition ? "partition"
        : reg.isRetention ? "retention"
        : reg.isAuditable ? "auditable"
        : reg.isDeletable ? "deletable"
        : reg.isSynchronizable ? "synchronizable"
        : reg.isClone ? "clone"
        : reg.seqBound !== undefined ? "sequence-bound"
        : undefined;
      if (facet !== undefined) {
        throw new TypeError(
          `${entityClassName}.${propertyKey}: writeMode:"${reg.writeMode}" on a ${facet} column — ` +
            `write lifecycles are user-write contracts on plain business columns`,
        );
      }
      // `"full"` is the absent-default — never a stored fact: the options
      // type admits it for explicitness, the representation stays narrow.
      entry.writeMode = reg.writeMode === "full" ? undefined : reg.writeMode;
    }
    if (reg.castInJoin !== undefined) entry.castInJoin = reg.castInJoin;
    if (reg.isPartition !== undefined) entry.isPartition = reg.isPartition;
    if (reg.partitionOpts !== undefined) entry.partitionOpts = reg.partitionOpts;
    if (reg.isRetention !== undefined) entry.isRetention = reg.isRetention;
    if (reg.retentionOpts !== undefined) entry.retentionOpts = reg.retentionOpts;
    if (reg.fieldSecured === true) {
      entry.fieldSecured = true;
      if (reg.securedHot === true) entry.securedHot = true;
      if (reg.personalData === true) entry.personalData = true;
      // piece 12.3: uniqueness enforcement IS query power — it requires
      // the RAM index plane by construction. cold+unique contradicts the
      // cold contract (display-only, never queryable): illegal state
      // irrepresentable, boot error.
      if (reg.isUnique === true && reg.securedHot !== true) {
        throw new Error(
          `entity: column "${reg.sqlName}" combines @Unique() + @FieldSecured() without hot — ` +
            `uniqueness enforcement requires the RAM query plane; declare @FieldSecured({ hot: true }) or drop @Unique()`,
        );
      }
    }
    if (reg.ownershipEdge !== undefined) entry.ownershipEdge = reg.ownershipEdge;
    columns[reg.sqlName] = entry;
  }

  // ── FLE anonymize capability auto-derivation (piece 7.5, Q-mixin-B
  //    ratified): `@FieldSecured` IS the declaration — any entity carrying
  //    at least one secured column gains the system-owned write-once
  //    `anonymized_at` audit-class column during meta collection. Never a
  //    mixin you can forget: the illegal state is impossible to represent.
  //    Schema-diff/migrations see it as any column; the erasure operation
  //    of piece 9 writes it once (null → timestamp). */
  const hasSecuredColumns = Object.values(columns).some((c) => c.fieldSecured === true);
  if (hasSecuredColumns && columns.anonymized_at === undefined) {
    columns.anonymized_at = {
      propertyKey: "anonymized_at",
      sqlName: "anonymized_at",
      isKey: false,
      isUnique: false,
      inferredPgType: "timestamptz",
      usePostgresIdentity: false,
      nullable: true,
      writeMode: "once",
      // The system-derived declaration carries no source annotation — the
      // canonical semantic channel pins the type instead: `instant` resolves
      // timestamptz in both the runtime cascade and the schema pipeline.
      jsType: "instant",
    };
  }

  // ── @IanaOf resolution — the binding is class-internal, so validation
  //    runs against the fully resolved column map (declaration-order free).
  //    Positive form: a plain business text/varchar column whose partner is
  //    a timestamptz instant column of the same entity; one zone partner
  //    per instant. */
  const ianaBoundInstants = new Map<string, string>();
  for (const [propKey, reg] of colMap) {
    if (reg.ianaOf === undefined) continue;
    const propertyKey = String(propKey);
    const where = `${entityClassName}.${propertyKey}`;
    const entry = columns[reg.sqlName];
    if (reg.seqBound !== undefined) {
      throw new TypeError(
        `${where}: @IanaOf cannot combine with @SequenceField — ` +
          `a column is either sequence-generated or a user-picked zone, never both`,
      );
    }
    const facet = reg.refEntity !== undefined ? "ref"
      : reg.foreignKey !== undefined ? "foreignKey"
      : reg.isKey ? "key"
      : reg.isPartition ? "partition"
      : reg.isRetention ? "retention"
      : reg.isAuditable ? "auditable"
      : reg.isDeletable ? "deletable"
      : reg.isSynchronizable ? "synchronizable"
      : reg.isClone ? "clone"
      : undefined;
    if (facet !== undefined) {
      throw new TypeError(
        `${where}: @IanaOf on a ${facet} column — ` +
          `iana-partner columns are plain business text columns`,
      );
    }
    if (entry.inferredPgType !== "text" && !entry.inferredPgType.startsWith("varchar")) {
      throw new TypeError(
        `${where}: @IanaOf requires text/varchar storage, got "${entry.inferredPgType}"`,
      );
    }
    const partnerReg = colMap.get(reg.ianaOf);
    if (partnerReg === undefined) {
      throw new TypeError(
        `${where}: @IanaOf("${reg.ianaOf}") names no column on the entity class — ` +
          `the partner is referenced by its class property name`,
      );
    }
    const partnerEntry = columns[partnerReg.sqlName];
    if (!partnerEntry.inferredPgType.startsWith("timestamptz")) {
      throw new TypeError(
        `${where}: @IanaOf partner "${reg.ianaOf}" must be a timestamptz instant column, ` +
          `got "${partnerEntry.inferredPgType}" — a wall-clock pick resolves to a UTC instant`,
      );
    }
    const existing = ianaBoundInstants.get(partnerReg.sqlName);
    if (existing !== undefined) {
      throw new TypeError(
        `${where}: instant column "${partnerReg.sqlName}" is already bound to IANA column "${existing}" — ` +
          `one zone partner per instant`,
      );
    }
    ianaBoundInstants.set(partnerReg.sqlName, reg.sqlName);
    entry.ianaOf = partnerReg.sqlName;
  }

  // ── @ReasonOf resolution — the binding is class-internal, so validation
  //    runs against the fully resolved column map (declaration-order free).
  //    Positive form: a plain nullable business text/varchar column whose
  //    parent is a physical column of the same entity; one reason column
  //    per parent field. */
  const reasonBoundFields = new Map<string, string>();
  for (const [propKey, reg] of colMap) {
    if (reg.reasonOf === undefined) continue;
    const propertyKey = String(propKey);
    const where = `${entityClassName}.${propertyKey}`;
    const entry = columns[reg.sqlName];
    if (reg.seqBound !== undefined) {
      throw new TypeError(
        `${where}: @ReasonOf cannot combine with @SequenceField — ` +
          `a column is either sequence-generated or a user-captured reason, never both`,
      );
    }
    const facet = reg.refEntity !== undefined ? "ref"
      : reg.foreignKey !== undefined ? "foreignKey"
      : reg.isKey ? "key"
      : reg.isPartition ? "partition"
      : reg.isRetention ? "retention"
      : reg.isAuditable ? "auditable"
      : reg.isDeletable ? "deletable"
      : reg.isSynchronizable ? "synchronizable"
      : reg.isClone ? "clone"
      : undefined;
    if (facet !== undefined) {
      throw new TypeError(
        `${where}: @ReasonOf on a ${facet} column — ` +
          `reason columns are plain business text columns`,
      );
    }
    if (entry.inferredPgType !== "text" && !entry.inferredPgType.startsWith("varchar")) {
      throw new TypeError(
        `${where}: @ReasonOf requires text/varchar storage, got "${entry.inferredPgType}" — ` +
          `the column persists the vocabulary row label_key verbatim`,
      );
    }
    if (entry.nullable !== true) {
      throw new TypeError(
        `${where}: @ReasonOf requires a nullable column — ` +
          `the reason is empty until the first change of the parent field`,
      );
    }
    const parentReg = colMap.get(reg.reasonOf);
    if (parentReg === undefined) {
      throw new TypeError(
        `${where}: @ReasonOf("${reg.reasonOf}") names no column on the entity class — ` +
          `the parent field is referenced by its class property name`,
      );
    }
    const existing = reasonBoundFields.get(parentReg.sqlName);
    if (existing !== undefined) {
      throw new TypeError(
        `${where}: field "${parentReg.sqlName}" is already bound to reason column "${existing}" — ` +
          `one reason column per parent field`,
      );
    }
    reasonBoundFields.set(parentReg.sqlName, reg.sqlName);
    entry.reasonOf = parentReg.sqlName;
  }

  // ── @Calculated resolution — projections, never physical columns ──────
  const calculated: EntityPersistenceMeta["calculated"] = {};
  for (const [propKey, reg] of collectCalculatedRegistrations(fn)) {
    const propertyKey = String(propKey);
    if (colMap.has(propKey)) {
      throw new TypeError(
        `${entityClassName}.${propertyKey}: @Calculated property is also registered as a physical column — remove the conflicting @Column/@Key/@Unique (or @IsNotColumn-style) registration`,
      );
    }
    calculated[reg.sqlName] = {
      propertyKey,
      sqlName: reg.sqlName,
      expr: reg.expr,
      pgType: reg.pgType,
      nullable: reg.nullable,
    };
  }

  // ── @PartitionField resolution + non-eludible validation ──────────────
  const partitionCols = Object.values(columns).filter((c) => c.isPartition);
  let partition: EntityPersistenceMeta["partition"];
  if (partitionCols.length > 1) {
    throw new TypeError(
      `${entityClassName}: multiple @PartitionField columns (${partitionCols.map((c) => c.sqlName).join(", ")}) — exactly one is allowed`,
    );
  }
  if (partitionCols.length === 1) {
    const pc = partitionCols[0]!;
    if (pc.nullable !== false) {
      throw new TypeError(
        `${entityClassName}.${pc.propertyKey}: @PartitionField column must be NOT NULL (RANGE partition keys cannot be null)`,
      );
    }
    // Type check on the explicit pgType only: the annotation-resolved type
    // is not knowable at runtime (static extractor is pipeline-only), so a
    // bare `Date` prop stays a valid partition key here — the schema
    // pipeline re-validates with the resolved type (buildEntitySnapshot).
    const t = (pc.pgType ?? "").toLowerCase();
    if (t !== "" && !/^(date|timestamp|timestamptz)/.test(t)) {
      throw new TypeError(
        `${entityClassName}.${pc.propertyKey}: @PartitionField column must be date/timestamp/timestamptz (RANGE-time axis), got "${pc.pgType}"`,
      );
    }
    // PostgreSQL: every unique constraint on a partitioned table must
    // contain the partition key. Single-column uniques are a group of one.
    const groups = collectUniqueMemberGroups(columns);
    for (const [group, cols] of groups) {
      if (!cols.has(pc.sqlName)) {
        throw new TypeError(
          `${entityClassName}: unique constraint "${group}" (${[...cols].join(", ")}) does not include the partition key "${pc.sqlName}" — PostgreSQL rejects partitioned tables whose unique constraints lack the partition column. Add @PartitionField's column to the @Unique group (e.g. @Unique("${group === `__single__:${pc.sqlName}` ? `${tableName}_uq` : group}", 1)).`,
        );
      }
    }
    partition = {
      column: pc.sqlName,
      interval: pc.partitionOpts?.interval ?? "1 month",
      keepTable: pc.partitionOpts?.keepTable ?? false,
      premake: pc.partitionOpts?.premake,
    };
  }

  // ── @Retention resolution + validation ──────────────────────────────
  const retentionCols = Object.values(columns).filter((c) => c.isRetention);
  if (retentionCols.length > 1) {
    throw new TypeError(
      `${entityClassName}: multiple @Retention columns (${retentionCols.map((c) => c.sqlName).join(", ")}) — exactly one is allowed`,
    );
  }
  let retention: EntityPersistenceMeta["retention"];
  if (retentionCols.length === 1) {
    const rc = retentionCols[0]!;
    const t = (rc.pgType ?? "").toLowerCase();
    if (t !== "" && !/^(date|timestamp|timestamptz)/.test(t)) {
      throw new TypeError(
        `${entityClassName}.${rc.propertyKey}: @Retention column must be date/timestamp/timestamptz (expiry is a time axis), got "${rc.pgType}"`,
      );
    }
    if (partition && partition.column !== rc.sqlName) {
      throw new TypeError(
        `${entityClassName}: @Retention must sit on the @Partition column "${partition.column}" — retention drops aged partitions, got "${rc.sqlName}"`,
      );
    }
    retention = { column: rc.sqlName, duration: rc.retentionOpts!.duration };
  }

  // ── @PartitionChildOf resolution ──────────────────────────────────────
  let partitionChildOf: EntityPersistenceMeta["partitionChildOf"];
  const childOf = inherited((m) => m.partitionChildOf);
  if (childOf) {
    const refReg = colMap.get(childOf.ref);
    if (!refReg) {
      throw new TypeError(
        `${entityClassName}: @PartitionChildOf ref "${childOf.ref}" is not a column of this entity`,
      );
    }
    const parentFn = childOf.parent as Function;
    if (!isEntityClass(parentFn)) {
      throw new TypeError(
        `${entityClassName}: @PartitionChildOf parent must be an @Entity class`,
      );
    }
    syncImplicitEntityColumns(parentFn);
    const parentCols = collectEntityColumnRegistrations(parentFn);
    const parentRefKey = childOf.parentRef ?? "uuid";
    const parentRefReg = parentCols.get(parentRefKey);
    if (!parentRefReg) {
      throw new TypeError(
        `${entityClassName}: @PartitionChildOf parentRef "${parentRefKey}" is not a column of the parent entity`,
      );
    }
    partitionChildOf = {
      parentTable: getTableName(childOf.parent),
      parentSchema: META.get(parentFn)?.tableSchema ?? effectiveSchema,
      refColumn: refReg.sqlName,
      parentRefColumn: parentRefReg.sqlName,
    };
  }

  // ── @Index resolution: group by name (auto: <table>_<col>_idx), order by `order` ──
  const indexGroups = new Map<
    string,
    {
      cols: { sqlName: string; order: number; sort?: "asc" | "desc"; nulls?: "first" | "last" }[];
      using: IndexMethod;
      opclass?: string;
      where?: string;
      with?: Record<string, string | number>;
    }
  >();
  for (const reg of colMap.values()) {
    if (!reg.indexOpts) continue;
    const o = reg.indexOpts;
    const name = o.name ?? `${tableName}_${reg.sqlName}_idx`;
    const g =
      indexGroups.get(name) ??
      { cols: [], using: o.using ?? "btree", opclass: o.opclass, where: o.where, with: o.with };
    if (
      (o.using !== undefined && o.using !== g.using) ||
      (o.where !== undefined && o.where !== g.where) ||
      (o.opclass !== undefined && o.opclass !== g.opclass) ||
      (o.with !== undefined &&
        (g.with === undefined ||
          !Object.entries(o.with).every(([k, v]) => String(v) === String(g.with![k])) ||
          Object.keys(o.with).length !== Object.keys(g.with).length))
    ) {
      throw new TypeError(
        `${entityClassName}.${reg.sqlName}: @Index group "${name}" has inconsistent using/opclass/where/with across its columns — declare them identically on every member`,
      );
    }
    if (o.using !== undefined) g.using = o.using;
    if (o.opclass !== undefined) g.opclass = o.opclass;
    if (o.where !== undefined) g.where = o.where;
    if (o.with !== undefined) g.with = o.with;
    g.cols.push({ sqlName: reg.sqlName, order: o.order ?? 0, sort: o.sort, nulls: o.nulls });
    indexGroups.set(name, g);
  }
  let indexes = indexGroups.size
    ? [...indexGroups.entries()].map(([name, g]) => {
        const cols = g.cols.sort((a, b) => a.order - b.order || a.sqlName.localeCompare(b.sqlName));
        return {
          name,
          columns: cols.map((c) => c.sqlName),
          using: g.using,
          ...(g.opclass !== undefined ? { opclass: g.opclass } : {}),
          ...(g.where !== undefined ? { where: g.where } : {}),
          ...(cols.some((c) => c.sort !== undefined)
            ? { sort: cols.map((c) => c.sort ?? ("asc" as const)) }
            : {}),
          // NULL placement resolved against each column's direction
          // (PG defaults: asc→last, desc→first) — the array is always
          // complete once any member declares `nulls`.
          ...(cols.some((c) => c.nulls !== undefined)
            ? {
                nulls: cols.map(
                  (c) => c.nulls ?? ((c.sort ?? "asc") === "desc" ? ("first" as const) : ("last" as const)),
                ),
              }
            : {}),
          ...(g.with !== undefined ? { with: g.with } : {}),
        };
      })
    : undefined;

  // ── class-level @Index specs — columns resolve from the merged column
  //    map so mixin-owned columns (created_at, deleted_at, …) can carry
  //    index membership without a re-declared property. ────────────────
  const indexSpecDecls = new Map<string, IndexSpec>();
  for (const m of collectMetaChain(ctor)) {
    if (m.indexSpecs) for (const [n, s] of m.indexSpecs) indexSpecDecls.set(n, s);
  }
  if (indexSpecDecls.size) {
    const columnNames = new Set(Object.keys(columns));
    const specIndexes = [...indexSpecDecls.values()].map((spec) => {
      if (indexGroups.has(spec.name)) {
        throw new TypeError(
          `${entityClassName}: @Index spec "${spec.name}" collides with a property-level @Index group — ` +
            `one index is owned by either a class spec or column members, not both`,
        );
      }
      const cols = spec.columns.map((entry) => {
        const member = typeof entry === "string" ? { name: entry } : entry;
        const reg = colMap.get(member.name);
        if (!reg) {
          throw new TypeError(
            `${entityClassName}: @Index spec "${spec.name}" column "${member.name}" is not a column of the entity`,
          );
        }
        return { sqlName: reg.sqlName, sort: member.sort, nulls: member.nulls };
      });
      if (spec.where !== undefined) {
        const unknownCols = [...spec.where.matchAll(/\b[a-z_][a-z0-9_]*\b/gi)]
          .map((m2) => m2[0].toLowerCase())
          .filter((id) => !WHERE_KEYWORDS.has(id) && !columnNames.has(id));
        if (unknownCols.length) {
          throw new TypeError(
            `${entityClassName}: @Index spec "${spec.name}".where references column(s) not on the entity: ` +
              `${[...new Set(unknownCols)].join(", ")}`,
          );
        }
      }
      return {
        name: spec.name,
        columns: cols.map((c) => c.sqlName),
        using: spec.using ?? ("btree" as IndexMethod),
        ...(spec.opclass !== undefined ? { opclass: spec.opclass } : {}),
        ...(spec.where !== undefined ? { where: spec.where } : {}),
        ...(cols.some((c) => c.sort !== undefined)
          ? { sort: cols.map((c) => c.sort ?? ("asc" as const)) }
          : {}),
        ...(cols.some((c) => c.nulls !== undefined)
          ? {
              nulls: cols.map(
                (c) => c.nulls ?? ((c.sort ?? "asc") === "desc" ? ("first" as const) : ("last" as const)),
              ),
            }
          : {}),
        ...(spec.with !== undefined ? { with: spec.with } : {}),
      };
    });
    indexes = [...(indexes ?? []), ...specIndexes];
  }

  // ── @Relation derived pair-unique index ─────────────────────────────
  // The unordered-pair constraint is DERIVED from the facet — never
  // authored: `UNIQUE(LEAST(p,c), GREATEST(p,c), type?)` rejects both the
  // exact duplicate and the direction-reversed duplicate atomically in
  // ONE index (a reversed insert is a circular reference, not a second
  // edge — and no check-insert race exists because the guarantee lives
  // in the index itself, not in application code). Facet fields must
  // resolve to columns carrying `@Ref` — relation ends and the type
  // vocabulary are entity references by definition.
  const relation = inherited((m) => m.relation);
  if (relation !== undefined) {
    const refSqlFor = (propKey: string, role: string): string => {
      const reg = colMap.get(propKey);
      if (reg === undefined || reg.refEntity === undefined) {
        throw new TypeError(
          `${entityClassName}: @Relation ${role} "${propKey}" must be a column carrying @Ref — relation ends and the type vocabulary are entity references by definition`,
        );
      }
      return reg.sqlName;
    };
    const pSql = refSqlFor(relation.parent_field, "parent_field");
    const cSql = refSqlFor(relation.child_field, "child_field");
    if (pSql === cSql) {
      throw new TypeError(
        `${entityClassName}: @Relation parent_field and child_field resolve to the same column "${pSql}" — an edge needs two distinct ends`,
      );
    }
    const pairIndex: NonNullable<EntityPersistenceMeta["indexes"]>[number] = {
      name: `${tableName}_pair_uq`,
      expressions: [`LEAST(${pSql}, ${cSql})`, `GREATEST(${pSql}, ${cSql})`],
      columns: relation.type_field !== undefined ? [refSqlFor(relation.type_field, "type_field")] : [],
      using: "btree",
      isUnique: true,
    };
    (indexes ?? (indexes = [])).push(pairIndex);
  }

  // ── @ForeignKey resolution ────────────────────────────────────────────
  const foreignKeys: NonNullable<EntityPersistenceMeta["foreignKeys"]> = [];
  for (const [propKey, reg] of colMap) {
    if (!reg.foreignKey) continue;
    const target = reg.foreignKey.target() as Function;
    if (!isEntityClass(target)) {
      throw new TypeError(
        `${entityClassName}.${String(propKey)}: @ForeignKey target must be an @Entity class (use a lazy thunk: () => TargetEntity)`,
      );
    }
    const targetMeta = getEntityPersistenceMeta(target as EntityClass, effectiveSchema);
    if (targetMeta.partition) {
      throw new TypeError(
        `${entityClassName}.${String(propKey)}: @ForeignKey target "${targetMeta.tableSchema}.${targetMeta.tableName}" is a partitioned table — PostgreSQL requires every referenced unique constraint to include the partition key. Use @PartitionChildOf for partition-scoped children instead.`,
      );
    }
    const o = reg.foreignKey.opts;
    const refReg = [...collectEntityColumnRegistrations(target).entries()].find(
      ([, r]) => (o.column !== undefined ? r.sqlName === o.column : r.isKey),
    );
    if (!refReg) {
      throw new TypeError(
        `${entityClassName}.${String(propKey)}: @ForeignKey — target has no column ${o.column ? `"${o.column}"` : "marked @Key()"} to reference`,
      );
    }
    foreignKeys.push({
      column: reg.sqlName,
      refSchema: targetMeta.tableSchema,
      refTable: targetMeta.tableName,
      refColumn: refReg[1].sqlName,
      onDelete: o.onDelete ?? "restrict",
      onUpdate: o.onUpdate ?? "no_action",
      name: o.name ?? `${tableName}_${reg.sqlName}_fkey`,
    });
  }

  // ── @UniqueIndex merge + construction enforcement ──────────────────────
  // Options live ONLY on the class decl; column `@Unique(name)` entries are
  // pure membership+order. Both directions are validated here so an
  // undeclared/memberless index can never reach DDL emission.
  const uniqueIndexDecls = new Map<string, UniqueIndexSpec>();
  for (const m of collectMetaChain(ctor)) {
    if (m.uniqueIndexes) for (const [n, s] of m.uniqueIndexes) uniqueIndexDecls.set(n, s);
  }
  const memberGroups = collectUniqueMemberGroups(columns);
  const deletable = Object.values(columns).some(
    (c) => c.deletableType === DeletableFieldType.DELETED_AT,
  );
  const columnNames = new Set(Object.keys(columns));
  for (const [name, spec] of uniqueIndexDecls) {
    const members = memberGroups.get(name);
    if (!members || members.size === 0) {
      throw new TypeError(
        `${entityClassName}: @UniqueIndex("${name}") declares no member columns — ` +
          `add @Unique("${name}", <order>) on the participating column(s)`,
      );
    }
    if (spec.where !== undefined) {
      if (/\bdeleted_at\b/i.test(spec.where)) {
        throw new TypeError(
          `${entityClassName}: @UniqueIndex("${name}").where must not reference "deleted_at" — ` +
            `declare aliveOnly instead (tombstone semantics live in the option, not the predicate)`,
        );
      }
      const unknownCols = [...spec.where.matchAll(/\b[a-z_][a-z0-9_]*\b/gi)]
        .map((m2) => m2[0].toLowerCase())
        .filter((id) => !WHERE_KEYWORDS.has(id) && !columnNames.has(id));
      if (unknownCols.length) {
        throw new TypeError(
          `${entityClassName}: @UniqueIndex("${name}").where references column(s) not on the entity: ` +
            `${[...new Set(unknownCols)].join(", ")} — partial-index predicates may only use the table's own columns`,
        );
      }
    }
    if (spec.aliveOnly === true && !deletable) {
      throw new TypeError(
        `${entityClassName}: @UniqueIndex("${name}").aliveOnly is only meaningful on Deletable entities ` +
          `(no "deleted_at" column to predicate on)`,
      );
    }
  }
  for (const c of Object.values(columns)) {
    for (const u of c.uniques ?? []) {
      if (!uniqueIndexDecls.has(u.name)) {
        throw new TypeError(
          `${entityClassName}.${c.propertyKey}: @Unique("${u.name}") has no matching class-level ` +
            `@UniqueIndex({name:"${u.name}", …}) declaration — index options (where/aliveOnly/nullsNotDistinct) ` +
            `are declared once at class level, never per-column`,
        );
      }
    }
  }

  return {
    entityClassName,
    tableSchema: effectiveSchema,
    tableName,
    isAuditable: inherited((m) => m.isAuditable),
    reasonCompanion: inherited((m) => m.reasonCompanion),
    reasonVocabularyOf: inherited((m) => m.reasonVocabularyOf),
    isAuditTrailEntity: inherited((m) => m.isAuditTrailEntity),
    auditTrailChangedByColumn: inherited((m) => m.auditTrailChangedByColumn),
    partition,
    retention,
    auditRetention: inherited((m) => m.auditRetention),
    events: inherited((m) => m.events),
    partitionChildOf,
    uniqueIndexes: uniqueIndexDecls.size ? [...uniqueIndexDecls.values()] : undefined,
    indexes,
    foreignKeys: foreignKeys.length ? foreignKeys : undefined,
    columns,
    calculated,
  };
}

/** FLE physical invariant (piece 4/12 ratified) — the columns that PHYSICALLY
 *  exist in the base table: every declared column EXCEPT `@FieldSecured` ones,
 *  which live exclusively in the `<table>_pii` ext artifact. Every SQL builder
 *  enumerating columns against the base table (projection, RETURNING, temp
 *  tables) MUST use this — enumerating `meta.columns` raw would reference
 *  columns the base never carries (fail-loud SQL at best). */
export function physicalBaseColumns(meta: EntityPersistenceMeta): EntityPersistenceMeta["columns"][string][] {
  return Object.values(meta.columns).filter((c) => c.fieldSecured !== true);
}
