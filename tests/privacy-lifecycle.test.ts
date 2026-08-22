/**
 * Privacy lifecycle tests.
 *
 * Key rotation, export tamper-evidence and retention all make promises a
 * user only discovers broken when it is too late — a lost journal entry, an
 * edited export accepted as genuine. These tests pin the exact semantics:
 * which side of a keep-day boundary an event falls, that a single corrupt
 * record never poisons a rotation batch, and that any byte of payload
 * mutation invalidates a signature.
 *
 * All dates are pinned strings; nothing here reads the wall clock.
 */

import { describe, expect, it } from "vitest";
import {
  PROTECTED_EVENT_TYPES,
  applyRetention,
  addDays,
  canonicalise,
  expirySchedule,
  keyIdOf,
  rotateKey,
  signExport,
  verifyExport,
  type EncryptedRecord,
  type RetentionPolicy,
  type SignedExport,
} from "../src/privacy/lifecycle.js";
import { decryptJson, encryptJson } from "../src/privacy/encryption.js";
import { normaliseEvent, type NormaliseContext } from "../src/events/normalise.js";
import type { PulseEvent } from "../src/events/schema.js";

const clock = (): number => Date.parse("2025-07-01T12:00:00Z");
const TODAY = "2025-07-01";

function ctx(source: string): NormaliseContext {
  return { connectorId: source, connectorVersion: "1.0.0", syncId: "s", ingestMode: "live", timezone: "UTC", now: clock };
}

function eventOn(id: string, source: string, localDate: string, options: { type?: string; category?: "study" | "reflection" | "exercise" } = {}): PulseEvent {
  const type = options.type ?? "revise.attempt";
  return normaliseEvent(
    {
      source,
      sourceEventId: id,
      type,
      category: options.category ?? (type === "reflect.entry" ? "reflection" : "study"),
      occurredAt: `${localDate}T12:00:00Z`,
      metrics: { accuracy: 0.8 },
    },
    ctx(source),
  );
}

/** Event ids are hashes of the dedupe key; assert on the verbatim sourceEventId instead. */
const idsOf = (events: readonly PulseEvent[]): string[] => events.map((event) => event.sourceEventId);

function policy(sourceId: RetentionPolicy["sourceId"], keepDays: number, basis = "study programme runs one year"): RetentionPolicy {
  return { sourceId, keepDays, basis };
}

// ---------------------------------------------------------------------------
// Key rotation
// ---------------------------------------------------------------------------

describe("rotateKey", () => {
  async function seededRecords(): Promise<{ records: EncryptedRecord[]; payloads: unknown[] }> {
    const payloads = [{ kind: "a", value: 1 }, { kind: "b", nested: { deep: [1, 2, 3] } }];
    const blobs = await Promise.all(payloads.map((payload) => encryptJson(payload, "old-passphrase")));
    return { records: blobs.map((blob, index) => ({ id: `r${index + 1}`, blob })), payloads };
  }

  it("round-trips every record under the new passphrase", async () => {
    const { records, payloads } = await seededRecords();
    const result = await rotateKey(records, "old-passphrase", "new-passphrase", { now: clock });

    expect(result.failed).toEqual([]);
    expect(result.rotated.map((record) => record.id)).toEqual(["r1", "r2"]);
    for (const [index, record] of result.rotated.entries()) {
      expect(await decryptJson<unknown>(record.blob, "new-passphrase")).toEqual(payloads[index]);
      // Fresh salt means genuinely re-encrypted, not copied through.
      expect(record.blob.salt).not.toBe(records[index]!.blob.salt);
    }
    expect(result.log).toHaveLength(2);
    expect(result.log[0]).toMatchObject({ id: "r1", rotatedAt: "2025-07-01T12:00:00.000Z" });
    expect(result.log[0]!.fromKeyId).toBe(await keyIdOf("old-passphrase"));
    expect(result.log[0]!.toKeyId).toBe(await keyIdOf("new-passphrase"));
  });

  it("never mutates the input records", async () => {
    const { records } = await seededRecords();
    const snapshot = JSON.parse(JSON.stringify(records)) as EncryptedRecord[];

    await rotateKey(records, "old-passphrase", "new-passphrase");

    expect(JSON.parse(JSON.stringify(records))).toEqual(snapshot);
    expect(records[0]!.blob.ciphertext).toBe(snapshot[0]!.blob.ciphertext);
  });

  it("fails loudly on a corrupt record while still rotating the rest", async () => {
    const { records, payloads } = await seededRecords();
    const corrupted: EncryptedRecord = {
      id: "r-broken",
      blob: { ...records[0]!.blob, ciphertext: `${records[0]!.blob.ciphertext.slice(0, -4)}AAAA` },
    };
    const batch = [...records, corrupted];

    const result = await rotateKey(batch, "old-passphrase", "new-passphrase");

    expect(result.rotated.map((record) => record.id)).toEqual(["r1", "r2"]);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]!.id).toBe("r-broken");
    expect(result.failed[0]!.reason).toMatch(/altered/i);
    // The failed record's log entry is absent, not fabricated.
    expect(result.log.some((entry) => entry.id === "r-broken")).toBe(false);
    expect(await decryptJson<unknown>(result.rotated[1]!.blob, "new-passphrase")).toEqual(payloads[1]);
  });

  it("derives key ids as short digests that are never the key material", async () => {
    const id = await keyIdOf("hunter2");
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(id).not.toContain("hunter2");
    expect(id).not.toBe("hunter2");
    // Stable across calls, distinct across keys.
    expect(await keyIdOf("hunter2")).toBe(id);
    expect(await keyIdOf("hunter3")).not.toBe(id);
  });
});

// ---------------------------------------------------------------------------
// Export tamper evidence
// ---------------------------------------------------------------------------

describe("signExport / verifyExport", () => {
  const KEY = "export-signing-key";

  function samplePayload(): Record<string, unknown> {
    return {
      format: "pulse-export",
      counts: { events: 2 },
      tags: ["alpha", "beta"],
      events: [
        { id: "e1", metrics: { accuracy: 0.8 }, notes: "felt sharp today" },
        { id: "e2", metrics: { accuracy: 0.6 }, notes: null },
      ],
    };
  }

  async function signed(): Promise<SignedExport> {
    return signExport(samplePayload(), KEY, { now: clock });
  }

  it("round-trips a signature to a valid verification", async () => {
    const envelope = await signed();
    expect(envelope.alg).toBe("hmac-sha256");
    expect(envelope.keyId).toBe(await keyIdOf(KEY));
    expect(envelope.mac).toMatch(/^[0-9a-f]{64}$/);

    const verdict = await verifyExport(envelope, KEY);
    expect(verdict.valid).toBe(true);
    expect(verdict.reason).toBeNull();
  });

  it("rejects tampering with any nested field", async () => {
    const envelope = await signed();
    const mutations: Array<(payload: Record<string, unknown>) => void> = [
      (payload) => { payload.counts = { events: 3 }; },
      (payload) => { (payload.events as Record<string, unknown>[])[0]!.metrics = { accuracy: 0.99 }; },
      (payload) => { (payload.events as Record<string, unknown>[])[0]!.notes = "felt awful today"; },
      (payload) => { payload.exportedAt = "2024-01-01T00:00:00Z"; },
      // Reordering array elements changes meaning, so must invalidate.
      (payload) => { payload.tags = ["beta", "alpha"]; },
    ];

    for (const mutate of mutations) {
      const tampered: SignedExport = JSON.parse(JSON.stringify(envelope));
      mutate(tampered.payload as Record<string, unknown>);
      const verdict = await verifyExport(tampered, KEY);
      expect(verdict.valid).toBe(false);
      expect(verdict.reason).toMatch(/signature/i);
    }
  });

  it("rejects a truncated or garbled mac", async () => {
    const envelope = await signed();
    const verdict = await verifyExport({ ...envelope, mac: envelope.mac.slice(0, 32) }, KEY);
    expect(verdict.valid).toBe(false);
    expect(verdict.reason).toMatch(/truncated/i);
  });

  it("rejects the wrong key without leaking which part mismatched first", async () => {
    const envelope = await signed();
    const verdict = await verifyExport(envelope, "different-key");
    expect(verdict.valid).toBe(false);
    expect(verdict.reason).toMatch(/different key/i);
  });

  it("rejects an algorithm downgrade", async () => {
    const envelope = await signed();
    for (const alg of ["hmac-sha512", "md5", "sha256", ""]) {
      const verdict = await verifyExport({ ...envelope, alg }, KEY);
      expect(verdict.valid).toBe(false);
      expect(verdict.reason).toMatch(/algorithm/i);
    }
  });

  it("rejects a forged keyId on an otherwise valid envelope", async () => {
    const envelope = await signed();
    const forged = { ...envelope, keyId: "deadbeefdeadbeef" };
    const verdict = await verifyExport(forged, KEY);
    expect(verdict.valid).toBe(false);
  });

  it("treats semantically identical payloads with different key insertion order as untampered", async () => {
    const envelope = await signed();
    // Same values, different key insertion order at every depth. Array
    // element order is preserved (position is data), so elements stay put.
    const reordered = {
      events: [
        { notes: "felt sharp today", metrics: { accuracy: 0.8 }, id: "e1" },
        { notes: null, metrics: { accuracy: 0.6 }, id: "e2" },
      ],
      tags: ["alpha", "beta"],
      counts: { events: 2 },
      format: "pulse-export",
    };

    // Naive stringify would differ; the canonical form does not.
    expect(canonicalise(samplePayload())).toBe(canonicalise(reordered));

    const verdict = await verifyExport({ ...envelope, payload: reordered }, KEY);
    expect(verdict.valid).toBe(true);
    expect(verdict.reason).toBeNull();
  });

  it("documents why canonicalisation exists: raw stringify is insertion-order dependent", () => {
    const a = JSON.stringify({ b: 1, a: 2 });
    const b = JSON.stringify({ a: 2, b: 1 });
    expect(a).not.toBe(b);
    expect(canonicalise({ b: 1, a: 2 })).toBe(canonicalise({ a: 2, b: 1 }));
  });
});

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

describe("applyRetention", () => {
  it("keeps an event exactly keepDays old and expires one day older (pinned boundary rule)", () => {
    // PINNED: expire iff ageInDays(localDate, today) > keepDays. With
    // keepDays=30 and today=2025-07-01: 2025-06-01 is exactly 30 days old →
    // KEPT; 2025-05-31 is 31 days old → EXPIRED. "Keep N days" therefore
    // means "the last N calendar days inclusive of today".
    const events = [
      eventOn("edge", "revise", "2025-06-01"),
      eventOn("gone", "revise", "2025-05-31"),
      eventOn("fresh", "revise", "2025-06-15"),
    ];

    const result = applyRetention(events, [policy("*", 30)], TODAY);

    expect(idsOf(result.kept)).toEqual(["edge", "fresh"]);
    expect(idsOf(result.expired)).toEqual(["gone"]);
  });

  it("falls back to the wildcard policy and lets a specific policy override it", () => {
    const events = [
      eventOn("habit-old", "habit", "2025-06-11"), // 20 days old.
      eventOn("revise-old", "revise", "2025-06-11"), // Same age…
      eventOn("revise-new", "revise", "2025-06-30"), // 1 day old.
    ];

    // Wildcard keeps 10 days; revise explicitly keeps 100.
    const result = applyRetention(events, [policy("revise", 100), policy("*", 10)], TODAY);

    // Wildcard expires habit's 20-day-old event…
    expect(idsOf(result.expired)).toEqual(["habit-old"]);
    // …but revise's specific keepDays wins over the wildcard for its source.
    expect(idsOf(result.kept)).toEqual(["revise-old", "revise-new"]);
    expect(result.perSource["habit"]).toEqual({ kept: 0, expired: 1 });
    expect(result.perSource["revise"]).toEqual({ kept: 2, expired: 0 });
  });

  it("keeps events from sources with no matching policy, however ancient", () => {
    const events = [eventOn("orphan", "garmin", "2020-01-01")];

    const result = applyRetention(events, [policy("revise", 7)], TODAY);

    expect(result.expired).toEqual([]);
    expect(result.kept).toHaveLength(1);
  });

  it("refuses to let a wildcard expire protected event types unless the source is named", () => {
    const events = [
      eventOn("journal", "reflect", "2025-04-01", { type: PROTECTED_EVENT_TYPES[0] }),
      eventOn("study-old", "reflect", "2025-04-01", { type: "reflect.focus" }),
    ];

    // Wildcard-only: the journal survives even at 90 days old.
    const wildcardOnly = applyRetention(events, [policy("*", 30)], TODAY);
    expect(idsOf(wildcardOnly.expired)).toEqual(["study-old"]);

    // Naming the source explicitly lifts the protection.
    const named = applyRetention(events, [policy("reflect", 30)], TODAY);
    expect(idsOf(named.expired)).toEqual(["journal", "study-old"]);
  });

  it("is pure: inputs come back byte-identical and results are fresh arrays", () => {
    const events = [eventOn("a", "revise", "2025-05-01"), eventOn("b", "habit", TODAY)];
    const policies = [policy("revise", 10)];
    const eventsSnapshot = JSON.stringify(events);
    const policiesSnapshot = JSON.stringify(policies);

    const result = applyRetention(events, policies, TODAY);

    expect(JSON.stringify(events)).toBe(eventsSnapshot);
    expect(JSON.stringify(policies)).toBe(policiesSnapshot);
    expect(result.kept).not.toBe(events);
    expect(result.expired).not.toBe(events);
  });

  it("rejects policies without a stated basis or with nonsensical keepDays", () => {
    expect(() => applyRetention([], [policy("*", 30, "   ")], TODAY)).toThrow(/basis/i);
    expect(() => applyRetention([], [policy("*", 0)], TODAY)).toThrow(/keepDays/i);
    expect(() => applyRetention([], [policy("*", 1.5)], TODAY)).toThrow(/keepDays/i);
    expect(() => applyRetention([], [], TODAY)).toThrow(/at least one policy/i);
  });

  it("produces a plain-language summary with real numbers", () => {
    const events = [
      eventOn("old", "revise", "2025-05-01"),
      eventOn("new", "revise", TODAY),
    ];

    const expiring = applyRetention(events, [policy("*", 30)], TODAY);
    expect(expiring.summary).toMatch(/^1 of 2 events are due for deletion \(1 policy active\); 1 remain/);

    const quiet = applyRetention([events[1]!], [policy("*", 30)], TODAY);
    expect(quiet.summary).toMatch(/^Nothing is due for deletion; all 1 events sit within their retention window across 1 source\./);
  });
});

// ---------------------------------------------------------------------------
// Expiry schedule
// ---------------------------------------------------------------------------

describe("expirySchedule", () => {
  it("adds remaining granularity across a month boundary", () => {
    // 2025-01-31 + (28 + 1) days lands on 2025-03-01; + (1 + 1) on 2025-02-02.
    const schedule = expirySchedule(
      [policy("habit", 28), policy("*", 1)],
      "2025-01-31",
    );
    expect(schedule).toEqual([
      { sourceId: "habit", keepDays: 28, nextPurge: "2025-03-01" },
      { sourceId: "*", keepDays: 1, nextPurge: "2025-02-02" },
    ]);
  });

  it("handles leap days and year boundaries", () => {
    expect(expirySchedule([policy("*", 1)], "2024-02-27")[0]!.nextPurge).toBe("2024-02-29");
    expect(expirySchedule([policy("*", 1)], "2024-12-31")[0]!.nextPurge).toBe("2025-01-02");
  });

  it("is deterministic and sorts named sources before the wildcard", () => {
    const policies = [policy("*", 5), policy("revise", 90), policy("habit", 10)];
    const first = expirySchedule(policies, TODAY);
    const second = expirySchedule([...policies].reverse(), TODAY);
    expect(first).toEqual(second);
    expect(first.map((entry) => entry.sourceId)).toEqual(["habit", "revise", "*"]);
  });

  it("shares the retention date arithmetic helper", () => {
    expect(addDays("2025-01-31", 1)).toBe("2025-02-01");
    expect(addDays("2025-12-31", 1)).toBe("2026-01-01");
  });
});
