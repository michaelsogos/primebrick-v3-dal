/**
 * Field seal/open — the FLE crypto operations (piece 6.5 + 7.7 ratified).
 *
 * `node:crypto` SYNC AES-256-GCM, single path, zero adaptive branching —
 * benchmark-ratified on the target runtimes: 4.0µs node / 1.2µs bun per-op
 * vs 41/23µs WebCrypto async (microtask overhead 6-10× the crypto itself).
 * Sync is a deliberate correctness/performance binding, not convenience.
 *
 * Envelope: the frozen format `enc:v1:<subject>:<base64url(iv‖ct‖tag)>`
 * lives in `@primebrick/core` as pure data — this module never redefines
 * the grammar, it produces and consumes it.
 *
 * Binding defense in depth (piece 7.7 hardening): the subject is embedded
 * in the envelope AND bound into the GCM AAD — with per-record keys the
 * key separation is already the binding (wrong subject → wrong DEK → auth
 * failure), and the AAD makes a tampered subject segment self-defeating
 * even under a hypothetically correct key, at zero cost.
 *
 * Authentication failure is NEVER a wrong plaintext: rejection is the
 * contract. `null` is never a seal input — null means no value, hence no
 * ciphertext (piece 7.8). Empty string is a legitimate sealable value.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  buildFieldCiphertext,
  FieldCiphertextFormatError,
  parseFieldCiphertext,
} from "@primebrick/core";

const IV_BYTES = 12;
const TAG_BYTES = 16;
const DEK_BYTES = 32;

/** The ciphertext failed GCM authentication — tampered, foreign, opened
 *  with the wrong key, or transplanted under a different subject. NEVER a
 *  wrong plaintext: rejection is the contract. */
export class FieldIntegrityViolationError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "FieldIntegrityViolationError";
  }
}

const checkDek = (dek: Uint8Array) => {
  if (dek.length !== DEK_BYTES) throw new FieldCiphertextFormatError("DEK must be 32 bytes");
};

const checkSubject = (subject: string) => {
  if (!subject || subject.includes(":")) {
    throw new FieldCiphertextFormatError("subject must be non-empty and never contain ':'");
  }
};

/**
 * Seal a plaintext field value under the subject's DEK. Random 12-byte iv
 * per seal — the same plaintext+key never yields the same ciphertext twice.
 * Synchronous single path (piece 6.5) — never a promise, never a microtask.
 */
export function sealFieldValue(dek: Uint8Array, subject: string, plaintext: string): string {
  checkDek(dek);
  checkSubject(subject);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", dek, iv);
  cipher.setAAD(Buffer.from(subject, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = Buffer.concat([iv, ciphertext, tag]).toString("base64url");
  return buildFieldCiphertext(subject, payload);
}

/**
 * Open a sealed field value. The envelope's own subject segment is bound
 * into the GCM AAD — a transplanted or tampered subject self-defeats.
 * Authentication failure ALWAYS throws FieldIntegrityViolationError.
 */
export function openFieldValue(dek: Uint8Array, value: string): string {
  checkDek(dek);
  const parsed = parseFieldCiphertext(value);
  const raw = Buffer.from(parsed.payload, "base64url");
  if (raw.length < IV_BYTES + TAG_BYTES) {
    throw new FieldCiphertextFormatError("payload too short to be authentic");
  }
  const iv = raw.subarray(0, IV_BYTES);
  const tag = raw.subarray(raw.length - TAG_BYTES);
  const ciphertext = raw.subarray(IV_BYTES, raw.length - TAG_BYTES);
  try {
    const decipher = createDecipheriv("aes-256-gcm", dek, iv);
    decipher.setAAD(Buffer.from(parsed.subject, "utf8"));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  } catch (err) {
    throw new FieldIntegrityViolationError("field ciphertext integrity violation", { cause: err });
  }
}
