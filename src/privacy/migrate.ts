/**
 * Envelope version migration and key-loss posture.
 *
 * Two jobs that become urgent exactly when rotation lands:
 *
 *   - `migrateEnvelope` / `migrateAll` upgrade stored envelopes through an
 *     explicit version chain. `encryption.ts` envelopes already carry
 *     `version: 1` internally — what legacy v1 lacks is any binding between
 *     the stored ciphertext and the key that decrypts it. The v2 wrapper
 *     therefore adds *metadata only*: `{ v: 2, keyId, alg, blob }` around
 *     the untouched v1 blob. Because the chain is data-driven
 *     (`ENVELOPE_VERSION_CHAIN`), future steps slot in without rewriting
 *     callers.
 *   - `recoveryKit` turns "which keys exist?" into something a user can
 *     print and store offline. It carries digests only — never key
 *     material — and states the honest posture in plain words: keys live
 *     only in device storage, the kit proves WHICH keys existed, and data
 *     under a lost key is unrecoverable BY DESIGN.
 *
 * Deliberate division of labour: re-encryption is `lifecycle.rotateKey`'s
 * job; migration never re-encrypts. That is what makes migration safe to
 * run twice — migrating an already-current item is an identity no-op — and
 * keeps plaintext handling to a single verification pass.
 */

import { decryptJson, type EncryptedBlob } from "./encryption.js";
import { keyIdOf } from "./lifecycle.js";

/** Legacy envelope: the bare `encryption.ts` shape, self-versioned but key-anonymous. */
export const LEGACY_ENVELOPE_VERSION = 1;

/** Current envelope: the v2 wrapper adding key identity over an unchanged v1 blob. */
export const CURRENT_ENVELOPE_VERSION = 2;

/**
 * The migration chain: each entry maps a stored envelope version to the next
 * one up. Data-driven rather than hardcoded so a future v3 extends this
 * table instead of every caller.
 */
const ENVELOPE_VERSION_CHAIN: Readonly<Record<number, number>> = { [LEGACY_ENVELOPE_VERSION]: CURRENT_ENVELOPE_VERSION };

/** The v2 envelope: key-bound metadata wrapped around the original v1 blob, byte-for-byte unchanged inside. */
export interface EnvelopeV2 {
  format: "pulse-encrypted";
  v: 2;
  /** Short digest identifying the passphrase era — see `lifecycle.keyIdOf`. */
  keyId: string;
  alg: "aes-gcm";
  blob: EncryptedBlob;
}

export type AnyEnvelope = EncryptedBlob | EnvelopeV2;

function looksLikeV1Blob(value: unknown): value is EncryptedBlob {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<EncryptedBlob>;
  return (
    candidate.format === "pulse-encrypted" &&
    candidate.version === 1 &&
    typeof candidate.algorithm === "string" &&
    typeof candidate.iterations === "number" &&
    typeof candidate.salt === "string" &&
    typeof candidate.iv === "string" &&
    typeof candidate.ciphertext === "string"
  );
}

/**
 * Detects which envelope version a persisted value holds, or null when it is
 * neither a valid v1 blob nor a well-formed v2 wrapper. Detection is strict:
 * a partially-corrupt wrapper must not be mistaken for anything migratable.
 */
export function envelopeVersionOf(value: unknown): number | null {
  if (typeof value !== "object" || value === null) return null;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.v === CURRENT_ENVELOPE_VERSION &&
    candidate.format === "pulse-encrypted" &&
    candidate.alg === "aes-gcm" &&
    typeof candidate.keyId === "string" &&
    looksLikeV1Blob(candidate.blob)
  ) {
    return CURRENT_ENVELOPE_VERSION;
  }
  if (looksLikeV1Blob(candidate)) {
    return LEGACY_ENVELOPE_VERSION;
  }
  return null;
}

export interface EnvelopeMigrationOptions {
  /**
   * Key material per source envelope version, e.g. `{ 1: "old-passphrase" }`.
   * The key registered for a version must be the one that decrypts blobs of
   * that version — migration proves this with a throwaway decryption before
   * stamping the key id, because a wrong label would be worse than none.
   */
  keysByVersion: Readonly<Record<number, string>>;
}

/**
 * Migrates one envelope to the current version.
 *
 * For a v1 blob: look up the v1-era key, prove it decrypts (the plaintext is
 * verified then discarded — nothing is re-encrypted), and wrap the original
 * blob in a v2 envelope stamped with its key id. Throws on an unrecognised
 * shape, a missing key mapping, or a key that fails authentication; the bulk
 * helper catches these per item exactly like `rotateKey`.
 *
 * IDEMPOTENCE: given an already-current v2 envelope this is an identity
 * no-op — the same object comes back, no decryption runs, nothing changes.
 * Safe to re-run after partial failures.
 */
export async function migrateEnvelope(
  blob: unknown,
  options: EnvelopeMigrationOptions,
): Promise<EnvelopeV2> {
  const detected = envelopeVersionOf(blob);
  if (detected === null) throw new Error("Not a recognisable Pulse encrypted envelope");

  // Walk the chain generically. Today's chain is a single step (v1 → v2);
  // the visited set guards against a malformed future cycle.
  let version: number = detected;
  const visited = new Set<number>([version]);
  while (version !== CURRENT_ENVELOPE_VERSION) {
    const next: number | undefined = ENVELOPE_VERSION_CHAIN[version];
    if (next === undefined) throw new Error(`No migration path from envelope version ${version}`);
    if (visited.has(next)) throw new Error(`Cyclic migration path at envelope version ${next}`);
    visited.add(next);

    const current = blob as EncryptedBlob;
    const key = options.keysByVersion[version];
    if (typeof key !== "string" || key.length === 0) {
      throw new Error(`No key provided for envelope version ${version}`);
    }
    // Verification-only decryption: authenticates that this key really owns
    // the blob before its digest is stamped onto the wrapper. The plaintext
    // is discarded; the stored blob stays byte-identical.
    await decryptJson<unknown>(current, key);
    blob = {
      format: "pulse-encrypted",
      v: CURRENT_ENVELOPE_VERSION,
      keyId: await keyIdOf(key),
      alg: "aes-gcm",
      blob: current,
    } satisfies EnvelopeV2;
    version = next;
  }
  return blob as EnvelopeV2;
}

/** One stored record whose envelope may be of any known version. Mirrors `lifecycle.EncryptedRecord`. */
export interface VersionedRecord {
  id: string;
  blob: unknown;
}

export interface MigratedRecord {
  id: string;
  blob: EnvelopeV2;
}

export interface MigrationFailure {
  id: string;
  reason: string;
}

export interface BulkMigrationCounts {
  /** Input envelopes tallied by detected version (`"1"`, `"2"`, `"unknown"`). */
  fromVersions: Record<string, number>;
  /** Output envelopes tallied by final version. */
  toVersions: Record<string, number>;
}

export interface BulkMigrationResult {
  migrated: MigratedRecord[];
  failed: MigrationFailure[];
  counts: BulkMigrationCounts;
}

/**
 * Migrates a batch of records to the current envelope version, reporting
 * per-item status instead of dying halfway through a batch — the same
 * contract as `rotateKey`. Inputs are never mutated; a record that cannot be
 * migrated lands in `failed` with its reason while the rest proceed.
 */
export async function migrateAll(
  records: readonly VersionedRecord[],
  options: EnvelopeMigrationOptions,
): Promise<BulkMigrationResult> {
  const migrated: MigratedRecord[] = [];
  const failed: MigrationFailure[] = [];
  const fromVersions: Record<string, number> = {};
  const toVersions: Record<string, number> = {};

  for (const record of records) {
    const detected = envelopeVersionOf(record.blob);
    const fromKey = detected === null ? "unknown" : String(detected);
    fromVersions[fromKey] = (fromVersions[fromKey] ?? 0) + 1;
    try {
      const envelope = await migrateEnvelope(record.blob, options);
      migrated.push({ id: record.id, blob: envelope });
      toVersions[String(envelopeVersionOf(envelope))] = (toVersions[String(envelopeVersionOf(envelope))] ?? 0) + 1;
    } catch (error) {
      failed.push({ id: record.id, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  return { migrated, failed, counts: { fromVersions, toVersions } };
}

export interface RecoveryKitEntry {
  /** Digest of a key — matches the ids shown in settings and stamped onto v2 envelopes. */
  keyId: string;
  fingerprintNote: string;
}

export interface RecoveryKit {
  kits: RecoveryKitEntry[];
  createdAt: string;
  /** Fixed explanatory posture; identical on every kit by design. */
  policy: string;
}

const FINGERPRINT_NOTE =
  "SHA-256 digest truncated to the first 16 hex characters of a passphrase. This is an identifier only — compare it against the key ids shown in Pulse settings.";

const RECOVERY_POLICY =
  "Keys live only in device storage: Pulse holds no copy, escrow or backup of your passphrases. " +
  "This kit records WHICH key ids existed at creation time, so if the passphrases themselves are lost you can tell exactly what is gone. " +
  "Data encrypted under a lost key is unrecoverable BY DESIGN — there is no escrow, no backdoor, and no way for anyone, including Pulse, to reconstruct it.";

/**
 * Builds a printable recovery kit from raw key material.
 *
 * Raw material goes in as function arguments and never comes out: each kit
 * entry carries only the derived key id (a SHA-256 digest, first 16 hex
 * chars) and a fixed note explaining how to verify it. Duplicate keys
 * collapse to one entry, keyed stably by digest. Async because key-id
 * derivation is WebCrypto and therefore async.
 */
export async function recoveryKit(keys: readonly string[], options: { now?: () => number } = {}): Promise<RecoveryKit> {
  const now = options.now ?? Date.now;
  const kits: RecoveryKitEntry[] = [];
  const seen = new Set<string>();
  for (const key of keys) {
    const keyId = await keyIdOf(key);
    if (seen.has(keyId)) continue;
    seen.add(keyId);
    kits.push({ keyId, fingerprintNote: FINGERPRINT_NOTE });
  }
  return { kits, createdAt: new Date(now()).toISOString(), policy: RECOVERY_POLICY };
}
