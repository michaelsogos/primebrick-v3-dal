import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { Pool } from "pg";
import { Repository, ValidationError } from "../src/index.js";
import { REPO_INTERNAL } from "../src/repository/repository.js";
import { WriteOnceTestEntity } from "./entities/write-once-test-entity.js";
import {
  getTestPool,
  closeTestPool,
  setupTestSchema,
  truncateTestTables,
} from "./helpers/setup.js";

/**
 * Write-once freeze — the until-set lifecycle enforced at the repository
 * write path, where the pre-write row state exists (plan
 * arch-ianaof-write-once-datetime-widget, task 9). Absolute: once a
 * write-once column holds a value ANY write touching it is rejected —
 * same-value rewrite and clearing included, no correction path.
 */
describe("Repository — write-once freeze (update)", () => {
  let pool: Pool;
  let repo: Repository;

  beforeAll(async () => {
    pool = getTestPool();
    await setupTestSchema();
    repo = new Repository(pool, REPO_INTERNAL);
  });

  afterAll(async () => {
    await closeTestPool();
  });

  beforeEach(async () => {
    await truncateTestTables();
  });

  const seed = async (withPair: boolean) =>
    repo.add(
      WriteOnceTestEntity,
      {
        label: "seed",
        ...(withPair
          ? { onboarding_at: new Date("2026-03-15T09:30:00.000Z"), onboarding_time_zone: "Europe/Rome" }
          : {}),
      },
      { actor: "test-user" },
    );

  it("the first write lands — create carrying the pair is legitimate", async () => {
    const row = await seed(true);
    expect(row.onboarding_time_zone).toBe("Europe/Rome");
  });

  it("the first write via UPDATE on an empty column is legitimate (null/null is unset)", async () => {
    const row = await seed(false);
    const updated = await repo.update(
      WriteOnceTestEntity,
      {
        uuid: row.uuid,
        version: row.version,
        onboarding_at: new Date("2026-03-15T09:30:00.000Z"),
        onboarding_time_zone: "Europe/Rome",
      },
      { actor: "test-user", matchBy: "uuid" },
    );
    expect(updated.onboarding_time_zone).toBe("Europe/Rome");
  });

  it("same-value rewrite of a frozen column is rejected — the strictest case", async () => {
    const row = await seed(true);
    await expect(
      repo.update(
        WriteOnceTestEntity,
        {
          uuid: row.uuid,
          version: row.version,
          onboarding_at: new Date("2026-03-15T09:30:00.000Z"),
          onboarding_time_zone: "Europe/Rome",
        },
        { actor: "test-user", matchBy: "uuid" },
      ),
    ).rejects.toThrow(ValidationError);
  });

  it("different-value rewrite of a frozen column is rejected", async () => {
    const row = await seed(true);
    await expect(
      repo.update(
        WriteOnceTestEntity,
        { uuid: row.uuid, version: row.version, onboarding_time_zone: "UTC" },
        { actor: "test-user", matchBy: "uuid" },
      ),
    ).rejects.toThrow(/write-once/);
  });

  it("clearing a frozen column (explicit null) is rejected — a write is a write", async () => {
    const row = await seed(true);
    await expect(
      repo.update(
        WriteOnceTestEntity,
        { uuid: row.uuid, version: row.version, onboarding_at: null },
        { actor: "test-user", matchBy: "uuid" },
      ),
    ).rejects.toThrow(/write-once/);
  });

  it("writing null to an UNSET write-once column is a no-op, never a violation", async () => {
    const row = await seed(false);
    const updated = await repo.update(
      WriteOnceTestEntity,
      { uuid: row.uuid, version: row.version, onboarding_at: null },
      { actor: "test-user", matchBy: "uuid" },
    );
    expect(updated.onboarding_at).toBeNull();
  });

  it("the freeze is per-column, never per-row — other fields stay writable on a frozen row", async () => {
    const row = await seed(true);
    const updated = await repo.update(
      WriteOnceTestEntity,
      { uuid: row.uuid, version: row.version, label: "renamed" },
      { actor: "test-user", matchBy: "uuid" },
    );
    expect(updated.label).toBe("renamed");
    // and the frozen pair never moved
    const check = await pool.query("SELECT onboarding_time_zone FROM dal_test_write_once WHERE uuid = $1", [row.uuid]);
    expect(check.rows[0].onboarding_time_zone).toBe("Europe/Rome");
  });

  it("the freeze holds without an audit port — enforcement never piggybacks audit wiring", async () => {
    const row = await seed(true);
    await expect(
      repo.update(
        WriteOnceTestEntity,
        { uuid: row.uuid, version: row.version, onboarding_time_zone: "UTC" },
        { actor: "test-user", matchBy: "uuid" },
      ),
    ).rejects.toThrow(ValidationError);
  });
});

/**
 * Bulk freeze — the uniform `set` is ONE logical write on every row, so
 * the batch is all-or-nothing: even ONE already-set slot rejects
 * everything before any write (ERR12), never a silent partial. Same
 * in-transaction pg_raise guard shape as the version/ambiguity guards.
 */
describe("Repository — write-once freeze (updateMany, all-or-nothing)", () => {
  let pool: Pool;
  let repo: Repository;

  beforeAll(async () => {
    pool = getTestPool();
    await setupTestSchema();
    repo = new Repository(pool, REPO_INTERNAL);
  });

  afterAll(async () => {
    await closeTestPool();
  });

  beforeEach(async () => {
    await truncateTestTables();
  });

  const seed = async (label: string, withPair: boolean) =>
    repo.add(
      WriteOnceTestEntity,
      {
        label,
        ...(withPair
          ? { onboarding_at: new Date("2026-03-15T09:30:00.000Z"), onboarding_time_zone: "Europe/Rome" }
          : {}),
      },
      { actor: "test-user" },
    );

  const pairInDb = async (uuid: string) => {
    const r = await pool.query("SELECT onboarding_at, onboarding_time_zone FROM dal_test_write_once WHERE uuid = $1", [uuid]);
    return { at: r.rows[0]?.onboarding_at ?? null, tz: r.rows[0]?.onboarding_time_zone ?? null };
  };

  it("a batch mixing a frozen slot with an empty one is REJECTED WHOLE — nothing leaks anywhere", async () => {
    const frozen = await seed("frozen", true);
    const empty = await seed("empty", false);
    const attempt = repo.updateMany(
      WriteOnceTestEntity,
      [
        { uuid: frozen.uuid, version: frozen.version, onboarding_at: new Date("2026-06-01T10:00:00.000Z"), onboarding_time_zone: "UTC" },
        { uuid: empty.uuid, version: empty.version, onboarding_at: new Date("2026-06-01T10:00:00.000Z"), onboarding_time_zone: "UTC" },
      ],
      { actor: "test-user", matchBy: "uuid" },
    );
    await expect(attempt).rejects.toMatchObject({ code: "ERR12" });

    // all-or-nothing DB truth: the empty row must STILL be empty — a
    // partial application would be silent drift between rows.
    expect(await pairInDb(empty.uuid), "the rejected batch leaked onto the empty row").toEqual({ at: null, tz: null });
    const frozenAfter = await pairInDb(frozen.uuid);
    expect(frozenAfter.tz, "the frozen slot never moved").toBe("Europe/Rome");
  });

  it("same-value rewrite via bulk is rejected — a write is a write, even byte-identical", async () => {
    const frozen = await seed("frozen", true);
    await expect(
      repo.updateMany(
        WriteOnceTestEntity,
        [
          { uuid: frozen.uuid, version: frozen.version, onboarding_at: new Date("2026-03-15T09:30:00.000Z"), onboarding_time_zone: "Europe/Rome" },
        ],
        { actor: "test-user", matchBy: "uuid" },
      ),
    ).rejects.toMatchObject({ code: "ERR12" });
  });

  it("bulk FIRST WRITE on empty slots is legitimate — until-set, not never-write", async () => {
    const empty1 = await seed("empty1", false);
    const empty2 = await seed("empty2", false);
    const result = await repo.updateMany(
      WriteOnceTestEntity,
      [
        { uuid: empty1.uuid, version: empty1.version, onboarding_at: new Date("2026-06-01T10:00:00.000Z"), onboarding_time_zone: "UTC" },
        { uuid: empty2.uuid, version: empty2.version, onboarding_at: new Date("2026-06-01T10:00:00.000Z"), onboarding_time_zone: "UTC" },
      ],
      { actor: "test-user", matchBy: "uuid" },
    );
    expect(result.affected).toBe(2);
    expect((await pairInDb(empty1.uuid)).tz).toBe("UTC");
    expect((await pairInDb(empty2.uuid)).tz).toBe("UTC");
  });

  it("a bulk set not touching write-once columns never pays the freeze scan — rows stay writable", async () => {
    const frozen = await seed("frozen", true);
    const result = await repo.updateMany(
      WriteOnceTestEntity,
      [{ uuid: frozen.uuid, version: frozen.version, label: "bulk-renamed" }],
      { actor: "test-user", matchBy: "uuid" },
    );
    expect(result.affected).toBe(1);
    expect((await pairInDb(frozen.uuid)).tz).toBe("Europe/Rome");
  });
});
