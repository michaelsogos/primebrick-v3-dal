import "reflect-metadata";

import { Column, Entity, Key } from "../meta/entity-decorators.js";

/**
 * `MachineProfileRefEntity` — read-only projection of the platform machine
 * registry table `public.machine_profiles` (R3 iam-lane: the twin of
 * `user_profiles` for pre-registered external machines), owned by the DAL
 * so the auditable display-name resolution covers the `machine:<uuid>`
 * actor grammar: every auditable read resolves machine writers to the
 * machine's `name` exactly like user writers resolve to `display_name`.
 *
 * `public` is a cross-app platform domain (like `custom`), not a module
 * domain: `machine_profiles` is exempted from the schema-domain check via
 * the built-in `PLATFORM_SHARED_TABLES` set in `schema-domain.ts` — the
 * same contract `UserProfileRefEntity` and `ServiceRegistryRefEntity` enjoy.
 *
 * This is NOT the full `MachineProfileEntity`: the full entity — typed
 * credentials, provisioning orchestration, admin routes — stays owned by
 * the backend (lancelot auth module). Only the two columns an identity
 * resolution needs are projected here.
 *
 * NO bigint `id` column is declared: `public.machine_profiles` is post
 * uuid_pk_swap (pkey on uuid) — the ghost-id bug of UserProfileRefEntity
 * (DECISIONS 2026-12-23) is deliberately NOT replicated.
 */
@Entity("machine_profiles", "public")
export class MachineProfileRefEntity {
  @Key()
  @Column({ pgType: "uuid" })
  uuid!: string;

  @Column({ length: 100, nullable: false })
  name!: string;
}
