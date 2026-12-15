import "reflect-metadata";

import {
  Entity,
  Column,
  Key,
  Unique,
  AuditableField,
  DeletableField,
  IanaOf,
  AuditableFieldType,
  DeletableFieldType,
  type UUID,
} from "../../src/index.js";

/**
 * Write-once test entity — mirrors the CRM onboarding pair contract:
 * `onboarding_at` + `onboarding_time_zone` are writeMode:"once" (settable
 * while empty, frozen once set), the zone binds the instant via `@IanaOf`.
 * Used by the repository write-once freeze tests.
 */
@Entity("dal_test_write_once")
export class WriteOnceTestEntity {
  @Key()
  id!: bigint;

  @Unique()
  uuid!: UUID;

  @Column({ pgType: "varchar", length: 255, nullable: true })
  label?: string;

  @Column({ nullable: true, jsType: "instant", writeMode: "once" })
  onboarding_at?: Date;

  @IanaOf("onboarding_at")
  @Column({ pgType: "varchar", length: 100, nullable: true, writeMode: "once" })
  onboarding_time_zone?: string;

  @AuditableField(AuditableFieldType.CREATED_AT)
  created_at!: Date;

  @AuditableField(AuditableFieldType.CREATED_BY)
  created_by!: string;

  @AuditableField(AuditableFieldType.UPDATED_AT)
  updated_at!: Date;

  @AuditableField(AuditableFieldType.UPDATED_BY)
  updated_by!: string;

  @AuditableField(AuditableFieldType.VERSION)
  version!: bigint;

  @DeletableField(DeletableFieldType.DELETED_AT)
  deleted_at?: Date;

  @DeletableField(DeletableFieldType.DELETED_BY)
  deleted_by?: string;
}
