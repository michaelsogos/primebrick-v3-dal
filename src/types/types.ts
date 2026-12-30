/**
 * Public DAL types — options, ports, paginated results.
 *
 * The DAL uses **ports** (interfaces) for audit and logging so consumers can
 * inject their own implementations. If no port is injected, the DAL silently
 * skips audit/logging — microservices that don't need it aren't forced to
 * implement it.
 */

import type { FilterExpr, SortingExpr, JoinExpr, FieldProjector, FieldRef, GroupByOperand } from "../query/dsl.js";
import type { DalNow } from "../meta/column-pg-io.js";

/** Controls how soft-deleted rows (deleted_at IS NOT NULL) are handled in finders. */
export type WithDeletedRecords = "EXCLUDED" | "ONLY" | "INCLUDED";

/** Options for `findById`. */
export type FindByIdOptions = {
  /** If true (default), throw `NotFoundError` when rowcount !== 1. */
  throwIfNotFound?: boolean;
  deletedRecords?: WithDeletedRecords;
};

/** Per-operation timeout override for dedicated-client work
 *  (`transaction`, `partitionMaintenance`). */
export interface TimeoutOverrideOptions {
  /** Override statement_timeout (ms). Transaction-scoped for `transaction`
   *  (SET LOCAL, auto-resets at COMMIT/ROLLBACK); connection-scoped with
   *  session-default restore for `partitionMaintenance`. */
  timeoutMs?: number;
}

/** Options for `find`, `findAll`, `findByPage`. */
export type FindOptions = {
  /** If true (default for `find`), throw `NotFoundError` when rowcount !== 1. Set to false to return null. */
  throwIfNotFound?: boolean;
  deletedRecords?: WithDeletedRecords;
  filters?: FilterExpr[];
  sorting?: SortingExpr[];
  joins?: JoinExpr[];
  /** When true, stream results via pg-query-stream instead of buffering. */
  stream?: boolean;
  /** Override the table name (e.g., for audit trail tables: "customers_audit"). */
  tableName?: string;
  /**
   * GROUP BY columns. When set, every non-aggregate projected field (base
   * entity columns and joined `*_by_name` display columns) is automatically
   * added to the GROUP BY — correctness-by-construction: PG requires
   * projected non-aggregate columns to be grouped, and grouping the PK
   * covers base cols anyway (functional dependency). Use `Project.expr` for
   * aggregate columns (e.g. COUNT over a LEFT JOIN). To group on a
   * computed expression (`date_trunc(?, created_at)`, histograms) use
   * `GroupBy.expr(sql, params)` — `?` markers bind `params` in order.
   */
  groupBy?: GroupByOperand[];
  /** HAVING conditions on aggregates (e.g. `Filter.raw("COUNT(u.id)", ">", "0")`). */
  having?: FilterExpr[];
};

/** pgvector distance operator for `vectorSearch` — `<=>` cosine, `<->` L2, `<#>` inner product, `<+>` L1. */
export type VectorDistanceOp = "<=>" | "<->" | "<#>" | "<+>";

/** Options for `Repository.vectorSearch` — entity-generic like `FindOptions`. */
export type VectorSearchOptions<TEntity extends object = Record<string, unknown>> = {
  /** Max nearest neighbours returned (default 10). */
  topK?: number;
  /** Distance operator — default `"<=>"` (cosine). */
  distance?: VectorDistanceOp;
  /** Alias of the projected score column — default `"similarity"` for `<=>`, `"distance"` otherwise. */
  scoreAlias?: string;
  deletedRecords?: WithDeletedRecords;
  filters?: FilterExpr[];
  joins?: JoinExpr[];
  fields?: FieldProjector[];
  /** Override the table name (e.g., for audit trail tables). */
  tableName?: string;
  /**
   * Inner-channel row budget — each retrieval CTE fetches
   * `topK * oversample` candidates before re-ranking (default 1). Only
   * meaningful when hybrid channels below are enabled.
   */
  oversample?: number;
  /**
   * Full-text lexical channel — OFF by default. When set, a `lex` CTE
   * (`to_tsvector @@ websearch_to_tsquery`) runs alongside the vector
   * channel, lexical-only hits UNION into the candidate set, and
   * `lexical_score`/`lexical_match` are projected.
   */
  lexical?: {
    /** Column indexed with `to_tsvector` (e.g. `field(E,"content")`). */
    field: FieldRef<any, any>;
    /** Search string — bound param fed to `websearch_to_tsquery`. */
    query: string;
    /** Text-search configuration — default `"simple"` (no stemming). */
    config?: string;
    /** Weight of `lexical_score` in the final score — default 0. */
    boost?: number;
    /** Threshold for the `lexical_match` flag — default 0.05. */
    minScore?: number;
  };
  /**
   * Keyword-hit lateral count — OFF by default. When set, a
   * `CROSS JOIN LATERAL unnest($terms)` counts ILIKE hits over the given
   * fields per candidate and projects `keyword_hits`.
   */
  keywordBoost?: {
    terms: string[];
    /** Fields ILIKE-matched against every term (e.g. title, path, content). */
    fields: FieldRef<any, any>[];
    /** Weight of `keyword_hits` in the final score — default 0. */
    boost?: number;
  };
  /**
   * CASE-based score adjustment — OFF by default. Added to the final score:
   * `CASE <expr> WHEN 'k' THEN <v> … ELSE <fallback> END` (e.g.
   * `{ expr: "d.metadata->>'content_type'", map: { tutorial: 0.08, api: -0.10 } }`).
   */
  scoreAdjust?: { expr: string; map: Record<string, number>; fallback?: number };
  /** Phantom brand — keeps TEntity tied to the entity for typing. */
  _entityBrand?: TEntity;
};

/** Options for `findByUUID`. */
export type FindByUUIDOptions = {
  throwIfNotFound?: boolean;
  deletedRecords?: WithDeletedRecords;
};

/** Paginated result wrapper. */
export type PaginatedEntity<TEntity> = {
  entities: TEntity[];
  total_records: bigint;
};

/** Insert conflict semantics for `add()`. */
export type OnConflictMode =
  /**
   * Default. A unique/exclusion conflict raises a typed PG error:
   * `ERR04` when the conflicting row is live, `ERR05` when it is
   * soft-deleted (`deleted_at` set → restore it, never duplicate).
   * Generated as a CTE: `ins` (INSERT ... ON CONFLICT DO NOTHING
   * RETURNING), `conflict` (matches the pre-existing row by unique-group
   * values), `raised` (`pg_raise`). The conflicting row's `uuid` and the
   * matched constraint name travel in the error `detail` (jsonb).
   */
  | "raise"
  /**
   * Bare `ON CONFLICT DO NOTHING` — the conflicting row is skipped without
   * raising, so the surrounding transaction survives. `add()` returns
   * `undefined` when the row was skipped (RETURNING yields zero rows).
   * For statement-level idempotent inserts (e.g. piggybacked translations
   * inside an entity-write transaction).
   */
  | "ignore";

/** Base write options — no actor (for non-auditable entities). */
export type WriteOptions<TEntity extends object = Record<string, unknown>> = {
  /** Optional audit port — if not injected, audit is silently skipped. */
  audit?: AuditPort;
  /** Optional domain-event sink — the write emits one `EntityEvent` per
   *  affected row (subject to the entity's `events` meta flag). Fire-and-
   *  forget by contract: emit failures never fail the write. On a
   *  tx-scoped repo the event buffers and drains post-COMMIT instead. */
  events?: import("../entity/events.js").EntityEventPort;
  /** Event attribution for NON-auditable entities — `actor` is rejected
   *  there (no audit columns to stamp) but the emitted event still wants
   *  the real caller. Ignored when `actor` is present (auditable path). */
  eventActor?: string;
  /** Optional logger port — if not injected, errors are swallowed. */
  logger?: LoggerPort;
  /** Override the table name (e.g., for audit trail tables: "customers_audit"). */
  tableName?: string;
  /**
   * Conflict semantics for `add()`. Default `"raise"` — see
   * {@link OnConflictMode}. `"ignore"` is reserved for statement-level
   * idempotent inserts that must not abort an open transaction.
   */
  onConflict?: OnConflictMode;
  /**
   * `add()` + `onConflict: "raise"` only. Restricts conflict identification
   * to the unique constraint defined by these entity property keys — they
   * must exactly match one `@Unique` group (single column or named
   * composite). Defaults to every unique group whose attempted values are
   * all known — payload values (including a caller-provided `uuid`),
   * constant `defaultSql` literals, or NULL when the column is omitted
   * without a default. Groups containing columns with volatile DB-side
   * defaults (`gen_random_uuid()`, `identity` PK, `now()`) are excluded
   * automatically since their attempted value is unknowable.
   * Unknown keys throw `UnknownColumnError`; a set matching no unique
   * group throws `ValidationError`.
   */
  conflictKeys?: (keyof TEntity & string)[];
  /**
   * `@ReasonOf` transition reasons — keyed by the SOURCE FIELD sqlName
   * (`deleted_at`, never the derived `{field}_reason` column name), the
   * value is the reason row's `label_key` verbatim. The write path
   * resolves each key to its derived column via decorator meta and rides
   * it in the SAME write statement — one write, one audit row, the delta
   * captures the reason for free. A key naming a field with no `@ReasonOf`
   * binding on the entity is a construction error — never a silent no-op.
   * Bulk writes carry ONE scalar reason for the whole batch. A null value
   * nulls the column — transitions with a none verdict clear it, so the
   * column always reflects the current state of the watched field.
   */
  reasons?: Record<string, string | null>;
  /**
   * Projection applied to the write's RETURNING clause.
   * - `undefined` (default): every persisted column EXCEPT the identity PK
   *   (`id` bigint — not JSON-safe), aliased to its TS property key.
   * - `FieldProjector[]`: only these fields/expressions are returned —
   *   honors `<TEntity, TResult>`: the result object carries exactly the
   *   projected keys/aliases. Projections must target the base entity —
   *   RETURNING cannot reference joined tables.
   * Internal bookkeeping columns (`id`, `uuid`, `version`) are always
   * emitted for the audit path, then stripped from the returned object.
   */
  returning?: FieldProjector[];
};

/** Write options for auditable entities — actor is required. */
export type AuditableWriteOptions<TEntity extends object = Record<string, unknown>> = WriteOptions<TEntity> & {
  /** The actor performing the operation (stamped into created_by/updated_by/deleted_by). */
  actor: string;
};

/** Options for match-by operations (update, delete, restore, hardDelete, *Many). */
export type MatchByOptions<TEntity> = {
  /**
   * Non-standard identity selectors — an array of `@Unique`/`@Key` entity
   * properties used as AND-match conditions on top of any `id`/`uuid`
   * present in the payload. A prop belonging to a composite `@Unique`
   * group pulls in the WHOLE group (all group props required in payload).
   * Omitted → auto-match on `id`/`uuid` from the payload. Bulk `*Many`
   * accept only a single-column selector for now (pass a 1-element array
   * or a bare string).
   */
  matchBy?: (keyof TEntity & string) | ReadonlyArray<keyof TEntity & string>;
};

/** Result summary of a bulk write (addMany/upsertMany/updateMany/deleteMany). */
export type BulkResult = {
  /** Rows received in the payload. */
  received: number;
  /**
   * Rows actually written, from PostgreSQL `rowCount` (inserted / upserted /
   * updated / deleted). `affected < received` is not an error for
   * upsert/update/delete — it reports unmatched or conflicted rows.
   */
  affected: number;
};

/** Bulk operation options (batch size, timeout). */
export type BulkOptions = {
  /** Batch size for temp table loading (default: auto-calculated from column count). */
  batchSize?: number;
  /**
   * Whole-operation wall-clock budget in ms for this bulk call — overrides
   * `DalConfig.bulkTimeoutMs`. Applied as `SET LOCAL statement_timeout`
   * (bounds each statement) plus a JS deadline checked between statements
   * (bounds the whole operation); on expiry the transaction rolls back and
   * a `BulkTimeoutError` is thrown.
   */
  timeoutMs?: number;
};

/** Upsert-specific options. */
export type UpsertOptions = {
  /** Conflict target column for upsert/upsertMany (defaults to the @Key() column). */
  conflictTarget?: string;
};

/**
 * Result of an audit write — the inserted row's key plus its authoritative
 * `changed_at` read back from the RETURNING projection. The timestamp is
 * DB-clock truth (the write stamps it via the DAL_NOW sentinel, never the
 * application clock): collaboration markers MUST take it from here when the
 * entity's own freshly stamped `updated_at` is unavailable (HARD_DELETE),
 * because the application never knows the real time.
 */
export interface AuditWriteResult {
  /** Inserted audit row key (used as `audit_log_id` in collaboration
   *  markers); ports that do not persist a row may return `0n`. */
  key: bigint | string;
  /** The audit row's changed_at as stamped by the database, read back from
   *  the insert's RETURNING — ports that do not persist a row may use any
   *  authoritative DB-clock timestamp they themselves observe. */
  changed_at: Date;
}

/**
 * Audit port — consumers inject their own audit writer.
 * The DAL calls `writeAudit` fire-and-forget (`.catch(logger?.error ?? noop)`).
 */
export interface AuditPort {
  writeAudit(params: AuditParams): Promise<AuditWriteResult>;
}

/** Parameters passed to `AuditPort.writeAudit`. */
export type AuditParams = {
  entityClassName: string;
  tableName: string;
  /** The audited entity's own resolved schema — the audit trail lives BESIDE
   *  the entity by doctrine (user-ratified 2026-12-30, option A): shared
   *  `public` entities keep a single shared history, never one fragment per
   *  writing service. When present, the audit table override is emitted
   *  schema-qualified; when absent the legacy entity-schema resolution
   *  applies (correct for domain entities, whose schema IS the service
   *  primary — the resolution is then identical). */
  tableSchema?: string;
  /** Legacy surrogate `id` of the audited row — null once the entity has
   *  migrated to a uuid primary key (its `*_audit` table drops the column). */
  entityId: bigint | null;
  entityUuid: string;
  action: AuditAction;
  changedAt: Date | DalNow;
  version: bigint;
  changedBy: string;
  delta: Record<string, { old: unknown; new: unknown }>;
  /**
   * The entity row's freshly stamped `updated_at`, read back from the write's
   * own RETURNING record — the authoritative DB-clock modification time.
   * Present ONLY when the write actually re-stamped it (INSERT / UPDATE /
   * SOFT_DELETE / RESTORE on entities carrying an updated_at column); absent
   * or null for HARD_DELETE and for entities without the column. Never the
   * pre-write stale value — the populating sites read it from the post-write
   * RETURNING row by construction. Marker publishers prefer this over the
   * audit row's changed_at: the two correspond, but this is the entity's own
   * canonical modification time.
   */
  entity_updated_at?: Date | null;
};

/** Audit action enum (mirrors BE's AuditAction). */
export enum AuditAction {
  INSERT = "INSERT",
  UPDATE = "UPDATE",
  SOFT_DELETE = "SOFT_DELETE",
  HARD_DELETE = "HARD_DELETE",
  RESTORE = "RESTORE",
  /** Record created by cloning an existing row (distinct from INSERT so the
   *  version history can label "created via clone" vs "created via form"). */
  CLONE = "CLONE",
  /** Crypto-shredding oblio (piece 9 ratified): the subject keys of the
   *  record's FLE chain were destroyed in one atomic transaction — the
   *  secured values are physically unreadable for anyone from this instant,
   *  INCLUDING the historical values in this very trail. Never an UPDATE:
   *  it is a terminal, irreversible fact about the record. */
  ANONYMIZE = "ANONYMIZE",
}

/** Logger port — consumers inject their own logger. */
export interface LoggerPort {
  error(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
}
