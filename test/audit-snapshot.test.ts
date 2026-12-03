import "dotenv/config";
import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";

import { Dal } from "../src/dal/dal.js";
import { SimpleTestEntity } from "./entities/simple-test-entity.js";
import {
  getTestPool,
  setupTestSchema,
  truncateTestTables,
} from "./helpers/setup.js";

/**
 * Audit attribution snapshot — the privacy-compliant design (task 9,
 * combo-api-pagination-plan.md). The audit row carries a FROZEN copy of
 * the actor's display name stamped at write time:
 *
 *   - uuid actor with a profile  → changed_by_name = display_name
 *   - fictitious writer (system) → changed_by_name = the raw value itself
 *   - orphan uuid (no profile)   → changed_by_name NULL — read path falls back
 *
 * The point of the design: deleting the PROFILE later must not erase the
 * attribution — the snapshot in the row is the operational signature that
 * survives erasure (CGUE C-484/24 + art. 17(3)(b)(e) GDPR).
 */

const MARK = "dal_snapshot_test";
let profileUuid: string;

describe("audit attribution snapshot — frozen display_name at write time", () => {
  let dal: Dal;
  const pool = () => getTestPool();

  beforeAll(async () => {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is not set.");
    dal = new Dal({
      connectionString,
      schemas: ["public"],
      max: 5,
      statementTimeoutMs: 30000,
      applicationName: "dal-test-audit-snapshot",
    });
    await setupTestSchema();
    // Test-owned profile row — lifecycle owned: deleted in afterAll.
    profileUuid = crypto.randomUUID();
    await pool().query(
      `INSERT INTO public.user_profiles (uuid, idp_code, display_name)
       VALUES ($1, $2, $3)`,
      [profileUuid, MARK, `${MARK} display`],
    );
  });

  afterAll(async () => {
    await pool().query(`DELETE FROM public.user_profiles WHERE idp_code = $1`, [MARK]);
    await dal.close();
  });

  beforeEach(async () => {
    await truncateTestTables();
  });

  it("uuid actor — the audit row freezes the profile display_name at write time", async () => {
        const deadline = Date.now() + 5000;
    await dal.add(SimpleTestEntity, { name: "snapshot probe" }, { actor: profileUuid });

    let row: { changed_by: string; changed_by_name: string | null } | undefined;
    while (Date.now() < deadline) {
      const res = await pool().query(
        `SELECT changed_by, changed_by_name FROM dal_test_simple_audit ORDER BY changed_at DESC LIMIT 1`,
      );
      row = res.rows[0];
      if (row) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    expect(row, "audit row written").toBeTruthy();
    expect(row!.changed_by).toBe(profileUuid);
    expect(row!.changed_by_name, "the snapshot carries the display_name — not the uuid").toBe(`${MARK} display`);
  });

  it("the snapshot SURVIVES profile erasure — the design's entire point", async () => {
        await dal.add(SimpleTestEntity, { name: "erasure probe" }, { actor: profileUuid });
    const deadline = Date.now() + 5000;
    let landed = false;
    while (Date.now() < deadline && !landed) {
      const res = await pool().query(`SELECT 1 FROM dal_test_simple_audit WHERE changed_by = $1 LIMIT 1`, [profileUuid]);
      landed = res.rows.length > 0;
      if (!landed) await new Promise((r) => setTimeout(r, 60));
    }
    expect(landed).toBe(true);

    // the person is erased — the signature must survive
    await pool().query(`DELETE FROM public.user_profiles WHERE uuid = $1`, [profileUuid]);
    const res = await pool().query(
      `SELECT changed_by_name FROM dal_test_simple_audit WHERE changed_by = $1 ORDER BY changed_at DESC LIMIT 1`,
      [profileUuid],
    );
    expect(res.rows[0]?.changed_by_name, "attribution outlives the profile — frozen, privacy-compliant").toBe(`${MARK} display`);

    // restore for the other tests
    await pool().query(
      `INSERT INTO public.user_profiles (uuid, idp_code, display_name)
       VALUES ($1, $2, $3)`,
      [profileUuid, MARK, `${MARK} display`],
    );
  });

  it("fictitious writer — self-describing, the raw value IS the name", async () => {
        await dal.add(SimpleTestEntity, { name: "system probe" }, { actor: "system" });
    const deadline = Date.now() + 5000;
    let row: { changed_by_name: string | null } | undefined;
    while (Date.now() < deadline) {
      const res = await pool().query(
        `SELECT changed_by_name FROM dal_test_simple_audit WHERE changed_by = 'system' ORDER BY changed_at DESC LIMIT 1`,
      );
      row = res.rows[0];
      if (row) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    expect(row?.changed_by_name).toBe("system");
  });

  it("orphan uuid — NULL snapshot, the read path falls back", async () => {
        const orphan = crypto.randomUUID();
    await dal.add(SimpleTestEntity, { name: "orphan probe" }, { actor: orphan });
    const deadline = Date.now() + 5000;
    let row: { changed_by_name: string | null } | undefined;
    while (Date.now() < deadline) {
      const res = await pool().query(
        `SELECT changed_by_name FROM dal_test_simple_audit WHERE changed_by = $1 ORDER BY changed_at DESC LIMIT 1`,
        [orphan],
      );
      row = res.rows[0];
      if (row) break;
      await new Promise((r) => setTimeout(r, 60));
    }
    expect(row, "audit row written").toBeTruthy();
    expect(row!.changed_by_name).toBeNull();
  });
});

describe("read path — the audit wire serves the FROZEN snapshot, never the live join", () => {
  let dal2: InstanceType<typeof Dal>;
  const pool = () => getTestPool();

  beforeAll(async () => {
    const connectionString = process.env.DATABASE_URL;
    dal2 = new Dal({
      connectionString: connectionString!,
      schemas: ["public"],
      max: 5,
      statementTimeoutMs: 30000,
      applicationName: "dal-test-audit-snapshot-read",
    });
    await setupTestSchema();
  });

  afterAll(async () => {
    await dal2?.close();
  });

  it("renaming the profile after the write must NOT rewrite history — wire serves the original frozen name", async () => {
    // fresh profile for this test — lifecycle owned inline
    const uuid = crypto.randomUUID();
    await pool().query(
      `INSERT INTO public.user_profiles (uuid, idp_code, display_name) VALUES ($1, $2, $3)`,
      [uuid, `${MARK}_read`, "Nome Originale"],
    );
    try {
      await dal2.add(SimpleTestEntity, { name: "readpath probe" }, { actor: uuid });
      // wait for the fire-and-forget audit row
      const deadline = Date.now() + 5000;
      let auditUuid: string | undefined;
      while (Date.now() < deadline && !auditUuid) {
        const res = await pool().query(
          `SELECT entity_uuid FROM dal_test_simple_audit WHERE changed_by = $1 ORDER BY changed_at DESC LIMIT 1`,
          [uuid],
        );
        auditUuid = res.rows[0]?.entity_uuid;
        if (!auditUuid) await new Promise((r) => setTimeout(r, 60));
      }
      expect(auditUuid, "audit row landed").toBeTruthy();

      // the person REBRANDS — history must not move
      await pool().query(`UPDATE public.user_profiles SET display_name = 'Nome Cambiato' WHERE uuid = $1`, [uuid]);

      const svc = dal2.entityService({
        entity: SimpleTestEntity as never,
        actor: () => uuid,
        list: { meta: { columns: [{ key: "name", label_key: "x", type: "text" }] } as never },
      }) as never as { audit: (u: string, p: number, l: number) => Promise<{ data: { changed_by_name: string | null }[] }> };
      const page = await svc.audit(auditUuid!, 1, 10);
      const row = page.data[0];
      expect(row, "wire row present").toBeTruthy();
      expect(
        row!.changed_by_name,
        "the audit wire must serve the frozen write-time name — the live join rewrites history",
      ).toBe("Nome Originale");
    } finally {
      await pool().query(`DELETE FROM public.user_profiles WHERE uuid = $1`, [uuid]);
    }
  });
});
