/**
 * First-run readiness and onboarding.
 *
 * The product rule these pin: a new user must never see an empty analytics
 * dashboard. With no data they get a welcome that says what Pulse does and how
 * to bring data in; with partial data they get an honest progress statement
 * naming the same 14-day floor the discovery engine enforces; with enough data
 * they get their first real result and a next step.
 *
 * The engine and the copy must agree — if this module says "nine more days
 * needed", `checkIndependence` must actually refuse the question until then.
 */

import { describe, expect, it } from "vitest";
import { assessReadiness, MIN_DISTINCT_DAYS_FOR_RELATIONSHIP, daysBetweenDates } from "../src/reports/readiness.js";
import { createDefaultRegistry } from "../src/metrics/catalogue.js";
import { checkIndependence } from "../src/discovery/candidates.js";
import { normaliseEvent } from "../src/events/normalise.js";
import type { PulseEvent } from "../src/events/schema.js";
import type { RawEventInput } from "../src/events/normalise.js";
import type { MetricObservation } from "../src/metrics/compute.js";

const registry = createDefaultRegistry();
const NOW_MS = Date.parse("2026-01-10T00:00:00Z");

const ctx = {
  connectorId: "readiness-harness",
  connectorVersion: "1.0.0",
  syncId: "readiness",
  ingestMode: "synthetic" as const,
  timezone: "UTC",
  now: () => NOW_MS,
};

/** One study day with a workout and a sleep row, dated `dayIndex` days before the pinned clock. */
function dayRecords(dayIndex: number): RawEventInput[] {
  const base = NOW_MS - dayIndex * 86_400_000;
  return [
    {
      source: "revise",
      sourceEventId: `r-${dayIndex}-a`,
      type: "revise.review",
      category: "study",
      occurredAt: new Date(base + 9 * 3_600_000).toISOString(),
      metrics: { accuracy: 0.7 },
    },
    {
      source: "arise",
      sourceEventId: `r-${dayIndex}-b`,
      type: "arise.workout",
      category: "exercise",
      occurredAt: new Date(base + 17 * 3_600_000).toISOString(),
      metrics: { mean_rpe: 6 },
    },
    {
      source: "wearable",
      sourceEventId: `r-${dayIndex}-c`,
      type: "wearable.daily",
      category: "wellbeing",
      occurredAt: new Date(base + 7 * 3_600_000).toISOString(),
      metrics: { sleep_minutes: 420 },
    },
  ];
}

function eventsForDays(days: number): PulseEvent[] {
  return Array.from({ length: days }, (_, index) => dayRecords(index))
    .flat()
    .map((record) => normaliseEvent(record, ctx));
}

function observation(overrides: Partial<MetricObservation> = {}): MetricObservation {
  return {
    metricId: "study.accuracy",
    value: 0.7,
    at: "2025-06-10T15:00:00Z",
    localDate: "2025-06-10",
    localMinutes: 900,
    localDayOfWeek: 2,
    eventId: "e1",
    source: "revise",
    eventType: "revise.review",
    attributes: {},
    ...overrides,
  };
}

describe("readiness with no data", () => {
  it("explains what Pulse does in one sentence and offers a way in", () => {
    const report = assessReadiness([], registry, { connectedSources: [] });
    expect(report.isEmpty).toBe(true);
    expect(report.canAnalyse).toBe(false);
    expect(report.whatPulseDoes).toMatch(/associated/i);
    expect(report.whatPulseDoes).not.toMatch(/causes|optimise|unlock/i);
    expect(report.nextStep).toMatch(/Connect a source or import/i);
  });

  it("never presents an empty dashboard as the answer", () => {
    const report = assessReadiness([], registry, { connectedSources: [] });
    expect(report.progressMessage).toMatch(/No data yet/i);
    expect(report.readyMetricIds).toEqual([]);
  });
});

describe("readiness with partial data", () => {
  it("says how many more days a metric needs, in the engine's own terms", () => {
    const events = eventsForDays(5);
    const report = assessReadiness(events, registry);

    const accuracy = report.metrics.find((metric) => metric.metricId === "study.accuracy")!;
    expect(accuracy.observedDays).toBe(5);
    expect(accuracy.ready).toBe(false);
    expect(accuracy.daysNeeded).toBe(MIN_DISTINCT_DAYS_FOR_RELATIONSHIP - 5);
    expect(accuracy.message).toMatch(/more distinct day/i);
  });

  it("states which sources have data and which do not", () => {
    const events = eventsForDays(3);
    const report = assessReadiness(events, registry, {
      connectedSources: ["revise", "arise", "reflect"],
    });
    const sources = new Map(report.sources.map((source) => [source.source, source]));
    expect(sources.get("revise")!.observedDays).toBe(3);
    expect(sources.get("reflect")!.status).toBe("no-data");
    expect(report.progressMessage).toMatch(/of 3 connected sources/i);
  });

  it("grades coverage in words, not raw scores", () => {
    const events = eventsForDays(10);
    const report = assessReadiness(events, registry);
    for (const source of report.sources) {
      expect(source.message).not.toMatch(/^[\d.]+$/);
      expect(source.message.length).toBeGreaterThan(10);
    }
  });
});

describe("readiness with enough data", () => {
  it("reports which metrics are ready to analyse", () => {
    const events = eventsForDays(20);
    const report = assessReadiness(events, registry);

    const accuracy = report.metrics.find((metric) => metric.metricId === "study.accuracy")!;
    expect(accuracy.ready).toBe(true);
    expect(accuracy.daysNeeded).toBe(0);
    expect(report.canAnalyse).toBe(true);
    expect(report.readyMetricIds).toContain("study.accuracy");
    expect(report.nextStep).toMatch(/Ask Pulse|discovery/i);
  });

  it("agrees with the engine's own independence floor", () => {
    // The whole point: if readiness says a metric is ready, the engine must
    // not refuse the same question for want of days. Build observations over
    // exactly the reported day count and check the engine's gate.
    const events = eventsForDays(MIN_DISTINCT_DAYS_FOR_RELATIONSHIP);
    const report = assessReadiness(events, registry);
    const accuracy = report.metrics.find((metric) => metric.metricId === "study.accuracy")!;
    expect(accuracy.ready).toBe(true);

    const groupA = Array.from({ length: MIN_DISTINCT_DAYS_FOR_RELATIONSHIP }, (_, index) =>
      observation({ eventId: `a${index}`, localDate: `2025-03-${String(index + 1).padStart(2, "0")}` }),
    );
    const groupB = Array.from({ length: MIN_DISTINCT_DAYS_FOR_RELATIONSHIP }, (_, index) =>
      observation({ eventId: `b${index}`, localDate: `2025-04-${String(index + 1).padStart(2, "0")}` }),
    );
    // With exactly the floor's worth of distinct days, the engine stops
    // refusing for lack of days (it may still refuse for other reasons).
    const refusal = checkIndependence(groupA, groupB);
    expect(refusal).toBeNull();
  });

  it("refuses below the floor and permits at it", () => {
    const shortA = Array.from({ length: 3 }, (_, index) =>
      observation({ eventId: `a${index}`, localDate: `2025-03-0${index + 1}` }),
    );
    const shortB = Array.from({ length: 3 }, (_, index) =>
      observation({ eventId: `b${index}`, localDate: `2025-04-0${index + 1}` }),
    );
    expect(checkIndependence(shortA, shortB)).not.toBeNull();
  });

  it("counts distinct days, not events", () => {
    // Ten events on one day is one day of coverage, and readiness must say so.
    const oneDay: RawEventInput[] = Array.from({ length: 10 }, (_, index) => ({
      source: "revise",
      sourceEventId: `d-${index}`,
      type: "revise.review",
      category: "study",
      occurredAt: new Date(NOW_MS - 2 * 86_400_000 + index * 60_000).toISOString(),
      metrics: { accuracy: 0.7 },
    }));
    const report = assessReadiness(oneDay.map((record) => normaliseEvent(record, ctx)), registry);
    const accuracy = report.metrics.find((metric) => metric.metricId === "study.accuracy")!;
    expect(accuracy.observedDays).toBe(1);
    expect(accuracy.observationCount).toBe(10);
    expect(accuracy.daysNeeded).toBe(MIN_DISTINCT_DAYS_FOR_RELATIONSHIP - 1);
  });
});

describe("coverage spans", () => {
  it("reports the earliest and latest date observed", () => {
    const events = eventsForDays(7);
    const report = assessReadiness(events, registry);
    expect(report.earliestDate).toBeTruthy();
    expect(report.latestDate).toBeTruthy();
    expect(report.earliestDate! <= report.latestDate!).toBe(true);
  });

  it("computes day distances for coverage explanations", () => {
    expect(daysBetweenDates("2024-03-01", "2024-03-11")).toBe(10);
    expect(daysBetweenDates("2024-03-01", "2024-03-01")).toBe(0);
  });
});
