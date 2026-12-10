import "reflect-metadata";

import { Entity, Column, Key, Unique, type UUID } from "../../src/index.js";
import type { Decimal } from "@primebrick/core/decimal";

/** Array element-type fixture — runtime-visible pgType declarations are
 *  mandatory because TS annotations are erased at transpile. */
@Entity("dal_test_array_elements")
export class ArrayElementTypesEntity {
  @Key()
  id!: bigint;

  @Unique()
  uuid!: UUID;

  @Column({ pgType: "bigint[]" })
  ids!: bigint[];

  @Column({ pgType: "numeric[]" })
  hist!: Decimal[];

  @Column({ pgType: "text[]" })
  tags!: string[];

  @Column({ pgType: "integer[]" })
  scores!: number[];

  @Column({ pgType: "double precision[]" })
  weights!: number[];

  @Column({ pgType: "boolean[]" })
  flags!: boolean[];

  @Column({ pgType: "uuid[]" })
  refs!: UUID[];
}
