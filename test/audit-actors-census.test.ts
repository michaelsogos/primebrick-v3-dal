import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { Entity, Column, Unique, AuditableField, AuditableFieldType, DeletableField, DeletableFieldType } from "../src/meta/entity-decorators.js";
import { Dal } from "../src/dal/dal.js";
import { getTestPool, closeTestPool } from "./helpers/setup.js";

/**
 * audit-actors census — the END-USER contract behind the combo vocabulary
 * (combo-api-pagination-plan.md, tasks 1+2):
 *
 * 1. ORDERING GROUPS — resolved display_name actors first (A-Z), then
 *    unresolved non-uuid fictitious writers (A-Z), then unresolved uuids:
 *    real people are never buried under dead-actor noise.
 * 2. PAGINATION — page/page_size/total envelope, server-side: the combo
 *    never drags the whole census out (GET ALL is banned by construction).
 * 3. SEARCH — the search term filters server-side on the resolved label
 *    AND the raw actor value; total reflects the filtered set.
 */

@Entity("dal_test_census", "public")
class CensusTestEntity {
  @Unique()
  @Column({ pgType: "uuid" })
  uuid!: string;

  note!: string;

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

// Group 1 — resolved through user_profiles
const ALICE = "01111111-1111-4111-8111-111111111111";
const BOB = "02222222-2222-4222-8222-222222222222";
// Group 3 — unresolved uuids (no profile row)
const DEAD1 = "03333333-3333-4333-8333-333333333333";
const DEAD2 = "04444444-4444-4444-8444-444444444444";

let dal: Dal;
let svc: { auditActors?: (q?: { page?: number; page_size?: number; search?: string }) => Promise<{ items: { value: string; label: string }[]; page: number; page_size: number; total: bigint }> };

beforeAll(async () => {
  dal = new Dal({
    connectionString: process.env.DATABASE_URL!,
    schemas: ["public"],
    max: 5,
    statementTimeoutMs: 30000,
    applicationName: "dal-test-census",
  });
  const pool = getTestPool();
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.dal_test_census (
      uuid uuid PRIMARY KEY,
      note text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      created_by text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now(),
      updated_by text NOT NULL,
      version bigint NOT NULL DEFAULT 1,
      deleted_at timestamptz,
      deleted_by text
    )
  `);
  await pool.query(`TRUNCATE public.dal_test_census`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS public.user_profiles (
      uuid uuid PRIMARY KEY,
      display_name text NOT NULL
    )
  `);
  await pool.query(
    `INSERT INTO public.user_profiles (uuid, idp_code, display_name) VALUES ($1, 'daltest', 'Alice Alpha'), ($2, 'daltest', 'Bob Beta')
     ON CONFLICT (uuid) DO UPDATE SET display_name = EXCLUDED.display_name`,
    [ALICE, BOB],
  );
  const rows: [string, string, string][] = [
    [ALICE, ALICE, "r1"],
    [BOB, BOB, "r2"],
    ["migration-seed", ALICE, "r3"],
    ["system:job", BOB, "r4"],
    [DEAD1, ALICE, "r5"],
    [DEAD2, BOB, "r6"],
  ];
  for (const [cb, ub, note] of rows) {
    await pool.query(
      `INSERT INTO public.dal_test_census (uuid, note, created_by, updated_by) VALUES (gen_random_uuid(), $3, $1, $2)`,
      [cb, ub, note],
    );
  }
  svc = dal.entityService({
    entity: CensusTestEntity as never,
    actor: () => "test",
    list: {
      meta: {
        columns: [
          { key: "note", label_key: "x", type: "text" },
          { key: "created_by", label_key: "x", type: "text" },
          { key: "updated_by", label_key: "x", type: "text" },
        ],
      } as never,
    },
  }) as never;
});

afterAll(async () => {
  const pool = getTestPool();
  await pool.query(`DROP TABLE IF EXISTS public.dal_test_census`);
  await pool.query(`DELETE FROM public.user_profiles WHERE uuid IN ($1, $2)`, [ALICE, BOB]);
  await dal.close();
  await closeTestPool();
});

describe("audit-actors census — ordering groups", () => {
  it("resolved actors first A-Z, then fictitious non-uuid, then unresolved uuids", async () => {
    const res = await svc.auditActors!({ page: 1, page_size: 100 });
    const labels = res.items.map((i) => i.label);
    expect(labels[0]).toBe("Alice Alpha");
    expect(labels[1]).toBe("Bob Beta");
    expect(labels[2]).toBe("migration-seed");
    expect(labels[3]).toBe("system:job");
    expect(labels[4]).toBe(DEAD1);
    expect(labels[5]).toBe(DEAD2);
  });
});

describe("audit-actors census — pagination", () => {
  it("page 1 carries the envelope: items + page + page_size + total", async () => {
    const res = await svc.auditActors!({ page: 1, page_size: 4 });
    expect(res.page).toBe(1);
    expect(res.page_size).toBe(4);
    expect(Number(res.total)).toBe(6);
    expect(res.items).toHaveLength(4);
  });

  it("page 2 is disjoint and completes the census", async () => {
    const p1 = await svc.auditActors!({ page: 1, page_size: 4 });
    const p2 = await svc.auditActors!({ page: 2, page_size: 4 });
    expect(p2.items).toHaveLength(2);
    const v1 = new Set(p1.items.map((i) => i.value));
    for (const item of p2.items) expect(v1.has(item.value)).toBe(false);
  });
});

describe("audit-actors census — server-side search", () => {
  it("matches the resolved label, not only the raw value", async () => {
    const res = await svc.auditActors!({ page: 1, page_size: 100, search: "alice" });
    expect(res.items).toHaveLength(1);
    expect(res.items[0].label).toBe("Alice Alpha");
    expect(Number(res.total)).toBe(1);
  });

  it("matches raw actor values (fictitious writers stay findable)", async () => {
    const res = await svc.auditActors!({ page: 1, page_size: 100, search: "migration" });
    expect(res.items).toHaveLength(1);
    expect(res.items[0].value).toBe("migration-seed");
  });
});

describe("audit-actors census — page_size ceiling (ARCH: max 250 by construction)", () => {
  it("page_size 251 is REJECTED fail-closed with ERR13 — never silently clamped", async () => {
    await expect(svc.auditActors!({ page: 1, page_size: 251 })).rejects.toMatchObject({
      code: "ERR13",
    });
  });

  it("page_size 250 — the exact ceiling — passes", async () => {
    const res = await svc.auditActors!({ page: 1, page_size: 250 });
    expect(res.items.length).toBeGreaterThan(0);
    expect(Number(res.page_size)).toBe(250);
  });
});
