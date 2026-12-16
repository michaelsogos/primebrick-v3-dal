import { DeletableFieldType, getEntityPersistenceMeta, type EntityClass, type EntityPersistenceMeta } from "../meta/entity-meta.js";
import { type SchemaColumnMeta, type SchemaIndexMeta, type SchemaSnapshot, tableKey } from "./schema-types.js";
import { lookupEntityAnnotation, type EntityAnnotationMap } from "../meta/entity-annotation-extract.js";
import {
  columnTypeWarnings,
  resolvePgTypeForSchema,
  type EntityColumnTypeHints,
  type EntityTypeWarning,
} from "../meta/entity-ts-to-pg.js";

export type BuildEntitySnapshotOptions = {
  /**
   * Static annotation map from `extractEntityAnnotations` — the
   * authoritative type source. When provided, every column type resolves
   * deterministically (explicit pgType → semantic pin → TS annotation) and
   * unmappable properties THROW. When omitted (pure-runtime path, e.g.
   * internal tests), resolution falls back to `pgType ?? inferredPgType`.
   */
  annotations?: EntityAnnotationMap;
};

/**
 * `@Unique`/`@UniqueIndex` declarations grouped into index metas.
 *
 * - bare `@Unique()` → auto-named single-column group `<table>_<col>_uq`;
 * - `@Unique(name, order)` → membership in the class-level `@UniqueIndex({name})`
 *   decl (validated at meta resolution — a decl always exists here).
 *
 * `aliveOnly` resolution: `spec.aliveOnly ?? entity-is-Deletable` — the
 * default is ON for Deletable tables (a full unique would let a tombstone
 * block re-creation of the value forever). The emitted predicate order is
 * `(<where>) AND (deleted_at IS NULL)` so it normalizes identically to the
 * live `pg_get_indexdef` rendering.
 */
function uniqueGroups(meta: EntityPersistenceMeta): SchemaIndexMeta[] {
  const deletable = Object.values(meta.columns).some(
    (c) => c.deletableType === DeletableFieldType.DELETED_AT,
  );
  const decls = new Map((meta.uniqueIndexes ?? []).map((s) => [s.name, s]));
  const groups = new Map<
    string,
    { cols: { col: string; order: number }[]; spec?: NonNullable<typeof meta.uniqueIndexes>[number] }
  >();
  for (const c of Object.values(meta.columns)) {
    if (!c.isUnique) continue;
    // piece 12.3 ratified: a secured column can never carry a physical
    // unique index — the ciphertext is random-nonce (indistinguishable
    // noise) and the column does not even live in the base table. The
    // composition `@Unique() + @FieldSecured()` is intercepted here:
    // uniqueness is enforced app-side in-lock (pg_advisory_xact_lock +
    // RAM delta-scan), never by DDL.
    if (c.fieldSecured === true) continue;
    if (c.uniques?.length) {
      for (const u of c.uniques) {
        const g = groups.get(u.name) ?? { cols: [], spec: decls.get(u.name) };
        g.cols.push({ col: c.sqlName, order: u.order });
        groups.set(u.name, g);
      }
    } else {
      // bare @Unique() — auto-named single-column group
      groups.set(`${meta.tableName}_${c.sqlName}_uq`, { cols: [{ col: c.sqlName, order: 0 }] });
    }
  }
  return [...groups.entries()].map(([name, g]) => {
    const spec = g.spec;
    const aliveOnly = spec?.aliveOnly ?? deletable;
    const where = spec?.where
      ? aliveOnly
        ? `(${spec.where}) AND (deleted_at IS NULL)`
        : spec.where
      : aliveOnly
        ? "deleted_at IS NULL"
        : undefined;
    return {
      name,
      columns: g.cols.sort((a, b) => a.order - b.order).map((c) => c.col),
      using: "btree",
      isUnique: true,
      ...(spec?.nullsNotDistinct ? { nullsNotDistinct: true } : {}),
      ...(where ? { where } : {}),
    };
  });
}

/**
 * Advisory authoring warnings across a registry — `*_uuid` columns that do
 * not resolve to `uuid`, and `pgType` declarations that restate the inferred
 * default. Requires the static annotation map; warnings never fail a gate.
 */
export function collectEntityTypeWarnings(
  registry: readonly EntityClass[],
  annotations: EntityAnnotationMap,
): EntityTypeWarning[] {
  const out: EntityTypeWarning[] = [];
  for (const ctor of registry) {
    const meta = getEntityPersistenceMeta(ctor);
    // Factory-synthesized companions carry a fixed controlled shape — the
    // strict path cannot resolve them (no source file) and authoring
    // warnings are meaningless for generated declarations.
    if (meta.reasonCompanion === true) continue;
    for (const [sqlName, c] of Object.entries(meta.columns)) {
      const hints: EntityColumnTypeHints = {
        sqlName,
        propertyKey: c.propertyKey,
        isKey: c.isKey,
        explicitPgType: c.pgType,
        jsType: c.jsType,
        length: c.length,
        precision: c.precision,
        scale: c.scale,
        auditableType: c.auditableType,
        deletableType: c.deletableType,
        synchronizableType: c.synchronizableType,
        annotation: lookupEntityAnnotation(annotations, meta.entityClassName, c.propertyKey),
      };
      out.push(...columnTypeWarnings(meta.entityClassName, hints, resolvePgTypeForSchema(hints)));
    }
  }
  return out;
}

/**
 * Canonical entity-intent snapshot for a service's entity registry.
 * Parameterized on the registry — no service-specific imports live here.
 */
export function buildEntitySnapshot(
  registry: readonly EntityClass[],
  opts?: BuildEntitySnapshotOptions,
  generatedAt = new Date().toISOString()
): SchemaSnapshot {
  const tables: SchemaSnapshot["tables"] = {};
  const cryptoKeysSchemas = new Set<string>();
  for (const ctor of registry) {
    const meta = getEntityPersistenceMeta(ctor);
    const key = tableKey(meta.tableSchema, meta.tableName);
    const annots = opts?.annotations;
    const columns: Record<string, SchemaColumnMeta> = {};
    let ord = 1;
    // FLE artifact derivation (piece 13, F13.1=B ratified): secured columns
    // NEVER live in the base table — they physically belong to the wide 1-1
    // `<table>_pii` extension artifact derived below. The base snapshot
    // skips them here; everything else (anonymized_at included) rides base.
    const securedColumns = Object.entries(meta.columns).filter(([, c]) => c.fieldSecured === true);
    for (const [sqlName, c] of Object.entries(meta.columns)) {
      if (c.fieldSecured === true) continue;
      const hint = meta.reasonCompanion === true
        ? (c.pgType ?? c.inferredPgType)
        : opts?.annotations
        ? resolvePgTypeForSchema({
            sqlName,
            propertyKey: c.propertyKey,
            isKey: c.isKey,
            explicitPgType: c.pgType,
            jsType: c.jsType,
            length: c.length,
            precision: c.precision,
            scale: c.scale,
            auditableType: c.auditableType,
            deletableType: c.deletableType,
            synchronizableType: c.synchronizableType,
            annotation: lookupEntityAnnotation(annots!, meta.entityClassName, c.propertyKey),
          })
        : (c.pgType ?? c.inferredPgType);
      const col: SchemaColumnMeta = {
        name: sqlName,
        ordinalPosition: ord++,
        dataType: hint,
        typname: hint,
        isPrimaryKey: c.isKey,
        isUnique: c.isUnique,
        isPostgresIdentity: c.usePostgresIdentity,
        propertyKey: c.propertyKey,
      };
      col.isNullable = c.nullable;
      if (c.defaultSql !== undefined) col.defaultSql = c.defaultSql;
      columns[sqlName] = col;
    }
    tables[key] = {
      kind: "table",
      schema: meta.tableSchema,
      name: meta.tableName,
      entityClassName: meta.entityClassName,
      isAuditable: meta.isAuditable,
      columns,
      ...(meta.partition ? { partition: meta.partition } : {}),
      ...(meta.retention ? { retention: meta.retention } : {}),
      ...(meta.auditRetention ? { auditRetention: meta.auditRetention } : {}),
      ...(meta.partitionChildOf ? { partitionChildOf: meta.partitionChildOf } : {}),
      ...(meta.indexes || uniqueGroups(meta).length
        ? {
            indexes: [
              ...(meta.indexes ?? []),
              ...uniqueGroups(meta), // @Unique groups surface as unique indexes
            ],
          }
        : {}),
      ...(meta.foreignKeys
        ? {
            foreignKeys: meta.foreignKeys.map((f) => ({
              name: f.name,
              column: f.column,
              refSchema: f.refSchema,
              refTable: f.refTable,
              refColumn: f.refColumn,
              onDelete: f.onDelete,
              onUpdate: f.onUpdate,
            })),
          }
        : {}),
    };
    // FLE artifacts (piece 13, F13.1=B + piece 12 ratified): hidden system
    // entities derived physically by the schema-diff layer — never
    // entityClassName-backed, zero CRUD/meta/nav/MCP surface by construction.
    // They live in the snapshot as ordinary physical tables so the standard
    // columnar diff covers census evolution (a newly-secured column diffs as
    // ALTER TABLE … ADD COLUMN — no special migration machinery, ever).
    if (securedColumns.length > 0) {
      const extColumns: Record<string, SchemaColumnMeta> = {
        entity_uuid: {
          name: "entity_uuid",
          ordinalPosition: 1,
          dataType: "uuid",
          typname: "uuid",
          isPrimaryKey: true,
          isNullable: false,
        },
      };
      let extOrd = 2;
      for (const [sqlName] of securedColumns) {
        // One ciphertext column per secured field, same name — text because
        // the frozen `enc:v1` envelope is self-describing text; nullable
        // because null is the clear-value state, never a sealed value.
        extColumns[sqlName] = {
          name: sqlName,
          ordinalPosition: extOrd++,
          dataType: "text",
          typname: "text",
          isPrimaryKey: false,
          isNullable: true,
        };
      }
      tables[tableKey(meta.tableSchema, `${meta.tableName}_pii`)] = {
        kind: "table",
        schema: meta.tableSchema,
        name: `${meta.tableName}_pii`,
        artifact: "fle_ext",
        columns: extColumns,
      };
      cryptoKeysSchemas.add(meta.tableSchema);
    }
  }

  // `<schema>.crypto_keys` — the per-schema wrapped-DEK custody artifact,
  // fixed shape canonical (piece 12): one per owning schema no matter how
  // many secured entities. `wrapped_dek` is NULL until the anchor ceremony
  // seals it (genesis fail-closed ordering); `destroyed_at` is the
  // crypto-shredding stamp — the row survives destruction as evidence.
  for (const schema of cryptoKeysSchemas) {
    tables[tableKey(schema, "crypto_keys")] = {
      kind: "table",
      schema,
      name: "crypto_keys",
      artifact: "fle_crypto_keys",
      columns: {
        subject_id: {
          name: "subject_id",
          ordinalPosition: 1,
          dataType: "text",
          typname: "text",
          isPrimaryKey: true,
          isNullable: false,
        },
        wrapped_dek: {
          name: "wrapped_dek",
          ordinalPosition: 2,
          dataType: "text",
          typname: "text",
          isPrimaryKey: false,
          isNullable: true,
        },
        created_at: {
          name: "created_at",
          ordinalPosition: 3,
          dataType: "timestamptz",
          typname: "timestamptz",
          isPrimaryKey: false,
          isNullable: false,
          defaultSql: "clock_timestamp()",
        },
        destroyed_at: {
          name: "destroyed_at",
          ordinalPosition: 4,
          dataType: "timestamptz",
          typname: "timestamptz",
          isPrimaryKey: false,
          isNullable: true,
        },
      },
    };
  }
  return { version: 1, generatedAt, source: "entities", tables };
}
