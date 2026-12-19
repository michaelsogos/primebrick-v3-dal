/**
 * Bridge JS values ↔ PostgreSQL parameters / wire values for the DAL.
 *
 * Runtime io is driven by three deterministic sources — never by property
 * names and never by `design:type` (transpiler-dependent):
 *
 *   1. explicit `@Column` metadata (`pgType`, `jsType`)
 *   2. semantic decorator flags (`@AuditableField(*_AT)`, `@DeletableField`,
 *      `@SynchronizableField`)
 *   3. value shape (`Date` / `Decimal` / `Vector` / `bigint` instances)
 *
 * Type mapping (entity annotation → storage type) is done once, statically,
 * in the schema pipeline — runtime only needs to convert VALUES.
 */

import { Decimal, dec, toPG } from "@primebrick/core/decimal";
import { Vector } from "../types/vector.js";
import type { EntityPersistenceMeta } from "./entity-decorators.js";
import type { JsType } from "./entity-ts-to-pg.js";

export type ColumnPgPersistenceHints = {
  sqlName: string;
  /** Resolved storage type from runtime meta — explicit pgType or semantic
   *  pin (`'text'` when unknown). Non-authoritative: used as a codec hint,
   *  not as schema truth. */
  inferredPgType: string;
  pgType?: string;
  /** Explicit runtime hydration marker — see `ColumnOptions.jsType`. */
  jsType?: JsType;
  isAuditable?: boolean;
  auditableType?: string;
  isDeletable?: boolean;
  deletableType?: string;
  isSynchronizable?: boolean;
  synchronizableType?: string;
};

export function columnHintsFromMetaColumn(
  col: EntityPersistenceMeta["columns"][string]
): ColumnPgPersistenceHints {
  return {
    sqlName: col.sqlName,
    inferredPgType: col.inferredPgType,
    pgType: col.pgType,
    jsType: col.jsType,
    isAuditable: col.isAuditable,
    auditableType: col.auditableType,
    isDeletable: col.isDeletable,
    deletableType: col.deletableType,
    isSynchronizable: col.isSynchronizable,
    synchronizableType: col.synchronizableType,
  };
}

/** Effective storage type in PostgreSQL (explicit `pgType` wins over inference). */
export function effectivePgStorageType(h: ColumnPgPersistenceHints): string {
  return (h.pgType ?? h.inferredPgType).toLowerCase().trim();
}

/**
 * Column carries a `Date`-valued property — an audit/deletable/sync `*_AT`
 * field, an `instant` codec hint, or an explicit timestamptz/timestamp
 * pgType. `date`/`time`/`timetz` columns are `ISODate`/`ISOTime` strings —
 * NOT Dates — by contract.
 */
export function isLogicalJsDateColumn(h: ColumnPgPersistenceHints): boolean {
  if (h.jsType === "instant") return true;
  if (h.auditableType === "CREATED_AT" || h.auditableType === "UPDATED_AT") return true;
  if (h.deletableType === "DELETED_AT") return true;
  if (h.synchronizableType === "LAST_SYNCED_AT") return true;
  // explicit pgType or semantic pin resolve to the timestamp family —
  // `date`/`time` are ISODate/ISOTime strings, NOT Dates, by contract.
  return /^(timestamp|timestamptz)\b/.test(effectivePgStorageType(h));
}

/** Column carries a `Decimal` value (`numeric` storage). */
function isDecimalColumn(h: ColumnPgPersistenceHints): boolean {
  return h.jsType === "decimal" || /^(numeric|decimal)\b/.test(effectivePgStorageType(h));
}

/** Element type for one-dimensional PG array storage, aliases folded. */
function arrayElementStorageType(h: ColumnPgPersistenceHints): string | null {
  const stor = effectivePgStorageType(h);
  if (!stor.endsWith("[]")) return null;
  const el = stor.slice(0, -2).trim();
  if (el === "bigint" || el === "int8") return "int8";
  if (el === "decimal" || el === "numeric") return "numeric";
  return el;
}

function isBigintArrayColumn(h: ColumnPgPersistenceHints): boolean {
  return arrayElementStorageType(h) === "int8";
}

function isDecimalArrayColumn(h: ColumnPgPersistenceHints): boolean {
  return arrayElementStorageType(h) === "numeric";
}

function decimalArrayElement(value: unknown): unknown {
  if (value === null || value === undefined || value instanceof Decimal) return value;
  if (typeof value === "string") return dec(value.replace(/d$/, ""));
  if (typeof value === "number" || typeof value === "bigint") return dec(value);
  return value;
}

function bigintArrayElement(value: unknown): unknown {
  if (value === null || value === undefined || typeof value === "bigint") return value;
  if (typeof value === "number" || typeof value === "string") return BigInt(value);
  return value;
}

/** Column carries a `Vector` value (pgvector `vector(N)` storage). */
function isVectorColumn(h: ColumnPgPersistenceHints): boolean {
  return h.jsType === "vector" || effectivePgStorageType(h).startsWith("vector");
}

/**
 * `DAL_NOW` — write-path marker that renders `clock_timestamp()` as a SQL
 * literal (not a bound parameter) in generated INSERT/UPDATE statements.
 * Pass it as a column value on `insert`/`update`/bulk paths for columns
 * that mean "DB-clock at write instant" (`used_at`, `sent_at`,
 * `status_changed_at`, …). `Symbol.for` keeps identity stable across
 * duplicated library copies (remote module bundles ship their own dal).
 *
 * Audit clocks (`created_at`, `updated_at`, `deleted_at`, audit
 * `changed_at`) never need it — the write path stamps them itself.
 * Rejected on non-timestamp columns.
 */
export const DAL_NOW = Symbol.for("primebrick.dal.now");
export type DalNow = symbol;

/** SQL text the sentinel renders as. Single clock function — the doctrine. */
export const DAL_NOW_SQL = "clock_timestamp()";

/** True when `colMeta` describes a timestamp-ish column that may carry
 *  the marker. Accepts `instant` jsType or a timestamp/date column type.
 *  The type is resolved through the documented runtime cascade — explicit
 *  `pgType`, else `inferredPgType` (which carries semantic-pin resolutions
 *  like `@SynchronizableField` → timestamptz): never the explicit `pgType`
 *  alone, or pin-only columns are rejected despite being timestamps by
 *  contract (see `effectivePgStorageType` above). */
export function acceptsDalNow(col: { jsType?: unknown; pgType?: string; inferredPgType?: string } | undefined): boolean {
  if (!col) return false;
  if (col.jsType === "instant") return true;
  const t = (col.pgType ?? col.inferredPgType ?? "").toLowerCase();
  return t.startsWith("timestamp") || t === "date" || t === "timestamptz";
}

/**
 * Value to pass to `node-pg` query parameters.
 * `Date` → passthrough (timestamptz) or `YYYY-MM-DD` (SQL `date`);
 * `Decimal` → plain numeric string; `Vector`/`number[]` → `'[…]'` literal;
 * jsonb payloads → JSON string (nested bigint → number — jsonb numerics are
 * doubles anyway and BigInt breaks JSON.stringify).
 */
export function jsValueToPgParam(value: unknown, h: ColumnPgPersistenceHints): unknown {
  if (value === null || value === undefined) return value;
  const stor = effectivePgStorageType(h);
  if (value instanceof Date) {
    if (stor === "date" || /^date\b/i.test(stor)) {
      return value.toISOString().slice(0, 10);
    }
    return value;
  }
  if (value instanceof Decimal) return toPG(value);
  if (Array.isArray(value) && isDecimalArrayColumn(h)) {
    return value.map((v) => (v instanceof Decimal ? toPG(v) : v));
  }
  if (value instanceof Vector) return value.toString();
  if (typeof value === "string" && isLogicalJsDateColumn(h)) {
    const d = new Date(value);
    if (!Number.isNaN(d.getTime())) return jsValueToPgParam(d, h);
  }
  if (isVectorColumn(h)) {
    if (Array.isArray(value)) return `[${value.join(",")}]`;
    return value;
  }
  if (stor === "jsonb" || stor === "json") {
    if (typeof value === "object") {
      return JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? Number(v) : v));
    }
    if (typeof value === "bigint") return Number(value);
  }
  return value;
}

/**
 * Normalise a driver value into the entity-side type: `Date` for date-like
 * columns, `Decimal` for numeric columns, `Vector` for vector columns.
 * Driver-native shapes (pg already returns `Date`/`bigint`/arrays) pass
 * through unchanged.
 */
export function pgValueToJsValue(value: unknown, h: ColumnPgPersistenceHints): unknown {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    if (isBigintArrayColumn(h)) return value.map(bigintArrayElement);
    if (isDecimalArrayColumn(h)) return value.map(decimalArrayElement);
  }
  // bigint hydration is wired by construction: when the entity declares the
  // property bigint — the runtime-visible signals being the explicit
  // `jsType: "bigint"` codec or the `@AuditableField(VERSION)` semantic pin
  // (int4 STORAGE by deliberate pin, bigint TS representation by doctrine)
  // — the driver int4/number is normalised to BigInt here, so the type
  // annotation never lies at runtime. Lossless (int4 ⊂ bigint) and
  // idempotent (driver-native bigint from real int8 columns passes through).
  if (h.jsType === "bigint" || h.auditableType === "VERSION") {
    if (typeof value === "bigint") return value;
    if (typeof value === "number" || typeof value === "string") return BigInt(value);
    return value;
  }
  if (typeof h.jsType === "function") {
    const cls = h.jsType;
    if (value instanceof cls) return value;
    const revive = (v: unknown): unknown =>
      typeof cls.fromJson === "function"
        ? cls.fromJson(v)
        : Object.assign(Object.create(cls.prototype), v);
    return Array.isArray(value) ? value.map(revive) : revive(value);
  }
  if (isDecimalColumn(h)) {
    if (value instanceof Decimal) return value;
    if (typeof value === "string") return dec(value.replace(/d$/, ""));
    if (typeof value === "number" || typeof value === "bigint") return dec(value);
    return value;
  }
  if (isVectorColumn(h)) {
    if (value instanceof Vector) return value;
    if (typeof value === "string" || Array.isArray(value)) return Vector.from(value);
    return value;
  }
  if (isLogicalJsDateColumn(h)) {
    if (value instanceof Date) return value;
    if (typeof value === "string" || typeof value === "number") {
      const d = new Date(value);
      return Number.isNaN(d.getTime()) ? value : d;
    }
  }
  return value;
}

export function entityDateToApiIso(value: Date): string {
  return value.toISOString();
}

/**
 * After `Object.assign` from JSON, restore column-typed values on the
 * entity: `instant` → `Date`, `decimal` → `Decimal` (wire `"N.Nd"` or a
 * bare numeric string), `vector` → `Vector`.
 */
export function hydrateEntityDateFieldsFromJson<T extends object>(
  instance: T,
  meta: EntityPersistenceMeta
): void {
  for (const col of Object.values(meta.columns)) {
    const h = columnHintsFromMetaColumn(col);
    const key = col.propertyKey as keyof T;
    const v = instance[key];
    if (v === null || v === undefined) continue;
    const converted = pgValueToJsValue(v, h);
    if (converted !== v) {
      (instance as Record<string, unknown>)[col.propertyKey] = converted;
    }
  }
}

/**
 * Canonical entity-row hydration — the single funnel that makes the
 * "RETURNING/read rows are hydrated into entity shape" contract true by
 * construction on EVERY path. Resolution is tolerant by design: a row key
 * is resolved to its column through the optional RETURNING alias map first,
 * then as a sqlName, then as a propertyKey; `@Calculated` projections
 * hydrate through their declared result pgType. Unknown keys pass through
 * unchanged (joins/expr projections carry no entity-column contract).
 *
 * Resolution maps are cached per entity meta — the per-row cost is one
 * type-dispatch per populated key, nothing more.
 */

const propKeyToSqlNameCache = new WeakMap<EntityPersistenceMeta, Map<string, string>>();

function propKeyToSqlName(meta: EntityPersistenceMeta): Map<string, string> {
  let m = propKeyToSqlNameCache.get(meta);
  if (!m) {
    m = new Map<string, string>();
    for (const c of Object.values(meta.columns)) m.set(c.propertyKey, c.sqlName);
    propKeyToSqlNameCache.set(meta, m);
  }
  return m;
}

export function hydrateEntityRow(
  meta: EntityPersistenceMeta,
  row: Record<string, unknown>,
  rowKeyToSqlName?: Map<string, string> | null,
): Record<string, unknown> {
  const propMap = propKeyToSqlName(meta);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined) {
      out[k] = v;
      continue;
    }
    const sqlName = rowKeyToSqlName?.get(k) ?? (meta.columns[k] ? k : propMap.get(k));
    const col = sqlName ? meta.columns[sqlName] : undefined;
    if (col) {
      out[k] = pgValueToJsValue(v, columnHintsFromMetaColumn(col));
      continue;
    }
    const calc = (meta as { calculated?: Record<string, { pgType?: string }> }).calculated?.[sqlName ?? k];
    out[k] = calc?.pgType
      ? pgValueToJsValue(v, { sqlName: sqlName ?? k, inferredPgType: calc.pgType, pgType: calc.pgType })
      : v;
  }
  return out;
}

/** Batch form — rows share the entity meta, hydrate each in place semantics. */
export function hydrateEntityRows(
  meta: EntityPersistenceMeta,
  rows: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  return rows.map((r) => hydrateEntityRow(meta, r));
}
