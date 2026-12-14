/**
 * Field key custody port — the injected seam through which the write-path
 * resolves per-record DEKs (piece 4 Q4.3 ratified: key custody is a port
 * injected in the DAL/bootstrap; the DAL is a leaf and never imports the
 * custody implementation).
 *
 * Contract (piece 2 fork C ratified):
 * - keys are per-record pure: subject = the row's own uuid; no FK chaining
 *   at write-time, ever;
 * - the key is born lazy at the first secured write of the row and lives
 *   for the row's whole lifetime — an update RE-SEALS WITH THE SAME KEY,
 *   never rotates;
 * - resolution joins the caller's transaction through the provided
 *   executor: key row + base row + ext row commit atomically — never an
 *   orphan key of a failed write, never a row whose key never existed.
 *
 * The executor is the tx-scoped query channel of the in-flight write —
 * implementations must use it for every custody read/write so atomicity
 * holds by construction.
 */

export interface FieldKeyCustodyPort {
  /** Get-or-create the subject's DEK. The same call serves create and
   *  update: get-or-create returns the row-lifetime key when present and
   *  legitimately mints on first secured touch of a pre-existing row. */
  resolveDek(input: {
    schema: string;
    subject: string;
    execute: (sql: string, params: unknown[]) => Promise<{ rows: unknown[] }>;
  }): Promise<Buffer>;
}

/** The write-path found secured columns but no custody port was injected
 *  at bootstrap — fail-closed by construction: sealing is impossible, so
 *  the write is impossible. Codified for the RFC7807 surface. */
export class FleCustodyNotConfiguredError extends Error {
  readonly code = "FLE_CUSTODY_NOT_CONFIGURED";
  constructor(message: string) {
    super(message);
    this.name = "FleCustodyNotConfiguredError";
  }
}

/** The write-path was asked to touch secured columns without the row
 *  subject (piece 4 Q4.1 ratified: uuid v7 is the total applicative
 *  identity — updates touching secured fields must carry uuid in the
 *  payload identity; a constructive error, never a silent pre-read). */
export class FleSubjectRequiredError extends Error {
  readonly code = "FLE_SUBJECT_REQUIRED";
  constructor(message: string) {
    super(message);
    this.name = "FleSubjectRequiredError";
  }
}
