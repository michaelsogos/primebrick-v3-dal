/**
 * Vendor-neutral PostgreSQL query tracing â€” the DB depth of the platform's
 * end-to-end trace (user directive 2026-12-31: one trace must cascade
 * FE/edge â†’ HTTP â†’ NATS â†’ DB or the wave has failed).
 *
 * Design notes:
 * - `@opentelemetry/api` ONLY â€” the zero-dependency API facade. No SDK, no
 *   exporter, no vendor lock-in: when the host process registers no tracer
 *   provider every call is a noop; when it does (primebrick-v3-sdk's
 *   hot-swap facade in the bricks), spans light up with zero wiring here.
 *   This is exactly how OTel instrumentation libraries consume the API.
 * - The wrapper is installed once per Queryable in the Repository
 *   constructor â€” every entity query path (finders, writes, bulk, tx-scoped
 *   clones) traverses it by construction, never by call-site discipline.
 * - Idempotent: an already-wrapped Queryable is returned as-is (tx clones
 *   re-wrap the same client â€” double spans would be a lie).
 * - `db.statement` carries the PARAMETERIZED text only ($1 placeholders,
 *   never values â€” pg wire format separates them), truncated at 1024 chars.
 * - Streaming (pg-query-stream) spans measure submission, not row drain â€”
 *   honest approximation, documented here rather than hidden.
 */

import { trace, SpanKind, SpanStatusCode } from "@opentelemetry/api";
import type { Queryable } from "../repository/repository.js";

const dbTracer = trace.getTracer("@primebrick/dal-pg");

const WRAPPED = Symbol.for("primebrick.dal-pg.traced-queryable");

const MAX_STATEMENT_LEN = 1024;

/** Extract operation verb + first target token for the span name â€” light
 *  parse, never a SQL parser: `<VERB> <schema.table>` when discernible,
 *  `<VERB>` otherwise. */
function spanNameFor(sql: string): { name: string; verb: string } {
  const trimmed = sql.replace(/^\s*(?:--[^\n]*\n|\/\*[\s\S]*?\*\/\s*)*/, "").trimStart();
  const verb = (trimmed.match(/^([a-zA-Z]+)/)?.[1] ?? "query").toUpperCase();
  const targetMatch = trimmed.match(/(?:FROM|INTO|UPDATE|JOIN)\s+([a-zA-Z0-9_.]+)/i);
  return { name: targetMatch ? `${verb} ${targetMatch[1]}` : verb, verb };
}

function sqlTextOf(args: unknown[]): string {
  const first = args[0];
  if (typeof first === "string") return first;
  if (first && typeof first === "object" && typeof (first as { text?: unknown }).text === "string") {
    return (first as { text: string }).text;
  }
  return "";
}

/**
 * Wrap a Queryable so every `.query()` execution produces a CLIENT span
 * carrying the postgresql semconv attributes. Callback-style invocations
 * (never used inside dal-pg) pass through uninstrumented by design.
 */
export function traceQueryable<T extends Queryable>(db: T): T {
  if ((db as unknown as Record<symbol, unknown>)[WRAPPED]) return db;
  const original = db.query.bind(db) as (...args: unknown[]) => unknown;
  const traced = function (this: unknown, ...args: unknown[]): unknown {
    // Callback-terminating signatures pass through â€” the promise contract
    // below cannot observe them honestly.
    if (typeof args[args.length - 1] === "function") {
      return Reflect.apply(original, this, args);
    }
    const sql = sqlTextOf(args);
    const { name, verb } = spanNameFor(sql);
    const span = dbTracer.startSpan(name, {
      kind: SpanKind.CLIENT,
      attributes: {
        "db.system": "postgresql",
        "db.operation": verb,
        "db.statement": sql.length > MAX_STATEMENT_LEN ? `${sql.slice(0, MAX_STATEMENT_LEN)}â€¦` : sql,
      },
    });
    let result: unknown;
    try {
      result = Reflect.apply(original, this, args);
    } catch (error) {
      span.recordException(error as Error);
      span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
      throw error;
    }
    if (result && typeof (result as Promise<unknown>).then === "function") {
      return (result as Promise<unknown>).then(
        (value) => {
          span.end();
          return value;
        },
        (error) => {
          span.recordException(error as Error);
          span.setStatus({ code: SpanStatusCode.ERROR });
          span.end();
          throw error;
        },
      );
    }
    span.end();
    return result;
  };
  // Proxy — never a shape copy: Pool/PoolClient carry release/connect/stream
  // behaviour on prototypes and own slots that Object.assign cannot clone
  // honestly. The proxy forwards everything and intercepts only query().
  const wrapped = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "query") return traced;
      if (prop === WRAPPED) return true;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as T;
  return wrapped;
}
