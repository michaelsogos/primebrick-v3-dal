/**
 * DAL error classes — framework-agnostic, no HTTP coupling.
 *
 * These errors extend `Error` with stable `code` fields so consumers (BE, US)
 * can map them to HTTP responses, NATS errors, or any other boundary at their
 * own layer. The DAL itself never imports HTTP/NATS types.
 */

import { DalErrorCodes } from "./error-codes.js";

/** Generic DAL error with a stable `code` field. */
export abstract class DalError extends Error {
  abstract readonly code: string;
  constructor(message: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

/** Thrown when a finder returns zero rows and `throwIfNotFound` is true (the default). */
export class NotFoundError extends DalError {
  readonly code = "NOT_FOUND";
  constructor(message: string) {
    super(message);
  }
}

/** Thrown when a single-row finder (`findById`, `find`) returns more than one row. */
export class MultipleRowsError extends DalError {
  readonly code = "MULTIPLE_ROWS";
  constructor(message: string) {
    super(message);
  }
}

/** Thrown when a sequence directive references a sequence that does not
 *  exist — the missing code/uuid is in `identity`. NEVER falls back to a
 *  default: an explicitly-named missing sequence and a missing derived
 *  default are the same hard error. */
export class SequenceNotFoundError extends DalError {
  readonly code = "SEQUENCE_NOT_FOUND";
  constructor(
    /** The missing sequence's code or uuid — always populated. */
    readonly identity: string,
  ) {
    super(`sequence not found: ${identity}`);
  }
}

/** Thrown when a write operation (add, update) receives a property not in entity metadata. */
export class UnknownColumnError extends DalError {
  readonly code = "UNKNOWN_COLUMN";
  constructor(message: string) {
    super(message);
  }
}

/** Thrown when a validation check fails (e.g. empty updates object, missing actor). */
/** FLE read-path — a filter/sort/reference touches a `@FieldSecured` column
 *  through the SQL query plane. Secured columns are never queryable via SQL
 *  (random-iv ciphertext is equality-useless); the RAM query index (piece 6)
 *  is the only query plane. Fail-fast typed error — never a silent-ignore,
 *  never the raw SQL error of a missing base column. */
export class FleSecuredQueryError extends DalError {
  readonly code = "FLE_SECURED_QUERY";
  constructor(message: string) {
    super(message);
  }
}

export class ValidationError extends DalError {
  // typed as `string` (not the literal) so validation specializations can
  // narrow the wire code — e.g. `PageSizeExceededError` carries ERR13 while
  // remaining a `ValidationError` for every class-based consumer.
  readonly code: string = "VALIDATION";
  constructor(message: string) {
    super(message);
  }
}

/** Page-size ceiling exceeded — carries the ERR13 stable code: the wire
 *  maps it to 422 (semantic contract violation, never reaches SQL).
 *  Extends `ValidationError`: a page-size overflow IS a validation failure —
 *  consumers catching `ValidationError` stay correct, the ERR13 code adds
 *  wire precision (422 instead of the generic-validation 400). */
export class PageSizeExceededError extends ValidationError {
  readonly code = "ERR13";
  constructor(message: string) {
    super(message);
  }
}

/** Reason-vocabulary write refused because it would orphan an active
 *  reason-graph path — carries the ERR14 stable code: consumers (the FE
 *  dialog, bulk runners) branch on the literal to explain WHY the delete
 *  is refused. Extends `ValidationError`: an orphaning write IS a
 *  validation failure — the write is refused before any row lands. */
export class ReasonOrphaningError extends ValidationError {
  readonly code = "ERR14";
  constructor(message: string) {
    super(message);
  }
}

/**
 * Thrown when an auditable-entity write (update/upsert-ON-CONFLICT/delete/restore/hardDelete)
 * is attempted without a `version` field in the payload.
 *
 * Code: `ERR02`. TS-originated. HTTP 400.
 */
export class MissingVersionError extends DalError {
  readonly code = DalErrorCodes.ERR02;
  /** Structured per-row detail for bulk ops (entity, table, missing count, rows[]). */
  readonly detail?: unknown;
  constructor(message: string, detail?: unknown) {
    super(message);
    this.detail = detail;
  }
}

/**
 * Thrown when an auditable-entity write matches zero rows AND a disambiguation
 * SELECT confirms the row no longer exists (was hard-deleted by another writer).
 *
 * Code: `ERR03`. TS-originated. HTTP 404.
 *
 * Distinct from `NotFoundError` (which is for finders): `ERR03` specifically
 * means "the row existed when you read it but is now gone".
 */
export class RecordVanishedError extends DalError {
  readonly code = DalErrorCodes.ERR03;
  constructor(message: string) {
    super(message);
  }
}

/**
 * TS wrapper for the PG-originated `ERR01` optimistic concurrency violation.
 *
 * The DAL does NOT throw this class in the happy/conflict path — PostgreSQL
 * raises `RAISE EXCEPTION ... USING ERRCODE = 'ERR01'` and node-postgres
 * propagates it as a `DatabaseError` with `err.code === 'ERR01'`. This class
 * is provided only for ergonomic `instanceof` checks if a consumer wants to
 * normalize PG errors into TS errors at a boundary.
 *
 * Code: `ERR01`. PG-originated. HTTP 409.
 */
export class OptimisticLockError extends DalError {
  readonly code = DalErrorCodes.ERR01;
  constructor(message: string) {
    super(message);
  }
}

/**
 * Unique-constraint conflict on a live row.
 *
 * Normally PG-originated: the `add()` conflict-reporting CTE calls
 * `pg_raise('ERR04', ...)`, and node-postgres propagates it as a
 * `DatabaseError` with `err.code === 'ERR04'` and a jsonb `err.detail`
 * (`{ entity, table, uuid, constraint }`). The DAL throws this class only
 * when the conflict cannot be attributed to any identifiable row (unique
 * group whose attempted values are all DB-generated, e.g. a payload-less
 * `uuid`). Provided in both cases for ergonomic `instanceof` checks.
 *
 * Code: `ERR04`. HTTP 409.
 */
export class DuplicateRecordError extends DalError {
  readonly code = DalErrorCodes.ERR04;
  constructor(message: string) {
    super(message);
  }
}

/**
 * Unique-constraint conflict on a soft-deleted row — the row exists with
 * `deleted_at` set and must be restored, never duplicated.
 *
 * PG-originated via `pg_raise('ERR05', ...)`; the existing row's `uuid`
 * travels in the error `detail` so consumers can offer a direct restore.
 * This class is provided for ergonomic `instanceof` checks.
 *
 * Code: `ERR05`. HTTP 409.
 */
export class DeletedRecordConflictError extends DalError {
  readonly code = DalErrorCodes.ERR05;
  constructor(message: string) {
    super(message);
  }
}

/**
 * Out-of-range page on a paginated list — the requested page exceeds the
 * last available page while matching rows DO exist. An empty page-1 result
 * is a legitimate empty set, never this error; `page > last_page` on a
 * non-empty filter is a request violation (probing or stale client state),
 * not data to fabricate — the wire answers an error, not a lying total.
 *
 * Code: `PAGE_OUT_OF_RANGE`. TS-originated. HTTP 400.
 */
export class PageOutOfRangeError extends DalError {
  readonly code = "PAGE_OUT_OF_RANGE";
  /** `{page, last_page, total}` — lets the caller clamp-and-retry. */
  readonly detail?: unknown;
  constructor(message: string, detail?: unknown) {
    super(message);
    this.detail = detail;
  }
}

/**
 * Thrown when a bulk write exceeds its wall-clock budget
 * (`DalConfig.bulkTimeoutMs` or `BulkOptions.timeoutMs`). The surrounding
 * transaction is rolled back — no partial writes survive.
 *
 * Code: `ERR06`. TS-originated (the JS deadline fires between
 * statements; a slow single statement is bounded by `SET LOCAL
 * statement_timeout` → PG `57014` query_canceled). HTTP 408.
 */
export class BulkTimeoutError extends DalError {
  readonly code = DalErrorCodes.ERR06;
  constructor(message: string) {
    super(message);
  }
}

/**
 * Illegal match selector on a single-row write — thrown pre-SQL when
 * `matchBy` references a property that is not `@Unique`/`@Key`, a composite
 * `@Unique` group is given partially, or the payload carries no identity
 * field (`id`/`uuid`/matchBy props). The update/delete writes exactly one
 * row by construction — an ambiguous selector is never sent to SQL.
 *
 * Code: `ERR09`. HTTP 422.
 */
export class MatchSelectorError extends DalError {
  readonly code = DalErrorCodes.ERR09;
  constructor(message: string) {
    super(message);
  }
}

/**
 * Incoherent or ambiguous identity — the supplied identity fields do not
 * converge on a single row (e.g. `id`+`uuid` point at different rows), or a
 * match would hit more than one row (in-statement `pg_raise` guard aborts
 * the write atomically; also PG-originated in that path).
 *
 * Code: `ERR10`. HTTP 412.
 */
export class IdentityConflictError extends DalError {
  readonly code = DalErrorCodes.ERR10;
  constructor(message: string) {
    super(message);
  }
}
