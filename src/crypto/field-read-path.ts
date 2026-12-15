/**
 * FLE read-path helpers — the decrypt edge (piece 5 ratified).
 *
 * Repository reads return ciphertext-shaped rows always; the transition to
 * plaintext happens ONCE, transparently, role-independent, at the
 * entity-service edge — structurally after the cache boundary so Redis+AOF
 * never carries plaintext by construction. Display decrypt is page-bounded
 * by platform design (single-record or paged reads).
 */

import { openFieldValue } from "./field-seal.js";
import { FleCustodyNotConfiguredError, type FieldKeyCustodyPort } from "./field-key-custody.js";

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
    const dek = await custody.resolveDek({ schema, subject, execute });
    for (const key of securedPropKeys) {
      const v = row[key];
      if (typeof v === "string" && v.startsWith(ENC_PREFIX)) {
        row[key] = openFieldValue(dek, v);
      }
    }
  }
}
