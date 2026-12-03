import "reflect-metadata";

import {
  Entity,
  Column,
  Key,
  AuditTrailEntity,
} from "../meta/entity-decorators.js";

/**
 * AuditLogEntity — generic audit trail entity.
 *
 * Maps to any audit table (customers_audit, organizations_audit, user_profiles_audit, etc.)
 * via the `tableName` override option on finders/writers.
 *
 * All audit tables share the same column structure:
 *   uuid        uuid    (row PK — uuidv7() DEFAULT, DDL PK is (uuid, changed_at))
 *   entity_id   bigint (the audited entity's legacy surrogate ID — nullable;
 *                 present only on pre-migration `*_audit` tables; dropped as
 *                 entities migrate to uuid PKs)
 *   entity_uuid uuid    (the audited entity's UUID)
 *   action      text    (INSERT, UPDATE, SOFT_DELETE, HARD_DELETE, RESTORE)
 *   changed_at  timestamptz
 *   changed_by  text    (actor UUID or "system")
 *   version     integer
 *   delta       jsonb   (field-level old/new diff)
 *
 * The surrogate bigint `id` was eradicated — audit rows carry the same
 * uuid-PK doctrine as every other table (the composite DDL PK includes the
 * RANGE partition column `changed_at`, per the partitioned-PK rule).
 *
 * This entity has NO @AuditableField decorators → add() does not stamp audit fields.
 * This entity has NO @AuditTrail() → add() does not write audit-of-audit.
 * The `uuid` column has a DB DEFAULT → add() omits it, DB generates.
 *
 * Usage:
 *   repo.add(AuditLogEntity, { entity_uuid, action, ... }, { tableName: "customers_audit" })
 *   repo.findByPage(AuditLogEntity, projections, { tableName: "organizations_audit", filters, ... })
 */
@Entity("audit_log")
@AuditTrailEntity({ changedByColumn: "changed_by" })
export class AuditLogEntity {
  @Key({ generated: "manual", defaultSql: "uuidv7()" })
  @Column({ pgType: "uuid" })
  uuid!: string;

  @Column({ pgType: "bigint", nullable: true })
  entity_id?: bigint | null;

  @Column({ pgType: "uuid" })
  entity_uuid!: string;

  @Column({ pgType: "text" })
  action!: string;

  @Column({ pgType: "timestamptz" })
  changed_at!: Date;

  @Column({ pgType: "text" })
  changed_by!: string;

  /** Frozen write-time snapshot of the actor's display name — the
   *  privacy-compliant attribution design: erasing a profile removes the
   *  person, never their operational signature (CGUE C-484/24 + art.
   *  17(3)(b)(e) GDPR — legal obligation/legal claims yield). NULL on
   *  legacy rows and orphan actors — the read path falls back to the
   *  live join / raw value there. */
  @Column({ pgType: "text", nullable: true })
  changed_by_name?: string | null;

  @Column({ pgType: "integer" })
  version!: number;

  @Column({ pgType: "jsonb", nullable: true })
  delta?: Record<string, { old: unknown; new: unknown }>;
}
