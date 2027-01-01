import type { Pool, PoolClient } from "pg";

import type { EntityClass } from "../meta/entity-meta.js";
import type { EntityPersistenceMeta } from "../meta/entity-decorators.js";
import {
  getColumnName,
  getEntityPersistenceMeta,
  getQualifiedTableName,
  getPrimaryKeyColumn,
  physicalBaseColumns,
  syncImplicitEntityColumns,
} from "../meta/entity-meta.js";
import {
  AuditableFieldType,
  CloneFieldType,
  DeletableFieldType,
  getRelationFacet,
} from "../meta/entity-decorators.js";
import {
  columnHintsFromMetaColumn,
  type ColumnPgPersistenceHints,
  effectivePgStorageType,
  jsValueToPgParam,
  DAL_NOW,
  DAL_NOW_SQL,
  acceptsDalNow,
  hydrateEntityRow,
  hydrateEntityRows,
} from "../meta/column-pg-io.js";

import type { FieldProjector, FieldRef, FilterExpr, JoinExpr, SortingExpr } from "../query/dsl.js";
import { field, Filter } from "../query/dsl.js";
import { buildSelectQuery, buildVectorSearchQuery, quoteIdent,
  qualifiedTableRef } from "../query/query-builder.js";
import { createStream } from "../query/streaming.js";
import { SequenceCounterEntity } from "../entities/sequence-counter-entity.js";
import { SequenceEntity } from "../entities/sequence-entity.js";
import {
  extJsonStringify,
  parseSequenceDirective,
  parseSequencePattern,
  validateSequencePartitions,
  sequencePartitionKey,
  derivePeriodKey,
  reviveExpireAt,
  reviveAddInterval,
  reviveAdvanceSpec,
  parseReviveSpec,
  parseGraceSpec,
  derivePeriodLabel,
  renderSequenceValue,
  renderSequenceRange,
  type SequenceDecl,
  type SequenceDirective,
  type SequencePattern,
  type SequencePartitions,
} from "@primebrick/core";
import type { SequenceBound } from "../meta/entity-decorators.js";
import { sequenceBoundUuid } from "../meta/entity-decorators.js";
import { getSchemaDomain } from "../meta/schema-domain.js";
import { sha256Hex } from "../schema-diff/patch-naming.js";
import type {
  FindByIdOptions,
  FindOptions,
  FindByUUIDOptions,
  PaginatedEntity,
  WriteOptions,
  AuditableWriteOptions,
  MatchByOptions,
  VectorSearchOptions,
  BulkOptions,
  UpsertOptions,
  AuditPort,
  LoggerPort,
  BulkResult,
} from "../types/types.js";
import { AuditAction } from "../types/types.js";
import { NotFoundError, MultipleRowsError, UnknownColumnError, ValidationError, MissingVersionError, RecordVanishedError, DuplicateRecordError, BulkTimeoutError, OptimisticLockError, MatchSelectorError, IdentityConflictError, SequenceNotFoundError } from "../errors/errors.js";
import { DalErrorCodes } from "../errors/error-codes.js";
import type { IAuditableEntity, IDeletableEntity, IClonableEntity } from "../types/entities.js";
import { isUuidV7, newUuidV7 } from "../types/uuid.js";
import {
  partitionSecuredKeys,
  sealSecuredValues,
  writeExtRow,
  readExtRow,
  openSealedValues,
  type SecuredWriteValue,
  type SealedExtValues,
} from "../crypto/field-write-path.js";
import { ramIndexWriteThrough } from "../query/ram-index.js";
import { assertSecuredUniqueValues } from "../query/secured-uniqueness.js";
import { FleCustodyNotConfiguredError, FleSubjectRequiredError } from "../crypto/field-key-custody.js";
import { calculateDelta, calculateDeltaWithForcedFields } from "../audit/delta-calculator.js";
import { entityApiName } from "../entity/entity-registry.js";
import { traceQueryable } from "../telemetry/query-tracing.js";
import { entityEventsEnabled, type EntityEventDraft, type EntityWriteAction } from "../entity/events.js";
import { reportAuditFailure } from "./audit-failure-reporter.js";

/** @internal — structural client/pool surface used by Repository; also used by the deferred-transaction capture layer. */
export type Queryable = Pick<Pool, "query"> | Pick<PoolClient, "query">;

/**
 * @internal Construction token — only dal-pg internals (Dal factories, tx
 * plumbing) may build a Repository. NOT re-exported from the package index
 * and unreachable through the package exports map, so consumers cannot
 * produce a value of this type: `new Repository(...)` outside this package
 * is a compile-time error by construction.
 */
export const REPO_INTERNAL: unique symbol = Symbol("dal-pg:repo-internal");

/** Escape a JS string as a single-quoted SQL literal. */
/**
 * resolveReasonSets — the `@ReasonOf` write-wiring resolution. Keys of the
 * write-options `reasons` map are SOURCE FIELD sqlNames; each resolves to
 * the derived `{field}_reason` column via decorator meta (`col.reasonOf`).
 * Fail-closed: a key with no binding on the entity is a construction error,
 * never a silent no-op — the caller must KNOW the reason was stored.
 */
function resolveReasonSets(
  meta: ReturnType<typeof getEntityPersistenceMeta>,
  reasons: Record<string, string | null> | undefined,
): Array<{ sqlName: string; value: string | null }> {
  const out: Array<{ sqlName: string; value: string | null }> = [];
  for (const [field, value] of Object.entries(reasons ?? {})) {
    const col = Object.values(meta.columns).find((c) => c.reasonOf === field);
    if (!col) {
      throw new ValidationError(
        `${meta.entityClassName}: reasons key "${field}" names no @ReasonOf binding on the entity — ` +
          `the key must be the source field of a declared @ReasonOf; the write is refused, never a silent no-op`,
      );
    }
    out.push({ sqlName: col.sqlName, value });
  }
  // The column reflects the CURRENT state of the watched field: when the
  // write transitions `deleted_at` and no reason rides for its binding,
  // the column is nulled in the same statement — a live row never carries
  // a stale transition reason (the audit delta preserves the history).
  const deletedAtCol = Object.values(meta.columns).find((c) => c.deletableType === DeletableFieldType.DELETED_AT);
  if (deletedAtCol) {
    const binding = Object.values(meta.columns).find((c) => c.reasonOf === deletedAtCol.sqlName);
    if (binding && !out.some((r) => r.sqlName === binding.sqlName)) {
      out.push({ sqlName: binding.sqlName, value: null });
    }
  }
  return out;
}

function escapeLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Wire-sanitize a record for the entity-event payload/delta — BigInt
 *  values cannot cross JSON.stringify (throws) or the event wire, so they
 *  degrade to Number the same way the audit hardDelete delta does.
 *  @internal — shared with the deferred-transaction commit-time drain. */
export function eventSafeRecord(record: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    out[k] = typeof v === "bigint" ? Number(v) : v;
  }
  return out;
}

/** No-op logger — used when no LoggerPort is injected. */
const noopLogger: LoggerPort = {
  error() {},
  warn() {},
  info() {},
};

/** Find the PK column from entity metadata. */
function findPkColumn(meta: ReturnType<typeof getEntityPersistenceMeta>): {
  sqlName: string;
  propertyKey: string;
} | null {
  const col = Object.values(meta.columns).find((c) => c.isKey);
  if (!col) return null;
  return { sqlName: col.sqlName, propertyKey: col.propertyKey };
}

/** True while the entity still carries the legacy surrogate `id` column —
 *  false once it migrates to a uuid primary key (`uuid` becomes @Key). */
function hasSurrogateId(meta: ReturnType<typeof getEntityPersistenceMeta>): boolean {
  return meta.columns["id"] !== undefined;
}

/** uuid-PK boundary guard — a caller-supplied value for a uuid @Key column
 *  must be a well-formed uuid v7 (enforcer at the boundary, not docs). */
function assertUuidV7Value(entityName: string, propertyKey: string, value: unknown): void {
  if (!isUuidV7(value)) {
    throw new ValidationError(
      `${entityName}: '${propertyKey}' must be a uuid v7 value, got ${String(value)}`,
    );
  }
}

/** The audit `entity_id` mirrors the legacy surrogate `id` — null once the
 *  entity migrated to a uuid PK (its `*_audit` table drops the column). */
function auditEntityId(
  ...records: Array<Record<string, unknown> | undefined>
): bigint | null {
  for (const r of records) {
    const v = r?.["id"];
    if (v !== undefined && v !== null) return v as bigint;
  }
  return null;
}

/**
 * The entity row's freshly stamped `updated_at` from the post-write
 * RETURNING record — the authoritative DB-clock modification time, carried
 * into AuditParams for wire markers. Null when the entity carries no
 * updated_at column. NEVER the pre-write stale value: callers pass the
 * remapped RETURNING row by construction.
 */
function entityUpdatedAt(
  meta: { columns: Record<string, { auditableType?: unknown; sqlName: string }> },
  returningRecord: Record<string, unknown> | undefined,
): Date | null {
  if (!returningRecord) return null;
  const col = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_AT);
  if (!col) return null;
  const v = returningRecord[col.sqlName];
  return v instanceof Date ? v : null;
}

/**
 * Resolve which column to use as the WHERE left operand for BULK write ops
 * (single-column selector — the multi-identity design is single-row only).
 * matchBy may arrive as a string or 1-element array (shared option type);
 * arrays with >1 props are rejected — bulk composite match is not
 * implemented (ERR09).
 */
/** A single identity condition: `WHERE <sqlName> = <param>` on the payload value. */
interface MatchCondition {
  propertyKey: string;
  sqlName: string;
  value: unknown;
  hints: ColumnPgPersistenceHints;
}

/** Resolved sequence-row spec — identity + parsed pattern + bigint
 *  counters + row-owned sez defaults + the series columns the binding
 *  resolution reads. `pattern` arrives as text, exits parsed. */
interface SequenceRowSpec {
  uuid: string;
  name: string;
  pattern: SequencePattern;
  step: bigint;
  start: bigint;
  tz: string | null;
  sez: string | null;
  sez2: string | null;
  sez3: string | null;
  binding_key: string | null;
  default_from: Date | null;
}

/** Raw SQL projection — pattern still text, bigint possibly un-parsed. */
type SequenceRowSpecRaw = Omit<SequenceRowSpec, "pattern"> & { pattern: string };

/** Render `a = $i AND b = $j ...` for the identity conditions (shared by all CTEs + the write). */
function identityWhere(conditions: MatchCondition[], paramStart: number, alias?: string): string {
  const p = alias ? `${alias}.` : "";
  return conditions
    .map((c, i) => `${p}${quoteIdent(c.sqlName)} = $${paramStart + i}`)
    .join(" AND ");
}

/** NOT(ALL identity equal) — used to exclude the target row from the conflict scan. */
function identitySelfExclusion(conditions: MatchCondition[], paramStart: number, alias: string): string {
  return conditions
    .map((c, i) => `${alias}.${quoteIdent(c.sqlName)} IS DISTINCT FROM $${paramStart + i}`)
    .join(" OR ");
}

/** Find the @AuditableField(VERSION) column from entity metadata, if any. */
function findVersionColumn(meta: ReturnType<typeof getEntityPersistenceMeta>): {
  sqlName: string;
  propertyKey: string;
} | null {
  const col = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.VERSION);
  if (!col) return null;
  return { sqlName: col.sqlName, propertyKey: col.propertyKey };
}

/**
 * Extract the `version` value from the payload and remove it from the SET clause.
 * Used by `update`/`delete`/`restore`/`hardDelete` for optimistic concurrency control.
 *
 * Throws `MissingVersionError` (ERR02) if the entity is auditable (has a version column)
 * but `version` is not present in the payload.
 *
 * For non-auditable entities, returns `null` (no version guard applied).
 */
function extractVersion(
  payload: Record<string, unknown>,
  versionCol: { sqlName: string; propertyKey: string } | null,
  entityClassName: string,
): { expectedVersion: bigint; remainingPayload: Record<string, unknown> } | null {
  if (!versionCol) return null; // non-auditable entity — no guard
  const versionValue = payload[versionCol.propertyKey];
  if (versionValue === undefined || versionValue === null) {
    throw new MissingVersionError(
      `Auditable entity write requires a 'version' field; entity ${entityClassName} is auditable but no version was provided.`,
    );
  }
  const remainingPayload = { ...payload };
  delete remainingPayload[versionCol.propertyKey];
  return { expectedVersion: versionValue as bigint, remainingPayload };
}

/**
 * Disambiguate a zero-row update/delete/restore into ERR01 (version mismatch) or ERR03 (row vanished).
 *
 * Runs a `SELECT 1 FROM t WHERE matchCol = $match` — if 0 rows, the row was hard-deleted
 * (throw RecordVanishedError ERR03); if 1 row, the row exists but version didn't match
 * (execute PG `RAISE EXCEPTION ... ERRCODE='ERR01'`).
 *
 * Called only on the error path (rare), so the extra round-trip is acceptable.
 */
async function disambiguateZeroRows(
  db: Queryable,
  table: string,
  conditions: MatchCondition[],
  entityClassName: string,
  expectedVersion: bigint,
  versionColSqlName: string,
): Promise<never> {
  const condSql = conditions.map((c, i) => `${quoteIdent(c.sqlName)} = $${i + 1}`).join(" AND ");
  const condParams = conditions.map((c) => jsValueToPgParam(c.value, c.hints));
  const checkSql = `SELECT 1 FROM ${table} WHERE ${condSql} LIMIT 1`;
  const checkResult = await db.query(checkSql, condParams);
  if (checkResult.rowCount === 0) {
    // Identity incoherence probe: does a row exist under ANY SINGLE
    // identity field? (e.g. uuid matches but id differs → ERR10, not ERR03)
    for (const c of conditions) {
      const partial = await db.query(
        `SELECT 1 FROM ${table} WHERE ${quoteIdent(c.sqlName)} = $1 LIMIT 1`,
        [jsValueToPgParam(c.value, c.hints)],
      );
      if ((partial.rowCount ?? 0) > 0) {
        throw new IdentityConflictError(
          `Entity ${entityClassName}: identity mismatch — a row exists for ${c.sqlName} but the supplied identity fields do not converge on it.`,
        );
      }
    }
    throw new RecordVanishedError(
      `Entity ${entityClassName}: record vanished — the row was deleted by another writer between read and write.`,
    );
  }
  // Row exists but version doesn't match → PG raises ERR01
  const raiseSql = `DO $$ BEGIN RAISE EXCEPTION 'Optimistic Concurrency Violation' USING ERRCODE = 'ERR01', DETAIL = 'The record exists but the provided version (${expectedVersion}) does not match the current version of ${entityClassName}.'; END $$;`;
  await db.query(raiseSql);
  // Should not reach here — RAISE EXCEPTION aborts the query
  throw new Error(`Entity ${entityClassName}: disambiguation failed to raise ERR01`);
}

/** Runtime check: does this entity metadata have auditable columns? */
export function isAuditableEntity(meta: ReturnType<typeof getEntityPersistenceMeta>): boolean {
  return meta.isAuditable === true || Object.values(meta.columns).some((c) => c.isAuditable);
}

/** Runtime mirror of the `AuditableWriteOptions` contract: a write on an
 *  auditable entity with no resolvable actor throws — an `as any` bypass of
 *  the type overloads must not silently skip actor stamping (audit columns
 *  and trail rows would carry a NULL author). */
function assertWriteActor(meta: ReturnType<typeof getEntityPersistenceMeta>, actor: unknown): void {
  if (isAuditableEntity(meta) && actor === undefined) {
    throw new ValidationError(
      `Write on auditable entity ${meta.entityClassName} requires options.actor — audit columns cannot be stamped without it`,
    );
  }
}

/**
 * Build the RETURNING clause for a single-row write, honoring TResult.
 *
 * - `fields` given: emit exactly those projections (`field` → `"col" AS "alias"`,
 *   `expr` → `expr AS "alias"`). Field projections must target the base entity —
 *   RETURNING cannot reference joined tables.
 * - `fields` absent: emit every persisted column EXCEPT the identity PK
 *   (`id` bigint — not JSON-safe), aliased to its property key.
 *
 * Internal bookkeeping columns (`id`, `uuid`, `version`) are always emitted so
 * the audit path can still read them; they are stripped from the returned
 * object unless the caller explicitly projected them.
 */
/** @internal — shared with the deferred-transaction finalizer (same projection semantics as direct exec). */
/** writeMode:"only" audit funnel (arch-object-storage lane, ratified):
 *  the change is evidence — the key stays in the delta as fact-of-change —
 *  but the VALUES never persist at-rest, not even ciphertext: no legitimate
 *  reader will ever exist for a never-readable column, so preserving any
 *  representation is pure risk surface. `touchedProps` carries the payload
 *  propertyKeys the write actually wrote: keys the RETURNING exclusion
 *  removed from the row-derived delta are re-added as bare facts. */
function applyWriteOnlyAuditDelta(
  meta: EntityPersistenceMeta,
  delta: Record<string, { old: unknown; new: unknown }>,
  touchedProps: readonly string[],
): void {
  const onlyCols = Object.values(meta.columns).filter((c) => c.writeMode === "only");
  for (const c of onlyCols) {
    for (const key of new Set([c.propertyKey, c.sqlName])) {
      if (key in delta) delta[key] = { old: undefined, new: undefined };
    }
    if (touchedProps.includes(c.propertyKey) && !(c.propertyKey in delta)) {
      delta[c.propertyKey] = { old: undefined, new: undefined };
    }
  }
}

export function buildReturningClause(
  entity: EntityClass,
  fields?: FieldProjector[] | null,
): { clause: string; visibleKeys: string[]; rowKeyToSqlName: Map<string, string> } {
  const meta = getEntityPersistenceMeta(entity);
  const pk = findPkColumn(meta);
  const projections: string[] = [];
  const visibleKeys: string[] = [];
  const emittedSqlNames = new Set<string>();
  const rowKeyToSqlName = new Map<string, string>();

  const emit = (sqlName: string, alias: string, visible: boolean) => {
    projections.push(`${quoteIdent(sqlName)} AS ${quoteIdent(alias)}`);
    rowKeyToSqlName.set(alias, sqlName);
    if (visible) visibleKeys.push(alias);
    emittedSqlNames.add(sqlName);
  };

  if (fields && fields.length > 0) {
    for (const f of fields) {
      if (f.kind === "expr") {
        projections.push(`${f.expr} AS ${quoteIdent(f.alias)}`);
        rowKeyToSqlName.set(f.alias, f.alias);
        visibleKeys.push(f.alias);
      } else {
        if (f.field.entity !== entity) {
          throw new ValidationError("returning: field projections must target the base entity — RETURNING cannot reference joined tables");
        }
        const sqlName = getColumnName(entity, f.field.key);
        emit(sqlName, f.alias ?? sqlName, true);
      }
    }
    // Internal bookkeeping — needed by the audit path even when not projected.
    const versionCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.VERSION);
    for (const sqlName of [pk?.sqlName, "uuid", versionCol?.sqlName]) {
      if (sqlName && meta.columns[sqlName] && !emittedSqlNames.has(sqlName)) {
        emit(sqlName, sqlName, false);
      }
    }
  } else {
    // The PK is hidden only while it is the non-JSON-safe surrogate bigint
    // `id`. A uuid PK is the public uid — it must stay in the response.
    // FLE physical invariant: `@FieldSecured` columns never live in the base
    // table — RETURNING cannot reference them (piece 4 write-path split).
    const stripPk = pk !== null && hasSurrogateId(meta);
    for (const c of physicalBaseColumns(meta)) {
      // writeMode:"only" — the write echo is a wire-shaped response, never
      // a read channel: the column is written but never returned.
      if (c.writeMode === "only") continue;
      const isPk = stripPk && c.sqlName === pk!.sqlName;
      emit(c.sqlName, c.propertyKey, !isPk);
    }
  }
  return { clause: `RETURNING ${projections.join(", ")}`, visibleKeys, rowKeyToSqlName };
}

/** Strip internal bookkeeping keys — the result carries exactly the projected keys. @internal */
export function pickReturningRow<TResult>(raw: Record<string, unknown>, visibleKeys: string[]): TResult {
  const out: Record<string, unknown> = {};
  for (const k of visibleKeys) out[k] = raw[k];
  return out as TResult;
}

/**
 * The write-path hydration funnel — every single-row write (insert, update,
 * delete, restore, hard-delete, clone) returns through here, so RETURNING
 * rows are hydrated into entity shape BY CONSTRUCTION: the TS annotation
 * (`version!: bigint` over int4 storage, vector/decimal codecs, …) never
 * lies at runtime. Hydration resolves aliases through the RETURNING map
 * and is idempotent — driver-native types pass through unchanged.
 * @internal
 */
export function finalizeReturningRow<TResult>(
  meta: EntityPersistenceMeta,
  ret: { visibleKeys: string[]; rowKeyToSqlName: Map<string, string> },
  raw: Record<string, unknown>,
): TResult {
  return pickReturningRow<TResult>(hydrateEntityRow(meta, raw, ret.rowKeyToSqlName), ret.visibleKeys);
}

/** Rebuild a sqlName-keyed record from a RETURNING row (for audit deltas). */
function remapReturningRow(raw: Record<string, unknown>, rowKeyToSqlName: Map<string, string>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) out[rowKeyToSqlName.get(k) ?? k] = v;
  return out;
}

/** Auto-calculate safe batch size to stay under PG's 65535 parameter limit. */
function autoBatchSize(columnCount: number): number {
  if (columnCount <= 0) return 1000;
  return Math.min(1000, Math.floor(65535 / columnCount));
}

export class Repository {
  /**
   * @param bulkTimeoutMs Whole-operation wall-clock budget (ms) for every
   *   *Many method — the transaction must complete within this bound or it is
   *   aborted and rolled back. `0`/`undefined` disables the budget.
   *   Per-call override: `BulkOptions.timeoutMs`.
   */
  constructor(
    private readonly db: Queryable,
    token: typeof REPO_INTERNAL,
    private readonly bulkTimeoutMs: number = 1800000,
    /** FLE custody port (piece 4 Q4.3) — injected from DalConfig, threaded
     *  into every tx-scoped clone of this repo. Absent means: any write
     *  touching secured columns fails closed at write-time. */
    readonly fleCustody?: import("../crypto/field-key-custody.js").FieldKeyCustodyPort,
  ) {
    if (token !== REPO_INTERNAL) {
      throw new ValidationError(
        "Repository construction is internal to dal-pg — use dal.entityService()/dal.tableAuditPort()",
      );
    }
    // DB-tracing seam (user directive 2026-12-31 — the cascade must reach the
    // database): every query this repo ever executes traverses the wrapper,
    // tx-scoped clones included, by construction — never by call-site
    // discipline. Noop cost when the host process registers no otel pipeline.
    this.db = traceQueryable(db);
  }

  /**
   * @internal Entity-event buffer — set by `dal.transaction` on the
   *  tx-scoped Repository. When present, `emitEntityEvent` appends drafts
   *  here instead of publishing: the tx drains them post-COMMIT through
   *  `dal.eventPort`, drops them on ROLLBACK — an event never precedes
   *  its durable write.
   */
  eventBuffer?: EntityEventDraft[];

  /**
   * Emit one entity-domain event for a row that was just written —
   * fire-and-forget (a failing port NEVER fails the write), gated by the
   * entity's `events` meta (`@Entity(..., {events:false|{except}})`).
   * Inside a `dal.transaction` the draft buffers on this repo and is
   * drained by the tx wrapper after COMMIT.
   */
  private emitEntityEvent(
    entity: EntityClass,
    meta: EntityPersistenceMeta,
    options: WriteOptions<any>,
    evt: {
      action: EntityWriteAction;
      uuid: string;
      version?: bigint;
      before: Record<string, unknown> | null;
      after: Record<string, unknown> | null;
      delta: Record<string, { old: unknown; new: unknown }> | null;
      entities?: EntityEventDraft["entities"];
    },
  ): void {
    if (!entityEventsEnabled(meta.events, evt.action)) return;
    // Audit-trail INSERTs are internal bookkeeping, not domain writes —
    // without this gate every audited write would emit a shadow event.
    if (meta.isAuditTrailEntity) return;
    if (!this.eventBuffer && !options.events) return;
    const actor = (options as AuditableWriteOptions).actor ?? options.eventActor ?? "system";
    const draft: EntityEventDraft = {
      event: {
        schema: 3,
        entity: entityApiName(entity),
        action: evt.action,
        uuid: evt.uuid,
        version: evt.version,
        emitted_by: actor,
        emitted_at: new Date().toISOString(),
      },
      entity_diff: {
        before: evt.before ? eventSafeRecord(evt.before) : null,
        after: evt.after ? eventSafeRecord(evt.after) : null,
        delta: evt.delta,
      },
      ...(evt.entities ? { entities: evt.entities } : {}),
    };
    if (this.eventBuffer) {
      this.eventBuffer.push(draft);
      return;
    }
    void options.events!.emit(draft).catch((err) =>
      (options.logger ?? noopLogger).error("[DAL Entity Event Error]", err),
    );
  }

  /**
   * Emit THIN per-item events for a bulk op — TEMP-TABLE bulk paths have
   * no RETURNING/oldRecord by contract, so `before`/`after`/`delta` are
   * null; every resolvable `uuid` in the match/row set gets its own event
   * so per-uuid trigger bindings keep working inside a bulk. The grouped
   * op rides `entities` on every member event: `batch` correlates them,
   * `uuids` carries the op's full outcome — each thin event is
   * self-contained. Items without a `uuid` value emit nothing.
   */
  private emitBulkEntityEvents(
    entity: EntityClass,
    meta: EntityPersistenceMeta,
    options: WriteOptions<any>,
    action: EntityWriteAction,
    items: Array<Record<string, unknown>>,
    affected: number,
  ): void {
    if (affected === 0) return;
    if (!entityEventsEnabled(meta.events, action)) return;
    if (!this.eventBuffer && !options.events) return;
    const uuids = items
      .map((item) => item["uuid"])
      .filter((u): u is string => typeof u === "string" && u.length > 0);
    if (uuids.length === 0) return;
    const entities = { batch: newUuidV7(), uuids };
    for (const uuid of uuids) {
      this.emitEntityEvent(entity, meta, options, {
        action,
        uuid,
        before: null,
        after: null,
        delta: null,
        entities,
      });
    }
  }

  /**
   * Opens a dedicated-client transaction for a bulk operation and applies the
   * operation time budget. Budget is enforced twice: `SET LOCAL
   * statement_timeout` bounds each statement (PG-side kill → 57014), and the
   * returned deadline is checked between statements so the whole op cannot
   * outlive the budget even across many fast statements.
   */
  private async bulkBegin(options: { timeoutMs?: number } | undefined): Promise<{ client: PoolClient; deadline: number | null; owned: boolean }> {
    const client = await this.getClient();
    // `owned` = this bulk op opened its own transaction. On a tx-bound
    // repo (dal.transaction) the caller's BEGIN/COMMIT owns the boundary —
    // a nested BEGIN here would warn-no-op and a COMMIT would commit the
    // caller's work early, so both are skipped.
    const owned = this.poolBound();
    if (owned) {
      await client.query("BEGIN");
    }
    const budget = options?.timeoutMs ?? this.bulkTimeoutMs;
    let deadline: number | null = null;
    if (budget !== undefined && budget !== null && budget > 0) {
      await client.query(`SET LOCAL statement_timeout TO ${budget}`);
      deadline = Date.now() + budget;
    }
    return { client, deadline, owned };
  }

  /** Throws when the bulk operation has outlived its wall-clock budget. */
  private assertBulkAlive(deadline: number | null, op: string): void {
    if (deadline !== null && Date.now() >= deadline) {
      throw new BulkTimeoutError(`${op}: exceeded bulk operation timeout — transaction rolled back`);
    }
  }

  /**
   * Oblivion primitive (piece 9 ratified — the platform provides the
   * batch-destroy primitive, target-set-agnostic; the DOMAIN op resolves
   * the chain and owns the transaction boundary). For every target row:
   * destroys the per-record key (indiscriminate per-row shredding — the key
   * dying evaporates every secured value of the row together) and stamps
   * anonymized_at with the concurrency-coherent version bump. Executes on
   * this repository's own channel — inside `dal.transaction` the tx-scoped
   * repo makes destruction+stamping+audit atomic by construction.
   *
   * Rows whose key never existed (no secured writes yet) are legitimate
   * no-ops — the UPDATE simply matches nothing. Soft-deleted rows are
   * targets like any other: the trash is not oblivion.
   */
  async obliviateRows(
    targets: Array<{ entityClass: EntityClass; uuid: string }>,
    options: { actor: string },
  ): Promise<void> {
    for (const t of targets) {
      const meta = getEntityPersistenceMeta(t.entityClass);
      const qualified = getQualifiedTableName(t.entityClass);
      // 1. key destruction — indiscriminate per-row shredding: the per-record
      //    key dying evaporates every secured value of the row together, by
      //    construction. Rows whose key never existed (no secured writes yet)
      //    are legitimate no-ops.
      await this.db.query(
        `UPDATE ${quoteIdent(meta.tableSchema)}."crypto_keys" SET wrapped_dek = NULL, destroyed_at = now() WHERE subject_id = $1 AND destroyed_at IS NULL`,
        [t.uuid],
      );
      // 2. anonymized_at stamping with the concurrency-coherent version bump —
      //    on every chain row, satellites included: the shield-x rendering
      //    rule reads the row being rendered.
      await this.db.query(
        `UPDATE ${qualified} SET anonymized_at = now(), updated_at = now(), version = version + 1 WHERE uuid = $1`,
        [t.uuid],
      );
      // 3. entity event — the propagation contract is the ordinary write one:
      //    other instances refresh the row, the seam absorbs the shredded
      //    values into absence, the RAM index drops it by itself. No diff is
      //    carried — shredded rows are never diffed (and never need to be:
      //    subscribers re-read). Inside dal.transaction the draft buffers and
      //    drains post-COMMIT, so the event never precedes its durable write.
      this.emitEntityEvent(t.entityClass, meta, { actor: options.actor } as never, {
        action: "update",
        uuid: t.uuid,
        before: null,
        after: null,
        delta: null,
      });
    }
  }

  /**
   * FLE read-path ports (piece 5) — the entity-service decrypt edge resolves
   * per-subject DEKs through the same custody port the write path uses, on
   * the plain pool read channel (reads need no tx). Internal surface for
   * dal-pg entity-service; undefined when no custody is configured.
   */
  fleDecryptPorts():
    | { custody: import("../crypto/field-key-custody.js").FieldKeyCustodyPort; execute: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }> }
    | undefined {
    if (!this.fleCustody) return undefined;
    const custody = this.fleCustody;
    return {
      custody,
      execute: (sql: string, params: unknown[]) => this.db.query(sql, params) as Promise<{ rows: unknown[] }>,
    };
  }

  /** Rollback for bulk transactions — release stays in the caller's finally. */
  private async bulkAbort(client: PoolClient): Promise<void> {
    await client.query("ROLLBACK").catch(() => {});
  }

  // ─── Finders ───────────────────────────────────────────────────────────────

  /**
   * @deprecated Internal/FK-driven use only. API paths must identify rows by
   * uuid — the INT8 `id` exists for FK/JOIN performance, never for callers.
   */
  async findById<TEntity extends object, TResult = TEntity>(
    entity: EntityClass,
    id: bigint | string,
    options?: FindByIdOptions
  ): Promise<TResult | null> {
    const throwIfNotFound = options?.throwIfNotFound ?? true;
    const meta = getEntityPersistenceMeta(entity);
    const pk = findPkColumn(meta);
    if (!pk) throw new Error(`Entity ${meta.entityClassName} has no @Key() column`);

    const q = buildSelectQuery({
      entity,
      filters: [Filter.fieldValue(field(entity, pk.propertyKey as any), "=", id)],
      deletedRecords: options?.deletedRecords,
    });

    const r = await this.db.query(q.text, q.values);
    const rows = hydrateEntityRows(meta, (r.rows ?? []) as Array<Record<string, unknown>>) as TResult[];

    if (!throwIfNotFound) return rows[0] ?? null;
    if (rows.length === 0) throw new NotFoundError(`No ${meta.tableName} found with id ${id}`);
    if (rows.length > 1) throw new MultipleRowsError(`Expected exactly 1 row, got ${rows.length} for ${meta.tableName} with id ${id}`);
    return rows[0];
  }

  async findByUUID<TEntity extends object, TResult = TEntity>(
    entity: EntityClass,
    uuid: string,
    options?: FindByUUIDOptions
  ): Promise<TResult | null> {
    const throwIfNotFound = options?.throwIfNotFound ?? true;
    if (!isUuidV7(uuid)) {
      throw new ValidationError(
        `findByUUID on ${getEntityPersistenceMeta(entity).entityClassName}: expected a uuid v7 value, got ${uuid}`,
      );
    }
    const meta = getEntityPersistenceMeta(entity);
    const uuidCol = Object.values(meta.columns).find((c) => c.sqlName === "uuid");
    if (!uuidCol) throw new Error(`Entity ${meta.entityClassName} has no uuid column`);

    const q = buildSelectQuery({
      entity,
      filters: [Filter.fieldValue(field(entity, uuidCol.propertyKey as any), "=", uuid)],
      deletedRecords: options?.deletedRecords,
    });

    const r = await this.db.query(q.text, q.values);
    const rows = hydrateEntityRows(meta, (r.rows ?? []) as Array<Record<string, unknown>>) as TResult[];

    if (!throwIfNotFound) return rows[0] ?? null;
    if (rows.length === 0) throw new NotFoundError(`No ${meta.tableName} found with uuid ${uuid}`);
    if (rows.length > 1) throw new MultipleRowsError(`Expected exactly 1 row, got ${rows.length} for ${meta.tableName} with uuid ${uuid}`);
    return rows[0];
  }

  async find<TEntity extends object, TResult = TEntity>(
    entity: EntityClass,
    fields?: FieldProjector[] | null,
    options?: FindOptions
  ): Promise<TResult | null> {
    const throwIfNotFound = options?.throwIfNotFound ?? true;
    const meta = getEntityPersistenceMeta(entity);

    const q = buildSelectQuery({
      entity,
      fields: fields ?? undefined,
      joins: options?.joins,
      filters: options?.filters,
      sorting: options?.sorting,
      deletedRecords: options?.deletedRecords,
      tableName: options?.tableName,
      groupBy: options?.groupBy,
      having: options?.having,
      limit: 1,
    });
    const r = await this.db.query(q.text, q.values);
    const rows = hydrateEntityRows(meta, (r.rows ?? []) as Array<Record<string, unknown>>) as TResult[];

    if (rows.length === 0) {
      if (throwIfNotFound) throw new NotFoundError(`No ${meta.tableName} found matching filters`);
      return null;
    }
    return rows[0];
  }

  /**
   * `exists` — boolean existence probe: `SELECT EXISTS(SELECT 1 …)`. Honors
   * the same `FindOptions` doors that shape a read (`filters`, `joins`,
   * `deletedRecords`, `tableName`, `groupBy`/`having`); sorting/projection
   * are meaningless on a boolean and ignored. Short-circuits at the first
   * matching row — strictly cheaper than `COUNT(*)` or fetching a row to
   * truthiness-check it.
   */
  async exists<TEntity extends object>(
    entity: EntityClass,
    options?: FindOptions
  ): Promise<boolean> {
    const q = buildSelectQuery({
      entity,
      joins: options?.joins,
      filters: options?.filters,
      deletedRecords: options?.deletedRecords,
      tableName: options?.tableName,
      groupBy: options?.groupBy,
      having: options?.having,
      exists: true,
    });
    const r = await this.db.query(q.text, q.values);
    return (r.rows?.[0] as Record<string, unknown> | undefined)?.exists === true;
  }

  async findAll<TEntity extends object, TResult = TEntity>(
    entity: EntityClass,
    fields?: FieldProjector[] | null,
    options?: FindOptions
  ): Promise<TResult[] | AsyncIterable<TResult>> {
    const meta = getEntityPersistenceMeta(entity);

    if (options?.stream) {
      const q = buildSelectQuery({
        entity,
        fields: fields ?? undefined,
        joins: options.joins,
        filters: options.filters,
        sorting: options.sorting,
        deletedRecords: options.deletedRecords,
        tableName: options.tableName,
        groupBy: options.groupBy,
        having: options.having,
      });
      const rawStream = createStream<Record<string, unknown>>(this.db, q.text, q.values);
      // stream rows hydrate through the same canonical funnel as every other
      // path — entity shape is wired by construction, cursor-paced.
      return (async function* (): AsyncIterable<TResult> {
        for await (const row of rawStream) yield hydrateEntityRow(meta, row) as TResult;
      })();
    }

    const q = buildSelectQuery({
      entity,
      fields: fields ?? undefined,
      joins: options?.joins,
      filters: options?.filters,
      sorting: options?.sorting,
      deletedRecords: options?.deletedRecords,
      tableName: options?.tableName,
      groupBy: options?.groupBy,
      having: options?.having,
    });
    const r = await this.db.query(q.text, q.values);
    return hydrateEntityRows(meta, (r.rows ?? []) as Array<Record<string, unknown>>) as TResult[];
  }

  /**
   * pgvector nearest-neighbour search — the DAL-native replacement for raw
   * `<=>`-style similarity queries.
   *
   * Emits `ORDER BY <vectorField> <op> $n::vector LIMIT <topK>` with the
   * query vector always bound as a parameter (required for HNSW/ivfflat
   * index usage — never interpolated). Entity-generic: schema, tableName
   * override, filters, projections and soft-delete scoping behave exactly
   * like `findAll`.
   *
   * The result carries a `similarity` score column when `distance` is the
   * default `"<=>"` (cosine — `1 - distance`, higher = closer). For other
   * operators the projected column is `distance` (raw distance, lower =
   * closer).
   */
  async vectorSearch<TEntity extends object, TResult = TEntity>(
    entity: EntityClass,
    vectorField: FieldRef<TEntity, keyof TEntity & string>,
    queryVector: number[] | string,
    options?: VectorSearchOptions<TEntity>,
  ): Promise<Array<TResult & { similarity?: number; distance?: number }>> {
    const meta = getEntityPersistenceMeta(entity);
    const topK = options?.topK ?? 10;
    if (topK <= 0) throw new ValidationError("vectorSearch: topK must be a positive integer");
    const op = options?.distance ?? "<=>";
    const scoreAlias = options?.scoreAlias ?? (op === "<=>" ? "similarity" : "distance");
    const vectorLiteral = Array.isArray(queryVector) ? `[${queryVector.join(",")}]` : queryVector;

    const hybrid = Boolean(
      options?.lexical || options?.keywordBoost?.terms?.length || options?.scoreAdjust
    );
    if (hybrid) {
      if (options?.joins?.length) {
        throw new ValidationError("vectorSearch: hybrid channels do not support joins");
      }
      const q = buildVectorSearchQuery({
        entity,
        field: vectorField,
        op,
        vectorLiteral,
        topK,
        oversample: options?.oversample,
        filters: options?.filters,
        fields: options?.fields ?? undefined,
        deletedRecords: options?.deletedRecords,
        tableName: options?.tableName,
        lexical: options?.lexical,
        keywordBoost: options?.keywordBoost,
        scoreAdjust: options?.scoreAdjust,
      });
      const r = await this.db.query(q.text, q.values);
      return hydrateEntityRows(meta, (r.rows ?? []) as Array<Record<string, unknown>>) as Array<TResult & { similarity?: number; distance?: number }>;
    }

    const q = buildSelectQuery({
      entity,
      fields: options?.fields ?? undefined,
      joins: options?.joins,
      filters: options?.filters,
      deletedRecords: options?.deletedRecords,
      tableName: options?.tableName,
      vectorOrder: {
        field: vectorField,
        op,
        vectorLiteral,
        scoreAlias,
      },
      limit: topK,
    });
    const r = await this.db.query(q.text, q.values);
    return hydrateEntityRows(meta, (r.rows ?? []) as Array<Record<string, unknown>>) as Array<TResult & { similarity?: number; distance?: number }>;
  }

  async findByPage<TEntity extends object, TResult = TEntity>(
    entity: EntityClass,
    page: number,
    recordsPerPage: number,
    fields?: FieldProjector[] | null,
    options?: FindOptions
  ): Promise<PaginatedEntity<TResult>> {
    const meta = getEntityPersistenceMeta(entity);
    if (page <= 0) throw new ValidationError("Cannot query with page number lower than 1");
    if (recordsPerPage <= 0) throw new ValidationError("Cannot query with records per page lower than 1");

    const limit = recordsPerPage;
    const offset = recordsPerPage * (page - 1);

    const q = buildSelectQuery({
      entity,
      fields: fields ?? undefined,
      joins: options?.joins,
      filters: options?.filters,
      sorting: options?.sorting,
      deletedRecords: options?.deletedRecords,
      tableName: options?.tableName,
      groupBy: options?.groupBy,
      having: options?.having,
      limit,
      offset,
      includeTotalRecordsWindow: true,
    });
    const r = await this.db.query(q.text, q.values);

    const rows = hydrateEntityRows(meta, (r.rows ?? []) as Array<Record<string, unknown>>) as Array<TResult & { _total_records?: bigint | null }>;
    const total_records = rows[0]?._total_records ?? 0n;

    const entities = rows.map((x) => {
      const { _total_records, ...rest } = x as any;
      return rest as TResult;
    });

    return { entities, total_records };
  }

  async count(entity: EntityClass, options?: { tableName?: string }): Promise<bigint> {
    const table = options?.tableName
      ? qualifiedTableRef(getEntityPersistenceMeta(entity).tableSchema, options.tableName)
      : getQualifiedTableName(entity);
    const r = await this.db.query<{ n: bigint }>(`SELECT COUNT(*) AS n FROM ${table}`, []);
    return r.rows?.[0]?.n ?? 0n;
  }

  /**
   * sequenceAllocate — the ONE counter claim primitive. INTERNAL ENGINE:
   * services call it inside their own `dal.transaction` — it has no route,
   * no RPC, no remote surface. The claim is a single atomic statement:
   *
   *   - the row's own UPDATE takes the row lock — concurrent claimers
   *     serialize on commit order, never interleave ranges (no doubles);
   *   - it lives in the consumer tx, so a ROLLBACK returns the range —
   *     no holes either (unlike PG `nextval`, which can never roll back);
   *   - INSERT..ON CONFLICT covers the first claim of a
   *     (period, partition) atomically — no create-if-missing race.
   *
   * `counter` is NEXT-TO-EMIT: emitting `count` codes with `step` consumes
   * `[counter, counter + (count-1)·step]` and stores `counter + count·step`.
   * RETURNING `first`/`last` is uniform across the INSERT and UPDATE
   * branches. `start` is only used when the counter row is created.
   *
   * SQL moves integers only — the code STRING never touches the database;
   * interpolation lives in `core/sequence.ts` (`renderSequenceRange`).
   */
  async sequenceAllocate(spec: {
    sequence_uuid: string;
    period_key: string;
    partition_key: string;
    count: number;
    step: bigint;
    start: bigint;
    actor: string;
  }): Promise<{ first: bigint; last: bigint }> {
    return this.sequenceAllocateOn(this.db, spec);
  }

  /** The claim primitive bound to an explicit queryable — the seq-bound
   *  resolver calls it on the caller's tx (lazy mini-tx, bulk `client`,
   *  or the inherited tx connection) so counter claim + entity write are
   *  ONE atomic unit. INTERNAL — never routed. */
  private async sequenceAllocateOn(q: Queryable, spec: {
    sequence_uuid: string;
    period_key: string;
    partition_key: string;
    count: number;
    step: bigint;
    start: bigint;
    actor: string;
  }): Promise<{ first: bigint; last: bigint }> {
    if (!Number.isInteger(spec.count) || spec.count < 1) {
      throw new ValidationError(`sequenceAllocate: count must be a positive integer, got ${spec.count}`);
    }
    if (spec.step === 0n) {
      throw new ValidationError("sequenceAllocate: step must be non-zero");
    }
    const table = getQualifiedTableName(SequenceCounterEntity);
    const r = await q.query<{ first: bigint; last: bigint }>(
      `INSERT INTO ${table}
         (uuid, sequence_uuid, period_key, partition_key, counter,
          last_alloc_at, last_alloc_by, last_alloc_count,
          created_at, created_by, updated_at, updated_by, version)
       VALUES (uuidv7(), $1, $2, $3, $4::bigint + $5::bigint * $6::bigint,
               now(), $7, $5::bigint, now(), $8, now(), $8, 1)
       ON CONFLICT (sequence_uuid, period_key, partition_key) DO UPDATE
         SET counter = ${table}.counter + $5::bigint * $6::bigint,
             last_alloc_at = now(),
             last_alloc_by = $7,
             last_alloc_count = $5::bigint,
             updated_at = now(),
             updated_by = $8,
             version = ${table}.version + 1
       RETURNING counter - $5::bigint * $6::bigint AS first,
                 counter - $6::bigint AS last`,
      [
        spec.sequence_uuid,
        spec.period_key,
        spec.partition_key,
        spec.start,
        spec.count,
        spec.step,
        spec.actor,
        spec.actor,
      ],
    );
    const row = r.rows[0];
    if (!row) throw new ValidationError("sequenceAllocate: claim returned no row — identity constraint unreachable");
    return { first: row.first, last: row.last };
  }

  /** Governed counter SET — writes an EXPLICIT next-to-emit value into
   *  `sequence_counters`: the operator's re-seed after legacy imports or
   *  drift. Never allocates, never emits a rendered value. A single
   *  UPSERT is atomic on its own — on a tx-bound repo it joins the
   *  caller's transaction like every other repo op. `actor` is required:
   *  SET exists only behind the governed `sequence.set` RPC which always
   *  has an authenticated operator. */
  async sequenceSet(spec: {
    seq: { uuid: string };
    next: bigint;
    sez?: string | null;
    sez2?: string | null;
    sez3?: string | null;
    at?: Date;
    actor: string;
  }): Promise<{ counter_uuid: string; period_key: string; partition_key: string; counter: bigint }> {
    if (typeof spec.next !== "bigint") {
      throw new ValidationError("sequenceSet: next must be a bigint");
    }
    const q = this.db as Queryable;
    const s = await this.loadSequence(q, spec.seq);
    const parts = validateSequencePartitions(s.pattern, {
      ...(spec.sez !== undefined ? { sez: spec.sez } : {}),
      ...(spec.sez2 !== undefined ? { sez2: spec.sez2 } : {}),
      ...(spec.sez3 !== undefined ? { sez3: spec.sez3 } : {}),
    } as SequencePartitions);
    const partition_key = sequencePartitionKey(s.pattern, parts);
    const period_key = derivePeriodKey(s.pattern.period_kind, spec.at ?? new Date(), s.tz ?? undefined);
    const table = getQualifiedTableName(SequenceCounterEntity);
    const r = await q.query<{ uuid: string; counter: bigint }>(
      `INSERT INTO ${table}
         (uuid, sequence_uuid, period_key, partition_key, counter,
          last_alloc_at, last_alloc_by, last_alloc_count,
          created_at, created_by, updated_at, updated_by, version)
       VALUES (uuidv7(), $1, $2, $3, $4::bigint, NULL, NULL, NULL,
               now(), $5, now(), $5, 1)
       ON CONFLICT (sequence_uuid, period_key, partition_key) DO UPDATE
         SET counter = $4::bigint,
             updated_at = now(),
             updated_by = $6,
             version = ${table}.version + 1
       RETURNING uuid, counter`,
      [s.uuid, period_key, partition_key, spec.next, spec.actor, spec.actor],
    );
    const row = r.rows[0];
    if (!row) throw new ValidationError("sequenceSet: upsert returned no row — identity constraint unreachable");
    return { counter_uuid: row.uuid, period_key, partition_key, counter: row.counter };
  }

  /** The reviver — phase A creates the successor of every expired
   *  reviving row (`expire_at <= now`, no successor yet — idempotent
   *  re-fires), chaining until the CURRENT generation owns now (a late
   *  job catches the chain up, one real period at a time — never
   *  fabricates history); phase B physically retires rows whose
   *  `switch_at` passed (soft-delete — history stays queryable).
   *
   *  Successor construction, atomic with its INSERT:
   *    - `revive_slot`'s value advances via `derivePeriodLabel`
   *      (parse-and-preserve: "2026"→"2027", "26"→"27", "2026-Q1"→"2026-Q2");
   *    - `name` = base (trailing `#…` stripped) + `#` + the new slot
   *      values — `MySeq` → `MySeq#27` → `MySeq#28`;
   *    - `expire_at` = next calendar boundary after the predecessor's
   *      (chained calendar — a late fire never compresses periods);
   *    - `switch_at` = new expire + grace (grace absent → expire);
   *    - `default_from` = the predecessor's expire boundary — the
   *      `at`-axis seam series resolution serves;
   *    - `binding_key`/`pattern`/`step`/`start`/`tz`/revive config carry
   *      over — the series and the cadence outlive the row;
   *    - `revived_from`/`revived_at`/`revived_by` = who/what/when.
   *  `only_uuid` scopes the run to one row (the governed revive RPC);
   *  phase B always sweeps the whole table — a switched row retires on
   *  schedule regardless of what the caller asked about. */
  async sequenceRevive(spec: {
    actor: string;
    now?: Date;
    only_uuid?: string;
  }): Promise<{
    revived: Array<{ from_uuid: string; to_uuid: string; name: string }>;
    switched: string[];
  }> {
    const q = this.db as Queryable;
    const now = spec.now ?? new Date();
    const table = getQualifiedTableName(SequenceEntity);
    const revived: Array<{ from_uuid: string; to_uuid: string; name: string }> = [];
    // Phase A — loop until no due row lacks a successor: each pass
    // advances the chain one real period, so a long-slept job lands on
    // the generation that owns `now` (skipped periods are real rows —
    // documents dated into them resolve correctly).
    for (;;) {
      const due = await q.query<{
        uuid: string; name: string; tz: string | null; pattern: string;
        sez: string | null; sez2: string | null; sez3: string | null;
        revive_every: string; revive_grace: string | null; revive_slot: string;
        expire_at: Date; binding_key: string | null;
      }>(
        `SELECT s."uuid", s."name", s."tz", s."pattern", s."sez", s."sez2", s."sez3",
                s."revive_every", s."revive_grace", s."revive_slot",
                s."expire_at", s."binding_key"
           FROM ${table} s
          WHERE s."revive_every" IS NOT NULL AND s."deleted_at" IS NULL
            AND s."expire_at" IS NOT NULL AND s."expire_at" <= ${spec.now !== undefined ? "$1" : "clock_timestamp()"}
            ${spec.only_uuid ? `AND s."uuid" = ${spec.now !== undefined ? "$2" : "$1"}` : ""}
            AND NOT EXISTS (
              SELECT 1 FROM ${table} n WHERE n."revived_from" = s."uuid"
            )
          ORDER BY s."expire_at"
          LIMIT 1
          FOR UPDATE OF s`,
        spec.now !== undefined
          ? (spec.only_uuid ? [now, spec.only_uuid] : [now])
          : (spec.only_uuid ? [spec.only_uuid] : []),
      );
      const prev = due.rows[0];
      if (!prev) break;
      const slot = prev.revive_slot as "sez" | "sez2" | "sez3";
      // The sez advance interval — the authored cadence, or the pattern's
      // own grain under an `'at'` pin. `FOR UPDATE` above serializes this
      // read against concurrent in-tempo edits of the predecessor row.
      const adv = reviveAdvanceSpec(prev.revive_every, parseSequencePattern(prev.pattern).period_kind);
      if (!adv) {
        throw new ValidationError(
          `sequenceRevive: predecessor ${prev.uuid} revive spec "${prev.revive_every}" cannot advance — stored contract broken`,
        );
      }
      const nextSlotValue = derivePeriodLabel(prev[slot] as string, `${adv.count} ${adv.unit}`);
      const nextSez = { sez: prev.sez, sez2: prev.sez2, sez3: prev.sez3, [slot]: nextSlotValue };
      const tz = prev.tz ?? "UTC";
      // Explicit-instant literals never propagate: an 'at' pin fires once —
      // the successor inherits NULL axes and lives as the permanent final
      // generation; an 'until' grace pin likewise resolves to immediate
      // switch at the successor's own expire.
      const pinned = parseReviveSpec(prev.revive_every)?.kind === "at";
      const graceLiteral = prev.revive_grace && parseGraceSpec(prev.revive_grace)?.kind === "at";
      const succ_every = pinned ? null : prev.revive_every;
      const succ_grace = pinned || graceLiteral ? null : prev.revive_grace;
      const expire_at = pinned ? null : reviveExpireAt(prev.expire_at, prev.revive_every, tz);
      const switch_at = !succ_every || !succ_grace ? expire_at : reviveAddInterval(expire_at as Date, succ_grace, tz);
      const baseName = prev.name.replace(/#[^#]*$/, "");
      const label = [nextSez.sez, nextSez.sez2, nextSez.sez3].filter((v) => v !== null).join("-");
      const name = `${baseName}#${label}`.slice(0, 100);
      const ins = await q.query<{ uuid: string }>(
        `INSERT INTO ${table}
           ("uuid","name","pattern","step","start","tz","sez","sez2","sez3",
            "binding_key","revive_every","revive_grace","revive_slot",
            "expire_at","switch_at","default_from",
            "revived_from","revived_at","revived_by",
            "created_at","created_by","updated_at","updated_by","version")
         SELECT uuidv7(), $1, "pattern", "step", "start", "tz", $2, $3, $4,
                "binding_key", $13, $14, "revive_slot",
                $5, $6, $7, $8, $9, $10,
                clock_timestamp(), $11, clock_timestamp(), $11, 1
           FROM ${table} WHERE "uuid" = $12
         RETURNING "uuid"`,
        [
          name, nextSez.sez, nextSez.sez2, nextSez.sez3,
          expire_at, switch_at, prev.expire_at,
          prev.uuid, now, spec.actor, spec.actor, prev.uuid,
          succ_every, succ_grace,
        ],
      );
      const to_uuid = ins.rows[0]?.uuid;
      if (!to_uuid) throw new ValidationError(`sequenceRevive: predecessor ${prev.uuid} vanished mid-run`);
      revived.push({ from_uuid: prev.uuid, to_uuid, name });
    }
    // Phase B — physical retirement: switch_at passed → soft-delete.
    const switched = await q.query<{ uuid: string }>(
      `UPDATE ${table} SET "deleted_at" = $1, "deleted_by" = $2
        WHERE "switch_at" IS NOT NULL AND "switch_at" <= $1
          AND "deleted_at" IS NULL
        RETURNING "uuid"`,
      [now, spec.actor],
    );
    return { revived, switched: switched.rows.map((r) => r.uuid) };
  }

  /** Guarded revive-axis edit — the ATOMIC in-tempo contract. The row is
   *  locked `FOR UPDATE` first — symmetric serialization with the sweep's
   *  own `FOR UPDATE` due-set read: whoever takes the lock first wins, and
   *  the loser re-evaluates post-commit (the clone's re-read sees the moved
   *  `expire_at` and drops the row; our re-read sees the successor). With
   *  the lock held for the whole tx, code-side checks are atomic — no
   *  check-then-write window:
   *
   *   - expire axis (`every` present): editable only while the row is
   *     still in tempo — `expire_at > now` AND no successor exists
   *     (`revived_from`). Once cloned, the moment is history.
   *   - switch axis (`grace` present): editable only while
   *     `switch_at > now` — the grace window is exactly what this edits.
   *
   *  `every → NULL` is "revive off": clears `expire_at`/`switch_at`/
   *  `revive_slot` — the row becomes the permanent final generation.
   *  The optimistic-lock `version` is enforced HERE (the generic update
   *  may be skipped on axes-only bodies) and bumped only when
   *  `bumpVersion` — mixed bodies leave the single bump to `update()`.
   *  Throws `OptimisticLockError` on stale version, `sequence_revive_closed`
   *  when the guard refuses. Caller MUST run inside a transaction. */
  async sequenceReviveAxesUpdate(spec: {
    uuid: string;
    version: bigint;
    /** `undefined` → axis untouched; `null` → revive off. */
    every?: string | null;
    /** `undefined` → axis untouched; `null` → immediate switch at expire. */
    grace?: string | null;
    expire_at: Date | null;
    switch_at: Date | null;
    /** Axes-only writes bump the version themselves. */
    bumpVersion: boolean;
    actor: string;
  }): Promise<void> {
    const table = getQualifiedTableName(SequenceEntity);
    const db = this.db as Queryable;
    const everyEdit = spec.every !== undefined;
    const graceEdit = spec.grace !== undefined;

    // 1. Take the row lock — serializes against the sweep's due-set lock.
    const cur = await db.query<{
      version: string; expire_at: Date | null; switch_at: Date | null; has_successor: boolean;
    }>(
      `SELECT s."version"::text AS version, s."expire_at", s."switch_at",
              EXISTS(
                SELECT 1 FROM ${table} n WHERE n."revived_from" = s."uuid"
              ) AS has_successor
         FROM ${table} s
        WHERE s."uuid" = $1 AND s."deleted_at" IS NULL
        FOR UPDATE`,
      [spec.uuid],
    );
    const row = cur.rows[0];
    if (!row) {
      throw new NotFoundError(
        `SequenceEntity: row ${spec.uuid} vanished (deleted) between read and revive-axis update`,
      );
    }
    if (BigInt(row.version) !== BigInt(spec.version)) {
      throw new OptimisticLockError(
        `SequenceEntity: optimistic concurrency violation — expected version ${spec.version}, row is at version ${row.version}`,
      );
    }

    // 2. In-tempo guards — evaluated under the held lock.
    const closed = (axis: string): never => {
      const err = new ValidationError(
        `sequence: revive axis closed — the persisted moment already passed or a successor exists; the edit is out of tempo`,
      ) as ValidationError & { issues?: unknown[] };
      err.issues = [{
        path: axis,
        code: "schema_mismatch",
        message: "app.common.validation.sequence_revive_closed",
      }];
      throw err;
    };
    const now = Date.now();
    if (
      everyEdit &&
      !(row.expire_at !== null && row.expire_at.getTime() > now && !row.has_successor)
    ) {
      closed("revive_every");
    }
    if (graceEdit && !(row.switch_at !== null && row.switch_at.getTime() > now)) {
      closed("revive_grace");
    }

    // 3. The write — the lock makes the checked state still current.
    await db.query(
      `UPDATE ${table} SET
         "revive_every" = CASE WHEN $2 THEN $3 ELSE "revive_every" END,
         "revive_slot"  = CASE WHEN $2 AND $3 IS NULL THEN NULL ELSE "revive_slot" END,
         "expire_at"    = CASE WHEN $2 THEN $4 ELSE "expire_at" END,
         "revive_grace" = CASE WHEN $5 THEN $6 ELSE "revive_grace" END,
         "switch_at"    = CASE WHEN $2 OR $5 THEN $7 ELSE "switch_at" END,
         "updated_at"   = clock_timestamp(),
         "updated_by"   = $8,
         "version"      = "version" + $9::int
       WHERE "uuid" = $1`,
      [
        spec.uuid, everyEdit, spec.every ?? null, spec.expire_at,
        graceEdit, spec.grace ?? null, spec.switch_at, spec.actor,
        spec.bumpVersion ? 1 : 0,
      ],
    );
  }

  /** Read-only column-usage analysis for a sequence pattern — the
   *  operator's pre-check before `sequenceSet` (or a fresh bind): scans a
   *  physical text column inside the module's own schema with a
   *  pattern-exact, fully-anchored regex (never a prefix LIKE — sibling
   *  sequences sharing a prefix never pollute each other's report).
   *  Target resolves from explicit `table`/`column`, else the bound NAME
   *  `<table>.<field>` carried by the row. Pure SELECTs — nothing is
   *  created or mutated. */
  async sequenceAnalyze(spec: {
    seq: { uuid: string };
    table?: string;
    column?: string;
    sez?: string | null;
    sez2?: string | null;
    sez3?: string | null;
    at?: Date;
  }): Promise<{
    table: string; column: string;
    in_use: bigint;
    max_value: bigint | null;
    suggested_start: bigint;
    next_proposed: string | null;
    next_in_use: boolean;
    conflicts_above: bigint | null;
    partitions: { partition_key: string; in_use: bigint; max_value: bigint | null }[];
    ambiguous: string[];
  }> {
    const q = this.db as Queryable;
    const s = await this.loadSequence(q, spec.seq);
    const pattern = s.pattern;

    // ── target column: explicit, else derived from the row's series
    //    identity (`binding_key`, with the legacy bound-name fallback)
    const IDENT = /^[a-z_][a-z0-9_]*$/;
    let table = spec.table;
    let column = spec.column;
    if (table === undefined && column === undefined) {
      // `binding_key` is the authoritative series identity — successors
      // keep it while `name` gains the `#<period>` display suffix. Legacy
      // rows predate the column, so the historical name shape remains the
      // fallback. Expr bindings carry `<table>.<field>@expr_<hash>`; the
      // scan target is the field part before the suffix.
      const series = (s.binding_key ?? s.name).split("@", 1)[0];
      const parts = series.split(".");
      if (parts.length === 2) { table = parts[0]; column = parts[1]; }
    }
    if (table === undefined || column === undefined) {
      throw new ValidationError(
        "sequenceAnalyze: table and column are required (the sequence name carries no derivable <table>.<field> binding)",
      );
    }
    if (!IDENT.test(table) || !IDENT.test(column)) {
      throw new ValidationError("sequenceAnalyze: table/column must be snake_case identifiers");
    }
    // Bound-table probe: the bound column is a business field — it may live
    // in ANY owned schema (module business tables on `public` when the
    // platform namespace is `system`), not just the domain primary. Probe the
    // whole domain; zero matches → missing, multiple → ambiguous.
    const domain = getSchemaDomain();
    const probeSchemas = domain ? [...domain.allowed] : ["public"];
    const colMeta = await q.query<{ table_schema: string; data_type: string }>(
      `SELECT table_schema, data_type FROM information_schema.columns
        WHERE table_schema = ANY($1) AND table_name = $2 AND column_name = $3`,
      [probeSchemas, table, column],
    );
    if (colMeta.rows.length === 0) {
      throw new ValidationError(`sequenceAnalyze: {${probeSchemas.join(",")}}.${table}.${column} does not exist`);
    }
    if (colMeta.rows.length > 1) {
      throw new ValidationError(
        `sequenceAnalyze: ${table}.${column} is ambiguous — exists in schemas [${colMeta.rows.map((r) => r.table_schema).join(", ")}]`,
      );
    }
    const schema = colMeta.rows[0]!.table_schema;
    if (colMeta.rows[0]!.data_type !== "character varying" && colMeta.rows[0]!.data_type !== "text") {
      throw new ValidationError(
        `sequenceAnalyze: ${schema}.${table}.${column} is ${colMeta.rows[0].data_type}, expected text/varchar`,
      );
    }
    const hasDeletedAt = (await q.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.columns
        WHERE table_schema = $1 AND table_name = $2 AND column_name = 'deleted_at'`,
      [schema, table],
    )).rows[0]!.n > 0;

    // ── pattern → anchored POSIX regex; counter + given sez slots are capture groups
    const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const DATE_W: Record<string, string> = { yyyy: "4", yy: "2", MM: "2", dd: "2", q: "1" };
    let seqIdx = 0;
    const sezIdx = new Map<string, number>();
    let groups = 0;
    const rx = "^" + pattern.segments.map((seg) => {
      if (seg.kind === "literal") return esc(seg.text);
      if (seg.kind === "counter") { seqIdx = ++groups; return `([0-9]{${seg.width > 0 ? `${seg.width},` : ""}})`; }
      if (seg.kind === "date") {
        // `{q}` renders `Q<digit>` (e.g. `Q4`) — a bare width would never match.
        return seg.token === "q" ? "Q[1-4]" : `[0-9]{${DATE_W[seg.token]}}`;
      }
      // time tokens all render zero-padded 2-digit (HH/hh/mm/ss)
      if (seg.kind === "time") return "[0-9]{2}";
      // sez: an explicit ctx value narrows to that partition, else a charset group
      const v = spec[seg.slot];
      if (v !== undefined && v !== null && v !== "") return esc(v);
      sezIdx.set(seg.slot, ++groups);
      return `([A-Za-z0-9][A-Za-z0-9_.\\-/]*)`;
    }).join("") + "$";

    // ── per-partition scan: GROUP BY the captured sez segments
    const qualified = `"${schema}"."${table}"`;
    const alive = hasDeletedAt ? ` AND t."deleted_at" IS NULL` : "";
    const slots = [...pattern.sez_slots];
    const scan = await q.query<{ m: string[] }>(
      `SELECT m FROM (
         SELECT (regexp_match(t."${column}", $1)) AS m
           FROM ${qualified} t WHERE t."${column}" ~ $1${alive}
       ) x`,
      [rx],
    );
    const groups2 = new Map<string, { partition_key: string; in_use: bigint; max_value: bigint | null }>();
    let in_use = 0n;
    let max_value: bigint | null = null;
    for (const r of scan.rows) {
      const m = r.m as string[];
      const n = BigInt(m[seqIdx - 1]);
      in_use += 1n;
      if (max_value === null || n > max_value) max_value = n;
      const key = slots.map((slot, i) => String(m[(sezIdx.get(slot) ?? 0) - 1] ?? "")).join("\x1f");
      const g = groups2.get(key) ?? { partition_key: key, in_use: 0n, max_value: null as bigint | null };
      g.in_use += 1n;
      if (g.max_value === null || n > g.max_value) g.max_value = n;
      groups2.set(key, g);
    }

    // ── counter context for the CURRENT period + default partition —
    //    meaningful only when the partition is fully determined: a
    //    partitioned pattern scanned without sez ctx gets per-partition
    //    stats in `partitions[]` and null counter-context fields.
    const fullyPartitioned = pattern.sez_slots.every(
      (slot) => spec[slot] !== undefined && spec[slot] !== null && spec[slot] !== "",
    );
    let next_proposed: string | null = null;
    let next_in_use = false;
    let conflicts_above: bigint | null = null;
    if (pattern.sez_slots.length === 0 || fullyPartitioned) {
      const parts = validateSequencePartitions(pattern, {
        ...(spec.sez !== undefined ? { sez: spec.sez } : {}),
        ...(spec.sez2 !== undefined ? { sez2: spec.sez2 } : {}),
        ...(spec.sez3 !== undefined ? { sez3: spec.sez3 } : {}),
      } as SequencePartitions);
      const partition_key = sequencePartitionKey(pattern, parts);
      const at = spec.at ?? new Date();
      const period_key = derivePeriodKey(pattern.period_kind, at, s.tz ?? undefined);
      const counterTable = getQualifiedTableName(SequenceCounterEntity);
      const crow = await q.query<{ counter: bigint }>(
        `SELECT counter FROM ${counterTable}
          WHERE sequence_uuid = $1 AND period_key = $2 AND partition_key = $3`,
        [s.uuid, period_key, partition_key],
      );
      const current = crow.rows[0] ? BigInt(crow.rows[0].counter) : s.start;
      next_proposed = renderSequenceValue(pattern, current, at, { tz: s.tz ?? undefined, partitions: parts });
      const [nextHit, conflicts] = await Promise.all([
        q.query<{ n: number }>(`SELECT 1 AS n FROM ${qualified} t WHERE t."${column}" = $1${alive} LIMIT 1`, [next_proposed]),
        q.query<{ n: bigint }>(
          `SELECT count(*)::bigint AS n FROM (
             SELECT (regexp_match(t."${column}", $1)) AS m
               FROM ${qualified} t WHERE t."${column}" ~ $1${alive}
           ) x WHERE (m)[${seqIdx}]::bigint >= $2`,
          [rx, current],
        ),
      ]);
      next_in_use = nextHit.rows.length > 0;
      conflicts_above = BigInt(conflicts.rows[0]!.n);
    }

    // ── ambiguity: OTHER registry sequences whose pattern also matches
    const seqTable = getQualifiedTableName(SequenceEntity);
    const others = await q.query<{ name: string; pattern: string }>(
      `SELECT name, pattern FROM ${seqTable} WHERE uuid <> $1 AND deleted_at IS NULL`,
      [s.uuid],
    );
    const ambiguous: string[] = [];
    for (const o of others.rows) {
      let opattern: SequencePattern;
      try {
        opattern = parseSequencePattern(o.pattern);
      } catch {
        continue; // a corrupt registry pattern can match nothing — skip
      }
      const orx = "^" + opattern.segments.map((seg) => {
        if (seg.kind === "literal") return esc(seg.text);
        if (seg.kind === "counter") return `[0-9]{${seg.width > 0 ? `${seg.width},` : ""}}`;
        if (seg.kind === "date") {
          return seg.token === "q" ? "Q[1-4]" : `[0-9]{${DATE_W[seg.token]}}`;
        }
        if (seg.kind === "time") return "[0-9]{2}";
        return `[A-Za-z0-9][A-Za-z0-9_.\\-/]*`;
      }).join("") + "$";
      const hit = await q.query(`SELECT 1 FROM ${qualified} t WHERE t."${column}" ~ $1${alive} LIMIT 1`, [orx]);
      if (hit.rows.length > 0) ambiguous.push(o.name);
    }

    return {
      table, column,
      in_use,
      max_value,
      suggested_start: (max_value ?? s.start - s.step) + s.step,
      next_proposed,
      next_in_use,
      conflicts_above,
      partitions: [...groups2.values()],
      ambiguous,
    };
  }

  // ─── seq-bound column resolution ──────────────────────────────────────
  // A column bound via @SequenceField never stores a raw literal through
  // the Repository: on write the value is either a sequence directive —
  // `{seq:uuid}` / `{seq:{uuid}}` / `{seq:{pattern,step,start}}` — or
  // omitted on create, which allocates the field's default sequence
  // (`<table>.<field>`). The counter claim and the entity write always
  // share ONE transaction: pool-bound calls run inside a lazy mini-tx,
  // a tx-bound repo joins the caller's transaction.

  /** Columns carrying a @SequenceField binding. */
  private seqBoundColumns(meta: EntityPersistenceMeta) {
    return Object.values(meta.columns).filter((c) => c.seqBound !== undefined);
  }

  /** Lazy atomicity wrapper for pool-bound seq work: opens a mini-tx on
   *  a dedicated client and runs `fn` against a client-bound repo. Events
   *  the inner repo emits buffer and drain AFTER COMMIT through the
   *  caller's events port — the same post-commit contract
   *  `dal.transaction` gives its txRepo. A tx-bound repo never reaches
   *  this wrapper — it resolves inline on the caller's connection. */
  /** Secured hard-uniqueness enforcement (piece 12.3 ratified) — runs
   *  inside the write transaction BEFORE the row lands: the advisory lock
   *  serializes writers cross-replica, the index answers the steady-state
   *  bulk, the delta-scan covers exactly what the index does not know.
   *  `this.db` here is the tx-bound client in the withSeqTx re-entry —
   *  the xact lock brackets exactly the critical section it serializes. */
  private async enforceSecuredUniqueness(
    entity: EntityClass,
    meta: EntityPersistenceMeta,
    secured: SecuredWriteValue[],
    excludeUuid?: string,
  ): Promise<void> {
    const uniqueWrites = secured.filter((s) => {
      const colMeta = meta.columns[s.sqlName];
      return colMeta?.fieldSecured === true && colMeta?.isUnique === true && colMeta?.securedHot === true;
    });
    if (uniqueWrites.length === 0) return;
    if (!this.fleCustody) {
      throw new FleCustodyNotConfiguredError(
        `secured uniqueness enforcement on ${meta.entityClassName} requires the custody port — writes fail closed, never skip the check`,
      );
    }
    const hotCols = Object.values(meta.columns)
      .filter((c) => c.fieldSecured === true && c.securedHot === true)
      .map((c) => ({
        propertyKey: c.propertyKey,
        sqlName: c.sqlName,
        pgType: c.pgType ?? c.inferredPgType,
      }));
    await assertSecuredUniqueValues({
      schema: meta.tableSchema,
      tableName: meta.tableName,
      entityApiName: entityApiName(entity),
      indexColumns: hotCols,
      checks: uniqueWrites.map((s) => ({
        propertyKey: s.propertyKey,
        sqlName: s.sqlName,
        pgType: meta.columns[s.sqlName]?.pgType ?? meta.columns[s.sqlName]?.inferredPgType,
        value: s.value,
        excludeUuid,
      })),
      deletable: Object.values(meta.columns).some((c) => c.deletableType === DeletableFieldType.DELETED_AT),
      custody: this.fleCustody,
      execute: (sql, params) => this.db.query(sql, params) as Promise<{ rows: unknown[] }>,
    });
  }

  private async withSeqTx<T>(
    options: WriteOptions<any>,
    fn: (r: Repository) => Promise<T>,
  ): Promise<T> {
    const client = await (this.db as Pool).connect();
    const txRepo = new Repository(client, REPO_INTERNAL, this.bulkTimeoutMs, this.fleCustody);
    txRepo.eventBuffer = [];
    try {
      await client.query("BEGIN");
      const out = await fn(txRepo);
      await client.query("COMMIT");
      const drafts = txRepo.eventBuffer ?? [];
      txRepo.eventBuffer = undefined;
      for (const d of drafts) {
        void options.events?.emit(d).catch((err) =>
          (options.logger ?? noopLogger).error("[DAL Entity Event Error]", err));
      }
      return out;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Is this repo pool-bound (needs the lazy mini-tx) or already
   *  transaction-bound (joins the caller tx inline)? The discriminator is
   *  `release` — a PoolClient has it, a Pool does not; BOTH have `connect`
   *  (PoolClient.connect throws once connected). */
  private poolBound(): boolean {
    return typeof (this.db as PoolClient).release !== "function";
  }

  /** Resolved sequence-row spec — what allocation needs after the row is
   *  read: identity + parsed pattern + bigint counters + row-owned sez
   *  defaults + the series columns. */
  private static readonly SEQ_SPEC_COLS =
    `"uuid","name","pattern","step","start","tz","sez","sez2","sez3","binding_key","default_from"`;

  /** Fetch a sequence row by uuid — null when absent/soft-deleted. */
  private async querySequence(
    q: Queryable,
    by: { uuid: string },
  ): Promise<SequenceRowSpec | null> {
    const table = getQualifiedTableName(SequenceEntity);
    const r = await q.query<SequenceRowSpecRaw>(
      `SELECT ${Repository.SEQ_SPEC_COLS} FROM ${table}
        WHERE "uuid" = $1 AND "deleted_at" IS NULL`,
      [by.uuid],
    );
    const row = r.rows[0];
    if (!row) return null;
    return this.sequenceRowSpec(row);
  }

  /** Series resolution — the binding names a LINE of rows, not a uuid:
   *  `binding_key` survives revives; `default_from <= at` picks the
   *  generation that owns the document's period. NULL default_from is
   *  eligible (legacy-adopted rows) but loses to any anchored row. */
  private async querySequenceSeries(
    q: Queryable,
    binding_key: string,
    at: Date,
  ): Promise<SequenceRowSpec | null> {
    const table = getQualifiedTableName(SequenceEntity);
    const r = await q.query<SequenceRowSpecRaw>(
      `SELECT ${Repository.SEQ_SPEC_COLS} FROM ${table}
        WHERE "binding_key" = $1 AND "deleted_at" IS NULL
          AND ("default_from" IS NULL OR "default_from" <= $2)
        ORDER BY "default_from" DESC NULLS LAST
        LIMIT 1`,
      [binding_key, at],
    );
    const row = r.rows[0];
    if (!row) return null;
    return this.sequenceRowSpec(row);
  }

  private sequenceRowSpec(row: SequenceRowSpecRaw): SequenceRowSpec {
    return {
      uuid: row.uuid,
      name: row.name,
      pattern: parseSequencePattern(row.pattern),
      // bigint columns arrive as strings on pools without the INT8 parser
      // (bare probe pools, non-dal consumers) — coerce so JS arithmetic
      // never silently degrades to string concat.
      step: BigInt(row.step),
      start: BigInt(row.start),
      tz: row.tz,
      sez: row.sez ?? null,
      sez2: row.sez2 ?? null,
      sez3: row.sez3 ?? null,
      binding_key: row.binding_key ?? null,
      default_from: row.default_from ?? null,
    };
  }

  /** Strict sequence lookup — missing → SEQUENCE_NOT_FOUND carrying the
   *  requested uuid (never a silent fallback to a default). */
  private async loadSequence(
    q: Queryable,
    by: { uuid: string },
  ): Promise<SequenceRowSpec> {
    const spec = await this.querySequence(q, by);
    if (!spec) throw new SequenceNotFoundError(by.uuid);
    return spec;
  }

  /** Idempotent sequence-row provisioning — INSERT ... ON CONFLICT (uuid)
   *  DO NOTHING, then re-read the STORED row: an operator-managed row
   *  under the same deterministic uuid always wins over the decl. The
   *  uuid is derived (`sequenceBoundUuid(seed)`) — the row identity is
   *  known before it exists, so uuid is the ONLY functional key.
   *  `binding_key` (system-owned, never a write key) names the series
   *  the row belongs to; revive anchors are computed here, never taken
   *  from the wire. */
  private async materializeSequenceRow(
    q: Queryable,
    uuid: string,
    name: string,
    decl: SequenceDecl,
    actor: string,
    binding_key: string | null = null,
  ): Promise<SequenceRowSpec> {
    const table = getQualifiedTableName(SequenceEntity);
    const now = new Date();
    const tz = decl.tz ?? "UTC";
    const expire_at = decl.revive_every ? reviveExpireAt(now, decl.revive_every, tz) : null;
    const switch_at = expire_at
      ? (decl.revive_grace ? reviveAddInterval(expire_at, decl.revive_grace, tz) : expire_at)
      : null;
    await q.query(
      `INSERT INTO ${table}
         ("uuid","name","pattern","step","start","tz","sez","sez2","sez3",
          "binding_key","revive_every","revive_grace","revive_slot",
          "expire_at","switch_at","default_from",
          "created_at","created_by","updated_at","updated_by","version")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,
               clock_timestamp(),$17,clock_timestamp(),$17,1)
       ON CONFLICT ("uuid") DO NOTHING`,
      [
        uuid, name, decl.pattern, decl.step, decl.start, tz,
        decl.sez ?? null, decl.sez2 ?? null, decl.sez3 ?? null,
        binding_key, decl.revive_every ?? null, decl.revive_grace ?? null,
        decl.revive_slot ?? null, expire_at, switch_at, now, actor,
      ],
    );
    const spec = await this.querySequence(q, { uuid });
    if (!spec) throw new SequenceNotFoundError(uuid);
    return spec;
  }

  /** Field-scoped expression materialization: an expr directive owns a
   *  sequence row whose uuid derives as `<bound.name>|expr|<hash16>` —
   *  identical exprs on DIFFERENT fields never share a counter; runtime
   *  sharing only happens through an explicit `{seq:{uuid}}` mapping.
   *  The row's NAME (`<table>.<field>@expr_<hash>`) is display-only.
   *  Idempotent via ON CONFLICT (uuid). */
  private async materializeExprSequence(
    q: Queryable,
    bound: SequenceBound,
    decl: SequenceDecl,
    actor: string,
    at: Date,
  ): Promise<SequenceRowSpec> {
    const hash = sha256Hex(`${decl.pattern}|${decl.step}|${decl.start}|${decl.tz ?? ""}`).slice(0, 16);
    const binding_key = `${bound.name}@expr_${hash}`.slice(0, 130);
    const found = await this.querySequenceSeries(q, binding_key, at);
    if (found) return found;
    const uuid = sequenceBoundUuid(`${bound.name}|expr|${hash}`);
    const legacy = await this.querySequence(q, { uuid });
    if (legacy) return this.adoptSequenceRow(q, uuid, binding_key);
    return this.materializeSequenceRow(q, uuid, binding_key.slice(0, 100), decl, actor, binding_key);
  }

  /** Adopt a pre-binding_key bound row into its series — stamps
   *  `binding_key` + `default_from` (the row's own created_at) so the
   *  uuid identity is preserved while the binding gains series
   *  resolution. Idempotent (`binding_key IS NULL`). */
  private async adoptSequenceRow(
    q: Queryable,
    uuid: string,
    binding_key: string,
  ): Promise<SequenceRowSpec> {
    const table = getQualifiedTableName(SequenceEntity);
    await q.query(
      `UPDATE ${table} SET "binding_key" = $1,
         "default_from" = COALESCE("default_from", "created_at")
       WHERE "uuid" = $2 AND "binding_key" IS NULL`,
      [binding_key, uuid],
    );
    const spec = await this.querySequence(q, { uuid });
    if (!spec) throw new SequenceNotFoundError(uuid);
    return spec;
  }

  /** The field's declared default — the binding names a SERIES of rows
   *  (`binding_key` survives revives); `default_from <= at` picks the
   *  generation that owns the document's period. Empty series → adopt
   *  the legacy deterministic row, else materialize generation 0. */
  private async loadOrMaterializeBound(
    q: Queryable,
    bound: SequenceBound,
    actor: string,
    at: Date,
  ): Promise<SequenceRowSpec> {
    const found = await this.querySequenceSeries(q, bound.name, at);
    if (found) return found;
    const legacy = await this.querySequence(q, { uuid: bound.uuid });
    if (legacy) return this.adoptSequenceRow(q, bound.uuid, bound.name);
    return this.materializeSequenceRow(q, bound.uuid, bound.name, bound, actor, bound.name);
  }

  /** Merge directive-supplied sez slots with the row's owned defaults —
   *  owned slots are immutable at claim time (a directive that pins a
   *  DIFFERENT value for an owned slot is a construction error, never a
   *  silent override). */
  private mergeSequencePartitions(
    spec: SequenceRowSpec,
    partitions: SequencePartitions,
  ): SequencePartitions {
    const merged: Record<string, string> = {};
    for (const slot of ["sez", "sez2", "sez3"] as const) {
      const owned = spec[slot];
      const given = partitions[slot];
      if (owned !== null) {
        if (given !== undefined && given !== owned) {
          throw new ValidationError(
            `sequence.${slot}: row owns slot value "${owned}" — directives cannot override an owned slot`,
          );
        }
        merged[slot] = owned;
      } else if (given !== undefined) {
        merged[slot] = given;
      }
    }
    return merged as SequencePartitions;
  }

  /** Resolve the sequence spec for a directive (or null = field default). */
  private async sequenceSpecFor(
    q: Queryable,
    bound: SequenceBound,
    dir: SequenceDirective | null,
    actor: string,
  ): Promise<SequenceRowSpec & { partitions: SequencePartitions; at?: Date }> {
    const base = (
      spec: SequenceRowSpec,
      ctx: { partitions: SequencePartitions; at?: Date },
    ) => ({ ...spec, partitions: this.mergeSequencePartitions(spec, ctx.partitions), ...(ctx.at ? { at: ctx.at } : {}) });
    if (dir === null) {
      return base(await this.loadOrMaterializeBound(q, bound, actor, new Date()), { partitions: {} });
    }
    const s = dir.seq;
    if (typeof s === "string") {
      return base(await this.loadSequence(q, { uuid: s }), { partitions: {} });
    }
    const ctx: { partitions: SequencePartitions; at?: Date } = {
      partitions: Object.fromEntries(
        (["sez", "sez2", "sez3"] as const).filter((k) => s[k] !== undefined).map((k) => [k, s[k]!]),
      ) as SequencePartitions,
      ...(s.at !== undefined ? { at: new Date(s.at) } : {}),
    };
    if ("uuid" in s) {
      return base(await this.loadSequence(q, { uuid: s.uuid }), ctx);
    }
    return base(await this.materializeExprSequence(q, bound, s, actor, ctx.at ?? new Date()), ctx);
  }

  /** Claim `count` values on the resolved spec and render them. */
  private async allocateAndRender(
    q: Queryable,
    spec: Awaited<ReturnType<Repository["sequenceSpecFor"]>>,
    colLength: number | undefined,
    count: number,
    actor: string,
  ): Promise<string[]> {
    const { uuid, pattern, step, start, tz, partitions } = spec;
    const parts = validateSequencePartitions(pattern, partitions);
    const partition_key = sequencePartitionKey(pattern, parts);
    const at = spec.at ?? new Date();
    const period_key = derivePeriodKey(pattern.period_kind, at, tz ?? undefined);
    const claim = await this.sequenceAllocateOn(q, {
      sequence_uuid: uuid,
      period_key,
      partition_key,
      count,
      step,
      start,
      actor,
    });
    const rendered =
      count === 1
        ? [renderSequenceValue(pattern, claim.first, at, { tz: tz ?? undefined, partitions: parts })]
        : renderSequenceRange(pattern, claim.first, step, count, at, { tz: tz ?? undefined, partitions: parts });
    for (const value of rendered) {
      if (colLength !== undefined && value.length > colLength) {
        throw new ValidationError(
          `sequence value exceeds column length ${colLength}: ${value.length} chars rendered by pattern "${pattern.source}"`,
        );
      }
    }
    return rendered;
  }

  /** Single-row seq resolution — mutates `rec` in place: every seq-bound
   *  column exits holding a rendered literal (or absent on update).
   *  STRICT: a raw literal reaching the repository is rejected even when
   *  the API-layer predicate was bypassed. */
  private async resolveSeqColumns(
    q: Queryable,
    meta: EntityPersistenceMeta,
    rec: Record<string, unknown>,
    mode: "create" | "update",
    actor: string,
  ): Promise<void> {
    for (const col of Object.values(meta.columns)) {
      const bound = col.seqBound;
      if (!bound) continue;
      const value = rec[col.propertyKey];
      if (value === undefined || value === null) {
        if (mode === "update") continue;
        const spec = await this.sequenceSpecFor(q, bound, null, actor);
        [rec[col.propertyKey]] = await this.allocateAndRender(q, spec, col.length, 1, actor);
        continue;
      }
      const dir = parseSequenceDirective(value);
      if (!dir) {
        throw new ValidationError(
          `${meta.entityClassName}.${col.propertyKey}: seq-bound column accepts only a sequence directive — raw literals are rejected`,
        );
      }
      const spec = await this.sequenceSpecFor(q, bound, dir, actor);
      [rec[col.propertyKey]] = await this.allocateAndRender(q, spec, col.length, 1, actor);
    }
  }

  /** Bulk seq resolution — STRICT bulk contract: a seq-bound column must
   *  carry the SAME directive on every row, or be absent on every row
   *  (absent = field-default allocation on create). Mixed directives or
   *  mixed presence are rejected. ONE contiguous counter claim covers the
   *  whole group (`count:N`), then literals map back row-by-row. */
  private async resolveSeqRows(
    q: Queryable,
    meta: EntityPersistenceMeta,
    rows: Array<Record<string, unknown>>,
    actor: string,
    mode: "create" | "update",
  ): Promise<void> {
    for (const col of Object.values(meta.columns)) {
      const bound = col.seqBound;
      if (!bound) continue;
      const groups = new Map<string, { dir: SequenceDirective | null; idxs: number[] }>();
      rows.forEach((rec, i) => {
        const value = rec[col.propertyKey];
        const dir = value === undefined || value === null ? null : parseSequenceDirective(value);
        if (value !== undefined && value !== null && !dir) {
          throw new ValidationError(
            `${meta.entityClassName}.${col.propertyKey}: seq-bound column accepts only a sequence directive — raw literals are rejected`,
          );
        }
        const groupKey = dir === null ? "" : sha256Hex(extJsonStringify(dir.seq));
        const g = groups.get(groupKey) ?? { dir, idxs: [] };
        g.idxs.push(i);
        groups.set(groupKey, g);
      });
      if (groups.size > 1) {
        throw new ValidationError(
          `${meta.entityClassName}.${col.propertyKey}: bulk seq-bound writes require the same directive on every row (or none) — mixed directives are rejected`,
        );
      }
      for (const g of groups.values()) {
        // update mode: all-absent = column untouched, never default-allocates.
        if (mode === "update" && g.dir === null) continue;
        const spec = await this.sequenceSpecFor(q, bound, g.dir, actor);
        const rendered = await this.allocateAndRender(q, spec, col.length, g.idxs.length, actor);
        g.idxs.forEach((rowIdx, j) => {
          rows[rowIdx]![col.propertyKey] = rendered[j];
        });
      }
    }
  }

  /**
   * distinctAuditActors — the governed vocabulary behind
   * `options_source:"audit.actors"`: DISTINCT values across the entity's
   * audit actor columns (`@AuditableField(CREATED_BY|UPDATED_BY)` +
   * `@DeletableField(DELETED_BY)`), label-resolved through
   * `public.user_profiles` — the same cross-app platform join every
   * auditable read already performs. uuid-shaped actors get the profile
   * `display_name`; fictitious writers (`system`, `migration-*`, nats
   * subjects) have no profile row and surface their raw value — the
   * vocab is "actors that wrote THIS table", NOT the users table, so a
   * plain entity-ref combo could never offer them.
   */
  async distinctAuditActors(
    entity: EntityClass,
    opts?: { page?: number; page_size?: number; search?: string },
  ): Promise<{ items: { value: string; label: string; group: number }[]; total: bigint }> {
    const meta = getEntityPersistenceMeta(entity);
    const actorCols = Object.values(meta.columns)
      .filter(
        (c) =>
          c.auditableType === AuditableFieldType.CREATED_BY ||
          c.auditableType === AuditableFieldType.UPDATED_BY ||
          c.deletableType === DeletableFieldType.DELETED_BY,
      )
      .map((c) => c.sqlName);
    if (actorCols.length === 0) return { items: [], total: 0n };
    const table = `${quoteIdent(meta.tableSchema)}.${quoteIdent(meta.tableName)}`;
    const union = actorCols
      .map(
        (c) =>
          `SELECT ${quoteIdent(c)} AS actor FROM ${table} WHERE ${quoteIdent(c)} IS NOT NULL`,
      )
      .join("\n    UNION\n    ");
    // The regex guardrail on the LEFT side mirrors the audit-trail join —
    // a non-uuid actor must not trip the uuid comparison cast. The second
    // join resolves `system:<code>` writers through the platform registry
    // (the CASE guard keeps other `x:<code>` actors from false-matching) —
    // `migration-*` and other unresolvable writers keep the raw value.
    // Ordering groups (user-ratified 2026-12-01): a computed CASE group —
    // 1 = resolved display_name, 2 = unresolved non-uuid fictitious writers,
    // 3 = unresolved uuids — then ORDER BY grp, label: real people never sit
    // under dead-actor noise, and the ordering survives search filtering
    // unchanged (WHERE applies before ORDER BY).
    const page = Math.max(1, opts?.page ?? 1);
    const pageSize = Math.max(1, Math.min(500, opts?.page_size ?? 100));
    const search = opts?.search?.trim() || null;
    const r = await this.db.query<{ value: unknown; label: unknown; group: unknown; total: unknown }>(
      `WITH resolved AS (
         SELECT a.actor AS value,
                COALESCE(up."display_name", sr."name", a.actor) AS label,
                CASE
                  WHEN COALESCE(up."display_name", sr."name") IS NOT NULL THEN 1
                  WHEN a.actor !~ '^[0-9a-fA-F-]{36}$' THEN 2
                  ELSE 3
                END AS grp
         FROM (
           ${union}
         ) a
         LEFT JOIN "public"."user_profiles" up
           ON a.actor ~ '^[0-9a-fA-F-]{36}$' AND up."uuid"::text = a.actor
         LEFT JOIN "public"."service_registry" sr
           ON sr."code" = CASE WHEN a.actor LIKE 'system:%' THEN split_part(a.actor, ':', 2) END
       )
       SELECT value, label, grp AS "group", COUNT(*) OVER() AS total
       FROM resolved
       WHERE ($1::text IS NULL OR label ILIKE '%' || $1 || '%' OR value ILIKE '%' || $1 || '%')
       ORDER BY grp ASC, label ASC
       LIMIT $2 OFFSET $3`,
      [search, pageSize, (page - 1) * pageSize],
    );
    const rows = r.rows ?? [];
    return {
      items: rows.map((row) => ({
        value: String(row.value),
        label: row.label === null || row.label === undefined ? String(row.value) : String(row.label),
        group: Number(row.group),
      })),
      total: rows.length ? BigInt(rows[0].total as never) : 0n,
    };
  }

  /**
   * Physical table reset — `TRUNCATE TABLE <schema>.<table>` resolved through
   * entity metadata, like every other entity op: the schema-domain guard
   * applies (entities outside the declared domain throw before any SQL).
   * For auditable tables prefer soft-delete; TRUNCATE is for caches, KB
   * stores, and test teardown.
   */
  async truncate(
    entity: EntityClass,
    options?: { restartIdentity?: boolean; cascade?: boolean },
  ): Promise<void> {
    const table = getQualifiedTableName(entity);
    const flags = `${options?.restartIdentity ? " RESTART IDENTITY" : ""}${options?.cascade ? " CASCADE" : ""}`;
    await this.db.query(`TRUNCATE TABLE ${table}${flags}`);
  }

  // ─── Write ops ─────────────────────────────────────────────────────────────

  /** Add — auditable entity (actor required). */
  async add<TEntity extends object & IAuditableEntity, TResult = TEntity>(
    entity: EntityClass & { new (): TEntity },
    row: Partial<Record<keyof TEntity & string, unknown>>,
    options: AuditableWriteOptions<TEntity>,
  ): Promise<TResult>;
  /** Add — non-auditable entity (actor rejected). */
  async add<TEntity extends object, TResult = TEntity>(
    entity: EntityClass & { new (): TEntity },
    row: Partial<Record<keyof TEntity & string, unknown>>,
    options: WriteOptions<TEntity>,
  ): Promise<TResult>;
  async add<TEntity extends object, TResult = TEntity>(
    entity: EntityClass,
    row: Partial<Record<keyof TEntity & string, unknown>>,
    options: WriteOptions<TEntity> | AuditableWriteOptions<TEntity>,
  ): Promise<TResult> {
    const meta = getEntityPersistenceMeta(entity);
    const table = options.tableName
      ? qualifiedTableRef(meta.tableSchema, options.tableName)
      : getQualifiedTableName(entity);
    const pk = findPkColumn(meta);
    const auditable = isAuditableEntity(meta);
    const actor = (options as AuditableWriteOptions).actor;
    assertWriteActor(meta, actor);

    // FLE (piece 4 ratified): a write touching secured columns changes the
    // write topology (base + ext + key row) — it must be ONE transaction.
    // Pool-bound repos wrap through the same lazy mini-tx mechanics as seq;
    // tx-bound repos join the caller's tx inline. The recursion re-enters
    // tx-bound, so the wrap fires exactly once.
    const touchesSecured = Object.keys(row as Record<string, unknown>).some(
      (k) => meta.columns[getColumnName(entity, k)]?.fieldSecured === true,
    );
    if (touchesSecured && this.poolBound()) {
      return this.withSeqTx(options, (r) => r.add(entity as never, row as never, options as never) as Promise<TResult>);
    }

    // Seq-bound columns: directives resolve to literals and omissions on
    // create allocate the field default — inside ONE transaction with the
    // INSERT (lazy mini-tx when pool-bound, the caller's tx otherwise).
    const seqCols = this.seqBoundColumns(meta);
    if (seqCols.length > 0) {
      if (actor === undefined) {
        throw new ValidationError(
          `add: seq-bound write on ${meta.entityClassName} requires options.actor — the counter claim is audited`,
        );
      }
      if (this.poolBound()) {
        return this.withSeqTx(options, (r) => r.add(entity as never, row as never, options as never) as Promise<TResult>);
      }
      await this.resolveSeqColumns(this.db, meta, row as Record<string, unknown>, "create", actor);
    }

    const rec = row as Record<string, unknown>;
    let keys = Object.keys(rec).filter((k) => rec[k] !== undefined);

    // Drop identity PK unless explicitly provided
    if (pk && meta.columns[pk.sqlName]?.usePostgresIdentity) {
      keys = keys.filter((k) => k !== pk!.propertyKey);
    }

    if (keys.length === 0) {
      throw new ValidationError("add: no columns to insert (all undefined?)");
    }

    // Validate keys exist in meta
    for (const k of keys) {
      const sqlName = getColumnName(entity, k);
      if (!meta.columns[sqlName]) {
        throw new UnknownColumnError(`add: unknown column/property ${k}`);
      }
    }

    // FLE split (piece 4.1 ratified): secured columns NEVER enter the base
    // INSERT — the base row physically cannot carry them. The subject must
    // be known before sealing: uuid v7 is total applicative identity, so an
    // omitted uuid is generated app-side here and rides the base insert.
    const flePartition = partitionSecuredKeys(meta.columns, (k) => getColumnName(entity, k), keys, rec);
    keys = flePartition.baseKeys;
    const fleSecured: SecuredWriteValue[] = flePartition.secured;
    if (fleSecured.length > 0) {
      const uidColMeta = Object.values(meta.columns).find((c) => c.sqlName === "uuid");
      if (!uidColMeta) {
        throw new FleSubjectRequiredError(
          `add: ${meta.entityClassName} declares secured fields but has no uuid column — the key subject cannot exist`,
        );
      }
      if (rec[uidColMeta.propertyKey] === undefined) {
        rec[uidColMeta.propertyKey] = newUuidV7();
        keys = [uidColMeta.propertyKey, ...keys.filter((k) => k !== uidColMeta.propertyKey)];
      }
    }

    // App-injected uids must be v7 (the PG uuidv7() default only covers omissions)
    const uidCol = Object.values(meta.columns).find((c) => c.sqlName === "uuid");
    if (uidCol && rec[uidCol.propertyKey] !== undefined) {
      assertUuidV7Value(meta.entityClassName, uidCol.propertyKey, rec[uidCol.propertyKey]);
    }

    // Secured hard-uniqueness (piece 12.3) — inside the write tx, before
    // the row lands. A conflict aborts the whole write: no partial state.
    await this.enforceSecuredUniqueness(entity, meta, fleSecured);

    // Stamp audit fields if entity is auditable
    const values: unknown[] = [];
    const colsSql: string[] = [];
    const params: string[] = [];

    // Attempted insert values by property key → "$n" — reused by the
    // conflict-reporting predicates (the attempted value is what identifies
    // a pre-existing conflicting row).
    const attemptedParam = new Map<string, string>();

    for (const k of keys) {
      const sqlName = getColumnName(entity, k);
      const colMeta = meta.columns[sqlName];
      colsSql.push(quoteIdent(sqlName));
      const rawVal = rec[k] ?? null;
      if (rawVal === (DAL_NOW as unknown)) {
        if (!acceptsDalNow(colMeta)) {
          throw new ValidationError(`${meta.entityClassName}.${k}: DAL_NOW requires a timestamp column`);
        }
        params.push(DAL_NOW_SQL);
        attemptedParam.set(k, DAL_NOW_SQL);
        continue;
      }
      const pgVal = colMeta ? jsValueToPgParam(rawVal, columnHintsFromMetaColumn(colMeta)) : rawVal;
      values.push(pgVal);
      params.push(`$${values.length}`);
      attemptedParam.set(k, `$${values.length}`);
    }

    // Add audit stamping
    if (auditable && actor !== undefined) {
      const createdAtCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.CREATED_AT);
      const createdByCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.CREATED_BY);
      const updatedAtCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_AT);
      const updatedByCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_BY);

      if (createdAtCol && !keys.includes(createdAtCol.propertyKey)) {
        colsSql.push(quoteIdent(createdAtCol.sqlName));
        params.push("clock_timestamp()");
        attemptedParam.set(createdAtCol.propertyKey, "clock_timestamp()");
      }
      if (createdByCol && !keys.includes(createdByCol.propertyKey)) {
        colsSql.push(quoteIdent(createdByCol.sqlName));
        values.push(actor);
        params.push(`$${values.length}`);
        attemptedParam.set(createdByCol.propertyKey, `$${values.length}`);
      }
      if (updatedAtCol && !keys.includes(updatedAtCol.propertyKey)) {
        colsSql.push(quoteIdent(updatedAtCol.sqlName));
        params.push("clock_timestamp()");
        attemptedParam.set(updatedAtCol.propertyKey, "clock_timestamp()");
      }
      if (updatedByCol && !keys.includes(updatedByCol.propertyKey)) {
        colsSql.push(quoteIdent(updatedByCol.sqlName));
        values.push(actor);
        params.push(`$${values.length}`);
        attemptedParam.set(updatedByCol.propertyKey, `$${values.length}`);
      }
    }

    const onConflict = options.onConflict ?? "raise";
    const ret = buildReturningClause(entity, options.returning);
    const insertSql = `INSERT INTO ${table} (${colsSql.join(", ")}) VALUES (${params.join(", ")})`;

    let sql: string;
    let reporting = false;
    if (onConflict === "ignore") {
      // Statement-level idempotent insert: bare ON CONFLICT DO NOTHING skips a
      // conflicting row without aborting the surrounding transaction
      // (RETURNING yields zero rows → inserted undefined).
      sql = `${insertSql} ON CONFLICT DO NOTHING ${ret.clause}`;
    } else {
      // "raise" — conflict-reporting CTE. The attempted values are matched
      // against the entity's unique groups to find the pre-existing row; the
      // `raised` CTE calls pg_raise so PG itself emits ERR04 (live row) or
      // ERR05 (soft-deleted row) with uuid + constraint in DETAIL.
      const predicates = this.uniqueConflictPredicates(entity, meta, attemptedParam, options.conflictKeys);
      if (predicates.length === 0) {
        // No identifiable unique group (e.g. only DB-generated uniques) —
        // fall back to a plain strict INSERT; a raw 23505 still surfaces.
        sql = `${insertSql} ${ret.clause}`;
      } else {
        reporting = true;
        const uuidSel = meta.columns["uuid"] ? `t.${quoteIdent("uuid")}` : "NULL";
        const deletedAtCol = Object.values(meta.columns).find(
          (c) => c.deletableType === DeletableFieldType.DELETED_AT,
        );
        const deletedSel = deletedAtCol ? `t.${quoteIdent(deletedAtCol.sqlName)}` : "NULL";
        const whereOr = predicates.map((p) => `(${p.sql})`).join("\n        OR ");
        const constraintCase = predicates
          .map((p) => `WHEN (${p.sql}) THEN ${escapeLiteral(p.name)}`)
          .join(" ");
        const keysCase = predicates
          .map(
            (p) =>
              `WHEN (${p.sql}) THEN jsonb_build_object(${p.keyRefs
                .map((k) => `${escapeLiteral(k.sqlName)}, ${k.ref}`)
                .join(", ")})`,
          )
          .join(" ");
        sql = `WITH ins AS (
  ${insertSql}
  ON CONFLICT DO NOTHING
  ${ret.clause}
),
conflict AS (
  SELECT ${uuidSel} AS c_uuid, ${deletedSel} AS c_deleted_at,
         CASE ${constraintCase} END AS c_constraint,
         CASE ${keysCase} END AS c_keys
  FROM ${table} t
  WHERE ${whereOr}
  LIMIT 1
),
raised AS (
  SELECT public.pg_raise(
    ${this.conflictErrCode(entity, meta, "c.c_deleted_at", "c.c_constraint")},
    ${escapeLiteral(`add: unique constraint violation on ${meta.entityClassName}`)},
    jsonb_build_object(
      'entity', ${escapeLiteral(meta.entityClassName)},
      'table', ${escapeLiteral(`${meta.tableSchema}.${meta.tableName}`)},
      'uuid', c.c_uuid::text,
      'constraint', c.c_constraint,
      'keys', c.c_keys
    )::text
  ) AS _raised
  FROM conflict c
)
SELECT ins.* FROM ins WHERE NOT EXISTS (SELECT 1 FROM raised)`;
      }
    }

    const result = await this.db.query(sql, values);
    const insertedRawRow = result.rows?.[0] as Record<string, unknown> | undefined;
    const inserted = insertedRawRow ? hydrateEntityRow(meta, insertedRawRow, ret.rowKeyToSqlName) : undefined;

    // raise-mode CTE returned zero rows: a unique conflict happened on a group
    // whose attempted values were not all identifiable (e.g. a DB-generated
    // uuid) — no row to report, so raise the generic typed error.
    if (!inserted && reporting) {
      throw new DuplicateRecordError(
        `add: unique constraint violation on ${meta.entityClassName} — conflicting row not identifiable`,
      );
    }

    const insertedRecord = inserted ? remapReturningRow(inserted, ret.rowKeyToSqlName) : undefined;

    // FLE ext write (piece 4 ratified): seal app-side and upsert the ext row
    // on the SAME query channel as the base insert — when this repo is
    // tx-bound (always, for secured writes: the wrap above guarantees it)
    // key row + base row + ext row commit atomically. A no-op conflict
    // insert writes nothing anywhere — consistent by construction.
    let fleSealed: SealedExtValues | undefined;
    if (insertedRecord && fleSecured.length > 0) {
      const subject = String(insertedRecord["uuid"]);
      const execute = (sql: string, params: unknown[]) =>
        this.db.query(sql, params) as Promise<{ rows: unknown[] }>;
      fleSealed = await sealSecuredValues({
        schema: meta.tableSchema,
        subject,
        secured: fleSecured,
        custody: this.fleCustody,
        execute,
      });
      await writeExtRow({
        schema: meta.tableSchema,
        tableName: options.tableName ?? meta.tableName,
        subject,
        sealed: fleSealed,
        execute,
      });
      // RAM query index write-through (piece 6.9): the plaintext is already
      // in hand at seal time — zero extra decrypt, same operation. Eager
      // by design: phantom entries never surface (final rows always come
      // through SQL composition), missing entries would make queries lie.
      ramIndexWriteThrough(
        meta.tableSchema,
        options.tableName ?? meta.tableName,
        subject,
        Object.fromEntries(fleSecured.map((s) => [s.propertyKey, s.value])),
        1n,
      );
    }

    // Write audit if port is injected (skipped when the row was a no-op conflict)
    if (insertedRecord && auditable && options.audit && pk && actor !== undefined) {
      const entityId = auditEntityId(insertedRecord);
      const entityUuid = (insertedRecord["uuid"] ?? "") as string;
      // Use the full inserted record (RETURNING) as the delta source —
      // all projected columns plus internal bookkeeping (id/uuid/version).
      const delta = calculateDelta({}, insertedRecord);
      // FLE (piece 7 ratified): the audit carries the CIPHERTEXT
      // representation of secured writes — never plaintext, never absence:
      // the change is evidence, and crypto-shredding kills the whole
      // history simultaneously.
      if (fleSealed) {
        for (const [prop, cipher] of Object.entries(fleSealed.byPropertyKey)) {
          delta[prop] = { old: undefined, new: cipher };
        }
      }
      applyWriteOnlyAuditDelta(meta, delta, Object.keys(row as Record<string, unknown>));
      options.audit.writeAudit({
        entityClassName: meta.entityClassName,
        tableName: meta.tableName,
        // The audit trail lives BESIDE the audited entity (ratified
        // 2026-12-30): the entity's own resolved schema — public for shared
        // entities (one shared history, never per-service fragments), the
        // service primary for domain entities (identical to the legacy
        // resolution there — zero behavior change on that plane).
        tableSchema: meta.tableSchema,
        entityId,
        entityUuid,
        action: AuditAction.INSERT,
        changedAt: DAL_NOW,
        entity_updated_at: entityUpdatedAt(meta, insertedRecord),
        version: 1n,
        changedBy: actor,
        delta,
      }).catch((err) => {
        (options.logger ?? noopLogger).error("[DAL Audit Error]", err);
        reportAuditFailure({
          tableSchema: meta.tableSchema,
          tableName: meta.tableName,
          entityClassName: meta.entityClassName,
          action: AuditAction.INSERT,
          error: err,
        });
      });
    }

    if (insertedRecord && pk) {
      const safe = eventSafeRecord(insertedRecord);
      this.emitEntityEvent(entity, meta, options, {
        action: "create",
        uuid: (insertedRecord["uuid"] as string) ?? "",
        version: (insertedRecord["version"] as bigint) ?? 1n,
        before: null,
        after: insertedRecord,
        delta: calculateDelta({}, safe),
      });
    }

    // May be undefined when onConflict === "ignore" and the row was skipped.
    return inserted === undefined ? (undefined as TResult) : finalizeReturningRow<TResult>(meta, ret, inserted);
  }

  /**
   * Unique groups of the entity, derived purely from metadata:
   * - `@Unique()` single-column → group keyed by the column's sqlName.
   * - `@Unique(name, order)` → all columns sharing `name`, ordered by `order`.
   *   A column may join N named groups (e.g. solo-unique AND composite).
   */
  private uniqueConflictGroups(
    meta: EntityPersistenceMeta,
  ): { name: string; cols: EntityPersistenceMeta["columns"][string][] }[] {
    type Col = EntityPersistenceMeta["columns"][string];
    const groups: { name: string; cols: Col[] }[] = [];
    const named = new Map<string, { col: Col; order: number }[]>();
    for (const c of Object.values(meta.columns)) {
      if (!c.isUnique) continue;
      if (c.uniques?.length) {
        for (const u of c.uniques) {
          const arr = named.get(u.name) ?? [];
          arr.push({ col: c, order: u.order });
          named.set(u.name, arr);
        }
      } else {
        groups.push({ name: c.sqlName, cols: [c] });
      }
    }
    for (const [name, cols] of named) {
      cols.sort((a, b) => a.order - b.order);
      groups.push({ name, cols: cols.map((x) => x.col) });
    }
    return groups;
  }

  /**
   * Resolve the full identity condition set for a single-row write.
   *
   * Rules (ERR09 = MatchSelectorError, thrown pre-SQL):
   * - `id` (@Key) and `uuid` present in the payload always become AND
   *   conditions (implicit cross-check — incoherent pairs surface as
   *   ERR10 downstream).
   * - Each `matchBy` prop must be a `@Key`/`@Unique` column; a prop in a
   *   composite `@Unique` group pulls in the WHOLE group — every group
   *   prop must be present in the payload.
   * - At least one condition is required (no identity → ERR09).
   *
   * All condition props are stripped from the returned payload (a match
   * column is never a SET column in the same call).
   */
  /**
   * Pure shape resolution shared by single-row and bulk writes: validates the
   * `matchBy` selector (each prop must be a persisted `@Unique`/`@Key` column)
   * and expands composite `@Unique` groups to the complete prop set.
   * Illegal selector → ERR09 (MatchSelectorError), thrown before any SQL.
   */
  private resolveSelectorProps(
    meta: EntityPersistenceMeta,
    matchBy: string | readonly string[] | undefined,
  ): Set<string> {
    const entityName = meta.entityClassName;
    const colByProp = new Map(Object.values(meta.columns).map((c) => [c.propertyKey, c]));
    const pk = findPkColumn(meta);

    const groups = this.uniqueConflictGroups(meta);
    // A column may belong to N unique groups (e.g. solo-unique AND composite).
    // matchBy expands to the UNION of every group containing the prop —
    // fail-closed identity (the prop alone does not uniquely identify a row
    // when its only uniques are scoped, e.g. partial-index predicates).
    const groupColsOf = new Map<string, Map<string, EntityPersistenceMeta["columns"][string]>>();
    for (const g of groups) {
      for (const c of g.cols) {
        const m = groupColsOf.get(c.propertyKey) ?? new Map();
        for (const gc of g.cols) m.set(gc.sqlName, gc);
        groupColsOf.set(c.propertyKey, m);
      }
    }

    const requested = matchBy == null ? [] : typeof matchBy === "string" ? [matchBy] : [...matchBy];
    const required = new Set<string>();
    for (const prop of requested) {
      const col = colByProp.get(prop);
      if (!col) {
        throw new MatchSelectorError(
          `matchBy: '${prop}' is not a column of ${entityName}`,
        );
      }
      const gCols = groupColsOf.get(prop);
      if (prop !== pk?.propertyKey && !gCols) {
        throw new MatchSelectorError(
          `matchBy: '${prop}' on ${entityName} is not a @Unique/@Key column — ` +
            `writes must uniquely identify the target row(s)`,
        );
      }
      if (gCols) for (const c of gCols.values()) required.add(c.propertyKey);
      else required.add(prop);
    }
    return required;
  }

  private resolveMatchConditions(
    meta: EntityPersistenceMeta,
    payload: Record<string, unknown>,
    matchBy: string | readonly string[] | undefined,
  ): { conditions: MatchCondition[]; remaining: Record<string, unknown> } {
    const entityName = meta.entityClassName;
    const colByProp = new Map(Object.values(meta.columns).map((c) => [c.propertyKey, c]));
    const pk = findPkColumn(meta);
    const uuidCol = Object.values(meta.columns).find((c) => c.sqlName === "uuid");

    const required = this.resolveSelectorProps(meta, matchBy);
    for (const prop of required) {
      if (payload[prop] === undefined) {
        throw new MatchSelectorError(
          `matchBy on ${entityName}: '${prop}' is required in the payload (composite @Unique group must be complete)`,
        );
      }
    }

    // Auto-identity: id/uuid present in the payload always AND into the match
    for (const prop of [pk?.propertyKey, uuidCol?.propertyKey]) {
      if (prop && payload[prop] !== undefined) required.add(prop);
    }

    const conditions: MatchCondition[] = [];
    const remaining = { ...payload };
    for (const prop of required) {
      const col = colByProp.get(prop)!;
      if (col.sqlName === "uuid") {
        assertUuidV7Value(entityName, prop, payload[prop]);
      }
      conditions.push({
        propertyKey: prop,
        sqlName: col.sqlName,
        value: payload[prop],
        hints: columnHintsFromMetaColumn(col),
      });
      delete remaining[prop];
    }
    if (conditions.length === 0) {
      throw new MatchSelectorError(
        `write on ${entityName}: payload carries no identity field — provide id, uuid, or a complete matchBy @Unique selector`,
      );
    }
    return { conditions, remaining };
  }

  /**
   * Bulk identity resolution — same contract as `resolveMatchConditions` but
   * applied to a homogeneous item array. Runs ONCE per operation: selector
   * legality and group expansion come from `resolveSelectorProps`, then every
   * required prop is verified present in EVERY item and auto-identity
   * (`id`/`uuid`) is added only when uniformly present — a temp table is
   * rectangular, so a heterogeneous identity shape is ERR09.
   */
  private resolveBulkMatchColumns(
    meta: EntityPersistenceMeta,
    items: Array<Record<string, unknown>>,
    matchBy: string | readonly string[] | undefined,
    op: string,
  ): { sqlName: string; propertyKey: string; hints: ColumnPgPersistenceHints }[] {
    const entityName = meta.entityClassName;
    const colByProp = new Map(Object.values(meta.columns).map((c) => [c.propertyKey, c]));
    const pk = findPkColumn(meta);
    const uuidCol = Object.values(meta.columns).find((c) => c.sqlName === "uuid");

    const required = this.resolveSelectorProps(meta, matchBy);
    for (const prop of required) {
      const ix = items.findIndex((m) => m[prop] === undefined);
      if (ix !== -1) {
        throw new MatchSelectorError(
          `${op} on ${entityName}: '${prop}' is required in every item (composite @Unique selector must be complete) — missing at index ${ix}`,
        );
      }
    }
    for (const prop of [pk?.propertyKey, uuidCol?.propertyKey]) {
      if (!prop || required.has(prop)) continue;
      const present = items.map((m) => m[prop] !== undefined);
      if (!present.some(Boolean)) continue;
      if (!present.every(Boolean)) {
        const ix = present.findIndex((p) => !p);
        throw new MatchSelectorError(
          `${op} on ${entityName}: '${prop}' is present in some items but missing at index ${ix} — bulk identity must be uniform across the batch`,
        );
      }
      required.add(prop);
    }
    if (required.size === 0) {
      throw new MatchSelectorError(
        `${op} on ${entityName}: items carry no identity field — provide id, uuid, or a complete matchBy @Unique selector`,
      );
    }
    for (const prop of required) {
      const col = colByProp.get(prop)!;
      if (col.sqlName === "uuid") {
        for (const item of items) assertUuidV7Value(entityName, prop, item[prop]);
      }
    }
    return [...required].map((prop) => {
      const c = colByProp.get(prop)!;
      return { sqlName: c.sqlName, propertyKey: prop, hints: columnHintsFromMetaColumn(c) };
    });
  }

  /** `l.a = r.a AND l.b = r.b` join predicate between two aliased relations over the identity columns. */
  private bulkJoinPredicate(left: string, right: string, matchCols: { sqlName: string }[]): string {
    return matchCols
      .map((c) => `${left}.${quoteIdent(c.sqlName)} = ${right}.${quoteIdent(c.sqlName)}`)
      .join(" AND ");
  }

  /**
   * Ambiguity guard for bulk writes: any single tmp item matching more than
   * one target row means the identity is not unique in practice → one
   * pg_raise ERR10 with the offending `row_ix` list, aborting the whole
   * transaction before any write. Set-based — single aggregate join.
   */
  private bulkAmbiguousSql(
    meta: EntityPersistenceMeta,
    table: string,
    matchCols: { sqlName: string }[],
    tmpName: string,
    op: string,
  ): string {
    const join = this.bulkJoinPredicate("t", "tmp", matchCols);
    return `WITH dup AS (
  SELECT tmp.row_ix, count(*) AS hits
  FROM ${quoteIdent(tmpName)} tmp
  JOIN ${table} t ON ${join}
  GROUP BY tmp.row_ix
  HAVING count(*) > 1
),
det AS (
  SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) AS rows
  FROM (SELECT row_ix, hits FROM dup ORDER BY row_ix LIMIT 10) x
)
SELECT public.pg_raise(
  'ERR10',
  ${escapeLiteral(`${op}: ambiguous identity — item(s) matched multiple rows on ${meta.entityClassName}`)},
  jsonb_build_object(
    'entity', ${escapeLiteral(meta.entityClassName)},
    'table', ${escapeLiteral(`${meta.tableSchema}.${meta.tableName}`)},
    'rows', det.rows
  )::text
)
FROM det
WHERE EXISTS (SELECT 1 FROM dup)`;
  }

  /**
   * Zero-row probe for identity incoherence: if the full AND match found no
   * row but a row exists under ANY SINGLE identity field, the caller supplied
   * an incoherent identity (e.g. correct id + wrong uuid) → ERR10.
   * Called only on the error path — the extra probes are acceptable.
   */
  /**
   * Multi-row safety net shared by all single-row writes: `matched` counts
   * every row the identity WHERE would touch; `guard` raises ERR10 if >1 —
   * the raise aborts the whole statement, so nothing is written (atomic).
   */
  private buildGuardCte(
    table: string,
    matchConds: MatchCondition[],
    condParamStart: number,
    matchWhere: string,
    op: string,
  ): string {
    const matchObj = matchConds
      .map((c, i) => `${escapeLiteral(c.sqlName)}, $${condParamStart + i}`)
      .join(", ");
    return `matched AS (
  SELECT * FROM ${table} WHERE ${matchWhere}
),
guard AS (
  SELECT public.pg_raise(
    'ERR10',
    ${escapeLiteral(`${op}: identity match resolved to multiple rows`)},
    jsonb_build_object(
      'table', ${escapeLiteral(table)},
      'match', jsonb_build_object(${matchObj})
    )::text
  ) AS _raised
  WHERE (SELECT count(*) FROM matched) > 1
)`;
  }

  private async assertNoPartialIdentity(
    table: string,
    conditions: MatchCondition[],
    entityClassName: string,
  ): Promise<void> {
    if (conditions.length < 2) return;
    for (const c of conditions) {
      const r = await this.db.query(
        `SELECT 1 FROM ${table} WHERE ${quoteIdent(c.sqlName)} = $1 LIMIT 1`,
        [jsValueToPgParam(c.value, c.hints)],
      );
      if ((r.rowCount ?? 0) > 0) {
        throw new IdentityConflictError(
          `Entity ${entityClassName}: identity mismatch — a row exists for ${c.sqlName}=${String(c.value)} but the supplied identity fields do not converge on it.`,
        );
      }
    }
  }

  /**
   * `defaultSql` values that are safe to embed as literal SQL in a predicate:
   * quoted string literals, numeric literals, booleans, NULL. Anything else
   * (function calls like `gen_random_uuid()`, `now()`) is volatile or
   * DB-generated — the attempted value is unknowable → the group is skipped.
   */
  private constantDefaultSql(defaultSql: string | undefined): string | undefined {
    if (!defaultSql) return undefined;
    const s = defaultSql.trim();
    return /^'(?:[^']|'')*'$|^-?\d+(\.\d+)?$|^(true|false|null)$/i.test(s) ? s : undefined;
  }

  /**
   * Builds the `conflict` CTE predicates for `add()` raise-mode: one term per
   * unique group whose attempted values are all known (payload param or
   * constant defaultSql). `IS NOT DISTINCT FROM` makes the match null-safe
   * (a NULL unique column still conflicts against a stored NULL row's group
   * only when the index treats NULLs as equal — callers ensure the group is
   * meaningful). Groups containing DB-generated columns are skipped: their
   * attempted value is generated inside PG and cannot be bound.
   */
  /**
   * pg_raise code selection for the conflict-reporting CTEs: a
   * reversed-direction match on the `@Relation` pair index is a circular
   * reference (ERR11); otherwise a live-row collision is ERR04 and an
   * all-soft-deleted collision is ERR05.
   */
  private conflictErrCode(
    entity: EntityClass,
    meta: EntityPersistenceMeta,
    deletedRef: string,
    constraintRef: string,
  ): string {
    const rev = getRelationFacet(entity) !== undefined
      ? ` WHEN ${constraintRef} = ${escapeLiteral(`${meta.tableName}_pair_uq_reversed`)} THEN 'ERR11'`
      : "";
    return `CASE${rev} WHEN ${deletedRef} IS NULL THEN 'ERR04' ELSE 'ERR05' END`;
  }

  /**
   * Flat equality-literal partial-index predicate parser. Bare boolean column
   * terms (`WHERE is_default`) mean `= true`; richer predicates return null
   * and stay outside mechanical conflict identification.
   */
  private parseEqualityLiteralWhereTerms(
    where: string,
    meta: EntityPersistenceMeta,
  ): { sqlName: string; literalSql: string }[] | null {
    const terms = where.split(/\s+and\s+/i);
    if (terms.length === 0) return null;
    const out: { sqlName: string; literalSql: string }[] = [];
    for (const term of terms) {
      const eq = /^\s*\(?\s*([a-z_][a-z0-9_]*)\s*=\s*(true|false|-?\d+(?:\.\d+)?|'(?:[^']|'')*')\s*\)?\s*$/i.exec(term);
      const bare = /^\s*\(?\s*([a-z_][a-z0-9_]*)\s*\)?\s*$/i.exec(term);
      const sqlName = (eq?.[1] ?? bare?.[1])?.toLowerCase();
      if (!sqlName || !meta.columns[sqlName]) return null;
      out.push({ sqlName, literalSql: eq?.[2] ?? "true" });
    }
    return out;
  }

  private uniqueConflictPredicates(
    entity: EntityClass,
    meta: EntityPersistenceMeta,
    attemptedParam: Map<string, string>,
    conflictKeys: string[] | undefined,
  ): { name: string; sql: string; keyRefs: { sqlName: string; ref: string }[] }[] {
    let groups = this.uniqueConflictGroups(meta);

    if (conflictKeys !== undefined) {
      const wanted = new Set<string>();
      for (const pk of conflictKeys) {
        const sqlName = getColumnName(entity, pk);
        if (!meta.columns[sqlName]) {
          throw new UnknownColumnError(`add: conflictKeys — unknown column/property ${pk}`);
        }
        wanted.add(sqlName);
      }
      groups = groups.filter(
        (g) => g.cols.length === wanted.size && g.cols.every((c) => wanted.has(c.sqlName)),
      );
      if (groups.length === 0) {
        throw new ValidationError(
          `add: conflictKeys [${conflictKeys.join(", ")}] match no unique constraint on ${meta.entityClassName}`,
        );
      }
    }

    const predicates: { name: string; sql: string; keyRefs: { sqlName: string; ref: string }[] }[] = [];
    const specByName = new Map((meta.uniqueIndexes ?? []).map((spec) => [spec.name, spec]));
    for (const g of groups) {
      const spec = specByName.get(g.name);
      const nullsNotDistinct = spec?.nullsNotDistinct === true;
      const refs: string[] = [];
      const keyRefs: { sqlName: string; ref: string }[] = [];
      let bindable = true;
      for (const c of g.cols) {
        // Attempted value: payload param → constant defaultSql literal → NULL
        // (column omitted, no default → PG stores NULL). A volatile/DB-side
        // default (gen_random_uuid(), now(), identity) makes the value
        // unknowable → the whole group is unidentifiable and skipped.
        const ref =
          attemptedParam.get(c.propertyKey) ??
          this.constantDefaultSql(c.defaultSql) ??
          (c.defaultSql ? undefined : "NULL");
        if (!ref) {
          bindable = false;
          break;
        }
        // Standard unique indexes are NULLS DISTINCT — a NULL attempted value
        // can never conflict. NULLS NOT DISTINCT indexes instead treat NULL as
        // a real key value and must be matched with IS NOT DISTINCT FROM.
        if (ref === "NULL" && !nullsNotDistinct) {
          bindable = false;
          break;
        }
        refs.push(nullsNotDistinct
          ? `t.${quoteIdent(c.sqlName)} IS NOT DISTINCT FROM ${ref}`
          : `t.${quoteIdent(c.sqlName)} IS NOT DISTINCT FROM ${ref} AND ${ref} IS NOT NULL`);
        keyRefs.push({ sqlName: c.sqlName, ref });
      }
      if (bindable && spec?.where !== undefined) {
        const terms = this.parseEqualityLiteralWhereTerms(spec.where, meta);
        if (terms === null) {
          bindable = false;
        } else {
          for (const term of terms) {
            const col = meta.columns[term.sqlName]!;
            const ref =
              attemptedParam.get(col.propertyKey) ??
              this.constantDefaultSql(col.defaultSql) ??
              (col.defaultSql ? undefined : "NULL");
            if (!ref) {
              bindable = false;
              break;
            }
            refs.push(`(${ref}) = ${term.literalSql} AND t.${quoteIdent(term.sqlName)} = ${term.literalSql}`);
          }
        }
      }
      if (bindable) predicates.push({ name: g.name, sql: refs.join(" AND "), keyRefs });
    }

    // ── @Relation pair predicates ─────────────────────────────────────
    // The derived `<table>_pair_uq` index keys on LEAST/GREATEST — the
    // conflict CTE must match the same unordered semantics and split the
    // verdict by direction: same-direction = duplicate claim (ERR04/ERR05),
    // reversed = circular reference (ERR11, selected in the raised CASE).
    // The `keys` detail reports the STORED row's ends (`t.*` refs) — for a
    // reversed collision that is the information a consumer needs.
    const rel = getRelationFacet(entity);
    if (rel !== undefined) {
      const relRef = (propKey: string): { sqlName: string; ref: string } | undefined => {
        const col = Object.values(meta.columns).find((c) => c.propertyKey === propKey);
        if (!col) return undefined;
        const ref =
          attemptedParam.get(col.propertyKey) ??
          this.constantDefaultSql(col.defaultSql) ??
          (col.defaultSql ? undefined : "NULL");
        if (!ref || ref === "NULL") return undefined;
        return { sqlName: col.sqlName, ref };
      };
      const p = relRef(rel.parent_field);
      const c = relRef(rel.child_field);
      const t = rel.type_field !== undefined ? relRef(rel.type_field) : undefined;
      // Either end unbindable (NULL/volatile default) → no pair conflict
      // possible (NULLS DISTINCT keeps NULL ends from colliding anyway).
      if (p && c && (rel.type_field === undefined || t !== undefined)) {
        const pairName = `${meta.tableName}_pair_uq`;
        const typeClause = t ? ` AND t.${quoteIdent(t.sqlName)} IS NOT DISTINCT FROM ${t.ref}` : "";
        const storedEnds = [
          { sqlName: p.sqlName, ref: `t.${quoteIdent(p.sqlName)}` },
          { sqlName: c.sqlName, ref: `t.${quoteIdent(c.sqlName)}` },
          ...(t ? [{ sqlName: t.sqlName, ref: `t.${quoteIdent(t.sqlName)}` }] : []),
        ];
        predicates.push({
          name: pairName,
          sql: `t.${quoteIdent(p.sqlName)} IS NOT DISTINCT FROM ${p.ref} AND t.${quoteIdent(c.sqlName)} IS NOT DISTINCT FROM ${c.ref}${typeClause}`,
          keyRefs: storedEnds,
        });
        predicates.push({
          name: `${pairName}_reversed`,
          sql: `t.${quoteIdent(p.sqlName)} IS NOT DISTINCT FROM ${c.ref} AND t.${quoteIdent(c.sqlName)} IS NOT DISTINCT FROM ${p.ref}${typeClause}`,
          keyRefs: storedEnds,
        });
      }
    }
    return predicates;
  }

  /**
   * Conflict predicates for `addMany`: same unique-group derivation as
   * `uniqueConflictPredicates`, but the attempted value lives in the temp
   * table — `tmp.<col>` when the column is in the payload, a constant
   * `defaultSql` literal, or NULL when the column was omitted with no
   * default. Groups containing volatile/DB-generated columns are skipped.
   */
  private bulkConflictPredicates(
    entity: EntityClass,
    meta: EntityPersistenceMeta,
    payloadProps: string[],
    tmpName: string,
    conflictKeys: string[] | undefined,
  ): { name: string; sql: string; keys: string[] }[] {
    let groups = this.uniqueConflictGroups(meta);

    if (conflictKeys !== undefined) {
      const wanted = new Set<string>();
      for (const pk of conflictKeys) {
        const sqlName = getColumnName(entity, pk);
        if (!meta.columns[sqlName]) {
          throw new UnknownColumnError(`addMany: conflictKeys — unknown column/property ${pk}`);
        }
        wanted.add(sqlName);
      }
      groups = groups.filter(
        (g) => g.cols.length === wanted.size && g.cols.every((c) => wanted.has(c.sqlName)),
      );
      if (groups.length === 0) {
        throw new ValidationError(
          `addMany: conflictKeys [${conflictKeys.join(", ")}] match no unique constraint on ${meta.entityClassName}`,
        );
      }
    }

    const inPayload = new Set(payloadProps);
    const predicates: { name: string; sql: string; keys: string[] }[] = [];
    const specByName = new Map((meta.uniqueIndexes ?? []).map((spec) => [spec.name, spec]));
    for (const g of groups) {
      const spec = specByName.get(g.name);
      const nullsNotDistinct = spec?.nullsNotDistinct === true;
      const refs: string[] = [];
      let bindable = true;
      for (const c of g.cols) {
        const ref = inPayload.has(c.propertyKey)
          ? `tmp.${quoteIdent(c.sqlName)}`
          : (this.constantDefaultSql(c.defaultSql) ?? (c.defaultSql ? undefined : "NULL"));
        if (!ref || (ref === "NULL" && !nullsNotDistinct)) {
          // NULLS DISTINCT semantics — a NULL attempted value never conflicts
          bindable = false;
          break;
        }
        refs.push(nullsNotDistinct
          ? `t.${quoteIdent(c.sqlName)} IS NOT DISTINCT FROM ${ref}`
          : `t.${quoteIdent(c.sqlName)} IS NOT DISTINCT FROM ${ref} AND ${ref} IS NOT NULL`);
      }
      if (bindable && spec?.where !== undefined) {
        const terms = this.parseEqualityLiteralWhereTerms(spec.where, meta);
        if (terms === null) {
          bindable = false;
        } else {
          for (const term of terms) {
            const col = meta.columns[term.sqlName]!;
            const ref = inPayload.has(col.propertyKey)
              ? `tmp.${quoteIdent(col.sqlName)}`
              : (this.constantDefaultSql(col.defaultSql) ?? (col.defaultSql ? undefined : "NULL"));
            if (!ref) {
              bindable = false;
              break;
            }
            refs.push(`(${ref}) = ${term.literalSql} AND t.${quoteIdent(term.sqlName)} = ${term.literalSql}`);
          }
        }
      }
      if (bindable) predicates.push({ name: g.name, sql: refs.join(" AND "), keys: g.cols.map((c) => c.sqlName) });
    }

    // ── @Relation pair predicates (bulk) ──────────────────────────────
    // Same unordered-pair semantics as uniqueConflictPredicates, with the
    // attempted ends read from the temp table. Reversed-direction matches
    // surface as `<pair>_reversed` → ERR11 (per-row code + top raise).
    const rel = getRelationFacet(entity);
    if (rel !== undefined) {
      const relRef = (propKey: string): string | undefined => {
        const col = Object.values(meta.columns).find((c) => c.propertyKey === propKey);
        if (!col) return undefined;
        const ref = inPayload.has(col.propertyKey)
          ? `tmp.${quoteIdent(col.sqlName)}`
          : (this.constantDefaultSql(col.defaultSql) ?? (col.defaultSql ? undefined : "NULL"));
        return ref && ref !== "NULL" ? ref : undefined;
      };
      const pCol = Object.values(meta.columns).find((c) => c.propertyKey === rel.parent_field);
      const cCol = Object.values(meta.columns).find((c) => c.propertyKey === rel.child_field);
      const tCol = rel.type_field !== undefined
        ? Object.values(meta.columns).find((c) => c.propertyKey === rel.type_field)
        : undefined;
      const pRef = relRef(rel.parent_field);
      const cRef = relRef(rel.child_field);
      const tRef = rel.type_field !== undefined ? relRef(rel.type_field) : undefined;
      if (pCol && cCol && pRef && cRef && (rel.type_field === undefined || (tCol && tRef))) {
        const pairName = `${meta.tableName}_pair_uq`;
        const typeClause = tCol && tRef ? ` AND t.${quoteIdent(tCol.sqlName)} IS NOT DISTINCT FROM ${tRef}` : "";
        const pairKeys = [pCol.sqlName, cCol.sqlName, ...(tCol ? [tCol.sqlName] : [])];
        predicates.push({
          name: pairName,
          sql: `t.${quoteIdent(pCol.sqlName)} IS NOT DISTINCT FROM ${pRef} AND t.${quoteIdent(cCol.sqlName)} IS NOT DISTINCT FROM ${cRef}${typeClause}`,
          keys: pairKeys,
        });
        predicates.push({
          name: `${pairName}_reversed`,
          sql: `t.${quoteIdent(pCol.sqlName)} IS NOT DISTINCT FROM ${cRef} AND t.${quoteIdent(cCol.sqlName)} IS NOT DISTINCT FROM ${pRef}${typeClause}`,
          keys: pairKeys,
        });
      }
    }
    return predicates;
  }

  /**
   * Strict per-row version extraction for bulk ops on auditable entities.
   * Every payload row must carry the caller-observed `version` — same contract
   * as the single-row writes. Any row missing it aborts the whole operation
   * with ONE MissingVersionError (ERR02) whose `detail` carries
   * `{entity, table, missing, rows:[≤10]}` for the FE error dialog.
   * Non-auditable entities (no VERSION column) skip the guard entirely.
   */
  private extractExpectedVersions(
    meta: EntityPersistenceMeta,
    rows: Array<Record<string, unknown>>,
    matchProp: string,
    op: string,
  ): { guard: boolean; versionColSqlName: string; versions: number[] } {
    const versionCol = findVersionColumn(meta);
    if (!versionCol) return { guard: false, versionColSqlName: "", versions: [] };
    const versions: number[] = new Array(rows.length);
    const missing: { index: number; input: unknown }[] = [];
    rows.forEach((rec, i) => {
      const v = rec[versionCol.propertyKey];
      if (v === undefined || v === null) {
        missing.push({ index: i, input: rec[matchProp] });
      } else {
        versions[i] = Number(v);
      }
    });
    if (missing.length > 0) {
      throw new MissingVersionError(
        `${op}: ${missing.length} of ${rows.length} rows are missing 'version' — bulk ${op} on auditable ${meta.entityClassName} is all-or-nothing and requires the caller-observed version per row.`,
        {
          entity: meta.entityClassName,
          table: `${meta.tableSchema}.${meta.tableName}`,
          missing: missing.length,
          rows: missing.slice(0, 10).map((m) => ({
            index: m.index,
            [`input_${matchProp}`]: m.input,
            code: DalErrorCodes.ERR02,
          })),
        },
      );
    }
    return { guard: true, versionColSqlName: versionCol.sqlName, versions };
  }

  /**
   * Diagnose-and-raise SQL for the bulk version guard. Runs BEFORE the write
   * (pre-check in the same transaction): left-joins tmp against the target
   * and `pg_raise`s once when any row is stale or vanished — ERR03 when every
   * offender vanished, ERR01 otherwise; DETAIL lists up to 10 offending rows
   * with per-row code, expected/actual version and uuid.
   */
  private bulkStaleDiagnoseSql(
    meta: EntityPersistenceMeta,
    table: string,
    matchCols: { sqlName: string }[],
    tmpName: string,
    versionColSqlName: string,
    op: string,
  ): string {
    const pk = findPkColumn(meta);
    const joinPred = this.bulkJoinPredicate("t", "tmp", matchCols);
    const v = quoteIdent(versionColSqlName);
    const pkSql = pk ? quoteIdent(pk.sqlName) : quoteIdent(matchCols[0].sqlName);
    // Partial-identity probes (ERR10 classification): only evaluated for tmp
    // rows that already failed the full-identity JOIN — i.e. a row exists for
    // one identity field but not the AND conjunction → incoherent identity.
    const probeCols = matchCols.length > 1 ? matchCols : [];
    const probeSelects = probeCols
      .map(
        (c, i) =>
          `EXISTS(SELECT 1 FROM ${table} p${i} WHERE p${i}.${quoteIdent(c.sqlName)} = tmp.${quoteIdent(c.sqlName)}) AS s_seen_${i}`,
      )
      .join(",\n         ");
    const anySeen = probeCols.map((_, i) => `s_seen_${i}`).join(" OR ");
    const inputCols = matchCols
      .map((c) => `'${c.sqlName}', tmp.${quoteIdent(c.sqlName)}`)
      .join(", ");
    const perRowCode = probeCols.length
      ? `CASE WHEN s_vanished AND (${anySeen}) THEN 'ERR10' WHEN s_vanished THEN 'ERR03' ELSE 'ERR01' END`
      : `CASE WHEN s_vanished THEN 'ERR03' ELSE 'ERR01' END`;
    const batchCode = probeCols.length
      ? `CASE WHEN bool_or(s_vanished AND (${anySeen})) THEN 'ERR10' WHEN bool_and(s_vanished) THEN 'ERR03' ELSE 'ERR01' END`
      : `CASE WHEN bool_and(s_vanished) THEN 'ERR03' ELSE 'ERR01' END`;
    return `WITH st AS (
  SELECT tmp.row_ix AS s_ix, jsonb_build_object(${inputCols}) AS s_match,
         t.${pkSql} AS s_pk,
         t.${v} AS s_actual, tmp.expected_version AS s_expected,
         (t.${pkSql} IS NULL) AS s_vanished${probeSelects ? ",\n         " + probeSelects : ""}
  FROM ${quoteIdent(tmpName)} tmp
  LEFT JOIN ${table} t ON ${joinPred}
  WHERE t.${pkSql} IS NULL OR t.${v} IS DISTINCT FROM tmp.expected_version
),
agg AS (SELECT count(*) AS n, ${batchCode} AS code FROM st),
det AS (
  SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) AS rows
  FROM (
    SELECT s_ix AS row_ix, s_pk AS pk, s_match AS match,
           s_expected AS expected_version, s_actual AS actual_version,
           s_vanished AS vanished,
           ${perRowCode} AS code
    FROM st ORDER BY s_ix LIMIT 10
  ) x
)
SELECT public.pg_raise(
  agg.code,
  ${escapeLiteral(`${op}: stale or missing rows on ${meta.entityClassName}`)},
  jsonb_build_object(
    'entity', ${escapeLiteral(meta.entityClassName)},
    'table', ${escapeLiteral(`${meta.tableSchema}.${meta.tableName}`)},
    'stale', agg.n,
    'rows', det.rows
  )::text
)
FROM agg, det
WHERE agg.n > 0`;
  }

  /**
   * Write-once freeze diagnose for bulk writes — same in-transaction
   * pg_raise guard shape as `bulkStaleDiagnoseSql`. The uniform bulk `set`
   * is ONE logical write applied to every matched row: if even ONE target
   * row already holds a value in a touched write-once column, the user's
   * intent cannot be satisfied — the WHOLE batch is rejected before any
   * write, never a silent partial (that would be drift between rows).
   * A slot "holds a value" when non-null and non-empty — parity with the
   * single-row TS check (`cur !== undefined && cur !== null && cur !== ""`):
   * `NULLIF(col::text, '') IS NOT NULL` covers both in one expression.
   */
  private bulkWriteOnceDiagnoseSql(
    meta: EntityPersistenceMeta,
    table: string,
    matchCols: { sqlName: string }[],
    tmpName: string,
    writeOnceSqlNames: string[],
    op: string,
  ): string {
    const joinPred = this.bulkJoinPredicate("t", "tmp", matchCols);
    const inputCols = matchCols
      .map((c) => `'${c.sqlName}', tmp.${quoteIdent(c.sqlName)}`)
      .join(", ");
    const frozenCheck = writeOnceSqlNames
      .map((w) => `NULLIF(t.${quoteIdent(w)}::text, '') IS NOT NULL`)
      .join(" OR ");
    const frozenList = writeOnceSqlNames
      .map(
        (w) =>
          `(CASE WHEN NULLIF(t.${quoteIdent(w)}::text, '') IS NOT NULL THEN jsonb_build_array('${w}') ELSE '[]'::jsonb END)`,
      )
      .join(" || ");
    return `WITH fr AS (
  SELECT tmp.row_ix AS s_ix, jsonb_build_object(${inputCols}) AS s_match,
         (${frozenList}) AS s_frozen
  FROM ${quoteIdent(tmpName)} tmp
  JOIN ${table} t ON ${joinPred}
  WHERE ${frozenCheck}
),
agg AS (SELECT count(*) AS n FROM fr),
det AS (
  SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) AS rows
  FROM (
    SELECT s_ix AS row_ix, s_match AS match, s_frozen AS frozen_columns
    FROM fr ORDER BY s_ix LIMIT 10
  ) x
)
SELECT public.pg_raise(
  'ERR12',
  ${escapeLiteral(`${op}: write-once freeze violation on ${meta.entityClassName}`)},
  jsonb_build_object(
    'entity', ${escapeLiteral(meta.entityClassName)},
    'table', ${escapeLiteral(`${meta.tableSchema}.${meta.tableName}`)},
    'frozen', agg.n,
    'rows', det.rows
  )::text
)
FROM agg, det
WHERE agg.n > 0`;
  }

  // ─── upsert (single-record) REMOVED ─────────────────────────────────────────
  // Intentionally disabled. upsert() had become a workaround that eluded the
  // optimistic-concurrency model: callers either passed a just-fetched version
  // (self-comparison, guard vacuous) or nothing (silent merge of unknown state).
  // The honest contract is: add() when the row is expected absent (unique
  // violation on conflict is a correct, visible failure), or update() with the
  // observed version when it exists. Bulk upsertMany (temp-table) is unaffected.
  // See ai-plans/bugfix-auditable-update-version-propagation.md
  // ────────────────────────────────────────────────────────────────────────────
  //   /** Upsert — auditable entity (actor required). */
  //   async upsert<TEntity extends object & IAuditableEntity>(
  //     entity: EntityClass & { new (): TEntity },
  //     row: Partial<Record<keyof TEntity & string, unknown>>,
  //     options: AuditableWriteOptions & UpsertOptions,
  //   ): Promise<TEntity>;
  //   /** Upsert — non-auditable entity (actor rejected). */
  //   async upsert<TEntity extends object>(
  //     entity: EntityClass & { new (): TEntity },
  //     row: Partial<Record<keyof TEntity & string, unknown>>,
  //     options: WriteOptions & UpsertOptions,
  //   ): Promise<TEntity>;
  //   async upsert<TEntity extends object>(
  //     entity: EntityClass,
  //     row: Partial<Record<keyof TEntity & string, unknown>>,
  //     options: (WriteOptions | AuditableWriteOptions) & UpsertOptions,
  //   ): Promise<TEntity> {
  //     const meta = getEntityPersistenceMeta(entity);
  //     const table = getQualifiedTableName(entity);
  //     const pk = findPkColumn(meta);
  //     const auditable = isAuditableEntity(meta);
  //     const actor = (options as AuditableWriteOptions).actor;
  //     // Default conflict target: @Key() column's SQL name (was "uuid")
  //     const conflictTarget = options.conflictTarget ?? pk?.sqlName ?? "uuid";
  // 
  //     const rec = row as Record<string, unknown>;
  //     let keys = Object.keys(rec).filter((k) => rec[k] !== undefined);
  // 
  //     if (pk && meta.columns[pk.sqlName]?.usePostgresIdentity) {
  //       keys = keys.filter((k) => k !== pk!.propertyKey);
  //     }
  // 
  //     // Optimistic concurrency: strip version from INSERT keys for auditable entities.
  //     // Version is used for the guard (ON CONFLICT path only, per OD4), not for INSERT/SET.
  //     const versionCol = findVersionColumn(meta);
  //     let expectedVersion: number | null = null;
  //     if (versionCol) {
  //       const versionValue = rec[versionCol.propertyKey];
  //       if (versionValue !== undefined && versionValue !== null) {
  //         expectedVersion = Number(versionValue);
  //       }
  //       keys = keys.filter((k) => k !== versionCol.propertyKey);
  //     }
  // 
  //     if (keys.length === 0) {
  //       throw new ValidationError("upsert: no columns to insert (all undefined?)");
  //     }
  // 
  //     for (const k of keys) {
  //       const sqlName = getColumnName(entity, k);
  //       if (!meta.columns[sqlName]) {
  //         throw new UnknownColumnError(`upsert: unknown column/property ${k}`);
  //       }
  //     }
  // 
  //     const now = new Date();
  //     const values: unknown[] = [];
  //     const colsSql: string[] = [];
  //     const params: string[] = [];
  // 
  //     for (const k of keys) {
  //       const sqlName = getColumnName(entity, k);
  //       const colMeta = meta.columns[sqlName];
  //       colsSql.push(quoteIdent(sqlName));
  //       const rawVal = rec[k] ?? null;
  //       const pgVal = colMeta ? jsValueToPgParam(rawVal, columnHintsFromMetaColumn(colMeta)) : rawVal;
  //       values.push(pgVal);
  //       params.push(`$${values.length}`);
  //     }
  // 
  //     // Add audit stamping for INSERT path
  //     if (auditable && actor !== undefined) {
  //       const createdAtCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.CREATED_AT);
  //       const createdByCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.CREATED_BY);
  //       const updatedAtCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_AT);
  //       const updatedByCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_BY);
  // 
  //       if (createdAtCol && !keys.includes(createdAtCol.propertyKey)) {
  //         colsSql.push(quoteIdent(createdAtCol.sqlName));
  //         values.push(now);
  //         params.push(`$${values.length}`);
  //       }
  //       if (createdByCol && !keys.includes(createdByCol.propertyKey)) {
  //         colsSql.push(quoteIdent(createdByCol.sqlName));
  //         values.push(actor);
  //         params.push(`$${values.length}`);
  //       }
  //       if (updatedAtCol && !keys.includes(updatedAtCol.propertyKey)) {
  //         colsSql.push(quoteIdent(updatedAtCol.sqlName));
  //         values.push(now);
  //         params.push(`$${values.length}`);
  //       }
  //       if (updatedByCol && !keys.includes(updatedByCol.propertyKey)) {
  //         colsSql.push(quoteIdent(updatedByCol.sqlName));
  //         values.push(actor);
  //         params.push(`$${values.length}`);
  //       }
  //     }
  // 
  //     // Build ON CONFLICT DO UPDATE SET — audit-aware
  //     const updateCols: string[] = [];
  //     const actorParamIdx = values.length + 1;
  //     values.push(actor);
  //     const nowParamIdx = values.length + 1;
  //     values.push(now);
  // 
  //     for (const k of keys) {
  //       const sqlName = getColumnName(entity, k);
  //       // Don't update the conflict target itself, created_at, or created_by on conflict
  //       const col = meta.columns[sqlName];
  //       if (sqlName === conflictTarget) continue;
  //       if (col?.auditableType === AuditableFieldType.CREATED_AT) continue;
  //       if (col?.auditableType === AuditableFieldType.CREATED_BY) continue;
  //       updateCols.push(`${quoteIdent(sqlName)} = EXCLUDED.${quoteIdent(sqlName)}`);
  //     }
  // 
  //     // Add audit stamping for UPDATE path
  //     if (auditable && actor !== undefined) {
  //       const updatedAtCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_AT);
  //       const updatedByCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_BY);
  //       const versionCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.VERSION);
  // 
  //       if (updatedAtCol) updateCols.push(`${quoteIdent(updatedAtCol.sqlName)} = $${nowParamIdx}`);
  //       if (updatedByCol) updateCols.push(`${quoteIdent(updatedByCol.sqlName)} = $${actorParamIdx}`);
  //       if (versionCol) updateCols.push(`${quoteIdent(versionCol.sqlName)} = ${table}.${quoteIdent(versionCol.sqlName)} + 1`);
  //     }
  // 
  //     const conflictCol = quoteIdent(conflictTarget);
  //     const sql = `INSERT INTO ${table} (${colsSql.join(", ")}) VALUES (${params.join(", ")}) ON CONFLICT (${conflictCol}) DO UPDATE SET ${updateCols.join(", ")} RETURNING *`;
  // 
  //     // Fetch old record for audit delta AND optimistic concurrency pre-check.
  //     // Runs for all auditable entities (not just when audit is enabled) because the
  //     // version guard needs to know if the row exists (ON CONFLICT path) or not (INSERT path).
  //     let oldRecord: Record<string, unknown> | null = null;
  //     if (auditable) {
  //       const conflictPropKey = Object.entries(meta.columns).find(([_, c]) => c.sqlName === conflictTarget)?.[1]?.propertyKey;
  //       const conflictValue = conflictPropKey ? rec[conflictPropKey] : null;
  //       if (conflictValue !== null && conflictValue !== undefined) {
  //         const oldSql = `SELECT * FROM ${table} WHERE ${conflictCol} = $1`;
  //         const oldResult = await this.db.query(oldSql, [conflictValue]);
  //         oldRecord = (oldResult.rows[0] as Record<string, unknown>) ?? null;
  //       }
  //     }
  // 
  //     // Optimistic concurrency guard — ON CONFLICT path only (row exists), per OD4.
  //     // INSERT path (row doesn't exist) skips the guard entirely.
  //     if (oldRecord && versionCol) {
  //       if (expectedVersion === null) {
  //         throw new MissingVersionError(
  //           `Auditable entity upsert with existing row requires a 'version' field; entity ${meta.entityClassName} is auditable but no version was provided.`,
  //         );
  //       }
  //       const dbVersion = Number(oldRecord[versionCol.sqlName]);
  //       if (dbVersion !== expectedVersion) {
  //         // PG raises ERR01 — same mechanism as update/delete/restore/hardDelete
  //         const raiseSql = `DO $$ BEGIN RAISE EXCEPTION 'Optimistic Concurrency Violation' USING ERRCODE = 'ERR01', DETAIL = 'The record exists but the provided version (${expectedVersion}) does not match the current version of ${meta.entityClassName}.'; END $$;`;
  //         await this.db.query(raiseSql);
  //       }
  //     }
  // 
  //     const result = await this.db.query(sql, values);
  //     const upserted = result.rows?.[0] as TEntity;
  // 
  //     // Write audit log (fire-and-forget) — INSERT if new, UPDATE if conflict
  //     if (auditable && options.audit && actor !== undefined) {
  //       const entityId = auditEntityId(upserted as Record<string, unknown>);
  //       const entityUuid = (upserted as any)["uuid"] as string | undefined ?? "";
  //       const newVersion = versionCol ? (upserted as any)[versionCol.propertyKey] as number : 1;
  //       const action = oldRecord ? AuditAction.UPDATE : AuditAction.INSERT;
  //       const delta = oldRecord
  //         ? calculateDeltaWithForcedFields(oldRecord, upserted as Record<string, unknown>, [])
  //         : calculateDelta({}, upserted as Record<string, unknown>);
  //       options.audit.writeAudit({
  //         entityClassName: meta.entityClassName,
  //         tableName: meta.tableName,
  //         entityId,
  //         entityUuid,
  //         action,
  //         changedAt: DAL_NOW,
  //         version: newVersion,
  //         changedBy: actor,
  //         delta,
  //       }).catch((err) => (options.logger ?? noopLogger).error("[DAL Audit Error]", err));
  //     }
  // 
  //     return upserted;
  //   }

  /** Update — auditable entity (actor required). */
  async update<TEntity extends object & IAuditableEntity, TResult = TEntity>(
    entity: EntityClass & { new (): TEntity },
    updates: Partial<Record<keyof TEntity & string, unknown>>,
    options: AuditableWriteOptions & MatchByOptions<TEntity>,
  ): Promise<TResult>;
  /** Update — non-auditable entity (actor rejected). */
  async update<TEntity extends object, TResult = TEntity>(
    entity: EntityClass & { new (): TEntity },
    updates: Partial<Record<keyof TEntity & string, unknown>>,
    options: WriteOptions & MatchByOptions<TEntity>,
  ): Promise<TResult>;
  async update<TEntity extends object, TResult = TEntity>(
    entity: EntityClass,
    updates: Partial<Record<keyof TEntity & string, unknown>>,
    options: (WriteOptions | AuditableWriteOptions) & MatchByOptions<TEntity>,
  ): Promise<TResult> {
    const meta = getEntityPersistenceMeta(entity);
    const table = getQualifiedTableName(entity);
    const { conditions: matchConds, remaining: remainingUpdates } = this.resolveMatchConditions(
      meta,
      updates as Record<string, unknown>,
      options.matchBy as string | readonly string[] | undefined,
    );
    const auditable = isAuditableEntity(meta);
    const actor = (options as AuditableWriteOptions).actor;
    assertWriteActor(meta, actor);

    // FLE (piece 4 Q4.1 ratified): an update touching secured columns must
    // know the key subject BEFORE sealing — uuid in the payload identity is
    // mandatory, matchBy alternatives stay valid only for non-secured
    // writes. And the write is multi-table topology: ONE transaction, via
    // the same lazy mini-tx mechanics (fires once — the recursion re-enters
    // tx-bound).
    const updateTouchesSecured = Object.keys(updates as Record<string, unknown>).some(
      (k) => meta.columns[getColumnName(entity, k)]?.fieldSecured === true,
    );
    if (updateTouchesSecured) {
      const subjectUuid = (updates as Record<string, unknown>)["uuid"];
      if (typeof subjectUuid !== "string" || subjectUuid.length === 0) {
        throw new FleSubjectRequiredError(
          `update: ${meta.entityClassName} secured-field writes require uuid in the payload identity — ` +
            `the per-record key subject must be known before sealing (piece 4 ratified)`,
        );
      }
      if (this.poolBound()) {
        return this.withSeqTx(options, (r) => r.update(entity as never, updates as never, options as never) as Promise<TResult>);
      }
    }

    // Seq-bound writes need atomic claim+update — pool-bound runs through
    // the lazy mini-tx; a tx-bound repo resolves inline below.
    const seqCols = this.seqBoundColumns(meta);
    const seqWrite =
      seqCols.length > 0 &&
      seqCols.some((c) => (remainingUpdates as Record<string, unknown>)[c.propertyKey] !== undefined);
    if (seqWrite) {
      if (actor === undefined) {
        throw new ValidationError(
          `update: seq-bound write on ${meta.entityClassName} requires options.actor — the counter claim is audited`,
        );
      }
      if (this.poolBound()) {
        return this.withSeqTx(options, (r) => r.update(entity as never, updates as never, options as never) as Promise<TResult>);
      }
    }

    // Optimistic concurrency: extract version from payload for auditable entities
    const versionCol = findVersionColumn(meta);
    const versionExtract = extractVersion(remainingUpdates, versionCol, meta.entityClassName);
    const expectedVersion = versionExtract?.expectedVersion ?? null;
    const finalUpdates = versionExtract?.remainingPayload ?? remainingUpdates;
    if (seqWrite) {
      await this.resolveSeqColumns(this.db, meta, finalUpdates as Record<string, unknown>, "update", actor!);
    }

    const setClauses: string[] = [];
    const values: unknown[] = [];

    // Add audit stamping
    if (auditable && actor !== undefined) {
      const updatedAtCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_AT);
      const updatedByCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_BY);

      if (updatedAtCol) {
        setClauses.push(`${quoteIdent(updatedAtCol.sqlName)} = ${DAL_NOW_SQL}`);
      }
      if (updatedByCol) {
        setClauses.push(`${quoteIdent(updatedByCol.sqlName)} = $${values.length + 1}`);
        values.push(actor);
      }
      if (versionCol) {
        setClauses.push(`${quoteIdent(versionCol.sqlName)} = ${quoteIdent(versionCol.sqlName)} + 1`);
      }
    }

    // FLE split: secured columns never enter the base SET clause — they are
    // held aside and re-sealed into the ext row after the base update.
    const fleUpdateSecured: SecuredWriteValue[] = [];
    const baseUpdates: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(finalUpdates as Record<string, unknown>)) {
      if (value === undefined) continue;
      const sqlNameProbe = getColumnName(entity, key);
      if (meta.columns[sqlNameProbe]?.fieldSecured === true) {
        fleUpdateSecured.push({ propertyKey: key, sqlName: sqlNameProbe, value });
      } else {
        baseUpdates[key] = value;
      }
    }

    // Secured hard-uniqueness (piece 12.3) — inside the write tx, before
    // the row moves. Self-exclusion: the row being rewritten legitimately
    // holds its own current values.
    if (fleUpdateSecured.length > 0) {
      // self-exclusion resolves the row's own uuid — the payload normally
      // carries it (the router matches by uuid); matchConds is the robust
      // fallback for matchBy paths. Absent both: the check degenerates to
      // the safe direction (phantom conflict, never a missed duplicate).
      const payloadUuid = (updates as Record<string, unknown>)["uuid"];
      const matchUuid = matchConds.find((c) => c.sqlName === "uuid")?.value;
      const selfUuid = typeof payloadUuid === "string" ? payloadUuid
        : typeof matchUuid === "string" ? matchUuid
        : undefined;
      await this.enforceSecuredUniqueness(
        entity,
        meta,
        fleUpdateSecured,
        selfUuid,
      );
    }

    // Add user-provided updates (version already stripped by extractVersion)
    let userFieldCount = 0;
    const paramRefByProp = new Map<string, string>();
    for (const [key, value] of Object.entries(baseUpdates)) {
      if (value === undefined) continue;
      const sqlName = getColumnName(entity, key);
      const colMeta = meta.columns[sqlName];
      if (!colMeta) {
        throw new UnknownColumnError(`update: unknown column/property ${key}`);
      }
      if (value === (DAL_NOW as unknown)) {
        if (!acceptsDalNow(colMeta)) {
          throw new ValidationError(`${meta.entityClassName}.${key}: DAL_NOW requires a timestamp column`);
        }
        setClauses.push(`${quoteIdent(sqlName)} = ${DAL_NOW_SQL}`);
        paramRefByProp.set(key, DAL_NOW_SQL);
        userFieldCount++;
        continue;
      }
      const ref = `$${values.length + 1}`;
      setClauses.push(`${quoteIdent(sqlName)} = ${ref}`);
      values.push(jsValueToPgParam(value, columnHintsFromMetaColumn(colMeta)));
      paramRefByProp.set(key, ref);
      userFieldCount++;
    }

    if (userFieldCount === 0 && fleUpdateSecured.length === 0) {
      throw new ValidationError("update: no fields to update");
    }

    // Identity conditions — pushed as one contiguous param block AFTER the
    // SET params. The same param indexes are shared by matched/t0/guard/
    // conflict/upd (single statement).
    const condParamStart = values.length + 1;
    for (const c of matchConds) {
      values.push(jsValueToPgParam(c.value, c.hints));
    }
    const matchWhere = identityWhere(matchConds, condParamStart);

    // Write-once freeze — the until-set lifecycle enforced WHERE the
    // pre-write row state exists (merged-record pattern: the write caller
    // supplies the row; the same rule surfaces at the validation boundary
    // via `checkEntityFields` `existing`). Absolute per contract: once a
    // write-once column holds a value ANY write touching it is rejected —
    // same-value rewrite and clearing included, no correction path.
    // A touch = payload key present with a defined value (`undefined`
    // never reaches the SET clause). The row load becomes UNCONDITIONAL
    // when a write-once column is touched — it must not piggyback the
    // audit-conditional fetch, or the freeze would depend on audit wiring.
    const writeOnceTouched = Object.values(meta.columns).filter(
      (c) =>
        c.writeMode === "once" &&
        (finalUpdates as Record<string, unknown>)[c.propertyKey] !== undefined,
    );

    // Fetch old record for audit delta (only if audit port is provided) —
    // or unconditionally when the freeze enforcement needs the row state.
    let oldRecord: Record<string, unknown> | null = null;
    if ((auditable && options.audit && actor !== undefined) || writeOnceTouched.length > 0) {
      const oldSql = `SELECT * FROM ${table} WHERE ${identityWhere(matchConds, 1)}`;
      const oldResult = await this.db.query(
        oldSql,
        matchConds.map((c) => jsValueToPgParam(c.value, c.hints)),
      );
      oldRecord = (oldResult.rows[0] as Record<string, unknown>) ?? null;
    }

    if (writeOnceTouched.length > 0 && oldRecord !== null) {
      const frozen = writeOnceTouched.filter((c) => {
        const cur = oldRecord[c.sqlName];
        return cur !== undefined && cur !== null && cur !== "";
      });
      if (frozen.length > 0) {
        throw new ValidationError(
          `update: write-once column${frozen.length > 1 ? "s" : ""} ${frozen
            .map((c) => `${meta.entityClassName}.${c.propertyKey}`)
            .join(", ")} already ${frozen.length > 1 ? "hold" : "holds"} a value — ` +
            `the write-once lifecycle is absolute (no correction path)`,
        );
      }
    }

    // Build WHERE clause with optional version guard for optimistic concurrency
    let whereClause = `WHERE ${matchWhere}`;
    if (expectedVersion !== null && versionCol) {
      const versionParamIndex = values.length + 1;
      values.push(expectedVersion);
      whereClause += ` AND ${quoteIdent(versionCol.sqlName)} = $${versionParamIndex}`;
    }

    // Unique-conflict reporting (ERR04/ERR05) — same CTE pattern as add().
    // Emitted ONLY when the payload writes at least one @Unique column:
    // predicates reference the attempted value ($n for payload columns,
    // t0.<col> — the target row's current value — for untouched columns of a
    // partially-covered composite group). The target row is self-excluded
    // (IS DISTINCT FROM $match). `NOT EXISTS (SELECT 1 FROM raised)` sits in
    // the UPDATE WHERE, so the raise fires while filtering the candidate row
    // — before any write; a stale version short-circuits to ERR01/ERR03 via
    // the existing zero-row disambiguation below.
    const uniquePredicates = this.uniqueConflictGroups(meta)
      .filter((g) => g.cols.some((c) => paramRefByProp.has(c.propertyKey)))
      .map((g) => {
        const keyRefs = g.cols.map((c) => {
          const ref = paramRefByProp.get(c.propertyKey) ?? `t0.${quoteIdent(c.sqlName)}`;
          return { sqlName: c.sqlName, ref };
        });
        return {
          name: g.name,
          // NULLS DISTINCT — a NULL attempted value never conflicts
          sql: keyRefs
            .map((k) => `t.${quoteIdent(k.sqlName)} IS NOT DISTINCT FROM ${k.ref} AND ${k.ref} IS NOT NULL`)
            .join(" AND "),
          keyRefs,
        };
      });

    const ret = buildReturningClause(entity, options.returning);
    let sql: string;

    // Multi-row safety net: `matched` counts every row the identity WHERE
    // would touch. If a selector somehow resolves to >1 row (metamodel bug,
    // race, enforcement bypassed upstream) `guard` raises ERR10 — the raise
    // aborts the whole statement so nothing is written (atomic).
    const guardCte = this.buildGuardCte(table, matchConds, condParamStart, matchWhere, "update");

    if (uniquePredicates.length === 0) {
      sql = `WITH ${guardCte},
upd AS (
  UPDATE ${table} SET ${setClauses.join(", ")} ${whereClause}
    AND NOT EXISTS (SELECT 1 FROM guard)
  ${ret.clause}
)
SELECT * FROM upd`;
    } else {
      const uuidSel = meta.columns["uuid"] ? `t.${quoteIdent("uuid")}` : "NULL";
      const deletedAtCol = Object.values(meta.columns).find(
        (c) => c.deletableType === DeletableFieldType.DELETED_AT,
      );
      const deletedSel = deletedAtCol ? `t.${quoteIdent(deletedAtCol.sqlName)}` : "NULL";
      const whereOr = uniquePredicates.map((p) => `(${p.sql})`).join("\n        OR ");
      const constraintCase = uniquePredicates
        .map((p) => `WHEN (${p.sql}) THEN ${escapeLiteral(p.name)}`)
        .join(" ");
      const keysCase = uniquePredicates
        .map(
          (p) =>
            `WHEN (${p.sql}) THEN jsonb_build_object(${p.keyRefs
              .map((k) => `${escapeLiteral(k.sqlName)}, ${k.ref}`)
              .join(", ")})`,
        )
        .join(" ");
      // `t0` is the target row ONLY when it passes the version guard —
      // `conflict` derives FROM t0, so a stale/vanished target yields an
      // empty conflict set: no raise fires, rowCount=0 falls into the
      // existing ERR01/ERR03/ERR10 disambiguation (ERR01 wins over ERR04/ERR05).
      const t0Guard =
        expectedVersion !== null && versionCol
          ? ` AND ${quoteIdent(versionCol.sqlName)} = $${values.length}`
          : "";
      sql = `WITH ${guardCte},
t0 AS (
  SELECT * FROM matched WHERE 1=1${t0Guard}
),
conflict AS (
  SELECT ${uuidSel} AS c_uuid, ${deletedSel} AS c_deleted_at,
         CASE ${constraintCase} END AS c_constraint,
         CASE ${keysCase} END AS c_keys
  FROM t0, ${table} t
  WHERE ${identitySelfExclusion(matchConds, condParamStart, "t")}
    AND (${whereOr})
  LIMIT 1
),
raised AS (
  SELECT public.pg_raise(
    ${this.conflictErrCode(entity, meta, "c.c_deleted_at", "c.c_constraint")},
    ${escapeLiteral(`update: unique constraint violation on ${meta.entityClassName}`)},
    jsonb_build_object(
      'entity', ${escapeLiteral(meta.entityClassName)},
      'table', ${escapeLiteral(`${meta.tableSchema}.${meta.tableName}`)},
      'uuid', c.c_uuid::text,
      'constraint', c.c_constraint,
      'keys', c.c_keys
    )::text
  ) AS _raised
  FROM conflict c
),
upd AS (
  UPDATE ${table} SET ${setClauses.join(", ")} ${whereClause}
    AND NOT EXISTS (SELECT 1 FROM raised)
  ${ret.clause}
)
SELECT * FROM upd`;
    }
    const result = await this.db.query(sql, values);

    if (result.rowCount === 0) {
      if (expectedVersion !== null && versionCol) {
        // Auditable entity with version guard — disambiguate ERR01 (version mismatch) vs ERR03 (row vanished) vs ERR10 (identity incoherence)
        await disambiguateZeroRows(this.db, table, matchConds, meta.entityClassName, expectedVersion, versionCol.sqlName);
      }
      // Non-auditable: still probe partial identity before declaring 404
      await this.assertNoPartialIdentity(table, matchConds, meta.entityClassName);
      throw new NotFoundError(
        `No ${table} found with ${matchConds.map((c) => `${c.sqlName} = ${String(c.value)}`).join(" AND ")}`,
      );
    }

    const updatedRaw = hydrateEntityRow(meta, result.rows[0] as Record<string, unknown>, ret.rowKeyToSqlName);
    const updated = remapReturningRow(updatedRaw, ret.rowKeyToSqlName);

    // FLE ext write (piece 4 ratified): re-seal with the SAME row-lifetime
    // key (resolveDek is get-or-create — never a rotation) and upsert the
    // ext row on the same tx channel. The old ciphertexts are captured for
    // the audit delta when auditing is in play — ciphertext→ciphertext,
    // plaintext never exists here.
    let fleUpdateSealed: SealedExtValues | undefined;
    let fleUpdateOldCiphers: Record<string, string | null> | undefined;
    if (fleUpdateSecured.length > 0) {
      const subject = String((updates as Record<string, unknown>)["uuid"]);
      const execute = (sql: string, params: unknown[]) =>
        this.db.query(sql, params) as Promise<{ rows: unknown[] }>;
      if (auditable && options.audit) {
        fleUpdateOldCiphers = await readExtRow({
          schema: meta.tableSchema,
          tableName: meta.tableName,
          subject,
          securedSqlNames: fleUpdateSecured.map((s) => s.sqlName),
          execute,
        });
      }
      fleUpdateSealed = await sealSecuredValues({
        schema: meta.tableSchema,
        subject,
        secured: fleUpdateSecured,
        custody: this.fleCustody,
        execute,
      });
      await writeExtRow({
        schema: meta.tableSchema,
        tableName: meta.tableName,
        subject,
        sealed: fleUpdateSealed,
        execute,
      });
      // RAM query index write-through — same contract as the create path.
      {
        const versionCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.VERSION);
        const stamped = versionCol ? BigInt((updated as Record<string, unknown>)[versionCol.sqlName] as bigint ?? 0) : undefined;
        ramIndexWriteThrough(
          meta.tableSchema,
          meta.tableName,
          subject,
          Object.fromEntries(fleUpdateSecured.map((s) => [s.propertyKey, s.value])),
          stamped,
        );
      }
    }

    // Write audit log (fire-and-forget)
    if (auditable && options.audit && actor !== undefined && oldRecord) {
      const entityId = auditEntityId(updated, oldRecord);
      const entityUuid = (updated["uuid"] as string | undefined) ?? "";
      const versionCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.VERSION);
      const newVersion = versionCol ? (updated[versionCol.sqlName] as bigint) : 1n;
      const forcedFields: string[] = [];
      const updatedAtCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_AT);
      const updatedByCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_BY);
      if (updatedAtCol) forcedFields.push(updatedAtCol.sqlName);
      if (updatedByCol) forcedFields.push(updatedByCol.sqlName);
      const delta = calculateDeltaWithForcedFields(
        oldRecord,
        { ...oldRecord, ...updated },
        forcedFields,
      );
      // FLE (piece 7 ratified): secured changes surface in the audit as
      // ciphertext→ciphertext — the change is evidence, plaintext never
      // exists here, shredding kills the whole history simultaneously.
      if (fleUpdateSealed) {
        for (const entry of fleUpdateSecured) {
          delta[entry.propertyKey] = {
            old: fleUpdateOldCiphers?.[entry.sqlName] ?? undefined,
            new: fleUpdateSealed.bySqlName[entry.sqlName],
          };
        }
      }
      applyWriteOnlyAuditDelta(meta, delta, Object.keys(finalUpdates as Record<string, unknown>));
      options.audit.writeAudit({
        entityClassName: meta.entityClassName,
        tableName: meta.tableName,
        // The audit trail lives BESIDE the audited entity (ratified
        // 2026-12-30): the entity's own resolved schema — public for shared
        // entities (one shared history, never per-service fragments), the
        // service primary for domain entities (identical to the legacy
        // resolution there — zero behavior change on that plane).
        tableSchema: meta.tableSchema,
        entityId,
        entityUuid,
        action: AuditAction.UPDATE,
        changedAt: DAL_NOW,
        entity_updated_at: entityUpdatedAt(meta, updated),
        version: newVersion,
        changedBy: actor,
        delta,
      }).catch((err) => {
        (options.logger ?? noopLogger).error("[DAL Audit Error]", err);
        reportAuditFailure({
          tableSchema: meta.tableSchema,
          tableName: meta.tableName,
          entityClassName: meta.entityClassName,
          action: AuditAction.UPDATE,
          error: err,
        });
      });
    }

    {
      const before = oldRecord ? eventSafeRecord(oldRecord) : null;
      const merged = eventSafeRecord({ ...oldRecord, ...updated });
      const evtForced = Object.values(meta.columns)
        .filter((c) => c.auditableType === AuditableFieldType.UPDATED_AT || c.auditableType === AuditableFieldType.UPDATED_BY)
        .map((c) => c.sqlName);
      this.emitEntityEvent(entity, meta, options, {
        action: "update",
        uuid: (updated["uuid"] as string | undefined) ?? "",
        version: versionCol ? (updated[versionCol.sqlName] as bigint) : undefined,
        before: oldRecord ?? null,
        after: merged,
        delta: before ? calculateDeltaWithForcedFields(before, merged, evtForced) : calculateDelta({}, merged),
      });
    }

    return finalizeReturningRow<TResult>(meta, ret, updatedRaw);
  }

  async delete<TEntity extends object & IAuditableEntity & IDeletableEntity, TResult = TEntity>(
    entity: EntityClass & { new (): TEntity },
    match: Partial<Record<keyof TEntity & string, unknown>>,
    options: AuditableWriteOptions & MatchByOptions<TEntity>,
  ): Promise<TResult>;
  /** Soft-delete — deletable but non-auditable entity (actor rejected). */
  async delete<TEntity extends object & IDeletableEntity, TResult = TEntity>(
    entity: EntityClass & { new (): TEntity },
    match: Partial<Record<keyof TEntity & string, unknown>>,
    options: WriteOptions & MatchByOptions<TEntity>,
  ): Promise<TResult>;
  async delete<TEntity extends object, TResult = TEntity>(
    entity: EntityClass,
    match: Partial<Record<keyof TEntity & string, unknown>>,
    options: (WriteOptions | AuditableWriteOptions) & MatchByOptions<TEntity>,
  ): Promise<TResult> {
    const meta = getEntityPersistenceMeta(entity);
    const table = getQualifiedTableName(entity);
    const { conditions: matchConds } = this.resolveMatchConditions(
      meta,
      match as Record<string, unknown>,
      options.matchBy as string | readonly string[] | undefined,
    );
    const auditable = isAuditableEntity(meta);
    const actor = (options as AuditableWriteOptions).actor;
    assertWriteActor(meta, actor);
    const isDeletable = Object.values(meta.columns).some((c) => c.isDeletable);
    if (!isDeletable) throw new Error(`Entity ${meta.entityClassName} has no @DeletableField — cannot soft delete`);

    // Optimistic concurrency: extract version from match payload for auditable entities
    const versionCol = findVersionColumn(meta);
    const versionExtract = extractVersion(match as Record<string, unknown>, versionCol, meta.entityClassName);
    const expectedVersion = versionExtract?.expectedVersion ?? null;

    const setClauses: string[] = [];
    const values: unknown[] = [];

    const deletedAtCol = Object.values(meta.columns).find((c) => c.deletableType === DeletableFieldType.DELETED_AT);
    const deletedByCol = Object.values(meta.columns).find((c) => c.deletableType === DeletableFieldType.DELETED_BY);
    const updatedAtCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_AT);
    const updatedByCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_BY);

    if (deletedAtCol) {
      setClauses.push(`${quoteIdent(deletedAtCol.sqlName)} = ${DAL_NOW_SQL}`);
    }
    if (deletedByCol && auditable && actor !== undefined) {
      setClauses.push(`${quoteIdent(deletedByCol.sqlName)} = $${values.length + 1}`);
      values.push(actor);
    }
    if (updatedAtCol && auditable && actor !== undefined) {
      setClauses.push(`${quoteIdent(updatedAtCol.sqlName)} = ${DAL_NOW_SQL}`);
    }
    if (updatedByCol && auditable && actor !== undefined) {
      setClauses.push(`${quoteIdent(updatedByCol.sqlName)} = $${values.length + 1}`);
      values.push(actor);
    }
    if (versionCol && auditable) {
      setClauses.push(`${quoteIdent(versionCol.sqlName)} = ${quoteIdent(versionCol.sqlName)} + 1`);
    }

    // @ReasonOf — transition reasons ride the SAME write: each resolved
    // `{field}_reason` column joins the SET clause, one statement, the
    // RETURNING delta captures it for the audit trail for free.
    for (const r of resolveReasonSets(meta, options.reasons)) {
      setClauses.push(`${quoteIdent(r.sqlName)} = $${values.length + 1}`);
      values.push(r.value);
    }

    const condParamStart = values.length + 1;
    for (const c of matchConds) {
      values.push(jsValueToPgParam(c.value, c.hints));
    }
    const matchWhere = identityWhere(matchConds, condParamStart);

    // Fetch old record for audit delta
    let oldRecord: Record<string, unknown> | null = null;
    if (auditable && options.audit && actor !== undefined) {
      const oldSql = `SELECT * FROM ${table} WHERE ${identityWhere(matchConds, 1)}`;
      const oldResult = await this.db.query(
        oldSql,
        matchConds.map((c) => jsValueToPgParam(c.value, c.hints)),
      );
      oldRecord = (oldResult.rows[0] as Record<string, unknown>) ?? null;
    }

    // Build WHERE clause with optional version guard for optimistic concurrency
    let whereClause = `WHERE ${matchWhere}`;
    if (expectedVersion !== null && versionCol) {
      const versionParamIndex = values.length + 1;
      values.push(expectedVersion);
      whereClause += ` AND ${quoteIdent(versionCol.sqlName)} = $${versionParamIndex}`;
    }

    const ret = buildReturningClause(entity, options.returning);
    const sql = `WITH ${this.buildGuardCte(table, matchConds, condParamStart, matchWhere, "delete")},
w AS (
  UPDATE ${table} SET ${setClauses.join(", ")} ${whereClause}
    AND NOT EXISTS (SELECT 1 FROM guard)
  ${ret.clause}
)
SELECT * FROM w`;
    const result = await this.db.query(sql, values);

    if (result.rowCount === 0) {
      if (expectedVersion !== null && versionCol) {
        await disambiguateZeroRows(this.db, table, matchConds, meta.entityClassName, expectedVersion, versionCol.sqlName);
      }
      await this.assertNoPartialIdentity(table, matchConds, meta.entityClassName);
      throw new NotFoundError(
        `No ${table} found with ${matchConds.map((c) => `${c.sqlName} = ${String(c.value)}`).join(" AND ")}`,
      );
    }

    const deletedRaw = hydrateEntityRow(meta, result.rows[0] as Record<string, unknown>, ret.rowKeyToSqlName);
    const deleted = remapReturningRow(deletedRaw, ret.rowKeyToSqlName);

    // Write audit log (fire-and-forget)
    if (auditable && options.audit && actor !== undefined && oldRecord) {
      const entityId = auditEntityId(deleted, oldRecord);
      const entityUuid = (deleted["uuid"] as string | undefined) ?? "";
      const newVersion = versionCol ? (deleted[versionCol.sqlName] as bigint) : 1n;
      const forcedFields: string[] = [];
      if (deletedAtCol) forcedFields.push(deletedAtCol.sqlName);
      if (deletedByCol) forcedFields.push(deletedByCol.sqlName);
      if (updatedAtCol) forcedFields.push(updatedAtCol.sqlName);
      if (updatedByCol) forcedFields.push(updatedByCol.sqlName);
      const delta = calculateDeltaWithForcedFields(
        oldRecord,
        { ...oldRecord, ...deleted },
        forcedFields,
      );
      options.audit.writeAudit({
        entityClassName: meta.entityClassName,
        tableName: meta.tableName,
        // The audit trail lives BESIDE the audited entity (ratified
        // 2026-12-30): the entity's own resolved schema — public for shared
        // entities (one shared history, never per-service fragments), the
        // service primary for domain entities (identical to the legacy
        // resolution there — zero behavior change on that plane).
        tableSchema: meta.tableSchema,
        entityId,
        entityUuid,
        action: AuditAction.SOFT_DELETE,
        changedAt: DAL_NOW,
        entity_updated_at: entityUpdatedAt(meta, deleted),
        version: newVersion,
        changedBy: actor,
        delta,
      }).catch((err) => {
        (options.logger ?? noopLogger).error("[DAL Audit Error]", err);
        reportAuditFailure({
          tableSchema: meta.tableSchema,
          tableName: meta.tableName,
          entityClassName: meta.entityClassName,
          action: AuditAction.SOFT_DELETE,
          error: err,
        });
      });
    }

    {
      const before = oldRecord ? eventSafeRecord(oldRecord) : null;
      const merged = eventSafeRecord({ ...oldRecord, ...deleted });
      const evtForced = [deletedAtCol, deletedByCol, updatedAtCol, updatedByCol]
        .filter((c) => c !== undefined)
        .map((c) => c.sqlName);
      this.emitEntityEvent(entity, meta, options, {
        action: "delete",
        uuid: (deleted["uuid"] as string | undefined) ?? "",
        version: versionCol ? (deleted[versionCol.sqlName] as bigint) : undefined,
        before: oldRecord ?? null,
        after: merged,
        delta: before ? calculateDeltaWithForcedFields(before, merged, evtForced) : calculateDelta({}, merged),
      });
    }

    return finalizeReturningRow<TResult>(meta, ret, deletedRaw);
  }

  /** Restore — auditable+deletable entity (actor required). */
  async restore<TEntity extends object & IAuditableEntity & IDeletableEntity, TResult = TEntity>(
    entity: EntityClass & { new (): TEntity },
    match: Partial<Record<keyof TEntity & string, unknown>>,
    options: AuditableWriteOptions & MatchByOptions<TEntity>,
  ): Promise<TResult>;
  /** Restore — deletable but non-auditable entity (actor rejected). */
  async restore<TEntity extends object & IDeletableEntity, TResult = TEntity>(
    entity: EntityClass & { new (): TEntity },
    match: Partial<Record<keyof TEntity & string, unknown>>,
    options: WriteOptions & MatchByOptions<TEntity>,
  ): Promise<TResult>;
  async restore<TEntity extends object, TResult = TEntity>(
    entity: EntityClass,
    match: Partial<Record<keyof TEntity & string, unknown>>,
    options: (WriteOptions | AuditableWriteOptions) & MatchByOptions<TEntity>,
  ): Promise<TResult> {
    const meta = getEntityPersistenceMeta(entity);
    const table = getQualifiedTableName(entity);
    const { conditions: matchConds } = this.resolveMatchConditions(
      meta,
      match as Record<string, unknown>,
      options.matchBy as string | readonly string[] | undefined,
    );
    const auditable = isAuditableEntity(meta);
    const actor = (options as AuditableWriteOptions).actor;
    assertWriteActor(meta, actor);
    const isDeletable = Object.values(meta.columns).some((c) => c.isDeletable);
    if (!isDeletable) throw new Error(`Entity ${meta.entityClassName} has no @DeletableField — cannot restore`);

    // Optimistic concurrency: extract version from match payload for auditable entities
    const versionCol = findVersionColumn(meta);
    const versionExtract = extractVersion(match as Record<string, unknown>, versionCol, meta.entityClassName);
    const expectedVersion = versionExtract?.expectedVersion ?? null;

    const setClauses: string[] = [];
    const values: unknown[] = [];

    const deletedAtCol = Object.values(meta.columns).find((c) => c.deletableType === DeletableFieldType.DELETED_AT);
    const deletedByCol = Object.values(meta.columns).find((c) => c.deletableType === DeletableFieldType.DELETED_BY);
    const updatedAtCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_AT);
    const updatedByCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_BY);

    if (deletedAtCol) {
      setClauses.push(`${quoteIdent(deletedAtCol.sqlName)} = NULL`);
    }
    if (deletedByCol) {
      setClauses.push(`${quoteIdent(deletedByCol.sqlName)} = NULL`);
    }
    if (updatedAtCol && auditable && actor !== undefined) {
      setClauses.push(`${quoteIdent(updatedAtCol.sqlName)} = ${DAL_NOW_SQL}`);
    }
    if (updatedByCol && auditable && actor !== undefined) {
      setClauses.push(`${quoteIdent(updatedByCol.sqlName)} = $${values.length + 1}`);
      values.push(actor);
    }
    if (versionCol && auditable) {
      setClauses.push(`${quoteIdent(versionCol.sqlName)} = ${quoteIdent(versionCol.sqlName)} + 1`);
    }

    // @ReasonOf — transition reasons ride the SAME write: each resolved
    // `{field}_reason` column joins the SET clause, one statement, the
    // RETURNING delta captures it for the audit trail for free.
    for (const r of resolveReasonSets(meta, options.reasons)) {
      setClauses.push(`${quoteIdent(r.sqlName)} = $${values.length + 1}`);
      values.push(r.value);
    }

    const condParamStart = values.length + 1;
    for (const c of matchConds) {
      values.push(jsValueToPgParam(c.value, c.hints));
    }
    const matchWhere = identityWhere(matchConds, condParamStart);

    // Fetch old record for audit delta
    let oldRecord: Record<string, unknown> | null = null;
    if (auditable && options.audit && actor !== undefined) {
      const oldSql = `SELECT * FROM ${table} WHERE ${identityWhere(matchConds, 1)}`;
      const oldResult = await this.db.query(
        oldSql,
        matchConds.map((c) => jsValueToPgParam(c.value, c.hints)),
      );
      oldRecord = (oldResult.rows[0] as Record<string, unknown>) ?? null;
    }

    // Build WHERE clause with optional version guard for optimistic concurrency
    let whereClause = `WHERE ${matchWhere}`;
    if (expectedVersion !== null && versionCol) {
      const versionParamIndex = values.length + 1;
      values.push(expectedVersion);
      whereClause += ` AND ${quoteIdent(versionCol.sqlName)} = $${versionParamIndex}`;
    }

    const ret = buildReturningClause(entity, options.returning);
    const sql = `WITH ${this.buildGuardCte(table, matchConds, condParamStart, matchWhere, "restore")},
w AS (
  UPDATE ${table} SET ${setClauses.join(", ")} ${whereClause}
    AND NOT EXISTS (SELECT 1 FROM guard)
  ${ret.clause}
)
SELECT * FROM w`;
    const result = await this.db.query(sql, values);

    if (result.rowCount === 0) {
      if (expectedVersion !== null && versionCol) {
        await disambiguateZeroRows(this.db, table, matchConds, meta.entityClassName, expectedVersion, versionCol.sqlName);
      }
      await this.assertNoPartialIdentity(table, matchConds, meta.entityClassName);
      throw new NotFoundError(
        `No ${table} found with ${matchConds.map((c) => `${c.sqlName} = ${String(c.value)}`).join(" AND ")}`,
      );
    }

    const restoredRaw = hydrateEntityRow(meta, result.rows[0] as Record<string, unknown>, ret.rowKeyToSqlName);
    const restored = remapReturningRow(restoredRaw, ret.rowKeyToSqlName);

    // Write audit log (fire-and-forget)
    if (auditable && options.audit && actor !== undefined && oldRecord) {
      const entityId = auditEntityId(restored, oldRecord);
      const entityUuid = (restored["uuid"] as string | undefined) ?? "";
      const newVersion = versionCol ? (restored[versionCol.sqlName] as bigint) : 1n;
      const forcedFields: string[] = [];
      if (deletedAtCol) forcedFields.push(deletedAtCol.sqlName);
      if (deletedByCol) forcedFields.push(deletedByCol.sqlName);
      if (updatedAtCol) forcedFields.push(updatedAtCol.sqlName);
      if (updatedByCol) forcedFields.push(updatedByCol.sqlName);
      const delta = calculateDeltaWithForcedFields(
        oldRecord,
        { ...oldRecord, ...restored },
        forcedFields,
      );
      options.audit.writeAudit({
        entityClassName: meta.entityClassName,
        tableName: meta.tableName,
        // The audit trail lives BESIDE the audited entity (ratified
        // 2026-12-30): the entity's own resolved schema — public for shared
        // entities (one shared history, never per-service fragments), the
        // service primary for domain entities (identical to the legacy
        // resolution there — zero behavior change on that plane).
        tableSchema: meta.tableSchema,
        entityId,
        entityUuid,
        action: AuditAction.RESTORE,
        changedAt: DAL_NOW,
        entity_updated_at: entityUpdatedAt(meta, restored),
        version: newVersion,
        changedBy: actor,
        delta,
      }).catch((err) => {
        (options.logger ?? noopLogger).error("[DAL Audit Error]", err);
        reportAuditFailure({
          tableSchema: meta.tableSchema,
          tableName: meta.tableName,
          entityClassName: meta.entityClassName,
          action: AuditAction.RESTORE,
          error: err,
        });
      });
    }

    {
      const before = oldRecord ? eventSafeRecord(oldRecord) : null;
      const merged = eventSafeRecord({ ...oldRecord, ...restored });
      const evtForced = [deletedAtCol, deletedByCol, updatedAtCol, updatedByCol]
        .filter((c) => c !== undefined)
        .map((c) => c.sqlName);
      this.emitEntityEvent(entity, meta, options, {
        action: "restore",
        uuid: (restored["uuid"] as string | undefined) ?? "",
        version: versionCol ? (restored[versionCol.sqlName] as bigint) : undefined,
        before: oldRecord ?? null,
        after: merged,
        delta: before ? calculateDeltaWithForcedFields(before, merged, evtForced) : calculateDelta({}, merged),
      });
    }

    return finalizeReturningRow<TResult>(meta, ret, restoredRaw);
  }

  /** Hard-delete — auditable entity (actor required for audit log). */
  async hardDelete<TEntity extends object & IAuditableEntity, TResult = TEntity>(
    entity: EntityClass & { new (): TEntity },
    match: Partial<Record<keyof TEntity & string, unknown>>,
    options: AuditableWriteOptions & MatchByOptions<TEntity>,
  ): Promise<TResult>;
  /** Hard-delete — non-auditable entity (actor rejected). */
  async hardDelete<TEntity extends object, TResult = TEntity>(
    entity: EntityClass & { new (): TEntity },
    match: Partial<Record<keyof TEntity & string, unknown>>,
    options: WriteOptions & MatchByOptions<TEntity>,
  ): Promise<TResult>;
  async hardDelete<TEntity extends object, TResult = TEntity>(
    entity: EntityClass,
    match: Partial<Record<keyof TEntity & string, unknown>>,
    options: (WriteOptions | AuditableWriteOptions) & MatchByOptions<TEntity>,
  ): Promise<TResult> {
    const meta = getEntityPersistenceMeta(entity);
    const table = getQualifiedTableName(entity);
    const { conditions: matchConds } = this.resolveMatchConditions(
      meta,
      match as Record<string, unknown>,
      options.matchBy as string | readonly string[] | undefined,
    );
    const auditable = isAuditableEntity(meta);
    const actor = (options as AuditableWriteOptions).actor;
    assertWriteActor(meta, actor);

    // Optimistic concurrency: extract version from match payload for auditable entities
    const versionCol = findVersionColumn(meta);
    const versionExtract = extractVersion(match as Record<string, unknown>, versionCol, meta.entityClassName);
    const expectedVersion = versionExtract?.expectedVersion ?? null;

    const values: unknown[] = matchConds.map((c) =>
      jsValueToPgParam(c.value, c.hints),
    );
    const matchWhere = identityWhere(matchConds, 1);

    // Fetch old record for audit delta before deleting
    let oldRecord: Record<string, unknown> | null = null;
    if (auditable && options.audit && actor !== undefined) {
      const oldSql = `SELECT * FROM ${table} WHERE ${matchWhere}`;
      const oldResult = await this.db.query(oldSql, values);
      oldRecord = (oldResult.rows[0] as Record<string, unknown>) ?? null;
    }

    // Build WHERE clause with optional version guard for optimistic concurrency
    let whereClause = `WHERE ${matchWhere}`;
    if (expectedVersion !== null && versionCol) {
      values.push(expectedVersion);
      whereClause += ` AND ${quoteIdent(versionCol.sqlName)} = $${values.length}`;
    }

    const ret = buildReturningClause(entity, options.returning);
    // FLE purge shredding (piece 9 ratified): purging a secured record destroys
    // its key in the SAME atomic statement — data-modifying CTEs share one
    // snapshot and commit together by construction, so a purge can never
    // leave a decryptable orphan behind. The CTE fires only for entities
    // carrying secured columns; schemas hosting them carry crypto_keys by
    // the FLE schema-diff contract. "uuid" is always present in w:
    // buildReturningClause emits it visible (default) or hidden (fields).
    const hasSecuredColumns = Object.values(meta.columns).some((c) => c.fieldSecured === true);
    const shredCte = hasSecuredColumns
      ? `,
fle_shred AS (
  UPDATE ${quoteIdent(meta.tableSchema)}."crypto_keys" SET wrapped_dek = NULL, destroyed_at = now()
  WHERE subject_id IN (SELECT "uuid"::text FROM w) AND destroyed_at IS NULL
)`
      : "";
    const sql = `WITH ${this.buildGuardCte(table, matchConds, 1, matchWhere, "hardDelete")},
w AS (
  DELETE FROM ${table} ${whereClause}
    AND NOT EXISTS (SELECT 1 FROM guard)
  ${ret.clause}
)${shredCte}
SELECT * FROM w`;
    const result = await this.db.query(sql, values);

    if (result.rowCount === 0) {
      if (expectedVersion !== null && versionCol) {
        await disambiguateZeroRows(this.db, table, matchConds, meta.entityClassName, expectedVersion, versionCol.sqlName);
      }
      await this.assertNoPartialIdentity(table, matchConds, meta.entityClassName);
      throw new NotFoundError(
        `No ${table} found with ${matchConds.map((c) => `${c.sqlName} = ${String(c.value)}`).join(" AND ")}`,
      );
    }

    // Write audit log (fire-and-forget) — delta is old=full record, new=empty
    if (auditable && options.audit && actor !== undefined && oldRecord) {
      const entityId = auditEntityId(oldRecord);
      const entityUuid = (oldRecord["uuid"] as string | undefined) ?? "";
      const versionCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.VERSION);
      const oldVersion = versionCol ? (oldRecord[versionCol.sqlName] as bigint) : 1n;
      const delta: Record<string, { old: unknown; new: unknown }> = {};
      for (const key of Object.keys(oldRecord)) {
        const val = oldRecord[key];
        // Convert bigint to number for JSON serialization
        const oldVal = typeof val === "bigint" ? Number(val) : val;
        delta[key] = { old: oldVal, new: null };
      }
      applyWriteOnlyAuditDelta(meta, delta, []);
      options.audit.writeAudit({
        entityClassName: meta.entityClassName,
        tableName: meta.tableName,
        // The audit trail lives BESIDE the audited entity (ratified
        // 2026-12-30): the entity's own resolved schema — public for shared
        // entities (one shared history, never per-service fragments), the
        // service primary for domain entities (identical to the legacy
        // resolution there — zero behavior change on that plane).
        tableSchema: meta.tableSchema,
        entityId,
        entityUuid,
        action: AuditAction.HARD_DELETE,
        changedAt: DAL_NOW,
        version: oldVersion,
        changedBy: actor,
        delta,
      }).catch((err) => {
        (options.logger ?? noopLogger).error("[DAL Audit Error]", err);
        reportAuditFailure({
          tableSchema: meta.tableSchema,
          tableName: meta.tableName,
          entityClassName: meta.entityClassName,
          action: AuditAction.HARD_DELETE,
          error: err,
        });
      });
    }

    {
      const purgedRow = remapReturningRow(result.rows[0] as Record<string, unknown>, ret.rowKeyToSqlName);
      const before = oldRecord ? eventSafeRecord(oldRecord) : null;
      const evtDelta: Record<string, { old: unknown; new: unknown }> | null = before
        ? Object.fromEntries(Object.keys(before).map((k) => [k, { old: before[k], new: null }]))
        : null;
      this.emitEntityEvent(entity, meta, options, {
        action: "purge",
        uuid: (purgedRow["uuid"] as string | undefined) ?? (oldRecord?.["uuid"] as string | undefined) ?? "",
        version: versionCol ? (purgedRow[versionCol.sqlName] as bigint | undefined) ?? (oldRecord?.[versionCol.sqlName] as bigint | undefined) : undefined,
        before: oldRecord ?? null,
        after: purgedRow,
        delta: evtDelta,
      });
    }

    // RETURNING yields the row as it was before the physical delete.
    return finalizeReturningRow<TResult>(meta, ret, result.rows[0] as Record<string, unknown>);
  }

  // ─── Clone ─────────────────────────────────────────────────────────────────

  /**
   * Clone an entity record by UUID.
   *
   * Fetches the source record (including soft-deleted), builds a new row with:
   * - PK column excluded (DB auto-generates)
   * - Unique columns excluded (including uuid — a new uuid is generated)
   * - @CloneField column set to sourceUuid
   * - Audit fields reset (created_at=now, created_by=actor, updated_at=now, updated_by=actor, version=1)
   * - Deletable fields reset (deleted_at=null, deleted_by=null)
   * - All other fields copied from source
   *
   * Writes an audit row with action `CLONE` (not INSERT) — version history
   * MUST distinguish "created via clone" from "created via form". The delta
   * is the full new record (same shape as INSERT), and `cloned_from` carries
   * the source uuid.
   */
  async clone<TEntity extends object & IAuditableEntity & IClonableEntity>(
    entity: EntityClass & { new (): TEntity },
    sourceUuid: string,
    options: AuditableWriteOptions,
  ): Promise<TEntity> {
    const meta = getEntityPersistenceMeta(entity);
    const table = getQualifiedTableName(entity);
    const actor = options.actor;

    // FLE (piece 4.6 ratified): cloning a secured entity means open-source
    // + re-seal under the clone's own fresh key — multi-table topology in
    // ONE transaction, via the same lazy mini-tx mechanics.
    const cloneTouchesSecured = Object.values(meta.columns).some((c) => c.fieldSecured === true);

    // Seq-bound columns are @Unique — skipped by the copy loop below — so
    // the clone ALLOCATES a fresh value per bound column (a clone never
    // shares the source's unique code). Claim + INSERT share one tx.
    const seqCols = this.seqBoundColumns(meta);
    if (seqCols.length > 0 || cloneTouchesSecured) {
      if (seqCols.length > 0 && actor === undefined) {
        throw new ValidationError(
          `clone: seq-bound write on ${meta.entityClassName} requires options.actor — the counter claim is audited`,
        );
      }
      if (this.poolBound()) {
        return this.withSeqTx(options, (r) => r.clone(entity, sourceUuid, options) as Promise<TEntity>);
      }
    }

    // Find the uuid column (marked with @Unique or named 'uuid')
    const uuidColEntry = Object.entries(meta.columns).find(
      ([name, col]) => name === "uuid" || col.isUnique,
    );
    if (!uuidColEntry) throw new Error(`Entity ${meta.entityClassName} has no uuid column`);
    const uuidColMeta = uuidColEntry[1];

    // Fetch source record (including soft-deleted — clone can target deleted records)
    const sourceSql = `SELECT * FROM ${table} WHERE ${quoteIdent(uuidColMeta.sqlName)} = $1`;
    const sourceResult = await this.db.query(sourceSql, [sourceUuid]);
    if (sourceResult.rowCount === 0) {
      throw new NotFoundError(`Source record not found with uuid ${sourceUuid}`);
    }
    const sourceRecord = sourceResult.rows[0] as Record<string, unknown>;

    // Build the cloned record
    const clonedRecord: Record<string, unknown> = {};
    const newUuid = newUuidV7();

    for (const [, colMeta] of Object.entries(meta.columns)) {
      const sqlName = colMeta.sqlName;

      // Skip excluded fields: PK, unique, clone-tracking
      if (colMeta.isKey || colMeta.isUnique || colMeta.isClone) continue;

      // FLE: secured columns never live in the base table — copying them
      // here would break the INSERT and leak topology. They are re-sealed
      // into the clone's ext row below, never verbatim-copied.
      if (colMeta.fieldSecured === true) continue;

      // Reset audit fields
      if (colMeta.isAuditable) {
        switch (colMeta.auditableType) {
          case AuditableFieldType.CREATED_AT:
          case AuditableFieldType.UPDATED_AT:
            clonedRecord[sqlName] = DAL_NOW;
            continue;
          case AuditableFieldType.CREATED_BY:
          case AuditableFieldType.UPDATED_BY:
            clonedRecord[sqlName] = actor;
            continue;
          case AuditableFieldType.VERSION:
            clonedRecord[sqlName] = 1;
            continue;
        }
      }

      // Reset deletable fields
      if (colMeta.isDeletable) {
        clonedRecord[sqlName] = null;
        continue;
      }

      // Copy all other fields from source
      if (sourceRecord[sqlName] !== undefined) {
        clonedRecord[sqlName] = sourceRecord[sqlName];
      }
    }

    // Set the new UUID
    clonedRecord[uuidColMeta.sqlName] = newUuid;

    // Set the clone-tracking field to source UUID, and stamp the
    // immutable clone-audit pair (cloned_at / cloned_by) when declared —
    // mirror of the CLONE audit-trail row the entity may emit below.
    const cloneField = Object.values(meta.columns).find((c) => c.isClone);
    if (cloneField) {
      clonedRecord[cloneField.sqlName] = sourceUuid;
    }
    const clonedAtField = Object.values(meta.columns).find((c) => c.cloneType === CloneFieldType.CLONED_AT);
    if (clonedAtField) {
      clonedRecord[clonedAtField.sqlName] = DAL_NOW;
    }
    const clonedByField = Object.values(meta.columns).find((c) => c.cloneType === CloneFieldType.CLONED_BY);
    if (clonedByField && actor !== undefined) {
      clonedRecord[clonedByField.sqlName] = actor;
    }

    // Allocate fresh sequence values for bound columns (skipped by the
    // unique-copy loop above) — inside the same tx as the INSERT.
    for (const col of seqCols) {
      const spec = await this.sequenceSpecFor(this.db, col.seqBound!, null, actor!);
      [clonedRecord[col.sqlName]] = await this.allocateAndRender(this.db, spec, col.length, 1, actor!);
    }

    // Build and execute INSERT — sentinel values render as SQL literals
    // and drop out of the bound-parameter list.
    const columns = Object.keys(clonedRecord);
    const rawValues = Object.values(clonedRecord);
    const values: unknown[] = [];
    const placeholders = rawValues
      .map((v) => (v === (DAL_NOW as unknown) ? DAL_NOW_SQL : `$${values.push(v)}`))
      .join(", ");
    const columnNames = columns.map((c) => quoteIdent(c)).join(", ");

    const ret = buildReturningClause(entity, options.returning);
    const insertSql = `INSERT INTO ${table} (${columnNames}) VALUES (${placeholders}) ${ret.clause}`;
    const insertResult = await this.db.query(insertSql, values);

    if (insertResult.rowCount === 0) {
      throw new Error(`Failed to clone record for ${meta.tableName}`);
    }

    // Audit the clone as `CLONE` (fire-and-forget) — full-row delta like
    // INSERT, plus `cloned_from` already carries the source uuid.
    const insertedRow = hydrateEntityRow(meta, insertResult.rows[0] as Record<string, unknown>, ret.rowKeyToSqlName);

    // FLE clone re-seal (piece 2/4.6 ratified — clone = re-seal, never a
    // ciphertext copy): open the source ext row with the SOURCE subject key,
    // re-seal the plaintext under the CLONE's own fresh key, write the
    // clone's ext row — all in this same transaction.
    let fleCloneSealed: SealedExtValues | undefined;
    const fleCloneSecuredCols = Object.values(meta.columns).filter((c) => c.fieldSecured === true);
    if (cloneTouchesSecured && fleCloneSecuredCols.length > 0) {
      const execute = (sql: string, params: unknown[]) =>
        this.db.query(sql, params) as Promise<{ rows: unknown[] }>;
      const securedSqlNames = fleCloneSecuredCols.map((c) => c.sqlName);
      const sourceCiphers = await readExtRow({
        schema: meta.tableSchema,
        tableName: meta.tableName,
        subject: sourceUuid,
        securedSqlNames,
        execute,
      });
      const sourceDek = this.fleCustody
        ? await this.fleCustody.resolveDek({ schema: meta.tableSchema, subject: sourceUuid, execute })
        : undefined;
      const opened = sourceDek ? openSealedValues(sourceDek, sourceCiphers) : {};
      const cloneSecured: SecuredWriteValue[] = fleCloneSecuredCols.map((c) => ({
        propertyKey: c.propertyKey,
        sqlName: c.sqlName,
        value: opened[c.sqlName] ?? null,
      }));
      fleCloneSealed = await sealSecuredValues({
        schema: meta.tableSchema,
        subject: newUuid,
        secured: cloneSecured,
        custody: this.fleCustody,
        execute,
      });
      await writeExtRow({
        schema: meta.tableSchema,
        tableName: meta.tableName,
        subject: newUuid,
        sealed: fleCloneSealed,
        execute,
      });
    }

    if (options.audit && actor !== undefined) {
      const delta = calculateDelta({}, insertedRow);
      // FLE (piece 7): the clone's secured values surface as ciphertext in
      // the audit — re-sealed representation, never plaintext.
      if (fleCloneSealed) {
        for (const [prop, cipher] of Object.entries(fleCloneSealed.byPropertyKey)) {
          delta[prop] = { old: undefined, new: cipher };
        }
      }
      applyWriteOnlyAuditDelta(
        meta,
        delta,
        Object.values(meta.columns)
          .filter((c) => c.writeMode === "only" && c.sqlName in clonedRecord)
          .map((c) => c.propertyKey),
      );
      options.audit.writeAudit({
        entityClassName: meta.entityClassName,
        tableName: meta.tableName,
        entityId: auditEntityId(insertedRow),
        entityUuid: newUuid,
        action: AuditAction.CLONE,
        changedAt: DAL_NOW,
        version: 1n,
        changedBy: actor,
        delta,
      }).catch((err) => {
        (options.logger ?? noopLogger).error("[DAL Audit Error]", err);
        reportAuditFailure({
          tableSchema: meta.tableSchema,
          tableName: meta.tableName,
          entityClassName: meta.entityClassName,
          action: AuditAction.CLONE,
          error: err,
        });
      });
    }

    this.emitEntityEvent(entity, meta, options, {
      action: "duplicate",
      uuid: newUuid,
      version: 1n,
      before: null,
      after: remapReturningRow(insertedRow, ret.rowKeyToSqlName),
      delta: calculateDelta({}, remapReturningRow(insertedRow, ret.rowKeyToSqlName)),
    });

    return finalizeReturningRow<TEntity>(meta, ret, insertedRow);
  }

  // ─── Bulk ops ──────────────────────────────────────────────────────────────

  /**
   * Bulk add — auditable entity (actor required).
   *
   * @remarks No optimistic concurrency control — INSERT does not need version
   * guards since there is no existing record to compare against.
   * TODO: if a conflict-target upsert variant is added, version guards must be
   * implemented the same way as the single `upsert` method.
   */
  async addMany<TEntity extends object & IAuditableEntity>(
    entity: EntityClass & { new (): TEntity },
    rows: Array<Partial<Record<keyof TEntity & string, unknown>>>,
    options: AuditableWriteOptions & BulkOptions,
  ): Promise<BulkResult>;
  /** Bulk add — non-auditable entity (actor rejected). */
  async addMany<TEntity extends object>(
    entity: EntityClass & { new (): TEntity },
    rows: Array<Partial<Record<keyof TEntity & string, unknown>>>,
    options: WriteOptions & BulkOptions,
  ): Promise<BulkResult>;
  async addMany<TEntity extends object>(
    entity: EntityClass,
    rows: Array<Partial<Record<keyof TEntity & string, unknown>>>,
    options: (WriteOptions | AuditableWriteOptions) & BulkOptions,
  ): Promise<BulkResult> {
    if (rows.length === 0) return { received: 0, affected: 0 };
    const meta = getEntityPersistenceMeta(entity);

    // FLE bulk interception (piece 4 ratified): crypto app-side BEFORE rows
    // enter the temp-table machinery. Wrapper recursion — the stripped rows
    // re-enter this method and fall through to the base path, so the set-based
    // atomicity machinery is reused untouched and the whole op rides ONE tx.
    const fleSecuredCols = Object.values(meta.columns).filter((c) => c.fieldSecured);
    const rowSecured = (row: Record<string, unknown>): boolean =>
      Object.keys(row).some((k) => meta.columns[getColumnName(entity, k)]?.fieldSecured && row[k] !== undefined);
    if (fleSecuredCols.length > 0 && rows.some((r) => rowSecured(r as Record<string, unknown>))) {
      if (this.poolBound()) {
        return this.withSeqTx(options, (r) => r.addMany(entity as never, rows as never, options as never));
      }
      const uidColMeta = Object.values(meta.columns).find((c) => c.sqlName === "uuid");
      if (!uidColMeta) {
        throw new FleSubjectRequiredError(
          `addMany: ${meta.entityClassName} declares secured fields but has no uuid column — the key subject cannot exist`,
        );
      }
      const schema = meta.tableSchema;
      const execute = (sql: string, params: unknown[]) =>
        this.db.query(sql, params) as Promise<{ rows: unknown[] }>;
      const splits = rows.map((row) => {
        const rec = { ...(row as Record<string, unknown>) };
        if (rec[uidColMeta.propertyKey] === undefined) {
          rec[uidColMeta.propertyKey] = newUuidV7();
        }
        const keys = Object.keys(rec).filter((k) => rec[k] !== undefined);
        const partition = partitionSecuredKeys(meta.columns, (k) => getColumnName(entity, k), keys, rec);
        const base: Record<string, unknown> = {};
        for (const k of Object.keys(rec)) {
          const sql = getColumnName(entity, k);
          if (!meta.columns[sql]?.fieldSecured) base[k] = rec[k];
        }
        return { base, secured: partition.secured, subject: String(rec[uidColMeta.propertyKey]) };
      });
      const result = await this.addMany(entity as never, splits.map((x) => x.base) as never, options as never);
      for (const x of splits) {
        if (x.secured.length === 0) continue;
        const sealed = await sealSecuredValues({
          schema,
          subject: x.subject,
          secured: x.secured,
          custody: this.fleCustody,
          execute,
        });
        await writeExtRow({
          schema,
          tableName: options.tableName ?? meta.tableName,
          subject: x.subject,
          sealed,
          execute,
        });
      }
      return result;
    }

    const table = options.tableName
      ? qualifiedTableRef(meta.tableSchema, options.tableName)
      : getQualifiedTableName(entity);
    const pk = findPkColumn(meta);
    const auditable = isAuditableEntity(meta);
    const actor = (options as AuditableWriteOptions).actor;
    assertWriteActor(meta, actor);

    // Seq-bound columns — bulk contract: every row carries the SAME
    // directive or none (omission = field-default allocation on create).
    // Resolution allocates one contiguous range and runs on the bulk
    // client inside the op's transaction.
    const seqCols = this.seqBoundColumns(meta);
    if (seqCols.length > 0 && actor === undefined) {
      throw new ValidationError(
        `addMany: seq-bound write on ${meta.entityClassName} requires options.actor — the counter claim is audited`,
      );
    }

    const first = rows[0] as Record<string, unknown>;
    let keys = Object.keys(first).filter((k) => first[k] !== undefined);
    // A seq-bound column always resolves to a literal on create — force
    // it into the key set even when every row omitted it.
    for (const c of seqCols) {
      if (!keys.includes(c.propertyKey)) keys.push(c.propertyKey);
    }

    if (pk && meta.columns[pk.sqlName]?.usePostgresIdentity) {
      keys = keys.filter((k) => k !== pk!.propertyKey);
    }

    if (keys.length === 0) {
      throw new ValidationError("addMany: no columns to insert (all undefined?)");
    }

    for (const k of keys) {
      const sqlName = getColumnName(entity, k);
      if (!meta.columns[sqlName]) {
        throw new UnknownColumnError(`addMany: unknown column/property ${k}`);
      }
    }

    // App-injected uids must be v7 — uniform column set, so every row is checked
    const uidCol = Object.values(meta.columns).find((c) => c.sqlName === "uuid");
    const uidProp = uidCol?.propertyKey as keyof TEntity & string;
    if (uidCol && keys.includes(uidProp)) {
      for (const row of rows) {
        if (row[uidProp] !== undefined) {
          assertUuidV7Value(meta.entityClassName, uidCol!.propertyKey, row[uidProp]);
        }
      }
    }

    // Add audit columns
    const auditCols: string[] = [];
    if (auditable && actor !== undefined) {
      for (const c of Object.values(meta.columns)) {
        if (c.isAuditable && !keys.includes(c.propertyKey)) {
          auditCols.push(c.propertyKey);
        }
      }
    }
    const allKeys = [...keys, ...auditCols];
    const colsSql = allKeys.map((k) => quoteIdent(getColumnName(entity, k))).join(", ");

    const batchSz = options.batchSize ?? autoBatchSize(allKeys.length);

    // TEMP TABLE strategy: stream payload into a temp table, detect unique
    // conflicts in one set-based query (single raised ERR04/ERR05 with up to
    // 10 offending rows), then one INSERT ... SELECT. Always transactional —
    // the whole operation is atomic and bounded by the bulk time budget.
    const { client, deadline, owned } = await this.bulkBegin(options);
    try {
      // Seq-bound columns resolve INSIDE this transaction: every row gets a
      // rendered literal before the temp-table payload is staged.
      if (seqCols.length > 0) {
        await this.resolveSeqRows(client, meta, rows as Array<Record<string, unknown>>, actor!, "create");
      }
      // 1. Temp table mirroring the insert columns. Column types are derived
      //    FROM THE REAL TABLE (`AS SELECT … WHERE false`) — the runtime meta
      //    does not resolve annotation types, and re-deriving pg types here
      //    would silently degrade to `text` (uuid = text join errors).
      const tmpName = `tmp_add_${meta.tableName}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      const tmpColsSql = allKeys.map((k) => quoteIdent(getColumnName(entity, k))).join(", ");
      await client.query(
        `CREATE TEMP TABLE ${quoteIdent(tmpName)} ON COMMIT DROP AS ` +
          `SELECT ${tmpColsSql} FROM ${table} WHERE false`,
      );

      // 2. Batch INSERT payload into the temp table
      for (let i = 0; i < rows.length; i += batchSz) {
        const batch = rows.slice(i, i + batchSz);
        const values: unknown[] = [];
        const tuples: string[] = [];

        for (const row of batch) {
          const rec = row as Record<string, unknown>;
          const params: string[] = [];
          for (const k of keys) {
            const sqlName = getColumnName(entity, k);
            const colMeta = meta.columns[sqlName];
            const rawVal = rec[k] ?? null;
            if (rawVal === (DAL_NOW as unknown)) {
              if (!acceptsDalNow(colMeta)) {
                throw new ValidationError(`${meta.entityClassName}.${k}: DAL_NOW requires a timestamp column`);
              }
              params.push(DAL_NOW_SQL);
              continue;
            }
            const pgVal = colMeta ? jsValueToPgParam(rawVal, columnHintsFromMetaColumn(colMeta)) : rawVal;
            values.push(pgVal);
            params.push(`$${values.length}`);
          }
          // Add audit stamping
          for (const ak of auditCols) {
            const col = Object.values(meta.columns).find((c) => c.propertyKey === ak);
            if (!col) continue;
            if (col.auditableType === AuditableFieldType.CREATED_AT || col.auditableType === AuditableFieldType.UPDATED_AT) {
              params.push(DAL_NOW_SQL);
              continue;
            }
            if (col.auditableType === AuditableFieldType.CREATED_BY || col.auditableType === AuditableFieldType.UPDATED_BY) {
              values.push(actor);
            } else if (col.auditableType === AuditableFieldType.VERSION) {
              values.push(1);
            } else {
              values.push(null);
            }
            params.push(`$${values.length}`);
          }
          tuples.push(`(${params.join(", ")})`);
        }

        await client.query(`INSERT INTO ${quoteIdent(tmpName)} (${tmpColsSql}) VALUES ${tuples.join(", ")}`, values);
        this.assertBulkAlive(deadline, "addMany");
      }

      // 3. Conflict detection — one join over bindable unique groups; if any
      //    row conflicts, a single pg_raise aborts the transaction carrying
      //    the total count plus up to 10 offending rows in DETAIL.
      //    ERR04 = at least one conflict is on a live row; ERR05 only when
      //    every conflict hits a soft-deleted row.
      const predicates = this.bulkConflictPredicates(entity, meta, allKeys, tmpName, options.conflictKeys);
      if (predicates.length > 0) {
        const uuidSel = meta.columns["uuid"] ? `t.${quoteIdent("uuid")}` : "NULL";
        const tmpUuidSel = allKeys.includes("uuid") ? `tmp.${quoteIdent("uuid")}` : "NULL";
        const deletedAtCol = Object.values(meta.columns).find(
          (c) => c.deletableType === DeletableFieldType.DELETED_AT,
        );
        const deletedSel = deletedAtCol ? `t.${quoteIdent(deletedAtCol.sqlName)}` : "NULL";
        const joinOr = predicates.map((p) => `(${p.sql})`).join("\n        OR ");
        const constraintCase = predicates
          .map((p) => `WHEN (${p.sql}) THEN ${escapeLiteral(p.name)}`)
          .join(" ");
        const keysCase = predicates
          .map(
            (p) =>
              `WHEN (${p.sql}) THEN jsonb_build_object(${p.keys
                .map((k) => `${escapeLiteral(k)}, tmp.${quoteIdent(k)}`)
                .join(", ")})`,
          )
          .join(" ");
        const conflictSql = `WITH conf AS (
  SELECT ${uuidSel} AS c_uuid, ${tmpUuidSel} AS c_input_uuid,
         ${deletedSel} AS c_deleted_at,
         CASE ${constraintCase} END AS c_constraint,
         CASE ${keysCase} END AS c_keys
  FROM ${quoteIdent(tmpName)} tmp
  JOIN ${table} t ON ${joinOr}
),
agg AS (SELECT count(*) AS n, bool_and(c_deleted_at IS NOT NULL) AS all_del${getRelationFacet(entity) !== undefined ? `, bool_or(c_constraint = ${escapeLiteral(`${meta.tableName}_pair_uq_reversed`)}) AS any_rev` : ""} FROM conf),
det AS (
  SELECT coalesce(jsonb_agg(to_jsonb(x)), '[]'::jsonb) AS rows
  FROM (
    SELECT c_uuid AS uuid, c_input_uuid AS input_uuid,
           ${this.conflictErrCode(entity, meta, "c_deleted_at", "c_constraint")} AS code,
           (c_deleted_at IS NOT NULL) AS deleted, c_constraint AS "constraint",
           c_keys AS keys
    FROM conf LIMIT 10
  ) x
)
SELECT public.pg_raise(
  ${getRelationFacet(entity) !== undefined ? `CASE WHEN agg.any_rev THEN 'ERR11' WHEN agg.all_del THEN 'ERR05' ELSE 'ERR04' END` : `CASE WHEN agg.all_del THEN 'ERR05' ELSE 'ERR04' END`},
  ${escapeLiteral(`addMany: unique constraint violation on ${meta.entityClassName}`)},
  jsonb_build_object(
    'entity', ${escapeLiteral(meta.entityClassName)},
    'table', ${escapeLiteral(`${meta.tableSchema}.${meta.tableName}`)},
    'conflicts', agg.n,
    'rows', det.rows
  )::text
)
FROM agg, det
WHERE agg.n > 0`;
        await client.query(conflictSql);
        this.assertBulkAlive(deadline, "addMany");
      }

      // 4. Final write — single INSERT from the temp table
      const insertRes = await client.query(
        `INSERT INTO ${table} (${colsSql}) SELECT ${tmpColsSql} FROM ${quoteIdent(tmpName)}`,
      );
      const affected = insertRes.rowCount ?? 0;

      if (owned) await client.query("COMMIT");
      this.emitBulkEntityEvents(entity, meta, options, "bulk_create", rows as Array<Record<string, unknown>>, affected);
      return { received: rows.length, affected };
    } catch (err) {
      if (owned) await this.bulkAbort(client);
      throw err;
    } finally {
      if (owned) (client as any).release?.();
    }
  }

  // ─── upsertMany — COMMENTED OUT pending guarded/unguarded decision ────
  // upsertMany conflict path overwrites unconditionally (no version guard).
  // Parked until we decide guarded vs sync-import semantics.
//
//    * Bulk upsert — auditable entity (actor required).
//    *
//    * @remarks No optimistic concurrency control — unlike the single `upsert`
//    * method, `upsertMany` does NOT extract or verify `version` against the
//    * existing record. The ON CONFLICT DO UPDATE path increments version
//    * unconditionally without checking the expected version. This means
//    * concurrent upserts can silently overwrite stale data.
//    * TODO: add per-row version guard in the ON CONFLICT WHERE clause so that
//    * a row is only updated when `${table}.version = EXCLUDED.expected_version`.
//    */
//   async upsertMany<TEntity extends object & IAuditableEntity>(
//     entity: EntityClass & { new (): TEntity },
//     rows: Array<Partial<Record<keyof TEntity & string, unknown>>>,
//     options: AuditableWriteOptions & BulkOptions & UpsertOptions,
//   ): Promise<BulkResult>;
//   /** Bulk upsert — non-auditable entity (actor rejected). */
//   async upsertMany<TEntity extends object>(
//     entity: EntityClass & { new (): TEntity },
//     rows: Array<Partial<Record<keyof TEntity & string, unknown>>>,
//     options: WriteOptions & BulkOptions & UpsertOptions,
//   ): Promise<BulkResult>;
//   async upsertMany<TEntity extends object>(
//     entity: EntityClass,
//     rows: Array<Partial<Record<keyof TEntity & string, unknown>>>,
//     options: (WriteOptions | AuditableWriteOptions) & BulkOptions & UpsertOptions
//   ): Promise<BulkResult> {
//     if (rows.length === 0) return { received: 0, affected: 0 };
//     const meta = getEntityPersistenceMeta(entity);
//     const table = getQualifiedTableName(entity);
//     const pk = findPkColumn(meta);
//     const auditable = isAuditableEntity(meta);
//     const actor = (options as AuditableWriteOptions).actor;
//     const conflictTarget = options.conflictTarget ?? pk?.sqlName ?? "uuid";

//     // Find the conflict target's property key and check if it's a uuid column
//     const conflictColMeta = Object.values(meta.columns).find((c) => c.sqlName === conflictTarget);
//     const conflictPropKey = conflictColMeta?.propertyKey ?? conflictTarget;
//     const conflictIsUuid = conflictColMeta
//       ? effectivePgStorageType(columnHintsFromMetaColumn(conflictColMeta)) === "uuid"
//       : conflictTarget === "uuid";

//     const first = rows[0] as Record<string, unknown>;
//     let keys = Object.keys(first).filter((k) => first[k] !== undefined);

//     if (pk && meta.columns[pk.sqlName]?.usePostgresIdentity) {
//       keys = keys.filter((k) => k !== pk!.propertyKey);
//     }

//     if (keys.length === 0) {
//       throw new ValidationError("upsertMany: no columns to insert (all undefined?)");
//     }

//     for (const k of keys) {
//       const sqlName = getColumnName(entity, k);
//       if (!meta.columns[sqlName]) {
//         throw new UnknownColumnError(`upsertMany: unknown column/property ${k}`);
//       }
//     }

//     // Add audit columns for INSERT path
//     const auditCols: string[] = [];
//     if (auditable && actor !== undefined) {
//       for (const c of Object.values(meta.columns)) {
//         if (c.isAuditable && !keys.includes(c.propertyKey)) {
//           auditCols.push(c.propertyKey);
//         }
//       }
//     }
//     const allKeys = [...keys, ...auditCols];
//     const colsSql = allKeys.map((k) => quoteIdent(getColumnName(entity, k))).join(", ");

//     // Build ON CONFLICT DO UPDATE SET — audit-aware
//     const updateCols: string[] = [];
//     for (const k of keys) {
//       const sqlName = getColumnName(entity, k);
//       const col = meta.columns[sqlName];
//       if (sqlName === conflictTarget) continue;
//       if (col?.auditableType === AuditableFieldType.CREATED_AT) continue;
//       if (col?.auditableType === AuditableFieldType.CREATED_BY) continue;
//       updateCols.push(`${quoteIdent(sqlName)} = EXCLUDED.${quoteIdent(sqlName)}`);
//     }

//     // Add audit stamping for UPDATE path
//     if (auditable && actor !== undefined) {
//       const updatedAtCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_AT);
//       const updatedByCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_BY);
//       const versionCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.VERSION);

//       if (updatedAtCol) updateCols.push(`${quoteIdent(updatedAtCol.sqlName)} = EXCLUDED.${quoteIdent(updatedAtCol.sqlName)}`);
//       if (updatedByCol) updateCols.push(`${quoteIdent(updatedByCol.sqlName)} = EXCLUDED.${quoteIdent(updatedByCol.sqlName)}`);
//       if (versionCol) updateCols.push(`${quoteIdent(versionCol.sqlName)} = ${table}.${quoteIdent(versionCol.sqlName)} + 1`);
//     }

//     const now = new Date();
//     const batchSz = options.batchSize ?? autoBatchSize(allKeys.length);
    

//     // TEMP TABLE strategy: stream payload into a temp table, then a single
//     // INSERT ... SELECT ... ON CONFLICT DO UPDATE. Always transactional —
//     // atomic and bounded by the bulk time budget.
//     const { client, deadline } = await this.bulkBegin(options);
//     try {
//       // 1. Temp table mirroring the insert columns
//       const tmpName = `tmp_upsert_${meta.tableName}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
//       const tmpColDefs = allKeys
//         .map((k) => {
//           const colMeta = Object.values(meta.columns).find((c) => c.propertyKey === k);
//           const pgType = colMeta ? effectivePgStorageType(columnHintsFromMetaColumn(colMeta)) : "text";
//           return `${quoteIdent(getColumnName(entity, k))} ${pgType}`;
//         })
//         .join(", ");
//       await client.query(`CREATE TEMP TABLE ${quoteIdent(tmpName)} (${tmpColDefs}) ON COMMIT DROP`);

//       // 2. Batch INSERT payload into the temp table
//       const tmpColsSql = allKeys.map((k) => quoteIdent(getColumnName(entity, k))).join(", ");
//       for (let i = 0; i < rows.length; i += batchSz) {
//         const batch = rows.slice(i, i + batchSz);
//         const values: unknown[] = [];
//         const tuples: string[] = [];

//         for (const row of batch) {
//           const rec = row as Record<string, unknown>;
//           const params: string[] = [];
//           for (const k of keys) {
//             const sqlName = getColumnName(entity, k);
//             const colMeta = meta.columns[sqlName];
//             const rawVal = rec[k] ?? null;
//             const pgVal = colMeta ? jsValueToPgParam(rawVal, columnHintsFromMetaColumn(colMeta)) : rawVal;
//             values.push(pgVal);
//             params.push(`$${values.length}`);
//           }
//           for (const ak of auditCols) {
//             const col = Object.values(meta.columns).find((c) => c.propertyKey === ak);
//             if (!col) continue;
//             if (col.auditableType === AuditableFieldType.CREATED_AT || col.auditableType === AuditableFieldType.UPDATED_AT) {
//               values.push(now);
//             } else if (col.auditableType === AuditableFieldType.CREATED_BY || col.auditableType === AuditableFieldType.UPDATED_BY) {
//               values.push(actor);
//             } else if (col.auditableType === AuditableFieldType.VERSION) {
//               values.push(1);
//             } else {
//               values.push(null);
//             }
//             params.push(`$${values.length}`);
//           }
//           tuples.push(`(${params.join(", ")})`);
//         }

//         await client.query(`INSERT INTO ${quoteIdent(tmpName)} (${tmpColsSql}) VALUES ${tuples.join(", ")}`, values);
//         this.assertBulkAlive(deadline, "upsertMany");
//       }

//       // 3. Single INSERT ... SELECT ... ON CONFLICT DO UPDATE from the temp
//       //    table. For a uuid conflict target, missing uuids are generated
//       //    at SELECT time (COALESCE → gen_random_uuid()).
//       const selectCols = allKeys
//         .map((k) => {
//           const sqlName = getColumnName(entity, k);
//           return k === conflictPropKey && conflictIsUuid
//             ? `COALESCE(tmp.${quoteIdent(sqlName)}, gen_random_uuid())`
//             : `tmp.${quoteIdent(sqlName)}`;
//         })
//         .join(", ");
//       const upsertSql =
//         `INSERT INTO ${table} (${colsSql}) SELECT ${selectCols} FROM ${quoteIdent(tmpName)} tmp ` +
//         `ON CONFLICT (${quoteIdent(conflictTarget)}) DO UPDATE SET ${updateCols.join(", ")}`;
//       const upsertRes = await client.query(upsertSql);
//       const affected = upsertRes.rowCount ?? 0;

//       await client.query("COMMIT");
//       return { received: rows.length, affected };
//     } catch (err) {
//       await this.bulkAbort(client);
//       throw err;
//     } finally {
//       (client as any).release?.();
//     }
//   }

  /** Bulk soft-delete — auditable+deletable entity (actor required). */
  async deleteMany<TEntity extends object & IAuditableEntity & IDeletableEntity>(
    entity: EntityClass & { new (): TEntity },
    matches: Array<Partial<Record<keyof TEntity & string, unknown>>>,
    options: AuditableWriteOptions & MatchByOptions<TEntity>,
  ): Promise<BulkResult>;
  /** Bulk soft-delete — deletable but non-auditable entity (actor rejected). */
  async deleteMany<TEntity extends object & IDeletableEntity>(
    entity: EntityClass & { new (): TEntity },
    matches: Array<Partial<Record<keyof TEntity & string, unknown>>>,
    options: WriteOptions & MatchByOptions<TEntity>,
  ): Promise<BulkResult>;
  async deleteMany<TEntity extends object>(
    entity: EntityClass,
    matches: Array<Partial<Record<keyof TEntity & string, unknown>>>,
    options: (WriteOptions | AuditableWriteOptions) & MatchByOptions<TEntity>,
  ): Promise<BulkResult> {
    if (matches.length === 0) return { received: 0, affected: 0 };
    const meta = getEntityPersistenceMeta(entity);
    const table = getQualifiedTableName(entity);
    const matchCols = this.resolveBulkMatchColumns(
      meta,
      matches as Array<Record<string, unknown>>,
      options.matchBy,
      "deleteMany",
    );
    const auditable = isAuditableEntity(meta);
    const actor = (options as AuditableWriteOptions).actor;
    assertWriteActor(meta, actor);
    const isDeletable = Object.values(meta.columns).some((c) => c.isDeletable);
    if (!isDeletable) throw new Error(`Entity ${meta.entityClassName} has no @DeletableField — cannot soft delete`);


    const deletedAtCol = Object.values(meta.columns).find((c) => c.deletableType === DeletableFieldType.DELETED_AT);
    const deletedByCol = Object.values(meta.columns).find((c) => c.deletableType === DeletableFieldType.DELETED_BY);
    const updatedAtCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_AT);
    const updatedByCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_BY);
    const versionCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.VERSION);

    // Per-row optimistic concurrency: every match object must carry the
    // caller-observed `version` on auditable entities (strict — same contract
    // as delete()).
    const versionGuard = this.extractExpectedVersions(
      meta,
      matches as Array<Record<string, unknown>>,
      matchCols[0].propertyKey,
      "deleteMany",
    );

    // TEMP TABLE strategy (same as updateMany): stream match keys into a temp
    // table, then a single UPDATE ... FROM — a JOIN beats ANY($n::[]) and has
    // no parameter-count ceiling (~65535 limit of ANY/IN does not apply).
    const { client, deadline, owned } = await this.bulkBegin(options as BulkOptions);
    try {
      // 1. Temp table: row_ix + all identity columns (+ expected_version)
      const tmpName = `tmp_delete_${meta.tableName}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      // Temp table types derive FROM THE REAL TABLE — runtime meta has no
      // annotation types (AS SELECT … WHERE false inherits them verbatim).
      const tmpSelCols = [
        "NULL::bigint AS row_ix",
        ...matchCols.map((c) => quoteIdent(c.sqlName)),
        ...(versionGuard.guard ? ["NULL::integer AS expected_version"] : []),
      ];
      await client.query(
        `CREATE TEMP TABLE ${quoteIdent(tmpName)} ON COMMIT DROP AS ` +
          `SELECT ${tmpSelCols.join(", ")} FROM ${table} WHERE false`,
      );

      // 2. Batch INSERT match keys (+ expected_version) into temp table
      const batchSz = autoBatchSize(matchCols.length + 1 + (versionGuard.guard ? 1 : 0));
      const tmpColsSql = matchCols.map((c) => quoteIdent(c.sqlName)).join(", ");
      for (let i = 0; i < matches.length; i += batchSz) {
        const batch = matches.slice(i, i + batchSz);
        const values: unknown[] = [];
        const tuples: string[] = [];
        for (const [bi, m] of batch.entries()) {
          const rec = m as Record<string, unknown>;
          values.push(i + bi);
          const ph = [`$${values.length}`];
          for (const c of matchCols) {
            values.push(jsValueToPgParam(rec[c.propertyKey], c.hints));
            ph.push(`$${values.length}`);
          }
          if (versionGuard.guard) {
            values.push(versionGuard.versions[i + bi]);
            ph.push(`$${values.length}`);
          }
          tuples.push(`(${ph.join(", ")})`);
        }
        await client.query(
          `INSERT INTO ${quoteIdent(tmpName)} (row_ix, ${tmpColsSql}` +
          `${versionGuard.guard ? ", expected_version" : ""}) VALUES ${tuples.join(", ")}`,
          values,
        );
        this.assertBulkAlive(deadline, "deleteMany");
      }

      // 3. SET clause — fixed columns, values inline as params
      const setClauses: string[] = [];
      const setValues: unknown[] = [];
      if (deletedAtCol) {
        setClauses.push(`${quoteIdent(deletedAtCol.sqlName)} = ${DAL_NOW_SQL}`);
      }
      if (deletedByCol && auditable && actor !== undefined) {
        setValues.push(actor);
        setClauses.push(`${quoteIdent(deletedByCol.sqlName)} = $${setValues.length}`);
      }
      if (updatedAtCol && auditable && actor !== undefined) {
        setClauses.push(`${quoteIdent(updatedAtCol.sqlName)} = ${DAL_NOW_SQL}`);
      }
      if (updatedByCol && auditable && actor !== undefined) {
        setValues.push(actor);
        setClauses.push(`${quoteIdent(updatedByCol.sqlName)} = $${setValues.length}`);
      }
      if (versionCol && auditable) {
        setClauses.push(`${quoteIdent(versionCol.sqlName)} = ${table}.${quoteIdent(versionCol.sqlName)} + 1`);
      }

      // @ReasonOf — one scalar reason for the whole batch (ratified Q3):
      // the resolved `{field}_reason` column joins the SET clause as a
      // fixed param — the temp table carries keys only and stays untouched.
      for (const r of resolveReasonSets(meta, (options as WriteOptions).reasons)) {
        setValues.push(r.value);
        setClauses.push(`${quoteIdent(r.sqlName)} = $${setValues.length}`);
      }

      // Audit snapshot of rows about to be deleted (same transaction)
      let tmpOldName: string | null = null;
      const auditEnabled = !!(auditable && actor !== undefined && (options as AuditableWriteOptions).audit);
      if (auditEnabled) {
        tmpOldName = `tmp_old_${meta.tableName}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
        await client.query(
          `CREATE TEMP TABLE ${quoteIdent(tmpOldName)} ON COMMIT DROP AS ` +
          `SELECT t.* FROM ${table} t ` +
          `INNER JOIN ${quoteIdent(tmpName)} tmp ` +
          `ON ${this.bulkJoinPredicate("t", "tmp", matchCols)}`,
        );
      }

      // Ambiguity guard — one set-based aggregate; any tmp item matching >1
      // row raises ERR10 and aborts the whole transaction before any write.
      await client.query(this.bulkAmbiguousSql(meta, table, matchCols, tmpName, "deleteMany"));

      // No RETURNING — bulk ops return nothing (204 contract); rowCount comes
      // from the command tag.
      // Version guard pre-check: stale/vanished/incoherent rows → one pg_raise
      // (ERR01, ERR03 when all vanished, ERR10 on incoherent identity),
      // aborting the whole transaction before any write.
      if (versionGuard.guard) {
        await client.query(
          this.bulkStaleDiagnoseSql(meta, table, matchCols, tmpName, versionGuard.versionColSqlName, "deleteMany"),
        );
        this.assertBulkAlive(deadline, "deleteMany");
      }

      const sql =
        `UPDATE ${table} SET ${setClauses.join(", ")} FROM ${quoteIdent(tmpName)} tmp ` +
        `WHERE ${this.bulkJoinPredicate(table, "tmp", matchCols)}` +
        (versionGuard.guard && versionCol
          ? ` AND ${table}.${quoteIdent(versionCol.sqlName)} = tmp.expected_version`
          : "");
      const result = await client.query(sql, setValues);

      // Race guard: the pre-check was clean but a concurrent commit slipped in
      // between it and this UPDATE → guarded rows were skipped. All-or-nothing:
      // roll back with ERR01 rather than persist a partial write.
      if (versionGuard.guard && (result.rowCount ?? 0) < matches.length) {
        throw new OptimisticLockError(
          `deleteMany: ${matches.length - (result.rowCount ?? 0)} row(s) changed concurrently during the bulk operation on ${meta.entityClassName} — rolled back.`,
        );
      }

      // 4. Audit records atomically — delta = all columns old→null semantics
      //    is approximated by old→new on the stamped fields (matching the
      //    single-record SOFT_DELETE delta behavior).
      if (auditEnabled && tmpOldName && result.rowCount && result.rowCount > 0) {
        const auditTable = `${quoteIdent(meta.tableSchema)}.${quoteIdent(`${meta.tableName}_audit`)}`;
        const hasId = hasSurrogateId(meta);
        const deltaColumns = Object.values(meta.columns).filter((c) =>
          c.auditableType !== AuditableFieldType.CREATED_AT &&
          c.auditableType !== AuditableFieldType.CREATED_BY,
        );
        const deltaExpr = deltaColumns
          .map((c) => {
            const col = quoteIdent(c.sqlName);
            return `'${c.sqlName}', CASE WHEN o.${col} IS DISTINCT FROM u.${col} THEN jsonb_build_object('old', o.${col}, 'new', u.${col}) END`;
          })
          .join(",\n          ");
        const auditSql =
          `INSERT INTO ${auditTable} (${hasId ? "entity_id, " : ""}entity_uuid, action, changed_at, changed_by, version, delta)\n` +
          `          SELECT ${hasId ? `u.${quoteIdent("id")}, ` : ""}u.uuid, 'SOFT_DELETE', clock_timestamp(), $1, u.${quoteIdent(versionCol!.sqlName)},\n` +
          `            jsonb_strip_nulls(jsonb_build_object(\n` +
          `              ${deltaExpr}\n` +
          `            ))\n` +
          `          FROM ${table} u\n` +
          `          INNER JOIN ${quoteIdent(tmpOldName)} o ON ${this.bulkJoinPredicate("u", "o", matchCols)}`;
        await client.query(auditSql, [actor]);
      }

      if (owned) await client.query("COMMIT");
      this.emitBulkEntityEvents(entity, meta, options, "bulk_delete", matches as Array<Record<string, unknown>>, result.rowCount ?? 0);
      return { received: matches.length, affected: result.rowCount ?? 0 };
    } catch (err) {
      if (owned) await this.bulkAbort(client);
      throw err;
    } finally {
      if (owned) (client as any).release?.();
    }
  }

  /** Bulk hard-delete — auditable entity (actor required for audit). */
  async hardDeleteMany<TEntity extends object & IAuditableEntity>(
    entity: EntityClass & { new (): TEntity },
    matches: Array<Partial<Record<keyof TEntity & string, unknown>>>,
    options: AuditableWriteOptions & MatchByOptions<TEntity> & BulkOptions,
  ): Promise<BulkResult>;
  /** Bulk hard-delete — non-auditable entity (actor rejected). */
  async hardDeleteMany<TEntity extends object>(
    entity: EntityClass & { new (): TEntity },
    matches: Array<Partial<Record<keyof TEntity & string, unknown>>>,
    options: WriteOptions & MatchByOptions<TEntity> & BulkOptions,
  ): Promise<BulkResult>;
  /**
   * Bulk PHYSICAL delete — same TEMP TABLE strategy as `deleteMany` but
   * emits `DELETE FROM … USING tmp` instead of the soft-delete UPDATE.
   * Works on deletable AND non-deletable entities (derived-index tables,
   * append-only logs). All-or-nothing: ambiguity/version races roll back.
   */
  async hardDeleteMany<TEntity extends object>(
    entity: EntityClass,
    matches: Array<Partial<Record<keyof TEntity & string, unknown>>>,
    options: (WriteOptions | AuditableWriteOptions) & MatchByOptions<TEntity> & BulkOptions,
  ): Promise<BulkResult> {
    if (matches.length === 0) return { received: 0, affected: 0 };
    const meta = getEntityPersistenceMeta(entity);
    const table = getQualifiedTableName(entity);
    const matchCols = this.resolveBulkMatchColumns(
      meta,
      matches as Array<Record<string, unknown>>,
      options.matchBy,
      "hardDeleteMany",
    );
    const auditable = isAuditableEntity(meta);
    const actor = (options as AuditableWriteOptions).actor;
    assertWriteActor(meta, actor);
    const versionCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.VERSION);

    const versionGuard = auditable
      ? this.extractExpectedVersions(
          meta,
          matches as Array<Record<string, unknown>>,
          matchCols[0].propertyKey,
          "hardDeleteMany",
        )
      : { guard: false, versions: [] as number[], versionColSqlName: "" };

    const { client, deadline, owned } = await this.bulkBegin(options as BulkOptions);
    try {
      const tmpName = `tmp_hdel_${meta.tableName}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      // Temp table types derive FROM THE REAL TABLE — runtime meta has no
      // annotation types (AS SELECT … WHERE false inherits them verbatim).
      const tmpSelCols = [
        "NULL::bigint AS row_ix",
        ...matchCols.map((c) => quoteIdent(c.sqlName)),
        ...(versionGuard.guard ? ["NULL::integer AS expected_version"] : []),
      ];
      await client.query(
        `CREATE TEMP TABLE ${quoteIdent(tmpName)} ON COMMIT DROP AS ` +
          `SELECT ${tmpSelCols.join(", ")} FROM ${table} WHERE false`,
      );

      const batchSz = autoBatchSize(matchCols.length + 1 + (versionGuard.guard ? 1 : 0));
      const tmpColsSql = matchCols.map((c) => quoteIdent(c.sqlName)).join(", ");
      for (let i = 0; i < matches.length; i += batchSz) {
        const batch = matches.slice(i, i + batchSz);
        const values: unknown[] = [];
        const tuples: string[] = [];
        for (const [bi, m] of batch.entries()) {
          const rec = m as Record<string, unknown>;
          values.push(i + bi);
          const ph = [`$${values.length}`];
          for (const c of matchCols) {
            values.push(jsValueToPgParam(rec[c.propertyKey], c.hints));
            ph.push(`$${values.length}`);
          }
          if (versionGuard.guard) {
            values.push(versionGuard.versions[i + bi]);
            ph.push(`$${values.length}`);
          }
          tuples.push(`(${ph.join(", ")})`);
        }
        await client.query(
          `INSERT INTO ${quoteIdent(tmpName)} (row_ix, ${tmpColsSql}` +
          `${versionGuard.guard ? ", expected_version" : ""}) VALUES ${tuples.join(", ")}`,
          values,
        );
        this.assertBulkAlive(deadline, "hardDeleteMany");
      }

      // Audit snapshot of rows about to be physically deleted (same tx).
      let tmpOldName: string | null = null;
      const auditEnabled = !!(auditable && actor !== undefined && (options as AuditableWriteOptions).audit);
      if (auditEnabled) {
        tmpOldName = `tmp_old_${meta.tableName}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
        await client.query(
          `CREATE TEMP TABLE ${quoteIdent(tmpOldName)} ON COMMIT DROP AS ` +
          `SELECT t.* FROM ${table} t ` +
          `INNER JOIN ${quoteIdent(tmpName)} tmp ` +
          `ON ${this.bulkJoinPredicate("t", "tmp", matchCols)}`,
        );
      }

      await client.query(this.bulkAmbiguousSql(meta, table, matchCols, tmpName, "hardDeleteMany"));

      if (versionGuard.guard) {
        await client.query(
          this.bulkStaleDiagnoseSql(meta, table, matchCols, tmpName, versionGuard.versionColSqlName, "hardDeleteMany"),
        );
        this.assertBulkAlive(deadline, "hardDeleteMany");
      }

      const result = await client.query(
        `DELETE FROM ${table} USING ${quoteIdent(tmpName)} tmp ` +
        `WHERE ${this.bulkJoinPredicate(table, "tmp", matchCols)}` +
        (versionGuard.guard && versionCol
          ? ` AND ${table}.${quoteIdent(versionCol.sqlName)} = tmp.expected_version`
          : ""),
      );

      if (versionGuard.guard && (result.rowCount ?? 0) < matches.length) {
        throw new OptimisticLockError(
          `hardDeleteMany: ${matches.length - (result.rowCount ?? 0)} row(s) changed concurrently during the bulk operation on ${meta.entityClassName} — rolled back.`,
        );
      }

      // Audit rows: delta = every column old→null (single-record HARD_DELETE
      // semantics), sourced from the pre-delete snapshot.
      if (auditEnabled && tmpOldName && result.rowCount && result.rowCount > 0) {
        const auditTable = `${quoteIdent(meta.tableSchema)}.${quoteIdent(`${meta.tableName}_audit`)}`;
        const hasId = hasSurrogateId(meta);
        const deltaExpr = Object.values(meta.columns)
          .map((c) => `'${c.sqlName}', jsonb_build_object('old', o.${quoteIdent(c.sqlName)}, 'new', null)`)
          .join(",\n          ");
        await client.query(
          `INSERT INTO ${auditTable} (${hasId ? "entity_id, " : ""}entity_uuid, action, changed_at, changed_by, version, delta)\n` +
          `          SELECT ${hasId ? `o.${quoteIdent("id")}, ` : ""}o.uuid, 'HARD_DELETE', clock_timestamp(), $1, o.${quoteIdent(versionCol!.sqlName)},\n` +
          `            jsonb_build_object(\n              ${deltaExpr}\n            )\n` +
          `          FROM ${quoteIdent(tmpOldName)} o`,
          [actor],
        );
      }

      if (owned) await client.query("COMMIT");
      this.emitBulkEntityEvents(entity, meta, options, "bulk_purge", matches as Array<Record<string, unknown>>, result.rowCount ?? 0);
      return { received: matches.length, affected: result.rowCount ?? 0 };
    } catch (err) {
      if (owned) await this.bulkAbort(client);
      throw err;
    } finally {
      if (owned) (client as any).release?.();
    }
  }

  /** Bulk restore — auditable+deletable entity (actor required). */
  async restoreMany<TEntity extends object & IAuditableEntity & IDeletableEntity>(
    entity: EntityClass & { new (): TEntity },
    matches: Array<Partial<Record<keyof TEntity & string, unknown>>>,
    options: AuditableWriteOptions & MatchByOptions<TEntity> & BulkOptions,
  ): Promise<BulkResult>;
  /** Bulk restore — deletable but non-auditable entity (actor rejected). */
  async restoreMany<TEntity extends object & IDeletableEntity>(
    entity: EntityClass & { new (): TEntity },
    matches: Array<Partial<Record<keyof TEntity & string, unknown>>>,
    options: WriteOptions & MatchByOptions<TEntity> & BulkOptions,
  ): Promise<BulkResult>;
  async restoreMany<TEntity extends object>(
    entity: EntityClass,
    matches: Array<Partial<Record<keyof TEntity & string, unknown>>>,
    options: (WriteOptions | AuditableWriteOptions) & MatchByOptions<TEntity> & BulkOptions,
  ): Promise<BulkResult> {
    if (matches.length === 0) return { received: 0, affected: 0 };
    const meta = getEntityPersistenceMeta(entity);
    const table = getQualifiedTableName(entity);
    const matchCols = this.resolveBulkMatchColumns(
      meta,
      matches as Array<Record<string, unknown>>,
      options.matchBy,
      "restoreMany",
    );
    const auditable = isAuditableEntity(meta);
    const actor = (options as AuditableWriteOptions).actor;
    assertWriteActor(meta, actor);
    const isDeletable = Object.values(meta.columns).some((c) => c.isDeletable);
    if (!isDeletable) throw new Error(`Entity ${meta.entityClassName} has no @DeletableField — cannot restore`);

    const versionGuard = this.extractExpectedVersions(
      meta,
      matches as Array<Record<string, unknown>>,
      matchCols[0].propertyKey,
      "restoreMany",
    );

    const deletedAtCol = Object.values(meta.columns).find((c) => c.deletableType === DeletableFieldType.DELETED_AT);
    const deletedByCol = Object.values(meta.columns).find((c) => c.deletableType === DeletableFieldType.DELETED_BY);
    const updatedAtCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_AT);
    const updatedByCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_BY);
    const versionCol = findVersionColumn(meta);

    const { client, deadline, owned } = await this.bulkBegin(options);
    try {
      const tmpName = `tmp_restore_${meta.tableName}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      // Temp table types derive FROM THE REAL TABLE — runtime meta has no
      // annotation types (AS SELECT … WHERE false inherits them verbatim).
      const tmpSelCols = [
        "NULL::bigint AS row_ix",
        ...matchCols.map((c) => quoteIdent(c.sqlName)),
        ...(versionGuard.guard ? ["NULL::integer AS expected_version"] : []),
      ];
      await client.query(
        `CREATE TEMP TABLE ${quoteIdent(tmpName)} ON COMMIT DROP AS ` +
          `SELECT ${tmpSelCols.join(", ")} FROM ${table} WHERE false`,
      );

      const batchSz = autoBatchSize(matchCols.length + 1 + (versionGuard.guard ? 1 : 0));
      const tmpColsSql = matchCols.map((c) => quoteIdent(c.sqlName)).join(", ");
      for (let i = 0; i < matches.length; i += batchSz) {
        const batch = matches.slice(i, i + batchSz);
        const values: unknown[] = [];
        const tuples: string[] = [];
        for (const [bi, m] of batch.entries()) {
          const rec = m as Record<string, unknown>;
          values.push(i + bi);
          const ph = [`$${values.length}`];
          for (const c of matchCols) {
            values.push(jsValueToPgParam(rec[c.propertyKey], c.hints));
            ph.push(`$${values.length}`);
          }
          if (versionGuard.guard) {
            values.push(versionGuard.versions[i + bi]);
            ph.push(`$${values.length}`);
          }
          tuples.push(`(${ph.join(", ")})`);
        }
        await client.query(
          `INSERT INTO ${quoteIdent(tmpName)} (row_ix, ${tmpColsSql}` +
          `${versionGuard.guard ? ", expected_version" : ""}) VALUES ${tuples.join(", ")}`,
          values,
        );
        this.assertBulkAlive(deadline, "restoreMany");
      }

      // SET — same semantics as single restore(): clear tombstones, stamp
      // updated_*, bump version.
      const setClauses: string[] = [];
      const setValues: unknown[] = [];
      if (deletedAtCol) setClauses.push(`${quoteIdent(deletedAtCol.sqlName)} = NULL`);
      if (deletedByCol) setClauses.push(`${quoteIdent(deletedByCol.sqlName)} = NULL`);
      if (updatedAtCol && auditable && actor !== undefined) {
        setClauses.push(`${quoteIdent(updatedAtCol.sqlName)} = ${DAL_NOW_SQL}`);
      }
      if (updatedByCol && auditable && actor !== undefined) {
        setValues.push(actor);
        setClauses.push(`${quoteIdent(updatedByCol.sqlName)} = $${setValues.length}`);
      }
      if (versionCol && auditable) {
        setClauses.push(`${quoteIdent(versionCol.sqlName)} = ${table}.${quoteIdent(versionCol.sqlName)} + 1`);
      }

      // @ReasonOf — symmetric with deleteMany: one scalar reason for the
      // whole batch rides the SET clause as a fixed param.
      for (const r of resolveReasonSets(meta, (options as WriteOptions).reasons)) {
        setValues.push(r.value);
        setClauses.push(`${quoteIdent(r.sqlName)} = $${setValues.length}`);
      }

      let tmpOldName: string | null = null;
      const auditEnabled = !!(auditable && actor !== undefined && (options as AuditableWriteOptions).audit);
      if (auditEnabled) {
        tmpOldName = `tmp_old_${meta.tableName}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
        await client.query(
          `CREATE TEMP TABLE ${quoteIdent(tmpOldName)} ON COMMIT DROP AS ` +
          `SELECT t.* FROM ${table} t ` +
          `INNER JOIN ${quoteIdent(tmpName)} tmp ` +
          `ON ${this.bulkJoinPredicate("t", "tmp", matchCols)}`,
        );
      }

      // Ambiguity guard — any tmp item matching >1 row raises ERR10, aborting
      // the whole transaction before any write.
      await client.query(this.bulkAmbiguousSql(meta, table, matchCols, tmpName, "restoreMany"));

      // Version guard pre-check (same-tx) — stale/vanished/incoherent → one pg_raise.
      if (versionGuard.guard) {
        await client.query(
          this.bulkStaleDiagnoseSql(meta, table, matchCols, tmpName, versionGuard.versionColSqlName, "restoreMany"),
        );
        this.assertBulkAlive(deadline, "restoreMany");
      }

      const sql =
        `UPDATE ${table} SET ${setClauses.join(", ")} FROM ${quoteIdent(tmpName)} tmp ` +
        `WHERE ${this.bulkJoinPredicate(table, "tmp", matchCols)}` +
        (versionGuard.guard && versionCol
          ? ` AND ${table}.${quoteIdent(versionCol.sqlName)} = tmp.expected_version`
          : "");
      const result = await client.query(sql, setValues);

      // Race guard — concurrent commit between pre-check and UPDATE.
      if (versionGuard.guard && (result.rowCount ?? 0) < matches.length) {
        throw new OptimisticLockError(
          `restoreMany: ${matches.length - (result.rowCount ?? 0)} row(s) changed concurrently during the bulk operation on ${meta.entityClassName} — rolled back.`,
        );
      }

      if (auditEnabled && tmpOldName && result.rowCount && result.rowCount > 0) {
        const auditTable = `${quoteIdent(meta.tableSchema)}.${quoteIdent(`${meta.tableName}_audit`)}`;
        const hasId = hasSurrogateId(meta);
        const deltaColumns = Object.values(meta.columns).filter((c) =>
          c.auditableType !== AuditableFieldType.CREATED_AT &&
          c.auditableType !== AuditableFieldType.CREATED_BY,
        );
        const deltaExpr = deltaColumns
          .map((c) => {
            const col = quoteIdent(c.sqlName);
            return `'${c.sqlName}', CASE WHEN o.${col} IS DISTINCT FROM u.${col} THEN jsonb_build_object('old', o.${col}, 'new', u.${col}) END`;
          })
          .join(",\n          ");
        const auditSql =
          `INSERT INTO ${auditTable} (${hasId ? "entity_id, " : ""}entity_uuid, action, changed_at, changed_by, version, delta)\n` +
          `          SELECT ${hasId ? `u.${quoteIdent("id")}, ` : ""}u.uuid, 'RESTORE', clock_timestamp(), $1, u.${quoteIdent(versionCol!.sqlName)},\n` +
          `            jsonb_strip_nulls(jsonb_build_object(\n` +
          `              ${deltaExpr}\n` +
          `            ))\n` +
          `          FROM ${table} u\n` +
          `          INNER JOIN ${quoteIdent(tmpOldName)} o ON ${this.bulkJoinPredicate("u", "o", matchCols)}`;
        await client.query(auditSql, [actor]);
      }

      if (owned) await client.query("COMMIT");
      this.emitBulkEntityEvents(entity, meta, options, "bulk_restore", matches as Array<Record<string, unknown>>, result.rowCount ?? 0);
      return { received: matches.length, affected: result.rowCount ?? 0 };
    } catch (err) {
      if (owned) await this.bulkAbort(client);
      throw err;
    } finally {
      if (owned) (client as any).release?.();
    }
  }

  /**
   * Bulk update — auditable entity (actor required).
   *
   * @remarks Per-row optimistic concurrency: on auditable entities every row
   * must carry the caller-observed `version`; missing → ERR02 (all-or-nothing),
   * stale/vanished rows → single pg_raise ERR01/ERR03 with ≤10 offenders in
   * DETAIL, rolling back the whole operation.
   */
  async updateMany<TEntity extends object & IAuditableEntity>(
    entity: EntityClass & { new (): TEntity },
    updates: Array<Partial<Record<keyof TEntity & string, unknown>>>,
    options: AuditableWriteOptions & MatchByOptions<TEntity> & BulkOptions,
  ): Promise<BulkResult>;
  /** Bulk update — non-auditable entity (actor rejected). */
  async updateMany<TEntity extends object>(
    entity: EntityClass & { new (): TEntity },
    updates: Array<Partial<Record<keyof TEntity & string, unknown>>>,
    options: WriteOptions & MatchByOptions<TEntity> & BulkOptions,
  ): Promise<BulkResult>;
  async updateMany<TEntity extends object>(
    entity: EntityClass,
    updates: Array<Partial<Record<keyof TEntity & string, unknown>>>,
    options: (WriteOptions | AuditableWriteOptions) & MatchByOptions<TEntity> & BulkOptions,
  ): Promise<BulkResult> {
    if (updates.length === 0) return { received: 0, affected: 0 };
    const meta = getEntityPersistenceMeta(entity);

    // FLE bulk interception (piece 4 ratified): same wrapper recursion as
    // addMany — secured values are sealed per-row app-side and upserted into
    // the ext table inside the op transaction; updateMany REQUIRES uuid on
    // every row carrying secured values (no identity, no key subject).
    const fleSecuredColsU = Object.values(meta.columns).filter((c) => c.fieldSecured);
    const rowSecuredU = (row: Record<string, unknown>): boolean =>
      Object.keys(row).some((k) => meta.columns[getColumnName(entity, k)]?.fieldSecured && row[k] !== undefined);
    if (fleSecuredColsU.length > 0 && updates.some((r) => rowSecuredU(r as Record<string, unknown>))) {
      if (this.poolBound()) {
        return this.withSeqTx(options, (r) => r.updateMany(entity as never, updates as never, options as never));
      }
      const uidPropU = Object.values(meta.columns).find((c) => c.sqlName === "uuid")?.propertyKey ?? "uuid";
      const schemaU = meta.tableSchema;
      const executeU = (sql: string, params: unknown[]) =>
        this.db.query(sql, params) as Promise<{ rows: unknown[] }>;
      const splitsU = updates.map((row) => {
        const rec = { ...(row as Record<string, unknown>) };
        if (!rowSecuredU(rec)) return { base: rec, secured: [] as SecuredWriteValue[], subject: "" };
        if (rec[uidPropU] === undefined) {
          throw new FleSubjectRequiredError(
            `updateMany: secured write on ${meta.entityClassName} requires uuid identity in every row — the key subject cannot be derived`,
          );
        }
        const keysU = Object.keys(rec).filter((k) => rec[k] !== undefined);
        const partition = partitionSecuredKeys(meta.columns, (k) => getColumnName(entity, k), keysU, rec);
        const base: Record<string, unknown> = {};
        for (const k of Object.keys(rec)) {
          const sqlN = getColumnName(entity, k);
          if (!meta.columns[sqlN]?.fieldSecured) base[k] = rec[k];
        }
        return { base, secured: partition.secured, subject: String(rec[uidPropU]) };
      });
      // Rows updating ONLY secured fields have no base work — the base
      // updateMany would correctly reject them ("no columns to update"),
      // but the ext reseal must still happen. Partition and recurse only
      // on rows with real base columns.
      const withBaseWork = splitsU.filter((x) =>
        Object.keys(x.base).some((k) => k !== "uuid" && k !== "version" && k !== "id"),
      );
      const resultU = withBaseWork.length > 0
        ? await this.updateMany(entity as never, withBaseWork.map((x) => x.base) as never, options as never)
        : { received: updates.length, affected: 0 };
      for (const x of splitsU) {
        if (x.secured.length === 0) continue;
        const sealed = await sealSecuredValues({
          schema: schemaU,
          subject: x.subject,
          secured: x.secured,
          custody: this.fleCustody,
          execute: executeU,
        });
        await writeExtRow({
          schema: schemaU,
          tableName: options.tableName ?? meta.tableName,
          subject: x.subject,
          sealed,
          execute: executeU,
        });
      }
      return resultU;
    }

    const table = getQualifiedTableName(entity);
    const matchCols = this.resolveBulkMatchColumns(
      meta,
      updates as Array<Record<string, unknown>>,
      options.matchBy,
      "updateMany",
    );
    const matchProps = new Set(matchCols.map((c) => c.propertyKey));
    const auditable = isAuditableEntity(meta);
    const actor = (options as AuditableWriteOptions).actor;
    assertWriteActor(meta, actor);

    // Seq-bound columns — same bulk contract as addMany: identical
    // directive on every row or absent on all (absent = column untouched).
    const seqCols = this.seqBoundColumns(meta);
    const seqWrite = seqCols.some((c) =>
      updates.some((u) => (u as Record<string, unknown>)[c.propertyKey] !== undefined),
    );
    if (seqWrite && actor === undefined) {
      throw new ValidationError(
        `updateMany: seq-bound write on ${meta.entityClassName} requires options.actor — the counter claim is audited`,
      );
    }

    // Per-row optimistic concurrency: every row must carry the caller-observed
    // `version` on auditable entities (strict — same contract as update()).
    const versionGuard = this.extractExpectedVersions(
      meta,
      updates as Array<Record<string, unknown>>,
      matchCols[0].propertyKey,
      "updateMany",
    );

    // Determine the update columns from the first row (excluding all identity
    // props and `version`, which is the concurrency guard — never a SET column).
    const first = updates[0] as Record<string, unknown>;
    const versionProp = versionGuard.guard ? findVersionColumn(meta)!.propertyKey : "\0";
    const updateKeys = Object.keys(first).filter(
      (k) => !matchProps.has(k) && k !== versionProp && first[k] !== undefined,
    );

    if (updateKeys.length === 0) {
      throw new ValidationError(`updateMany: no columns to update (only identity props provided?)`);
    }

    for (const k of updateKeys) {
      const sqlName = getColumnName(entity, k);
      if (!meta.columns[sqlName]) {
        throw new UnknownColumnError(`updateMany: unknown column/property ${k}`);
      }
    }

    // Add audit columns for the SET clause
    const auditSetCols: string[] = [];
    if (auditable && actor !== undefined) {
      const updatedAtCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_AT);
      const updatedByCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_BY);
      const versionCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.VERSION);
      if (updatedAtCol) auditSetCols.push(`${quoteIdent(updatedAtCol.sqlName)} = tmp.${quoteIdent(updatedAtCol.sqlName)}`);
      if (updatedByCol) auditSetCols.push(`${quoteIdent(updatedByCol.sqlName)} = tmp.${quoteIdent(updatedByCol.sqlName)}`);
      if (versionCol) auditSetCols.push(`${quoteIdent(versionCol.sqlName)} = ${table}.${quoteIdent(versionCol.sqlName)} + 1`);
    }

    // TEMP TABLE strategy: CREATE TEMP TABLE → batch INSERT → UPDATE FROM → COMMIT
    const { client, deadline, owned } = await this.bulkBegin(options);
    try {
      // Seq-bound update columns resolve inside this transaction — one
      // contiguous claim, literals staged into the temp-table payload.
      if (seqWrite) {
        await this.resolveSeqRows(client, meta, updates as Array<Record<string, unknown>>, actor!, "update");
      }

      // 1. Create temp table — row_ix + all identity columns + update cols.
      //    Column types derive FROM THE REAL TABLE via `AS SELECT … WHERE
      //    false` — runtime meta has no annotation types and a meta-derived
      //    list would silently degrade to `text`.
      const tmpSelCols: string[] = [
        "NULL::bigint AS row_ix",
        ...matchCols.map((c) => quoteIdent(c.sqlName)),
        ...updateKeys.map((k) => quoteIdent(getColumnName(entity, k))),
      ];

      if (auditable && actor !== undefined) {
        const updatedAtCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_AT);
        const updatedByCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_BY);
        if (updatedAtCol) tmpSelCols.push(quoteIdent(updatedAtCol.sqlName));
        if (updatedByCol) tmpSelCols.push(quoteIdent(updatedByCol.sqlName));
      }
      if (versionGuard.guard) tmpSelCols.push("NULL::integer AS expected_version");

      const tmpName = `tmp_update_${meta.tableName}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
      await client.query(
        `CREATE TEMP TABLE ${quoteIdent(tmpName)} ON COMMIT DROP AS ` +
          `SELECT ${tmpSelCols.join(", ")} FROM ${table} WHERE false`,
      );

      // 2. Batch INSERT into temp table
      const allTmpKeys = [...matchCols.map((c) => c.propertyKey), ...updateKeys];
      if (auditable && actor !== undefined) {
        const updatedAtCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_AT);
        const updatedByCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.UPDATED_BY);
        if (updatedAtCol) allTmpKeys.push(updatedAtCol.propertyKey);
        if (updatedByCol) allTmpKeys.push(updatedByCol.propertyKey);
      }

      const batchSz = options.batchSize ?? autoBatchSize(allTmpKeys.length + 1 + (versionGuard.guard ? 1 : 0));
      for (let i = 0; i < updates.length; i += batchSz) {
        const batch = updates.slice(i, i + batchSz);
        const values: unknown[] = [];
        const tuples: string[] = [];

        for (const [bi, row] of batch.entries()) {
          const rec = row as Record<string, unknown>;
          const params: string[] = [];
          values.push(i + bi);
          params.push(`$${values.length}`);
          for (const k of allTmpKeys) {
            const sqlName = getColumnName(entity, k);
            const colMeta = meta.columns[sqlName];
            if (matchProps.has(k)) {
              values.push(jsValueToPgParam(rec[k], matchCols.find((c) => c.propertyKey === k)!.hints));
              params.push(`$${values.length}`);
            } else if (auditable && actor !== undefined) {
              const col = Object.values(meta.columns).find((c) => c.propertyKey === k);
              if (col?.auditableType === AuditableFieldType.UPDATED_AT) {
                params.push(DAL_NOW_SQL);
              } else if (col?.auditableType === AuditableFieldType.UPDATED_BY) {
                values.push(actor);
                params.push(`$${values.length}`);
              } else {
                const rawVal = rec[k] ?? null;
                if (rawVal === (DAL_NOW as unknown)) {
                  if (!acceptsDalNow(col)) {
                    throw new ValidationError(`${meta.entityClassName}.${k}: DAL_NOW requires a timestamp column`);
                  }
                  params.push(DAL_NOW_SQL);
                } else {
                  const pgVal = col ? jsValueToPgParam(rawVal, columnHintsFromMetaColumn(col)) : rawVal;
                  values.push(pgVal);
                  params.push(`$${values.length}`);
                }
              }
            } else {
              const rawVal = rec[k] ?? null;
              if (rawVal === (DAL_NOW as unknown)) {
                if (!acceptsDalNow(colMeta)) {
                  throw new ValidationError(`${meta.entityClassName}.${k}: DAL_NOW requires a timestamp column`);
                }
                params.push(DAL_NOW_SQL);
              } else {
                const pgVal = colMeta ? jsValueToPgParam(rawVal, columnHintsFromMetaColumn(colMeta)) : rawVal;
                values.push(pgVal);
                params.push(`$${values.length}`);
              }
            }
          }
          if (versionGuard.guard) {
            values.push(versionGuard.versions[i + bi]);
            params.push(`$${values.length}`);
          }
          tuples.push(`(${params.join(", ")})`);
        }

        const tmpColsSql = "row_ix, " + allTmpKeys.map((k) => quoteIdent(getColumnName(entity, k))).join(", ")
          + (versionGuard.guard ? `, ${quoteIdent("expected_version")}` : "");
        await client.query(`INSERT INTO ${quoteIdent(tmpName)} (${tmpColsSql}) VALUES ${tuples.join(", ")}`, values);
        this.assertBulkAlive(deadline, "updateMany");
      }

      // 3. Single UPDATE FROM temp table
      const setCols = updateKeys.map((k) => {
        const sqlName = getColumnName(entity, k);
        return `${quoteIdent(sqlName)} = tmp.${quoteIdent(sqlName)}`;
      });
      setCols.push(...auditSetCols);

      // If audit is enabled, capture old records BEFORE the update (same transaction)
      // so we can compute deltas and insert audit records atomically.
      let tmpOldName: string | null = null;
      const auditEnabled = !!(auditable && actor !== undefined && (options as AuditableWriteOptions).audit);

      if (auditEnabled) {
        // Create a temp table snapshot of the rows that will be updated.
        // INNER JOIN with the update temp table for efficient matching.
        tmpOldName = `tmp_old_${meta.tableName}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
        await client.query(
          `CREATE TEMP TABLE ${quoteIdent(tmpOldName)} ON COMMIT DROP AS ` +
          `SELECT t.* FROM ${table} t ` +
          `INNER JOIN ${quoteIdent(tmpName)} tmp ` +
          `ON ${this.bulkJoinPredicate("t", "tmp", matchCols)}`,
        );
      }

      // Ambiguity guard — any tmp item matching >1 row raises ERR10, aborting
      // the whole transaction before any write.
      await client.query(this.bulkAmbiguousSql(meta, table, matchCols, tmpName, "updateMany"));

      // No RETURNING — bulk ops return nothing (204 contract); rowCount comes
      // from the command tag.
      // Version guard pre-check (same-tx): stale/vanished/incoherent rows →
      // one pg_raise (ERR01, ERR03 all-vanished, ERR10 incoherent) before any
      // write happens.
      if (versionGuard.guard) {
        await client.query(
          this.bulkStaleDiagnoseSql(meta, table, matchCols, tmpName, versionGuard.versionColSqlName, "updateMany"),
        );
        this.assertBulkAlive(deadline, "updateMany");
      }

      // Write-once freeze — the uniform bulk set is ONE logical write on
      // every row: even ONE already-set slot makes the user's intent
      // impossible, so the whole batch is rejected before any write
      // (all-or-nothing, never a silent partial = drift between rows).
      // Zero cost when no write-once column rides the set. Columns derive
      // from the persistence meta — never hand-authored per entity.
      const writeOnceSqlNames = Object.values(meta.columns)
        .filter((c) => c.writeMode === "once" && updateKeys.includes(c.propertyKey))
        .map((c) => c.sqlName);
      if (writeOnceSqlNames.length > 0) {
        await client.query(
          this.bulkWriteOnceDiagnoseSql(meta, table, matchCols, tmpName, writeOnceSqlNames, "updateMany"),
        );
        this.assertBulkAlive(deadline, "updateMany");
      }

      const updateSql =
        `UPDATE ${table} SET ${setCols.join(", ")} FROM ${quoteIdent(tmpName)} tmp ` +
        `WHERE ${this.bulkJoinPredicate(table, "tmp", matchCols)}` +
        (versionGuard.guard ? ` AND ${table}.${quoteIdent(versionGuard.versionColSqlName)} = tmp.expected_version` : "");
      const result = await client.query(updateSql);

      // Race guard — concurrent commit between pre-check and UPDATE.
      if (versionGuard.guard && (result.rowCount ?? 0) < updates.length) {
        throw new OptimisticLockError(
          `updateMany: ${updates.length - (result.rowCount ?? 0)} row(s) changed concurrently during the bulk operation on ${meta.entityClassName} — rolled back.`,
        );
      }

      // 4. Insert audit records atomically (same transaction as the UPDATE).
      // Delta is computed entirely in SQL using jsonb_build_object + jsonb_strip_nulls.
      // No records are fetched into Node.js memory — fully scalable.
      if (auditEnabled && tmpOldName && result.rowCount && result.rowCount > 0) {
        const auditTable = `${quoteIdent(meta.tableSchema)}.${quoteIdent(`${meta.tableName}_audit`)}`;
        const hasId = hasSurrogateId(meta);
        const versionCol = Object.values(meta.columns).find((c) => c.auditableType === AuditableFieldType.VERSION);

        // Build the jsonb_build_object(...) argument list dynamically from meta.columns.
        // Exclude audit-only fields that don't change during UPDATE:
        // CREATED_AT, CREATED_BY (AuditableFieldType)
        // DELETED_AT, DELETED_BY (DeletableFieldType)
        // Identified by metadata enums, not by hardcoded column names.
        const deltaColumns = Object.values(meta.columns).filter((c) =>
          c.auditableType !== AuditableFieldType.CREATED_AT &&
          c.auditableType !== AuditableFieldType.CREATED_BY &&
          c.deletableType !== DeletableFieldType.DELETED_AT &&
          c.deletableType !== DeletableFieldType.DELETED_BY,
        );

        const deltaExpr = deltaColumns
          .map((c) => {
            const col = quoteIdent(c.sqlName);
            return `'${c.sqlName}', CASE WHEN o.${col} IS DISTINCT FROM u.${col} THEN jsonb_build_object('old', o.${col}, 'new', u.${col}) END`;
          })
          .join(",\n          ");

        const auditSql =
          `INSERT INTO ${auditTable} (${hasId ? "entity_id, " : ""}entity_uuid, action, changed_at, changed_by, version, delta)\n` +
          `          SELECT ${hasId ? `u.${quoteIdent("id")}, ` : ""}u.uuid, 'UPDATE', clock_timestamp(), $1, u.${quoteIdent(versionCol!.sqlName)},\n` +
          `            jsonb_strip_nulls(jsonb_build_object(\n` +
          `              ${deltaExpr}\n` +
          `            ))\n` +
          `          FROM ${table} u\n` +
          `          INNER JOIN ${quoteIdent(tmpOldName)} o ON ${this.bulkJoinPredicate("u", "o", matchCols)}`;

        await client.query(auditSql, [actor]);
      }

      if (owned) await client.query("COMMIT");
      this.emitBulkEntityEvents(entity, meta, options, "bulk_update", updates as Array<Record<string, unknown>>, result.rowCount ?? 0);
      return { received: updates.length, affected: result.rowCount ?? 0 };
    } catch (err) {
      if (owned) await this.bulkAbort(client);
      throw err;
    } finally {
      if (owned) (client as any).release?.();
    }
  }

  // ─── Internal helpers ──────────────────────────────────────────────────────

  /** Get a PoolClient for transactional operations. */
  private async getClient(): Promise<PoolClient> {
    if (this.poolBound()) {
      return (this.db as Pool).connect();
    }
    // Already a PoolClient — return a no-op release wrapper
    const client = this.db as PoolClient;
    return Object.assign(client, { release: () => {} });
  }
}
