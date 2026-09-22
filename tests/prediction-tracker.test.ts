/**
 * PredictionOutcomeLedger tests.
 *
 * Pins the ledger's honesty contract: scores over resolved entries only,
 * exact MAE/bias arithmetic, interval coverage only when intervals were
 * actually supplied, honest nulls below the minimum-n bar, the
 * idempotence/conflict rules around double resolution, and write-through
 * persistence that never mutates on a failed resolve.
 *
 * All instants are pinned strings; nothing reads the wall clock and nothing
 * is random, so every id and score is reproducible byte-for-byte.
 */

import { describe, expect, it } from "vitest";
import {
  MIN_RESOLVED_FOR_SCORES,
  PredictionOutcomeLedger,
  createMemoryPredictionLedgerAdapter,
  type PredictionLedgerAdapter,
  type PredictionLedgerSnapshot,
} from "../src/predictions/tracker.js";

const T0 = "2025-06-01T08:00:00.000Z";

interface IssueSpec {
  predictedValue: number;
  targetDate: string;
  metricId?: string;
  horizonDays?: number;
  interval?: { low: number; high: number } | null;
}

async function seededLedger(specs: readonly IssueSpec[]): Promise<PredictionOutcomeLedger> {
  const ledger = new PredictionOutcomeLedger();
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    await ledger.record({
      targetMetricId: spec.metricId ?? "study.accuracy",
      predictedValue: spec.predictedValue,
      targetDate: spec.targetDate,
      horizonDays: spec.horizonDays ?? 1,
      issuedAt: T0,
      modelTag: "test-model",
      interval: spec.interval ?? null,
    });
  }
  return ledger;
}

/** Issues then resolves five predictions whose errors are +2, −2, +1, −1, 0. */
async function ledgerWithFiveResolved(): Promise<{ ledger: PredictionOutcomeLedger; ids: string[] }> {
  const errors = [2, -2, 1, -1, 0];
  const ledger = await seededLedger(
    errors.map((error, i) => ({ predictedValue: 10 + error, targetDate: `2025-06-${String(i + 1).padStart(2, "0")}` })),
  );
  const ids = ledger.list().map((record) => record.id);
  for (let i = 0; i < ids.length; i += 1) {
    await ledger.resolve(ids[i]!, { observedValue: 10, resolvedAt: `2025-07-0${i + 1}T12:00:00.000Z` });
  }
  return { ledger, ids };
}

describe("issuing predictions", () => {
  it("echoes the input fields and derives a deterministic id", async () => {
    const first = new PredictionOutcomeLedger();
    const second = new PredictionOutcomeLedger();
    const input = {
      targetMetricId: "sleep.duration",
      predictedValue: 421.5,
      targetDate: "2025-06-02",
      horizonDays: 3,
      issuedAt: T0,
      modelTag: "ridge-v1",
    };
    const a = await first.record(input);
    const b = await second.record(input);

    expect(a.id).toMatch(/^pred-[0-9a-f]{16}$/);
    expect(a.id).toBe(b.id); // same content, same issue order → same id
    expect(a.outcome).toBeNull();
    expect(a.modelTag).toBe("ridge-v1");
    expect(a.predictedValue).toBe(421.5);
    // The returned record is a copy: mutating it cannot reach live state.
    a.predictedValue = -1;
    expect(first.list()[0]!.predictedValue).toBe(421.5);
  });

  it("validates inputs at the boundary", async () => {
    const ledger = new PredictionOutcomeLedger();
    const base = { targetDate: "2025-06-02", horizonDays: 1, issuedAt: T0 };
    await expect(ledger.record({ ...base, targetMetricId: "", predictedValue: 1 })).rejects.toThrow(/targetMetricId/);
    await expect(ledger.record({ ...base, targetMetricId: "m", predictedValue: Number.NaN })).rejects.toThrow(/predictedValue/);
    await expect(ledger.record({ ...base, targetMetricId: "m", predictedValue: Number.POSITIVE_INFINITY })).rejects.toThrow(/predictedValue/);
    await expect(ledger.record({ ...base, targetMetricId: "m", predictedValue: 1, targetDate: "06-02-2025" })).rejects.toThrow(/targetDate/);
    await expect(ledger.record({ ...base, targetMetricId: "m", predictedValue: 1, targetDate: "2025-02-30" })).rejects.toThrow(/real calendar date/);
    await expect(ledger.record({ ...base, targetMetricId: "m", predictedValue: 1, issuedAt: "not-an-instant" })).rejects.toThrow(/issuedAt/);
    await expect(ledger.record({ ...base, targetMetricId: "m", predictedValue: 1, issuedAt: "2025-06-01" })).rejects.toThrow(/issuedAt/);
    await expect(ledger.record({ ...base, targetMetricId: "m", predictedValue: 1, horizonDays: 0 })).rejects.toThrow(/horizonDays/);
    await expect(ledger.record({ ...base, targetMetricId: "m", predictedValue: 1, horizonDays: 1.5 })).rejects.toThrow(/horizonDays/);
  });

  it("persists through the adapter immediately (write-through)", async () => {
    const adapter = createMemoryPredictionLedgerAdapter();
    const ledger = new PredictionOutcomeLedger(adapter);
    await ledger.record({ targetMetricId: "m", predictedValue: 5, targetDate: "2025-06-02", horizonDays: 1, issuedAt: T0 });
    const stored = (await adapter.load()) as PredictionLedgerSnapshot;
    expect(stored.records).toHaveLength(1);
    expect(stored.version).toBe(2);
  });
});

describe("resolving outcomes", () => {
  it("attaches the outcome and reports it via list filters", async () => {
    const { ledger } = await ledgerWithFiveResolved();
    expect(ledger.list()).toHaveLength(5);
    expect(ledger.list({ resolvedOnly: true })).toHaveLength(5);
    expect(ledger.size()).toBe(5);

    const fresh = await seededLedger([{ predictedValue: 3, targetDate: "2025-06-01" }]);
    const [pending] = fresh.list();
    await fresh.resolve(pending!.id, { observedValue: 4, resolvedAt: "2025-06-02T00:00:00.000Z" });
    expect(fresh.list({ resolvedOnly: true })).toHaveLength(1);
    expect(fresh.list()[0]!.outcome).toEqual({ observedValue: 4, resolvedAt: "2025-06-02T00:00:00.000Z" });
  });

  it("returns deep defensive copies of resolved outcomes and issued intervals", async () => {
    const ledger = await seededLedger([
      { predictedValue: 5, targetDate: "2025-06-02", interval: { low: 4, high: 7 } },
    ]);
    const issued = ledger.list()[0]!;
    const resolved = await ledger.resolve(issued.id, {
      observedValue: 6,
      resolvedAt: "2025-06-03T12:00:00.000Z",
    });

    resolved.outcome!.observedValue = 999;
    resolved.interval!.low = -999;
    const listed = ledger.list()[0]!;
    expect(listed.outcome!.observedValue).toBe(6);
    expect(listed.interval).toEqual({ low: 4, high: 7 });
    expect(listed.intervalProvenance).toBe("issued");

    listed.interval!.high = 999;
    expect(ledger.list()[0]!.interval).toEqual({ low: 4, high: 7 });
  });

  it("rejects impossible issue-time intervals and outcomes timestamped before issue", async () => {
    const ledger = new PredictionOutcomeLedger();
    await expect(
      ledger.record({
        targetMetricId: "m",
        predictedValue: 5,
        targetDate: "2025-06-02",
        horizonDays: 1,
        issuedAt: T0,
        interval: { low: 8, high: 4 },
      }),
    ).rejects.toThrow(/interval\.low.*<=.*interval\.high/i);

    const issued = await ledger.record({
      targetMetricId: "m",
      predictedValue: 5,
      targetDate: "2025-06-02",
      horizonDays: 1,
      issuedAt: T0,
    });
    const id = issued.id;

    await expect(
      ledger.resolve(id, {
        observedValue: 5,
        resolvedAt: "2025-06-03T12:00:00.000Z",
        interval: { low: 4, high: 8 },
      }),
    ).rejects.toThrow(/intervals must be recorded at issue time/i);

    await expect(
      ledger.resolve(id, {
        observedValue: 5,
        resolvedAt: "2025-05-31T23:59:59.000Z",
      }),
    ).rejects.toThrow(/before issuedAt/i);

    await expect(
      ledger.resolve(id, {
        observedValue: 5,
        resolvedAt: "not-an-instant",
      }),
    ).rejects.toThrow(/resolvedAt/i);

    expect(ledger.list()[0]!.outcome).toBeNull();
  });

  it("is idempotent for an identical re-resolve and refuses conflicting ones", async () => {
    const { ledger, ids } = await ledgerWithFiveResolved();
    const id = ids[0]!;

    const again = await ledger.resolve(id, { observedValue: 10, resolvedAt: "2025-07-01T12:00:00.000Z" });
    expect(again.outcome).toEqual({ observedValue: 10, resolvedAt: "2025-07-01T12:00:00.000Z" });
    expect(ledger.size()).toBe(5);

    await expect(ledger.resolve(id, { observedValue: 99, resolvedAt: "2025-07-01T12:00:00.000Z" })).rejects.toThrow(new RegExp(id));
    await expect(ledger.resolve(id, { observedValue: 10, resolvedAt: "2025-09-09T00:00:00.000Z" })).rejects.toThrow(/already resolved/);
    expect(ledger.list()[0]!.outcome!.observedValue).toBe(10);
  });

  it("throws naming the id for unknown ids and leaves state untouched", async () => {
    const { ledger } = await ledgerWithFiveResolved();
    const before = JSON.stringify(ledger.list());
    await expect(ledger.resolve("pred-does-not-exist", { observedValue: 1, resolvedAt: T0 })).rejects.toThrow(/pred-does-not-exist/);
    expect(JSON.stringify(ledger.list())).toBe(before);
    expect(ledger.scores().n).toBe(5);
  });
});

describe("scores", () => {
  it("computes exact mae and bias over five resolved entries", async () => {
    const { ledger } = await ledgerWithFiveResolved();
    const report = ledger.scores();
    // Errors +2 −2 +1 −1 0: |errors| sum to 6 over 5; signed errors cancel.
    expect(report.n).toBe(5);
    expect(report.metricCount).toBe(1);
    expect(report.mae).toBeCloseTo(6 / 5, 12);
    expect(report.bias).toBeCloseTo(0, 12);
  });

  it("counts only resolved entries", async () => {
    const ledger = await seededLedger([
      { predictedValue: 1, targetDate: "2025-06-01" },
      { predictedValue: 2, targetDate: "2025-06-02" },
      { predictedValue: 3, targetDate: "2025-06-03" },
    ]);
    const [first, second] = ledger.list();
    await ledger.resolve(first!.id, { observedValue: 1, resolvedAt: T0 });
    await ledger.resolve(second!.id, { observedValue: 4, resolvedAt: T0 });
    const report = ledger.scores();
    expect(report.n).toBe(2);
    expect(report.mae).toBeNull(); // below minimum n — honest null despite resolvable data
  });

  it("refuses to average raw errors across metrics with different units", async () => {
    const ledger = new PredictionOutcomeLedger();
    for (let i = 0; i < 5; i += 1) {
      const study = await ledger.record({
        targetMetricId: "study.accuracy",
        predictedValue: 0.8,
        targetDate: `2025-06-${String(i + 1).padStart(2, "0")}`,
        horizonDays: 1,
        issuedAt: T0,
      });
      await ledger.resolve(study.id, {
        observedValue: 0.7,
        resolvedAt: `2025-07-${String(i + 1).padStart(2, "0")}T12:00:00.000Z`,
      });

      const sleep = await ledger.record({
        targetMetricId: "sleep.duration",
        predictedValue: 450,
        targetDate: `2025-06-${String(i + 10).padStart(2, "0")}`,
        horizonDays: 1,
        issuedAt: T0,
      });
      await ledger.resolve(sleep.id, {
        observedValue: 420,
        resolvedAt: `2025-07-${String(i + 10).padStart(2, "0")}T12:00:00.000Z`,
      });
    }

    const mixed = ledger.scores();
    expect(mixed.n).toBe(10);
    expect(mixed.metricCount).toBe(2);
    expect(mixed.mae).toBeNull();
    expect(mixed.bias).toBeNull();

    const studyOnly = ledger.scores({ targetMetricId: "study.accuracy" });
    expect(studyOnly.n).toBe(5);
    expect(studyOnly.metricCount).toBe(1);
    expect(studyOnly.mae).toBeCloseTo(0.1, 12);

    const sleepOnly = ledger.scores({ targetMetricId: "sleep.duration" });
    expect(sleepOnly.mae).toBeCloseTo(30, 12);
  });

  it("returns honest nulls below MIN_RESOLVED_FOR_SCORES", async () => {
    const partial = await seededLedger([
      { predictedValue: 1, targetDate: "2025-06-01" },
      { predictedValue: 2, targetDate: "2025-06-02" },
      { predictedValue: 3, targetDate: "2025-06-03" },
      { predictedValue: 4, targetDate: "2025-06-04" },
    ]);
    for (const record of partial.list()) {
      await partial.resolve(record.id, { observedValue: record.predictedValue, resolvedAt: T0 });
    }
    const report = partial.scores();
    expect(MIN_RESOLVED_FOR_SCORES).toBe(5);
    expect(report.n).toBe(4);
    expect(report.metricCount).toBe(1);
    expect(report.mae).toBeNull();
    expect(report.bias).toBeNull();
    expect(report.withinIntervalShare).toBeNull();

    // The fifth resolved entry crosses the bar and numbers appear.
    await partial.record({ targetMetricId: "study.accuracy", predictedValue: 5, targetDate: "2025-06-05", horizonDays: 1, issuedAt: T0 });
    const [fifth] = partial.list({ resolvedOnly: false }).slice(-1);
    await partial.resolve(fifth!.id, { observedValue: 5, resolvedAt: T0 });
    expect(partial.scores().mae).not.toBeNull();
    expect(partial.scores().mae).toBeCloseTo(0, 12);
  });

  it("scores interval coverage only from intervals frozen before outcomes", async () => {
    const adapter = createMemoryPredictionLedgerAdapter();
    const ledger = new PredictionOutcomeLedger(adapter);
    for (let i = 0; i < 5; i += 1) {
      const issued = await ledger.record({
        targetMetricId: "m",
        predictedValue: 10,
        targetDate: `2025-06-0${i + 1}`,
        horizonDays: 1,
        issuedAt: T0,
        interval: { low: 8, high: 12 },
      });
      // Three of five observations land inside the already-frozen [8, 12].
      const inside = i < 3;
      await ledger.resolve(issued.id, {
        observedValue: inside ? 9 + i : 20,
        resolvedAt: T0,
      });
    }
    expect(ledger.scores().withinIntervalShare).toBeCloseTo(0.6, 12);
    expect(ledger.scores().mae).toBeGreaterThan(0);

    // Fewer than the minimum carrying issued intervals → null share, real mae.
    const sparse = new PredictionOutcomeLedger();
    for (let i = 0; i < 5; i += 1) {
      const issued = await sparse.record({
        targetMetricId: "m",
        predictedValue: 10,
        targetDate: `2025-06-0${i + 1}`,
        horizonDays: 1,
        issuedAt: T0,
        ...(i < 2 ? { interval: { low: 0, high: 100 } } : {}),
      });
      await sparse.resolve(issued.id, {
        observedValue: 10,
        resolvedAt: T0,
      });
    }
    expect(sparse.scores().withinIntervalShare).toBeNull();
    expect(sparse.scores().mae).toBeCloseTo(0, 12);
  });

  it("rejects an invalid since instant instead of silently ignoring the filter", async () => {
    const { ledger } = await ledgerWithFiveResolved();
    expect(() => ledger.scores({ since: "yesterday-ish" })).toThrow(/since.*ISO-8601 instant/i);
    expect(() => ledger.scores({ since: "2025-07-03" })).toThrow(/since.*ISO-8601 instant/i);
  });

  it("honours the since filter on resolvedAt", async () => {
    const { ledger } = await ledgerWithFiveResolved();
    expect(ledger.scores({ since: "2025-07-03T00:00:00.000Z" }).n).toBe(3);
    expect(ledger.scores({ since: T0 }).n).toBe(5);
    expect(ledger.scores({ since: "2030-01-01T00:00:00.000Z" })).toMatchObject({ n: 0, mae: null, bias: null });
  });
});

describe("persistence round-trip", () => {
  it("restores records and scores through a shared adapter", async () => {
    const adapter = createMemoryPredictionLedgerAdapter();
    const writer = new PredictionOutcomeLedger(adapter);
    const errors = [2, -2, 1, -1, 0];
    for (let i = 0; i < errors.length; i += 1) {
      const issued = await writer.record({
        targetMetricId: "study.accuracy",
        predictedValue: 10 + errors[i]!,
        targetDate: `2025-06-0${i + 1}`,
        horizonDays: 1,
        issuedAt: T0,
        modelTag: "ridge-v1",
      });
      await writer.resolve(issued.id, { observedValue: 10, resolvedAt: `2025-07-0${i + 1}T12:00:00.000Z` });
    }

    const reader = new PredictionOutcomeLedger(adapter);
    await reader.load();
    expect(reader.size()).toBe(5);
    expect(reader.list().map((record) => record.id)).toEqual(writer.list().map((record) => record.id));
    expect(reader.scores()).toEqual(writer.scores());
    expect(reader.scores().mae).toBeCloseTo(6 / 5, 12);
  });

  it("does not alias nested outcome objects through the memory adapter", async () => {
    const adapter = createMemoryPredictionLedgerAdapter();
    const writer = new PredictionOutcomeLedger(adapter);
    const issued = await writer.record({
      targetMetricId: "m",
      predictedValue: 5,
      targetDate: "2025-06-02",
      horizonDays: 1,
      issuedAt: T0,
      interval: { low: 4, high: 7 },
    });
    await writer.resolve(issued.id, {
      observedValue: 6,
      resolvedAt: "2025-06-03T12:00:00.000Z",
    });

    const snapshot = (await adapter.load())!;
    snapshot.records[0]!.outcome!.observedValue = 1000;
    snapshot.records[0]!.interval!.low = -1000;

    const fresh = new PredictionOutcomeLedger(adapter);
    await fresh.load();
    expect(fresh.list()[0]!.outcome!.observedValue).toBe(6);
    expect(fresh.list()[0]!.interval).toEqual({ low: 4, high: 7 });
  });

  it("migrates v1 post-outcome intervals but excludes them from coverage scoring", async () => {
    const legacyRecords = Array.from({ length: 5 }, (_, index) => ({
      id: `legacy-${index}`,
      targetMetricId: "m",
      predictedValue: 10,
      targetDate: `2025-06-0${index + 1}`,
      horizonDays: 1,
      issuedAt: T0,
      modelTag: "legacy",
      outcome: {
        observedValue: 10,
        resolvedAt: `2025-07-0${index + 1}T12:00:00.000Z`,
        interval: { low: 9, high: 11 },
      },
    }));
    const adapter: PredictionLedgerAdapter = {
      async load() {
        return { version: 1, records: legacyRecords as never };
      },
      async save() {},
    };

    const ledger = new PredictionOutcomeLedger(adapter);
    await ledger.load();
    const first = ledger.list()[0]!;
    expect(first.interval).toEqual({ low: 9, high: 11 });
    expect(first.intervalProvenance).toBe("legacy-resolve");
    expect(first.outcome).toEqual({
      observedValue: 10,
      resolvedAt: "2025-07-01T12:00:00.000Z",
    });
    expect(ledger.scores().n).toBe(5);
    expect(ledger.scores().withinIntervalShare).toBeNull();
  });

  it("leaves memory and storage untouched when a resolve fails", async () => {
    const adapter = createMemoryPredictionLedgerAdapter();
    const ledger = new PredictionOutcomeLedger(adapter);
    const issued = await ledger.record({
      targetMetricId: "m",
      predictedValue: 7,
      targetDate: "2025-06-01",
      horizonDays: 1,
      issuedAt: T0,
    });
    const beforeStorage = JSON.stringify(await adapter.load());
    const beforeMemory = JSON.stringify(ledger.list());

    await expect(ledger.resolve("pred-missing", { observedValue: 7, resolvedAt: T0 })).rejects.toThrow(/pred-missing/);
    await expect(ledger.resolve(issued.id, { observedValue: Number.NaN, resolvedAt: T0 })).rejects.toThrow(/observedValue/);

    expect(JSON.stringify(await adapter.load())).toBe(beforeStorage);
    expect(JSON.stringify(ledger.list())).toBe(beforeMemory);
    expect(ledger.list()[0]!.outcome).toBeNull();
  });
});
