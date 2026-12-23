/**
 * FLE M1 live-proof helper — emits the REAL signed patch for a fixture
 * registry carrying `@FieldSecured` through the actual schema-diff
 * machinery (never a hand-written facsimile). Invoked by the workspace
 * end-user harness `fle-m1-live-pg.test.mjs`; prints the patch SQL on
 * stdout. The fixture entities live in the throwaway `fle_m1_fixture`
 * schema the harness creates and drops on the real dev postgres.
 */
import "reflect-metadata";
import {
  Column,
  Entity,
  FieldSecured,
  Key,
  buildEntitySnapshot,
  buildSqlPatchFromMetaDiff,
  type SchemaMetaDiffV2,
  type UUID,
} from "../../src/index.js";

@Entity("fle_m1_contacts", "fle_m1_fixture")
class FleM1ContactEntity {
  @Key()
  uuid!: UUID;

  @Column({ pgType: "text", nullable: false })
  label!: string;

  @FieldSecured()
  @Column({ pgType: "text", nullable: true })
  value?: string;
}

const snap = buildEntitySnapshot([FleM1ContactEntity as never]);
const diff: SchemaMetaDiffV2 = {
  version: 2,
  generatedAt: new Date().toISOString(),
  onlyInEntityTables: Object.keys(snap.tables),
  onlyInDatabaseTables: [],
  tables: {},
} as SchemaMetaDiffV2;
process.stdout.write(buildSqlPatchFromMetaDiff(snap, diff));
