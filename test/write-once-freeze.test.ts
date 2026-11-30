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
