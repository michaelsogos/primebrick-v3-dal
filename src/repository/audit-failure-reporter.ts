/**
 * audit-failure-reporter — the chokepoint hook that turns a silent audit
 * write failure into a reportable platform signal.
 *
 * Design ratified: arch-conformity-center.md SLICE-C DESIGN DEFINITIVO
 * (2027-01-01). The problem this solves: the audit write path is
 * fire-and-forget BY DOCTRINE — a business write must never die because
 * its audit row could not be written. The price paid until now was total
 * silence: the failure reached only the process logs, never a queryable
 * data plane, and the December-2026 outage proved what that means in
 * practice — six weeks of audit writes dying in the catch, invisible.
 *
 * The layering: the DAL sits BELOW the sdk in the dependency chain
 * (decimal→core→dal→sdk) and therefore cannot publish to NATS itself.
 * So the DAL exposes the hook and nothing else: the sdk composition
 * injects the transport at boot (`setAuditFailureReporter`), and every
 * brick booting through the sdk inherits detection with zero per-brick
 * code. When no reporter is injected the behavior is byte-identical to
 * the past: logs only.
 *
 * The throttle is not a nicety — it is the LOOP-BREAKER. Consider the
 * failure mode it exists for: the audit table of `security_anomalies`
 * itself is broken. The intake writes the anomaly row, that insert's
 * audit write fails, the failure emits another report, which writes
 * another anomaly row… — without suppression the platform would write
 * anomalies about its own anomalies forever. Keyed on the audited table
 * (schema.table, never the audit twin — they are 1:1), the first failure
 * in a window emits immediately, repetitions are counted silently and
 * the count rides the next emission as `suppressed_count`.
 *
 * Evidence doctrine (mass-export precedent): queryable references and
 * dimensional facts only — schema, table, entity class, action, the PG
 * SQLSTATE code. `error_message` carries the driver PRIMARY message
 * only: PostgreSQL puts user values in `detail`/`hint` (never copied
 * here), while the primary message embeds object names at most — it is
 * truncated to 200 chars as defense in depth.
 */

export interface AuditFailureReport {
  /** Schema of the audited entity (the audit twin lives beside it). */
  table_schema: string;
  /** Table of the audited entity — never the `_audit` twin name. */
  table_name: string;
  /** Entity class name whose write lost its audit row. */
  entity_class: string;
  /** The write action being audited (INSERT/UPDATE/SOFT_DELETE/RESTORE/HARD_DELETE). */
  action: string;
  /** PostgreSQL SQLSTATE when the driver carries one (e.g. 42P01). */
  error_code: string | undefined;
  /** Driver primary message, truncated — never err.detail/err.hint. */
  error_message: string;
  /** Failures suppressed since the previous emission for this table. */
  suppressed_count: number;
  /** ISO instant of the failure being emitted. */
  occurred_at: string;
}

export type AuditFailureReporter = (report: AuditFailureReport) => void;

/** Emission window per audited table — repetitions inside it are counted, not emitted. */
export const AUDIT_FAILURE_THROTTLE_WINDOW_MS = 15 * 60 * 1000;

let reporter: AuditFailureReporter | null = null;
const throttle = new Map<string, { windowStartedAt: number; suppressed: number }>();

/**
 * Inject the process-wide reporter. Called once by the sdk composition at
 * boot; `null` restores the logs-only posture. Not per-repository: the
 * detection semantics are process-wide because a brick process IS the
 * detection unit.
 */
export function setAuditFailureReporter(fn: AuditFailureReporter | null): void {
  reporter = fn;
}

/**
 * Invoke the reporter for one audit write failure, through the throttle.
 * Called by the repository write-path catch sites AFTER the legacy log
 * line — the log stays byte-identical, the report is additive.
 * Never throws: the observer must never break the write it observes.
 */
export function reportAuditFailure(input: {
  tableSchema: string;
  tableName: string;
  entityClassName: string;
  action: string;
  error: unknown;
}): void {
  try {
    const key = `${input.tableSchema}.${input.tableName}`;
    const now = Date.now();
    const state = throttle.get(key);
    if (state && now - state.windowStartedAt < AUDIT_FAILURE_THROTTLE_WINDOW_MS) {
      state.suppressed += 1;
      return;
    }
    const suppressed = state?.suppressed ?? 0;
    throttle.set(key, { windowStartedAt: now, suppressed: 0 });
    if (!reporter) return;
    const err = input.error;
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code)
        : undefined;
    const message = err instanceof Error ? err.message : String(err);
    reporter({
      table_schema: input.tableSchema,
      table_name: input.tableName,
      entity_class: input.entityClassName,
      action: input.action,
      error_code: code,
      error_message: message.slice(0, 200),
      suppressed_count: suppressed,
      occurred_at: new Date(now).toISOString(),
    });
  } catch {
    // Fire-and-forget closes on itself: a throwing reporter must never
    // reach the write path — the failure of the alarm is logged nowhere
    // here BY DESIGN, because this catch runs inside the audit-failure
    // catch itself; recursion guards are worse than silence at this depth.
  }
}
