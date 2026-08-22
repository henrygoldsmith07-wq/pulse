/**
 * Privacy lifecycle: key rotation, export tamper-evidence, retention.
 *
 * Three jobs that sit between "the data is encrypted" and "the data is
 * governed over time":
 *
 *   - `rotateKey` re-encrypts stored records under a new passphrase without
 *     ever holding more than one plaintext in memory at a time, and reports
 *     per-record success instead of dying halfway through a batch;
 *   - `signExport` / `verifyExport` give an exported file tamper evidence via
 *     HMAC-SHA-256 over a *canonical* JSON serialisation, so "the file has
 *     not changed since Pulse signed it" becomes a checkable claim;
 *   - `applyRetention` / `expirySchedule` turn human-stated retention
 *     policies ("keep study data for 365 days because my program runs a
 *     year") into pure, deterministic purge decisions.
 *
 * Crypto follows `encryption.ts`: WebCrypto via `globalThis.crypto.subtle`,
 * passphrases as raw key material, base64/hex on the wire, and failures that
 * say what happened without becoming an oracle.
 */

import { decryptJson, encryptJson } from "./encryption.js";
import type { EncryptedBlob } from "./encryption.js";
import type { PulseEvent, SourceId } from "../events/schema.js";

function subtle(): SubtleCrypto {
  const crypto = globalThis.crypto;
  if (!crypto?.subtle) {
    throw new Error("WebCrypto is unavailable; Pulse cannot sign or hash in this environment");
  }
  return crypto.subtle;
}

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/**
 * Short identifier for a key: SHA-256 of the raw key material, truncated to
 * the first 16 hex chars.
 *
 * The full hash is unnecessary for identification and the truncation keeps
 * logs short; crucially the output is a *digest* — it never reveals the key,
 * and two keys collide on an id only with ~2^-64 likelihood, which for a UI
 * label is acceptable. Async because WebCrypto digests are.
 */
export async function keyIdOf(key: string): Promise<string> {
  const digest = await subtle().digest("SHA-256", new TextEncoder().encode(key) as unknown as BufferSource);
  return toHex(new Uint8Array(digest)).slice(0, 16);
}

// ---------------------------------------------------------------------------
// 1. Key rotation
// ---------------------------------------------------------------------------

/**
 * One stored record. The envelope is exactly the `EncryptedBlob` shape that
 * `encryption.ts` persists — this module deliberately does not invent a
 * parallel container or embed key ids in the envelope; the mapping from key
 * material to `keyId` lives with the caller's rotation log instead.
 */
export interface EncryptedRecord {
  id: string;
  blob: EncryptedBlob;
}

/** Audit trail row for one successfully rotated record. */
export interface RotationLogEntry {
  /** The record that was rotated (matches `EncryptedRecord.id`). */
  id: string;
  rotatedAt: string;
  fromKeyId: string;
  toKeyId: string;
}

export interface RotationFailure {
  id: string;
  reason: string;
}

export interface KeyRotationResult {
  /**
   * Per-item status, not all-or-nothing: a batch where one record is corrupt
   * would otherwise force the caller to either discard every successfully
   * re-encrypted record or lose the error detail. Callers who want atomicity
   * simply refuse to persist when `failed.length > 0`; the input is never
   * mutated, so a refused rotation leaves the originals untouched either way.
   */
  rotated: EncryptedRecord[];
  failed: RotationFailure[];
  /** One entry per rotated record, in input order. */
  log: RotationLogEntry[];
}

/**
 * Decrypts each record with `fromKey` and re-encrypts the plaintext with
 * `toKey`, producing brand-new record objects.
 *
 * Every re-encryption gets a fresh salt and IV (inherited from
 * `encryptJson`), so ciphertexts change even where plaintexts repeat. A
 * record that cannot be decrypted — wrong passphrase era, corrupted
 * ciphertext — lands in `failed` with its reason and never blocks the rest
 * of the batch.
 */
export async function rotateKey(
  records: readonly EncryptedRecord[],
  fromKey: string,
  toKey: string,
  options: { now?: () => number } = {},
): Promise<KeyRotationResult> {
  const now = options.now ?? Date.now;
  const fromKeyId = await keyIdOf(fromKey);
  const toKeyId = await keyIdOf(toKey);

  const rotated: EncryptedRecord[] = [];
  const failed: RotationFailure[] = [];
  const log: RotationLogEntry[] = [];

  for (const record of records) {
    try {
      const plaintext = await decryptJson<unknown>(record.blob, fromKey);
      const blob = await encryptJson(plaintext, toKey);
      rotated.push({ ...record, blob });
      log.push({ id: record.id, rotatedAt: new Date(now()).toISOString(), fromKeyId, toKeyId });
    } catch (error) {
      failed.push({ id: record.id, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  return { rotated, failed, log };
}

// ---------------------------------------------------------------------------
// 2. Export tamper evidence
// ---------------------------------------------------------------------------

/**
 * Canonical JSON: object keys sorted lexicographically at every depth, no
 * insignificant whitespace, array order preserved.
 *
 * Naive `JSON.stringify` serialises properties in *insertion* order, so the
 * same logical object can produce different strings depending on how it was
 * constructed or what round-tripped it through a parser. An HMAC over such a
 * string would reject a byte-identical-in-meaning payload merely because its
 * keys arrived in a different order. Sorting keys makes the serialisation a
 * function of the *value*, which is the property a signature needs. Arrays
 * keep their order because element position is meaningful data. Keys sort by
 * UTF-16 code unit (`Array.prototype.sort`'s default), not `localeCompare`,
 * so the order is identical on every machine regardless of locale.
 */
export function canonicalise(value: unknown): string {
  return JSON.stringify(canonicalForm(value));
}

function canonicalForm(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalForm);
  if (value !== null && typeof value === "object") {
    const source = value as Record<string, unknown>;
    const ordered: Record<string, unknown> = {};
    for (const key of Object.keys(source).sort()) ordered[key] = canonicalForm(source[key]);
    return ordered;
  }
  return value;
}

export interface SignedExport<T = unknown> {
  payload: T;
  /** Lowercase hex HMAC-SHA-256 over `canonicalise(payload)`. */
  mac: string;
  alg: "hmac-sha256";
  keyId: string;
  signedAt: string;
}

export interface ExportVerification {
  valid: boolean;
  reason: string | null;
}

async function hmacHex(payload: unknown, key: string): Promise<string> {
  const hmacKey = await subtle().importKey(
    "raw",
    new TextEncoder().encode(key) as unknown as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await subtle().sign("HMAC", hmacKey, new TextEncoder().encode(canonicalise(payload)) as unknown as BufferSource);
  return toHex(new Uint8Array(mac));
}

/** Constant-time hex comparison: folds length and content into one flag so early exits do not leak where a forgery diverged. */
function hexEquals(a: string, b: string): boolean {
  const length = Math.max(a.length, b.length);
  let difference = a.length ^ b.length;
  for (let i = 0; i < length; i += 1) {
    difference |= (a.charCodeAt(i) | 0) ^ (b.charCodeAt(i) | 0);
  }
  return difference === 0;
}

const HEX_64_RE = /^[0-9a-f]{64}$/;

/**
 * Signs an export payload. The MAC covers the payload only; `alg` and
 * `keyId` are carried alongside it but verified structurally on the way back
 * in (an algorithm downgrade or a swapped key id is caught by the literal
 * checks in `verifyExport`, not by the MAC itself).
 */
export async function signExport<T>(
  exportObj: T,
  key: string,
  options: { now?: () => number } = {},
): Promise<SignedExport<T>> {
  const now = options.now ?? Date.now;
  return {
    payload: exportObj,
    mac: await hmacHex(exportObj, key),
    alg: "hmac-sha256",
    keyId: await keyIdOf(key),
    signedAt: new Date(now()).toISOString(),
  };
}

/**
 * Checks a signed export. Ordered so each failure mode gets a distinct,
 * honest reason: malformed envelope → unsupported algorithm → wrong key →
 * truncated/garbled MAC → payload does not match. Verification never throws
 * for a *verification* failure; throwing is reserved for a missing WebCrypto.
 */
export async function verifyExport(signed: unknown, key: string): Promise<ExportVerification> {
  if (typeof signed !== "object" || signed === null) {
    return { valid: false, reason: "Not a signed export envelope" };
  }
  const envelope = signed as Partial<SignedExport>;
  if (envelope.payload === undefined || typeof envelope.mac !== "string" || typeof envelope.alg !== "string" || typeof envelope.keyId !== "string") {
    return { valid: false, reason: "Signed export is missing required fields" };
  }
  if (envelope.alg !== "hmac-sha256") {
    return { valid: false, reason: `Unsupported signature algorithm "${envelope.alg}"` };
  }
  if (envelope.keyId !== (await keyIdOf(key))) {
    return { valid: false, reason: "Signature was made with a different key" };
  }
  if (!HEX_64_RE.test(envelope.mac)) {
    return { valid: false, reason: "Message authentication code is truncated or malformed" };
  }
  const expected = await hmacHex(envelope.payload, key);
  if (!hexEquals(expected, envelope.mac)) {
    return { valid: false, reason: "Payload does not match its signature" };
  }
  return { valid: true, reason: null };
}

// ---------------------------------------------------------------------------
// 3. Retention policies
// ---------------------------------------------------------------------------

/**
 * A human-stated retention rule. `basis` is the justification shown in the
 * settings screen and audit log — a policy without a stated reason is
 * rejected outright, because silent deletion schedules are how data loss
 * gets normalised.
 */
export interface RetentionPolicy {
  /** Exact source id, or `"*"` as the fallback for every other source. */
  sourceId: SourceId | "*";
  keepDays: number;
  basis: string;
}

export interface RetentionOutcome {
  kept: PulseEvent[];
  expired: PulseEvent[];
  perSource: Record<string, { kept: number; expired: number }>;
  summary: string;
}

/**
 * Event types the wildcard policy is never allowed to expire.
 *
 * Free-form journal entries are the one category users consistently regret
 * auto-deleting, and a blanket `"*"` rule is exactly how a quiet config
 * sweep deletes a year of reflections nobody meant to touch. The escape
 * hatch is deliberate and visible: a policy must name the source itself to
 * expire these. PINNED CHOICE: protection attaches to the event *type*
 * (content-shaped) while the override attaches to the *source* (consent-
 * shaped) — naming a source is an explicit act, matching a type prefix
 * would be pattern magic.
 */
export const PROTECTED_EVENT_TYPES = ["reflect.entry"] as const;

const LOCAL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MS_PER_DAY = 86_400_000;

/** Days from `fromDate` to `toDate` (negative when `fromDate` is later), computed on UTC calendar days so DST can never skew a count. */
function ageInDays(fromDate: string, toDate: string): number {
  const parse = (date: string): number => {
    if (!LOCAL_DATE_RE.test(date)) throw new Error(`Date "${date}" must be YYYY-MM-DD`);
    const [year, month, day] = date.split("-").map(Number);
    return Date.UTC(year!, month! - 1, day!) / MS_PER_DAY;
  };
  return parse(toDate) - parse(fromDate);
}

export function addDays(date: string, days: number): string {
  if (!LOCAL_DATE_RE.test(date)) throw new Error(`Date "${date}" must be YYYY-MM-DD`);
  const [year, month, day] = date.split("-").map(Number);
  const shifted = new Date(Date.UTC(year!, month! - 1, day! + days));
  return shifted.toISOString().slice(0, 10);
}

function assertValidPolicies(policies: readonly RetentionPolicy[]): void {
  if (policies.length === 0) throw new Error("Retention requires at least one policy");
  for (const policy of policies) {
    if (typeof policy.sourceId !== "string" || policy.sourceId.length === 0) {
      throw new Error("Retention policy must name a source or \"*\"");
    }
    if (!Number.isInteger(policy.keepDays) || policy.keepDays <= 0) {
      throw new Error(`Retention policy for ${policy.sourceId}: keepDays must be a positive integer`);
    }
    if (typeof policy.basis !== "string" || policy.basis.trim().length === 0) {
      throw new Error(`Retention policy for ${policy.sourceId}: a stated basis is required`);
    }
  }
}

/**
 * Splits events into kept and expired.
 *
 * PURE: reads its inputs, builds new arrays, mutates nothing.
 *
 * Boundary rule, PINNED: an event expires iff
 * `today − event.localDate > keepDays` **in whole calendar days** — an event
 * exactly `keepDays` days old is *kept* (it reaches its keep-day birthday
 * today and leaves the window tomorrow). So with `keepDays = 30` and today =
 * 2025-07-01, an event dated 2025-06-01 stays and one dated 2025-05-31 goes.
 * Matching is exact-source-first with `"*"` as fallback; among duplicate
 * policies for the same source the *first listed wins*, so appending a
 * stricter rule cannot quietly tighten an earlier one. Sources with no
 * matching policy are kept — absence of a rule never deletes anything.
 */
export function applyRetention(
  events: readonly PulseEvent[],
  policies: readonly RetentionPolicy[],
  today: string,
): RetentionOutcome {
  assertValidPolicies(policies);

  const specific = new Map<string, RetentionPolicy>();
  let wildcard: RetentionPolicy | null = null;
  for (const policy of policies) {
    if (policy.sourceId === "*") wildcard ??= policy;
    else specific.set(policy.sourceId, specific.get(policy.sourceId) ?? policy);
  }

  const kept: PulseEvent[] = [];
  const expired: PulseEvent[] = [];
  const perSource: Record<string, { kept: number; expired: number }> = {};

  for (const event of events) {
    const policy = specific.get(String(event.source)) ?? wildcard;
    const bucket = perSource[String(event.source)] ?? { kept: 0, expired: 0 };

    const protectedByWildcard = policy?.sourceId === "*" && (PROTECTED_EVENT_TYPES as readonly string[]).includes(event.type);
    if (policy && !protectedByWildcard && ageInDays(event.localDate, today) > policy.keepDays) {
      expired.push(event);
      bucket.expired += 1;
    } else {
      kept.push(event);
      bucket.kept += 1;
    }
    perSource[String(event.source)] = bucket;
  }

  const sourceCount = Object.keys(perSource).length;
  const summary =
    expired.length === 0
      ? `Nothing is due for deletion; all ${kept.length} events sit within their retention window across ${sourceCount} source${sourceCount === 1 ? "" : "s"}.`
      : `${expired.length} of ${events.length} events are due for deletion (${policyCountLabel(policies)} active); ${kept.length} remain within their window across ${sourceCount} source${sourceCount === 1 ? "" : "s"}.`;

  return { kept, expired, perSource, summary };
}

function policyCountLabel(policies: readonly RetentionPolicy[]): string {
  return `${policies.length} polic${policies.length === 1 ? "y" : "ies"}`;
}

// ---------------------------------------------------------------------------
// 4. Expiry schedule
// ---------------------------------------------------------------------------

export interface ScheduledExpiry {
  sourceId: SourceId | "*";
  keepDays: number;
  /**
   * The next calendar date on which this policy *could* purge something,
   * assuming data keeps arriving up to today: an event dated today first
   * exceeds `keepDays` on `today + keepDays + 1` (it survives its
   * keep-day birthday by the pinned boundary rule above). Deterministic and
   * wall-clock free — derived purely from the policy and `today`.
   */
  nextPurge: string;
}

/**
 * Next purge date per policy, named sources first, `"*"` last. Same input,
 * same output, forever.
 */
export function expirySchedule(policies: readonly RetentionPolicy[], today: string): ScheduledExpiry[] {
  assertValidPolicies(policies);
  return [...policies]
    .map((policy) => ({
      sourceId: policy.sourceId,
      keepDays: policy.keepDays,
      nextPurge: addDays(today, policy.keepDays + 1),
    }))
    .sort((a, b) => {
      if (a.sourceId === "*") return 1;
      if (b.sourceId === "*") return -1;
      return a.sourceId.localeCompare(b.sourceId);
    });
}
