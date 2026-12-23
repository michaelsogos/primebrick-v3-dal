/**
 * Field write-path helpers — the FLE payload split + ext-row write
 * (piece 4 ratified). Pure mechanics extracted so the repository write
 * methods stay surgical hooks, never crypto implementers:
 *
 * - the split partitions the payload: secured columns NEVER enter the
 *   base INSERT column list — the base row physically cannot carry them
 *   (enforcement-by-construction, not discipline);
 * - sealing happens app-side BEFORE any SQL parameter exists (piece 6
 *   emenda: plaintext never transits PG staging, temp tables included);
 * - the ext row write joins the caller's transaction through the same
 *   query channel — base row + ext row + key row commit atomically.
 *
 * Null semantics (piece 4.7 ratified): `undefined` = untouched (never in
 * the key list by the time we run), `null` = clear-value — no key consumed,
 * the ext column carries NULL with the same relational meaning.
 *
 * Value typing (piece M5.0 — the explicit decision the v1 docstring
 * deferred): strings seal RAW, unchanged since v1 — the crypto envelope
 * never versioned value encodings. Non-string scalars (number, boolean)
 * seal as their JSON serialization; the read path deserializes driven by
 * the column type from meta — never by envelope sniffing, so string
 * columns can never misparse. JSON number round-trip is exact for
 * float64, which the numeric round-trip spec asserts verbatim. Objects/
 * arrays are not valid secured scalar values — a constructive
 * ValidationError, never a silent coercion.
 */

import { extJsonStringify } from "@primebrick/core";
import { ValidationError } from "../errors/errors.js";
import { sealFieldValue, openFieldValue } from "./field-seal.js";
import { FleCustodyNotConfiguredError as CustodyNotConfigured, type FieldKeyCustodyPort } from "./field-key-custody.js";

/** One secured payload entry lifted out of the base write. */
export interface SecuredWriteValue {
  propertyKey: string;
  sqlName: string;
  /** The raw payload value — string to seal, null to clear. */
  value: unknown;
}

export interface SecuredPartition {
  /** Payload keys that ride the base INSERT (secured keys removed). */
  baseKeys: string[];
  /** Secured entries held aside for the ext write — in payload order. */
  secured: SecuredWriteValue[];
}

/** Partition the write payload: secured columns out of the base funnel.
 *  The caller passes the already-validated key list — unknown keys never
 *  reach here. */
export function partitionSecuredKeys<TColumnMeta extends { sqlName: string; fieldSecured?: boolean }>(
  columns: Record<string, TColumnMeta>,
  resolveSqlName: (propertyKey: string) => string,
  keys: string[],
  rec: Record<string, unknown>,
): SecuredPartition {
  const baseKeys: string[] = [];
  const secured: SecuredWriteValue[] = [];
  for (const k of keys) {
    const sqlName = resolveSqlName(k);
    if (columns[sqlName]?.fieldSecured === true) {
      secured.push({ propertyKey: k, sqlName, value: rec[k] });
    } else {
      baseKeys.push(k);
    }
  }
  return { baseKeys, secured };
}

/** The ciphertext-or-null representation of the secured entries — the
 *  shape the audit delta carries (piece 7: audit porta ciphertext) and the
 *  ext row physically stores. Sealing is the SAME operation for both —
 *  one seal per value, one iv, zero divergence possible. */
export interface SealedExtValues {
  /** sqlName → ciphertext (`enc:v1:<subject>:…`) or null (clear-value). */
  bySqlName: Record<string, string | null>;
  /** propertyKey → same — for callers keyed on TS properties (audit delta). */
  byPropertyKey: Record<string, string | null>;
}

/** Seal the secured values under the subject's DEK — one resolution per
 *  write, one seal per non-null value. Null is clear-value: carried as
 *  null, never sealed, no key consumed for it. */
export async function sealSecuredValues(input: {
  schema: string;
  subject: string;
  secured: SecuredWriteValue[];
  custody: FieldKeyCustodyPort | undefined;
  execute: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>;
}): Promise<SealedExtValues> {
  const { schema, subject, secured, custody, execute } = input;
  if (custody === undefined) {
    throw new CustodyNotConfigured(
      `write on secured fields of schema "${schema}" without an injected FieldKeyCustodyPort — ` +
        `sealing is impossible, so the write is impossible (fail-closed by construction)`,
    );
  }
  // Key resolution is unconditional when any secured field is written —
  // even all-null writes keep the row-key binding stable and uniform; the
  // cost is one upsert in the same tx, the win is zero branching.
  const dek = await custody.resolveDek({ schema, subject, execute });
  const bySqlName: Record<string, string | null> = {};
  const byPropertyKey: Record<string, string | null> = {};
  for (const entry of secured) {
    if (entry.value === null) {
      bySqlName[entry.sqlName] = null;
      byPropertyKey[entry.propertyKey] = null;
      continue;
    }
    if (typeof entry.value !== "string" && typeof entry.value !== "number" && typeof entry.value !== "boolean") {
      throw new ValidationError(
        `secured column ${entry.sqlName}: sealed values are scalars (string/number/boolean) — got ${typeof entry.value} (never a silent coercion)`,
      );
    }
    // Strings seal raw (v1 format unchanged); numbers/booleans seal as
    // their JSON serialization — the read path deserializes driven by the
    // column type, never by envelope sniffing.
    const serialized = typeof entry.value === "string" ? entry.value : extJsonStringify(entry.value);
    const ciphertext = sealFieldValue(dek, subject, serialized);
    bySqlName[entry.sqlName] = ciphertext;
    byPropertyKey[entry.propertyKey] = ciphertext;
  }
  return { bySqlName, byPropertyKey };
}

const quoteIdent = (ident: string): string => `"${ident.replace(/"/g, '""')}"`;

/** Upsert the ext row — `<schema>.<table>_pii (entity_uuid, <cols…>)`.
 *  Upsert uniformly: create writes a fresh row, update may touch secured
 *  fields of a row whose ext row never existed — one shape, zero branching.
 *  Runs on the caller's query channel (tx-scoped when the write is). */
export async function writeExtRow(input: {
  schema: string;
  tableName: string;
  subject: string;
  sealed: SealedExtValues;
  execute: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>;
}): Promise<void> {
  const { schema, tableName, subject, sealed, execute } = input;
  const cols = Object.keys(sealed.bySqlName);
  if (cols.length === 0) return;
  const colIdents = cols.map(quoteIdent);
  const values: unknown[] = [subject, ...cols.map((c) => sealed.bySqlName[c])];
  const placeholders = values.map((_, i) => `$${i + 1}`);
  const updateSet = cols.map((c) => `${quoteIdent(c)} = EXCLUDED.${quoteIdent(c)}`).join(", ");
  await execute(
    `INSERT INTO ${quoteIdent(schema)}.${quoteIdent(`${tableName}_pii`)} (entity_uuid, ${colIdents.join(", ")})` +
      ` VALUES (${placeholders.join(", ")})` +
      ` ON CONFLICT (entity_uuid) DO UPDATE SET ${updateSet}`,
    values,
  );
}

/** Read the ext row ciphertexts — the clone re-seal source (piece 4.6):
 *  open with the SOURCE subject key, never a ciphertext copy. */
export async function readExtRow(input: {
  schema: string;
  tableName: string;
  subject: string;
  securedSqlNames: string[];
  execute: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>;
}): Promise<Record<string, string | null>> {
  const { schema, tableName, subject, securedSqlNames, execute } = input;
  if (securedSqlNames.length === 0) return {};
  const colIdents = securedSqlNames.map(quoteIdent).join(", ");
  const result = await execute(
    `SELECT ${colIdents} FROM ${quoteIdent(schema)}.${quoteIdent(`${tableName}_pii`)} WHERE entity_uuid = $1`,
    [subject],
  );
  const row = result.rows[0] as Record<string, string | null> | undefined;
  const out: Record<string, string | null> = {};
  for (const c of securedSqlNames) out[c] = row?.[c] ?? null;
  return out;
}

/** Open a ciphertext map back to plaintext — clone-source decoding. Null
 *  stays null (clear-value); ciphertext opens under the source DEK. */
export function openSealedValues(
  dek: Uint8Array,
  bySqlName: Record<string, string | null>,
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const [sqlName, value] of Object.entries(bySqlName)) {
    out[sqlName] = value === null ? null : openFieldValue(dek, value);
  }
  return out;
}

