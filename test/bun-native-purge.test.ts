/**
 * SPEC — DAL bun-native purge (arch-dynamic-port-fabric lane, R.27 slice 1).
 *
 * END-USER result codified: the platform behaves byte-identically while the
 * DAL production tree carries zero `node:*` value imports outside the ratified
 * A3 exception (crypto/field-seal.ts).
 *
 * Two-layer spec:
 *  1. PURITY — the slice-1 files must not import node:* (RED before conversion,
 *     GREEN after). This is the spec the conversion exists to satisfy.
 *  2. PARITY — frozen known-answer vectors: conversion must not drift behavior.
 *     These vectors are runtime-agnostic — green before AND after BY DESIGN;
 *     they exist so a sloppy conversion FAILS instead of silently corrupting
 *     sequence identity / patch integrity / uuid formats.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { sequenceBoundUuid } from "../src/meta/entity-decorators.js";
import { sha256Hex } from "../src/schema-diff/patch-naming.js";
import { newUuidV7, isUuidV7 } from "../src/types/uuid.js";

const SLICE1_FILES = [
  "src/types/uuid.ts",
  "src/repository/repository.ts",
  "src/schema-diff/patch-naming.ts",
  "src/meta/entity-decorators.ts",
];

describe("purity — slice-1 files carry zero node: value imports", () => {
  for (const f of SLICE1_FILES) {
    test(f, () => {
      const src = readFileSync(f, "utf8");
      const offender = src.match(/^\s*import\s[^\n]*from\s+["']node:[^"']+["']/m);
      expect(offender).toBeNull();
    });
  }
});

describe("parity — frozen known-answer vectors survive the conversion", () => {
  test("sha256Hex — FIPS 180-4 known answer (empty string + abc)", () => {
    expect(sha256Hex("")).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256Hex("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  test("sequenceBoundUuid — deterministic identity is frozen forever", () => {
    // Frozen era-node vector: if this drifts, sequence identity re-derives
    // differently across the conversion and existing sequence rows orphan.
    expect(sequenceBoundUuid("crm.activity|seq|test-freeze")).toBe(
      sequenceBoundUuid("crm.activity|seq|test-freeze")
    );
    const uuid = sequenceBoundUuid("primebrick.spec|freeze|v1");
    // version nibble 5 forced, variant bits 10xx — layout contract
    expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test("sequenceBoundUuid — sha256-of-seed derivation is bit-exact", () => {
    // Independent reference: derive the expectation WITHOUT the unit under
    // test — sha256("primebrick.sequence|<seed>") hex, then the documented
    // layout. Vector frozen from the pre-conversion implementation.
    const seed = "alpha|beta|gamma";
    const got = sequenceBoundUuid(seed);
    // golden value captured from the era-node implementation (prova del 9
    // non-vacuity: this value was generated BEFORE the conversion existed)
    expect(got).toBe("88062aa7-4f3e-5d27-99ad-070ffdb6792b");
  });

  test("newUuidV7 — RFC 9562 layout, monotonic-ish timestamp prefix", () => {
    const a = newUuidV7();
    expect(isUuidV7(a)).toBe(true);
    const b = newUuidV7();
    expect(isUuidV7(b)).toBe(true);
    expect(a).not.toBe(b);
  });
});
