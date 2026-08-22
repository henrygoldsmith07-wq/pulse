/**
 * Connector fuzz battery — seeded adversarial streams through both ingest paths.
 *
 * Complements `connector-edge-matrix.test.ts` (which pins clean-data edge
 * scenarios) by attacking the ingest boundary itself. Every case feeds a
 * seeded mix of hostile records through TWO paths:
 *
 *   1. `normaliseEvent` directly, with every throw caught and counted;
 *   2. a real `defineReaderConnector` wired into Pulse.connect/sync.
 *
 * The invariants asserted on every batch, on both paths:
 *
 *   - no exception escapes the ingest boundary (rejections come back counted
 *     with reasons; the sync engine reports, it never throws);
 *   - the store never contains NaN / Infinity / non-finite numbers;
 *   - occurredAt is ISO-parseable and localDate matches timezone derivation;
 *   - re-offering the identical stream is a perfect no-op (store size and
 *     byte-identical JSON);
 *   - a fresh instance fed the same stream rebuilds byte-identically;
 *   - rejected + accepted == offered (exact accounting).
 *
 * Seeds are fixed constants chosen once (documented per case below); given a
 * seed the generator is fully deterministic via mulberry32 (src/statistics/random.js).
 */

import { describe, expect, it } from "vitest";
import { createRng, type Rng } from "../src/statistics/random.js";
import { normaliseEvent, type NormaliseContext, type RawEventInput } from "../src/events/normalise.js";
import { validateEvent, type PulseEvent } from "../src/events/schema.js";
import { MemoryEventStore } from "../src/events/store.js";
import { localDate, toInstant } from "../src/events/time.js";
import { Pulse } from "../src/pulse.js";
import { defineReaderConnector } from "../src/connectors/sdk.js";

const FUZZ_SOURCE = "fuzz-source";
const NOW_MS = Date.parse("2025-07-01T09:00:00Z");
const EXOTIC_ZONES = ["UTC", "Pacific/Chatham", "America/St_Johns", "Asia/Kathmandu", "Pacific/Apia"] as const;
/** Date's hard range edge: parses, but its ISO string fails the schema regex. */
const MAX_DATE_MS = 8_640_000_000_000_000;

interface FuzzRecord {
  /** Always-parseable instant that drives ordering and cursors only. */
  sortAt: string;
  /** Hostile payload offered verbatim to the boundary. */
  payload: Record<string, unknown>;
}

interface CaseProfile {
  name: string;
  seed: string;
  count: number;
  /** Probability a random record draws from the hostile time menu. */
  timeBias?: number;
  /** Probability a slot re-offers an earlier record verbatim. */
  dupBias?: number;
}

const CASES: CaseProfile[] = [
  { name: "missing-fields-and-nulls", seed: "fuzz:1337:missing-fields", count: 44 },
  { name: "numeric-coercion-attempts", seed: "fuzz:424242:numerics", count: 40 },
  { name: "time-madness", seed: "fuzz:90210:time-madness", count: 46, timeBias: 0.55 },
  { name: "duplicate-storm", seed: "fuzz:20250616:duplicate-storm", count: 36, dupBias: 0.35 },
  { name: "unicode-soup", seed: "fuzz:8675309:unicode-soup", count: 38 },
  { name: "hostile-identifiers", seed: "fuzz:314159:hostile-ids", count: 42 },
];

// --- generator -----------------------------------------------------------

function canonicalPayload(index: number, sortAt: string): Record<string, unknown> {
  return {
    source: FUZZ_SOURCE,
    sourceEventId: `rec-${index}`,
    type: "fuzz.reading",
    category: "wellbeing",
    occurredAt: sortAt,
    metrics: { steps: 1000 + index },
    attributes: { batch: "clean" },
  };
}

function occurredAtVariant(rng: Rng, sortAt: string): unknown {
  return rng.pick<unknown>([
    sortAt,
    sortAt,
    Date.parse(sortAt), // epoch milliseconds
    new Date(sortAt), // Date instance
    "not-a-date",
    "2025-13-45T99:99:99Z",
    "0001-01-01T00:00:00Z", // far past, still parseable
    "9999-12-31T23:59:59Z", // far future, still parseable
    MAX_DATE_MS,
    -(MAX_DATE_MS - 1),
    Number.NaN,
    Number.POSITIVE_INFINITY,
    "2025-06-10T12:00:00+05:30",
  ]);
}

function metricsVariant(rng: Rng): unknown {
  return rng.pick<unknown>([
    { steps: rng.int(30_000) },
    { steps: 100, active_minutes: 30 },
    { steps: "12.5" }, // numeric string
    { steps: null },
    { steps: undefined },
    { steps: Number.NaN },
    { steps: Number.POSITIVE_INFINITY },
    { steps: Number.NEGATIVE_INFINITY },
    // Finite negatives and absurd magnitudes pass validation by policy:
    // finiteness is the schema's line (schema.ts), ranges are the contract's.
    { steps: -120 },
    { steps: 1e308 },
    { "\u{1F3CB}\uFE0F\u200D\u2642\uFE0F steps": 5 },
    {},
    { steps: { value: 5 } },
    { steps: true },
  ]);
}

function buildPayload(rng: Rng, index: number, sortAt: string, clean: boolean, hostileTime: boolean): Record<string, unknown> {
  if (clean) return canonicalPayload(index, sortAt);

  const payload: Record<string, unknown> = {};
  const source = rng.pick<unknown>([FUZZ_SOURCE, FUZZ_SOURCE, FUZZ_SOURCE, FUZZ_SOURCE, undefined, "", "impostor-app"]);
  if (source !== undefined) payload["source"] = source;

  const id = rng.pick<unknown>([`rec-${index}`, `rec-${index}`, "", undefined, `id-\u{1F3CB}-${index}`]);
  const idUsable = typeof id === "string" && id.length > 0;
  if (id !== undefined) payload["sourceEventId"] = id;

  payload["type"] = rng.pick(["fuzz.reading", "fuzz.reading", "", "FUZZ.READING", "fuzz.reading.\u{1F3CB}"]);
  payload["category"] = rng.pick(["wellbeing", "wellbeing", "bogus", undefined]);

  // Hostile-time cases draw from the full menu ~70% of the time; other cases
  // keep timestamps mostly sane so acceptance rates stay meaningful.
  payload["occurredAt"] =
    hostileTime && rng.next() > 0.3 ? occurredAtVariant(rng, sortAt) : sortAt;

  // Records without a usable id are keyed by content; forcing distinct metric
  // values keeps their natural keys unique so shuffled feeding cannot hit a
  // legitimate last-wins tie (which would make order matter for real reasons).
  if (!idUsable) {
    payload["metrics"] = { steps: 90_000 + index };
  } else {
    payload["metrics"] = metricsVariant(rng);
  }

  const duration = rng.pick<unknown>([undefined, undefined, 3_600_000, 0, -500, Number.NaN, "90", 1e308]);
  if (duration !== undefined) payload["durationMs"] = duration;

  const zone = rng.pick<unknown>([undefined, undefined, ...EXOTIC_ZONES, "Mars/Olympus", ""]);
  if (zone !== undefined) payload["timezone"] = zone;

  const subject = rng.pick<unknown>(["topic-1", "\u{1F3CB}\uFE0F\u200D\u2642\uFE0F lifting", "\u0645\u0642\u062F\u0627\u0631 \u0639\u0631\u0628\u064A", 42, undefined]);
  if (subject !== undefined) payload["subject"] = subject;

  const notes = rng.pick<unknown>(["note \u{1F600} text", "\u0007\u001Fctrl-bell", undefined, 7]);
  if (notes !== undefined) payload["notes"] = notes;

  const attributes = rng.pick<unknown>([{ flag: "\u200Frtl-value" }, { lead: "\u0000nul" }, { ok: true }, undefined]);
  if (attributes !== undefined) payload["attributes"] = attributes;

  return payload;
}

/**
 * Builds one case universe: mostly adversarial records (the first two slots
 * stay canonical so every batch accepts at least one event), with verbatim
 * duplicates sprinkled within and across batch positions.
 */
function generateUniverse(profile: CaseProfile): FuzzRecord[] {
  const rng = createRng(profile.seed);
  const baseMs = Date.parse("2025-06-01T00:00:00Z");
  const records: FuzzRecord[] = [];
  const timeBias = profile.timeBias ?? 0.12;
  const dupBias = profile.dupBias ?? 0.08;

  for (let index = 0; index < profile.count; index += 1) {
    const sortAt = new Date(baseMs + index * 3 * 3_600_000 + rng.int(900_000)).toISOString();
    if (index >= 2 && rng.next() < dupBias) {
      const twin = structuredClone(records[rng.int(index)]!.payload);
      records.push({ sortAt, payload: twin });
      continue;
    }
    const clean = index < 2 || rng.next() > 0.9;
    records.push({ sortAt, payload: buildPayload(rng, index, sortAt, clean, rng.next() < timeBias) });
  }
  return records;
}

// --- shared harness ------------------------------------------------------

const DIRECT_CTX: NormaliseContext = {
  connectorId: "fuzz-direct",
  connectorVersion: "9.9.9",
  syncId: "fuzz-direct-sync",
  ingestMode: "synthetic",
  timezone: "UTC",
  now: () => NOW_MS,
};

interface DirectResult {
  accepted: PulseEvent[];
  reasons: string[];
}

/** Path 1: normaliseEvent directly; throws become counted reasons. */
function runDirect(records: readonly FuzzRecord[]): DirectResult {
  const accepted: PulseEvent[] = [];
  const reasons: string[] = [];
  for (const record of records) {
    try {
      accepted.push(normaliseEvent(record.payload as unknown as RawEventInput, DIRECT_CTX));
    } catch (error) {
      reasons.push(error instanceof Error ? error.message : String(error));
    }
  }
  return { accepted, reasons };
}

/** Structural invariant sweep over any event that crossed the boundary. */
function assertStructurallySound(event: PulseEvent): void {
  expect(Number.isNaN(Date.parse(event.occurredAt))).toBe(false);
  for (const value of Object.values(event.metrics)) {
    expect(Number.isFinite(value)).toBe(true); // no NaN/Infinity ever reaches the store
  }
  if (event.durationMs !== undefined) expect(Number.isFinite(event.durationMs)).toBe(true);
  expect(Number.isFinite(event.localMinutes)).toBe(true);
  expect(event.localDate).toBe(localDate(toInstant(event.occurredAt), event.timezone));
}

async function guard<T>(promise: Promise<T>): Promise<{ result?: T; error?: unknown }> {
  try {
    return { result: await promise };
  } catch (error) {
    return { error };
  }
}

function makeFuzzConnector(universe: readonly FuzzRecord[]) {
  return defineReaderConnector<FuzzRecord>({
    id: FUZZ_SOURCE,
    name: "Fuzz source",
    version: "1.0.0",
    category: "wellbeing",
    description: "Adversarial fuzz fixture: offers hostile payloads to the real boundary.",
    scopes: [{ id: "fuzz", description: "Adversarial fuzz fixture scope.", readsContent: false }],
    emits: [
      {
        type: "fuzz.reading",
        category: "wellbeing",
        description: "Fuzz readings",
        metrics: [{ key: "steps", unit: "count", description: "steps reading" }],
      },
    ],
    cadence: "irregular",
    reader: {
      async read(since, limit) {
        const cutoff = since ? toInstant(since) : -Infinity;
        const matching = universe.filter((record) => toInstant(record.sortAt) >= cutoff);
        return { records: matching.slice(0, limit), hasMore: matching.length > limit };
      },
    },
    map: (record) => [record.payload as unknown as RawEventInput],
    timestampOf: (record) => record.sortAt,
  });
}

/** Path 2: feed the whole universe through a real connector + sync engine. */
async function ingestProtocol(universe: readonly FuzzRecord[]) {
  const pulseA = new Pulse({ timezone: "UTC", now: () => NOW_MS });
  pulseA.registerConnector(makeFuzzConnector(universe));
  pulseA.connect(FUZZ_SOURCE);

  const first = await guard(pulseA.backfill(FUZZ_SOURCE, "2015-01-01"));
  expect(first.error).toBeUndefined();
  expect(first.result).toBeDefined();
  const r1 = first.result!;
  const afterFirstJson = JSON.stringify(pulseA.store.all());

  const second = await guard(pulseA.backfill(FUZZ_SOURCE, "2015-01-01"));
  expect(second.error).toBeUndefined();
  expect(second.result).toBeDefined();
  const r2 = second.result!;

  // A fresh install fed the identical stream must rebuild byte-for-byte.
  const pulseB = new Pulse({ timezone: "UTC", now: () => NOW_MS });
  pulseB.registerConnector(makeFuzzConnector(universe));
  pulseB.connect(FUZZ_SOURCE);
  const rebuilt = await guard(pulseB.backfill(FUZZ_SOURCE, "2015-01-01"));
  expect(rebuilt.error).toBeUndefined();

  return {
    r1,
    r2,
    eventsA: pulseA.store.all(),
    afterFirstJson,
    jsonA: JSON.stringify(pulseA.store.all()),
    jsonB: JSON.stringify(pulseB.store.all()),
  };
}

// --- the battery ---------------------------------------------------------

describe("connector fuzz battery", () => {
  CASES.forEach((profile, caseIndex) => {
    it(`case ${caseIndex + 1}/6 — ${profile.name} (seed "${profile.seed}")`, async () => {
      const universe = generateUniverse(profile);

      // PATH 1 — direct normalisation.
      const direct = runDirect(universe);
      expect(direct.accepted.length + direct.reasons.length).toBe(universe.length); // accounting
      expect(direct.accepted.length).toBeGreaterThan(0);
      for (const reason of direct.reasons) expect(reason.length).toBeGreaterThan(0);
      for (const event of direct.accepted) assertStructurallySound(event);

      // Storage converges byte-for-byte regardless of arrival order.
      const storeX = new MemoryEventStore();
      const storeY = new MemoryEventStore();
      await storeX.put(createRng(`${profile.seed}:shuffle-x`).shuffle([...direct.accepted]));
      await storeY.put(createRng(`${profile.seed}:shuffle-y`).shuffle([...direct.accepted]));
      expect(JSON.stringify(storeX.all())).toBe(JSON.stringify(storeY.all()));

      // PATH 2 — end-to-end through defineReaderConnector + Pulse.sync.
      const { r1, r2, eventsA, afterFirstJson, jsonA, jsonB } = await ingestProtocol(universe);

      // No exception escaped the boundary; the map is 1:1, so fetched == offered.
      expect(r1.fetched).toBe(universe.length);
      expect(r1.inserted + r1.duplicates + r1.updated + r1.rejected).toBe(r1.fetched); // exact accounting
      expect(r1.rejectionSamples.every((sample) => sample.length > 0)).toBe(true);

      // Both paths agree on what is acceptable (impostor-source records are
      // engine-rejected at the source binding, so they are excluded here).
      const directlyAllowedIds = [
        ...new Set(direct.accepted.filter((event) => event.source === FUZZ_SOURCE).map((event) => event.id)),
      ].sort();
      const storedIds = eventsA.map((event) => event.id).sort();
      expect(storedIds).toEqual(directlyAllowedIds);

      // Store hygiene: finite numbers, honest calendar derivation.
      for (const event of eventsA) assertStructurallySound(event);

      // Re-offering the identical stream is a perfect no-op: same size,
      // byte-identical contents.
      expect(r2.inserted).toBe(0);
      expect(r2.rejected).toBe(r1.rejected);
      expect(eventsA.length).toBe(JSON.parse(afterFirstJson).length);
      expect(JSON.stringify(eventsA)).toBe(afterFirstJson);

      // Deterministic rebuild across instances.
      expect(jsonB).toBe(jsonA);
    });
  });

  it("pins magnitude and negative-value policy: finite absurdities are accepted, ranges are contract business", async () => {
    // src/events/schema.ts:186-195 — validation demands finiteness only;
    // range policing lives in checkContract (sdk.ts), not at ingest.
    const huge = normaliseEvent(
      { source: FUZZ_SOURCE, type: "fuzz.reading", category: "wellbeing", occurredAt: "2025-06-10T10:00:00Z", metrics: { steps: 1e308 }, durationMs: 1e308 },
      DIRECT_CTX,
    );
    expect(huge.metrics.steps).toBe(1e308);
    expect(validateEvent(huge).valid).toBe(true);
  });

  it("pins subject-typing gap: validateEvent never checks `subject`'s type (schema.ts:131-231)", async () => {
    // Questionable-but-pinned: a numeric subject passes validation and lands
    // in the store. Harmless today (subjects are grouping keys only), so this
    // pins the behaviour instead of changing it.
    const event = normaliseEvent(
      { source: FUZZ_SOURCE, type: "fuzz.reading", category: "wellbeing", occurredAt: "2025-06-10T10:00:00Z", metrics: {}, subject: 42 } as unknown as RawEventInput,
      DIRECT_CTX,
    );
    expect(event.subject).toBe(42);
    expect(validateEvent(event).valid).toBe(true);
  });

  it("pins control-character policy: attribute strings carry them un-sanitised", async () => {
    const event = normaliseEvent(
      { source: FUZZ_SOURCE, type: "fuzz.reading", category: "wellbeing", occurredAt: "2025-06-10T10:00:00Z", metrics: {}, attributes: { bell: "\u0007ring" } },
      DIRECT_CTX,
    );
    expect(event.attributes.bell).toBe("\u0007ring");
  });
});
