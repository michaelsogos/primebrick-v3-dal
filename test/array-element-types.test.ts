import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import pg, { Pool } from "pg";
import { Decimal, dec } from "@primebrick/core/decimal";
import {
  Repository,
  getEntityPersistenceMeta,
  hydrateEntityDateFieldsFromJson,
  type UUID,
} from "../src/index.js";
import { REPO_INTERNAL } from "../src/repository/repository.js";
import { ensureTypeParsers, _resetTypeParserGuard } from "../src/dal/type-parsers.js";
import { ArrayElementTypesEntity } from "./entities/array-element-types-entity.js";

const BIG = 9007199254740993123n;
const REF_A = "11111111-1111-7111-8111-111111111111" as UUID;
const REF_B = "22222222-2222-7222-8222-222222222222" as UUID;

function rowValues(overrides: Record<string, unknown> = {}) {
  return {
    ids: [BIG, 2n],
    hist: [dec("1.10"), dec("900719925474099312345.123")],
    tags: ["alpha", "beta"],
    scores: [1, 2],
    weights: [1.5, 2.25],
    flags: [true, false],
    refs: [REF_A, REF_B],
    ...overrides,
  };
}

describe("array element types — live PostgreSQL roundtrip", () => {
  let pool: Pool;
  let repo: Repository;

  beforeAll(async () => {
    _resetTypeParserGuard();
    ensureTypeParsers();
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set");
    pool = new Pool({ connectionString: url, max: 2 });
    repo = new Repository(pool, REPO_INTERNAL);
    await pool.query(`
      CREATE TABLE IF NOT EXISTS dal_test_array_elements (
        id      bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        uuid    uuid NOT NULL DEFAULT uuidv7(),
        ids     bigint[] NOT NULL,
        hist    numeric[] NOT NULL,
        tags    text[] NOT NULL,
        scores  integer[] NOT NULL,
        weights double precision[] NOT NULL,
        flags   boolean[] NOT NULL,
        refs    uuid[] NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS dal_test_array_elements_uuid_idx
        ON dal_test_array_elements (uuid);
    `);
  });

  beforeEach(async () => {
    await pool.query("TRUNCATE dal_test_array_elements");
  });

  afterAll(async () => {
    await pool.end();
  });

  it("int8[] roundtrip preserves bigint elements beyond 2^53", async () => {
    const added = await repo.add(ArrayElementTypesEntity, rowValues() as any, { actor: "array-test" });
    expect(typeof added.ids[0]).toBe("bigint");
    expect(added.ids).toEqual([BIG, 2n]);

    const found = await repo.findByUUID(ArrayElementTypesEntity, added.uuid);
    expect(found!.ids).toEqual([BIG, 2n]);
    expect(found!.ids.every((v) => typeof v === "bigint")).toBe(true);
  });

  it("numeric[] entity roundtrip hydrates Decimal elements with scale preserved", async () => {
    const added = await repo.add(ArrayElementTypesEntity, rowValues() as any, { actor: "array-test" });
    const found = await repo.findByUUID(ArrayElementTypesEntity, added.uuid);

    expect(found!.hist).toHaveLength(2);
    expect(found!.hist[0]).toBeInstanceOf(Decimal);
    expect(found!.hist[0].toString()).toBe("1.10");
    expect(found!.hist[1]).toBeInstanceOf(Decimal);
    expect(found!.hist[1].toString()).toBe("900719925474099312345.123");
  });

  it("ad-hoc numeric[] queries return lossless string elements", async () => {
    const { rows } = await pool.query(
      `SELECT ARRAY['1.10'::numeric, '900719925474099312345.123'::numeric] AS hist`,
    );
    expect(rows[0].hist).toEqual(["1.10", "900719925474099312345.123"]);
  });

  it("NULL array elements survive the roundtrip", async () => {
    const added = await repo.add(
      ArrayElementTypesEntity,
      rowValues({ ids: [BIG, null], hist: [dec("1.10"), null] }) as any,
      { actor: "array-test" },
    );
    const found = await repo.findByUUID(ArrayElementTypesEntity, added.uuid);
    expect(found!.ids[1]).toBeNull();
    expect(found!.hist[1]).toBeNull();
  });

  it("Decimal[] write parameters reach PostgreSQL as numeric text, never object debris", async () => {
    const added = await repo.add(ArrayElementTypesEntity, rowValues() as any, { actor: "array-test" });
    const { rows } = await pool.query(
      `SELECT hist[1]::text AS first, hist[2]::text AS second
       FROM dal_test_array_elements WHERE uuid = $1`,
      [added.uuid],
    );
    expect(rows[0]).toEqual({ first: "1.10", second: "900719925474099312345.123" });
  });

  it("JSON/deferred-path hydration revives array elements element-wise", () => {
    const instance = Object.assign(new ArrayElementTypesEntity(), {
      ids: [String(BIG), 2],
      hist: ["1.10d", "900719925474099312345.123d"],
    });
    hydrateEntityDateFieldsFromJson(instance, getEntityPersistenceMeta(ArrayElementTypesEntity));
    expect(instance.ids).toEqual([BIG, 2n]);
    expect(instance.hist[0]).toBeInstanceOf(Decimal);
    expect(instance.hist[0].toString()).toBe("1.10");
    expect(instance.hist[1].toString()).toBe("900719925474099312345.123");
  });

  it("text[]/int4[]/float8[]/bool[]/uuid[] regression behavior stays unchanged", async () => {
    const added = await repo.add(ArrayElementTypesEntity, rowValues() as any, { actor: "array-test" });
    const found = await repo.findByUUID(ArrayElementTypesEntity, added.uuid);
    expect(found!.tags).toEqual(["alpha", "beta"]);
    expect(found!.scores).toEqual([1, 2]);
    expect(found!.weights).toEqual([1.5, 2.25]);
    expect(found!.flags).toEqual([true, false]);
    expect(found!.refs).toEqual([REF_A, REF_B]);
    expect(found!.scores.every((v) => typeof v === "number")).toBe(true);
    expect(found!.flags.every((v) => typeof v === "boolean")).toBe(true);
  });
});
