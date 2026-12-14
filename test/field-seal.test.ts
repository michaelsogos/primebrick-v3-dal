/**
 * FLE M1 — seal/open field crypto operations (RED spec, pre-implementation).
 *
 * Contract source: feature-field-security-fle.md piece 6.5 + piece 7.7/7.8:
 * - `node:crypto` SYNC AES-256-GCM, single path, zero adaptive branching —
 *   benchmark ratified: 4.0µs node / 1.2µs bun per-op vs 41/23µs WebCrypto.
 * - envelope format frozen `enc:v1:<subject>:<base64url(iv‖ct‖tag)>` —
 *   iv 12 bytes random per seal, tag 16 bytes, concatenated iv‖ct‖tag.
 * - the subject is embedded in the envelope AND bound into the GCM AAD —
 *   zero-cost defense in depth: a tampered subject segment self-defeats
 *   because the tag depends on it (piece 7.7 hardening recommendation).
 * - the key separation itself is the binding: wrong subject → wrong DEK →
 *   GCM auth failure. Authentication failure is NEVER a wrong plaintext.
 * - the wire envelope must parse through @primebrick/core pure-data format —
 *   one grammar, two homes (core = pure data, dal-pg = operations).
 */

import { describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import {
  FieldIntegrityViolationError,
  openFieldValue,
  sealFieldValue,
} from "../src/crypto/field-seal.js";
import { isFieldCiphertext, parseFieldCiphertext } from "@primebrick/core";

const dek = () => randomBytes(32);
const SUBJECT = "018f8c2e-9abc-7def-8000-000000000000";

describe("field seal/open — AES-256-GCM node:crypto sync, frozen enc:v1 envelope", () => {
  it("seal produces a well-formed enc:v1 envelope parseable by the core pure-data grammar", () => {
    const key = dek();
    const wire = sealFieldValue(key, SUBJECT, "maria.rossi@example.com");
    expect(isFieldCiphertext(wire)).toBe(true);
    const parsed = parseFieldCiphertext(wire);
    expect(parsed.subject).toBe(SUBJECT);
  });

  it("open(seal(x)) roundtrips arbitrary unicode plaintext losslessly", () => {
    const key = dek();
    for (const plaintext of [
      "maria.rossi@example.com",
      "čžšđ èàìòù € — ",
      "a".repeat(4096),
      " ",
      "0",
    ]) {
      expect(openFieldValue(key, sealFieldValue(key, SUBJECT, plaintext))).toBe(plaintext);
    }
  });

  it("empty string is a legitimate value and roundtrips — null is never a seal input", () => {
    const key = dek();
    expect(openFieldValue(key, sealFieldValue(key, SUBJECT, ""))).toBe("");
  });

  it("random nonce per seal — same plaintext+key never yields the same ciphertext twice", () => {
    const key = dek();
    const a = sealFieldValue(key, SUBJECT, "same");
    const b = sealFieldValue(key, SUBJECT, "same");
    expect(a).not.toBe(b);
    expect(openFieldValue(key, a)).toBe("same");
    expect(openFieldValue(key, b)).toBe("same");
  });

  it("envelope layout is iv(12B)‖ct‖tag(16B) base64url — the frozen byte anatomy", () => {
    const key = dek();
    const plaintext = "anatomia";
    const wire = sealFieldValue(key, SUBJECT, plaintext);
    const raw = Buffer.from(parseFieldCiphertext(wire).payload, "base64url");
    // 12 iv + plaintext bytes + 16 tag
    expect(raw.length).toBe(12 + Buffer.byteLength(plaintext, "utf8") + 16);
  });

  it("wrong key → typed integrity violation, never a wrong plaintext", () => {
    const wire = sealFieldValue(dek(), SUBJECT, "segreto");
    expect(() => openFieldValue(dek(), wire)).toThrow(FieldIntegrityViolationError);
  });

  it("tampered payload → typed integrity violation", () => {
    const key = dek();
    const wire = sealFieldValue(key, SUBJECT, "segreto");
    const parsed = parseFieldCiphertext(wire);
    const raw = Buffer.from(parsed.payload, "base64url");
    raw[raw.length - 1] ^= 0xff; // flip one bit in the tag region
    const tampered = `enc:v1:${parsed.subject}:${raw.toString("base64url")}`;
    expect(() => openFieldValue(key, tampered)).toThrow(FieldIntegrityViolationError);
  });

  it("tampered subject segment → typed integrity violation — the AAD subject binding self-defeats it", () => {
    const key = dek();
    const wire = sealFieldValue(key, SUBJECT, "segreto");
    const parsed = parseFieldCiphertext(wire);
    // transplant the payload under a DIFFERENT subject — key separation plus
    // AAD must both reject: even if the same DEK is used, the tag depends on
    // the subject via AAD.
    const transplanted = `enc:v1:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee:${parsed.payload}`;
    expect(() => openFieldValue(key, transplanted)).toThrow(FieldIntegrityViolationError);
  });

  it("seal rejects malformed inputs with typed format errors — 32B key, colon-free subject", () => {
    const key = dek();
    expect(() => sealFieldValue(randomBytes(16), SUBJECT, "x")).toThrowError(/32/);
    expect(() => sealFieldValue(key, "bad:subject", "x")).toThrowError(/subject/);
  });

  it("open rejects malformed envelopes with the typed format error", () => {
    const key = dek();
    for (const bad of ["plaintext", "enc:v1::AAAA", "enc:v2:subj:AAAA", "enc:v1:subj:not-valid!!"]) {
      expect(() => openFieldValue(key, bad), `must reject: ${bad}`).toThrowError();
    }
  });

  it("operations are synchronous — the single-path sync binding (no promise, no microtask)", () => {
    const key = dek();
    const wire = sealFieldValue(key, SUBJECT, "sync-check");
    expect(typeof wire).toBe("string"); // not a thenable
    const opened = openFieldValue(key, wire);
    expect(typeof opened).toBe("string");
  });
});
