/**
 * @primebrick/dal-pg — Type-driven PostgreSQL Data Access Layer for Primebrick v3.
 *
 * Public API:
 * - Entity decorators: @Entity, @Column, @Key, @Unique, @AuditableField, @DeletableField, etc.
 * - Repository: type-driven CRUD, finders, bulk ops with TEMP TABLE strategy.
 * - Query DSL: field, Filter, Sort, Join, Project.
 * - Errors: NotFoundError, MultipleRowsError, UnknownColumnError, ValidationError.
 * - Types: FindOptions, WriteOptions, BulkOptions, AuditPort, LoggerPort.
 * - Streaming: createStream for large result sets.
 * - Audit: buildAuditableJoins, auditable types.
 * - Dal gateway: getDal() singleton, pool ownership, type-parser registration,
 *   best-practice pool defaults (statement_timeout, connectionTimeoutMillis),
 *   withClient for transactions and per-call timeout override.
 */

// Schema-diff + migration generation machinery (entity intent vs database catalog)
export * from "./schema-diff/index.js";

// Migration engine (runtime apply, registry, provenance manifest, drift check)
export * from "./migrations/index.js";

// Schema sovereignty domain (OWNED_SCHEMAS-declared set + guards)
export {
  configureSchemaDomain,
  resetSchemaDomain,
  getSchemaDomain,
  resolveEntitySchema,
  SchemaDomainViolationError,
  type SchemaDomain,
} from "./meta/schema-domain.js";
export { assertEntitySchemaDomain } from "./meta/schema-domain-assert.js";
export {
  deriveReasonCompanionEntities,
  withReasonCompanions,
  reasonGraphTableName,
  reasonVocabularyTableName,
} from "./meta/reason-companions.js";

// Entity decorators + metadata
export {
  Entity,
  PublicEntity,
  Column,
  Key,
  Unique,
  UniqueIndex,
  IsNotColumn,
  AuditableField,
  DeletableField,
  SynchronizableField,
  CloneField,
  Ref,
  SequenceField,
  IanaOf,
  ReasonOf,
  WriteOnce,
  FieldSecured,
  OwnershipEdge,
  sequenceBoundUuid,
  AuditTrail,
  AuditTrailEntity,
  Partition,
  PartitionField,
  Retention,
  PartitionChildOf,
  Dict,
  getDictFacet,
  Relation,
  getRelationFacet,
  Index,
  ForeignKey,
  Calculated,
  AuditableFieldType,
  DeletableFieldType,
  SynchronizableFieldType,
  isEntityClass,
  hasAuditTrail,
  isClonableEntity,
  getTableName,
  getQualifiedTableName,
  getEntityName,
  getColumnName,
  getCalculatedColumn,
  getPrimaryKeyColumn,
  getEntityPersistenceMeta,
  listEntityPersistencePropertyKeys,
  syncImplicitEntityColumns,
  type EntityClass,
  type ColumnOptions,
  type SequenceDecl,
  type SequenceBound,
  type CalculatedOptions,
  type KeyOptions,
  type UniqueIndexSpec,
  type PartitionFieldOptions,
  type PartitionOptions,
  type PartitionChildOfOptions,
  type IndexOptions,
  type IndexSpec,
  type IndexSpecColumn,
  type IndexMethod,
  type ForeignKeyOptions,
  type ForeignKeyAction,
  type EntityPersistenceMeta,
  withColumnConstraints,
} from "./meta/entity-meta.js";

// Column PG<->JS coercion
export {
  columnHintsFromMetaColumn,
  effectivePgStorageType,
  isLogicalJsDateColumn,
  jsValueToPgParam,
  pgValueToJsValue,
  entityDateToApiIso,
  hydrateEntityDateFieldsFromJson,
  DAL_NOW,
  DAL_NOW_SQL,
  acceptsDalNow,
  type DalNow,
  type ColumnPgPersistenceHints,
} from "./meta/column-pg-io.js";

// Query DSL
export {
  field,
  Filter,
  Sort,
  Join,
  Project,
  GroupBy,
  type SqlOperator,
  type SqlSortDirection,
  type SqlJoinType,
  type SqlExpressionOperand,
  type FieldRef,
  type FilterExpr,
  type ExprOperand,
  type SortingExpr,
  type GroupByOperand,
  type JoinExpr,
  type FieldProjector,
} from "./query/dsl.js";

// List filters (canonical HTTP /list conditions -> FilterExpr)
export {
  translateFilterConditions,
  type ListFilterCondition,
  type ListFilterOptions,
} from "./query/list-filters.js";

// Query builder
export {
  buildSelectQuery,
  buildVectorSearchQuery,
  quoteIdent,
  type SqlQuery,
  type SelectQueryInput,
  type VectorHybridInput,
} from "./query/query-builder.js";

// Display-template → SQL renderer for join display projections
export { renderDisplayTemplate } from "./query/display-template.js";

// The materialized display template (`display_name ?? "${display_field}"`)
// — shared rule between served meta and the DAL's `_name` join projections.
export { resolveDisplayTemplate } from "@primebrick/core";

// Entity-service registry — the name→display map behind `@Ref` display
// joins. Route wiring feeds it via `DomainService.registerRefDisplay`;
// headless entities (no route decl) register directly.
export {
  registerEntityService,
  lookupEntityService,
  entityApiName,
} from "./entity/entity-registry.js";

// Streaming
export { createStream } from "./query/streaming.js";

// Repository
export { Repository } from "./repository/repository.js";
export {
  setAuditFailureReporter,
  reportAuditFailure,
  AUDIT_FAILURE_THROTTLE_WINDOW_MS,
  type AuditFailureReport,
  type AuditFailureReporter,
} from "./repository/audit-failure-reporter.js";
// runInTransaction removed — it handed out a raw PoolClient. Transactions go
// through `dal.transaction(txRepo => …)` (tx-scoped Repository) or
// `dal.beginTransaction()` (single-statement CTE).

// Deferred fluent transaction — `dal.beginTransaction()` buffers repo ops and
// `commit()` runs them as ONE data-modifying CTE statement.
export {
  Deferred,
  DeferredFieldRef,
  DeferredTransaction,
} from "./dal/deferred-transaction.js";

// Errors
export {
  DalError,
  NotFoundError,
  SequenceNotFoundError,
  MultipleRowsError,
  UnknownColumnError,
  FleSecuredQueryError,
  ValidationError,
  MissingVersionError,
  RecordVanishedError,
  OptimisticLockError,
  DuplicateRecordError,
  DeletedRecordConflictError,
  PageOutOfRangeError,
  BulkTimeoutError,
  ReasonOrphaningError,
} from "./errors/errors.js";

// Error codes (optimistic concurrency control)
export { DalErrorCodes, type DalErrorCode } from "./errors/error-codes.js";

// Types
export {
  type WithDeletedRecords,
  type FindByIdOptions,
  type FindOptions,
  type FindByUUIDOptions,
  type PaginatedEntity,
  type WriteOptions,
  type AuditableWriteOptions,
  type OnConflictMode,
  type BulkResult,
  type MatchByOptions,
  type BulkOptions,
  type UpsertOptions,
  type VectorSearchOptions,
  type VectorDistanceOp,
  type AuditPort,
  type AuditWriteResult,
  type AuditParams,
  type LoggerPort,
  AuditAction,
} from "./types/types.js";

// Entity interfaces
export {
  type IExposableEntity,
  type IDeletableEntity,
  type IAuditableEntity,
  type IClonableEntity,
} from "./types/entities.js";

// Audit helpers
export {
  buildAuditableJoins,
  buildAuditableJoinsSelective,
  buildAuditTrailJoins,
} from "./audit/auditable-joins.js";

export {
  type WithAuditableDisplayNames,
  type WithCreatorDisplayName,
  type WithUpdaterDisplayName,
} from "./audit/auditable-types.js";

export { calculateDelta, calculateDeltaWithForcedFields } from "./audit/delta-calculator.js";

export { AuditLogEntity } from "./audit/audit-log-entity.js";
export { UserProfileRefEntity } from "./entities/user-profile-ref-entity.js";
export { ServiceRegistryRefEntity } from "./entities/service-registry-ref-entity.js";
export { MachineProfileRefEntity } from "./entities/machine-profile-ref-entity.js";
export { isAuditableEntity } from "./repository/repository.js";

// Entity capability mixins — declare shared audit/deletable columns once,
// compose per-entity: `class E extends Deletable(Auditable(EntityBase))`
export {
  EntityBase,
  Auditable,
  Clonable,
  Deletable,
  type EntityCtor,
} from "./entities/entity-base.js";

// Config entity base — standard dictionary-style config table entity
export { ConfigEntityBase } from "./entities/config-entity-base.js";
export { DictEntityBase } from "./entities/dict-entity-base.js";

// Translation entity base — standard i18n translations table entity
export { TranslationEntityBase, TranslationEntity } from "./entities/translation-entity-base.js";

// Sequence entities — SEALED concrete classes shared by every module that
// owns a sequence registry (schema resolves to the service's domain.primary;
// subclassing throws — the counter namespace is one-per-module by contract)
export { SequenceEntity } from "./entities/sequence-entity.js";
export { SequenceCounterEntity } from "./entities/sequence-counter-entity.js";
export { BUILTIN_ENTITIES } from "./entities/builtin-entities.js";
// Side-effect import — registers the builtin entity decl factories on
// the cross-package Symbol.for registry so makeServiceRoutes can mount
// them at construction (no module code, no imports across the boundary).
import "./builtin/builtin-register.js";
export { builtinSequenceEntityDecl, SequencesService, type BuiltinDeclCtx } from "./builtin/sequence-decl.js";
export { registerBuiltinEntityDeclFactory, BUILTIN_DECL_REGISTRY_KEY } from "./builtin/builtin-register.js";

// Dal gateway — high-level pool-owning singleton with best-practice defaults.
// `Dal` is exported TYPE-ONLY: consumers may annotate (`private _dal: Dal`)
// but `new Dal(...)` is unimportable — the singleton is built by initDal/getDal
// inside the consumer's `db/dal.ts` seam, never ad-hoc.
export {
  type Dal,
  getDal,
  resetDal,
  makePartitionMaintenanceJob,
  makeSequenceReviveJob,
  type DalConfig,
  type TimeoutOverrideOptions,
} from "./dal/dal.js";

// Partition maintenance — metadata-driven pg_partman retention executor
export {
  runPartitionMaintenance,
  needsPartitionMaintenance,
  type PartitionMaintenanceReport,
  type PartitionParentReport,
  type RetentionSweepReport,
} from "./dal/partition-maintenance.js";

// Generic entity CRUD service — the shared makeEntityService used by every
// service that owns entities (BE and microservices alike).
export {
  makeEntityService,
  makeTableAuditPort,
  resolveActorName,
  deriveListWireSets,
  type EntityService,
  type EntityServiceConfig,
  type EntityGetOptions,
  type EntityListQuery,
  type EntityListResult,
  type EntityAction,
  type BulkItem,
  type BulkUpdateItem,
  type WriteHookContext,
  type DuplicateResult,
  type AggregateDecl,
} from "./entity/entity-service.js";

// DomainService — the base class every worker service extends (owns one
// entity's persistence + business logic; data access via this.dal only).
export { DomainService } from "./entity/domain-service.js";
export {
  entityEventsEnabled,
  ENTITY_EVENT_SCHEMA,
  type EntityEvent,
  type EntityEventDraft,
  type EntityEventPort,
  type EntityEventsConfig,
  type EntityWriteAction,
} from "./entity/events.js";
export {
  findAuditPage,
  type AuditPageOptions,
  type AuditPageResult,
  type AuditRow,
} from "./entity/audit-query.js";
export { enrichAuditDeltaRefs } from "./entity/audit-delta-refs.js";

// ── Guarded column types ─────────────────────────────────────────────────────
// Entity-annotation → storage type contract. `UUID`/`ISODate`/`ISOTime` are
// compile-time brands (zero runtime cost); `Vector`/`Decimal` are real classes
// the DAL recognises by `instanceof` on the io boundary.
export { type UUID, isUUID, isUuidV7, newUuidV7, toUUID, toUuidV7, trustedUUID } from "./types/uuid.js";
export {
  type ISODate,
  type ISOTime,
  isISODate,
  toISODate,
  trustedISODate,
  isoDateFromUTCDate,
  isISOTime,
  toISOTime,
  trustedISOTime,
} from "./types/iso-datetime.js";
export { Vector } from "./types/vector.js";
export { type PgScalarType, type PgColumnType } from "./types/pg-column-type.js";

// ── Decimal — base-10 exact arithmetic (`numeric` columns) ───────────────────
// Re-exported so entity/service code only needs `@primebrick/dal-pg`.
export {
  Decimal,
  dec,
  isDecimal,
  isPeriodic,
  fromPG as decimalFromPG,
  toPG as decimalToPG,
} from "@primebrick/core/decimal";

// Canonical shared contracts (entity meta schema, actions vocabulary, list
// query types) — re-exported so consumers get them through this package.
export * from "@primebrick/core";

// ── Static annotation extraction (schema pipeline — primebrick-db) ───────────
export {
  extractEntityAnnotations,
  lookupEntityAnnotation,
  type EntityAnnotationMap,
  type EntityAnnotationInfo,
} from "./meta/entity-annotation-extract.js";
export {
  resolvePgTypeForSchema,
  pgTypeFromAnnotation,
  canonicalPgType,
  assertPgTypeCompatible,
  columnTypeWarnings,
  type EntityColumnTypeHints,
  type EntityTypeWarning,
} from "./meta/entity-ts-to-pg.js";

// ─── FLE custody write-path (feature-field-security-fle, piece 4) ────────────
// The port is the injection seam (Q4.3 ratified): the consumer implements it
// (sdk mesh DEK custody), the DAL stays a leaf.
export type { FieldKeyCustodyPort } from "./crypto/field-key-custody.js";
export { FleCustodyNotConfiguredError, FleKeyDestroyedError, FleSubjectRequiredError, isFleKeyDestroyed } from "./crypto/field-key-custody.js";
export { sealFieldValue, openFieldValue } from "./crypto/field-seal.js";
export * from "./query/ram-index.js";
