/**
 * builtin/reason-companions-decl — the `@ReasonOf` companion dict decls,
 * produced BY THE FRAMEWORK for every module whose entity registry binds
 * reason columns (TIC-25, user-ratified 2026-12-02). The L1 graph and the
 * L2 vocabulary are `DictEntityBase` subclasses synthesized by
 * `withReasonCompanions` — canonical dict entities, so their routes, meta,
 * dict facet and settings nav leaf light up by construction through the
 * same `Symbol.for` factory seam `sequence` uses; a module never declares
 * them (a module-authored decl with a companion's entityName is the same
 * boot-time collision every builtin enforces).
 *
 * Discovery: `withReasonCompanions` runs inside the service's entity
 * registry at class-load and records each binding's facts in the
 * package-level registry (`reasonCompanionBindings`) — this factory reads
 * that registry at mount time and emits one `EntityRouteDecl` per
 * companion (structural shape — dal cannot import the SDK's type).
 *
 * RBAC (Q2 — the audit-trail model): PER OWNING ENTITY, never per
 * companion — every L1/L2 companion of one entity shares ONE read + ONE
 * write permission:
 *   `<ns>.<ownerEntity>.reasons.read.all`  — meta/list/get/export/audit
 *   `<ns>.<ownerEntity>.reasons.write`     — every write op
 * Closed-grammar fit (`rbac-convention.test.ts`): multi-segment scope
 * (`<owner>.reasons`, the `modules.config` precedent) + `read.all` ROP
 * suffix + `write` as a non-reserved service-action verb.
 */

import { listColumnKeys, type EntityMeta, type MetaColumn } from "@primebrick/core";

import { DomainService } from "../entity/domain-service.js";
import { ValidationError } from "../errors/errors.js";
import type { EntityClass } from "../meta/entity-decorators.js";
import {
  reasonCompanionBindings,
  type ReasonCompanionBinding,
} from "../meta/reason-companions.js";
import { withColumnConstraints } from "../meta/column-constraints.js";
import { getSchemaDomain } from "../meta/schema-domain.js";

import type { BuiltinDeclCtx } from "./sequence-decl.js";

/** The module's owned schema — same resolution as the sequence builtin:
 *  explicit decl-context schema wins, else the configured domain primary. */
function ownedNamespace(declSchema?: string): string {
  const ns = declSchema ?? getSchemaDomain()?.primary;
  if (!ns) {
    throw new ValidationError(
      "builtin reason-companions decl: no owned schema — the decl context " +
        "must carry the module's declared schemas (or a configured domain)",
    );
  }
  return ns;
}

function bad(field: string, why: string): never {
  throw new ValidationError(`${field}: ${why}`);
}

// ─── write validators — the dict envelope contract ──────────────────────

function vString(v: unknown, field: string, max: number): string {
  if (typeof v !== "string" || v.length === 0 || v.length > max)
    bad(field, `must be a non-empty string ≤${max} chars`);
  return v;
}

function vInt(v: unknown, field: string): number {
  const n = typeof v === "string" && /^-?\d+$/.test(v) ? Number(v) : v;
  if (typeof n !== "number" || !Number.isInteger(n) || n < 0) bad(field, "must be an integer ≥0");
  return n;
}

function vJsonObject(v: unknown, field: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) bad(field, "must be a json object");
  return v as Record<string, unknown>;
}

function vEntityEnvelope(raw: unknown, entityName: string): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    bad(entityName, "body must be an object");
  const b = raw as Record<string, unknown>;
  if ("translations" in b) bad(entityName, "translations are not accepted on companion entities");
  if (typeof b.entity !== "object" || b.entity === null || Array.isArray(b.entity))
    bad(entityName, "body must be {entity: {...}}");
  return b.entity as Record<string, unknown>;
}

/** Vocabulary row (L2): code + label_key + sort — the DictEntityBase shape. */
function vVocabBody(raw: unknown, entityName: string, isUpdate: boolean): { entity: Record<string, unknown> } {
  const e = vEntityEnvelope(raw, entityName);
  const allowed = new Set(isUpdate ? ["sort", "label_key", "version"] : ["code", "sort", "label_key"]);
  for (const k of Object.keys(e)) if (!allowed.has(k)) bad(`${entityName}.${k}`, "unknown field");
  const out: Record<string, unknown> = {};
  if (!isUpdate) {
    out.code = vString(e.code, `${entityName}.code`, 50);
    out.label_key = vString(e.label_key, `${entityName}.label_key`, 100);
    out.sort = e.sort === undefined ? 0 : vInt(e.sort, `${entityName}.sort`);
  } else {
    if (e.version === undefined) bad(`${entityName}.version`, "required on update");
    out.version = vInt(e.version, `${entityName}.version`);
    if (e.sort !== undefined) out.sort = vInt(e.sort, `${entityName}.sort`);
    if (e.label_key !== undefined) out.label_key = vString(e.label_key, `${entityName}.label_key`, 100);
  }
  return { entity: out };
}

/** Graph row (L1): code + sort + condition(nullable jsonb) + value(jsonb). */
function vGraphBody(raw: unknown, entityName: string, isUpdate: boolean): { entity: Record<string, unknown> } {
  const e = vEntityEnvelope(raw, entityName);
  const allowed = new Set(
    isUpdate ? ["sort", "condition", "value", "version"] : ["code", "sort", "condition", "value"],
  );
  for (const k of Object.keys(e)) if (!allowed.has(k)) bad(`${entityName}.${k}`, "unknown field");
  const out: Record<string, unknown> = {};
  if (!isUpdate) {
    out.code = vString(e.code, `${entityName}.code`, 50);
    out.sort = e.sort === undefined ? 0 : vInt(e.sort, `${entityName}.sort`);
    out.value = vJsonObject(e.value, `${entityName}.value`);
    out.condition = e.condition === undefined || e.condition === null ? null : vJsonObject(e.condition, `${entityName}.condition`);
  } else {
    if (e.version === undefined) bad(`${entityName}.version`, "required on update");
    out.version = vInt(e.version, `${entityName}.version`);
    if (e.sort !== undefined) out.sort = vInt(e.sort, `${entityName}.sort`);
    if (e.value !== undefined) out.value = vJsonObject(e.value, `${entityName}.value`);
    if (e.condition !== undefined)
      out.condition = e.condition === null ? null : vJsonObject(e.condition, `${entityName}.condition`);
  }
  return { entity: out };
}

// ─── meta — the canonical dict column dictionary ─────────────────────────

const COMPANION_DEFAULT_SORT = { key: "sort", dir: "asc" as const };

function companionColumns(ns: string, entityName: string, kind: "vocab" | "graph"): MetaColumn[] {
  const F = (c: string) => `${ns}.entities.${entityName}.fields.${c}`;
  const raw: Array<Omit<MetaColumn, "sticky">> = [
    { key: "code", label_key: F("code"), type: "text", order: 0, hideable: false, immutable: true },
    ...(kind === "vocab"
      ? [{ key: "label_key", label_key: F("label_key"), type: "text", format: "i18n_key", order: 1 } as Omit<MetaColumn, "sticky">]
      : [
          { key: "condition", label_key: F("condition"), type: "text", format: "json", order: 1 } as Omit<MetaColumn, "sticky">,
          { key: "value", label_key: F("value"), type: "text", format: "json", order: 2 } as Omit<MetaColumn, "sticky">,
        ]),
    { key: "sort", label_key: F("sort"), type: "number", order: 3 },
  ];
  return raw.map((c) => ({ ...c, sticky: c.key === "code" }));
}

function companionMeta(
  ns: string,
  entityName: string,
  cls: EntityClass,
  kind: "vocab" | "graph",
): EntityMeta {
  return withColumnConstraints(
    {
      entity: entityName,
      translation_key: entityName,
      entities_ns: ns,
      uid: "uuid",
      display_field: kind === "vocab" ? "label_key" : "code",
      columns: companionColumns(ns, entityName, kind),
      table: {
        default_view: "table",
        default_sort: COMPANION_DEFAULT_SORT,
        default_page_size: 25,
        page_size_options: [10, 25, 50],
      },
      // Dict pages create rows inline — the record sheet IS the create
      // surface, no census create route (a sheet is never a nav leaf).
      create: { surface: "sheet" },
    },
    cls,
  );
}

// ─── the service — generic DomainService on the synthesized class ────────

class ReasonCompanionService extends DomainService<Record<string, unknown>> {
  constructor(entity: EntityClass & { new (): object }, actor: () => string, meta: EntityMeta) {
    super({ entity, actor, list: { meta, defaultSort: COMPANION_DEFAULT_SORT } });
  }
}

// ─── the decl factory ────────────────────────────────────────────────────

function companionDecl(
  ctx: BuiltinDeclCtx,
  b: ReasonCompanionBinding,
  kind: "vocab" | "graph",
): Record<string, unknown> {
  const ns = ownedNamespace(ctx.schemas?.[0]);
  const entityName = kind === "vocab" ? b.vocab_entity_name : b.graph_entity_name;
  const cls = (kind === "vocab" ? b.vocab_class : b.graph_class) as EntityClass & { new (): object };
  const meta = companionMeta(ns, entityName, cls, kind);
  const READ = `${ns}.${b.owner_entity_name}.reasons.read.all`;
  const WRITE = `${ns}.${b.owner_entity_name}.reasons.write`;
  const vBody = kind === "vocab" ? vVocabBody : vGraphBody;
  return {
    entityName,
    spec: { tag: entityName, label: entityName.replace(/_/g, " ") },
    service: new ReasonCompanionService(cls, ctx.actor, meta),
    meta,
    permissions: {
      meta: [READ],
      list: [READ],
      get: [READ],
      export: [READ],
      audit: [READ],
      create: [WRITE],
      update: [WRITE],
      delete: [WRITE],
      restore: [WRITE],
      bulkDelete: [WRITE],
      bulkRestore: [WRITE],
      bulkUpdate: [WRITE],
    },
    schemas: {
      listQuery: (q: Record<string, unknown>) => {
        const { sortable } = listColumnKeys(meta.columns);
        if (q?.sort_key !== undefined && !sortable.includes(q.sort_key as string)) {
          bad("sort_key", `must be one of [${sortable.join(", ")}]`);
        }
        return q;
      },
      createBody: (b2: unknown) => vBody(b2, entityName, false),
      updateBody: (b2: unknown) => vBody(b2, entityName, true),
      auditQuery: (q: Record<string, unknown>) => {
        const page = Number(q?.page ?? 1);
        const limit = Number(q?.limit ?? 50);
        if (!Number.isInteger(page) || page < 1) bad("page", "must be a positive integer");
        if (!Number.isInteger(limit) || limit < 1 || limit > 50) bad("limit", "must be 1..50");
        return { page, limit };
      },
    },
  };
}

/** Emit the companion decls for every recorded `@ReasonOf` binding whose
 *  owning entity lives inside the module's declared schemas. */
export function reasonCompanionEntityDecls(ctx: BuiltinDeclCtx): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const b of reasonCompanionBindings()) {

    out.push(companionDecl(ctx, b, "graph"), companionDecl(ctx, b, "vocab"));
  }
  return out;
}
