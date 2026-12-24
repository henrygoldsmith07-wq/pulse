/**
 * Discovery must not select a winner and then pretend it did not.
 *
 * ## The failure this prevents
 *
 * `evaluateTimeOfDay` and `evaluateAttributeSplit` both used to do the same
 * thing: take the group with the highest mean, then run one comparison of that
 * group against everything else and report its p-value.
 *
 * That p-value is not valid. The winner was chosen by looking at the data, so
 * the "best" group is the maximum over several noisy means — it is high partly
 * *because* the noise was high. Testing it on the same data and quoting the
 * p-value treats a choice made after the fact as though it had been declared in
 * advance, which is the textbook way to publish a finding built from nothing.
 *
 * With five time buckets, a pure-noise dataset produces a large apparent
 * "best" group every single time.
 *
 * ## The structure now
 *
 * 1. An omnibus Kruskal-Wallis asks whether the groups differ *at all*,
 *    without referring to any winner. Its p-value is selection-free.
 * 2. The winner is identified only after that gate passes.
 * 3. The contrast's p-value is multiplied by the number of groups searched
 *    (Bonferroni over the search), and that corrected value is what the family
 *    correction and the evidence ladder see.
 *
 * `evaluateDayOfWeek` is untouched on purpose: weekend and weekday are fixed
 * by the calendar before any data exists, so there is no search to pay for.
 */

import { describe, expect, it } from "vitest";
import { evaluateCandidate, type Candidate } from "../src/discovery/candidates.js";
import { normaliseEvent, type NormaliseContext } from "../src/events/normalise.js";
import type { PulseEvent } from "../src/events/schema.js";
import { addDays } from "../src/events/time.js";
import { createDefaultRegistry } from "../src/metrics/catalogue.js";
import { kruskalWallis } from "../src/statistics/comparisons.js";

/** Deterministic pseudo-random generator so these tests never flake. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const normalish = (rand: () => number, meanValue: number, sd: number): number => {
  const u = Math.max(1e-9, rand());
  const v = rand();
  const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  return meanValue + z * sd;
};

describe("kruskalWallis", () => {
  it("finds a real difference between clearly separated groups", () => {
    const rand = lcg(7);
    const low = Array.from({ length: 40 }, () => normalish(rand, 20, 3));
    const high = Array.from({ length: 40 }, () => normalish(rand, 40, 3));
    const result = kruskalWallis([low, high]);
    expect(result.insufficient).toBeUndefined();
    expect(result.pValue).toBeLessThan(0.001);
    expect(result.df).toBe(1);
  });

  it("finds nothing when the groups are drawn from the same distribution", () => {
    const rand = lcg(11);
    const groups = [0, 1, 2].map(() => Array.from({ length: 40 }, () => normalish(rand, 30, 6)));
    const result = kruskalWallis(groups);
    expect(result.pValue).toBeGreaterThan(0.05);
  });

  it("handles more than two groups", () => {
    const rand = lcg(23);
    const groups = [10, 30, 50].map((level) => Array.from({ length: 30 }, () => normalish(rand, level, 4)));
    expect(kruskalWallis(groups).pValue).toBeLessThan(0.001);
  });

  it("refuses to test a single group", () => {
    const result = kruskalWallis([Array.from({ length: 20 }, (_, i) => i)]);
    expect(result.insufficient).toMatch(/at least two/);
    expect(Number.isNaN(result.pValue)).toBe(true);
  });

  it("refuses when any group is too thin to rank reliably", () => {
    const result = kruskalWallis([[1, 2, 3, 4, 5], [6]]);
    expect(result.insufficient).toMatch(/fewer than 3/);
    expect(Number.isNaN(result.pValue)).toBe(true);
  });

  it("applies the tie correction rather than overstating significance", () => {
    // A metric with many identical days (minutes studied, step counts) is all
    // ties. Without correction H is inflated and a null result looks real.
    const tied = [Array.from({ length: 30 }, () => 5), Array.from({ length: 30 }, () => 5)];
    expect(kruskalWallis(tied).pValue).toBeGreaterThan(0.05);
  });

  it("does not report a winning group — that is the whole point", () => {
    // Reporting the largest group mean here would smuggle post-selection
    // thinking back in through the back door.
    const result = kruskalWallis([[1, 2, 3, 4, 5, 6], [20, 21, 22, 23, 24, 25]]);
    expect(result.meanB).toBeNaN();
    expect(result.difference).toBeNaN();
    expect(result.effect.value).toBeNaN();
  });
});

const registry = createDefaultRegistry();
const ctx: NormaliseContext = {
  connectorId: "revise",
  connectorVersion: "1.0.0",
  syncId: "sync-selection-bias",
  ingestMode: "synthetic",
  timezone: "UTC",
  now: () => Date.parse("2025-08-20T12:00:00Z"),
};

function timedAccuracyEvent(sourceEventId: string, date: string, hour: number, accuracy: number): PulseEvent {
  return normaliseEvent(
    {
      source: "revise",
      sourceEventId,
      type: "revise.attempt",
      category: "study",
      occurredAt: `${date}T${String(hour).padStart(2, "0")}:00:00Z`,
      metrics: { accuracy, marks_awarded: Math.round(accuracy * 10), marks_available: 10, response_ms: 120_000 },
      attributes: { method: "practice" },
    },
    ctx,
  );
}

const timeOfDayCandidate: Candidate = {
  id: "time-of-day",
  kind: "time-of-day",
  outcomeMetricId: "study.accuracy",
  question: "Does question accuracy depend on the time of day?",
};

describe("selection-bias safeguards on sitting clusters", () => {
  it("runs the time-of-day omnibus on sitting clusters, not raw sessions", () => {
    // One morning sitting of ten high reviews and one afternoon sitting of ten
    // low reviews: raw sessions would treat each sitting as ten independent
    // observations and let the omnibus gate pass. On sitting-level cluster
    // means the groups are indistinguishable overall, so the candidate is
    // skipped outright.
    const start = "2025-07-01";
    const events: PulseEvent[] = [];
    for (let day = 0; day < 21; day += 1) {
      const date = addDays(start, day);
      const morning = day === 0 ? 0.9 : 0.6;
      const afternoon = day === 1 ? 0.3 : 0.6;
      const morningRepeats = day === 0 ? 10 : 1;
      const afternoonRepeats = day === 1 ? 10 : 1;
      for (let i = 0; i < morningRepeats; i += 1) events.push(timedAccuracyEvent(`m-${day}-${i}`, date, 9, morning));
      for (let i = 0; i < afternoonRepeats; i += 1) events.push(timedAccuracyEvent(`a-${day}-${i}`, date, 14, afternoon));
    }

    const result = evaluateCandidate(timeOfDayCandidate, { events, registry });
    expect(result.skipped).toMatch(/indistinguishable overall/);
  });

  it("picks the winning group by sitting-level mean, not raw session mean", () => {
    // Morning has one sitting of twenty high sessions and twenty low sittings:
    // its raw session mean (0.55) beats afternoon's (0.50), but its sitting
    // mean (0.23) is far below afternoon's. The winner must be the group the
    // clustered contrast actually favours, so the reported difference is
    // positive and the label names the afternoon.
    const start = "2025-07-01";
    const events: PulseEvent[] = [];
    for (let day = 0; day < 21; day += 1) {
      const date = addDays(start, day);
      if (day === 0) {
        for (let i = 0; i < 20; i += 1) events.push(timedAccuracyEvent(`m-${day}-${i}`, date, 9, 0.9));
      } else {
        events.push(timedAccuracyEvent(`m-${day}`, date, 9, 0.2));
      }
      events.push(timedAccuracyEvent(`a-${day}`, date, 14, 0.5));
    }

    const result = evaluateCandidate(timeOfDayCandidate, { events, registry });
    expect(result.skipped).toBeUndefined();
    expect(result.groupALabel).toMatch(/afternoon/);
    expect(result.comparison!.difference).toBeGreaterThan(0);
  });
});