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
  `${ownerTable}_${parentFieldSqlName}_reason_graph`;
export const reasonVocabularyTableName = (ownerTable: string, parentFieldSqlName: string): string =>
  `${ownerTable}_${parentFieldSqlName}_reasons`;

const pascal = (snake: string): string =>
  snake
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join("");

function synthesizeDictSubclass(table: string, className: string): EntityClass {
  const cls = class extends DictEntityBase {};
  Object.defineProperty(cls, "name", { value: className });
  Entity(table)(cls);
  markReasonCompanion(cls);
  return cls as unknown as EntityClass;
}

/** Synthesize the companion pair for ONE binding, or derive nothing. The
 *  synthesis is declaration-equivalent: the same decorators a hand-authored
 *  module entity would carry, applied programmatically in canonical order. */
export function deriveReasonCompanionEntities(owner: EntityClass): EntityClass[] {
  const persistence = getEntityPersistenceMeta(owner);
  const ownerTable = getTableName(owner);
  const out: EntityClass[] = [];
  for (const col of Object.values(persistence.columns)) {
    if (col.reasonOf === undefined) continue;
    const parentSql = col.reasonOf;

    const graphTable = reasonGraphTableName(ownerTable, parentSql);
    const graph = synthesizeDictSubclass(graphTable, `${pascal(graphTable)}Entity`);
    /** The transition condition — null means the catch-all default case. */
    Column({ pgType: "jsonb", nullable: true })(graph.prototype, "condition");
    /** The polymorphic outcome: none | fixed(uuid) | subset(uuid[]) | all. */
    Column({ pgType: "jsonb", nullable: false })(graph.prototype, "value");
    out.push(graph);

    const vocabTable = reasonVocabularyTableName(ownerTable, parentSql);
    const vocab = synthesizeDictSubclass(vocabTable, `${pascal(vocabTable)}Entity`);
    /** The i18n key the badge translates — exactly the customer_types shape. */
    Column({ length: 100, nullable: false })(vocab.prototype, "label_key");
    // The binding facts the write-path orphaning-prevention resolves (TIC-24).
    markReasonVocabulary(vocab, ownerTable, parentSql);
    out.push(vocab);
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
