/**
 * FLE read-path helpers — the decrypt edge (piece 5 ratified).
 *
 * Repository reads return ciphertext-shaped rows always; the transition to
 * plaintext happens ONCE, transparently, role-independent, at the
 * entity-service edge — structurally after the cache boundary so Redis+AOF
 * never carries plaintext by construction. Display decrypt is page-bounded
 * by platform design (single-record or paged reads).
 */

import { extJsonParse } from "@primebrick/core";
import { openFieldValue } from "./field-seal.js";
import { FleCustodyNotConfiguredError, isFleKeyDestroyed, type FieldKeyCustodyPort } from "./field-key-custody.js";

const ENC_PREFIX = "enc:v1:";

export interface OpenRowsInput {
  schema: string;
  /** Hydrated rows keyed by TS propertyKey — mutated in place. */
  rows: Array<Record<string, unknown>>;
  /** Secured columns as TS propertyKeys. */
  securedPropKeys: string[];
  custody: FieldKeyCustodyPort | undefined;
  execute: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>;
}

/** Whether a hydrated row carries any ciphertext-shaped secured value. */
export function rowCarriesCiphertext(row: Record<string, unknown>, securedPropKeys: string[]): boolean {
  return securedPropKeys.some((k) => typeof row[k] === "string" && (row[k] as string).startsWith(ENC_PREFIX));
}

/**
 * Open every ciphertext secured value in place. Null stays null (clear
 * state, never sealed-null — piece 4); non-ciphertext values pass through
 * untouched (legacy/migration shapes are a data concern, never re-sealed
 * here). Fail-closed: ciphertext present without a custody port throws —
 * ciphertext must NEVER travel further down the wire pipeline.
 */
export async function openRowsSecuredInPlace(input: OpenRowsInput): Promise<void> {
  const { schema, rows, securedPropKeys, custody, execute } = input;
  if (rows.length === 0 || securedPropKeys.length === 0) return;
  for (const row of rows) {
    if (!rowCarriesCiphertext(row, securedPropKeys)) continue;
    if (custody === undefined) {
      throw new FleCustodyNotConfiguredError(
        "read-path decrypt requires a custody port — ciphertext must never leave the pipeline unopened",
      );
    }
    const subject = row["uuid"];
    if (typeof subject !== "string" || subject.length === 0) continue;
    let dek: Uint8Array;
    try {
      dek = await custody.resolveDek({ schema, subject, execute });
    } catch (err) {
      if (isFleKeyDestroyed(err)) {
        // erased = absence by physics (piece 7 ratified): the subject's key
        // is destroyed, so the secured properties do not exist — not null,
        // not masked, not sentinel — ABSENT, for every viewer including
        // full-grant. The row survives as a business shell.
        for (const key of securedPropKeys) delete row[key];
        continue;
      }
      throw err;
    }
    for (const key of securedPropKeys) {
      const v = row[key];
      if (typeof v === "string" && v.startsWith(ENC_PREFIX)) {
        row[key] = openFieldValue(dek, v);
      }
    }
  }
}

/** Numeric/boolean pgType families — the type-driven deserialization
 *  contract (piece M5.0): non-string scalars seal as their JSON
 *  serialization write-side, so after opening they JSON.parse back to
 *  their scalar — keyed off the COLUMN TYPE, never the value shape. A
 *  text column never parses: a phone number that looks numeric stays a
 *  string, always. */
const NUMERIC_PGTYPES = new Set(["int2", "int4", "float4", "float8", "numeric"]);
const BOOLEAN_PGTYPES = new Set(["bool", "boolean"]);

/** Restore typed scalars in place after the decrypt edge — rows already
 *  opened by openRowsSecuredInPlace. Still-ciphertext values (shredded
 *  keys, strip-boundary survivors) never parse; legacy plaintext shapes
 *  that predate the typed contract survive as strings on parse failure. */
export function deserializeSecuredScalarsInPlace(
  rows: Array<Record<string, unknown>>,
  securedPropKeys: string[],
  pgTypeByPropKey: Record<string, string | undefined>,
): void {
  for (const row of rows) {
    for (const key of securedPropKeys) {
      const v = row[key];
      if (typeof v !== "string" || v.startsWith(ENC_PREFIX)) continue;
      const pgType = pgTypeByPropKey[key];
      if (pgType === undefined) continue;
      if (NUMERIC_PGTYPES.has(pgType) || BOOLEAN_PGTYPES.has(pgType)) {
        try {
          row[key] = extJsonParse(v);
        } catch {
          /* legacy plaintext shape predating the typed contract — leave as-is */
        }
      }
    }
  }
}
