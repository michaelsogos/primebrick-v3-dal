/**
 * Migration engine — the apply side of the Primebrick DB migration system.
 *
 * Runs inside the owning microservice at boot (createMicroservice step 2.5):
 * dedicated connection, advisory lock, manifest-verified patch files,
 * per-patch atomicity (registry row in the SAME transaction as the DDL),
 * per-schema registry (v2). Every patch is required: any failure or a
 * review gate degrades the service (domain routes 503 until remediated).
 *
 * Guarantees:
 * - one reserved client for BEGIN/patch/registry/COMMIT — a patch is
 *   applied-and-registered atomically, or not at all;
 * - pg advisory lock is session-scoped — a crash releases it, no zombies;
 * - ordering is total (filename sort) — the runner stops at the first
 *   blocking failure or `pending_review` gate;
 * - provenance: only manifest-listed files whose sha matches are eligible.
 */

import type { Pool, PoolClient } from "pg";
import { dirnamePath as dirnameOf } from "../path/path-lite.js";

import type { LoggerPort } from "../types/types.js";
import { normalizePatchEol, patchNameFromFilename, sha256Hex } from "../schema-diff/patch-naming.js";
import {
  loadKeyring,
  loadManifest,
  manifestPaths,
  verifyManifest,
  ManifestError,
  type PatchManifest,
  type TrustedKey,
} from "./manifest.js";
import {
  patchRegistryDdl,
  PATCH_REGISTRY_TABLE,
  type PatchRegistryRow,
} from "./patch-registry.js";
import { parsePatchSegments, splitSqlStatements, stripTxControl, isTxControlStatement } from "./sql-splitter.js";

export type MigrationMode = "apply" | "check" | "off";

export type MigrationEngineOptions = {
  pool: Pool;
  /** Owning service schema — registry lives at <schema>.primebrick_database_patches. */
  schema: string;
  /** Directory containing the .sql patch files (usually db-meta/patches). */
  patchesDir: string;
  /** db-meta dir holding MANIFEST.json + keys.json — defaults to dirname(patchesDir). */
  dbMetaDir?: string;
  /** Trust levels accepted for the manifest signature. Default ["release"]. */
  allowedTrust?: readonly ("release" | "dev")[];
  /** Patches the admin approved via db-migration-apply-review (names, no .sql). */
  approvedReviews?: readonly string[];
  /**
   * Explicit first-boot opt-in. Without it the engine refuses to run against
   * a schema that has no populated patch registry: an empty schema +
   * migrations = a parallel empty installation silently materialized next
   * to the real data (schema bifurcation). Pass `true` only when
   * provisioning a genuinely new installation.
   */
  firstBoot?: boolean;
  /** applied_by stamp — service instance id or admin user uuid. */
  actor?: string;
  /** Max ms to wait for the advisory lock. Default 30_000. */
  lockWaitMs?: number;
  logger?: LoggerPort;
};

export type MigrationRunResult = {
  mode: MigrationMode;
  /** Config value re-read AFTER applying (a patch may have changed it). */
  nextMode?: string;
  degraded: boolean;
  applied: string[];
  failed: { patch_name: string; error: string }[];
  pendingReview: string[];
  skipped: string[];
  securityEvents: string[];
};

type PatchFile = {
  filename: string;
  patchName: string;
  raw: string;
  /** Canonical hash (EOL-normalized) — manifest + new registry rows. */
  sha256: string;
  /** Raw-bytes hash — accepted at the registry for pre-normalization rows. */
  sha256Raw: string;
  requiresReview: boolean;
  noTransaction: boolean;
  noAuditTrail: boolean;
};

const noopLogger: LoggerPort = { error() {}, warn() {}, info() {} };

/** Parse the `-- pb:*` pragma header of a patch file. */
export function parsePatchPragmas(raw: string): {
  requiresReview: boolean;
  noTransaction: boolean;
  noAuditTrail: boolean;
} {
  let requiresReview = false;
  let noTransaction = false;
  let noAuditTrail = false;
  for (const line of raw.split("\n").slice(0, 40)) {
    const m = /^\s*--\s*pb:([a-z-]+)(?:\s+(\S+))?/.exec(line);
    if (!m) continue;
    if (m[1] === "requires-review") requiresReview = true;
    if (m[1] === "no-transaction") noTransaction = true;
    if (m[1] === "no-audit-trail") noAuditTrail = true;
  }
  return { requiresReview, noTransaction, noAuditTrail };
}

/**
 * Seed audit-trail enforcement — SQL seeds bypass the DAL, so `@AuditTrail`
 * never fires for them: a patch that INSERTs into a table that HAS an audit
 * twin (`<schema>.<table>_audit` exists in the catalog) must carry the
 * matching audit INSERT rows itself, or opt out with
 * `-- pb:no-audit-trail`. Missing trail = failed patch (fail-closed, same
 * as a SQL error — caught before any of the file's SQL executes).
 */
const SEED_TARGET = /\bINSERT\s+INTO\s+"?(\w+)"?\s*\.\s*"?(\w+)"?/gi;
/** Registry + internal tables — never audited, never flagged. */
const SEED_AUDIT_EXEMPT_TABLES = new Set(["primebrick_database_patches"]);

/**
 * Translation-key grammar enforcement — seeds bypass the service-layer
 * namespace guard, so a patch can write keys no HTTP call ever could.
 * Every `INSERT INTO <schema>.translations` tuple key and every
 * `UPDATE … SET key = '…'` literal must satisfy BOTH the namespace
 * boundary (`<ns>` = the schema's owning namespace) AND the segment
 * grammar (`[a-z0-9_]+` dot-separated, ≥2 segments). `WHERE key =` is
 * intentionally NOT validated — rename migrations match the OLD key.
 * No opt-out pragma: unlike `-- pb:no-audit-trail` there is no legal
 * malformed key — an escape hatch would be a bug factory.
 * Failed grammar = failed patch, caught before any SQL executes.
 *
 * Mirrors @primebrick/core `TRANSLATION_KEY_GRAMMAR` +
 * `translationKeyNamespace` — this package is zero-dep by design; keep
 * the two definitions byte-identical (see
 * primebrick-v3-core/src/translation-keys.ts).
 */
const KEY_GRAMMAR = /^[a-z0-9_]+(\.[a-z0-9_]+)+$/;

function translationKeyNs(schema: string): string {
  return schema === "public" ? "app" : schema;
}

/** `INSERT INTO <schema>.translations (col,…) VALUES` — captures schema + column list. */
const TX_INSERT = /\bINSERT\s+INTO\s+"?(\w+)"?\s*\.\s*"?translations"?\s*\(([^)]*)\)\s*VALUES/gi;
/** `UPDATE <schema>.translations SET … key = 'lit'` — captures schema + new-key literal. */
const TX_UPDATE_SET_KEY =
  /\bUPDATE\s+"?(\w+)"?\s*\.\s*"?translations"?[^;]*?\bSET\b[^;]*?\bkey\b\s*=\s*'((?:[^']|'')*)'/gi;

/** Split a `(a, 'b', …)` tuple body into raw column texts — string-literal aware ('' escapes, commas inside values). */
function splitTupleBody(body: string): string[] {
  const cols: string[] = [];
  let cur = "";
  let inStr = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (inStr) {
      cur += ch;
      if (ch === "'") {
        if (body[i + 1] === "'") {
          cur += "'";
          i++;
        } else inStr = false;
      }
    } else if (ch === "'") {
      inStr = true;
      cur += ch;
    } else if (ch === ",") {
      cols.push(cur);
      cur = "";
    } else cur += ch;
  }
  cols.push(cur);
  return cols;
}

/** Yield each top-level `(...)` tuple body after `from`, stopping at `;` — string-literal aware. */
function* valueTuples(raw: string, from: number): Generator<string> {
  let i = from;
  let yielded = false;
  while (i < raw.length && raw[i] !== ";") {
    if (raw[i] === "-" && raw[i + 1] === "-") {
      while (i < raw.length && raw[i] !== "\n") i++;
      continue;
    }
    if (raw[i] === "(") {
      let depth = 1;
      let j = i + 1;
      let inStr = false;
      while (j < raw.length && depth > 0) {
        const ch = raw[j]!;
        if (inStr) {
          if (ch === "'") {
            if (raw[j + 1] === "'") j++;
            else inStr = false;
          }
        } else if (ch === "'") inStr = true;
        else if (ch === "(") depth++;
        else if (ch === ")") depth--;
        j++;
      }
      yield raw.slice(i + 1, j - 1);
      yielded = true;
      i = j;
    } else if (yielded && raw[i] !== "," && !/\s/.test(raw[i]!)) {
      // after the first tuple only commas/whitespace/comments legitimately
      // continue the VALUES list — anything else (ON CONFLICT, RETURNING, a
      // keyword) ends it; its parenthesized fragments are NOT value tuples
      return;
    } else i++;
  }
}

/** Depth-aware variant of splitTupleBody — commas nested inside function
 *  calls / sub-expressions do NOT split. Use for value expressions. */
function splitTopLevel(body: string): string[] {
  const cols: string[] = [];
  let cur = "";
  let inStr = false;
  let depth = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (inStr) {
      cur += ch;
      if (ch === "'") {
        if (body[i + 1] === "'") {
          cur += "'";
          i++;
        } else inStr = false;
      }
    } else if (ch === "'") {
      inStr = true;
      cur += ch;
    } else if (ch === "(") {
      depth++;
      cur += ch;
    } else if (ch === ")") {
      depth--;
      cur += ch;
    } else if (ch === "," && depth === 0) {
      cols.push(cur);
      cur = "";
    } else cur += ch;
  }
  cols.push(cur);
  return cols;
}

/** Strip a SQL string literal — `'it''s'` → `it's`; returns null for non-literals. */
function unquote(raw: string): string | null {
  const t = raw.trim();
  if (t.length < 2 || !t.startsWith("'") || !t.endsWith("'")) return null;
  return t.slice(1, -1).replace(/''/g, "'");
}

function assertTranslationKeyGrammar(f: PatchFile): void {
  const bad: string[] = [];
  const check = (schema: string, key: string | null) => {
    if (key === null) return;
    const ns = translationKeyNs(schema);
    if (!KEY_GRAMMAR.test(key))
      bad.push(`'${key}' — segments must be lowercase snake_case, ≥2 dot-separated ([a-z0-9_]+)`);
    else if (!key.startsWith(`${ns}.`))
      bad.push(`'${key}' — keys seeded into ${schema}.translations must start with '${ns}.'`);
  };
  TX_INSERT.lastIndex = 0;
  let ins: RegExpExecArray | null;
  while ((ins = TX_INSERT.exec(f.raw))) {
    const schema = ins[1]!.toLowerCase();
    const cols = ins[2]!.split(",").map((c) => c.trim().replace(/^"|"$/g, ""));
    const keyIdx = cols.indexOf("key");
    if (keyIdx < 0) continue;
    for (const body of valueTuples(f.raw, TX_INSERT.lastIndex))
      check(schema, unquote(splitTupleBody(body)[keyIdx] ?? ""));
  }
  TX_UPDATE_SET_KEY.lastIndex = 0;
  let upd: RegExpExecArray | null;
  while ((upd = TX_UPDATE_SET_KEY.exec(f.raw)))
    check(upd[1]!.toLowerCase(), upd[2]!.replace(/''/g, "'"));
  if (bad.length)
    throw new Error(
      `db-migration: ${f.filename} writes malformed/mis-scoped translation key(s): ${bad.join("; ")} — grammar '^<ns>(.[a-z0-9_]+)+$', ns = the schema's owning namespace`,
    );
}

async function assertSeedAuditTrail(client: PoolClient, f: PatchFile): Promise<void> {
  const targets = new Map<string, string>(); // "schema.table" → "schema.table_audit"
  SEED_TARGET.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SEED_TARGET.exec(f.raw))) {
    const schema = m[1]!.toLowerCase();
    const table = m[2]!.toLowerCase();
    if (table.endsWith("_audit") || SEED_AUDIT_EXEMPT_TABLES.has(table)) continue;
    targets.set(`${schema}.${table}`, `${schema}.${table}_audit`);
  }
  if (!targets.size) return;
  const auditNames = [...targets.values()];
  const found = await client.query<{ a: string; oid: string | null }>(
    `SELECT a, to_regclass(a) AS oid FROM unnest($1::text[]) AS a`,
    [auditNames],
  );
  const existing = new Set(found.rows.filter((r) => r.oid !== null).map((r) => r.a));
  const missing: string[] = [];
  for (const [fq, auditFq] of targets) {
    if (!existing.has(auditFq)) continue;
    const auditInsert = new RegExp(
      `\\bINSERT\\s+INTO\\s+"?${fq.split(".")[0]}"?\\s*\\.\\s*"?${fq.split(".")[1]}_audit"?`,
      "i",
    );
    if (!auditInsert.test(f.raw)) missing.push(fq);
  }
  if (missing.length) {
    throw new Error(
      `db-migration: ${f.filename} seeds auditable table(s) ${missing.join(", ")} without an audit trail — SQL seeds bypass the DAL so @AuditTrail never fires; add the <table>_audit INSERT rows or opt out with '-- pb:no-audit-trail'`,
    );
  }
}

/**
 * uuid-v7 PRIMARY KEY enforcement — SQL patches bypass the DAL, so the
 * uuid-v7 border guard never fires for them (the december 9 incident: v4
 * literals pasted into seed patches twice in eighteen days, undoing the
 * november eradication). A patch INSERTing into a table whose PRIMARY KEY
 * is uuid-typed must carry only v7 identities in PK position: a v7 literal,
 * or a correct-generation call (`uuidv7()`, `uuid_generate_v7()`). Anything
 * else — v4 literals, `gen_random_uuid()` (v4 by definition), unknown
 * expressions, bare positional INSERTs the engine cannot verify — fails the
 * patch before any of its SQL executes. No opt-out pragma: there is no
 * legal v4 primary key — an escape hatch would be a bug factory.
 * Business (non-PK) uuid columns are NEVER checked. Tables without uuid-PK
 * catalog rows are exempt (the table may not exist yet — nothing to
 * enforce against). INSERT…SELECT copies of existing columns are accepted:
 * copying preserves an existing identity, it does not mint a new one.
 */
const INSERT_COLS =
  /\bINSERT\s+INTO\s+"?(\w+)"?\s*\.\s*"?(\w+)"?\s*\(([^)]*)\)\s*(VALUES|SELECT)\b/gi;
const INSERT_BARE = /\bINSERT\s+INTO\s+"?(\w+)"?\s*\.\s*"?(\w+)"?\s*VALUES\b/gi;
const UUID_CANONICAL = /^[0-9a-f]{8}-[0-9a-f]{4}-([0-9a-f])[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_V7_GENERATOR = /^(?:"?\w+"?\.)?(uuidv7|uuid_generate_v7)\s*\(\s*\)$/i;
const COLUMN_REF = /^"?[a-zA-Z_]\w*"?(?:\."?[a-zA-Z_]\w*"?)?$/;

/** Extract the SELECT list text starting after the SELECT keyword — scans
 *  to the depth-0 FROM keyword, `;`, or end; string/paren aware. */
function scanSelectList(raw: string, from: number): string {
  let depth = 0;
  let inStr = false;
  let i = from;
  while (i < raw.length) {
    const ch = raw[i]!;
    if (inStr) {
      if (ch === "'") {
        if (raw[i + 1] === "'") i++;
        else inStr = false;
      }
    } else if (ch === "'") inStr = true;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0) {
      if (ch === ";") break;
      if ((ch === "f" || ch === "F") && /^from[\s(]/i.test(raw.slice(i, i + 5))) {
        const prev = raw[i - 1];
        if (!prev || !/\w/.test(prev)) break;
      }
    }
    i++;
  }
  return raw.slice(from, i);
}

/** Classify one PK-position value expression — null means acceptable. */
function pkExprViolation(exprRaw: string, acceptColumnRef: boolean): string | null {
  let e = exprRaw.trim();
  while (/::\s*("?\w+"?\.)?"?\w+"?\s*$/i.test(e))
    e = e.replace(/::\s*("?\w+"?\.)?"?\w+"?\s*$/i, "").trim();
  const lit = unquote(e);
  if (lit !== null) {
    const m = UUID_CANONICAL.exec(lit);
    if (!m) return `literal '${lit.slice(0, 36)}' is not a canonical uuid`;
    if (m[1]!.toLowerCase() !== "7") return `uuid v${m[1]} literal '${lit}'`;
    return null;
  }
  if (UUID_V7_GENERATOR.test(e)) return null;
  if (acceptColumnRef && COLUMN_REF.test(e)) return null;
  return `unverifiable expression '${e.slice(0, 40)}'`;
}

async function assertUuidV7PrimaryKey(client: PoolClient, f: PatchFile): Promise<void> {
  type Insert =
    | { fq: string; cols: string[]; kind: "values"; at: number }
    | { fq: string; cols: string[]; kind: "select"; at: number }
    | { fq: string; cols: null; kind: "bare"; at: number };
  const inserts: Insert[] = [];
  INSERT_COLS.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INSERT_COLS.exec(f.raw))) {
    const fq = `${m[1]!.toLowerCase()}.${m[2]!.toLowerCase()}`;
    const cols = m[3]!.split(",").map((c) => c.trim().replace(/^"|"$/g, "").toLowerCase());
    inserts.push({ fq, cols, kind: m[4]!.toLowerCase() === "values" ? "values" : "select", at: INSERT_COLS.lastIndex } as Insert);
  }
  INSERT_BARE.lastIndex = 0;
  while ((m = INSERT_BARE.exec(f.raw)))
    inserts.push({ fq: `${m[1]!.toLowerCase()}.${m[2]!.toLowerCase()}`, cols: null, kind: "bare", at: INSERT_BARE.lastIndex });
  if (!inserts.length) return;

  const names = [...new Set(inserts.map((x) => x.fq))];
  const probe = await client.query<{ table_name: string; attname: string; data_type: string }>(
    `SELECT a AS table_name, att.attname AS attname, typ.typname AS data_type
     FROM unnest($1::text[]) AS a
     JOIN pg_class c ON c.oid = to_regclass(a)
     JOIN pg_constraint con ON con.conrelid = c.oid AND con.contype = 'p'
     JOIN pg_attribute att ON att.attrelid = c.oid AND att.attnum = ANY(con.conkey)
     JOIN pg_type typ ON typ.oid = att.atttypid`,
    [names],
  );
  const uuidPkCols = new Map<string, string[]>();
  for (const r of probe.rows) {
    if (r.data_type !== "uuid") continue;
    const list = uuidPkCols.get(r.table_name) ?? [];
    list.push(r.attname.toLowerCase());
    uuidPkCols.set(r.table_name, list);
  }

  const bad: string[] = [];
  for (const ins of inserts) {
    const pkCols = uuidPkCols.get(ins.fq);
    if (!pkCols?.length) continue; // no uuid-PK catalog rows — exempt
    if (ins.cols === null) {
      bad.push(`${ins.fq} — bare positional INSERT cannot be verified against the uuid-PK contract; write the explicit column list`);
      continue;
    }
    const exprRows: string[][] =
      ins.kind === "values"
        ? [...valueTuples(f.raw, ins.at)].map((body) => splitTopLevel(body))
        : [splitTopLevel(scanSelectList(f.raw, ins.at))];
    for (const pkCol of pkCols) {
      const idx = ins.cols.indexOf(pkCol);
      if (idx < 0) continue; // PK column not written — default/copy elsewhere, nothing to check
      for (const exprs of exprRows) {
        const violation = pkExprViolation(exprs[idx] ?? "", ins.kind === "select");
        if (violation) bad.push(`${ins.fq} column '${pkCol}' — ${violation}`);
      }
    }
  }
  if (bad.length) {
    throw new Error(
      `db-migration: ${f.filename} writes non-v7/unverifiable uuid(s) in PRIMARY KEY position: ${bad.join("; ")} — uuid v7 identities are mandatory in PK position (v7 literal or uuidv7()/uuid_generate_v7()); patches bypass the DAL uuid-v7 border guard, so the engine refuses the patch before any SQL executes`,
    );
  }
}

async function listPatchFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  try {
    for await (const name of new Bun.Glob("*.sql").scan({ cwd: dir })) out.push(name);
  } catch (e) {
    if ((e as { code?: string }).code === "ENOENT") return [];
    throw e;
  }
  return out.sort();
}

async function readMode(client: PoolClient, schema: string): Promise<string | undefined> {
  const reg = await client.query<{ oid: string | null }>(
    `SELECT to_regclass($1)::text AS oid`,
    [`${schema}.config_entries`]
  );
  if (!reg.rows[0]?.oid) return undefined;
  const r = await client.query<{ value: string }>(
    `SELECT value FROM "${schema}".config_entries WHERE key = 'db_migration.mode' LIMIT 1`
  );
  return r.rows[0]?.value;
}

async function acquireAdvisoryLock(
  client: PoolClient,
  schema: string,
  waitMs: number,
  logger: LoggerPort
): Promise<boolean> {
  // DB-scoped, one lock only → no lock-ordering, no deadlock possible.
  const deadline = Date.now() + waitMs;
  for (;;) {
    const r = await client.query<{ locked: boolean }>(
      `SELECT pg_try_advisory_lock(hashtext('primebrick:migrate:' || $1)) AS locked`,
      [schema]
    );
    if (r.rows[0]?.locked) return true;
    if (Date.now() >= deadline) return false;
    logger.warn("migration advisory lock held by another process — waiting");
    await new Promise((res) => setTimeout(res, 1000));
  }
}

export async function runMigrations(opts: MigrationEngineOptions): Promise<MigrationRunResult> {
  const logger = opts.logger ?? noopLogger;
  const schema = opts.schema;
  const registryFq = `"${schema}".${PATCH_REGISTRY_TABLE}`;
  const result: MigrationRunResult = {
    mode: "apply",
    degraded: false,
    applied: [],
    failed: [],
    pendingReview: [],
    skipped: [],
    securityEvents: [],
  };

  const filenames = await listPatchFiles(opts.patchesDir);
  const client = await opts.pool.connect();
  // ── advisory lock — FIRST, before ANY statement ────────────────────────
  // The registry bootstrap runs `CREATE SCHEMA/TABLE/INDEX IF NOT EXISTS`
  // — concurrent `IF NOT EXISTS` DDL on the same objects deadlocks on the
  // catalog (observed: two hot-reloaded boots of the same service), so the
  // lock must cover the WHOLE critical section, not just the apply loop.
  // Session-scoped: a crash releases it; the flag skips the unlock query
  // when the lock was never taken.
  let locked = false;
  try {
    locked = await acquireAdvisoryLock(client, schema, opts.lockWaitMs ?? 30_000, logger);
    if (!locked) throw new Error("db-migration: advisory lock not acquired within wait budget — another migrator running?");

    // ── first-boot guard — anti-bifurcation ─────────────────────────────
    // A POPULATED registry proves this schema was materialized before; an
    // absent/empty one means either a genuine first install or a wrong
    // schema — indistinguishable to the engine, and the wrong case
    // materializes a parallel empty installation next to the real data.
    // Fail closed: materializing requires the explicit firstBoot opt-in.
    // Must run BEFORE the registry bootstrap (that DDL is the first
    // materialization step — it creates the very object being checked).
    if (!opts.firstBoot) {
      const reg = await client.query<{ oid: string | null }>(
        `SELECT to_regclass($1)::text AS oid`,
        [registryFq],
      );
      if (reg.rows[0]?.oid) {
        const c = await client.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM ${registryFq}`,
        );
        if ((c.rows[0]?.n ?? 0) > 0) {
          // populated registry — schema was materialized before
        } else {
          throw new Error(
            `db-migration: ${registryFq} exists but is empty — incomplete materialization; pass firstBoot: true to proceed`,
          );
        }
      } else {
        throw new Error(
          `db-migration: ${registryFq} does not exist — schema "${schema}" was never materialized. ` +
            `Running migrations here would create a parallel empty installation (schema bifurcation). ` +
            `If this is a genuine first boot, pass firstBoot: true`,
        );
      }
    }

    // ── registry self-bootstrap ──────────────────────────────────────────
    await client.query(patchRegistryDdl(schema));

    // ── mode (config_entries — DB, not env; to_regclass-guarded) ─────────
    const rawMode = await readMode(client, schema);
    const mode: MigrationMode =
      rawMode === "check" || rawMode === "off" ? rawMode : "apply";
    result.mode = mode;

    if (filenames.length === 0) {
      logger.info("db-migration: no patch files — nothing to do", {});
      return result;
    }
    if (mode === "off") {
      logger.info("db-migration: mode=off — skipping", {});
      return result;
    }

    // ── manifest provenance gate ─────────────────────────────────────────
    const dbMetaDir = opts.dbMetaDir ?? dirnameOf(opts.patchesDir);
    const { manifestPath, keysPath } = manifestPaths(dbMetaDir);
    const manifest = await loadManifest(manifestPath);
    let signingKey: TrustedKey | undefined;
    if (!manifest) {
      result.securityEvents.push("manifest_missing");
      throw new Error(
        `db-migration: ${filenames.length} patch file(s) present but ${MANIFEST_MISSING(manifestPath)} — refusing (fail-closed)`
      );
    }
    try {
      signingKey = await verifyManifest(manifest, await loadKeyring(keysPath), opts.allowedTrust ?? ["release"]);
    } catch (e) {
      result.securityEvents.push(e instanceof ManifestError ? e.code : "manifest_error");
      throw e;
    }

    const files: PatchFile[] = [];
    for (const filename of filenames) {
      const raw = await Bun.file(`${opts.patchesDir}/${filename}`).text();
      const patchName = patchNameFromFilename(filename);
      const sha = sha256Hex(normalizePatchEol(raw));
      const shaRaw = sha256Hex(raw);
      const declared = manifest.patches[patchName];
      if (declared === undefined) {
        result.securityEvents.push(`patch_unknown:${patchName}`);
        throw new Error(`db-migration: ${filename} is not in MANIFEST.json — refusing (fail-closed)`);
      }
      if (declared !== sha) {
        result.securityEvents.push(`patch_sha_mismatch:${patchName}`);
        throw new Error(`db-migration: ${filename} content sha256 ≠ manifest — refusing (fail-closed)`);
      }
      files.push({ filename, patchName, raw, sha256: sha, sha256Raw: shaRaw, ...parsePatchPragmas(raw) });
    }

    // ── registry prefetch (ONE query, in-memory map) ─────────────────────
    const regRows = await client.query<PatchRegistryRow>(
      `SELECT patch_name, content_sha256, status, signed_key_id, attempts,
              duration_ms, error, applied_by, resolved_by, resolved_note, atomic,
              applied_at, updated_at
         FROM ${registryFq}`
    );
    const byName = new Map(regRows.rows.map((r) => [r.patch_name, r]));

    // immutability: an applied patch whose content changed → refuse everything
    for (const f of files) {
      const row = byName.get(f.patchName);
      if (
        row &&
        (row.status === "applied" || row.status === "resolved_manual") &&
        row.content_sha256 !== f.sha256 &&
        row.content_sha256 !== f.sha256Raw
      ) {
        throw new Error(
          `db-migration: ${f.filename} is registered as ${row.status} with a different sha256 — immutable patch changed, refusing`
        );
      }
    }

    if (mode === "check") {
      const pending = files.filter((f) => {
        const r = byName.get(f.patchName);
        return !r || (r.status !== "applied" && r.status !== "resolved_manual");
      });
      if (pending.length) {
        logger.warn(`db-migration: mode=check — ${pending.length} pending patch(es) NOT applied: ${pending.map((p) => p.patchName).join(", ")}`);
      } else {
        logger.info("db-migration: mode=check — no pending patches", {});
      }
      return result;
    }

    await client.query(`SET lock_timeout = '10s'`);
    await client.query(`SET idle_in_transaction_session_timeout = '60s'`);

    for (const f of files) {
      const row = byName.get(f.patchName);
      if (row && (row.status === "applied" || row.status === "resolved_manual")) {
        result.skipped.push(f.patchName);
        continue;
      }
      if (
        f.requiresReview &&
        row?.status !== "approved" &&
        !(opts.approvedReviews ?? []).includes(f.patchName)
      ) {
        await upsertStatus(client, registryFq, f, "pending_review", signingKey, opts.actor);
        result.pendingReview.push(f.patchName);
        result.degraded = true;
        logger.warn(`db-migration: ${f.filename} requires review — schema incomplete, service degraded until an admin approves`);
        break;
      }

      const startedAt = Date.now();
      try {
        assertTranslationKeyGrammar(f);
        await assertUuidV7PrimaryKey(client, f);
        if (!f.noAuditTrail) await assertSeedAuditTrail(client, f);
        const segments = parsePatchSegments(f.raw);
        const atomic = segments.length === 1 && segments[0]!.kind === "tx";
        if (atomic) {
          // strongest form: DDL + registry row in the SAME transaction
          await client.query("BEGIN");
          try {
            await client.query(`SET LOCAL statement_timeout = '5min'`);
            // engine owns the transaction — embedded BEGIN/COMMIT in the
            // file (legacy style) are stripped, not executed
            await client.query(stripTxControl(segments[0]!.sql));
            await upsertStatus(client, registryFq, f, "applied", signingKey, opts.actor, {
              durationMs: Date.now() - startedAt,
              atomic: true,
            });
            await client.query("COMMIT");
          } catch (e) {
            await client.query("ROLLBACK");
            throw e;
          }
        } else {
          // mixed / non-transactional: tx segments in their own tx, notx per-statement
          for (const seg of segments) {
            if (seg.kind === "tx") {
              await client.query("BEGIN");
              try {
                await client.query(`SET LOCAL statement_timeout = '5min'`);
                await client.query(stripTxControl(seg.sql));
                await client.query("COMMIT");
              } catch (e) {
                await client.query("ROLLBACK");
                throw e;
              }
            } else {
              for (const stmt of splitSqlStatements(seg.sql)) {
                if (isTxControlStatement(stmt)) continue;
                await client.query(stmt);
              }
            }
          }
          // registry insert runs AFTER all segments (its own mini-tx) — the file
          // is inherently non-atomic, so segment DDL must be authored idempotent
          await client.query("BEGIN");
          try {
            await upsertStatus(client, registryFq, f, "applied", signingKey, opts.actor, {
              durationMs: Date.now() - startedAt,
              atomic: false,
            });
            await client.query("COMMIT");
          } catch (e) {
            await client.query("ROLLBACK");
            throw e;
          }
        }
        result.applied.push(f.patchName);
        logger.info(`db-migration: applied ${f.filename} (${Date.now() - startedAt}ms)`);
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        // failure marker goes in its OWN transaction — must survive the patch rollback
        await upsertStatus(client, registryFq, f, "failed", signingKey, opts.actor, {
          error: message,
        });
        result.failed.push({ patch_name: f.patchName, error: message });
        logger.error(`db-migration: ${f.filename} failed: ${message}`);
        // every patch is required — any failure degrades and stops ordering
        result.degraded = true;
        break;
      }
    }
    // ── pre-patch read reload invariant: re-read mode (a patch may have changed it)
    result.nextMode = await readMode(client, schema).catch(() => undefined);
    if (result.nextMode && result.nextMode !== mode) {
      logger.warn(`db-migration: db_migration.mode changed by applied patches → next run mode '${result.nextMode}'`);
    }

    return result;
  } finally {
    if (locked) {
      await client.query(`SELECT pg_advisory_unlock(hashtext('primebrick:migrate:' || $1))`, [schema]).catch(() => {});
    }
    client.release();
  }
}

function MANIFEST_MISSING(p: string): string {
  return `no MANIFEST.json at ${p}`;
}

async function upsertStatus(
  client: PoolClient,
  registryFq: string,
  f: PatchFile,
  status: string,
  signingKey: TrustedKey | undefined,
  actor: string | undefined,
  extra?: { error?: string; durationMs?: number; atomic?: boolean }
): Promise<void> {
  await client.query(
    `INSERT INTO ${registryFq}
       (patch_name, content_sha256, status, signed_key_id, attempts,
        duration_ms, error, applied_by, atomic, applied_at, updated_at)
     VALUES ($1,$2,$3,$4,1,$5,$6,$7,$8, now(), now())
     ON CONFLICT (patch_name) DO UPDATE SET
       -- content_sha256 follows the FILE THAT ACTUALLY RAN this attempt —
       -- a failed→fixed retry must overwrite the failed attempt's sha,
       -- otherwise the immutability check refuses every future boot.
       -- Applied rows never reach this upsert (skipped before apply), so
       -- the applied-content invariant is preserved.
       content_sha256 = EXCLUDED.content_sha256,
       status       = EXCLUDED.status,
       signed_key_id= EXCLUDED.signed_key_id,
       attempts     = ${PATCH_REGISTRY_TABLE}.attempts + 1,
       duration_ms  = COALESCE(EXCLUDED.duration_ms, ${PATCH_REGISTRY_TABLE}.duration_ms),
       error        = EXCLUDED.error,
       applied_by   = COALESCE(EXCLUDED.applied_by, ${PATCH_REGISTRY_TABLE}.applied_by),
       atomic       = EXCLUDED.atomic,
       applied_at   = CASE WHEN EXCLUDED.status IN ('applied','resolved_manual')
                           THEN now() ELSE ${PATCH_REGISTRY_TABLE}.applied_at END,
       updated_at   = now()`,
    [
      f.patchName,
      f.sha256,
      status,
      signingKey?.key_id ?? null,
      extra?.durationMs ?? null,
      extra?.error ?? null,
      actor ?? null,
      extra?.atomic ?? !f.noTransaction,
    ]
  );
}
