import "reflect-metadata";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Entity, AuditTrail } from "../src/index.js";
import { runPartitionMaintenance } from "../src/dal/partition-maintenance.js";
import { getTestPool, closeTestPool } from "./helpers/setup.js";

/**
 * runPartitionMaintenance — audit-table fallback contract.
 *
 * Every `{entity}_audit` table is a retention surface: partman-registered
 * parents drop whole partitions, but an audit table that exists WITHOUT a
 * part_config row (e.g. user_profiles_audit predating the partition
 * convention, or an audit table on a plain table) still gets retention —
 * as a row-level sweep on `changed_at` at the declared audit retention.
 * The sweep path never depends on physical partitioning.
 *
 *   pm_sweep_target has @AuditTrail but NO partman registration → the
 *   executor must route it to `sweeps`, not `parents`.
 */
@Entity("pm_sweep_target", "public")
@AuditTrail()
class PmSweepTargetEntity {
  declare uuid: string;
  declare entity_id: number | null;
}

describe("runPartitionMaintenance — unregistered audit table → row sweep", () => {
  const pool = () => getTestPool();

  beforeAll(async () => {
    await pool().query(`
      CREATE TABLE IF NOT EXISTS pm_sweep_target_audit (
        uuid        uuid NOT NULL DEFAULT uuidv7() PRIMARY KEY,
        entity_id   bigint,
        entity_uuid uuid NOT NULL,
        action      text NOT NULL,
        changed_at  timestamptz NOT NULL DEFAULT now(),
        changed_by  text NOT NULL DEFAULT '',
        version     integer NOT NULL DEFAULT 1,
        delta       jsonb
      );
      TRUNCATE TABLE pm_sweep_target_audit;
      INSERT INTO pm_sweep_target_audit (entity_uuid, action, changed_at, changed_by, version, delta)
      VALUES
        (uuidv7(), 'UPDATE', now() - interval '2 years', 'test', 1, '{}'),
        (uuidv7(), 'UPDATE', now() - interval '1 day',   'test', 2, '{}');
    `);
    // Safety: a stale part_config row for a test table must never exist —
    // but the test database may not carry pg_partman at all (42P01-safe).
    await pool().query(`
      DO $$
      BEGIN
        IF to_regclass('partman.part_config') IS NOT NULL THEN
          DELETE FROM partman.part_config WHERE parent_table = 'public.pm_sweep_target_audit';
        END IF;
      END $$;
    `);
  });

  afterAll(async () => {
    await pool().query(`DROP TABLE IF EXISTS pm_sweep_target_audit`);
    await closeTestPool();
  });

  it("non-registered audit table sweeps rows older than the 12-month default", async () => {
    const client = await pool().connect();
    try {
      const report = await runPartitionMaintenance(client, [PmSweepTargetEntity]);
      const sweep = report.sweeps.find((s) => s.table.includes("pm_sweep_target_audit"));
      expect(sweep).toBeDefined();
      expect(sweep!.column).toBe("changed_at");
      expect(sweep!.retention).toBe("12 months");
      expect(sweep!.rows_deleted).toBe(1);
      expect(
        report.parents.find((p) => p.table.includes("pm_sweep_target_audit")),
      ).toBeUndefined();
      const remaining = await pool().query(`SELECT count(*)::int AS c FROM pm_sweep_target_audit`);
      expect(remaining.rows[0]!.c).toBe(1);
    } finally {
      client.release();
    }
  });
});


// ── deployer-policy override machinery ────────────────────────────────────
// `retention_override_<table>` in the service config store wins over the
// entity declaration (either direction); a malformed override never deletes
// and is loud in the report; removal falls back to the platform default.

import { Retention, Column } from "../src/index.js";

@Entity("pm_override_target", "public")
class PmOverrideTargetEntity {
  declare uuid: string;

  @Retention("12 months")
  @Column({ nullable: false, jsType: "instant" })
  happened_at!: Date;
}

describe("runPartitionMaintenance — retention_override_<table> deployer policy", () => {
  const pool = () => getTestPool();

  beforeAll(async () => {
    await pool().query(`
      CREATE TABLE IF NOT EXISTS pm_override_target (
        uuid        uuid NOT NULL DEFAULT uuidv7() PRIMARY KEY,
        happened_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS pm_override_config (
        uuid       uuid NOT NULL DEFAULT uuidv7() PRIMARY KEY,
        key        varchar(100) NOT NULL,
        value      text,
        type       varchar(50) NOT NULL DEFAULT 'string',
        deleted_at timestamptz
      );
      TRUNCATE TABLE pm_override_target;
      TRUNCATE TABLE pm_override_config;
    `);
  });

  afterAll(async () => {
    await pool().query(`DROP TABLE IF EXISTS pm_override_target; DROP TABLE IF EXISTS pm_override_config`);
    await closeTestPool();
  });

  const seed = async () => {
    await pool().query(`TRUNCATE TABLE pm_override_target`);
    await pool().query(
      `INSERT INTO pm_override_target (happened_at) VALUES
        (now() - interval '7 months'),   -- beyond a 6-month override, within the 12-month default
        (now() - interval '13 months'),  -- beyond BOTH
        (now() - interval '1 day')       -- fresh
      `,
    );
  };

  it("no override — the entity declaration governs (13mo dies, 7mo survives)", async () => {
    await seed();
    await pool().query(`TRUNCATE TABLE pm_override_config`);
    const client = await pool().connect();
    try {
      const report = await runPartitionMaintenance(client, [PmOverrideTargetEntity], "pm_override_config_schema_missing");
      // schema missing → 42P01-tolerant: no override layer at all
      const sweep = report.sweeps.find((s) => s.table.includes("pm_override_target"));
      expect(sweep).toBeDefined();
      expect(sweep!.retention).toBe("12 months");
      expect(sweep!.rows_deleted).toBe(1);
    } finally {
      client.release();
    }
  });

  it("override wins — a shorter deployer policy deletes what the default would keep", async () => {
    await seed();
    // config_entries must live in a schema-shaped location: the executor
    // qualifies `<schema>.config_entries` — emulate with a real schema.
    await pool().query(`
      CREATE SCHEMA IF NOT EXISTS pmov;
      CREATE TABLE IF NOT EXISTS pmov.config_entries (LIKE pm_override_config INCLUDING ALL);
      TRUNCATE pmov.config_entries;
      INSERT INTO pmov.config_entries (key, value) VALUES ('retention_override_pm_override_target', '6 months');
    `);
    const client = await pool().connect();
    try {
      const report = await runPartitionMaintenance(client, [PmOverrideTargetEntity], "pmov");
      const sweep = report.sweeps.find((s) => s.table.includes("pm_override_target"));
      expect(sweep!.retention).toBe("6 months");
      expect(sweep!.override).toBe("6 months");
      expect(sweep!.rows_deleted).toBe(2); // 7mo + 13mo both die now
      const remaining = await pool().query(`SELECT count(*)::int AS c FROM pm_override_target`);
      expect(remaining.rows[0]!.c).toBe(1); // only the fresh row survives
    } finally {
      client.release();
    }
  });

  it("malformed override — never deletes, and the report is loud", async () => {
    await seed();
    await pool().query(`
      TRUNCATE pmov.config_entries;
      INSERT INTO pmov.config_entries (key, value) VALUES ('retention_override_pm_override_target', 'pippo');
    `);
    const client = await pool().connect();
    try {
      const report = await runPartitionMaintenance(client, [PmOverrideTargetEntity], "pmov");
      const sweep = report.sweeps.find((s) => s.table.includes("pm_override_target"));
      expect(sweep!.rows_deleted).toBe(0);
      expect(sweep!.skipped).toMatch(/malformed retention override retention_override_pm_override_target/);
      expect(sweep!.skipped).toMatch(/pippo/);
      const remaining = await pool().query(`SELECT count(*)::int AS c FROM pm_override_target`);
      expect(remaining.rows[0]!.c).toBe(3); // nothing died — never a wrong deletion
    } finally {
      client.release();
    }
  });

  it("override removed — the platform default governs again", async () => {
    await seed();
    await pool().query(`TRUNCATE pmov.config_entries`);
    const client = await pool().connect();
    try {
      const report = await runPartitionMaintenance(client, [PmOverrideTargetEntity], "pmov");
      const sweep = report.sweeps.find((s) => s.table.includes("pm_override_target"));
      expect(sweep!.retention).toBe("12 months");
      expect(sweep!.override).toBeUndefined();
      expect(sweep!.rows_deleted).toBe(1);
    } finally {
      client.release();
    }
  });

  it("soft-deleted override rows never apply", async () => {
    await seed();
    await pool().query(`
      TRUNCATE pmov.config_entries;
      INSERT INTO pmov.config_entries (key, value, deleted_at) VALUES ('retention_override_pm_override_target', '6 months', now());
    `);
    const client = await pool().connect();
    try {
      const report = await runPartitionMaintenance(client, [PmOverrideTargetEntity], "pmov");
      const sweep = report.sweeps.find((s) => s.table.includes("pm_override_target"));
      expect(sweep!.retention).toBe("12 months");
      expect(sweep!.rows_deleted).toBe(1);
    } finally {
      client.release();
    }
  });
});

