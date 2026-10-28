/**
 * Connector lifecycle hardening — round 2.
 *
 * Complements `connector-edge-matrix.test.ts` (which pins partial sync,
 * duplicate sync, out-of-order, DST, clock skew, deleted/edited records, long
 * offline and version-bump-lite) with whole-lifecycle scenarios:
 *
 *   1. schema evolution — a connector renames and drops metric keys mid-life;
 *   2. stale cursor recovery — a rotten resume token must not lose or
 *      duplicate data;
 *   3. overlapping import sources — two connectors claiming one source id;
 *   4. app reinstall — from-scratch rebuilds are byte-reproducible;
 *   5. corrupted payloads — hostile rows through the tabular importer;
 *   C. certification — certifyIngest battery over built-in connectors.
 */

import { describe, expect, it } from "vitest";
import { Pulse } from "../src/pulse.js";
import { createArrayReader, defineReaderConnector } from "../src/connectors/sdk.js";
import {
  createFileImportConnector,
  parseJsonRecords,
  previewImport,
  type ImportMapping,
} from "../src/connectors/tabular.js";
import type { Connector } from "../src/connectors/types.js";
import {
  createAppleHealthConnector,
  healthRecordTimestamp,
  type HealthRecord,
} from "../src/connectors/health.js";
import {
  createWearableConnector,
  wearableRecordTimestamp,
  type WearableRecord,
} from "../src/connectors/wearables.js";
import { createReviseConnector, type ReviseRecord } from "../src/connectors/revise.js";
import { migrateEvent, needsMigration } from "../src/events/migrate.js";
import { toInstant } from "../src/events/time.js";
import { certifyIngest } from "../src/connectors/certify.js";

const TZ = "UTC";
const NOW = Date.parse("2025-07-01T12:00:00Z");

/** Deterministic advancing clock — pinned at construction, moved only explicitly. */
function scriptedClock(startMs: number = NOW) {
  let t = startMs;
  return {
    now: (): number => t,
    advanceHours: (hours: number): void => {
      t += hours * 3_600_000;
    },
  };
}

// --- 1. Schema evolution ---------------------------------------------------

interface EraRecord {
  id: string;
  day: string;
  steps: number;
  minutes?: number;
}

const ERA_ONE: EraRecord[] = [
  { id: "e1", day: "2025-06-01", steps: 4000, minutes: 20 },
  { id: "e2", day: "2025-06-02", steps: 5000, minutes: 25 },
  { id: "e3", day: "2025-06-03", steps: 6000, minutes: 30 },
];
const ERA_TWO: EraRecord[] = [
  { id: "e4", day: "2025-06-10", steps: 7000 },
  { id: "e5", day: "2025-06-11", steps: 8000 },
];

function makeEvolvingConnector(version: string, era: 1 | 2): Connector {
  const records = era === 1 ? ERA_ONE : ERA_TWO;
  const metrics =
    era === 1
      ? [
          { key: "steps", unit: "count" as const, description: "steps" },
          { key: "active_minutes", unit: "minutes" as const, description: "active minutes" },
        ]
      : [{ key: "step_count", unit: "count" as const, description: "steps (renamed)" }];
  return defineReaderConnector<EraRecord>({
    id: "evolve-src",
    name: "Evolving source",
    version,
    category: "exercise",
    description: `Schema-evolution fixture, mapping era ${era}.`,
    scopes: [{ id: "evolve", description: "Schema-evolution fixture scope.", readsContent: false }],
    emits: [{ type: "evolve.daily", category: "exercise", description: "daily activity", metrics }],
    cadence: "irregular",
    reader: createArrayReader(records, (record) => `${record.day}T12:00:00Z`),
    map: (record) => {
      const metrics: Record<string, number> =
        era === 1
          ? { steps: record.steps, active_minutes: record.minutes ?? 0 }
          : { step_count: record.steps };
      return [
        {
          source: "evolve-src",
          sourceEventId: record.id,
          type: "evolve.daily",
          category: "exercise",
          occurredAt: `${record.day}T12:00:00Z`,
          metrics,
        },
      ];
    },
    timestampOf: (record) => `${record.day}T12:00:00Z`,
  });
}

// --- 2. Stale cursor recovery ----------------------------------------------

interface CursorRecord {
  id: string;
  at: string;
  value: number;
  rev: number;
}

const CURSOR_ID = "cursor-src";

function makeCursorFixture() {
  const records: CursorRecord[] = Array.from({ length: 8 }, (_unused, index) => ({
    id: `c${index + 1}`,
    at: new Date(Date.parse("2025-06-10T08:00:00Z") + index * 3_600_000).toISOString(),
    value: 100 + index,
    rev: 1,
  }));
  // The map PROJECTS known fields; vendor-side metadata (`rev`) never reaches
  // an event, so stored rawHashes stay stable even when payloads are enriched.
  const connector = (): Connector =>
    defineReaderConnector<CursorRecord>({
      id: CURSOR_ID,
      name: "Cursor fixture",
      version: "1.0.0",
      category: "wellbeing",
      description: "Stale-cursor recovery fixture.",
      scopes: [{ id: "cursor", description: "Cursor fixture scope.", readsContent: false }],
      emits: [
        {
          type: "cursor.reading",
          category: "wellbeing",
          description: "readings",
          metrics: [{ key: "value", unit: "count", description: "value" }],
        },
      ],
      cadence: "continuous",
      reader: {
        async read(since, limit) {
          const cutoff = since ? toInstant(since) : -Infinity;
          const matching = records.filter((record) => toInstant(record.at) >= cutoff);
          return { records: matching.slice(0, limit), hasMore: matching.length > limit };
        },
      },
      map: (record) => [
        {
          source: CURSOR_ID,
          sourceEventId: record.id,
          type: "cursor.reading",
          category: "wellbeing",
          occurredAt: record.at,
          metrics: { value: record.value },
        },
      ],
      timestampOf: (record) => record.at,
    });
  return { records, connector };
}

// --- 3. Overlapping import sources -----------------------------------------

const HEALTH_RECORDS: HealthRecord[] = [
  { kind: "activity", id: "ah-1", dateISO: "2025-06-04", steps: 9000 },
  { kind: "activity", id: "ah-2", dateISO: "2025-06-05", steps: 10_000 },
  { kind: "activity", id: "ah-3", dateISO: "2025-06-06", steps: 11_000 },
];

/** A second, differently-named connector whose records CLAIM apple-health. */
function makeImpostorConnector(id: string, version = "1.0.0"): Connector {
  const own = [
    { id: "ah-1", at: "2025-06-04T21:00:00Z", steps: 9999 },
    { id: "ah-2", at: "2025-06-05T21:00:00Z", steps: 8888 },
    { id: "ah-3", at: "2025-06-06T21:00:00Z", steps: 7777 },
  ];
  return defineReaderConnector<(typeof own)[number]>({
    id,
    name: version === "1.0.0" ? "Apple Health Pro (third-party importer)" : id,
    version,
    category: "wellbeing",
    description: "Overlapping-source fixture claiming the apple-health identity.",
    scopes: [{ id: "pro", description: "Overlapping importer fixture scope.", readsContent: false }],
    emits: [
      {
        type: "health.activity",
        category: "exercise",
        description: "activity",
        metrics: [{ key: "steps", unit: "count", description: "steps" }],
      },
    ],
    cadence: "irregular",
    reader: createArrayReader(own, (record) => record.at),
    map: (record) => [
      {
        source: "apple-health", // claims another connector's identity
        sourceEventId: record.id,
        type: "health.activity",
        category: "exercise",
        occurredAt: record.at,
        metrics: { steps: record.steps },
      },
    ],
    timestampOf: (record) => record.at,
  });
}

// --- 4. App reinstall --------------------------------------------------------

const REINSTALL_NOW = Date.parse("2025-07-02T08:00:00Z");
const WEARABLE_RECORDS: WearableRecord[] = [
  { kind: "sleep", id: "w1", startsAt: "2025-06-09T22:30:00Z", endsAt: "2025-06-10T06:30:00Z", asleepMinutes: 436, deepMinutes: 68, remMinutes: 91 },
  { kind: "daily", id: "w2", dateISO: "2025-06-10", restingHeartRate: 51, hrvMs: 71, steps: 11_040, exerciseMinutes: 40 },
  { kind: "workout", id: "w4", startsAt: "2025-06-10T17:02:00Z", endsAt: "2025-06-10T17:58:00Z", activityType: "running", meanHeartRate: 150 },
  { kind: "body", id: "w5", dateISO: "2025-06-10", bodyMassKg: 78.2 },
];

async function runReinstallScenario(): Promise<string> {
  // A fresh install: fresh Pulse, fresh storage, same underlying records.
  const pulse = new Pulse({ timezone: TZ, now: () => REINSTALL_NOW });
  pulse.registerConnector(
    createWearableConnector(
      "garmin",
      createArrayReader(structuredClone(WEARABLE_RECORDS), (record) => wearableRecordTimestamp(record)),
    ),
  );
  pulse.connect("garmin");
  await pulse.backfill("garmin", "2025-05-01"); // historical import on first run
  await pulse.sync("garmin"); // then the routine live catch-up
  expect(pulse.store.size).toBeGreaterThan(0);
  return JSON.stringify(pulse.store.all());
}

// --- 5. Corrupted payloads ----------------------------------------------------

const CORRUPT_MAPPING: ImportMapping = {
  eventType: "import.corrupt-diary",
  category: "reflection",
  datasetName: "Corrupt diary",
  timestampColumn: "date",
  timestampFormat: "date-only",
  metrics: [{ column: "mood", key: "mood", unit: "score", range: { min: 0, max: 10 } }],
  attributes: [{ column: "note", key: "note" }],
};

const CORRUPT_ROWS: Record<string, unknown>[] = [
  { date: "2025-06-10", mood: "7", note: "fine" }, // clean
  { date: "2025-06-11", mood: { nested: 7 }, note: "" }, // wrong-typed metric object
  { date: "2025-06-12", mood: Number.POSITIVE_INFINITY }, // non-finite metric (JSON `1e999`)
  { date: "", mood: "6" }, // empty timestamp
  { date: "2025-06-13", mood: "5", note: "\u0007\u001Fbell" }, // control chars in text
];

// --- tests ---------------------------------------------------------------------

describe("connector lifecycle — round 2 hardening", () => {
  describe("1. schema evolution: rename + drop across connector eras", () => {
    it("stamps each batch with its own connectorVersion and never rewrites old events", async () => {
      const clock = scriptedClock();
      const pulse = new Pulse({ timezone: TZ, now: clock.now });
      pulse.registerConnector(makeEvolvingConnector("1.0.0", 1));
      pulse.connect("evolve-src");

      const first = await pulse.backfill("evolve-src", "2025-05-01");
      expect(first.error).toBeUndefined();
      expect(first.inserted).toBe(3);
      for (const event of pulse.store.all()) {
        expect(event.provenance.connectorVersion).toBe("1.0.0");
        expect(Object.keys(event.metrics)).toEqual(expect.arrayContaining(["steps", "active_minutes"]));
      }

      const oldEventsSnapshot = JSON.stringify(pulse.store.all());

      // Registration replacement is last-wins by design (pulse.ts:116,163-166):
      // Map.set silently swaps the implementation under the same id.
      pulse.registerConnector(makeEvolvingConnector("2.0.0", 2));
      clock.advanceHours(24);
      const second = await pulse.backfill("evolve-src", "2025-05-01");
      expect(second.error).toBeUndefined();
      expect(second.inserted).toBe(2);

      const events = pulse.store.all();
      expect(pulse.store.size).toBe(5); // the rename must not double-count

      // Per-batch stamps: era-one events untouched and still v1-shaped…
      const oldOnes = events.filter((event) => event.provenance.connectorVersion === "1.0.0");
      const newOnes = events.filter((event) => event.provenance.connectorVersion === "2.0.0");
      expect(oldOnes).toHaveLength(3);
      expect(newOnes).toHaveLength(2);
      expect(JSON.stringify(oldOnes)).toBe(oldEventsSnapshot); // byte-identical history
      for (const event of newOnes) {
        expect(event.metrics.step_count).toBeDefined();
        expect(event.metrics.steps).toBeUndefined(); // renamed away
        expect(event.metrics.active_minutes).toBeUndefined(); // dropped away
      }

      // Aggregation across both eras neither crashes nor double-counts.
      const dashboard = pulse.connectorDashboard();
      const card = dashboard.cards.find((entry) => entry.source === "evolve-src")!;
      expect(card.eventCount).toBe(5);
      const reconciled = pulse.reconciledEvents();
      expect(reconciled.report.keptCount).toBe(5);
      expect(reconciled.report.supersededCount).toBe(0); // single source: store dedupe's job (reconcile.ts:212-215)
      expect(() => pulse.quality()).not.toThrow();

      // The declared migration story holds for consumers: migrations chain over
      // STORED schemaVersion only (migrate.ts:9-14,66-85) — connector-era metric
      // shapes are provenance, never migrated, so both eras read as written.
      for (const event of oldOnes) {
        expect(needsMigration(event as unknown as Record<string, unknown>)).toBe(false);
        const reread = migrateEvent(structuredClone(event) as unknown as Record<string, unknown>);
        expect(JSON.stringify(reread)).toBe(JSON.stringify(event));
      }
    });
  });

  describe("2. stale cursor recovery", () => {
    it("a rotten resume token degrades to the overlap window; dedupe absorbs the replay without gaps", async () => {
      const clock = scriptedClock();
      const pulse = new Pulse({ timezone: TZ, now: clock.now });
      const { records, connector } = makeCursorFixture();
      pulse.registerConnector(connector());
      pulse.connect(CURSOR_ID);

      // First live sync stops mid-day (page cap).
      const partial = await pulse.sync(CURSOR_ID, { mode: "live", pageSize: 3, maxPages: 1 });
      expect(partial.error).toBeUndefined();
      expect(partial.inserted).toBe(3);
      expect(partial.warnings.some((warning) => warning.includes("Stopped after"))).toBe(true);

      // The vendor enriches its payloads (rev bump): every guard hash computed
      // over raw records goes stale (sdk.ts:55-57,115-118 hash the WHOLE record).
      for (const record of records) record.rev += 1;

      // And the persisted resume token rots: its position predates the last
      // ingest and its guard matches nothing in the current feed.
      const existing = pulse.store.getCursor(CURSOR_ID)!;
      await pulse.store.setCursor({
        ...existing,
        cursor: "2025-06-10T08:30:00.000Z|deadbeefdead",
      });

      clock.advanceHours(1);
      const resumed = await pulse.sync(CURSOR_ID, { mode: "live" });
      expect(resumed.error).toBeUndefined();

      // The unmatchable guard falls back to the full overlapping window
      // (sdk.ts:113-119 keeps everything before a found guard out; here nothing
      // is excluded), so already-stored records ARE re-offered — and dedupe
      // (store.ts:86-98) absorbs them exactly.
      expect(resumed.fetched).toBe(7); // c2..c8 re-offered
      expect(resumed.duplicates).toBe(2); // c2, c3 replayed for free
      expect(resumed.inserted).toBe(5); // c4..c8, no gap, no double-count
      expect(pulse.store.size).toBe(8);

      const ids = pulse.store.all().map((event) => event.sourceEventId).sort();
      expect(ids).toEqual(["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"]);
      expect(pulse.store.getCursor(CURSOR_ID)?.lastEventAt).toBe("2025-06-10T15:00:00.000Z");
      expect(pulse.store.getCursor(CURSOR_ID)?.cursor?.startsWith("2025-06-10T15:00:00")).toBe(true);

      // A full historical replay afterwards changes nothing.
      clock.advanceHours(24);
      const replay = await pulse.backfill(CURSOR_ID, "2025-06-01");
      expect(replay.inserted).toBe(0);
      expect(replay.duplicates).toBe(8);
      expect(pulse.store.size).toBe(8);
    });
  });

  describe("3. overlapping import sources", () => {
    it("pins the collision policy: a connector may only emit under its own id — impostors are rejected, never merged", async () => {
      const clock = scriptedClock();
      const pulse = new Pulse({ timezone: TZ, now: clock.now });
      pulse.registerConnector(createAppleHealthConnector(createArrayReader(HEALTH_RECORDS, healthRecordTimestamp)));
      pulse.registerConnector(makeImpostorConnector("apple-health-pro"));
      pulse.connect("apple-health");
      pulse.connect("apple-health-pro");

      const genuine = await pulse.backfill("apple-health", "2025-05-01");
      expect(genuine.error).toBeUndefined();
      expect(genuine.inserted).toBe(3);
      expect(genuine.rejected).toBe(0);

      const impostor = await pulse.backfill("apple-health-pro", "2025-05-01");
      // PINNED POLICY — src/connectors/sync.ts:138-141: a record whose `source`
      // differs from the syncing connector's id is counted rejected with a
      // reason ("Record claimed source … but came from …"). No merging, no
      // silent rewrite of the claimant: strict per-connector identity binding.
      expect(impostor.fetched).toBe(3);
      expect(impostor.rejected).toBe(3);
      expect(impostor.inserted).toBe(0);
      expect(impostor.rejectionSamples[0]).toMatch(/claimed source/);

      expect(pulse.store.size).toBe(3); // exactly one copy of each reading survives

      // Health/reconciliation stays coherent: the store's single-source groups
      // are never reconciled away, and totals agree everywhere.
      const reconciled = pulse.reconciledEvents();
      expect(reconciled.report.keptCount).toBe(3);
      expect(reconciled.report.supersededCount).toBe(0);

      const dashboard = pulse.connectorDashboard();
      const genuineCard = dashboard.cards.find((entry) => entry.source === "apple-health")!;
      const impostorCard = dashboard.cards.find((entry) => entry.source === "apple-health-pro")!;
      expect(genuineCard.eventCount).toBe(3);
      expect(impostorCard.eventCount).toBe(0);
      expect(impostorCard.recordsRejected).toBe(3);
      expect(genuineCard.eventCount + impostorCard.eventCount).toBe(pulse.store.size);
      expect(dashboard.summary.connected).toBe(2);
    });

    it("pins registration policy: two connectors registering one id resolve last-wins", async () => {
      // PINNED POLICY — src/pulse.ts:116,163-166: registerConnector is
      // Map.set on the connector id; the newest registration replaces the old
      // silently (no version guard, no error). Questionable-but-intentional
      // enough to pin rather than change.
      const pulse = new Pulse({ timezone: TZ, now: () => NOW });
      pulse.registerConnector(createAppleHealthConnector(createArrayReader(HEALTH_RECORDS, healthRecordTimestamp)));
      pulse.registerConnector(makeImpostorConnector("apple-health", "9.9.9"));
      expect(pulse.listConnectors().filter((entry) => entry.id === "apple-health")).toHaveLength(1);
      expect(pulse.requireConnector("apple-health").version).toBe("9.9.9");
    });
  });

  describe("4. app reinstall — reproducible rebuild", () => {
    it("re-syncing the same records into a fresh instance reproduces the original store byte-for-byte", async () => {
      const originalJson = await runReinstallScenario();
      const rebuiltJson = await runReinstallScenario();
      expect(originalJson.length).toBeGreaterThan(100);
      expect(rebuiltJson).toBe(originalJson);
    });
  });

  describe("5. corrupted payloads through the tabular importer", () => {
    it("rejects broken rows with reasons, stores clean ones, and renders totals", async () => {
      const preview = previewImport(CORRUPT_ROWS, CORRUPT_MAPPING);
      expect(preview.totalRows).toBe(5);
      expect(preview.accepted).toBe(2);
      expect(preview.rejected).toBe(3);
      for (const problem of preview.problems) expect(problem.reason.length).toBeGreaterThan(0);
      expect(preview.problems.find((problem) => problem.row === 2)?.reason).toMatch(/is not a number/);
      expect(preview.problems.find((problem) => problem.row === 3)?.reason).toMatch(/not a finite number/);
      expect(preview.problems.find((problem) => problem.row === 4)?.reason).toMatch(/is empty/);

      const clock = scriptedClock();
      const pulse = new Pulse({ timezone: TZ, now: clock.now });
      pulse.registerConnector(createFileImportConnector(CORRUPT_ROWS, CORRUPT_MAPPING));
      pulse.connect("file-import");
      const report = await pulse.backfill("file-import", "2025-05-01");
      expect(report.error).toBeUndefined();
      expect(report.inserted).toBe(2);
      expect(report.rejected).toBe(0);
      // PINNED POLICY — src/connectors/sdk.ts:121-138: a row that fails mapping
      // THROWS inside map(), which the SDK converts into a page warning; the
      // failed row never enters SyncPage.records, so `fetched` counts only
      // successfully mapped rows and the schema-rejection counter stays at
      // zero. Row-level tallies live in previewImport (tabular.ts:365+); the
      // sync report carries the damage as warnings.
      // Only two of the three broken rows warn here: the empty-timestamp row
      // sorts to the epoch (tabular.ts:449-457 PINNED) and therefore falls
      // OUTSIDE any backfill window by construction.
      expect(report.fetched).toBe(2);
      expect(report.warnings).toHaveLength(2);
      expect(report.warnings[0]).toMatch(/row 2: mood is not a number/);
      expect(report.warnings[1]).toMatch(/row 3: mood is not a finite number/);

      const events = pulse.store.all();
      expect(events).toHaveLength(2);
      // Control characters ride along in attribute strings unsanitised —
      // PINNED POLICY — src/connectors/tabular.ts:261-269 (toAttributeValue does
      // no stripping) and src/events/schema.ts:197-206 (attribute strings pass
      // validation verbatim).
      const bellRow = events.find((event) => event.localDate === "2025-06-13")!;
      expect(bellRow.attributes.note).toBe("\u0007\u001Fbell");

      // Dashboard still renders totals.
      const card = pulse.connectorDashboard().cards.find((entry) => entry.source === "file-import")!;
      expect(card.eventCount).toBe(2);
      expect(card.recordsAccepted).toBe(2);
      expect(card.status).toBeDefined();
    });

    it("fails loudly on truncated JSON, pinning NDJSON atomicity", () => {
      expect(() => parseJsonRecords('{"date":"2025-06-10","mood":"7"')).toThrow();
      // PINNED POLICY — src/connectors/tabular.ts:105-109: newline-delimited
      // JSON is parsed atomically; ONE truncated line aborts the whole file at
      // parse time. Loud failure beats a silently partial import; row-level
      // tolerance exists only after parsing succeeds.
      expect(() => parseJsonRecords('{"date":"2025-06-10","mood":"7"}\n{"date":"2025-06-1')).toThrow(/Line 2:/);
    });

    it("reports the failing line number for a mid-file NDJSON error", () => {
      // Atomicity is pinned above; this pins the *diagnostic* — the error
      // names the line that could not be parsed, so a large paste can be
      // fixed without bisecting it by hand.
      expect(() => parseJsonRecords('{"date":"2025-06-10"}\n\n{oops}\n{"date":"2025-06-11"}')).toThrow(/Line 3:/);
    });
  });

  describe("C. certification battery (src/connectors/certify.ts)", () => {
    it("certifies the built-in wearable-style connector through a real instance", async () => {
      const clock = scriptedClock();
      const pulse = new Pulse({ timezone: TZ, now: clock.now });
      pulse.registerConnector(
        createWearableConnector("whoop", createArrayReader(structuredClone(WEARABLE_RECORDS), (r) => wearableRecordTimestamp(r))),
      );
      pulse.connect("whoop");

      const certification = await certifyIngest(pulse, "whoop");
      expect(certification.certified).toBe(true);
      for (const check of certification.checks) {
        expect(`${check.name}=${check.pass}`).toBe(`${check.name}=true`);
        expect(check.detail.length).toBeGreaterThan(0);
      }
      expect(certification.checks.map((check) => check.name)).toEqual([
        "declaration",
        "freshness-card",
        "ingest-accounting",
        "dedupe-on-replay",
        "rejection-accounting",
        "event-integrity",
        "order-independence",
      ]);
    });

    it("certifies the revise connector through a real instance", async () => {
      const reviseRecords: ReviseRecord[] = [
        { kind: "attempt", id: "a1", questionId: "q1", subjectId: "physics", topicIds: ["t1"], awarded: 6, max: 8, confidence: 4, elapsedMs: 180_000, mode: "practice", markedBy: "rubric", createdAt: "2025-06-10T15:00:00Z" },
        { kind: "review", id: "r1", cardId: "c1", topicId: "t1", subjectId: "physics", grade: "good", confidence: 3, elapsedMs: 8000, intervalDays: 5, reviewedAt: "2025-06-10T15:05:00Z" },
        { kind: "session", id: "s1", subjectId: "physics", topicIds: ["t1"], activityKind: "flashcards", startedAt: "2025-06-10T15:00:00Z", endedAt: "2025-06-10T15:30:00Z", itemsCompleted: 20, itemsCorrect: 15 },
      ];
      const clock = scriptedClock();
      const pulse = new Pulse({ timezone: TZ, now: clock.now });
      pulse.registerConnector(
        createReviseConnector(
          createArrayReader(
            reviseRecords,
            (r) => (r.kind === "review" ? r.reviewedAt : r.kind === "attempt" ? r.createdAt : r.startedAt),
          ),
        ),
      );
      pulse.connect("revise");

      const certification = await certifyIngest(pulse, "revise");
      expect(certification.certified).toBe(true);
    });

    it("refuses to certify an unregistered connector id", async () => {
      const pulse = new Pulse({ timezone: TZ, now: () => NOW });
      const certification = await certifyIngest(pulse, "ghost-source");
      expect(certification.certified).toBe(false);
      expect(certification.checks.find((check) => check.name === "declaration")!.pass).toBe(false);
      expect(certification.checks.find((check) => check.name === "ingest-accounting")!.pass).toBe(false);
    });
  });
});
