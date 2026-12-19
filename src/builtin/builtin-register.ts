/**
 * builtin-register — publishes this package's built-in entity decl
 * factories on the cross-package `globalThis` seam at MODULE LOAD.
 *
 * Why globalThis: `makeServiceRoutes` (sdk) merges built-in decls at
 * import time — before `initDal` runs — and the dependency direction
 * forbids either side importing the other (`sdk ⇢̸ dal`, `dal ⇢̸ sdk`).
 * The only shared token is the `Symbol.for` registry key. Registration
 * is by-factory-id so `bun --hot`/tsx reloads REPLACE, never stack —
 * same contract as the sdk lifecycle process-registry.
 *
 * Factories are invoked at mount time by the consumer (`makeServiceRoutes`)
 * with an sdk-owned context (`{ actor }`) — auth primitives never cross
 * the boundary either.
 */

import { builtinSequenceEntityDecl, builtinSequenceNav, builtinSequenceRpc, type BuiltinDeclCtx } from "./sequence-decl.js";
import { reasonCompanionEntityDecls } from "./reason-companions-decl.js";

export const BUILTIN_DECL_REGISTRY_KEY = Symbol.for("primebrick.builtin-entity-decl-factories");

export interface BuiltinDeclFactory {
  id: string;
  make: (ctx: BuiltinDeclCtx) => Record<string, unknown>[];
  /** RPC route contribution — the builtin's governed action surface
   *  (e.g. `sequence-set`). Emitted under the same owned-namespace rules
   *  as `make`: permissions/i18n keys derive inside the factory, the SDK
   *  merges these into makeServiceRoutes' `rpc` input verbatim. */
  rpc?: (ctx: BuiltinDeclCtx) => Record<string, unknown>[];
  /** Nav contribution — the core-owned RELATIVE placement shape
   *  (`group_path` inside the owner module's recursive tree, never a
   *  legacy sibling_id). The SDK resolves prefix/href and merges it into
   *  the derived tree at mount; groups are materialized deterministically
   *  when the module declares none. */
  nav?: (ctx: BuiltinDeclCtx) => BuiltinNavContribution;
}

/** The contribution crossing the seam is the core-owned serializable
 *  contract — re-exported here so factory authors reference one shape.
 *  (2026-12 contract wave: the local sibling-shaped interface is retired,
 *  convergence not patching.) */
import type { ModuleNavContribution } from "@primebrick/core";
export type BuiltinNavContribution = ModuleNavContribution;

type RegistryMap = Map<string, BuiltinDeclFactory>;

export function registerBuiltinEntityDeclFactory(factory: BuiltinDeclFactory): void {
  const g = globalThis as Record<symbol, RegistryMap | undefined>;
  (g[BUILTIN_DECL_REGISTRY_KEY] ??= new Map()).set(factory.id, factory);
}

// Side effect — importing @primebrick/dal-pg makes its builtin entities
// mountable by construction. No module code required.
registerBuiltinEntityDeclFactory({
  id: "dal.sequences",
  make: (ctx) => [builtinSequenceEntityDecl(ctx)],
  rpc: (ctx) => builtinSequenceRpc(ctx),
  nav: (ctx) => builtinSequenceNav(ctx),
});

// `@ReasonOf` companions — the L1 graph + L2 vocabulary dict pages mount by
// construction for every binding the service's entity registry recorded.
// No nav/rpc contribution: dict leaves derive inside `deriveEntityNav`
// from the `dict` facet alone (DictEntityBase carries `@Dict`).
registerBuiltinEntityDeclFactory({
  id: "dal.reason-companions",
  make: (ctx) => reasonCompanionEntityDecls(ctx),
});
