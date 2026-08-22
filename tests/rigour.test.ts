/**
 * Tests for the analytics rigour pack.
 *
 * Every stochastic path runs on a pinned seed and every date is pinned to
 * June 2025, so failures are reproducible rather than flaky-by-tuesday. The
 * planted-effect cases are constructed to have an unambiguous right answer;
 * the point is that the checks find it without being told where to look.
 */

import { describe, expect, it } from "vitest";
import {
  detectMetricLeakage,
  detectPseudoreplication,
  negativeOutcomeCheck,
  placeboPermutationTest,
} from "../src/discovery/rigour.js";
import { normaliseEvent } from "../src/events/normalise.js";
import { addDays } from "../src/events/time.js";
import type { PulseEvent } from "../src/events/schema.js";
import type { MetricDefinition } from "../src/metrics/registry.js";
import { MetricRegistry } from "../src/metrics/registry.js";
import { mean } from "../src/statistics/descriptive.js";
import { createRng, normalDeviate } from "../src/statistics/random.js";

const DAY_ZERO = "2025-06-10";

/** Safe sequential dates: day 0 = 2025-06-10, no month overflow. */
function dayN(n: number): string {
  return addDays(DAY_ZERO, n);
}

function mkEvent(occurredAt: string, metrics: Record<string, number>): PulseEvent {
  return normaliseEvent(
    {
      source: "revise",
      type: "revise.review",
      category: "study",
      occurredAt,
      metrics,
      attributes: {},
    },
    { connectorId: "revise", connectorVersion: "1.0.0", syncId: "rigour-tests", ingestMode: "synthetic", timezone: "UTC" },
  );
}

function define(id: string, name: string, metricKey: string): MetricDefinition {
  return {
    id,
    name,
    description: `${name} for rigour tests`,
    category: "study",
    source: "revise",
    eventTypes: ["revise.review"],
    metricKey,
    unit: "count",
    aggregation: "mean",
    direction: "neutral",
    role: "context",
    minSampleForInsight: 20,
  };
}

function rigourRegistry(): MetricRegistry {
  return new MetricRegistry().registerAll([
    define("study.minutes", "Minutes studied", "minutes"),
    define("wellbeing.mood", "Mood rating", "mood"),
    define("schedule.free_blocks", "Calendar free blocks", "free_blocks"),
  ]);
}

const differenceInMeans = (exposed: readonly number[], unexposed: readonly number[]): number =>
  mean(exposed) - mean(unexposed);

describe("placebo permutation test", () => {
  it("finds a small empirical p when the timing genuinely matters", () => {
    const n = 40;
    const rng = createRng("rigour-planted");
    const exposure: number[] = [];
    const outcome: number[] = [];
    for (let i = 0; i < n; i += 1) {
      const exposed = i % 2 === 0 ? 1 : 0;
      exposure.push(exposed);
      // A real +4 shift on exposed days, buried in unit-variance noise —
      // obvious to the eye, but the test has no eye.
      outcome.push((exposed === 1 ? 6 : 2) + normalDeviate(rng, 0, 1));
    }

    const result = placeboPermutationTest(exposure, outcome, differenceInMeans, {
      iterations: 2000,
      seed: "rigour-placebo",
    });
    expect(result.skippedReason).toBeUndefined();
    expect(result.observedStat).toBeGreaterThan(2);
    expect(result.empiricalP).toBeLessThanOrEqual(0.05);
    expect(result.permutations).toBe(2000);
    expect(result.exposedDays).toBe(20);
  });

  it("stays calm on null data where labels carry no information", () => {
    const n = 40;
    const rng = createRng("rigour-null");
    const exposure: number[] = [];
    const outcome: number[] = [];
    for (let i = 0; i < n; i += 1) {
      exposure.push(i % 2 === 0 ? 1 : 0);
      outcome.push(normalDeviate(rng, 0, 1));
    }

    const result = placeboPermutationTest(exposure, outcome, differenceInMeans, {
      iterations: 2000,
      seed: "rigour-placebo-null",
    });
    expect(result.skippedReason).toBeUndefined();
    // Deterministic seed, so the exact behaviour is stable; the margin above
    // 0.05 is deliberate room rather than a knife-edge assertion.
    expect(result.empiricalP).toBeGreaterThan(0.15);
  });

  it("is byte-identical across runs on the same seed", () => {
    const n = 30;
    const rng = createRng("rigour-determinism");
    const exposure = Array.from({ length: n }, (_, i) => (i % 3 === 0 ? 1 : 0));
    const outcome = Array.from({ length: n }, () => normalDeviate(rng, 5, 2));

    const first = placeboPermutationTest(exposure, outcome, differenceInMeans, { iterations: 500, seed: 12345 });
    const second = placeboPermutationTest(exposure, outcome, differenceInMeans, { iterations: 500, seed: 12345 });
    expect(second).toEqual(first);
  });

  it("refuses to run on constant outcomes or starved groups", () => {
    const constant = placeboPermutationTest([1, 1, 1, 0, 0, 0], [7, 7, 7, 7, 7, 7], differenceInMeans, {});
    expect(constant.skippedReason).toMatch(/constant/i);
    expect(constant.permutations).toBe(0);
    expect(Number.isNaN(constant.empiricalP)).toBe(true);

    const thin = placeboPermutationTest([1, 0, 0, 0, 0, 0], [3, 1, 2, 4, 2, 3], differenceInMeans, {});
    expect(thin.skippedReason).toMatch(/exposed/);

    expect(() => placeboPermutationTest([1, 0], [1], differenceInMeans, {})).toThrow(/equal-length/);
    expect(() => placeboPermutationTest([1, 0.5], [1, 2], differenceInMeans, {})).toThrow(/0 or 1/);
  });
});

describe("negative outcome check", () => {
  function buildDays(count: number, buildMetrics: (index: number) => Record<string, number>): PulseEvent[] {
    return Array.from({ length: count }, (_, index) => mkEvent(`${dayN(index)}T12:00:00.000Z`, buildMetrics(index)));
  }

  it("flags an exposure that moves a control it has no route to", () => {
    // Study minutes are manufactured from calendar free-blocks — scheduling,
    // not studying — while mood comes from an independent stream.
    const freeBlockRng = createRng("rigour-freeblocks");
    const noiseRng = createRng("rigour-minutes-noise");
    const moodRng = createRng("rigour-mood-independent");
    const events = buildDays(28, () => {
      const freeBlocks = Math.round(freeBlockRng.next() * 4);
      return {
        minutes: 20 + 15 * freeBlocks + normalDeviate(noiseRng, 0, 2),
        mood: 55 + normalDeviate(moodRng, 0, 5),
        free_blocks: freeBlocks,
      };
    });

    const report = negativeOutcomeCheck(events, rigourRegistry(), "study.minutes", [
      "schedule.free_blocks",
      "wellbeing.mood",
    ]);

    const calendar = report.controls.find((control) => control.metricId === "schedule.free_blocks")!;
    expect(calendar.alignedDays).toBeGreaterThanOrEqual(14);
    expect(calendar.suspicious).toBe(true);
    expect(Math.abs(calendar.correlation.r)).toBeGreaterThan(0.3);
    expect(calendar.reason).toMatch(/threshold/);
    expect(report.suspicious).toBe(true);
  });

  it("passes genuinely clean data", () => {
    const minutesRng = createRng("rigour-clean-minutes");
    const moodRng = createRng("rigour-clean-mood");
    const blocksRng = createRng("rigour-clean-blocks");
    const events = buildDays(28, () => ({
      minutes: 25 + normalDeviate(minutesRng, 0, 4),
      mood: 55 + normalDeviate(moodRng, 0, 6),
      free_blocks: Math.round(blocksRng.next() * 4),
    }));

    const report = negativeOutcomeCheck(events, rigourRegistry(), "study.minutes", [
      "wellbeing.mood",
      "schedule.free_blocks",
    ]);
    expect(report.suspicious).toBe(false);
    expect(report.controls.every((control) => control.adequatelyPowered)).toBe(true);
    expect(report.controls.every((control) => Math.abs(control.correlation.r) <= 0.3)).toBe(true);
  });

  it("abstains rather than clears a control when the window is too short", () => {
    const freeBlockRng = createRng("rigour-thin-blocks");
    const events = buildDays(6, () => ({
      minutes: 20 + 15 * Math.round(freeBlockRng.next() * 4),
      free_blocks: Math.round(freeBlockRng.next() * 4),
    }));

    const report = negativeOutcomeCheck(events, rigourRegistry(), "study.minutes", ["schedule.free_blocks"]);
    const calendar = report.controls[0]!;
    expect(calendar.adequatelyPowered).toBe(false);
    expect(calendar.suspicious).toBe(false);
    expect(report.suspicious).toBe(false);
    expect(calendar.reason).toMatch(/aligned day/);
  });
});

describe("pseudoreplication detection", () => {
  it("warns when intraday duplicates are pooled as independent", () => {
    const rows = [0, 1, 2].flatMap((dayIndex) =>
      Array.from({ length: 5 }, (_, repeat) => ({ date: dayN(dayIndex), value: 80 + repeat })),
    );

    const report = detectPseudoreplication(rows);
    expect(report.totalRows).toBe(15);
    expect(report.distinctDays).toBe(3);
    expect(report.repeatsPerDayMax).toBe(5);
    expect(report.inflationRatio).toBeCloseTo(5, 10);
    expect(report.warning).toMatch(/not independent/);
  });

  it("stays silent on honest daily aggregates", () => {
    const rows = Array.from({ length: 21 }, (_, index) => ({ date: dayN(index), value: index % 7 }));
    const report = detectPseudoreplication(rows);
    expect(report.totalRows).toBe(21);
    expect(report.distinctDays).toBe(21);
    expect(report.inflationRatio).toBeCloseTo(1, 10);
    expect(report.repeatsPerDayMax).toBe(1);
    expect(report.warning).toBeNull();
  });

  it("handles an empty series without dividing by zero", () => {
    const report = detectPseudoreplication([]);
    expect(report.totalRows).toBe(0);
    expect(report.distinctDays).toBe(0);
    expect(report.inflationRatio).toBe(0);
    expect(report.warning).toBeNull();
  });
});

describe("metric leakage detection", () => {
  it("flags exposures recorded after the outcome they claim to explain", () => {
    const exposure = Array.from({ length: 10 }, (_, index) => ({ date: dayN(index), occurredAt: `${dayN(index)}T18:00:00.000Z` }));
    const outcome = Array.from({ length: 10 }, (_, index) => ({ date: dayN(index), occurredAt: `${dayN(index)}T08:00:00.000Z` }));

    const report = detectMetricLeakage(exposure, outcome);
    expect(report.leakingDates).toEqual(Array.from({ length: 10 }, (_, index) => dayN(index)));
    expect(report.shareOfExposureRows).toBe(1);
    expect(report.verdict).toMatch(/Same-day leakage/);
  });

  it("reports zero leakage when every exposure precedes its day's outcome", () => {
    const exposure = Array.from({ length: 12 }, (_, index) => ({ date: dayN(index), occurredAt: `${dayN(index)}T07:00:00.000Z` }));
    const outcome = Array.from({ length: 12 }, (_, index) => ({ date: dayN(index), occurredAt: `${dayN(index)}T20:00:00.000Z` }));

    const report = detectMetricLeakage(exposure, outcome);
    expect(report.leakingDates).toEqual([]);
    expect(report.shareOfExposureRows).toBe(0);
    expect(report.verdict).toMatch(/No leakage/);
  });

  it("calls a single stray row negligible rather than damning", () => {
    const exposure = Array.from({ length: 60 }, (_, index) => ({ date: dayN(index), occurredAt: `${dayN(index)}T07:00:00.000Z` }));
    const outcome = Array.from({ length: 60 }, (_, index) => ({ date: dayN(index), occurredAt: `${dayN(index)}T20:00:00.000Z` }));
    exposure[17] = { ...exposure[17]!, occurredAt: `${dayN(17)}T23:00:00.000Z` };

    const report = detectMetricLeakage(exposure, outcome);
    expect(report.leakingDates).toEqual([dayN(17)]);
    expect(report.shareOfExposureRows).toBeCloseTo(1 / 60, 10);
    expect(report.verdict).toMatch(/Negligible/);
  });

  it("rejects timestamps that cannot be parsed instead of guessing", () => {
    const exposure = [{ date: dayN(0), occurredAt: "yesterday-ish" }];
    const outcome = [{ date: dayN(0), occurredAt: `${dayN(0)}T08:00:00.000Z` }];
    expect(() => detectMetricLeakage(exposure, outcome)).toThrow(/parseable/);
  });
});
