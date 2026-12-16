/**
 * RAM query index — the piece-6 query plane for secured columns.
 *
 * Contract (Piece 6 RATIFIED, mai riaprire):
 *  - plaintext SOLO in RAM volatile del processo owner — stesso trust domain
 *    delle chiavi: niente persiste da nessuna parte, zero leakage derivato
 *  - struttura = array di valori + Map exact-match + operazioni native JS
 *    (benchmark: substring scan 100k = 7.5-12.5ms — niente trie/n-gram/SSE)
 *  - COMPLETEZZA OBBLIGATORIA: l'indice per colonna deve essere completo o
 *    le query mentono — eviction parziale impossibile per costruzione
 *  - warm lazy al primo tocco; scan chunked con yield (sync crypto blocca
 *    l'event-loop — il chunking lo mantiene reattivo)
 *  - il display non passa MAI dall'indice — decifra ciphertext fresco (piece 5)
 *
 * Operator semantics mirror SQL faithfully — the index is a query plane,
 * not a search approximation: `=` is byte-exact, LIKE/ILIKE carry `%`/`_`
 * pattern semantics, NULLs never match value predicates (SQL tri-state).
 */

import type { FieldKeyCustodyPort } from "../crypto/field-key-custody.js";
import { openRowsSecuredInPlace, deserializeSecuredScalarsInPlace } from "../crypto/field-read-path.js";

export interface RamIndexColumn {
  propertyKey: string;
  sqlName: string;
  pgType?: string;
}

export interface RamIndexPorts {
  custody: FieldKeyCustodyPort;
  execute: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>;
}

interface ColumnState {
  ready: boolean;
  warming?: Promise<void>;
  /** writes racing an in-flight warm — applied at warm completion so the
   *  completeness invariant holds in every ordering (scan snapshot may or
   *  may not carry the write; the buffer replays it deterministically) */
  pendingWrites?: Array<{ uuid: string; value: unknown }>;
  /** insertion-ordered entries — the scan/sort source of truth */
  entries: Array<{ uuid: string; value: unknown }>;
  /** exact-match plane: serialized-value → uuids (byte-exact semantics) */
  exact: Map<string, string[]>;
  byUuid: Map<string, unknown>;
  /** version stamps (piece 6.9) — optimistic-concurrency `version` of the
   *  row as indexed; out-of-order stale updates discard by construction */
  versionByUuid: Map<string, bigint>;
}

const quoteIdent = (ident: string): string => `"${ident.replace(/"/g, '""')}"`;

/** SQL LIKE-pattern → RegExp: `%` any-run, `_` single-char, everything else
 *  literal (the ESCAPE '\'' default — backslash escapes the wildcards). */
function likePatternToRegex(pattern: string, caseInsensitive: boolean): RegExp {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\" && i + 1 < pattern.length) {
      out += pattern[i + 1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      i++;
    } else if (ch === "%") out += "[\\s\\S]*";
    else if (ch === "_") out += "[\\s\\S]";
    else out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  out += "$";
  return new RegExp(out, caseInsensitive ? "i" : "");
}

const NUMERIC_TYPES = new Set(["float8", "float4", "int2", "int4", "int8", "numeric", "decimal"]);

export class RamQueryIndex {
  private readonly states = new Map<string, ColumnState>();

  constructor(
    private readonly schema: string,
    private readonly tableName: string,
    private readonly columns: RamIndexColumn[],
    private readonly ports: RamIndexPorts,
  ) {
    for (const c of columns) {
      this.states.set(c.propertyKey, {
        ready: false,
        entries: [],
        exact: new Map(),
        byUuid: new Map(),
        versionByUuid: new Map(),
      });
    }
  }

  hasColumn(propertyKey: string): boolean {
    return this.states.has(propertyKey);
  }

  columnKeys(): string[] {
    return [...this.states.keys()];
  }

  /** Row coverage of one column — the definitional watermark (piece 12.3):
   *  rows the index knows need no scan; rows it does not know ARE the
   *  delta. Completeness-aware: only meaningful on a warm column. */
  knownUuids(propertyKey: string): string[] {
    const state = this.states.get(propertyKey);
    if (!state || !state.ready) return [];
    return [...state.byUuid.keys()];
  }

  /** Lazy warm (piece 6.7): scan the ext artifact once per column, decrypt
   *  at the same edge the read path uses, chunked with yield — the sync
   *  crypto blocks the event-loop, chunking keeps it reactive. Concurrent
   *  warms of the same column share one in-flight scan. */
  async warmColumn(propertyKey: string): Promise<void> {
    const state = this.states.get(propertyKey);
    if (!state) throw new Error(`RAM index: column ${propertyKey} is not indexed on ${this.schema}.${this.tableName}`);
    if (state.ready) return;
    if (state.warming) return state.warming;
    const col = this.columns.find((c) => c.propertyKey === propertyKey)!;
    state.warming = (async () => {
      const sql =
        `SELECT ${quoteIdent("entity_uuid")} AS entity_uuid, ${quoteIdent(col.sqlName)} AS value ` +
        `FROM ${quoteIdent(this.schema)}.${quoteIdent(this.tableName + "_pii")}`;
      const res = await this.ports.execute(sql, []);
      const rows = (res.rows as Array<{ entity_uuid: string; value: unknown }>).map((r) => ({
        uuid: r.entity_uuid,
        [propertyKey]: r.value,
      }));
      await openRowsSecuredInPlace({
        schema: this.schema,
        rows: rows as unknown as Array<Record<string, unknown>>,
        securedPropKeys: [propertyKey],
        custody: this.ports.custody,
        execute: this.ports.execute,
      });
      deserializeSecuredScalarsInPlace(rows as unknown as Array<Record<string, unknown>>, [propertyKey], {
        [propertyKey]: col.pgType,
      });
      // chunked index build — never one long event-loop block
      const CHUNK = 2000;
      for (let i = 0; i < rows.length; i += CHUNK) {
        for (const row of rows.slice(i, i + CHUNK)) {
          // shredded rows (key destroyed — the decrypt seam absorbs them into
          // absence): never indexed — their plaintext no longer exists anywhere.
          if (!(propertyKey in row)) continue;
          this.upsertEntry(state, row.uuid as string, (row as Record<string, unknown>)[propertyKey]);
        }
        if (i + CHUNK < rows.length) await new Promise((r) => setImmediate(r));
      }
      state.ready = true;
      for (const pending of state.pendingWrites ?? []) {
        this.upsertEntry(state, pending.uuid, pending.value);
      }
      state.pendingWrites = undefined;
    })().finally(() => {
      state.warming = undefined;
    });
    return state.warming;
  }

  private upsertEntry(state: ColumnState, uuid: string, value: unknown, version?: bigint): void {
    if (version !== undefined) {
      const have = state.versionByUuid.get(uuid);
      if (have !== undefined && version < have) return; // stale out-of-order update — discard by construction
      state.versionByUuid.set(uuid, version);
    }
    const existing = state.byUuid.get(uuid);
    if (existing !== undefined || state.byUuid.has(uuid)) {
      const idx = state.entries.findIndex((e) => e.uuid === uuid);
      if (idx >= 0) state.entries.splice(idx, 1);
      if (typeof existing === "string" || typeof existing === "number" || typeof existing === "boolean") {
        const key = String(existing);
        const list = state.exact.get(key);
        if (list) {
          const at = list.indexOf(uuid);
          if (at >= 0) list.splice(at, 1);
          if (list.length === 0) state.exact.delete(key);
        }
      }
    }
    state.byUuid.set(uuid, value);
    state.entries.push({ uuid, value });
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      const key = String(value);
      const list = state.exact.get(key) ?? [];
      list.push(uuid);
      state.exact.set(key, list);
    }
  }

  /** Write-through (piece 6.9): the write path feeds the plaintext it just
   *  sealed — zero extra decrypt, same operation, never a stale read of
   *  this instance's own writes. `version` stamps the entry so cross-instance
   *  event replays arriving out of order discard themselves. */
  updateRow(uuid: string, values: Record<string, unknown>, version?: bigint): void {
    for (const [key, value] of Object.entries(values)) {
      const state = this.states.get(key);
      if (!state) continue;
      if (state.warming) {
        (state.pendingWrites ??= []).push({ uuid, value });
        continue;
      }
      if (!state.ready) continue; // cold index warms lazily — entries materialize at first touch
      this.upsertEntry(state, uuid, value, version);
    }
  }

  dropRow(uuid: string): void {
    for (const state of this.states.values()) {
      if (!state.ready || !state.byUuid.has(uuid)) continue;
      const existing = state.byUuid.get(uuid);
      state.byUuid.delete(uuid);
      state.versionByUuid.delete(uuid);
      const idx = state.entries.findIndex((e) => e.uuid === uuid);
      if (idx >= 0) state.entries.splice(idx, 1);
      if (typeof existing === "string" || typeof existing === "number" || typeof existing === "boolean") {
        const key = String(existing);
        const list = state.exact.get(key);
        if (list) {
          const at = list.indexOf(uuid);
          if (at >= 0) list.splice(at, 1);
          if (list.length === 0) state.exact.delete(key);
        }
      }
    }
  }

  /** Cross-instance coherence (piece 6.9): one row's ext state refetched
   *  fresh and decrypted at the same edge — events are ciphertext-clean,
   *  so the plaintext never travels the bus; each instance re-opens it in
   *  its own trust domain. Version-stamped: out-of-order replays discard
   *  themselves against newer entries. */
  async refreshRow(uuid: string, version?: bigint): Promise<void> {
    const activeCols = this.columns.filter((c) => {
      const s = this.states.get(c.propertyKey);
      return s && (s.ready || s.warming);
    });
    if (activeCols.length === 0) return;
    const selectList = activeCols.map((c) => `${quoteIdent(c.sqlName)} AS ${quoteIdent(c.propertyKey)}`).join(", ");
    const sql =
      `SELECT ${quoteIdent("entity_uuid")} AS entity_uuid, ${selectList} ` +
      `FROM ${quoteIdent(this.schema)}.${quoteIdent(this.tableName + "_pii")} ` +
      `WHERE ${quoteIdent("entity_uuid")} = $1`;
    const res = await this.ports.execute(sql, [uuid]);
    const rawRows = res.rows as Array<Record<string, unknown>>;
    if (rawRows.length === 0) {
      // row absent from ext (purged, or every secured value null) — drop everywhere
      this.dropRow(uuid);
      return;
    }
    const rows: Array<Record<string, unknown>> = rawRows.map((r) => ({ ...r, uuid: r["entity_uuid"] as string }));
    await openRowsSecuredInPlace({
      schema: this.schema,
      rows,
      securedPropKeys: activeCols.map((c) => c.propertyKey),
      custody: this.ports.custody,
      execute: this.ports.execute,
    });
    deserializeSecuredScalarsInPlace(
      rows,
      activeCols.map((c) => c.propertyKey),
      Object.fromEntries(activeCols.map((c) => [c.propertyKey, c.pgType])),
    );
    const row = rows[0]!;
    // shredded rows (piece 9): the subject key is destroyed, so the decrypt
    // seam absorbed every secured prop into absence — the correct index state
    // is REMOVAL, never an update with undefined ghosts. One key per subject
    // makes shredding indiscriminate: any absent active prop means shredded.
    if (activeCols.some((c) => !(c.propertyKey in row))) {
      this.dropRow(uuid);
      return;
    }
    for (const col of activeCols) {
      this.updateRow(uuid, { [col.propertyKey]: row[col.propertyKey] }, version);
    }
  }

  /** Evaluate one predicate against one column — SQL semantics faithfully:
   *  NULL never matches a value predicate (tri-state), `=` byte-exact,
   *  LIKE/ILIKE full pattern semantics, comparisons type-aware. */
  async evaluate(propertyKey: string, op: string, value: unknown): Promise<Set<string>> {
    await this.warmColumn(propertyKey);
    const state = this.states.get(propertyKey)!;
    const col = this.columns.find((c) => c.propertyKey === propertyKey)!;
    const numeric = NUMERIC_TYPES.has((col.pgType ?? "").toLowerCase());
    const out = new Set<string>();
    const upper = op.toUpperCase();

    if (upper === "=" && typeof value !== "object") {
      const key = String(value);
      for (const uuid of state.exact.get(key) ?? []) out.add(uuid);
      return out;
    }

    if (upper === "IN" || upper === "NOT IN") {
      const list = Array.isArray(value) ? value.map(String) : [String(value)];
      const inset = new Set(list);
      for (const entry of state.entries) {
        if (entry.value === null || entry.value === undefined) continue; // tri-state — NULL matches neither IN nor NOT IN
        const hit = inset.has(String(entry.value));
        if (upper === "IN" ? hit : !hit) out.add(entry.uuid);
      }
      return out;
    }
    if (upper === "IS" || upper === "IS NOT") {
      const wantNull = value === null || String(value).toUpperCase() === "NULL";
      for (const entry of state.entries) {
        const isNull = entry.value === null || entry.value === undefined;
        const verdict = wantNull ? isNull : !isNull;
        if (upper === "IS" ? verdict : !verdict) out.add(entry.uuid);
      }
      return out;
    }

    const matcher = (cellValue: unknown): boolean => {
      if (cellValue === null || cellValue === undefined) return false; // SQL tri-state — NULL never matches
      switch (upper) {
        case "ILIKE":
          return likePatternToRegex(String(value), true).test(String(cellValue));
        case "LIKE":
          return likePatternToRegex(String(value), false).test(String(cellValue));
        case "=":
          return String(cellValue) === String(value);
        case "!=":
        case "<>":
          return String(cellValue) !== String(value);
        case "<":
        case "<=":
        case ">":
        case ">=": {
          if (numeric) {
            const a = Number(cellValue);
            const b = Number(value);
            if (Number.isNaN(a) || Number.isNaN(b)) return false;
            if (upper === "<") return a < b;
            if (upper === "<=") return a <= b;
            if (upper === ">") return a > b;
            return a >= b;
          }
          const a = String(cellValue);
          const b = String(value);
          if (upper === "<") return a < b;
          if (upper === "<=") return a <= b;
          if (upper === ">") return a > b;
          return a >= b;
        }
        default:
          return false;
      }
    };

    for (const entry of state.entries) {
      if (matcher(entry.value)) out.add(entry.uuid);
    }
    return out;
  }

  /** Sort ordering for secured sort keys — PG null semantics: NULLS LAST
   *  for ASC, NULLS FIRST for DESC (nulls sort as the largest value). */
  async sortUuids(propertyKey: string, dir: "ASC" | "DESC", candidates?: Set<string>): Promise<string[]> {
    await this.warmColumn(propertyKey);
    const state = this.states.get(propertyKey)!;
    const col = this.columns.find((c) => c.propertyKey === propertyKey)!;
    const numeric = NUMERIC_TYPES.has((col.pgType ?? "").toLowerCase());
    const rows = candidates
      ? state.entries.filter((e) => candidates.has(e.uuid))
      : [...state.entries];
    rows.sort((a, b) => {
      const av = a.value;
      const bv = b.value;
      const aNull = av === null || av === undefined;
      const bNull = bv === null || bv === undefined;
      if (aNull && bNull) return 0;
      if (aNull) return dir === "ASC" ? 1 : -1;
      if (bNull) return dir === "ASC" ? -1 : 1;
      let cmp: number;
      if (numeric) cmp = Number(av) - Number(bv);
      else cmp = String(av) < String(bv) ? -1 : String(av) > String(bv) ? 1 : 0;
      return dir === "ASC" ? cmp : -cmp;
    });
    return rows.map((r) => r.uuid);
  }

  /** Fragment-scan helper for the search plane — substring semantics on the
   *  lowercased form (ILIKE contains), one pass per column. */
  async scanFragment(propertyKey: string, needleLowered: string): Promise<Set<string>> {
    await this.warmColumn(propertyKey);
    const state = this.states.get(propertyKey)!;
    const out = new Set<string>();
    for (const entry of state.entries) {
      if (entry.value === null || entry.value === undefined) continue;
      if (String(entry.value).toLowerCase().includes(needleLowered)) out.add(entry.uuid);
    }
    return out;
  }
}

// ── process-local registry + write-through ──────────────────────────────
// One index instance per (schema, table) per process — the entity-service
// consults it for query planning, the repository write paths feed it the
// plaintext they just sealed (piece 6.9: write-path updates the index in
// the same operation). Completeness invariant by construction: writes
// landing BEFORE the first warm are captured by the warm scan itself
// (it reads current ext state); writes landing AFTER need the write-through
// — which is why the hook updates only ready indexes and buffers the ones
// racing an in-flight warm.

const registry = new Map<string, RamQueryIndex>();

const registryKey = (schema: string, tableName: string): string => `${schema}${tableName}`;

export function ramIndexRegister(schema: string, tableName: string, index: RamQueryIndex, entityApiName?: string): void {
  registry.set(registryKey(schema, tableName), index);
  if (entityApiName) entityAliasRegistry.set(entityApiName, { schema, tableName });
}

/** entity api-name → table coordinates — events carry the api name, the
 *  registry is table-keyed (the write path knows tables, not entities) */
const entityAliasRegistry = new Map<string, { schema: string; tableName: string }>();

export function ramIndexFor(schema: string, tableName: string): RamQueryIndex | undefined {
  return registry.get(registryKey(schema, tableName));
}

/** Shared idempotent ensure — the ONE construction path. The query plane
 *  (entity-service) and the uniqueness enforcement (repository write path)
 *  both converge here: whoever touches first constructs, everyone else
 *  reuses. Column sets derive from the same persistence meta in both
 *  paths, so the shapes can never diverge. */
export function ramIndexEnsure(
  schema: string,
  tableName: string,
  columns: RamIndexColumn[],
  ports: RamIndexPorts,
  entityApiName?: string,
): RamQueryIndex {
  const existing = registry.get(registryKey(schema, tableName));
  if (existing) return existing;
  const index = new RamQueryIndex(schema, tableName, columns, ports);
  ramIndexRegister(schema, tableName, index, entityApiName);
  return index;
}

/** Write-through hook — called by the repository write paths with the
 *  plaintext values they just sealed, inside the same operation. Safe
 *  direction by construction: a phantom entry (rolled-back tx) never
 *  surfaces as data because final rows always come through SQL composition;
 *  a missing entry would make queries lie — so the update is eager. */
export function ramIndexWriteThrough(
  schema: string,
  tableName: string,
  subject: string,
  plaintextValues: Record<string, unknown>,
  version?: bigint,
): void {
  const index = registry.get(registryKey(schema, tableName));
  if (!index) return;
  index.updateRow(subject, plaintextValues, version);
}

/** Drop hook — row removal (hard delete / future oblio paths). */
export function ramIndexDropRow(schema: string, tableName: string, subject: string): void {
  const index = registry.get(registryKey(schema, tableName));
  if (!index) return;
  index.dropRow(subject);
}


/** Cross-instance event handler (piece 6.9) — the platform wiring feeds
 *  every entity event of owned entities here. Ciphertext-clean events carry
 *  no plaintext: the handler refetches + re-opens in this instance's own
 *  trust domain. Cold/absent indexes skip — the lazy warm scans fresh state
 *  anyway, so no coherence is ever lost by skipping. */
export async function ramIndexHandleEntityEvent(input: {
  schema: string;
  tableName: string;
  uuid: string;
  action: string;
  version?: bigint;
}): Promise<void> {
  const index = registry.get(registryKey(input.schema, input.tableName));
  if (!index) return;
  if (input.action === "delete" || input.action === "purge" || input.action === "bulk_delete" || input.action === "bulk_purge") {
    index.dropRow(input.uuid);
    return;
  }
  await index.refreshRow(input.uuid, input.version);
}

/** Event-envelope entry point (piece 6.9) — resolves the entity api name to
 *  the table coordinates and delegates. Unknown/cold entities no-op: the
 *  lazy warm scans fresh state, coherence is never lost by skipping. */
export async function ramIndexHandleEntityEventByName(
  entityApiName: string,
  event: { uuid: string; action: string; version?: bigint },
): Promise<void> {
  const coords = entityAliasRegistry.get(entityApiName);
  if (!coords) return;
  await ramIndexHandleEntityEvent({
    schema: coords.schema,
    tableName: coords.tableName,
    uuid: event.uuid,
    action: event.action,
    version: event.version,
  });
}
