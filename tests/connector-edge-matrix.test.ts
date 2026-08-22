/**
 * Connector contract matrix — edge scenarios × connector shapes.
 *
 * One systematic battery driving every scenario through the REAL ingestion
 * path (registerConnector → connect → sync/backfill → store → dashboard),
 * parameterised across three connector shapes:
 *
 *   daily-wearable  — defineReaderConnector, cadence "daily" (wearable-like)
 *   journal         — defineReaderConnector, cadence "irregular" (journal-like)
 *   tabular-import  — the real createFileImportConnector (one-off CSV-style import)
 *
 * Every clock is scripted (never wall-clock), including per-sync options.
 */

import { describe, expect, it } from "vitest";
import { Pulse } from "../src/pulse.js";
import { defineReaderConnector } from "../src/connectors/sdk.js";
import { createFileImportConnector, type ImportMapping } from "../src/connectors/tabular.js";
import type { Connector, EmittedMetricSpec, SyncCadence } from "../src/connectors/types.js";
import type { SourceId } from "../src/events/schema.js";
import type { ConnectorCard, ConnectorDashboard } from "../src/connectors/dashboard.js";
import type { SyncReport } from "../src/connectors/sync.js";
import { addDays } from "../src/events/time.js";
import {
  createSourceHistory,
  migrateSourceHistory,
  readSourceHistoryRecords,
} from "../src/events/source-history.js";

const NOW = Date.parse("2025-06-16T12:00:00Z");
const TZ = "UTC";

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

interface Rec {
  id: string;
  /** Local-date style input; occurredAt becomes `<day>T12:00:00.000Z`. */
  day?: string;
  /** Explicit instant, wins over `day`. */
  at?: string;
  value: number;
  /** Per-record zone; normalise.ts prefers it over the sync's preference zone. */
  tz?: string;
}

const instantOf = (record: Rec): string => record.at ?? `${record.day}T12:00:00.000Z`;

/** Consecutive daily records starting `startDay`, ids r1..rN. */
function mkRecords(count: number, startDay: string): Rec[] {
  return Array.from({ length: count }, (_unused, index) => ({
    id: `r${index + 1}`,
    day: addDays(startDay, index),
    value: 10 + index,
  }));
}

interface Shape {
  label: string;
  sourceId: SourceId;
  cadence: SyncCadence;
  metricKey: string;
  /** Pinned edit policy — see scenario 7. */
  editPolicy: "latest-wins-update" | "coexists-content-key";
  /** True when the connector snapshots its rows and must be rebuilt on change. */
  rebuildBeforeResync: boolean;
  make(records: readonly Rec[], version?: string): Connector;
  /** The record as the source system holds it (used for source-history checks). */
  rawOf(record: Rec): unknown;
}

function sdkShape(spec: {
  label: string;
  sourceId: string;
  type: string;
  category: "wellbeing" | "reflection" | "exercise";
  metricKey: string;
  unit: EmittedMetricSpec["unit"];
  cadence: SyncCadence;
}): Shape {
  return {
    label: spec.label,
    sourceId: spec.sourceId as SourceId,
    cadence: spec.cadence,
    metricKey: spec.metricKey,
    editPolicy: "latest-wins-update",
    rebuildBeforeResync: false,
    make(records, version = "1.0.0") {
      return defineReaderConnector<Rec>({
        id: spec.sourceId as SourceId,
        name: spec.label,
        version,
        category: spec.category,
        description: `Edge-matrix fixture: ${spec.label}.`,
        scopes: [{ id: "matrix-fixture", description: "Fixture scope for the connector edge matrix.", readsContent: false }],
        emits: [
          {
            type: spec.type,
            category: spec.category,
            description: spec.label,
            metrics: [{ key: spec.metricKey, unit: spec.unit, description: `${spec.metricKey} reading` }],
          },
        ],
        cadence: spec.cadence,
        reader: {
          async read(since, limit) {
            const cutoff = since ? Date.parse(since) : -Infinity;
            const matching = records
              .filter((record) => Date.parse(instantOf(record)) >= cutoff)
              .sort((a, b) => Date.parse(instantOf(a)) - Date.parse(instantOf(b)));
            return { records: matching.slice(0, limit), hasMore: matching.length > limit };
          },
          async probe() {
            const instants = records.map((record) => Date.parse(instantOf(record)));
            const latest = instants.length ? Math.max(...instants) : null;
            return {
              ok: true,
              message: `${records.length} records available`,
              latestAt: latest === null ? null : new Date(latest).toISOString(),
            };
          },
        },
        map: (record) => [
          {
            source: spec.sourceId as SourceId,
            sourceEventId: record.id,
            type: spec.type,
            category: spec.category,
            occurredAt: instantOf(record),
            ...(record.tz ? { timezone: record.tz } : {}),
            metrics: { [spec.metricKey]: record.value },
          },
        ],
        timestampOf: instantOf,
      });
    },
    rawOf: (record) => record,
  };
}

const IMPORT_MAPPING: ImportMapping = {
  eventType: "import.mood-diary",
  category: "reflection",
  datasetName: "Matrix diary",
  timestampColumn: "date",
  timestampFormat: "date-only",
  metrics: [{ column: "mood", key: "mood", unit: "score", description: "self-rated mood" }],
};

const TABULAR: Shape = {
  label: "tabular-import",
  sourceId: "file-import",
  cadence: "irregular",
  metricKey: "mood",
  // tabular.ts:341 — without an id column, identity is the row's own content.
  editPolicy: "coexists-content-key",
  rebuildBeforeResync: true,
  make(records) {
    const rows = records.map((record) => ({
      date: record.day ?? String(record.at).slice(0, 10),
      mood: String(record.value),
    }));
    return createFileImportConnector(rows, IMPORT_MAPPING);
  },
  rawOf: (record) => ({ date: record.day, mood: String(record.value) }),
};

const DAILY = sdkShape({
  label: "daily-wearable",
  sourceId: "matrix-daily",
  type: "daily.steps",
  category: "exercise",
  metricKey: "steps",
  unit: "count",
  cadence: "daily",
});

const JOURNAL = sdkShape({
  label: "journal",
  sourceId: "matrix-journal",
  type: "journal.entry",
  category: "reflection",
  metricKey: "mood",
  unit: "score",
  cadence: "irregular",
});

const SHAPES = [DAILY, JOURNAL, TABULAR];
const SDK_SHAPES = [DAILY, JOURNAL];

async function setup(shape: Shape, records: readonly Rec[]) {
  const clock = scriptedClock();
  const pulse = new Pulse({ timezone: TZ, now: clock.now });
  pulse.registerConnector(shape.make(records));
  pulse.connect(shape.sourceId);
  return { pulse, clock };
}

function backfillFrom(pulse: Pulse, shape: Shape, from: string, clock: ReturnType<typeof scriptedClock>): Promise<SyncReport> {
  return pulse.sync(shape.sourceId, { mode: "backfill", backfillFrom: from, timezone: TZ, now: clock.now });
}

function cardOf(dashboard: ConnectorDashboard, shape: Shape): ConnectorCard {
  const card = dashboard.cards.find((entry) => entry.source === shape.sourceId);
  expect(card).toBeDefined();
  return card!;
}

describe("connector edge matrix", () => {
  describe("scenario 1 — partial sync completes on the second attempt", () => {
    it.each(SHAPES.map((shape) => [shape.label, shape] as const))(
      "%s: half delivered, then the rest, with no duplicates",
      async (_label, shape) => {
        const records = mkRecords(4, "2025-06-11");
        const { pulse, clock } = await setup(shape, records);

        const partial = await pulse.sync(shape.sourceId, {
          mode: "live", pageSize: 2, maxPages: 1, timezone: TZ, now: clock.now,
        });
        expect(partial.error).toBeUndefined();
        expect(partial.pages).toBe(1);
        expect(partial.inserted).toBe(2);
        expect(partial.warnings.some((warning) => warning.includes("Stopped after"))).toBe(true);
        expect(partial.health.status).toBe("healthy"); // first attempt still reports health

        clock.advanceHours(1); // deterministic advance so the dashboard sees attempt 2
        const rest = await pulse.sync(shape.sourceId, { mode: "live", timezone: TZ, now: clock.now });
        expect(rest.error).toBeUndefined();
        expect(rest.inserted).toBe(2);
        expect(rest.duplicates).toBe(0); // cursor resume must not replay page one

        expect(pulse.store.size).toBe(4);
        expect(new Set(pulse.store.all().map((event) => event.id)).size).toBe(4);

        const card = cardOf(pulse.connectorDashboard(), shape);
        expect(card.status).toBe("healthy");
        expect(card.lastAttemptedSync).toBe(rest.finishedAt);
      },
    );
  });

  describe("scenario 2 — duplicated syncs dedupe by identity", () => {
    it.each(SHAPES.map((shape) => [shape.label, shape] as const))(
      "%s: three identical ingestions leave one copy of each record",
      async (_label, shape) => {
        const records = mkRecords(3, "2025-06-10");
        const { pulse, clock } = await setup(shape, records);

        const first = await backfillFrom(pulse, shape, "2025-06-01", clock);
        expect(first.inserted).toBe(3);
        const ids = pulse.store.all().map((event) => event.id).sort();

        clock.advanceHours(24);
        const again = await backfillFrom(pulse, shape, "2025-06-01", clock);
        expect(again.duplicates).toBe(3);
        expect(again.inserted).toBe(0);

        clock.advanceHours(24);
        const third = await pulse.backfill(shape.sourceId, "2025-06-01");
        expect(third.duplicates).toBe(3);
        expect(third.inserted).toBe(0);

        expect(pulse.store.size).toBe(3);
        expect(pulse.store.all().map((event) => event.id).sort()).toEqual(ids);

        const card = cardOf(pulse.connectorDashboard(), shape);
        expect(card.duplicatesRemoved).toBe(3);
        expect(card.recordsAccepted).toBe(0);
      },
    );
  });

  describe("scenario 3 — out-of-order delivery is order-independent", () => {
    it.each(SHAPES.map((shape) => [shape.label, shape] as const))(
      "%s: later-half-first backfills converge on the in-order store",
      async (_label, shape) => {
        const universe = mkRecords(6, "2025-06-10");
        const inOrder = await setup(shape, [...universe]);
        await backfillFrom(inOrder.pulse, shape, "2025-06-01", inOrder.clock);

        const reversed = await setup(shape, [...universe]);
        await backfillFrom(reversed.pulse, shape, "2025-06-13", reversed.clock); // later half first
        const second = await backfillFrom(reversed.pulse, shape, "2025-06-01", reversed.clock);
        expect(second.inserted).toBe(3);
        expect(second.duplicates).toBe(3); // overlap re-reads are free

        const snapshot = (pulse: Pulse) =>
          pulse.store.all().map((event) => [event.id, event.occurredAt, event.localDate, event.metrics]);
        expect(snapshot(reversed.pulse)).toEqual(snapshot(inOrder.pulse));

        const newest = "2025-06-15T12:00:00.000Z";
        expect(reversed.pulse.store.getCursor(shape.sourceId)?.lastEventAt).toBe(newest);
        expect(inOrder.pulse.store.getCursor(shape.sourceId)?.lastEventAt).toBe(newest);
      },
    );
  });

  describe("scenario 4 — timezone preference changes must not double-count", () => {
    it.each(SDK_SHAPES.map((shape) => [shape.label, shape] as const))(
      "%s: own-zone semantics hold and identity survives a DST-crossing re-ingest",
      async (_label, shape) => {
        const records: Rec[] = [
          { id: "dst", at: "2025-03-30T01:30:00Z", value: 1 }, // spring-forward morning in London
          { id: "zoned", at: "2025-03-30T20:00:00Z", value: 2, tz: "Asia/Tokyo" },
        ];
        const { pulse, clock } = await setup(shape, records);

        await pulse.sync(shape.sourceId, {
          mode: "backfill", backfillFrom: "2025-03-01", timezone: "Europe/London", now: clock.now,
        });
        const dst = pulse.store.all().find((event) => event.sourceEventId === "dst")!;
        expect(dst.localDate).toBe("2025-03-30");
        expect(dst.localMinutes).toBe(150); // 02:30 wall clock — the hour that sprang forward
        const zoned = pulse.store.all().find((event) => event.sourceEventId === "zoned")!;
        expect(zoned.localDate).toBe("2025-03-31"); // event's own zone beats the preference zone (normalise.ts)
        expect(zoned.localMinutes).toBe(300);

        clock.advanceHours(24);
        const newYork = await pulse.sync(shape.sourceId, {
          mode: "backfill", backfillFrom: "2025-03-01", timezone: "America/New_York", now: clock.now,
        });
        expect(newYork.fetched).toBe(2);
        expect(newYork.duplicates).toBe(2); // identity excludes the display zone
        expect(newYork.inserted).toBe(0);
        expect(pulse.store.size).toBe(2);
        // The first-derived localDate stands; re-ingesting never rewrites calendar position.
        expect(pulse.store.all().find((event) => event.sourceEventId === "dst")!.localDate).toBe("2025-03-30");
      },
    );

    it("tabular-import: re-importing under another preference zone counts nothing twice", async () => {
      const records = mkRecords(3, "2025-03-29"); // spans no transition; identity is what matters
      const { pulse, clock } = await setup(TABULAR, records);
      await pulse.sync(TABULAR.sourceId, {
        mode: "backfill", backfillFrom: "2025-03-01", timezone: "Europe/London", now: clock.now,
      });
      clock.advanceHours(24);
      const newYork = await pulse.sync(TABULAR.sourceId, {
        mode: "backfill", backfillFrom: "2025-03-01", timezone: "America/New_York", now: clock.now,
      });
      expect(newYork.duplicates).toBe(3);
      expect(newYork.inserted).toBe(0);
      expect(pulse.store.size).toBe(3);
    });
  });

  describe("scenario 5 — clock skew is accepted, never silently rewritten", () => {
    it.each(SDK_SHAPES.map((shape) => [shape.label, shape] as const))(
      "%s: future-dated records keep their original instants",
      async (_label, shape) => {
        const records: Rec[] = [
          { id: "soon", at: new Date(NOW + 30 * 60_000).toISOString(), value: 1 },
          { id: "later", at: new Date(NOW + 3 * 3_600_000).toISOString(), value: 2 },
        ];
        const { pulse, clock } = await setup(shape, records);
        const report = await pulse.sync(shape.sourceId, { timezone: TZ, now: clock.now });
        expect(report.error).toBeUndefined();
        expect(report.rejected).toBe(0);
        expect(report.inserted).toBe(2);

        expect(pulse.store.all().map((event) => event.occurredAt).sort())
          .toEqual(records.map((record) => record.at!).sort()); // original instants, not now()
        for (const event of pulse.store.all()) {
          expect(event.provenance.ingestedAt).toBe(new Date(NOW).toISOString()); // separate field
        }

        expect(report.health.status).not.toBe("failing"); // sync.ts flags nothing for skew today
        const card = cardOf(pulse.connectorDashboard(), shape);
        expect(card.hoursSinceLastEvent).toBe(0); // clamped, never negative
        expect(card.freshness).toBe(shape.cadence === "daily" ? "fresh" : "unknown");
      },
    );

    it("tabular-import: a file dated after the sync clock imports verbatim", async () => {
      const { pulse, clock } = await setup(TABULAR, [
        { id: "future-a", day: "2025-06-17", value: 7 },
        { id: "future-b", day: "2025-06-17", value: 9 },
      ]);
      const report = await pulse.sync(TABULAR.sourceId, { timezone: TZ, now: clock.now });
      expect(report.inserted).toBe(2);
      expect(report.rejected).toBe(0);
      for (const event of pulse.store.all()) {
        expect(event.occurredAt).toBe("2025-06-17T12:00:00.000Z"); // never rewritten to now()
        expect(event.provenance.ingestedAt).toBe(new Date(NOW).toISOString());
      }
    });
  });

  describe("scenario 6 — sources that omit history must not erase it", () => {
    it.each(SHAPES.map((shape) => [shape.label, shape] as const))(
      "%s: an omitted record survives as append-only history",
      async (_label, shape) => {
        const records = mkRecords(3, "2025-06-10");
        const { pulse, clock } = await setup(shape, records);
        await backfillFrom(pulse, shape, "2025-06-01", clock);
        const removed = pulse.store.all().find((event) => event.localDate === "2025-06-11")!;
        const rawRemoved = shape.rawOf(records[1]!);

        records.splice(1, 1); // the source stops returning the middle record
        if (shape.rebuildBeforeResync) pulse.registerConnector(shape.make(records)); // re-import of the shrunken file
        const second = await backfillFrom(pulse, shape, "2025-06-01", clock);
        expect(second.fetched).toBe(2);
        expect(second.inserted).toBe(0);
        expect(second.updated).toBe(0);
        expect(second.duplicates).toBe(2);
        expect(pulse.store.size).toBe(3); // nothing was silently deleted

        const survivor = pulse.store.getById(removed.id)!;
        expect(survivor.metrics).toEqual(removed.metrics);
        expect(survivor.provenance.connectorId).toBe(shape.sourceId);
        expect(survivor.provenance.rawHash).toBeTruthy();

        // The source-history contract still resolves the omitted record's origin.
        const envelope = createSourceHistory(String(shape.sourceId), "1.0.0", [rawRemoved], new Date(NOW).toISOString());
        expect(migrateSourceHistory(envelope, String(shape.sourceId)).records).toEqual([rawRemoved]);
        expect(readSourceHistoryRecords([rawRemoved], String(shape.sourceId))).toEqual([rawRemoved]); // legacy v1 rolls forward
      },
    );
  });

  describe("scenario 7 — edited records follow the pinned policy", () => {
    it.each(SHAPES.map((shape) => [shape.label, shape] as const))(
      "%s: %s",
      async (_label, shape) => {
        const records = mkRecords(2, "2025-06-10");
        const { pulse, clock } = await setup(shape, records);
        await backfillFrom(pulse, shape, "2025-06-01", clock);
        const before = pulse.store.all().find((event) => event.localDate === "2025-06-10")!;

        records[0]!.value = 99; // upstream edit, same identity
        if (shape.rebuildBeforeResync) pulse.registerConnector(shape.make(records));
        const edited = await backfillFrom(pulse, shape, "2025-06-01", clock);

        if (shape.editPolicy === "latest-wins-update") {
          // src/events/store.ts:96 — same dedupe key + changed rawHash ⇒ the later ingest REPLACES.
          // src/connectors/reconcile.ts:216 deliberately leaves single-source events to the store.
          expect(edited.updated).toBe(1);
          expect(edited.inserted).toBe(0);
          expect(edited.duplicates).toBe(1);
          expect(pulse.store.size).toBe(2);
          const after = pulse.store.getById(before.id)!;
          expect(after.metrics[shape.metricKey]).toBe(99); // latest-wins
        } else {
          // Content-keyed identity: a corrected row is NEW content alongside the old.
          expect(edited.inserted).toBe(1);
          expect(edited.updated).toBe(0);
          expect(edited.duplicates).toBe(1);
          expect(pulse.store.size).toBe(3);
          const values = pulse.store.all()
            .filter((event) => event.localDate === "2025-06-10")
            .map((event) => event.metrics[shape.metricKey] ?? 0)
            .sort((a, b) => a - b);
          expect(values).toEqual([10, 99]);
        }
      },
    );
  });

  describe("scenario 8 — long offline period lands in the right buckets", () => {
    const BASE = "2025-01-01";
    const dailyRecords: Rec[] = [
      ...mkRecords(10, BASE), // days 0–9
      { id: "return-1", day: addDays(BASE, 99), value: 90 }, // returns day 99
      { id: "return-2", day: addDays(BASE, 100), value: 91 },
    ];
    // Journal covers days 40–60, right through the wearable's outage.
    const journalRecords: Rec[] = Array.from({ length: 21 }, (_unused, index) => ({
      id: `j${index}`,
      day: addDays(BASE, 40 + index),
      value: 60 + index,
    }));

    function offlinePulse(withJournal: boolean) {
      const clock = scriptedClock(Date.parse("2025-04-12T12:00:00Z")); // day 101
      const pulse = new Pulse({ timezone: TZ, now: clock.now });
      pulse.registerConnector(DAILY.make(dailyRecords));
      if (withJournal) {
        pulse.registerConnector(JOURNAL.make(journalRecords));
        pulse.connect(JOURNAL.sourceId);
      }
      pulse.connect(DAILY.sourceId);
      return { pulse, clock };
    }

    it("reports the outage as a gap when another source kept those days alive", async () => {
      const { pulse, clock } = offlinePulse(true);
      await backfillFrom(pulse, DAILY, "2024-12-01", clock);
      await backfillFrom(pulse, JOURNAL, "2024-12-01", clock);

      const dashboard = pulse.connectorDashboard({ windowDays: 120 });
      const dailyCard = cardOf(dashboard, DAILY);
      expect(dailyCard.gaps[0]).toEqual({ from: "2025-02-10", to: "2025-03-02", days: 21 });
      expect(dailyCard.missingDays).toBe(21);
      expect(dailyCard.longestGapDays).toBe(21);
      expect(dailyCard.attention.some((item) => item.message.includes("missing 21 of"))).toBe(true);
      // Freshness follows the newest event, not the length of the outage.
      expect(dailyCard.freshness).toBe("fresh");

      const journalCard = cardOf(dashboard, JOURNAL);
      expect(journalCard.freshness).toBe("unknown"); // irregular cadence is exempt from staleness judgement
      expect(journalCard.gaps).toEqual([]);
    });

    it("exempts shared blackouts: alone, the same outage reads as a holiday, not a fault", async () => {
      const { pulse, clock } = offlinePulse(false);
      await backfillFrom(pulse, DAILY, "2024-12-01", clock);

      const dashboard = pulse.connectorDashboard({ windowDays: 120 });
      const dailyCard = cardOf(dashboard, DAILY);
      expect(dashboard.blackoutDays.length).toBeGreaterThan(0); // exemption was active…
      expect(dailyCard.gaps).toEqual([]); // …and excused the whole outage
      expect(dailyCard.missingDays).toBe(0);
    });
  });

  describe("scenario 9 — connector version bumps mid-stream", () => {
    it.each(SDK_SHAPES.map((shape) => [shape.label, shape] as const))(
      "%s: each batch carries its own connectorVersion",
      async (_label, shape) => {
        const universe = mkRecords(6, "2025-06-10");
        const { pulse, clock } = await setup(shape, universe.slice(0, 3));
        const firstBatch = await backfillFrom(pulse, shape, "2025-06-01", clock);
        expect(firstBatch.error).toBeUndefined();

        pulse.registerConnector(shape.make(universe.slice(3), "1.1.1")); // same id, bumped version
        clock.advanceHours(24);
        const secondBatch = await backfillFrom(pulse, shape, "2025-06-01", clock);
        expect(secondBatch.error).toBeUndefined();
        expect(secondBatch.inserted).toBe(3);
        expect(pulse.store.size).toBe(6);

        for (const event of pulse.store.all()) {
          const expected = event.occurredAt < "2025-06-13" ? "1.0.0" : "1.1.1";
          expect(event.provenance.connectorVersion).toBe(expected);
        }
      },
    );

    it("tabular-import: every batch stamps its fixed version and nothing crashes", async () => {
      const records = mkRecords(3, "2025-06-10");
      const { pulse, clock } = await setup(TABULAR, records);
      await backfillFrom(pulse, TABULAR, "2025-06-01", clock);
      clock.advanceHours(24);
      const second = await backfillFrom(pulse, TABULAR, "2025-06-01", clock); // re-import the same file
      expect(second.error).toBeUndefined();
      expect(second.duplicates).toBe(3);
      expect(pulse.store.size).toBe(3);
      for (const event of pulse.store.all()) {
        expect(event.provenance.connectorVersion).toBe("1.0.0");
      }
    });
  });
});
