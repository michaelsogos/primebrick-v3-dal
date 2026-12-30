/**
 * Patch provenance: db-meta/MANIFEST.json + db-meta/keys.json.
 *
 * MANIFEST.json:
 *   { version, key_id, issued_at, patches: { "<patch_name>": "<sha256>" }, signature }
 *   signature = ed25519 over the canonical JSON of everything except `signature`.
 *
 * keys.json (committed keyring — adding a key IS the trust decision, code-reviewed):
 *   [{ key_id, algo: "ed25519", public_key: "<base64 spki>", trust: "release" | "dev" }]
 *
 * Threat model: a .sql file dropped on disk by an exploit is refused — it is not
 * in the manifest; a tampered patch fails sha; a rewritten manifest fails the
 * signature; forging a signature needs the private key, which never lives on a
 * runtime machine (CI signs with the release key; devs sign with a dev key).
 */



export const MANIFEST_FILENAME = "MANIFEST.json";
export const KEYS_FILENAME = "keys.json";

export type TrustedKey = {
  key_id: string;
  algo: "ed25519";
  /** base64 SPKI public key */
  public_key: string;
  trust: "release" | "dev";
};

export type PatchManifest = {
  version: 1;
  key_id: string;
  issued_at: string;
  patches: Record<string, string>;
  signature: string;
};

export class ManifestError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = "ManifestError";
  }
}

/** Stable JSON: object keys sorted recursively so signatures are deterministic.
 *  BigInt serializes as its decimal digits — the same canonical form the
 *  ext-json wire gives the same integer (42n → "42", exactly like the number
 *  42). This makes the canonical representation integer-type-agnostic: a
 *  payload signed before crossing the ext-json boundary (where every integer
 *  revives as bigint) verifies identically after — the wave-3 certification
 *  enrollment depends on this coherence. */
export function canonicalJson(value: unknown): string {
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const o = value as Record<string, unknown>;
  const keys = Object.keys(o).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
}

export async function loadKeyring(keysPath: string): Promise<TrustedKey[]> {
  const f = Bun.file(keysPath);
  if (!(await f.exists())) return [];
  const raw = JSON.parse(await f.text()) as unknown;
  if (!Array.isArray(raw)) throw new ManifestError("keys_invalid", `${keysPath}: expected a JSON array`);
  return raw as TrustedKey[];
}

export async function loadManifest(manifestPath: string): Promise<PatchManifest | null> {
  const f = Bun.file(manifestPath);
  if (!(await f.exists())) return null;
  return JSON.parse(await f.text()) as PatchManifest;
}

/** Verify manifest signature against the keyring (filtered by allowed trust levels). */
export async function verifyManifest(
  manifest: PatchManifest,
  keyring: TrustedKey[],
  allowedTrust: readonly ("release" | "dev")[]
): Promise<TrustedKey> {
  const { signature, ...unsigned } = manifest;
  const key = keyring.find(
    (k) => k.key_id === manifest.key_id && allowedTrust.includes(k.trust)
  );
  if (!key) {
    throw new ManifestError(
      "manifest_untrusted_key",
      `MANIFEST signed by '${manifest.key_id}' — not in trusted keyring (allowed trust: ${allowedTrust.join(",")})`
    );
  }
  const pub = await crypto.subtle.importKey(
    "spki",
    Buffer.from(key.public_key, "base64"),
    { name: "Ed25519" },
    false,
    ["verify"]
  );
  const ok = await crypto.subtle.verify(
    { name: "Ed25519" },
    pub,
    Buffer.from(signature, "base64"),
    Buffer.from(canonicalJson(unsigned))
  );
  if (!ok) throw new ManifestError("manifest_bad_signature", "MANIFEST.json signature verification failed");
  return key;
}

/** Sign a manifest body (entries already updated) with a PEM/DER private key. */
export async function signManifest(
  manifest: Omit<PatchManifest, "signature">,
  privateKeyB64: string
): Promise<PatchManifest> {
  const priv = await crypto.subtle.importKey(
    "pkcs8",
    Buffer.from(privateKeyB64, "base64"),
    { name: "Ed25519" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign({ name: "Ed25519" }, priv, Buffer.from(canonicalJson(manifest)));
  return { ...manifest, signature: Buffer.from(signature).toString("base64") };
}

/** Resolve manifest + keyring paths for a service's db-meta dir. */
export function manifestPaths(dbMetaDir: string): { manifestPath: string; keysPath: string } {
  return {
    manifestPath: `${dbMetaDir}/${MANIFEST_FILENAME}`,
    keysPath: `${dbMetaDir}/${KEYS_FILENAME}`,
  };
}

/** Write manifest (used by compare/sign tooling). */
export async function writeManifest(manifestPath: string, manifest: PatchManifest): Promise<void> {
  await Bun.write(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
}
