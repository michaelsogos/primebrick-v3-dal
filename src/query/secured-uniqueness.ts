/**
 * Secured hard-uniqueness enforcement — piece 12.3 RATIFIED, mai riaprire.
 *
 * The ratified shape:
 *   pg_advisory_xact_lock su (entity,column) — cross-replica serialization
 *   through PG itself (vault precedent) → inside the lock, writers are
 *   serialized so the READ COMMITTED per-statement snapshot observes every
 *   committed write, never stale → index fast-path (hash lookup O(1) —
 *   the steady-state bulk) → delta-scan of exactly the rows the index does
 *   NOT cover (the definitional watermark — no timestamp/clock-skew hole)
 *   with decrypt-compare in pure RAM → plaintext never leaves RAM, the
 *   failure direction is safe by construction.
 *
 * Alive-only semantics — the plaintext platform contract, empirically:
 * every physical unique index on a deletable entity is partial
 * `WHERE (deleted_at IS NULL)` (pg_indexes evidence). Secured uniqueness
 * behaves exactly like any other column: soft-deleted rows never collide.
 *
 * Deterministic lock ordering: a multi-column write acquires the per-column
 * locks in alphabetical sqlName order — anti-deadlock by construction.
 * The lock is transaction-scoped: released automatically at commit/rollback
 * — the caller's execute MUST be the tx-bound one.
 */

import type { FieldKeyCustodyPort } from "../crypto/field-key-custody.js";
import { openRowsSecuredInPlace, deserializeSecuredScalarsInPlace } from "../crypto/field-read-path.js";
import { DuplicateRecordError } from "../errors/errors.js";
import { ramIndexEnsure, type RamIndexColumn, type RamIndexPorts } from "./ram-index.js";

const LOCK_NAMESPACE = 920002; // vault owns 920001 — FLE uniqueness owns this one

function fnv1a32(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  // signed int32 — pg_advisory_xact_lock(int,int) takes signed
  return h | 0;
}

const quoteIdent = (ident: string): string => `"${ident.replace(/"/g, '""')}"`;

export interface SecuredUniqueColumnCheck {
  propertyKey: string;
  sqlName: string;
  pgType?: string;
  /** The plaintext candidate value being written (null/undefined skips —
   *  SQL tri-state: null is never a duplicate). */
  value: unknown;
  /** Self-exclusion on update — the row being rewritten holds the value
   *  legitimately; a match on its own uuid is not a conflict. */
  excludeUuid?: string;
}

export interface AssertSecuredUniqueInput {
  schema: string;
  tableName: string;
  entityApiName?: string;
  /** Hot secured columns of the entity (the index shape — superset of the
   *  checked ones; the index is per-table, never per-column). */
  indexColumns: RamIndexColumn[];
  checks: SecuredUniqueColumnCheck[];
  /** Whether the entity is soft-deletable — alive-only filtering applies. */
  deletable: boolean;
  custody: FieldKeyCustodyPort;
  /** TX-BOUND execute — the advisory lock is xact-scoped: it must live and
   *  die inside the same transaction as the write it protects. */
  execute: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>;
}

/**
 * Assert uniqueness of secured values about to be written. Throws
 * DuplicateRecordError on the first conflict; returns void when every
 * value is unique among alive rows. MUST run inside the write transaction
 * (the xact lock brackets exactly the critical section it serializes).
 */
export async function assertSecuredUniqueValues(input: AssertSecuredUniqueInput): Promise<void> {
  const checks = input.checks
    .filter((c) => c.value !== null && c.value !== undefined)
    .sort((a, b) => a.sqlName.localeCompare(b.sqlName)); // deterministic lock ordering — anti-deadlock by construction
  if (checks.length === 0) return;

  const ports: RamIndexPorts = { custody: input.custody, execute: input.execute };
  const index = ramIndexEnsure(input.schema, input.tableName, input.indexColumns, ports, input.entityApiName);

  const extTable = `${quoteIdent(input.schema)}.${quoteIdent(input.tableName + "_pii")}`;
  const baseTable = `${quoteIdent(input.schema)}.${quoteIdent(input.tableName)}`;

  for (const check of checks) {
    // Warm BEFORE the lock — completeness is mandatory (piece 6.8) and the
    // scan cost never belongs inside the critical section. Anything committed
    // between warm and lock acquisition is caught by the delta-scan: writers
    // are serialized, so inside the lock the committed state is final.
    await index.warmColumn(check.propertyKey);

    const lockKey = fnv1a32(`${input.schema}.${input.tableName}.${check.sqlName}`);
    await input.execute("SELECT pg_advisory_xact_lock($1, $2)", [LOCK_NAMESPACE, lockKey]);

    const serialized = String(check.value);
    const conflicts = new Set<string>();

    // ── fast path: hash lookup over the warm index (steady-state bulk) ──
    const candidates = await index.evaluate(check.propertyKey, "=", check.value);
    candidates.delete(check.excludeUuid ?? "");
    if (candidates.size > 0) {
      // alive-only filtering — the index carries every row, deleted ones
      // included (completeness); uniqueness mirrors the plaintext contract
      const aliveFilter = input.deletable ? ` AND ${quoteIdent("deleted_at")} IS NULL` : "";
      const aliveRes = await input.execute(
        `SELECT ${quoteIdent("uuid")} AS uuid FROM ${baseTable} WHERE ${quoteIdent("uuid")} = ANY($1::uuid[])${aliveFilter}`,
        [[...candidates]],
      );
      for (const row of aliveRes.rows as Array<{ uuid: string }>) conflicts.add(row.uuid);
    }

    // ── delta-scan: exactly the rows the index does NOT cover — the
    //    definitional watermark. Writers are serialized inside the lock,
    //    so anything committed is visible (READ COMMITTED per-statement
    //    snapshot) and anything visible-but-unknown is scanned here. ──
    const known = index.knownUuids(check.propertyKey);
    const deltaAliveFilter = input.deletable ? ` AND b.${quoteIdent("deleted_at")} IS NULL` : "";
    const deltaSql =
      `SELECT e.${quoteIdent("entity_uuid")} AS entity_uuid, e.${quoteIdent(check.sqlName)} AS value ` +
      `FROM ${extTable} e JOIN ${baseTable} b ON b.${quoteIdent("uuid")} = e.${quoteIdent("entity_uuid")} ` +
      `WHERE e.${quoteIdent("entity_uuid")} <> ALL($1::uuid[])${deltaAliveFilter}`;
    const deltaRes = await input.execute(deltaSql, [known.length > 0 ? known : ["00000000-0000-0000-0000-000000000000"]]);
    const deltaRows = (deltaRes.rows as Array<{ entity_uuid: string; value: unknown }>).map((r) => ({
      uuid: r.entity_uuid,
      [check.propertyKey]: r.value,
    }));
    if (deltaRows.length > 0) {
      await openRowsSecuredInPlace({
        schema: input.schema,
        rows: deltaRows as unknown as Array<Record<string, unknown>>,
        securedPropKeys: [check.propertyKey],
        custody: input.custody,
        execute: input.execute,
      });
      deserializeSecuredScalarsInPlace(
        deltaRows as unknown as Array<Record<string, unknown>>,
        [check.propertyKey],
        { [check.propertyKey]: check.pgType },
      );
      for (const row of deltaRows) {
        // convergence: the scanned rows enter the index for free — the
        // delta shrinks to zero in steady state
        index.updateRow(row.uuid as string, { [check.propertyKey]: (row as Record<string, unknown>)[check.propertyKey] });
        const cellValue = (row as Record<string, unknown>)[check.propertyKey];
        if (cellValue === null || cellValue === undefined) continue; // tri-state
        if (String(cellValue) === serialized && row.uuid !== check.excludeUuid) {
          conflicts.add(row.uuid as string);
        }
      }
    }

    if (conflicts.size > 0) {
      throw new DuplicateRecordError(
        `${input.entityApiName ?? input.tableName}.${check.propertyKey}: the value already exists on another record`,
      );
    }
  }
}
