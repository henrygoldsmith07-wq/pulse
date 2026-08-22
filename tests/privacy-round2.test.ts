/**
 * Privacy round 2 tests.
 *
 * These pin the promises the second privacy wave makes: an audit ledger
 * whose hash chain catches any single flipped byte at exactly the entry
 * where it happened, per-field sensitivity that fails closed on unknown
 * names, envelope migration that never re-encrypts and is therefore safe to
 * run twice, and a recovery kit whose serialised form provably carries no
 * key material.
 *
 * All dates are pinned strings; every crypto call is awaited. Nothing here
 * reads the wall clock.
 */

import { describe, expect, it } from "vitest";
import {
  AUDIT_ACTIONS,
  MAX_META_VALUE_LENGTH,
  PrivacyAuditLog,
  auditActionLabel,
  createMemoryAuditAdapter,
  isAuditAction,
  type AuditAction,
  type AuditEntry,
} from "../src/privacy/audit.js";
import { applySensitivity, classifyField, sensitivityReport, tierRank, type SensitivityOverrides } from "../src/privacy/sensitivity.js";
import {
  CURRENT_ENVELOPE_VERSION,
  envelopeVersionOf,
  migrateAll,
  migrateEnvelope,
  recoveryKit,
  type VersionedRecord,
} from "../src/privacy/migrate.js";
import { decryptJson, encryptJson } from "../src/privacy/encryption.js";
import { keyIdOf } from "../src/privacy/lifecycle.js";

const clock = (): number => Date.parse("2025-07-01T12:00:00Z");

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

describe("PrivacyAuditLog", () => {
  /** Seeds a three-entry log (consent granted, consent revoked with meta, export created) and returns its entries. */
  async function seededEntries(): Promise<AuditEntry[]> {
    const log = new PrivacyAuditLog(null, { now: clock });
    await log.append("consent.granted", { kind: "source", id: "revise" });
    await log.append("consent.revoked", { kind: "source", id: "reflect" }, { source: "reflect", count: 3 });
    await log.append("export.created", null, { format: "pulse-export" });
    return log.list();
  }

  async function logFromEntries(entries: readonly AuditEntry[]): Promise<PrivacyAuditLog> {
    const adapter = createMemoryAuditAdapter();
    await adapter.replaceAll(entries);
    const log = new PrivacyAuditLog(adapter);
    await log.load();
    return log;
  }

  it("auto-assigns sequence numbers, timestamps and the hash chain", async () => {
    const entries = await seededEntries();
    expect(entries.map((entry) => entry.seq)).toEqual([1, 2, 3]);
    expect(entries.every((entry) => entry.at === "2025-07-01T12:00:00.000Z")).toBe(true);
    expect(entries[0]!.prevHash).toBeNull();
    expect(entries[1]!.prevHash).toBe(entries[0]!.hash);
    expect(entries[2]!.prevHash).toBe(entries[1]!.hash);
    for (const entry of entries) {
      expect(entry.hash).toMatch(/^[0-9a-f]{64}$/);
      // Hashes differ across entries — identical bodies would be suspicious.
      expect(new Set(entries.map((e) => e.hash)).size).toBe(entries.length);
    }
  });

  it("verifies a clean chain and an empty ledger", async () => {
    const fresh = await logFromEntries(await seededEntries());
    await expect(fresh.verifyChain()).resolves.toEqual({ valid: true, brokenAt: null, length: 3 });

    const empty = new PrivacyAuditLog();
    await expect(empty.verifyChain()).resolves.toEqual({ valid: true, brokenAt: null, length: 0 });
  });

  it("breaks verification at exactly the seq of any flipped byte", async () => {
    const entries = await seededEntries();

    type Mutation = (entries: AuditEntry[]) => void;
    const mutations: Mutation[] = [
      (all) => { all[0]!.at = "2025-07-01T12:01:00.000Z"; },
      (all) => { all[1]!.action = "consent.grantex" as AuditAction; },
      (all) => { all[1]!.subjectId = "refleat"; },
      (all) => { all[1]!.hash = `${all[1]!.hash.slice(0, -1)}${all[1]!.hash.endsWith("f") ? "e" : "f"}`; },
      (all) => { all[2]!.prevHash = `0${all[2]!.prevHash!.slice(1)}`; },
      (all) => {
        const meta = (all[2] as AuditEntry & { meta?: Record<string, unknown> }).meta;
        if (meta && meta.format !== undefined) meta.format = "pulse-export-tampered";
      },
    ];

    // Expected break points, mutation by mutation: entries 0..5 touch
    // seq 1's timestamp, seq 2's action / subject / hash, and seq 3's
    // linkage / metadata.
    const expectedBreaks = [1, 2, 2, 2, 3, 3];
    for (const [index, mutate] of mutations.entries()) {
      const tampered = JSON.parse(JSON.stringify(entries)) as AuditEntry[];
      mutate(tampered);
      const verdict = await (await logFromEntries(tampered)).verifyChain();
      expect(verdict.valid, `mutation ${index}`).toBe(false);
      expect(verdict.brokenAt, `mutation ${index}`).toBe(expectedBreaks[index]);
    }
  });

  it("detects a deleted middle entry via sequence continuity", async () => {
    const entries = await seededEntries();
    const deleted = entries.filter((entry) => entry.seq !== 2);
    const verdict = await (await logFromEntries(deleted)).verifyChain();
    expect(verdict.valid).toBe(false);
    // The survivor recorded as seq 3 now sits where seq 2 belongs.
    expect(verdict.brokenAt).toBe(3);
  });

  it("drops hostile meta keys and keeps only allowlisted ones", async () => {
    const log = new PrivacyAuditLog(null, { now: clock });
    const entry = await log.append("sync.completed", { kind: "sync", id: "s-9" }, {
      source: "revise",
      notes: "user said something private",
      narrative: "long story about their week",
      evil_key: "<script>alert(1)</script>",
    });
    expect(entry.meta).toEqual({ source: "revise" });
    expect(JSON.stringify(log.list())).not.toMatch(/private|script|narrative/);
  });

  it("truncates over-long values to the cap with a visible marker and drops non-primitives", async () => {
    const log = new PrivacyAuditLog(null, { now: clock });
    const long = "k".repeat(200);
    const entry = await log.append("key.rotated", { kind: "key", id: "abc" }, {
      keyId: long,
      count: Number.NaN,
      windowDays: 30,
      nested: { deep: "object values are not metadata" },
    });
    expect(entry.meta!.keyId).toHaveLength(MAX_META_VALUE_LENGTH);
    expect(entry.meta!.keyId).toBe(`${long.slice(0, MAX_META_VALUE_LENGTH - 1)}…`);
    expect(entry.meta!.windowDays).toBe(30);
    expect(entry.meta).not.toHaveProperty("count");
    expect(entry.meta).not.toHaveProperty("nested");
  });

  it("makes free text structurally impossible in the persisted form", async () => {
    const log = new PrivacyAuditLog(null, { now: clock });
    const confession = "I have been struggling badly lately and this journal entry says so at length ".repeat(3);
    await log.append("export.created", null, { source: confession.slice(0, 40), count: 7 });
    await log.append("retention.purged", null, { source: confession });
    const serialised = JSON.stringify(log.list());
    // The full confession survives nowhere; only capped, marked fragments may.
    expect(serialised).not.toContain(confession);
    for (const entry of log.list()) {
      for (const value of Object.values(entry.meta ?? {})) {
        if (typeof value === "string") expect(value.length).toBeLessThanOrEqual(MAX_META_VALUE_LENGTH);
        if (typeof value === "number") expect(Number.isFinite(value)).toBe(true);
      }
      expect(Object.keys(entry.meta ?? {}).every((key) => ["source", "count", "format", "keyId", "windowDays"].includes(key))).toBe(
        true,
      );
    }
  });

  it("enforces the closed action union at runtime as well as compile time", async () => {
    expect(isAuditAction("consent.granted")).toBe(true);
    expect(isAuditAction("ledger.cleared")).toBe(true);
    expect(isAuditAction("export.deleted")).toBe(false);
    expect(isAuditAction(42)).toBe(false);

    const log = new PrivacyAuditLog(null, { now: clock });
    await expect(log.append("export.deleted" as unknown as Parameters<typeof log.append>[0])).rejects.toThrow(
      /Unknown audit action/,
    );
  });

  it("persists through an adapter and reloads as a verifiable chain", async () => {
    const adapter = createMemoryAuditAdapter();
    const first = new PrivacyAuditLog(adapter, { now: clock });
    await first.append("consent.granted", { kind: "source", id: "habit" });
    await first.append("key.rotated", { kind: "key", id: "ff00" }, { keyId: "ff00" });

    const second = new PrivacyAuditLog(adapter);
    await second.load();
    expect(second.list()).toEqual(first.list());
    await expect(second.verifyChain()).resolves.toEqual({ valid: true, brokenAt: null, length: 2 });

    await second.append("ledger.cleared", null);
    const third = new PrivacyAuditLog(createMemoryAuditAdapter());
    const reloaded = new PrivacyAuditLog(adapter);
    await reloaded.load();
    expect(reloaded.list()).toHaveLength(3);
    await expect(reloaded.verifyChain()).resolves.toMatchObject({ valid: true });
    expect(third.list()).toHaveLength(0);
  });

  it("labels every action for UI rendering, uniquely", () => {
    const labels = AUDIT_ACTIONS.map(auditActionLabel);
    expect(labels.every((label) => label.length > 0)).toBe(true);
    expect(new Set(labels).size).toBe(AUDIT_ACTIONS.length);
  });
});

// ---------------------------------------------------------------------------
// Sensitivity classification
// ---------------------------------------------------------------------------

describe("sensitivity", () => {
  it("classifies documented defaults per field", () => {
    expect(classifyField("reflect", "notes")).toBe("special");
    expect(classifyField("reflect", "mood_narrative")).toBe("special");
    // Mood prose is special from any source, not just journaling ones.
    expect(classifyField("garmin", "mood_note")).toBe("special");
    expect(classifyField("revise", "email")).toBe("sensitive");
    expect(classifyField("habit", "account_id")).toBe("sensitive");
    expect(classifyField("chrono", "location")).toBe("sensitive");
    expect(classifyField("revise", "accuracy")).toBe("internal");
    expect(classifyField("whoop", "timezone")).toBe("internal");
    expect(classifyField("apple-health", "device_model")).toBe("internal");
    expect(classifyField("revise", "summary_count")).toBe("public");
    expect(classifyField("habit", "aggregate_streak")).toBe("public");
  });

  it("fails closed on unknown fields", () => {
    expect(classifyField("revise", "some_brand_new_connector_field")).toBe("sensitive");
    expect(tierRank("public")).toBeLessThan(tierRank("internal"));
    expect(tierRank("internal")).toBeLessThan(tierRank("sensitive"));
    expect(tierRank("sensitive")).toBeLessThan(tierRank("special"));
  });

  it("lets overrides merge over defaults, precisely or bare", () => {
    const overrides: SensitivityOverrides = { "revise.notes": "internal", email: "public" };
    expect(classifyField("revise", "notes", overrides)).toBe("internal");
    // The precise override does not leak into other sources…
    expect(classifyField("reflect", "notes", overrides)).toBe("special");
    // …while the bare override applies everywhere.
    expect(classifyField("reflect", "email", overrides)).toBe("public");
    expect(classifyField("rapport", "email", overrides)).toBe("public");
  });

  it("applies ceiling ordering correctly and redacts into a copy", () => {
    const record: Record<string, unknown> = {
      source: "reflect",
      summary_count: 5,
      accuracy: 0.8,
      email: "me@example.com",
      notes: "private thought",
      unknown_thing: true,
    };
    const snapshot = JSON.stringify(record);

    // Ladder from the top down: each lower ceiling sheds exactly one more tier.
    expect(Object.keys(applySensitivity(record, { ceiling: "public" }))).toEqual(["summary_count"]);
    expect(Object.keys(applySensitivity(record, { ceiling: "internal" })).sort()).toEqual(["accuracy", "summary_count"]);
    expect(Object.keys(applySensitivity(record, { ceiling: "sensitive" })).sort()).toEqual([
      "accuracy",
      "email",
      "source",
      "summary_count",
      "unknown_thing",
    ]);
    expect(Object.keys(applySensitivity(record, { ceiling: "special" })).sort()).toEqual([
      "accuracy",
      "email",
      "notes",
      "source",
      "summary_count",
      "unknown_thing",
    ]);

    // The input record was never mutated.
    expect(JSON.stringify(record)).toBe(snapshot);
  });

  it("reports per-source × tier counts correctly on a crafted mix", () => {
    const events = [
      { source: "revise", accuracy: 0.8, occurred_at: "2025-06-15T15:00:00Z", timezone: "UTC", summary_count: 10 },
      { source: "revise", accuracy: 0.9, timezone: "UTC" },
      { source: "reflect", mood_note: "rough day", mood: 6, email: "a@b.c" },
    ];
    expect(sensitivityReport(events)).toEqual([
      {
        source: "reflect",
        counts: { public: 0, internal: 1, sensitive: 1, special: 1 },
        total: 3,
      },
      {
        source: "revise",
        counts: { public: 1, internal: 5, sensitive: 0, special: 0 },
        total: 6,
      },
    ]);
  });
});

// ---------------------------------------------------------------------------
// Envelope migration & recovery kit
// ---------------------------------------------------------------------------

describe("migrateEnvelope / migrateAll", () => {
  const LEGACY_KEY = "legacy-passphrase";

  async function legacyRecord(id: string, payload: unknown): Promise<VersionedRecord> {
    return { id, blob: await encryptJson(payload, LEGACY_KEY) };
  }

  it("wraps v1 envelopes as v2 with byte-identical inner blobs and exact plaintext round-trip", async () => {
    const payload = { mood: 7, notes: "felt steady today" };
    const original = await encryptJson(payload, LEGACY_KEY);
    expect(envelopeVersionOf(original)).toBe(1);

    const migrated = await migrateEnvelope(original, { keysByVersion: { 1: LEGACY_KEY } });
    expect(envelopeVersionOf(migrated)).toBe(CURRENT_ENVELOPE_VERSION);
    expect(migrated.v).toBe(2);
    expect(migrated.alg).toBe("aes-gcm");
    expect(migrated.keyId).toBe(await keyIdOf(LEGACY_KEY));
    expect(migrated.blob).toEqual(original); // Inner blob untouched — migration binds metadata only.

    // Plaintext survives exactly through both handles.
    expect(await decryptJson(migrated.blob, LEGACY_KEY)).toEqual(payload);
  });

  it("is idempotent: migrating a current envelope is an identity no-op", async () => {
    const original = await encryptJson({ a: 1 }, LEGACY_KEY);
    const once = await migrateEnvelope(original, { keysByVersion: { 1: LEGACY_KEY } });
    const twice = await migrateEnvelope(once, { keysByVersion: { 1: LEGACY_KEY } });
    expect(twice).toBe(once);
    expect(twice).toEqual(once);
  });

  it("lands corrupt items in failed with reasons while the rest migrate", async () => {
    const good1 = await legacyRecord("r1", { n: 1 });
    const good2 = await legacyRecord("r2", { n: 2 });
    const corruptBlob = await encryptJson({ n: 3 }, LEGACY_KEY);
    const corrupt = {
      id: "r-broken",
      blob: { ...corruptBlob, ciphertext: `${corruptBlob.ciphertext.slice(0, -4)}AAAA` },
    };

    const result = await migrateAll([good1, good2, corrupt], { keysByVersion: { 1: LEGACY_KEY } });
    expect(result.migrated.map((record) => record.id)).toEqual(["r1", "r2"]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.id).toBe("r-broken");
    expect(result.failed[0]!.reason).toMatch(/altered/i);
  });

  it("fails honestly when the version's key is missing or wrong, originals intact", async () => {
    const record = await legacyRecord("r1", { n: 1 });
    const snapshot = JSON.stringify(record);

    const noKey = await migrateAll([record], { keysByVersion: {} });
    expect(noKey.failed[0]!.reason).toMatch(/No key provided for envelope version 1/);

    const wrongKey = await migrateAll([record], { keysByVersion: { 1: "wrong-passphrase" } });
    expect(wrongKey.failed[0]!.reason).toMatch(/Could not decrypt/);

    expect(JSON.stringify(record)).toBe(snapshot);
  });

  it("counts bulk migration by detected source version and final version", async () => {
    const currentBlob = await encryptJson({ already: "v2" }, LEGACY_KEY);
    const current = {
      id: "r-current",
      blob: {
        format: "pulse-encrypted" as const,
        v: 2 as const,
        keyId: await keyIdOf(LEGACY_KEY),
        alg: "aes-gcm" as const,
        blob: currentBlob,
      },
    };
    const batch = [await legacyRecord("r1", { n: 1 }), await legacyRecord("r2", { n: 2 }), current, { id: "r-junk", blob: { hello: "world" } }];

    const result = await migrateAll(batch, { keysByVersion: { 1: LEGACY_KEY } });
    expect(result.counts.fromVersions).toEqual({ "1": 2, "2": 1, unknown: 1 });
    expect(result.counts.toVersions).toEqual({ "2": 3 });
    expect(result.failed.map((failure) => failure.id)).toEqual(["r-junk"]);
    // Already-current records come back as the identity, not copies.
    expect(result.migrated.find((record) => record.id === "r-current")!.blob).toBe(current.blob);
  });
});

describe("recoveryKit", () => {
  it("lists stable key ids, deduplicates, and never leaks raw key material", async () => {
    const keyA = "correct-horse-material-9137";
    const keyB = "ocean-staple-fortress-2468";
    const kit = await recoveryKit([keyA, keyB, keyA], { now: clock });

    expect(kit.createdAt).toBe("2025-07-01T12:00:00.000Z");
    expect(kit.kits).toHaveLength(2); // Duplicate key collapses to one entry.
    expect(kit.kits[0]!.keyId).toBe(await keyIdOf(keyA));
    expect(kit.kits[1]!.keyId).toBe(await keyIdOf(keyB));

    const serialised = JSON.stringify(kit);
    for (const raw of [keyA, keyB]) {
      expect(serialised).not.toContain(raw);
    }
    expect(kit.policy).toMatch(/unrecoverable BY DESIGN/i);
    expect(kit.policy).toMatch(/no escrow/i);
    expect(kit.policy).toMatch(/no backdoor/i);
    expect(kit.kits[0]!.fingerprintNote).toMatch(/SHA-256/);
  });
});
