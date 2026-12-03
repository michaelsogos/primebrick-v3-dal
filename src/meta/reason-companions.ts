/**
 * deriveReasonCompanionEntities — the auto-derivation factory for `@ReasonOf`
 * bindings. For every reason column on the owning entity the factory
 * synthesizes TWO companion dict entities, programmatically — the decorators
 * are plain functions applied to synthesized classes, so the whole downstream
 * chain (DDL compare, meta serving, routes, dict facet, nav leaf) lights up
 * unchanged, exactly like the audit-table precedent:
 *
 *   `{table}_{parentField}_reasons`       — L2 vocabulary: DictEntityBase +
 *     label_key (exactly the customer_types shape). Rows are user-organized
 *     content, never structure.
 *   `{table}_{parentField}_reason_graph`  — L1 graph: DictEntityBase +
 *     `condition` jsonb nullable (null = the user-configurable catch-all
 *     default case, at most one per graph — enforced service-side) +
 *     `value` jsonb NOT NULL (the polymorphic none/fixed/subset/all shape).
 *     The ROWS ARE the graph — `sort` IS the precedence, evaluated directly
 *     by the shared core engine; no graph object is ever built.
 *
 * The registry hook is a pure append: `withReasonCompanions(ENTITY_REGISTRY)`
 * scans each registered class and appends the synthesized companions — the
 * registry stays the single explicit declaration point the doctrine requires
 * (entities are declared or derived at class-load, never runtime-created).
 */

import { DictEntityBase } from "../entities/dict-entity-base.js";
import type { EntityClass } from "./entity-decorators.js";
import {
  Column,
  Entity,
  getEntityPersistenceMeta,
  getTableName,
  markReasonCompanion,
  markReasonVocabulary,
} from "./entity-decorators.js";

/** Deterministic companion table names — the derivation contract the DDL
 *  patches, the seeds and the FE/BE enforcement all share. */
export const reasonGraphTableName = (ownerTable: string, parentFieldSqlName: string): string =>
  `${ownerTable}_${parentFieldSqlName}_reason_graphs`;
export const reasonVocabularyTableName = (ownerTable: string, parentFieldSqlName: string): string =>
  `${ownerTable}_${parentFieldSqlName}_reasons`;

const pascal = (snake: string): string =>
  snake
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join("");

/** PascalCase → snake_case — `CustomerEntity` → `customer_entity` → strip
 *  the class-suffix → the wire `entityName` convention (`customer`). Every
 *  us-v3 entity decl already follows it — the derivation IS the convention. */
const snake = (pascalName: string): string =>
  pascalName.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/** One `@ReasonOf` binding's full companion facts — recorded at synthesis so
 *  the builtin decl factory (`builtin/reason-companions-decl.ts`) can mount
 *  routes/meta/nav on the SAME Symbol.for seam `sequence` uses: the dict
 *  pages for L1 graph + L2 vocabulary light up by construction (TIC-25). */
export interface ReasonCompanionBinding {
  /** Owner entity's PG table (`customers`). */
  owner_table: string;
  /** Owner's wire entityName (`customer` — class-derived, the us-v3 convention). */
  owner_entity_name: string;
  /** The reason-bound column (`deleted_at`). */
  parent_field: string;
  /** The L1 graph companion — synthesized `DictEntityBase` subclass. */
  graph_class: EntityClass;
  /** The L2 vocabulary companion — synthesized `DictEntityBase` subclass. */
  vocab_class: EntityClass;
  /** Wire entityNames — `{ownerEntityName}_{field}_{reason_graph|reasons}` (Q1). */
  graph_entity_name: string;
  vocab_entity_name: string;
}

const REASON_BINDINGS = new Map<string, ReasonCompanionBinding>();

/** The recorded bindings — read by the builtin decl factory at mount time.
 *  Keyed by vocab entityName: a `bun --hot` reload re-synthesizes and
 *  REPLACES, never stacks (same contract as the builtin factory seam). */
export function reasonCompanionBindings(): readonly ReasonCompanionBinding[] {
  return [...REASON_BINDINGS.values()];
}

function synthesizeDictSubclass(table: string, className: string, companionOf: { ownerTable: string; parentField: string; kind: "vocab" | "graph" }): EntityClass {
  const cls = class extends DictEntityBase {};
  Object.defineProperty(cls, "name", { value: className });
  /** NO schema pin — the companion resolves exactly like its owner: domain
   *  primary at runtime. `getEntityPersistenceMeta(owner).tableSchema` is
   *  NOT a safe inheritance source: resolution is eager, the registry
   *  class-load runs BEFORE configureSchemaDomain, and the pre-domain
   *  fallback ("public") would bake into the companion as a pin —
   *  SchemaDomainViolationError at boot (prova del 9 2026-12-02). */
  Entity(table)(cls);
  markReasonCompanion(cls, companionOf);
  return cls as unknown as EntityClass;
}

/** Synthesize the companion pair for ONE binding, or derive nothing. The
 *  synthesis is declaration-equivalent: the same decorators a hand-authored
 *  module entity would carry, applied programmatically in canonical order. */
export function deriveReasonCompanionEntities(owner: EntityClass): EntityClass[] {
  const persistence = getEntityPersistenceMeta(owner);
  const ownerTable = getTableName(owner);
  const ownerEntityName = snake(owner.name.replace(/Entity$/, ""));
  const out: EntityClass[] = [];
  for (const col of Object.values(persistence.columns)) {
    if (col.reasonOf === undefined) continue;
    const parentSql = col.reasonOf;

    const graphTable = reasonGraphTableName(ownerTable, parentSql);
    const graph = synthesizeDictSubclass(graphTable, `${pascal(graphTable)}Entity`, { ownerTable, parentField: parentSql, kind: "graph" });
    /** The transition condition — null means the catch-all default case. */
    Column({ pgType: "jsonb", nullable: true })(graph.prototype, "condition");
    /** The polymorphic outcome: none | fixed(uuid) | subset(uuid[]) | all. */
    Column({ pgType: "jsonb", nullable: false })(graph.prototype, "value");
    out.push(graph);

    const vocabTable = reasonVocabularyTableName(ownerTable, parentSql);
    const vocab = synthesizeDictSubclass(vocabTable, `${pascal(vocabTable)}Entity`, { ownerTable, parentField: parentSql, kind: "vocab" });
    /** The i18n key the badge translates — exactly the customer_types shape. */
    Column({ length: 100, nullable: false })(vocab.prototype, "label_key");
    // The binding facts the write-path orphaning-prevention resolves (TIC-24).
    markReasonVocabulary(vocab, ownerTable, parentSql);
    out.push(vocab);

    REASON_BINDINGS.set(`${ownerEntityName}_${parentSql}_reasons`, {
      owner_table: ownerTable,
      owner_entity_name: ownerEntityName,
      parent_field: parentSql,
      graph_class: graph,
      vocab_class: vocab,
      graph_entity_name: `${ownerEntityName}_${parentSql}_reason_graph`,
      vocab_entity_name: `${ownerEntityName}_${parentSql}_reasons`,
    });
  }
  return out;
}

/** Registry-level hook: scan every registered entity and append the
 *  synthesized companions. Pure — never mutates the input array. */
export function withReasonCompanions(registry: readonly EntityClass[]): EntityClass[] {
  const out = [...registry];
  for (const entity of registry) out.push(...deriveReasonCompanionEntities(entity));
  return out;
}
