import "reflect-metadata";

import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import type { Pool } from "pg";
import {
  Column,
  Entity,
  Key,
  Repository,
  Unique,
  UniqueIndex,
  type UUID,
} from "../src/index.js";
import { REPO_INTERNAL } from "../src/repository/repository.js";
import { closeTestPool, getTestPool, setupTestSchema, truncateTestTables } from "./helpers/setup.js";

@Entity("dal_test_unique_contract")
@UniqueIndex({ name: "dal_test_unique_contract_default_uq", where: "is_default" })
@UniqueIndex({ name: "dal_test_unique_contract_pair_nnd_uq", nullsNotDistinct: true })
class UniqueConflictContractEntity {
  @Key()
  id!: bigint;

  @Unique()
  uuid!: UUID;

  @Unique("dal_test_unique_contract_default_uq", 0)
  @Unique("dal_test_unique_contract_pair_nnd_uq", 0)
  @Column({ pgType: "text", nullable: false })
  assistant_key!: string;

  @Unique("dal_test_unique_contract_pair_nnd_uq", 1)
  @Column({ pgType: "text", nullable: true })
  model_key?: string;

  @Column({ pgType: "boolean", nullable: false, defaultSql: "false" })
  is_default!: boolean;
}

describe("Repository — unique-index conflict contract", () => {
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

  it("partial unique predicate: repeated non-default rows for the same key do not conflict", async () => {
    const first = await repo.add(
      UniqueConflictContractEntity,
      { assistant_key: "assistant", model_key: "model-a" },
      { actor: "test-user" },
    );
    const second = await repo.add(
      UniqueConflictContractEntity,
      { assistant_key: "assistant", model_key: "model-b" },
      { actor: "test-user" },
    );

    expect(first.uuid).toBeDefined();
    expect(second.uuid).toBeDefined();
  });

  it("partial unique predicate: a second default row conflicts with constraint detail", async () => {
    await repo.add(
      UniqueConflictContractEntity,
      { assistant_key: "assistant", model_key: "model-a", is_default: true },
      { actor: "test-user" },
    );

    const err = await repo.add(
      UniqueConflictContractEntity,
      { assistant_key: "assistant", model_key: "model-b", is_default: true },
      { actor: "test-user" },
    ).then(() => null).catch((e) => e);

    expect(err).not.toBeNull();
    expect(err.code).toBe("ERR04");
    const detail = JSON.parse(err.detail ?? "{}");
    expect(detail.constraint).toBe("dal_test_unique_contract_default_uq");
    expect(detail.keys.assistant_key).toBe("assistant");
  });

  it("nulls-not-distinct composite unique: two NULL members conflict with constraint detail", async () => {
    await repo.add(
      UniqueConflictContractEntity,
      { assistant_key: "nullable-variant" },
      { actor: "test-user" },
    );

    const err = await repo.add(
      UniqueConflictContractEntity,
      { assistant_key: "nullable-variant" },
      { actor: "test-user" },
    ).then(() => null).catch((e) => e);

    expect(err).not.toBeNull();
    expect(err.code).toBe("ERR04");
    const detail = JSON.parse(err.detail ?? "{}");
    expect(detail.constraint).toBe("dal_test_unique_contract_pair_nnd_uq");
    expect(detail.keys.assistant_key).toBe("nullable-variant");
    expect(detail.keys.model_key).toBeNull();
  });

  it("bulk addMany: repeated non-default rows for the same partial-unique key do not conflict", async () => {
    const result = await repo.addMany(
      UniqueConflictContractEntity,
      [
        { assistant_key: "bulk-assistant", model_key: "model-a" },
        { assistant_key: "bulk-assistant", model_key: "model-b" },
      ],
      { actor: "test-user" },
    );

    expect(result).toEqual({ received: 2, affected: 2 });
    expect(await repo.count(UniqueConflictContractEntity)).toBe(2n);
  });
});
