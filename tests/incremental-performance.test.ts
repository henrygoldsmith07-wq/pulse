/**
 * Incremental discovery performance budgets.
 *
 * The regression this file exists to catch: analysis that gets slower as
 * history accumulates. Before the incremental path, every automatic sync
 * (every five minutes, and on every tab focus) re-ran a full discovery scan
 * over the entire event history — ~20s of work on a two-year dataset that
 * happened whether one day or one year of data changed.
 *
 * Budget philosophy follows performance.test.ts: generous caps that catch an
 * order-of-magnitude regression (a hidden full re-scan on a tiny sync), never
 * milliseconds policing on shared hardware. The load-bearing assertion is the
 * *ratio*: a one-day incremental scan must be a small fraction of the cold
 * full scan over the same history, because that ratio is what makes Pulse
 * usable after years of data rather than progressively less so.
 *
 * Determinism: the same fixed-seed generator as performance.test.ts, the
 * same pinned clock, and the real ingest path (normaliseEvent + store.put).
 */

import { describe, expect, it, beforeAll } from "vitest";
import { Pulse } from "../src/pulse.js";
import { normaliseEvent } from "../src/events/normalise.js";
import type { PulseEvent } from "../src/events/schema.js";
import type { RawEventInput } from "../src/events/normalise.js";
import { createRng } from "../src/statistics/random.js";

const DAYS = 730;
const NOW_MS = Date.parse("2026-01-10T00:00:00Z");
const TZ = "UTC";

/** The same realistic per-source day mix as performance.test.ts (28 events). */
function dayOfRawRecords(dayIndex: number): RawEventInput[] {
  const rng = createRng(`perf-history:${dayIndex}`);
  const base = NOW_MS - (DAYS - dayIndex) * 86_400_000;
  const records: RawEventInput[] = [];
  const rpe = 5 + Math.sin(dayIndex / 7) * 1.5 + rng.next();
  const accuracy = Math.min(0.98, 0.55 + 0.02 * (rpe - 5) + rng.next() * 0.15);
  const minutes = 20 + Math.round(rng.next() * 40);

  for (let i = 0; i < 12; i += 1) {
    records.push({
      source: "revise",
      sourceEventId: `perf-review-${dayIndex}-${i}`,
      type: "revise.review",
      category: "study",
      occurredAt: new Date(base + (9 + i) * 3_600_000).toISOString(),
      metrics: { accuracy, recall_grade: 1 + Math.round(accuracy * 2), response_ms: 4_000 + rng.next() * 8_000 },
      subject: i % 2 ? "physics" : "maths",
    });
  }
  for (let i = 0; i < 6; i += 1) {
    records.push({
      source: "le-studio-french",
      sourceEventId: `perf-freview-${dayIndex}-${i}`,
      type: "french.review",
      category: "language",
      occurredAt: new Date(base + (13 + i) * 3_600_000).toISOString(),
      metrics: { accuracy: Math.min(0.99, accuracy + rng.next() * 0.2) },
    });
  }
  records.push({
    source: "le-studio-french",
    sourceEventId: `perf-speaking-${dayIndex}`,
    type: "french.speaking",
    category: "language",
    occurredAt: new Date(base + 18 * 3_600_000).toISOString(),
    metrics: { duration_minutes: minutes, pronunciation_score: Math.min(0.99, 0.5 + rng.next() * 0.4) },
  });
  records.push({
    source: "arise",
    sourceEventId: `perf-workout-${dayIndex}`,
    type: "arise.workout",
    category: "exercise",
    occurredAt: new Date(base + 17 * 3_600_000).toISOString(),
    metrics: { mean_rpe: rpe, total_volume_kg: 4_000 + rng.next() * 3_000, sets_completed: 12 + Math.round(rng.next() * 8) },
  });
  records.push({
    source: "arise",
    sourceEventId: `perf-readiness-${dayIndex}`,
    type: "arise.readiness",
    category: "wellbeing",
    occurredAt: new Date(base + 7 * 3_600_000).toISOString(),
    metrics: { readiness_score: 50 + rng.next() * 40, sleep_score: 4 + rng.next() * 5 },
  });
  records.push({
    source: "wearable",
    sourceEventId: `perf-daily-${dayIndex}`,
    type: "wearable.daily",
    category: "wellbeing",
    occurredAt: new Date(base + 6 * 3_600_000).toISOString(),
    metrics: {
      steps: 3_000 + Math.round(rng.next() * 9_000),
      resting_hr_bpm: 52 + Math.round(rng.next() * 12),
      sleep_minutes: 300 + Math.round(rng.next() * 180),
    },
  });
  for (let i = 0; i < 4; i += 1) {
    records.push({
      source: "forq",
      sourceEventId: `perf-meal-${dayIndex}-${i}`,
      type: "forq.meal",
      category: "wellbeing",
      occurredAt: new Date(base + (8 + i * 3) * 3_600_000).toISOString(),
      metrics: { energy_kcal: 400 + Math.round(rng.next() * 600) },
    });
  }
  for (let i = 0; i < 2; i += 1) {
    records.push({
      source: "habit",
      sourceEventId: `perf-habit-${dayIndex}-${i}`,
      type: "habit.checkin",
      category: "wellbeing",
      occurredAt: new Date(base + (20 + i) * 3_600_000).toISOString(),
      metrics: { completed: rng.next() < accuracy ? 1 : 0 },
    });
  }
  return records;
}

describe.sequential("incremental discovery budgets (~20k events, 2 years)", () => {
  const now = () => NOW_MS;
  let events: PulseEvent[] = [];
  let pulse: Pulse;
  let coldFullMs = 0;
  let warmNoChangeMs = 0;
  let oneDaySyncMs = 0;
  let oneDayReport: ReturnType<Pulse["discover"]> | null = null;

  beforeAll(async () => {
    const ctx = {
      connectorId: "perf-harness",
      connectorVersion: "1.0.0",
      syncId: "perf-history",
      ingestMode: "synthetic" as const,
      timezone: TZ,
      now,
    };
    events = [];
    const batch = 30;
    for (let day = 0; day < DAYS; day += 1) {
      for (const raw of dayOfRawRecords(day)) events.push(normaliseEvent(raw, ctx));
      if (day % batch === batch - 1) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    pulse = new Pulse({ timezone: TZ, now });
    await pulse.store.put(events);
  });

  it("cold full scan completes within the full-scan budget", () => {
    const started = performance.now();
    const report = pulse.discover();
    coldFullMs = performance.now() - started;
    expect(report.candidatesEvaluated).toBeGreaterThan(0);
    expect(coldFullMs).toBeLessThan(30_000);
  });

  it("a scan with no changes reuses everything and stays far below full cost", () => {
    const started = performance.now();
    const report = pulse.discover();
    warmNoChangeMs = performance.now() - started;

    // Every candidate's inputs are unchanged, so every evaluation is reused:
    // a scan that recomputes anything here is a cache regression. (Not
    // `candidatesEvaluated + rejected.length` — `rejected` also holds
    // candidates dropped *after* evaluation, e.g. "did not survive
    // correction", so that sum counts some candidates twice.)
    expect(report.evaluationsReused).toBe(report.candidatesGenerated);
    // Absolute budget: no scan without data change may approach full cost.
    expect(warmNoChangeMs).toBeLessThan(5_000);
    // Ratio budget — the actual product property. On a loaded runner the
    // cold scan is seconds and the warm scan is a small fraction of it.
    expect(warmNoChangeMs).toBeLessThan(Math.max(coldFullMs * 0.5, 1_500));
  });

  it("a one-day sync stays incremental: cheap, and identical to a full recompute", async () => {
    const ctx = {
      connectorId: "perf-harness",
      connectorVersion: "1.0.0",
      syncId: "perf-history",
      ingestMode: "synthetic" as const,
      timezone: TZ,
      now,
    };
    // A realistic tiny sync: one source lands its new day (a wearable band's
    // daily row), not every source at once. A full day across all six sources
    // touches every metric, and then zero reuse is simply correct — that case
    // is the mutation-sequence test in incremental-equivalence.test.ts.
    const newDay = dayOfRawRecords(DAYS + 1)
      .filter((raw) => raw.source === "wearable")
      .map((raw) => normaliseEvent(raw, ctx));

    const started = performance.now();
    await pulse.store.put(newDay);
    const report = pulse.discover();
    oneDaySyncMs = performance.now() - started;
    oneDayReport = report;

    // The tiny sync must not cost a multi-year recomputation.
    expect(oneDaySyncMs).toBeLessThan(15_000);
    expect(oneDaySyncMs).toBeLessThan(Math.max(coldFullMs * 0.8, 3_000));
    // And the reuse must be real: candidates whose metrics saw nothing new
    // are served from the cache rather than recomputed.
    expect(report.evaluationsReused).toBeGreaterThan(0);
  });

  it("the one-day incremental result equals a cold full scan over the same data", async () => {
    // The equivalence is the whole point of the speed-up: a budget that buys
    // correctness is not a trade Pulse may make. (The detailed matrix lives
    // in incremental-equivalence.test.ts; this asserts it at perf scale.)
    // A cold engine holding exactly what the incremental engine now holds
    // must reach the same findings and the same family structure.
    const truth = new Pulse({ timezone: TZ, now });
    await truth.store.put(pulse.store.all());
    const truthReport = truth.discover();
    expect(oneDayReport).not.toBeNull();
    expect(oneDayReport!.findings.map((f) => f.id).sort()).toEqual(truthReport.findings.map((f) => f.id).sort());
    expect(oneDayReport!.familySize).toBe(truthReport.familySize);
    expect(oneDayReport!.expectedFalseDiscoveries).toBe(truthReport.expectedFalseDiscoveries);
    expect(oneDayReport!.candidatesEvaluated).toBe(truthReport.candidatesEvaluated);
  });

  it("analysis state reports the boundary honestly", () => {
    const state = pulse.analysisState();
    expect(state.currentRevision).toBe(pulse.analysisBoundary().revision);
    expect(state.status).toBe("ready");
    // The last scan was the one-day sync above; its mode follows from whether
    // it actually reused anything, which that test already pinned. Asserting
    // a literal "incremental" here would couple this test to the dataset
    // shape rather than to the boundary contract it is about.
    expect(state.lastMode).toBe((oneDayReport?.evaluationsReused ?? 0) > 0 ? "incremental" : "full");
    expect(state.candidatesReused).toBe(oneDayReport?.evaluationsReused ?? -1);
    expect(state.lastAnalysedAt).toBeTruthy();
    expect(state.analysedRevision).toBe(pulse.store.revision);
  });
});
