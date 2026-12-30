/**
 * entity-service — the ONE generic CRUD service for entity routes.
 *
 * Ported from the BE's `http/entity-service.ts` so microservices can own
 * their entities end-to-end. Every BE-specific dependency is injected —
 * this module is transport-free and BE-free by construction:
 *
 *   - `repo`        — the gateway-owned Repository. Consumers NEVER pass it:
 *                     the public construction path is `dal.entityService(cfg)`,
 *                     which injects it. `repo` stays in the config only as the
 *                     injection seam for the free factory itself and for
 *                     decorated repositories (e.g. `withCache`-wrapped) that
 *                     still flow through `dal.entityService`.
 *   - `auditPort`   — defaults to `makeTableAuditPort(repo)`; override only
 *                     for ports with extra side effects (the BE adapter also
 *                     publishes entity-changed markers, which are gateway
 *                     collaboration infra, NOT required here)
 *   - `actor`       — `() => string` supplier (US passes SDK `requireActor`)
 *
 * Auditable display names are NOT configurable: for every auditable entity
 * the read paths LEFT JOIN `public.user_profiles` via the dal-owned
 * `UserProfileRefEntity` projection and emit `created_by_name` /
 * `updated_by_name` / `deleted_by_name` (COALESCE → raw actor on miss) —
 * `public` is a cross-app platform domain, exempt via
 * `PLATFORM_SHARED_TABLES` in schema-domain.ts.
 *
 * Guarantees identical to the BE version:
 * - every write returns the row produced by `RETURNING` — there is no code
 *   path that can return `{uuid}` or `{success: true}`;
 * - `version` is always the caller-observed value (optimistic lock);
 * - audit trail, actor stamping and tx propagation are identical for every
 *   entity;
 * - per-entity variation lives ONLY in `EntityServiceConfig` — never in a
 *   copied dal.
 *
 * Deliberately dropped vs the BE version:
 * - `debugCode` env toggles (env reads are banned outside bootstrap);
 * - the cache port (wrap `repo` with `withCache` at construction instead);
 * - `getPool`/`createRepository` singletons (this is a library — the caller
 *   owns the pool lifecycle).
 */

import { newUuidV7 } from "../types/uuid.js";

import { Repository } from "../repository/repository.js";
import type { DeferredTransaction } from "../dal/deferred-transaction.js";
import {
  field,
  Filter,
  Sort,
  Project,
  type FieldProjector,
  type FilterExpr,
  type JoinExpr,
} from "../query/dsl.js";
import { buildAuditableJoinsSelective } from "../audit/auditable-joins.js";
import { renderDisplayTemplate, materializeDisplayTemplate, displayTemplateKeys } from "../query/display-template.js";
import { RamQueryIndex, ramIndexRegister } from "../query/ram-index.js";
import { getSchemaDomain } from "../meta/schema-domain.js";
import { lookupEntityService, registerEntityService, entityApiName } from "./entity-registry.js";
import { AuditLogEntity } from "../audit/audit-log-entity.js";
import { UserProfileRefEntity } from "../entities/user-profile-ref-entity.js";
import { ServiceRegistryRefEntity } from "../entities/service-registry-ref-entity.js";
import { MachineProfileRefEntity } from "../entities/machine-profile-ref-entity.js";
import { isAuditableEntity } from "../repository/repository.js";
import {
  AuditableFieldType,
  CloneFieldType,
  Column,
  DeletableFieldType,
  Entity,
  getEntityPersistenceMeta,
  hasAuditTrail,
  isClonableEntity,
  Key,
  type EntityClass,
} from "../meta/entity-decorators.js";
import { reasonGraphTableName, reasonVocabularyTableName } from "../meta/reason-companions.js";
import { entityDateToApiIso } from "../meta/column-pg-io.js";
import {
  translateFilterConditions,
  type ListFilterCondition,
} from "../query/list-filters.js";
import type { AuditPort, FindOptions, TimeoutOverrideOptions, WithDeletedRecords } from "../types/types.js";
import { NotFoundError, PageOutOfRangeError, PageSizeExceededError, ReasonOrphaningError, ValidationError } from "../errors/errors.js";
import { findAuditPage } from "./audit-query.js";
import { enrichAuditDeltaRefs } from "./audit-delta-refs.js";
import {
  extJsonStringify,
  isColumnFilterable,
  matchReasonGraphRow,
  resolveReasonVerdict,
  searchableTextColumns,
  TEXTLIKE_PG_TYPES,
  PAGE_SIZE_MAX,
  type EntityMeta,
  type MetaColumn,
} from "@primebrick/core";

// ─── Public contract ─────────────────────────────────────────────────────────

export type EntityAction =
  | "meta"
  | "list"
  | "export"
  | "create"
  | "duplicate"
  | "bulkDelete"
  | "bulkRestore"
  | "get"
  | "update"
  | "delete"
  | "purge"
  | "restore"
  | "audit";

export interface EntityListQuery {
  search?: string;
  search_in?: string[];
  sort_key?: string;
  sort_dir?: "asc" | "desc";
  page?: number;
  page_size?: number;
  filters?: ListFilterCondition[];
  connector?: "AND" | "OR";
  deleted_records?: "EXCLUDED" | "ONLY" | "INCLUDED";
  [key: string]: unknown;
}

export interface EntityListResult<TEntity> {
  rows: TEntity[];
  page: number;
  page_size: number;
  total: bigint;
}

export interface BulkItem {
  uuid: string;
  /** Required on auditable entities (repo-enforced optimistic lock);
   *  absent on non-auditable ones (no version column exists). */
  version?: bigint;
}

export interface BulkUpdateItem {
  uuid: string;
  /** Required on auditable entities (repo-enforced optimistic lock);
   *  absent on non-auditable ones. */
  version?: bigint;
  [field: string]: unknown;
}

/** Identity the service resolved for THIS write — passed to `beforeCreate`/
 *  `beforeUpdate` so the hook judges the same actor that gets stamped on
 *  audit columns and trail rows, never a second ambient lookup. */
export interface WriteHookContext {
  actor: string;
}

export interface DuplicateResult {
  uuids: string[];
  errors: Array<{ uuid: string; error: string }>;
}

/** Declarative aggregate rollup projected into list rows. */
export interface AggregateDecl {
  /** Output column name, e.g. "user_count". */
  name: string;
  /** Aggregate SQL expression over the join alias, e.g. "COUNT(u.id)". */
  expr: string;
  /** Optional result cast — emitted as `CAST(<expr> [FILTER...] AS <cast>)`. */
  cast?: string;
  /** LEFT join feeding the aggregate. */
  join: {
    entity: EntityClass;
    alias: string;
    /** Property on the BASE entity (t.*). */
    base: string;
    /** Property on the JOINED entity (alias.*). */
    joined: string;
    /** Extra raw predicates applied via `FILTER (WHERE ...)`. */
    extra?: string;
  };
}

export interface EntityServiceConfig<TEntity> {
  /** Newable entity class (DB row shape). */
  entity: EntityClass & { new (): object };
  /** Repository — INTERNAL injection point only. `dal.entityService(cfg)`
   *  supplies the gateway-owned instance; callers of the free
   *  `makeEntityService` (tests, decorators such as BE `withCache`) must
   *  pass one explicitly. Consumer configs MUST NOT set it — a missing
   *  `repo` is a hard error, not a fallback. */
  repo?: Repository;
  /** Audit port — defaults to `makeTableAuditPort(repo)` (the standard
   *  `{table}_audit` writer). May be a PORT (bound to one repo) or a
   *  FACTORY `(repo) => port` resolved per write on the ACTIVE repo —
   *  the factory form is what keeps audit rows inside the caller's
   *  transaction when the op runs `svc.create(body, tx)` (a port bound
   *  at construction would write the audit row on the gateway pool —
   *  outside the tx — and survive a rollback). */
  auditPort?: AuditPort | ((repo: Repository) => AuditPort);
  /** Domain-event sink — `dal.entityService` auto-injects `dal.eventPort`
   *  (SDK `makeNatsEntityEventPort`). Every governed write emits one
   *  `EntityEvent` per affected row, subject to the entity's
   *  `@Entity(..., {events})` opt-out. Unset → no emission (silent skip,
   *  same shape as a missing audit port). Unlike `auditPort` there is no
   *  factory form: the tx path buffers drafts on the tx-scoped repo and
   *  drains them post-COMMIT — the port object itself is tx-agnostic. */
  events?: import("./events.js").EntityEventPort;
  /** Actor supplier for audit stamping (e.g. SDK `requireActor`). */
  actor?: () => string;
  /**
   * Permission-set supplier for ownership enforcement — same injection
   * pattern as `actor` (the SDK wires the ALS session's flattened grants).
   * Returning `undefined` means the session carries no permission truth and
   * is treated as UNPRIVILEGED (fail-closed) — never as an escalation.
   */
  permissions?: () => ReadonlySet<string> | undefined;
  /**
   * Row-level ownership binding — the declarative ONLY_MINE contract.
   * When present, every read/write operation is scope-enforced: actors who
   * lack the op's escalation permission mechanically derived from `scope`
   * (list → `{scope}.read.all`, get → `{scope}.read.single`, update/delete/
   * restore → `{scope}.{op}.single`) only ever reach rows whose `field`
   * column equals their own actor uuid. The forced predicate composes
   * AND-wise OUTSIDE the client filter bundle (never widenable, even with
   * a crafted OR connector); foreign rows answer NotFoundError — existence
   * is never leaked through a 403. Bypasses, by design: the `"system"`
   * actor (seeds/jobs/system keys) and session-less internal paths.
   */
  ownership?: {
    /** Owner column key — the auditable `created_by` by convention. */
    field: string;
    /** Permission scope for escalation derivation (e.g. `ai.ai_conversation`). */
    scope: string;
  };
  /** Audit trail table override — default `${tableName}_audit`. */
  auditTableName?: string;
  /** The entity's OWN display template (`"${name} (${code})"` syntax —
   *  `resolveDisplayTemplate(meta)` applied to the authored meta).
   *  Evaluated on self-ref joins: `cloned_from_name` projects the same
   *  string the FE uses for this entity's titles. Absent → self-join
   *  skipped, the ref cell renders the raw uid (COALESCE fallback). */
  display?: string | null;
  list: {
    /** Resolved entity meta — the single source of truth for the list wire
     *  contract: the `search_in` allowlist, the default search scope and the
     *  `filters[i][field]` allowlist all derive from its columns. When
     *  present, `searchableKeys`/`filterableKeys` are optional NARROWINGS
     *  intersected with the derived universe (the `sortableKeys` pattern);
     *  when absent (headless entities with no served meta) both stay
     *  required — a missing pair throws at construction, never mid-query. */
    meta?: EntityMeta;
    searchableKeys?: readonly string[];
    filterableKeys?: ReadonlySet<string>;
    /** Optional narrowing of the derived sortable universe (physical +
     *  calculated column keys + aggregate aliases). When omitted, every
     *  resolvable key is accepted; a `sort_key` outside the universe is
     *  rejected with `ValidationError` BEFORE any SQL — never `ORDER BY`
     *  on an arbitrary string. */
    sortableKeys?: ReadonlySet<string>;
    defaultSort?: { key: string; dir: "asc" | "desc" };
    extraFilters?: (q: EntityListQuery) => FilterExpr[];
    aggregates?: AggregateDecl[];
  };
  /** Atomic tx runner — INTERNAL injection point only. `dal.entityService`
   *  supplies `dal.transaction`; consumers never set it. Required only by
   *  `svc.transaction` — a missing runner fails fast at call time. */
  txRunner?: <T>(fn: (tx: Repository) => Promise<T>, options?: TimeoutOverrideOptions) => Promise<T>;
  /** Deferred-tx beginner — INTERNAL injection point only. `dal.entityService`
   *  supplies `dal.beginTransaction`; consumers never set it. Required only
   *  by `svc.beginTransaction` — a missing beginner fails fast at call time. */
  txBeginner?: (options?: TimeoutOverrideOptions) => DeferredTransaction;
  hooks?: {
    afterWrite?: (op: EntityAction, entity: TEntity) => void | Promise<void>;
    beforeCreate?: (
      body: Record<string, unknown>,
      ctx: WriteHookContext,
    ) => Record<string, unknown> | Promise<Record<string, unknown>>;
    beforeUpdate?: (
      uuid: string,
      body: Record<string, unknown>,
      ctx: WriteHookContext,
    ) => Record<string, unknown> | Promise<Record<string, unknown>>;
  };
}

/** `get` options — the by-uuid door's full contract. `throwIfNotFound:false`
 *  returns `null` instead of the NotFoundError; `deletedRecords:"INCLUDED"`
 *  reaches soft-deleted rows; `displayJoins:false` skips the display-name
 *  joins (lean entity-only read — hot paths, existence-adjacent guards). */
export type EntityGetOptions = {
  throwIfNotFound?: boolean;
  deletedRecords?: WithDeletedRecords;
  displayJoins?: boolean;
};

/** The contract every entity service must satisfy — enforced on the router. */
export interface EntityService<TEntity> {
  list(query: EntityListQuery): Promise<EntityListResult<TEntity>>;
  get(uuid: string, options?: EntityGetOptions & { throwIfNotFound?: true }): Promise<TEntity>;
  get(uuid: string, options: EntityGetOptions & { throwIfNotFound: false }): Promise<TEntity | null>;
  /** `query` — the single named internal door for code-authored reads the
   *  wire contract cannot express: `Project.field`/`Project.expr`
   *  projections (`TResult` need not be `TEntity`), `Filter.expr`,
   *  `groupBy`/`having`, `joins`, `deletedRecords`, `tableName`. Accepts
   *  the raw `FindOptions` DSL — the SQL fragments are code-authored in
   *  service source, NEVER request-authored over the wire (`svc.list`
   *  stays the sanitizable `EntityListQuery` contract). Returns rows in
   *  the caller's declared shape; no `toDto` mapping. */
  query<TResult = TEntity>(
    fields?: FieldProjector[] | null,
    options?: FindOptions,
  ): Promise<TResult[]>;
  /** `find` — the single-row variant of `query` (`repo.find` pass-through):
   *  `LIMIT 1`, honors `throwIfNotFound` (default true → `NotFoundError`).
   *  Same code-authored DSL door — `svc.find(fields, opts)` is the 1:1
   *  governed replacement for `dal.find(entity, fields, opts)`. */
  find<TResult = TEntity>(
    fields?: FieldProjector[] | null,
    options?: FindOptions,
  ): Promise<TResult | null>;
  /** `exists` — boolean existence probe (`SELECT EXISTS(SELECT 1 …)`):
   *  the cheap "does it exist" door — no row materialized, no dto. */
  exists(options?: FindOptions): Promise<boolean>;
  /** `checkExists` — wire-shaped unique probe backing the derived
   *  `GET check-exists` route: conditions arrive as list filters
   *  (`{field, op, value}` — already group-validated upstream by the
   *  SDK route), translate through the SAME list-filter machinery and
   *  probe `SELECT EXISTS` alive-by-default. Never a count, never a row. */
  checkExists(conditions: ListFilterCondition[]): Promise<boolean>;
  create(body: Record<string, unknown>, tx?: Repository): Promise<TEntity>;
  update(
    uuid: string,
    /** `version` is required in the body on auditable entities
     *  (repo-enforced optimistic lock) and absent on non-auditable ones
     *  (no version column — passing it would target a missing column). */
    body: Record<string, unknown> & { version?: bigint },
    tx?: Repository,
  ): Promise<TEntity>;
  delete(uuid: string, version?: bigint, reasons?: Record<string, string>): Promise<TEntity>;
  restore(uuid: string, version?: bigint, reasons?: Record<string, string>): Promise<TEntity>;
  purge(uuid: string, version?: bigint): Promise<TEntity>;
  duplicate(uuids: string[]): Promise<DuplicateResult>;
  bulkDelete(items: BulkItem[], reasons?: Record<string, string>): Promise<unknown>;
  bulkRestore(items: BulkItem[], reasons?: Record<string, string>): Promise<unknown>;
  /** Internal bulk ops — NOT wire actions (no route registers on them):
   *  atomic `updateMany`/`hardDeleteMany` for service-internal batch work
   *  (config batch writes, retention purges). The per-entity bulk gating
   *  lives in the entity's declared actions and is untouched by these. */
  bulkUpdate(items: BulkUpdateItem[]): Promise<unknown>;
  bulkPurge(items: BulkItem[]): Promise<unknown>;
  /** `transaction` — atomic multi-op work through the governed surface:
   *  the callback receives a tx-scoped `Repository`; pass it to the same
   *  `svc.*` ops (`svc.create(body, tx)`, `svc.update(uuid, body, tx)`,
   *  `svc.query(fields, opts)` does not take tx — query inside the
   *  callback via `tx.findAll` if the row must join the tx). BEGIN /
   *  COMMIT / ROLLBACK is automatic. Requires the gateway tx runner
   *  (`dal.entityService` injects it) — fails fast otherwise. */
  transaction<T>(
    fn: (tx: Repository) => Promise<T>,
    options?: TimeoutOverrideOptions,
  ): Promise<T>;
  /** `beginTransaction` — the deferred-tx door for ref()-bound
   *  single-statement writes (`tx.add/update/...` return `Deferred`
   *  handles whose `.ref()` binds one op's RETURNING into another — the
   *  ONLY form that compiles a multi-write CTE). Repo ops inside carry
   *  `{ actor }` explicitly by contract. Requires the gateway tx
   *  beginner (`dal.entityService` injects it) — fails fast otherwise. */
  beginTransaction(options?: TimeoutOverrideOptions): DeferredTransaction;
  audit(uuid: string, page: number, limit: number): Promise<unknown>;
  /** `options_source:"audit.actors"` vocabulary feed — the distinct
   *  writers of THIS table, label-resolved through `public.user_profiles`.
   *  PRESENT only when the entity has audit actor columns (`Auditable`
   *  mixin / `auditableType`) — the route registers on this capability,
   *  never on the audit-trail-table flag. */
  auditActors?(q?: {
    page?: number;
    page_size?: number;
    search?: string;
  }): Promise<{
    items: { value: string; label: string; group: number }[];
    page: number;
    page_size: number;
    total: bigint;
  }>;
  stream(query: EntityListQuery): AsyncGenerator<TEntity>;
  /** The entity's `dict` facet when the class carries `@Dict` — the
   *  entity-router injects it into served meta (`dict`). */
  dictFacet?: import("@primebrick/core").DictFacet;
  /** `Auditable` mixin / `auditableType` columns on the entity class —
   *  the entity HAS audit actor columns (`created_by`/`updated_by`/…).
   *  Distinct from `@AuditTrail` (the separate history table): a table
   *  can stamp writers without keeping a change log. */
  auditable?: boolean;
  /** `Clonable` mixin on the entity class — `/duplicate` may register
   *  only when true. Derived, never restated in the decl. */
  clonable?: boolean;
}

// ─── Standard audit port ─────────────────────────────────────────────────────

/**
 * `makeTableAuditPort` — writes audit log rows to `{tableName}_audit` via the
 * given repository. This is the service-side counterpart of the BE's
 * `EntityAuditPort`, minus the Redis/NATS entity-changed markers (those
 * belong to gateway collaboration infra). The audit row write itself is
 * always performed.
 */
/** Actor-name resolution for the audit snapshot — one truthful lookup per
 *  actor per process lifetime: the snapshot freezes the name at write time
 *  by definition, so a cached resolution is never the wrong value for the
 *  attribution semantics. uuid-shaped actors resolve via user_profiles;
 *  fictitious writers (system, migration-*, nats subjects) are
 *  self-describing — the raw value IS the name; unresolved uuids cache as
 *  null (the read path falls back there — orphan actors stay orphans). */
const actorNameCache = new Map<string, string | null>();
const ACTOR_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export async function resolveActorName(repo: Repository, actor: string): Promise<string | null> {
  if (actorNameCache.has(actor)) return actorNameCache.get(actor)!;
  let name: string | null;
  if (actor.startsWith("machine:")) {
    // R3 machine rung — the namespaced machine actor resolves through the
    // platform machine registry, exactly like a bare uuid resolves through
    // user_profiles. Miss (revoked/hard-deleted machine) degrades to null
    // — the audit read-time COALESCE keeps the raw actor visible.
    try {
      const rows = (await repo.findAll(
        MachineProfileRefEntity,
        [Project.field(field(MachineProfileRefEntity, "name" as never))],
        {
          filters: [Filter.fieldValue(field(MachineProfileRefEntity, "uuid" as never), "=", actor.slice("machine:".length))],
        },
      )) as unknown as { name?: string | null }[];
      name = rows[0]?.name ?? null;
    } catch {
      name = null;
    }
  } else if (!ACTOR_UUID_RE.test(actor)) {
    name = actor;
  } else {
    try {
      const rows = (await repo.findAll(
        UserProfileRefEntity,
        [Project.field(field(UserProfileRefEntity, "display_name" as never))],
        {
          filters: [Filter.fieldValue(field(UserProfileRefEntity, "uuid" as never), "=", actor)],
        },
      )) as unknown as { display_name?: string | null }[];
      name = rows[0]?.display_name ?? null;
    } catch {
      name = null;
    }
  }
  actorNameCache.set(actor, name);
  return name;
}

// ─── @ReasonOf mandate evaluation (TIC-22/TIC-23) ─────────────────────────
//
// The write path evaluates the DESTINATION STATE of the watched field —
// never the op type: delete and restore are the same machine. The companion
// tables are fixed-shape templates read through shared shape classes + the
// `tableName` override — exactly the audit-table precedent (the factory
// declares them "unchanged, exactly like the audit-table precedent").

@Entity("reason_vocab_read_shape")
class ReasonVocabReadShape {
  @Key({ generated: "manual", defaultSql: "uuidv7()" })
  @Column({ pgType: "uuid" })
  uuid!: string;

  @Column({ pgType: "varchar", length: 100 })
  label_key!: string;

  @Column({ pgType: "timestamptz", nullable: true })
  deleted_at?: Date | null;
}

@Entity("reason_graph_read_shape")
class ReasonGraphReadShape {
  @Key({ generated: "manual", defaultSql: "uuidv7()" })
  @Column({ pgType: "uuid" })
  uuid!: string;

  @Column({ pgType: "int4" })
  sort!: number;

  @Column({ pgType: "jsonb", nullable: true })
  condition?: unknown;

  @Column({ pgType: "jsonb" })
  value!: unknown;

  @Column({ pgType: "timestamptz", nullable: true })
  deleted_at?: Date | null;
}

/**
 * evaluateReasonMandates — the write-path enforcement of `@ReasonOf`
 * mandates. Runs BEFORE the write inside delete/restore (and their bulk
 * twins): loads the binding's companion graph + vocabulary, evaluates the
 * destination state through the shared core engine, and returns the FINAL
 * reasons map the write must carry — enriched (fixed), validated (ask),
 * or stripped-clean (none). Throws `ValidationError` on mandated-missing,
 * foreign, or forbidden reasons: the write never happens.
 */
async function evaluateReasonMandates(
  activeRepo: Repository,
  entity: EntityClass,
  destination: "delete" | "restore",
  reasons: Record<string, string | null> | undefined,
): Promise<Record<string, string | null> | undefined> {
  const meta = getEntityPersistenceMeta(entity);
  const deletedAtCol = Object.values(meta.columns).find(
    (c) => c.deletableType === DeletableFieldType.DELETED_AT,
  );
  if (!deletedAtCol) return reasons;
  const binding = Object.values(meta.columns).find((c) => c.reasonOf === deletedAtCol.sqlName);
  if (!binding) return reasons;

  const parentField = deletedAtCol.sqlName;
  const vocabTable = reasonVocabularyTableName(meta.tableName, parentField);
  const graphTable = reasonGraphTableName(meta.tableName, parentField);

  const [vocabRows, graphRows] = await Promise.all([
    activeRepo.findAll(ReasonVocabReadShape, null, { tableName: vocabTable }) as Promise<
      Array<{ uuid: string; label_key: string }>
    >,
    activeRepo.findAll(ReasonGraphReadShape, null, { tableName: graphTable }) as Promise<
      Array<{ sort: number; condition: never; value: never }>
    >,
  ]);

  // The destination is a fact of the FIELD, never of the op name.
  const record: Record<string, unknown> = {
    [parentField]: destination === "delete" ? new Date() : null,
  };
  const matched = matchReasonGraphRow(graphRows as never, record);
  const verdict = resolveReasonVerdict(
    matched as never,
    vocabRows.map((r) => r.uuid),
  );

  const out: Record<string, string | null> = { ...(reasons ?? {}) };

  if (verdict.kind === "none") {
    if (out[parentField] != null) {
      throw new ValidationError(
        `${meta.entityClassName}.${parentField}: the destination state of this transition mandates no reason — ` +
          `a provided reason is refused, never silently dropped`,
      );
    }
  } else if (verdict.kind === "fixed") {
    const fixedRow = vocabRows.find((r) => r.uuid === (verdict as { reason: string }).reason);
    if (!fixedRow) {
      throw new ValidationError(
        `${meta.entityClassName}.${parentField}: the graph fixes a reason that no longer exists in the active vocabulary — ` +
          `broken configuration, the write is refused`,
      );
    }
    // Silent enrichment — the fixed reason rides the write regardless of input.
    out[parentField] = fixedRow.label_key;
  } else {
    // ask — mandated: missing or foreign reasons are coded validation errors.
    const provided = out[parentField];
    if (provided == null) {
      throw new ValidationError(
        `${meta.entityClassName}.${parentField}: a reason is required for this transition — ` +
          `the graph mandates one of the active vocabulary, never a silent write`,
      );
    }
    const valid = vocabRows.some(
      (r) => (verdict as { options: readonly string[] }).options.includes(r.uuid) && r.label_key === provided,
    );
    if (!valid) {
      throw new ValidationError(
        `${meta.entityClassName}.${parentField}: reason "${provided}" is outside the matched active vocabulary — ` +
          `foreign reasons are rejected, the write never lands`,
      );
    }
  }
  return out;
}

/**
 * evaluateReasonAntiOrphan — the write-path orphaning-prevention of
 * `@ReasonOf` vocabularies (TIC-18 refined semantics, TIC-24 first-class
 * placement). Runs BEFORE any delete/purge of rows of a vocabulary
 * companion: for every ACTIVE graph path of the binding, computes the
 * residual active set the write would leave behind — a path falling from
 * non-empty to zero active reasons blocks the write with a coded error,
 * atomically. Legitimate deletions pass through: subset members with
 * surviving active siblings, partial vocabulary pruning, rows referenced
 * only by inactive paths. Unknown value kinds are configuration drift —
 * they neither protect nor block (user responsibility, D7).
 */
async function evaluateReasonAntiOrphan(
  activeRepo: Repository,
  entity: EntityClass,
  departingUuids: readonly string[],
): Promise<void> {
  const meta = getEntityPersistenceMeta(entity);
  const binding = meta.reasonVocabularyOf;
  if (!binding || departingUuids.length === 0) return;

  const vocabTable = reasonVocabularyTableName(binding.ownerTable, binding.parentField);
  const graphTable = reasonGraphTableName(binding.ownerTable, binding.parentField);
  const [vocabRows, graphRows] = await Promise.all([
    activeRepo.findAll(ReasonVocabReadShape, null, { tableName: vocabTable }) as Promise<Array<{ uuid: string }>>,
    activeRepo.findAll(ReasonGraphReadShape, null, { tableName: graphTable }) as Promise<Array<{ value: unknown }>>,
  ]);

  // Reads are active-only by construction (deleted_at auto-exclusion). The
  // residual set is what survives of THAT set — rows already inactive never
  // mattered, so purge-inactive and double-delete cases fall out naturally.
  const activeBefore = new Set(vocabRows.map((r) => r.uuid));
  const departing = new Set(departingUuids);
  const residual = new Set([...activeBefore].filter((u) => !departing.has(u)));

  const orphans = (before: number, after: number): boolean => before > 0 && after === 0;

  for (const row of graphRows) {
    const value = row.value as { kind?: unknown; reason?: unknown; reasons?: unknown } | null;
    if (!value || typeof value !== "object") continue;
    let orphaned = false;
    if (value.kind === "fixed" && typeof value.reason === "string") {
      orphaned = orphans(activeBefore.has(value.reason) ? 1 : 0, residual.has(value.reason) ? 1 : 0);
    } else if (value.kind === "subset" && Array.isArray(value.reasons)) {
      const members = value.reasons.filter((u): u is string => typeof u === "string");
      orphaned = orphans(
        members.filter((u) => activeBefore.has(u)).length,
        members.filter((u) => residual.has(u)).length,
      );
    } else if (value.kind === "all") {
      orphaned = orphans(activeBefore.size, residual.size);
    }
    if (orphaned) {
      throw new ReasonOrphaningError(
        `${meta.tableName}: the deletion would orphan an active reason-graph path — ` +
          `the batch removes the last active reason the path can answer with. ` +
          `Remove the path first, or keep one active reason: the write is refused, nothing was deleted`,
      );
    }
  }
}

export function makeTableAuditPort(repo: Repository): AuditPort {
  return {
    async writeAudit(params) {
      const inserted = await repo.add(
        AuditLogEntity,
        {
          // `entity_id` exists only on pre-migration audit tables — omit the
          // key entirely for uuid-PK entities (the column is dropped there;
          // including it would target a nonexistent column).
          ...(params.entityId != null ? { entity_id: params.entityId } : {}),
          entity_uuid: params.entityUuid,
          action: params.action,
          changed_at: params.changedAt,
          changed_by: params.changedBy,
          // Frozen write-time attribution snapshot — survives profile
          // erasure by design (see AuditLogEntity.changed_by_name). NULL
          // for orphan uuids — the read path falls back there.
          changed_by_name: await resolveActorName(repo, params.changedBy),
          version: params.version,
          delta: params.delta,
        },
        {
          // Schema-qualified override when the caller carries the audited
          // entity's schema (ratified 2026-12-30 — the trail lives beside
          // the entity): qualifiedTableRef in the write path emits the
          // dotted form verbatim. Bare form unchanged for legacy callers.
          tableName: params.tableSchema
            ? `${params.tableSchema}.${params.tableName}_audit`
            : `${params.tableName}_audit`,
          // RETURNING projects the audit row's own uuid PK (the surrogate
          // `id` was eradicated — `entity_id` may be absent post-migration)
          // plus `changed_at`: stamped via the DAL_NOW sentinel (DB clock),
          // so the authoritative value exists only inside the row itself —
          // it is read back for wire markers, never generated client-side.
          returning: [Project.field(field(AuditLogEntity, "uuid")), Project.field(field(AuditLogEntity, "changed_at"))],
        },
      );
      return { key: inserted.uuid, changed_at: inserted.changed_at as Date };
    },
  };
}

// ─── Generic implementation ─────────────────────────────────────────────────

function buildIlikeNeedle(raw: string): {
  needle: string;
  trueChars: number;
  hasEscapedWildcard: boolean;
} {
  let out = "";
  let trueChars = 0;
  let hasEscapedWildcard = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch === "\\") {
      const next = raw[i + 1];
      if (next === "*" || next === "?") {
        out += next === "*" ? "%" : "_";
        hasEscapedWildcard = true;
        i++;
        continue;
      }
      out += "\\";
      trueChars++;
      continue;
    }
    if (ch === "%") out += "#%";
    else if (ch === "_") out += "#_";
    else if (ch === "#") out += "##";
    else out += ch;
    trueChars++;
  }
  return { needle: `%${out}%`, trueChars, hasEscapedWildcard };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toDto<T>(row: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row as Record<string, unknown>)) {
    out[k] = v instanceof Date ? entityDateToApiIso(v) : v;
  }
  return out as T;
}

function projectAllExceptSurrogateId(entity: EntityClass): FieldProjector[] {
  const meta = getEntityPersistenceMeta(entity);
  // FLE physical invariant: `@FieldSecured` columns never live in the base
  // table — projecting them against it is impossible by construction. The
  // read path (M4) will serve them app-side; here they are simply absent.
  // writeMode:"only" (arch-object-storage lane, ratified): the column is
  // write-never-read — excluded from EVERY projection this shared builder
  // feeds (read paths AND write echoes), so PG never returns it on generic
  // paths and no downstream strip logic is ever load-bearing for it. The
  // only escape is explicit code-authored svc.find/query projections.
  return Object.values(meta.columns)
    .filter((c) => !(c.isKey && c.sqlName === "id") && c.fieldSecured !== true && c.writeMode !== "only")
    .map((c) => Project.field(field(entity, c.propertyKey as never)));
}

/** Physical PG types safe for `ILIKE` — the canonical vocabulary lives
 *  in `@primebrick/core` (shared with `withColumnConstraints` and the FE
 *  scope derivations): re-exported here for existing internal imports. */
export { TEXTLIKE_PG_TYPES };

/**
 * Wire sets derived from the RESOLVED `meta.columns` × the entity's physical
 * column types — the single implementation behind `list.meta` derivation,
 * also exported for service-side paths that run their own query (outside
 * `makeEntityService`) yet must answer to the same contract:
 *
 *  - `searchable`: `searchableTextColumns` admits text-physical columns
 *    plus `kind:"calculated"` projections whose served `pg_type` is
 *    ILIKE-safe — the UI type is presentation, never a statement about
 *    the rendered expression's searchability (a `type:"ref"` identity
 *    column displays the very name the search matches). This is the
 *    `search_in` allowlist + default scope base (`uuid` and joined-name
 *    keys are admitted on top by the caller).
 *  - `filterable`: `filterable`-flagged columns restricted to WHERE-
 *    resolvable keys (physical + calculated).
 *
 * Meta `searchable`/`filterable` express product intent, the entity
 * decorators express physical reality — the two cannot diverge.
 */
export function deriveListWireSets(
  columns: MetaColumn[],
  entity: EntityClass,
): { searchable: ReadonlySet<string>; filterable: ReadonlySet<string> } {
  const persistence = getEntityPersistenceMeta(entity);
  const calculatedKeys = new Set(Object.keys(persistence.calculated));
  const physicalTextlike = new Set(
    Object.values(persistence.columns)
      .filter((c) =>
        TEXTLIKE_PG_TYPES.has(
          (c.pgType ?? c.inferredPgType ?? "").toLowerCase().replace(/\(.*\)/, ""),
        ),
      )
      .map((c) => c.propertyKey),
  );
  const filterResolvable = new Set<string>([
    ...Object.values(persistence.columns).map((c) => c.propertyKey),
    ...calculatedKeys,
  ]);
  return {
    searchable: new Set(
      searchableTextColumns(columns)
        .map((c) => c.key)
        .filter((k) => physicalTextlike.has(k) || calculatedKeys.has(k)),
    ),
    filterable: new Set(
      columns
        .filter((c) => isColumnFilterable(c))
        .map((c) => c.key)
        .filter((k) => filterResolvable.has(k)),
    ),
  };
}

export function makeEntityService<TEntity extends Record<string, unknown>>(
  cfg: EntityServiceConfig<TEntity>,
): EntityService<TEntity> {
  const meta = getEntityPersistenceMeta(cfg.entity);
  const repo = cfg.repo;
  if (!repo) {
    throw new ValidationError(
      "EntityServiceConfig.repo is required — use `dal.entityService(cfg)` so the gateway injects its own Repository",
    );
  }
  // Self-register under the derived api name — domain `@Ref` joins
  // resolve their target's class + display template from this map.
  registerEntityService(cfg);
  // Bind the audit port ONLY for `@AuditTrail` entities — the trail table
  // exists iff the decorator declares it. Entities with auditable columns
  // but no trail get `audit: undefined` so writes never attempt an INSERT
  // into a nonexistent `{table}_audit` (swallowed fire-and-forget error
  // on every write before this gate). Resolution is PER-WRITE on the
  // active repo so a factory port lands inside the caller's tx.
  const resolveAuditPort = (active: Repository): AuditPort | undefined => {
    if (!hasAuditTrail(cfg.entity)) return undefined;
    if (typeof cfg.auditPort === "function") return cfg.auditPort(active);
    return cfg.auditPort ?? makeTableAuditPort(active);
  };
  const actor = () => cfg.actor?.() ?? "system";

  // ── Ownership enforcement (the declarative ONLY_MINE contract) ──────
  // `ownershipActor(opSuffix)` resolves the actor a row must be owned by
  // for THIS operation, or null when no enforcement applies. Bypasses by
  // design: no binding configured; session-less internal paths (requireActor
  // throws outside ALS — that IS the seeds/jobs/system world); the
  // "system" actor literal; actors whose flattened grants match the
  // escalation permission (`*`, exact, or `prefix.*` wildcard literals —
  // the same semantics role_mappings expansions carry). A session without
  // permission truth is UNPRIVILEGED — fail-closed, never an escalation.
  const permissionGrantedLike = (perms: ReadonlySet<string>, required: string): boolean => {
    if (perms.has("*") || perms.has(required)) return true;
    for (const p of perms) {
      if (!p.endsWith(".*")) continue;
      if (required.startsWith(p.slice(0, -1))) return true;
    }
    return false;
  };
  const ownershipActor = (opSuffix: string): string | null => {
    const own = cfg.ownership;
    if (!own) return null;
    let resolved: string;
    try {
      resolved = actor();
    } catch {
      return null; // no session — internal/system path, bypass by design
    }
    // `"system"` literal and `"system:<code>"` internal actors (the sanctioned
    // service-initiated path shape) are never ownership-scoped — they operate
    // on the fleet, not on their own behalf.
    if (!resolved || resolved === "system" || resolved.startsWith("system:")) return null;
    const perms = cfg.permissions?.();
    if (!perms) return resolved; // fail-closed — unprivileged session
    if (permissionGrantedLike(perms, `${own.scope}.${opSuffix}`)) return null;
    return resolved;
  };
  /** The forced ownership predicate as a standalone top-level filter — it
   *  composes AND-wise with the grouped client bundle regardless of the
   *  client connector, so a crafted OR can never widen the scope. */
  const ownershipFilter = (ownerActor: string): FilterExpr =>
    Filter.fieldValue(field(cfg.entity, cfg.ownership!.field as never), "=", ownerActor);
  /** Write-path guard — the owner column is immutable after creation, so a
   *  pre-read can never go stale: there is no TOCTOU window by construction.
   *  Missing and foreign rows are indistinguishable — the same NotFoundError
   *  the unowned get produces, existence never leaked. */
  const assertOwnershipWrite = async (uuid: string, opSuffix: string): Promise<void> => {
    const ownerActor = ownershipActor(opSuffix);
    if (ownerActor === null) return;
    const own = cfg.ownership!;
    const row = (await repo.find(
      cfg.entity,
      [{ kind: "field", field: field(cfg.entity, own.field as never) }] as never,
      {
        filters: [Filter.fieldValue(field(cfg.entity, "uuid" as never), "=", uuid)],
        throwIfNotFound: false,
        deletedRecords: "INCLUDED",
      } as never,
    )) as unknown as Record<string, unknown> | null;
    if (!row || String(row[own.field]) !== ownerActor) {
      throw new NotFoundError(`The requested ${meta.entityClassName} could not be found`);
    }
  };

  // Event plumbing for every write site: the port (emission gated by the
  // entity's `events` meta inside the repo) plus `eventActor` — the
  // resolved caller for NON-auditable entities, whose `actor` is rejected
  // by the write contract but whose events still carry the real actor.
  const eventOpts = (resolvedActor: string) => ({
    events: cfg.events,
    eventActor: resolvedActor,
  });
  const auditTable = cfg.auditTableName ?? `${meta.tableName}_audit`;

  const uuidCol = Object.entries(meta.columns).find(
    ([, c]) => c.propertyKey === "uuid" || c.isUnique,
  )?.[1];

  const hasDeletedBy = Object.values(meta.columns).some(
    (c) => c.isDeletable && c.deletableType === DeletableFieldType.DELETED_BY,
  );

  // uid + audit-actor columns are ALWAYS wire-filterable, on top of the
  // service-declared `filterableKeys`: the uid powers ref/actor label
  // `IN` lookups (`filters[i][field]=uuid`), and `*_by` columns feed
  // `options_source:"audit.actors"` — the meta auto-derivation marks them
  // filterable, so the wire allowlist must match the meta contract or the
  // governed control would serialize criteria the backend then skips.
  const wireAlwaysFilterable = new Set<string>(
    Object.values(meta.columns)
      .filter(
        (c) =>
          c.isUnique ||
          c.auditableType === AuditableFieldType.CREATED_BY ||
          c.auditableType === AuditableFieldType.UPDATED_BY ||
          c.deletableType === DeletableFieldType.DELETED_BY,
      )
      .map((c) => c.propertyKey),
  );
  const metaCols = cfg.list.meta?.columns;
  const wireSets = metaCols ? deriveListWireSets(metaCols, cfg.entity) : undefined;
  const derivedSearchable = wireSets?.searchable;
  /** `searchableKeys` narrows both the default scope and the `search_in`
   *  allowlist when present; the derived set otherwise. `uuid` and every
   *  joined-name key stay admitted on top — by construction. */
  const searchableScope: ReadonlySet<string> = cfg.list.searchableKeys
    ? new Set(
        [...cfg.list.searchableKeys].filter((k) =>
          derivedSearchable ? derivedSearchable.has(k) : true,
        ),
      )
    : (derivedSearchable ?? new Set<string>());
  const derivedFilterable = wireSets?.filterable;
  const allowedFilterFields: ReadonlySet<string> = new Set([
    ...(cfg.list.filterableKeys
      ? derivedFilterable
        ? [...cfg.list.filterableKeys].filter((k) => derivedFilterable.has(k))
        : cfg.list.filterableKeys
      : (derivedFilterable ?? [])),
    ...wireAlwaysFilterable,
  ]);
  if (derivedSearchable === undefined && cfg.list.searchableKeys === undefined) {
    throw new ValidationError(
      `EntityServiceConfig.list requires \`meta\` or \`searchableKeys\` for ${meta.entityClassName} — without either, the search scope cannot be derived.`,
    );
  }
  if (derivedFilterable === undefined && cfg.list.filterableKeys === undefined) {
    throw new ValidationError(
      `EntityServiceConfig.list requires \`meta\` or \`filterableKeys\` for ${meta.entityClassName} — without either, the filter allowlist cannot be derived.`,
    );
  }
  const auditable = isAuditableEntity(meta);
  const clonable = isClonableEntity(cfg.entity);
  /** `cloned_by` actor join — only when the column actually exists
   *  (`Clonable` mixin carries it; a hand-rolled entity may declare the
   *  `cloned_from` pointer alone). */
  const hasClonedBy = Object.values(meta.columns).some(
    (c) => c.cloneType === CloneFieldType.CLONED_BY,
  );
  /** Display template rendered once at construction — an unknown `${key}`
   *  fails here, never mid-query. `clone_src` = the self-join alias. */
  const selfDisplaySql = cfg.display
    ? renderDisplayTemplate(cfg.display, cfg.entity, "clone_src")
    : undefined;
  /** Display-name × secured analysis (piece 5 ratified — "il display passa
   *  sempre dal decrypt del ciphertext ext, una sola semantica di lettura
   *  per tutti i tier"): a display template referencing a secured column
   *  can NEVER SQL-render — the base table physically cannot carry the
   *  column and ciphertext is noise to SQL. The clone-lineage join is
   *  then dropped from the SQL and the display composes app-side:
   *  values travel as ciphertext, decrypt at the ONE edge, materialize
   *  in memory — the audit-delta-refs precedent generalized. */
  const selfDisplaySecured = cfg.display != null
    && displayTemplateKeys(cfg.display).some((k) => meta.columns[k]?.fieldSecured === true);

  /** RAM query index (piece 6 ratified) — the ONLY query plane for hot
   *  secured columns. Lazy-constructed at first secured query; registered
   *  process-locally so the repository write-through feeds it. Completeness
   *  invariant by construction: pre-warm writes ride the scan, post-warm
   *  writes ride the write-through. */
  const hotSecuredCols = Object.values(meta.columns).filter(
    (c) => c.fieldSecured === true && c.securedHot === true,
  );
  const hotSecuredKeys = new Set(hotSecuredCols.map((c) => c.propertyKey));
  let ramIndexInstance: RamQueryIndex | null = null;
  const ensureRamIndex = (): RamQueryIndex => {
    if (ramIndexInstance) return ramIndexInstance;
    const active = repo as import("../repository/repository.js").Repository;
    const ports = active.fleDecryptPorts?.();
    if (!ports) {
      throw new Error(
        `FLE query-plane: ${meta.entityClassName} carries hot secured columns but no custody port is configured — the RAM index cannot warm`,
      );
    }
    ramIndexInstance = new RamQueryIndex(
      meta.tableSchema,
      meta.tableName,
      hotSecuredCols.map((c) => ({
        propertyKey: c.propertyKey,
        sqlName: c.sqlName,
        pgType: c.pgType ?? c.inferredPgType,
      })),
      { custody: ports.custody, execute: ports.execute },
    );
    ramIndexRegister(meta.tableSchema, meta.tableName, ramIndexInstance, entityApiName(cfg.entity));
    return ramIndexInstance;
  };
  /** SQL-plane substring wrapping parity: LIKE/ILIKE string values without
   *  `%` are wrapped as `%value%` by the SQL filter translation — the index
   *  evaluation applies the identical wrapping so the two planes answer
   *  the same question. */
  const wrapSubstringLike = (op: string, value: unknown): unknown => {
    const upper = op.toUpperCase();
    if ((upper === "ILIKE" || upper === "LIKE") && typeof value === "string" && !value.includes("%")) {
      return `%${value}%`;
    }
    return value;
  };
  const combineUuidSets = (sets: Array<Set<string>>, connector: string): Set<string> => {
    if (sets.length === 0) return new Set();
    if (connector.toUpperCase() === "OR") {
      const out = new Set<string>();
      for (const s of sets) for (const u of s) out.add(u);
      return out;
    }
    const out = new Set<string>(sets[0]);
    for (const s of sets.slice(1)) {
      for (const u of [...out]) if (!s.has(u)) out.delete(u);
    }
    return out;
  };
  /** Domain `@Ref` display joins — every ref column whose target entity
   *  resolved inside this service's registry gets a LEFT JOIN projecting
   *  `{key}_name` off the target's OWN display template (the same
   *  `resolveDisplayTemplate` materialization `cloned_from_name` uses).
   *  Actor columns and `cloned_from` stay on their dedicated joins
   *  above; a ref that doesn't resolve (cross-domain, headless or
   *  unregistered entity, no display template) is SKIPPED — the cell
   *  falls back to the raw uuid and the record sheet still drills
   *  through the target service's own endpoint. Segregation holds:
   *  only same-schema or platform-shared tables may join. */
  /** Ref-join display × secured — the same piece-5 analysis as the
   *  clone lineage: when the TARGET entity's display template references
   *  secured columns the join can never SQL-render, so it is dropped from
   *  the SQL and resolved app-side by the same composition pass. */
  type SecuredRefDisplay = {
    column: string;
    targetEntity: EntityClass;
    targetSchema: string;
    targetUidProp: string;
    template: string;
    displayAs: string;
  };
  const securedRefDisplays: SecuredRefDisplay[] = [];
  const refDisplayJoinsFor = (): JoinExpr[] => {
    const out: JoinExpr[] = [];
    const shared = getSchemaDomain()?.sharedTables;
    for (const col of Object.values(meta.columns)) {
      if (col.refEntity === undefined) continue;
      if (col.isClone === true || col.cloneType !== undefined) continue;
      if (col.auditableType !== undefined || col.deletableType !== undefined) continue;
      const target = lookupEntityService(col.refEntity);
      if (target === undefined || target.display === null) continue;
      let targetMeta;
      try {
        targetMeta = getEntityPersistenceMeta(target.entity, meta.tableSchema);
      } catch {
        continue; // foreign-domain entity — the schema guard itself says no
      }
      const targetShared = shared !== undefined && shared.has(targetMeta.tableName);
      if (targetMeta.tableSchema !== meta.tableSchema && !targetShared) continue;
      const targetUid = Object.values(targetMeta.columns).find(
        (c) => c.propertyKey === "uuid" || c.isUnique,
      )?.propertyKey;
      if (targetUid === undefined) continue;
      if (displayTemplateKeys(target.display).some((k) => targetMeta.columns[k]?.fieldSecured === true)) {
        securedRefDisplays.push({
          column: String(col.propertyKey),
          targetEntity: target.entity,
          targetSchema: targetMeta.tableSchema,
          targetUidProp: String(targetUid),
          template: target.display,
          displayAs: `${String(col.propertyKey)}_name`,
        });
        continue; // app-side composition owns this display — never SQL
      }
      const alias = `ref_${String(col.propertyKey)}`;
      out.push({
        left: field(target.entity, targetUid as never),
        right: field(cfg.entity, col.propertyKey as never),
        type: "LEFT" as const,
        alias,
        display: {
          as: `${String(col.propertyKey)}_name`,
          sql: renderDisplayTemplate(target.display, target.entity, alias),
        },
      });
    }
    return out;
  };

  const joinsFor = (): JoinExpr[] => [
    ...(auditable || clonable
      ? (buildAuditableJoinsSelective(cfg.entity, UserProfileRefEntity, {
          includeCreator: auditable,
          includeUpdater: auditable,
          includeDeleter: auditable && hasDeletedBy,
          includeCloner: clonable && hasClonedBy,
          // Platform service-registry resolution for `system:<code>`
          // actors — the second per-actor join feeds both the COALESCE'd
          // `<col>_name` display and the `<col>_ref_entity|_ref_key`
          // lazy-ref verdicts (match-driven, NULL when no join resolves).
          serviceEntity: ServiceRegistryRefEntity,
          machineEntity: MachineProfileRefEntity,
        }) as JoinExpr[])
      : []),
    ...(clonable && selfDisplaySql && !selfDisplaySecured
      ? [{
          left: field(cfg.entity, "uuid" as never),
          right: field(cfg.entity, "cloned_from" as never),
          type: "LEFT" as const,
          alias: "clone_src",
          display: { as: "cloned_from_name", sql: selfDisplaySql },
        }]
      : []),
    ...refDisplayJoinsFor(),
  ];
  /** Joined-name descriptor per base column — derived from the joins' own
   *  `display` contracts. Search resolves `COALESCE(<expr>, <col>::text)`;
   *  `sort_key` orders on the projected `*_name` alias (the sorted
   *  surface the FE shows), never the raw uid/uuid. Rebuilt per request:
   *  the ref registry warms after construction, so the map can never be
   *  frozen against it. */
  const nameJoinsFor = (joins: JoinExpr[]) =>
    new Map(
      joins
        .filter((j) => j.display !== undefined)
        .map((j) => [
          j.right.key as string,
          { nameAlias: j.display!.as, sql: j.display!.sql },
        ]),
    );
  const repoFor = (tx?: Repository) => tx ?? repo;

  /** Fail-closed `sort_key` gate: the wire can only sort on keys that
   *  resolve to a real projection — physical columns, `@Calculated`
   *  aliases, aggregate aliases — optionally narrowed by
   *  `cfg.list.sortableKeys`. Anything else is a 400, never a 42703. */
  const sortableUniverse = new Set<string>([
    // the surrogate PK never enters the wire contract — unless it IS the
    // entity's uid (legacy id-keyed tables, where id is also @Unique, or
    // uuid-keyed tables where the PK itself is the public uid).
    ...Object.values(meta.columns)
      .filter((c) => !c.isKey || c.isUnique || c.sqlName === "uuid")
      .map((c) => c.propertyKey),
    ...Object.keys(meta.calculated),
    ...(cfg.list.aggregates ?? []).map((a) => a.name),
  ]);
  const allowedSortKeys = cfg.list.sortableKeys
    ? new Set([...cfg.list.sortableKeys].filter((k) => sortableUniverse.has(k)))
    : sortableUniverse;
  function assertSortableKey(sort_key: string): void {
    if (!allowedSortKeys.has(sort_key)) {
      throw new ValidationError(
        `Invalid sort_key "${sort_key}" for ${meta.entityClassName} — must be one of: ${[...allowedSortKeys].sort().join(", ")}`,
      );
    }
  }

  /** Read projection = physical columns + every `@Calculated` prop — the
   *  single place a calculated field becomes a SELECT column. `{self}`
   *  resolves to the qualified base-table ref (same rendering as the
   *  WHERE/ORDER BY substitution in the query builder). */
  const selfRef = `"${meta.tableSchema}"."${meta.tableName}"`;
  function projectRead(): FieldProjector[] {
    const fields = projectAllExceptSurrogateId(cfg.entity) as unknown as FieldProjector[];
    // FLE read-path (piece 5 ratified): reads DO project secured columns —
    // the query-builder routes them to the ext join alias automatically, so
    // rows come back ciphertext-shaped and decryptSecuredRows opens them at
    // this edge, after the cache boundary. Write projections stay base-only
    // (projectAllExceptSurrogateId is shared and correct there).
    for (const c of Object.values(meta.columns)) {
      // writeMode:"only" wins over the secured re-add: never-read is the
      // stronger lifecycle — the ext join must never carry it either.
      if (c.fieldSecured === true && c.writeMode !== "only") {
        fields.push(Project.field(field(cfg.entity, c.propertyKey as never)) as unknown as FieldProjector);
      }
    }
    for (const c of Object.values(meta.calculated)) {
      fields.push({ kind: "expr", expr: c.expr.replaceAll("{self}", selfRef), alias: c.sqlName });
    }
    return fields;
  }

  /** FLE decrypt edge (piece 5 ratified) — the ONE transition point where
   *  ciphertext becomes plaintext: transparent, role-independent, after the
   *  cache boundary. Rows without ciphertext pass through at zero cost. */
  const decryptSecuredRows = async (rows: Array<Record<string, unknown>>): Promise<void> => {
    if (rows.length === 0) return;
    const securedPropKeys = Object.values(meta.columns)
      .filter((c) => c.fieldSecured === true)
      .map((c) => c.propertyKey);
    if (securedPropKeys.length === 0) return;
    const active = repo as import("../repository/repository.js").Repository;
    const ports = active.fleDecryptPorts?.();
    const hasCipher = rows.some((r) =>
      securedPropKeys.some((k) => typeof r[k] === "string" && (r[k] as string).startsWith("enc:v1:")),
    );
    if (!hasCipher) return;
    if (!ports) {
      throw new Error(
        `FLE read-path: ${meta.entityClassName} rows carry ciphertext but no custody port is configured — ciphertext must never reach the wire`,
      );
    }
    const { openRowsSecuredInPlace, deserializeSecuredScalarsInPlace } = await import("../crypto/field-read-path.js");
    await openRowsSecuredInPlace({
      schema: meta.tableSchema,
      rows,
      securedPropKeys,
      custody: ports.custody,
      execute: ports.execute,
    });
    // Typed-scalar restoration (piece M5.0): non-string secured scalars
    // seal as JSON write-side; the column type drives deserialization —
    // text columns never parse.
    const pgTypeByPropKey: Record<string, string | undefined> = {};
    for (const c of Object.values(meta.columns)) {
      if (c.fieldSecured === true) pgTypeByPropKey[c.propertyKey] = c.pgType ?? c.inferredPgType;
    }
    deserializeSecuredScalarsInPlace(rows, securedPropKeys, pgTypeByPropKey);
  };

  /** Decrypt ciphertext secured values of rows belonging to ANY entity in
   *  this schema — the generalized shape of decryptSecuredRows used by the
   *  display-name composition pass (clone sources are the same entity,
   *  ref targets are foreign but schema-segregated by construction). */
  const decryptEntitySecuredRows = async (entityClass: EntityClass, rows: Array<Record<string, unknown>>): Promise<void> => {
    if (rows.length === 0) return;
    const m = getEntityPersistenceMeta(entityClass, meta.tableSchema);
    const keys = Object.values(m.columns)
      .filter((c) => c.fieldSecured === true)
      .map((c) => c.propertyKey);
    if (keys.length === 0) return;
    const active = repo as import("../repository/repository.js").Repository;
    const ports = active.fleDecryptPorts?.();
    const hasCipher = rows.some((r) =>
      keys.some((k) => typeof r[k] === "string" && (r[k] as string).startsWith("enc:v1:")),
    );
    if (!hasCipher) return;
    if (!ports) {
      throw new Error(
        `FLE read-path: ${m.entityClassName} rows carry ciphertext but no custody port is configured — ciphertext must never reach the wire`,
      );
    }
    const { openRowsSecuredInPlace, deserializeSecuredScalarsInPlace: deserialize } = await import("../crypto/field-read-path.js");
    await openRowsSecuredInPlace({
      schema: m.tableSchema,
      rows,
      securedPropKeys: keys,
      custody: ports.custody,
      execute: ports.execute,
    });
    const typeMap: Record<string, string | undefined> = {};
    for (const c of Object.values(m.columns)) {
      if (c.fieldSecured === true) typeMap[c.propertyKey] = c.pgType ?? c.inferredPgType;
    }
    deserialize(rows, keys, typeMap);
  };

  /** Display-name composition for templates referencing secured columns
   *  (piece 5 ratified: "il display passa sempre dal decrypt del ciphertext
   *  ext — una sola semantica di lettura per tutti i tier"). The SQL joins
   *  are dropped at construction for these displays — ciphertext can never
   *  SQL-render — so the referenced rows are batch-fetched here (ONE IN
   *  query per display surface per page, soft-deleted included like the
   *  audit-delta-refs precedent), decrypted at the same edge and the
   *  template materializes in memory. Fallback parity with the SQL
   *  COALESCE: unresolved references render the raw key. */
  const resolveSecuredDisplayNames = async (rows: Array<Record<string, unknown>>): Promise<void> => {
    if (rows.length === 0) return;
    if (!selfDisplaySecured && securedRefDisplays.length === 0) return;
    const active = repo as import("../repository/repository.js").Repository;

    const fetchDisplayRows = async (
      entityClass: EntityClass,
      uidProp: string,
      uuids: string[],
      template: string,
    ): Promise<Map<string, Record<string, unknown>>> => {
      const projections = [
        Project.field(field(entityClass, uidProp as never)),
        ...displayTemplateKeys(template).map((k) => Project.field(field(entityClass, k as never))),
      ];
      const fetched = (await active.findAll(entityClass, projections as never, {
        filters: [Filter.fieldValue(field(entityClass, uidProp as never), "IN", uuids)],
        deletedRecords: "INCLUDED",
      } as never)) as unknown as Array<Record<string, unknown>>;
      const list = fetched ?? [];
      await decryptEntitySecuredRows(entityClass, list);
      return new Map(list.map((r) => [String(r[uidProp]), r]));
    };

    const applyResolution = async (
      entityClass: EntityClass,
      uidProp: string,
      refColumn: string,
      displayAs: string,
      template: string,
    ): Promise<void> => {
      const uuids = [...new Set(
        rows.map((r) => r[refColumn]).filter((v): v is string => typeof v === "string" && v.length > 0),
      )];
      if (uuids.length === 0) return;
      const byUuid = await fetchDisplayRows(entityClass, uidProp, uuids, template);
      for (const row of rows) {
        const ref = row[refColumn];
        if (typeof ref !== "string" || ref.length === 0) continue;
        const srcRow = byUuid.get(ref);
        const name = srcRow ? materializeDisplayTemplate(template, srcRow) : undefined;
        row[displayAs] = name ?? ref;
      }
    };

    if (selfDisplaySecured && cfg.display != null) {
      await applyResolution(cfg.entity, "uuid", "cloned_from", "cloned_from_name", cfg.display);
    }
    for (const d of securedRefDisplays) {
      await applyResolution(d.targetEntity, d.targetUidProp, d.column, d.displayAs, d.template);
    }
  };

  /** FLE decrypt edge for the audit read chain — same piece-5 shape as
   *  decryptSecuredRows, delta-aware: the write-time delta of a secured
   *  column carries ciphertext and it opens here ONCE, role-independent,
   *  before the router-level wire guard strips per-viewer. Undecryptable
   *  values (shredded DEK — erased — or tampered ciphertext) collapse the
   *  change object to physical absence: ciphertext NEVER travels downstream
   *  in any circumstance, and one shredded key must never break the whole
   *  history page. */
  const decryptAuditSecuredDeltas = async (subject: string, deltas: Array<Record<string, unknown>>): Promise<void> => {
    const securedPropKeys = Object.values(meta.columns)
      .filter((c) => c.fieldSecured === true)
      .map((c) => c.propertyKey);
    if (securedPropKeys.length === 0 || deltas.length === 0) return;
    const ENC = "enc:v1:";
    const carriesCipher = (change: unknown): boolean => {
      if (typeof change !== "object" || change === null) return false;
      const obj = change as Record<string, unknown>;
      return ["new", "old"].some((vk) => typeof obj[vk] === "string" && (obj[vk] as string).startsWith(ENC));
    };
    if (!deltas.some((d) => securedPropKeys.some((k) => carriesCipher(d[k])))) return;
    const active = repo as import("../repository/repository.js").Repository;
    const ports = active.fleDecryptPorts?.();
    if (!ports) {
      throw new Error(
        `FLE audit read-path: ${meta.entityClassName} deltas carry ciphertext but no custody port is configured — ciphertext must never reach the wire`,
      );
    }
    let dek: Uint8Array | null = null;
    try {
      dek = await ports.custody.resolveDek({ schema: meta.tableSchema, subject, execute: ports.execute });
    } catch (err) {
      const { isFleKeyDestroyed } = await import("../crypto/field-key-custody.js");
      if (!isFleKeyDestroyed(err)) throw err;
      // shredded key (piece 7 ratified): the FACTS of history survive, the
      // historical VALUES are unreadable for anyone — same erasure shape
      // the per-delta catch already uses.
      dek = null;
    }
    const { openFieldValue } = await import("../crypto/field-seal.js");
    for (const delta of deltas) {
      for (const key of securedPropKeys) {
        const change = delta[key];
        if (!carriesCipher(change)) continue;
        const obj = change as Record<string, unknown>;
        try {
          if (dek === null) {
            delta[key] = {};
          } else {
            for (const vk of ["new", "old"] as const) {
              const v = obj[vk];
              if (typeof v === "string" && v.startsWith(ENC)) obj[vk] = openFieldValue(dek, v);
            }
          }
        } catch {
          delta[key] = {};
        }
      }
    }
  };

  async function buildListFilters(q: EntityListQuery): Promise<FilterExpr[]> {
    const filters: FilterExpr[] = [];

    if (cfg.list.extraFilters) {
      filters.push(...cfg.list.extraFilters(q));
    }

    if (q.search && q.search.trim()) {
      const raw = q.search.trim();
      const { needle, trueChars, hasEscapedWildcard } = buildIlikeNeedle(raw);
      // `search_in` wire forms — comma-joined single param (the FE's
      // canonical serialization: `search_in=a,b`), `search_in[]` brackets,
      // or repeated params — all normalize to the key array. Column keys
      // are snake_case: ',' can never appear inside one, so splitting is
      // unambiguous (same contract as be-v3's csvToStringArray).
      const fields = (q.search_in === undefined
        ? [...searchableScope]
        : Array.isArray(q.search_in)
          ? q.search_in
          : [q.search_in]
      ).flatMap((v) => String(v).split(",")) as string[];
      // `search_in` admits every joined-name key on top of the authored
      // searchable set — a column carrying a display join is searchable
      // on its `{key}_name` surface by construction.
      const nameJoins = nameJoinsFor(joinsFor());
      const allowed = new Set([
        ...searchableScope,
        "uuid",
        ...nameJoins.keys(),
      ]);
      // Fail closed like `filters[i][field]` and `sort_key`, BEFORE the
      // needle-length gate: a scope key outside the allowlist used to be
      // silently dropped, which turned "search this column" into "search
      // nothing, return all".
      const rejected = fields.filter((f) => !allowed.has(f));
      if (rejected.length) {
        throw new ValidationError(
          `Invalid search_in ${extJsonStringify(rejected)} for ${meta.entityClassName} — must be one of: ${[...allowed].sort().join(", ")}`,
        );
      }
      if (!fields.length) {
        throw new ValidationError(
          `Entity ${meta.entityClassName} exposes no searchable fields — \`search\` cannot be evaluated`,
        );
      }
      const canSearch = trueChars >= 3 || (hasEscapedWildcard && trueChars >= 1);
      if (!canSearch) {
        filters.push(Filter.group([Filter.raw("1", "=", "0")], "AND"));
      } else {
        const looksLikeUuid = UUID_RE.test(raw);
        const ors: FilterExpr[] = [];
        const securedSearchKeys: string[] = [];
        for (const f of fields.filter((f) => allowed.has(f))) {
          if (f === "uuid") {
            ors.push(
              looksLikeUuid
                ? Filter.fieldValue(field(cfg.entity, "uuid" as never), "=", raw, "OR")
                : Filter.fieldValue(field(cfg.entity, "uuid" as never), "ILIKE", needle, "OR"),
            );
            continue;
          }
          const nameJoin = nameJoins.get(f);
          if (nameJoin) {
            // Joined-name search resolves the join's display expression —
            // the searchable surface — COALESCE'd onto the raw column
            // value (same fallback as the `*_name` projection; a uuid
            // column cannot serve ILIKE directly → 42883). `{self}`
            // resolves exactly like the builder's own projection rendering —
            // the audit-actor service resolution carries correlated
            // subqueries over the base column.
            ors.push(Filter.expr(
              { sql: `COALESCE(${nameJoin.sql.replaceAll("{self}", selfRef)}, ${selfRef}."${f}"::text)` },
              "ILIKE",
              { sql: "? ESCAPE '#'", params: [needle] },
              "OR",
            ));
            continue;
          }
          if (hotSecuredKeys.has(f)) {
            // RAM query index plane (piece 6): the ciphertext can never be
            // ILIKE'd in SQL — the secured branches leave the SQL OR-group
            // and evaluate in RAM; their matches re-enter as ONE uuid-IN
            // branch inside the same OR, so cross-plane semantics stay a
            // plain union — exact SQL truth, never an approximation.
            securedSearchKeys.push(f);
            continue;
          }
          ors.push(Filter.fieldValue(field(cfg.entity, f as never), "ILIKE", needle, "OR"));
        }
        if (securedSearchKeys.length > 0) {
          const index = ensureRamIndex();
          const union = new Set<string>();
          for (const key of securedSearchKeys) {
            for (const u of await index.evaluate(key, "ILIKE", needle)) union.add(u);
          }
          if (union.size > 0) {
            ors.push(Filter.fieldValue(field(cfg.entity, "uuid" as never), "IN", [...union], "OR"));
          }
        }
        if (ors.length) {
          filters.push(Filter.group(ors, "OR"));
        } else if (securedSearchKeys.length > 0) {
          // scope entirely secured + zero matches — the honest empty answer,
          // never an unfiltered match-all
          filters.push(Filter.group([Filter.raw("1", "=", "0")], "AND"));
        }
      }
    }

    if (q.filters && q.filters.length > 0) {
      const securedConds = q.filters.filter((f) => hotSecuredKeys.has(f.field));
      const plainConds = q.filters.filter((f) => !hotSecuredKeys.has(f.field));
      // RAM query index plane: evaluate every secured condition in RAM with
      // SQL-operator fidelity, combine per the group connector, and inject
      // the result as ONE synthetic `uuid IN` condition INSIDE the single
      // translation — connector composition (AND/OR) stays in the one
      // chokepoint, exact by construction, never a regrouping.
      let impossibleSecured = false;
      let syntheticUuidCond: { field: string; op: string; value: unknown } | null = null;
      if (securedConds.length > 0) {
        const index = ensureRamIndex();
        const connector = (q.connector ?? "AND").toUpperCase();
        const sets: Array<Set<string>> = [];
        for (const cond of securedConds) {
          sets.push(await index.evaluate(cond.field, cond.op, wrapSubstringLike(cond.op, cond.value)));
        }
        const combined = combineUuidSets(sets, connector);
        if (combined.size > 0) {
          syntheticUuidCond = { field: "uuid", op: "IN", value: [...combined] };
        } else if (connector !== "OR") {
          impossibleSecured = true; // AND with empty secured intersection — the honest empty answer
        }
      }
      if (impossibleSecured) {
        filters.push(Filter.group([Filter.raw("1", "=", "0")], "AND"));
      } else {
        const conditions = [
          ...plainConds,
          ...(syntheticUuidCond ? [syntheticUuidCond] : []),
        ];
        if (conditions.length > 0) {
          const translated = translateFilterConditions(cfg.entity, conditions, {
            allowedFields: new Set([...allowedFilterFields, "uuid"]),
            connector: q.connector ?? "AND",
          });
          if (translated) filters.push(...translated);
        }
      }
    }

    // Ownership enforcement — the forced predicate lands as a STANDALONE
    // top-level element: it ANDs with the grouped client bundle regardless
    // of the client connector (a crafted OR can never widen the scope).
    const ownerActor = ownershipActor("read.all");
    if (ownerActor !== null) filters.push(ownershipFilter(ownerActor));

    return filters;
  }

  function buildListShape(): {
    fields: FieldProjector[] | null;
    joins: JoinExpr[];
    groupBy?: ReturnType<typeof field>[];
  } {
    const aggregates = cfg.list.aggregates ?? [];
    const hasCalculated = Object.keys(meta.calculated).length > 0;
    const joins = joinsFor();
    if (aggregates.length === 0 && !hasCalculated) {
      return {
        // FLE read-path: the list projection is the READ projection —
        // secured columns ride the ext join, decrypted at this edge.
        fields: projectRead(),
        joins,
      };
    }
    const fields: FieldProjector[] = projectRead();
    const pkProp = Object.values(meta.columns).find((c) => c.isKey)?.propertyKey;
    for (const agg of aggregates) {
      joins.push({
        left: field(agg.join.entity, agg.join.joined as never),
        right: field(cfg.entity, agg.join.base as never),
        type: "LEFT",
        alias: agg.join.alias,
      });
      const filtered = `${agg.expr}${agg.join.extra ? ` FILTER (WHERE ${agg.join.extra})` : ""}`;
      const expr = agg.cast ? `CAST(${filtered} AS ${agg.cast})` : filtered;
      fields.push({ kind: "expr", expr, alias: agg.name });
    }
    return { fields, joins, groupBy: pkProp ? [field(cfg.entity, pkProp as never)] : [] };
  }

  async function fireAfterWrite(op: EntityAction, entity: TEntity): Promise<void> {
    await cfg.hooks?.afterWrite?.(op, entity);
  }

  /** Wire envelope guards — `q` arrives raw when the service carries no
   *  `listQuery` schema (job-handler, emailsender): strings, floats and
   *  garbage must fail closed as 400 here, never reach SQL as 500s.
   *  Pure CPU checks — zero query cost. */
  function coercePositiveInt(v: unknown, name: string, fallback: number): number {
    if (v === undefined || v === null || v === "") return fallback;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) {
      throw new ValidationError(`Invalid ${name} "${String(v)}" — must be a positive integer`);
    }
    return n;
  }

  /** Hard ceiling on paged reads — one page of 1000 rows is a resource
   *  attack, not a list request. The FE never asks above 100; the wire
   *  tolerates up to 250 and rejects beyond with a 400. */
  function coercePageSize(v: unknown, name: string, fallback: number): number {
    const n = coercePositiveInt(v, name, fallback);
    if (n > PAGE_SIZE_MAX) {
      throw new PageSizeExceededError(`Invalid ${name} "${String(v)}" — maximum is ${PAGE_SIZE_MAX}`);
    }
    return n;
  }

  const VALID_DELETED_RECORDS = new Set(["EXCLUDED", "INCLUDED", "ONLY"]);
  function coerceDeletedRecords(v: unknown): "EXCLUDED" | "INCLUDED" | "ONLY" {
    if (v === undefined || v === null || v === "") return "EXCLUDED";
    const s = String(v).toUpperCase();
    if (!VALID_DELETED_RECORDS.has(s)) {
      throw new ValidationError(
        `Invalid deleted_records "${String(v)}" — must be one of: EXCLUDED, INCLUDED, ONLY`,
      );
    }
    return s as "EXCLUDED" | "INCLUDED" | "ONLY";
  }

  // Boot-warm in background (piece 6.7): hot columns scan in at service
  // start, never blocking boot — the first secured query never pays the
  // cold-scan latency. Chunked by construction (event-loop reactive);
  // a failure leaves the index cold and the lazy first-touch warm is the
  // identical scan — self-healing, never a boot dependency.
  if (hotSecuredCols.length > 0) {
    void (async () => {
      try {
        const index = ensureRamIndex();
        for (const c of hotSecuredCols) await index.warmColumn(c.propertyKey);
      } catch {
        // cold index self-heals at first touch — never a boot failure
      }
    })();
  }

  return {
    async list(q) {
      const page = coercePositiveInt(q.page, "page", 1);
      const page_size = coercePageSize(q.page_size, "page_size", 25);
      const sort_key = (q.sort_key ?? cfg.list.defaultSort?.key ?? "updated_at") as string;
      const sort_dir =
        (q.sort_dir ?? cfg.list.defaultSort?.dir ?? "desc").toUpperCase() === "ASC"
          ? "ASC"
          : "DESC";
      assertSortableKey(sort_key);

      const shape = buildListShape();

      // ── RAM index plane: secured sort keys (piece 6) ─────────────────
      // SQL can never order ciphertext — when the sort key is a hot secured
      // column the ordering comes from the index. Execution: the SQL plane
      // narrows the rows (uuid-IN injections + plaintext predicates +
      // deleted composition, no pagination), the index orders the survivors,
      // the page slices in memory. Decrypt stays page-bounded (piece 5).
      if (hotSecuredKeys.has(sort_key)) {
        const index = ensureRamIndex();
        const filters = await buildListFilters(q);
        const allRows = (await repo.findAll(cfg.entity, shape.fields as never, {
          filters,
          deletedRecords: coerceDeletedRecords(q.deleted_records),
          joins: shape.joins,
          groupBy: shape.groupBy,
        } as never)) as unknown as Array<Record<string, unknown>>;
        const rows = allRows ?? [];
        const survivors = new Set(rows.map((r) => String(r["uuid"])));
        const orderedUuids = await index.sortUuids(sort_key, sort_dir as "ASC" | "DESC", survivors);
        const position = new Map(orderedUuids.map((u, i) => [u, i]));
        rows.sort((a, b) => {
          const pa = position.get(String(a["uuid"])) ?? Number.MAX_SAFE_INTEGER;
          const pb = position.get(String(b["uuid"])) ?? Number.MAX_SAFE_INTEGER;
          return pa - pb;
        });
        const total = rows.length;
        const start = (page - 1) * page_size;
        const pageRows = rows.slice(start, start + page_size);
        if (pageRows.length === 0 && page > 1 && total > 0) {
          const last_page = Math.ceil(total / page_size);
          throw new PageOutOfRangeError(
            `Invalid page ${page} — ${total} record(s) fit ${last_page} page(s)`,
            { page, last_page, total },
          );
        }
        await decryptSecuredRows(pageRows);
        await resolveSecuredDisplayNames(pageRows);
        return {
          rows: pageRows.map((r) => toDto(r)) as unknown as TEntity[],
          page,
          page_size,
          total: BigInt(total),
        };
      }

      // Joined-name sort orders on the projected `*_name` display column
      // (the sorted surface the FE shows), not the raw uuid.
      const sortNameJoin = nameJoinsFor(shape.joins).get(sort_key);
      const findOptions = {
        filters: await buildListFilters(q),
        sorting: [
          sortNameJoin
            ? Sort.byAlias(sortNameJoin.nameAlias, sort_dir)
            : Sort.by(field(cfg.entity, sort_key as never), sort_dir),
        ],
        deletedRecords: coerceDeletedRecords(q.deleted_records),
        joins: shape.joins,
        groupBy: shape.groupBy,
      } as never;
      const result = await repo.findByPage<TEntity, TEntity>(
        cfg.entity,
        page,
        page_size,
        shape.fields as never,
        findOptions,
      );

      if (result.entities.length === 0 && page > 1) {
        // Empty non-first page: legitimate empty filter result OR an
        // out-of-range request — `COUNT(*) OVER()` cannot distinguish
        // (no row survives to carry the window count). One page-1 probe
        // resolves the real total; this anomaly path is the ONLY place
        // a second query ever runs — in-range traffic pays nothing.
        const probe = await repo.findByPage<TEntity, TEntity>(
          cfg.entity,
          1,
          1,
          shape.fields as never,
          findOptions,
        );
        if (probe.total_records > 0n) {
          const total = Number(probe.total_records);
          const last_page = Math.ceil(total / page_size);
          throw new PageOutOfRangeError(
            `Invalid page ${page} — ${total} record(s) fit ${last_page} page(s)`,
            { page, last_page, total },
          );
        }
      }

      await decryptSecuredRows(result.entities as unknown as Array<Record<string, unknown>>);
      await resolveSecuredDisplayNames(result.entities as unknown as Array<Record<string, unknown>>);
      return {
        rows: result.entities.map((r) => toDto(r)),
        page,
        page_size,
        total: result.total_records,
      };
    },

    query(fields, options) {
      return repo.findAll<TEntity, unknown>(cfg.entity, fields ?? undefined, options ?? {}) as Promise<
        never[]
      >;
    },

    find(fields, options) {
      return repo.find<TEntity, unknown>(cfg.entity, fields ?? undefined, options ?? {}) as Promise<
        never
      >;
    },

    get: (async (uuid: string, options?: EntityGetOptions) => {
      const getOwner = ownershipActor("read.single");
      const row = await repo.find<TEntity, TEntity>(
        cfg.entity,
        projectRead() as never,
        {
          filters: [
            Filter.fieldValue(field(cfg.entity, "uuid" as never), "=", uuid),
            ...(getOwner !== null ? [ownershipFilter(getOwner)] : []),
          ],
          joins: options?.displayJoins === false ? undefined : joinsFor(),
          deletedRecords: options?.deletedRecords,
          throwIfNotFound: false,
        } as never,
      );
      if (!row) {
        if (options?.throwIfNotFound === false) return null;
        throw new NotFoundError(`The requested ${meta.entityClassName} could not be found`);
      }
      await decryptSecuredRows([row as unknown as Record<string, unknown>]);
      await resolveSecuredDisplayNames([row as unknown as Record<string, unknown>]);
      return toDto(row);
    }) as EntityService<TEntity>["get"],

    exists(options) {
      return repo.exists(cfg.entity, options ?? {});
    },

    async checkExists(conditions) {
      // Secured unique groups probe through the RAM query index — the only
      // query plane a secured column has (piece 6 ratified; ciphertext is
      // never SQL-queryable). Probe semantics are conjunctive by contract:
      // the upstream validator enforces `=` on every group member, so the
      // per-column uuid sets INTERSECT. The intersection re-enters SQL as
      // one synthetic `uuid IN` condition — the identical composition the
      // list planner uses, so mixed groups (secured + plaintext members)
      // stay exact by construction. Empty intersection means no alive row
      // can match: the honest false, never a SQL error on ciphertext.
      const securedConds = conditions.filter((f) => hotSecuredKeys.has(f.field));
      const plainConds = conditions.filter((f) => !hotSecuredKeys.has(f.field));
      if (securedConds.length > 0) {
        const index = ensureRamIndex();
        const sets: Array<Set<string>> = [];
        for (const cond of securedConds) {
          sets.push(await index.evaluate(cond.field, cond.op, wrapSubstringLike(cond.op, cond.value)));
        }
        const combined = combineUuidSets(sets, "AND");
        if (combined.size === 0) return false;
        plainConds.push({ field: "uuid", op: "IN", value: [...combined] });
      }
      const exprs = translateFilterConditions(cfg.entity, plainConds, {
        allowedFields: new Set([
          ...Object.values(getEntityPersistenceMeta(cfg.entity).columns).map((c) => c.propertyKey),
          "uuid",
        ]),
      });
      if (!exprs) {
        throw new ValidationError(
          "checkExists requires at least one filter condition — the upstream route validates group membership",
        );
      }
      return repo.exists(cfg.entity, { filters: exprs });
    },

    async create(body, tx) {
      const resolvedActor = actor();
      const prepared = (await cfg.hooks?.beforeCreate?.(body, { actor: resolvedActor })) ?? body;
      const row = await (repoFor(tx) as any).add(
        cfg.entity,
        {
          ...(prepared as Record<string, unknown>),
          uuid: (prepared as { uuid?: string }).uuid ?? newUuidV7(),
        },
        {
          actor: resolvedActor,
          audit: resolveAuditPort(repoFor(tx)),
          ...eventOpts(resolvedActor),
          returning: projectAllExceptSurrogateId(cfg.entity) as never,
        },
      );
      const dto = toDto(row) as unknown as TEntity;
      if (!tx) await fireAfterWrite("create", dto);
      return dto;
    },

    async update(uuid, body, tx) {
      await assertOwnershipWrite(uuid, "update.single");
      const resolvedActor = actor();
      const prepared = (await cfg.hooks?.beforeUpdate?.(uuid, body, { actor: resolvedActor })) ?? body;
      const row = await (repoFor(tx) as any).update(
        cfg.entity,
        { ...(prepared as Record<string, unknown>), uuid },
        {
          actor: resolvedActor,
          audit: resolveAuditPort(repoFor(tx)),
          ...eventOpts(resolvedActor),
          returning: projectAllExceptSurrogateId(cfg.entity) as never,
        },
      );
      const dto = toDto(row) as unknown as TEntity;
      if (!tx) await fireAfterWrite("update", dto);
      return dto;
    },

    async delete(uuid, version, reasons) {
      await assertOwnershipWrite(uuid, "delete.single");
      await evaluateReasonAntiOrphan(repo, cfg.entity, [uuid]);
      const finalReasons = await evaluateReasonMandates(repo, cfg.entity, "delete", reasons);
      const row = await (repo as any).delete(cfg.entity, { uuid, version } as never, {
        actor: actor(),
        audit: resolveAuditPort(repo),
        ...eventOpts(actor()),
        matchBy: "uuid" as never,
        returning: projectAllExceptSurrogateId(cfg.entity) as never,
        reasons: finalReasons,
      });
      const dto = toDto(row) as unknown as TEntity;
      await fireAfterWrite("delete", dto);
      return dto;
    },

    async restore(uuid, version, reasons) {
      await assertOwnershipWrite(uuid, "restore.single");
      const finalReasons = await evaluateReasonMandates(repo, cfg.entity, "restore", reasons);
      const row = await (repo as any).restore(cfg.entity, { uuid, version } as never, {
        actor: actor(),
        audit: resolveAuditPort(repo),
        ...eventOpts(actor()),
        matchBy: "uuid" as never,
        returning: projectAllExceptSurrogateId(cfg.entity) as never,
        reasons: finalReasons,
      });
      const dto = toDto(row) as unknown as TEntity;
      await fireAfterWrite("restore", dto);
      return dto;
    },

    async purge(uuid, version) {
      await assertOwnershipWrite(uuid, "delete.single");
      await evaluateReasonAntiOrphan(repo, cfg.entity, [uuid]);
      const row = await (repo as any).hardDelete(cfg.entity, { uuid, version } as never, {
        actor: actor(),
        audit: resolveAuditPort(repo),
        ...eventOpts(actor()),
        matchBy: "uuid" as never,
        returning: projectAllExceptSurrogateId(cfg.entity) as never,
      });
      const dto = toDto(row) as unknown as TEntity;
      await fireAfterWrite("purge", dto);
      return dto;
    },

    async duplicate(uuids) {
      if (!uuidCol)
        throw new NotFoundError(
          `${meta.entityClassName} has no uuid column — duplicate unsupported`,
        );
      if (!isClonableEntity(cfg.entity))
        throw new ValidationError(
          `${meta.entityClassName} is not Clonable — /duplicate must not be reached`,
        );
      const results: string[] = [];
      const errors: Array<{ uuid: string; error: string }> = [];
      for (const uuid of uuids) {
        try {
          const cloned = (await (repo as any).clone(cfg.entity, uuid, {
            actor: actor(),
            audit: resolveAuditPort(repo),
            ...eventOpts(actor()),
          })) as TEntity;
          results.push((cloned as unknown as { uuid: string }).uuid);
        } catch (e) {
          errors.push({ uuid, error: e instanceof Error ? e.message : String(e) });
        }
      }
      if (results.length)
        await fireAfterWrite("duplicate", { uuids: results } as unknown as TEntity);
      return { uuids: results, errors };
    },

    async bulkDelete(items, reasons) {
      await evaluateReasonAntiOrphan(repo, cfg.entity, items.map((i) => i.uuid));
      const finalReasons = await evaluateReasonMandates(repo, cfg.entity, "delete", reasons);
      const result = await (repo as any).deleteMany(cfg.entity, items as never, {
        actor: actor(),
        audit: resolveAuditPort(repo),
        ...eventOpts(actor()),
        matchBy: "uuid" as never,
        reasons: finalReasons,
      });
      // Bulk ops are atomic — a resolved call means EVERY item landed, so
      // the per-item input identity is an honest afterWrite payload (the
      // repo returns only {received, affected}, never the rows).
      for (const item of items) {
        await fireAfterWrite("delete", { ...item } as unknown as TEntity);
      }
      return result;
    },

    async bulkRestore(items, reasons) {
      const finalReasons = await evaluateReasonMandates(repo, cfg.entity, "restore", reasons);
      const result = await (repo as any).restoreMany(cfg.entity, items as never, {
        actor: actor(),
        audit: resolveAuditPort(repo),
        ...eventOpts(actor()),
        matchBy: "uuid" as never,
        reasons: finalReasons,
      });
      for (const item of items) {
        await fireAfterWrite("restore", { ...item } as unknown as TEntity);
      }
      return result;
    },

    async bulkUpdate(items) {
      const result = await (repo as any).updateMany(cfg.entity, items as never, {
        actor: actor(),
        audit: resolveAuditPort(repo),
        ...eventOpts(actor()),
        matchBy: "uuid" as never,
      });
      for (const item of items) {
        await fireAfterWrite("update", { ...item } as unknown as TEntity);
      }
      return result;
    },

    async bulkPurge(items) {
      await evaluateReasonAntiOrphan(repo, cfg.entity, items.map((i) => i.uuid));
      const result = await (repo as any).hardDeleteMany(cfg.entity, items as never, {
        actor: actor(),
        audit: resolveAuditPort(repo),
        ...eventOpts(actor()),
        matchBy: "uuid" as never,
      });
      for (const item of items) {
        await fireAfterWrite("purge", { ...item } as unknown as TEntity);
      }
      return result;
    },

    transaction(fn, options) {
      if (!cfg.txRunner) {
        throw new ValidationError(
          "svc.transaction requires the gateway tx runner — use dal.entityService(cfg) so Dal injects it",
        );
      }
      return cfg.txRunner(fn, options);
    },

    beginTransaction(options) {
      if (!cfg.txBeginner) {
        throw new ValidationError(
          "svc.beginTransaction requires the gateway tx beginner — use dal.entityService(cfg) so Dal injects it",
        );
      }
      return cfg.txBeginner(options);
    },

    async audit(uuid, page, limit) {
      const r = await findAuditPage(repo, {
        tableName: auditTable,
        // The trail lives beside the entity — read it where it was written:
        // the audited entity's own resolved schema (ratified 2026-12-30).
        tableSchema: meta.tableSchema,
        entityUuid: uuid,
        page: coercePositiveInt(page, "page", 1),
        limit: coercePageSize(limit, "limit", 25),
      });
      const enrichedDeltas = await enrichAuditDeltaRefs(
        repo,
        cfg.entity,
        r.data.map((row) => row.delta),
      );
      await decryptAuditSecuredDeltas(uuid, enrichedDeltas);
      return {
        ...r,
        data: r.data.map((row, i) => ({
          ...row,
          // The frozen write-time snapshot is the attribution of record — the live
          // join is the fallback for legacy rows written before the snapshot existed
          // (and for nothing else: a live resolution must never rewrite history).
          changed_by_name: row.changed_by_name ?? row.changed_by_display_name ?? null,
          delta: enrichedDeltas[i] ?? row.delta,
        })),
      };
    },

    // `auditActors` exists ONLY when the entity stamps audit columns —
    // the route registers on this capability. A non-auditable entity has
    // no writers to vocabularize (and no `Auditable` mixin implies no
    // `auditableType` column to DISTINCT over).
    ...(auditable
      ? {
          async auditActors(q?: { page?: number; page_size?: number; search?: string }) {
            const page = Math.max(1, q?.page ?? 1);
            const page_size = coercePageSize(q?.page_size, "page_size", 100);
            const res = await repo.distinctAuditActors(cfg.entity, { ...q, page, page_size });
            return { items: res.items, page, page_size, total: res.total };
          },
        }
      : {}),

    async *stream(q) {
      const sort_key = (q.sort_key ?? cfg.list.defaultSort?.key ?? "updated_at") as string;
      const sort_dir =
        (q.sort_dir ?? cfg.list.defaultSort?.dir ?? "desc").toUpperCase() === "ASC"
          ? "ASC"
          : "DESC";
      assertSortableKey(sort_key);
      const shape = buildListShape();
      const iterable = await repo.findAll<TEntity, TEntity>(
        cfg.entity,
        shape.fields as never,
        {
          filters: await buildListFilters(q),
          sorting: [Sort.by(field(cfg.entity, sort_key as never), sort_dir)],
          deletedRecords: coerceDeletedRecords(q.deleted_records),
          joins: shape.joins,
          groupBy: shape.groupBy,
          stream: true,
        } as never,
      );
      for await (const row of iterable as AsyncIterable<TEntity>) {
        // piece 5 decrypt edge — same contract as get/list: ciphertext never
        // leaves the owner service, exports carry plaintext for granted users.
        await decryptSecuredRows([row as unknown as Record<string, unknown>]);
        yield toDto(row);
      }
    },

    // Capability contract — derived from the entity class, consumed by the
    // router (collaboration.enabled, /duplicate gate). Never restated.
    auditable,
    clonable,
  };
}
