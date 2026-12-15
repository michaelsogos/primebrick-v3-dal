import "reflect-metadata";

import {
  Entity,
  Column,
  Key,
  Unique,
  AuditableField,
  DeletableField,
  CloneField,
  AuditTrail,
  AuditableFieldType,
  DeletableFieldType,
  FieldSecured,
  type UUID,
} from "../../src/index.js";

/**
 * FLE write-path fixture entity — two born-secured columns riding the same
 * audit/deletable/clone skeleton as SimpleTestEntity so every write-path
 * test can exercise the split/seal/ext physics against real PG.
 */
@Entity("dal_test_fle")
@AuditTrail()
export class FleTestEntity {
  @Key()
  id!: bigint;

  @Unique()
  uuid!: UUID;

  @Column({ pgType: "varchar", length: 255 })
  name!: string;

  /** Born-secured — never lives in the base table. */
  @FieldSecured({ tier: "encrypted+hot" })
  @Column({ pgType: "text", nullable: true })
  secret_email?: string;

  @FieldSecured()
  @Column({ pgType: "text", nullable: true })
  secret_note?: string;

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
  deleted_at?: Date | null;

  @DeletableField(DeletableFieldType.DELETED_BY)
  deleted_by?: string | null;

  @CloneField()
  cloned_from?: UUID | null;
}
