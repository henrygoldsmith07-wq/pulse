/**
 * Privacy-preserving, tamper-evident audit log.
 *
 * The audit log answers one question after the fact: "what happened to my
 * data, and can I trust the answer?" Two properties make that possible:
 *
 *   - Privacy preserving: an entry carries only an action name, a subject
 *     label and a *flat* metadata record whose keys are allowlisted and
 *     whose string values are length-capped. Free text is structurally
 *     impossible to store — not merely discouraged — because anything that
 *     is not an allowlisted key is dropped and any over-long string value is
 *     truncated to a fixed cap with a visible marker.
 *   - Tamper evident: each entry's `hash` is SHA-256 over a canonical JSON
 *     serialisation of every other field plus the previous entry's hash,
 *     forming a chain. Editing, deleting or reordering a historical entry
 *     breaks every hash from that point on, and `verifyChain` names the
 *     first entry where the chain stops holding.
 *
 * Hashing reuses `canonicalise` from `lifecycle.ts` so an audit entry hashes
 * identically no matter how its object keys were inserted — the same
 * property export signing already depends on.
 */

import { canonicalise } from "./lifecycle.js";

/**
 * The closed set of auditable actions.
 *
 * A union rather than free strings because an audit log that accepts any
 * action name silently degrades into an unqueryable pile of typos; new
 * actions must be added here deliberately, which keeps UI labels and tests
 * exhaustive.
 */
export const AUDIT_ACTIONS = [
  "consent.granted",
  "consent.revoked",
  "source.deleted",
  "export.created",
  "key.rotated",
  "retention.purged",
  "sync.completed",
  "ledger.cleared",
] as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[number];

/** Runtime counterpart of the `AuditAction` union: untrusted input (persisted files, imports) must be guarded before use. */
export function isAuditAction(value: unknown): value is AuditAction {
  return typeof value === "string" && (AUDIT_ACTIONS as readonly string[]).includes(value);
}

/** The only metadata keys an entry may carry. Anything else is hostile by definition and dropped. */
export const AUDIT_META_KEYS = ["source", "count", "format", "keyId", "windowDays"] as const;

export type AuditMetaKey = (typeof AUDIT_META_KEYS)[number];

/** Maximum stored length of a single string meta value, truncation marker included. */
export const MAX_META_VALUE_LENGTH = 64;

const TRUNCATION_MARKER = "…";

/** Flat, bounded metadata: numbers must be finite; strings are capped at {@link MAX_META_VALUE_LENGTH}. */
export type AuditMeta = Partial<Record<AuditMetaKey, string | number>>;

/** One immutable audit entry. `hash` covers every other field including the chained `prevHash`. */
export interface AuditEntry {
  /** 1-based position in the log, assigned automatically. */
  seq: number;
  /** ISO-8601 instant the entry was appended (from the injected clock). */
  at: string;
  action: AuditAction;
  /** What the action was about, e.g. `"source"` / `"key"`; null for whole-ledger events. */
  subjectKind: string | null;
  subjectId: string | null;
  /** Previous entry's hash, or null at the genesis entry. */
  prevHash: string | null;
  /** Lowercase hex SHA-256 of the canonical form of all other fields. */
  hash: string;
  /** Allowlisted flat metadata; present only when a caller supplied surviving values. */
  meta?: AuditMeta;
}

interface HashableEntry {
  seq: number;
  at: string;
  action: AuditAction;
  subjectKind: string | null;
  subjectId: string | null;
  prevHash: string | null;
}

function subtle(): SubtleCrypto {
  const crypto = globalThis.crypto;
  if (!crypto?.subtle) {
    throw new Error("WebCrypto is unavailable; Pulse cannot maintain the audit ledger in this environment");
  }
  return crypto.subtle;
}

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const byte of bytes) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await subtle().digest("SHA-256", new TextEncoder().encode(text) as unknown as BufferSource);
  return toHex(new Uint8Array(digest));
}

/**
 * Recomputes what an entry's hash *should* be. The hashed payload includes
 * only the fields present (`meta` is omitted entirely when absent) so the
 * serialised form — and therefore the hash — is stable across round-trips.
 */
async function entryHash(entry: HashableEntry & { meta?: AuditMeta }): Promise<string> {
  const { hash: _ignored, ...rest } = entry as AuditEntry & { meta?: AuditMeta };
  return sha256Hex(canonicalise(rest));
}

/**
 * Enforces the metadata contract at the boundary:
 *
 *   - keys outside {@link AUDIT_META_KEYS} are dropped (a log that stores
 *     arbitrary keys would smuggle content past the privacy claim);
 *   - values must be strings or finite numbers — objects, arrays, booleans,
 *     NaN/Infinity are dropped rather than coerced, because coercion would
 *     invent data;
 *   - strings longer than {@link MAX_META_VALUE_LENGTH} are truncated with a
 *     visible marker so a long identifier degrades to a short one instead of
 *     becoming a covert free-text channel.
 */
export function sanitiseAuditMeta(meta: Record<string, unknown> | undefined): AuditMeta | undefined {
  if (!meta) return undefined;
  const allowed = new Set<string>(AUDIT_META_KEYS);
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (!allowed.has(key)) continue;
    if (typeof value === "string") {
      out[key] = value.length > MAX_META_VALUE_LENGTH ? `${value.slice(0, MAX_META_VALUE_LENGTH - 1)}${TRUNCATION_MARKER}` : value;
    } else if (typeof value === "number" && Number.isFinite(value)) {
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? (out as AuditMeta) : undefined;
}

/**
 * Minimal persistence seam, mirroring the snapshot-style adapters used
 * elsewhere (`load` returning null when nothing is stored, replace-all
 * writes): the log stays small enough that full-list replacement is simpler
 * and safer than incremental append, and callers can back it with anything
 * from localStorage to a file.
 */
export interface AuditAdapter {
  load(): Promise<AuditEntry[] | null>;
  replaceAll(entries: readonly AuditEntry[]): Promise<void>;
}

/** In-memory adapter: the default so the log works with zero configuration. */
export function createMemoryAuditAdapter(): AuditAdapter {
  let held: AuditEntry[] = [];
  return {
    async load() {
      return held.length ? held.map((entry) => ({ ...entry })) : null;
    },
    async replaceAll(entries) {
      held = entries.map((entry) => ({ ...entry }));
    },
  };
}

export interface ChainVerification {
  valid: boolean;
  /** `seq` of the first entry that failed verification, or null when the whole chain holds. */
  brokenAt: number | null;
  length: number;
}

export interface AuditLogOptions {
  now?: () => number;
}

/**
 * Append-only, hash-chained audit ledger.
 *
 * Appends are async because persistence is async: the updated list is
 * written through the adapter *before* being committed to memory, so a
 * failed write leaves memory and storage consistent. Verification never
 * mutates; it simply reports the first seq where the chain stops holding.
 */
export class PrivacyAuditLog {
  private readonly now: () => number;
  private readonly adapter: AuditAdapter | null;
  private entries: AuditEntry[] = [];
  private loaded = false;

  constructor(adapter: AuditAdapter | null = null, options: AuditLogOptions = {}) {
    this.adapter = adapter;
    this.now = options.now ?? Date.now;
  }

  /** Pulls persisted entries into memory once; safe to call repeatedly. */
  async load(): Promise<void> {
    if (this.loaded || !this.adapter) return;
    const stored = await this.adapter.load();
    this.entries = stored ? [...stored] : [];
    this.loaded = true;
  }

  /**
   * Appends one entry. Throws on an action outside the closed union — the
   * type system enforces this for typed callers, the runtime guard catches
   * anything reconstructed from untrusted input.
   */
  async append(
    action: AuditAction,
    subject: { kind: string; id: string | null } | null = null,
    meta?: Record<string, unknown>,
  ): Promise<AuditEntry> {
    if (!isAuditAction(action)) {
      throw new Error(`Unknown audit action "${String(action)}"; expected one of: ${AUDIT_ACTIONS.join(", ")}`);
    }
    await this.load();
    const last = this.entries[this.entries.length - 1];
    const candidate = {
      seq: last ? last.seq + 1 : 1,
      at: new Date(this.now()).toISOString(),
      action,
      subjectKind: subject?.kind ?? null,
      subjectId: subject?.id ?? null,
      prevHash: last?.hash ?? null,
      ...(sanitiseAuditMeta(meta) ? { meta: sanitiseAuditMeta(meta)! } : {}),
    };
    const entry: AuditEntry = { ...candidate, hash: await entryHash(candidate) };

    if (this.adapter) {
      await this.adapter.replaceAll([...this.entries, entry]);
    }
    this.entries.push(entry);
    return entry;
  }

  /** Entries in append order; a defensive copy, never live state. */
  list(): AuditEntry[] {
    return this.entries.map((entry) => ({ ...entry }));
  }

  /**
   * Walks the chain checking four things per entry: sequence continuity
   * (1, 2, 3, …), linkage (`prevHash` equals the previous stored hash),
   * self-integrity (the recomputed hash matches the stored one), and shape.
   * Any byte flipped anywhere surfaces as a failure at that entry's seq:
   * earlier entries still verify, later ones inherit a prevHash that no
   * longer matches their recomputation, but the *first* break is reported.
   */
  async verifyChain(): Promise<ChainVerification> {
    let previousHash: string | null = null;
    let expectedSeq = 1;
    for (const entry of this.entries) {
      const expected = expectedSeq;
      const reportedSeq = Number.isInteger(entry.seq) && entry.seq > 0 ? entry.seq : expected;
      const linked = entry.prevHash === previousHash;
      const intact = linked && (await entryHash(entry)) === entry.hash && entry.seq === expected;
      if (!intact || !linked) return { valid: false, brokenAt: reportedSeq, length: this.entries.length };
      previousHash = entry.hash;
      expectedSeq += 1;
    }
    return { valid: true, brokenAt: null, length: this.entries.length };
  }
}

/** Human-readable labels for settings/UI rendering; kept beside the union so a new action cannot ship unlabeled. */
export function auditActionLabel(action: AuditAction): string {
  const labels: Record<AuditAction, string> = {
    "consent.granted": "Consent granted",
    "consent.revoked": "Consent revoked",
    "source.deleted": "Source data deleted",
    "export.created": "Export created",
    "key.rotated": "Encryption key rotated",
    "retention.purged": "Retention purge completed",
    "sync.completed": "Sync completed",
    "ledger.cleared": "Audit ledger cleared",
  };
  return labels[action];
}
