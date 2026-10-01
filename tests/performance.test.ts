/**
 * Large-history performance budgets.
 *
 * BUDGET PHILOSOPHY
 * -----------------
 * Every cap in this file is deliberately GENEROUS — sized to catch an
 * order-of-magnitude regression (an accidental quadratic, a full re-scan on a
 * monitoring read), not to police milliseconds. CI runners share hardware, so
 * a budget that passes at 80% locally would flake there; one that passes at
 * 8% cannot. If you tighten these numbers you are claiming benchmark
 * precision the harness does not have — run `npm run bench` and a proper
 * profiler instead.
 *
 * Determinism: the dataset is rebuilt identically every run from fixed seeds
 * (`createRng`) through the real ingest path (`normaliseEvent`), and every
 * clock the engine sees is pinned to a constant. No wall-clock time enters
 * anything except the `performance.now()` measurements themselves.
 *
 * The workload is ~20k events over two years of daily life across six
 * sources, hand-rolled but realistic: metric keys, event types and categories
 * all come from the shipped catalogue (`createDefaultRegistry`), so discovery
 * generates the same candidate families real data does.
 */

import { describe, expect, it, beforeAll } from "vitest";
import { Pulse } from "../src/pulse.js";
import { normaliseEvent } from "../src/events/normalise.js";
import type { PulseEvent } from "../src/events/schema.js";
import { createDefaultRegistry } from "../src/metrics/catalogue.js";
import { dailySeries } from "../src/metrics/compute.js";
import { createRng } from "../src/statistics/random.js";

const DAYS = 730; // two years
const EVENTS_PER_DAY = 28; // 730 × 28 = 20,440 events
const NOW_MS = Date.parse("2026-01-10T00:00:00Z"); // pinned engine clock
const TZ = "UTC";

/** One day's synthetic records, in a realistic per-source mix (see header). */
function dayOfRawRecords(dayIndex: number) {
  const rng = createRng(`perf-history:${dayIndex}`);
  const base = NOW_MS - (DAYS - dayIndex) * 86_400_000;
  const records: Parameters<typeof normaliseEvent>[0][] = [];

  // Planted structure so discovery has honest work: study accuracy tracks
  // yesterday's training effort and the weekly rhythm, buried in noise. The
  // budgets below do not depend on this being found — it just keeps the scan
  // representative rather than pathological.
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
  // Two habit check-ins instead of a calendar day-shape: the day-shape
  // metrics are context aggregates rather than per-event measurements, so
  // check-ins exercise the same aggregation path with real events.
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

describe.sequential("large-history budgets (~20k events)", () => {
  const registry = createDefaultRegistry();
  const now = () => NOW_MS;
  let events: PulseEvent[] = [];
  let pulse: Pulse;

  //
  // Deliberately async, and deliberately yielding.
  //
  // This loop builds 20,440 events and runs each through the real normaliser.
  // Done synchronously it blocks the worker thread for minutes, and vitest's
  // worker transport has a 60s ceiling on how long the worker may go without
  // answering. Exceeding it fails the whole file with
  // `[vitest-worker]: Timeout calling "onTaskUpdate"` and reports every test in
  // it as skipped rather than failed — a transport failure wearing a
  // test-failure costume, and one that gets worse the slower the machine is.
  // That is the worst shape for a merge gate: it flakes on a loaded CI runner
  // and on a laptop with a build running elsewhere.
  //
  // Yielding between batches lets the worker answer while the dataset is still
  // being built. Nothing about the work changes — the same fixed seeds produce
  // the same events in the same order through the same normaliser, and the same
  // budgets still apply to the same measurements.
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
      // Hand the event loop back often enough to stay well inside the
      // transport's budget even on a slow machine.
      if (day % batch === batch - 1) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    pulse = new Pulse({ timezone: TZ, now });
  });

  it("ingested exactly the planned history", () => {
    expect(events.length).toBe(DAYS * EVENTS_PER_DAY);
    expect(events[0]!.localDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it("bulk puts the whole history within budget", async () => {
    const started = performance.now();
    const result = await pulse.store.put(events);
    const elapsed = performance.now() - started;
    expect(result.inserted).toBe(events.length); // nothing silently dropped
    expect(pulse.store.size).toBe(events.length);
    // Generous: an accidental O(n²) dedupe or persist would blow past this
    // long before honest variance does. See the header for the philosophy.
    expect(elapsed).toBeLessThan(15_000);
  });

  it("runs one full discover() scan within budget and returns well-formed findings", async () => {
    const started = performance.now();
    const report = pulse.discover();
    const elapsed = performance.now() - started;

    // Well-formedness, not content: every published finding must satisfy the
    // evidence contract even at this scale (finite effect, named evidence,
    // staged tags, a confidence grade).
    for (const finding of report.findings) {
      expect(finding.id).toBeTruthy();
      expect(finding.title.length).toBeGreaterThan(0);
      expect(Number.isFinite(finding.effect.value)).toBe(true);
      expect(finding.sampleSize).toBeGreaterThan(0);
      expect(finding.evidence.length).toBeGreaterThan(0);
      expect(["exploratory", "confirmatory"].some((tag) => finding.tags.includes(tag))).toBe(true);
      expect(finding.confidence.level).toBeDefined();
    }
    expect(report.candidatesEvaluated).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(30_000);
  });

  it("builds the connector dashboard within budget", () => {
    const started = performance.now();
    const dashboard = pulse.connectorDashboard({ windowDays: 90 });
    const elapsed = performance.now() - started;
    // No connectors are registered in this harness, so the card list is
    // legitimately empty; what must hold is that the dashboard scanned the
    // full 20k-event history for coverage without cost.
    expect(dashboard.generatedAt).toBeTruthy();
    expect(dashboard.blackoutDays.length).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(2_000);
  });

  it("aggregates timeline plus daily series within budget", () => {
    const started = performance.now();
    const timeline = pulse.timeline({ includeEmptyDays: true });
    const accuracy = dailySeries(pulse.events(), registry.require("study.accuracy"));
    const speaking = dailySeries(pulse.events(), registry.require("language.speaking_minutes"));
    const elapsed = performance.now() - started;

    expect(timeline.days.length).toBeGreaterThanOrEqual(DAYS);
    expect(accuracy.dates.length).toBeGreaterThan(600);
    expect(speaking.values.length).toBe(accuracy.values.length);
    expect(elapsed).toBeLessThan(5_000);
  });

  it("answers evidenceMetrics() from cache twice, both tiny, no re-scan", async () => {
    // Guard against the regression where monitoring reads re-run discovery:
    // the second call must cost about the same as the first, and both must be
    // tiny relative to the ~seconds-long scan above. A re-scan lands in whole
    // seconds and fails both caps; honest jitter does not.
    const firstStart = performance.now();
    const first = pulse.evidenceMetrics();
    const firstElapsed = performance.now() - firstStart;

    const secondStart = performance.now();
    const second = pulse.evidenceMetrics();
    const secondElapsed = performance.now() - secondStart;

    expect(first.discoveries.familySize).toBe(second.discoveries.familySize);
    expect(firstElapsed).toBeLessThan(500);
    expect(secondElapsed).toBeLessThan(500);
    // "≈" with jitter room: identical-to-first would flake on shared runners;
    // anything beyond 4× the first call means real work crept back in.
    expect(secondElapsed).toBeLessThanOrEqual(Math.max(firstElapsed * 4, 120));
  });
});
