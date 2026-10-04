/**
 * Cross-source agreement reaching the findings.
 *
 * `connectors/agreement.ts` was written and tested but never called by the
 * engine, so two connected sources could disagree about the same quantity and
 * every confidence grade downstream stayed silent about it. These tests pin the
 * behaviour that fixes that — and, just as importantly, pin the limits on what
 * agreement is allowed to do.
 */

import { describe, expect, it } from "vitest";
import type { PulseEvent } from "../src/events/schema.js";
import { MetricRegistry, type MetricDefinition } from "../src/metrics/registry.js";
import {
  agreementLimitationsFor,
  buildSourceAgreementReport,
  type MetricAgreementState,
} from "../src/discovery/source-agreement.js";

/** Sleep hours: a quantity two devices can plausibly both measure. */
const sleep: MetricDefinition = {
  id: "health.sleep_hours",
  name: "Sleep",
  description: "Hours slept",
  category: "wellbeing",
  source: "apple-health",
  alsoFrom: ["garmin"],
  eventTypes: ["health.sleep"],
  metricKey: "hours",
  unit: "h",
  aggregation: "mean",
  direction: "higher-better",
  role: "outcome",
  minSampleForInsight: 3,
};

function registry(...definitions: MetricDefinition[]): MetricRegistry {
  return new MetricRegistry().registerAll(definitions);
}

/**
 * Two sources measuring the same night, one minute apart so they pair.
 *
 * `watchHours` is what the band reported for the same occasion, which is what
 * makes the pair disagree rather than agree.
 */
function night(isoDate: string, phoneHours: number, watchHours: number): PulseEvent[] {
  const at = `${isoDate}T23:00:00Z`;
  const base = (source: string, value: number, id: string): PulseEvent => ({
    id,
    schemaVersion: 2,
    source: source as PulseEvent["source"],
    sourceEventId: id,
    type: "health.sleep",
    category: "wellbeing",
    occurredAt: at,
    timezone: "UTC",
    localDate: isoDate,
    localMinutes: 1380,
    localDayOfWeek: 3,
    metrics: { hours: value },
    attributes: { first_hand: source === "apple-health" },
    sensitivity: "normal",
    provenance: {
      connectorId: source,
      connectorVersion: "1.0.0",
      syncId: "sync-test",
      ingestedAt: "2025-08-01T00:00:00Z",
      ingestMode: "synthetic",
      rawHash: id,
    },
    dedupeKey: `${source}:${isoDate}`,
  });
  // The band reports one minute later, inside the pairing window.
  const later = new Date(Date.parse(at) + 60_000).toISOString();
  return [
    base("apple-health", phoneHours, `phone-${isoDate}`),
    { ...base("garmin", watchHours, `watch-${isoDate}`), occurredAt: later },
  ];
}

function days(count: number, from = "2025-08-01"): string[] {
  const out: string[] = [];
  const start = Date.parse(`${from}T00:00:00Z`);
  for (let i = 0; i < count; i += 1) {
    out.push(new Date(start + i * 86_400_000).toISOString().slice(0, 10));
  }
  return out;
}

function stateOf(events: PulseEvent[], reg: MetricRegistry, metricId: string): MetricAgreementState {
  const report = buildSourceAgreementReport(events, reg, { metricIds: [metricId] });
  return report.metrics[metricId]!.state;
}

describe("cross-source agreement per metric", () => {
  it("reports a metric measured consistently by two sources as corroborated", () => {
    const events = days(6).flatMap((date) => night(date, 7.5, 7.52));
    expect(stateOf(events, registry(sleep), "health.sleep_hours")).toBe("corroborated");
  });

  it("reports a metric the two sources read differently as disputed", () => {
    // The watch consistently reads two hours less than the phone. Same night,
    // same occasion, two very different answers.
    const events = days(6).flatMap((date) => night(date, 8, 6));
    expect(stateOf(events, registry(sleep), "health.sleep_hours")).toBe("disputed");
  });

  it("reports a metric only one source measures as single-source", () => {
    const events = days(6).map((date) => night(date, 7.5, 7.5)[0]!);
    expect(stateOf(events, registry(sleep), "health.sleep_hours")).toBe("single-source");
  });

  it("says nothing comparable when the sources never overlap in time", () => {
    // Phone reads January, watch reads February: same metric, no shared
    // occasions, so there is no disagreement to report either.
    const january = days(4, "2025-01-01").map((date) => night(date, 8, 8)[0]!);
    const february = days(4, "2025-02-01").map((date) => night(date, 6, 6)[1]!);
    expect(stateOf([...january, ...february], registry(sleep), "health.sleep_hours")).toBe("unknown");
  });

  it("names both disagreeing sources and the size of the gap", () => {
    const events = days(6).flatMap((date) => night(date, 8, 6));
    const report = buildSourceAgreementReport(events, registry(sleep));
    const agreement = report.metrics["health.sleep_hours"]!;
    expect(agreement.state).toBe("disputed");
    expect(agreement.disagreeingSources).toEqual(["apple-health", "garmin"]);
    // 8 vs 6 is a 2/8 gap on every night.
    expect(agreement.meanRelativeDifference).toBeCloseTo(0.25, 1);
  });
});

describe("agreementLimitationsFor", () => {
  const reg = registry(sleep);

  it("leaves findings alone when there is no report to read", () => {
    expect(agreementLimitationsFor(["health.sleep_hours"], undefined)).toEqual([]);
  });

  it("cautions a finding whose metric two sources dispute", () => {
    const events = days(6).flatMap((date) => night(date, 8, 6));
    const report = buildSourceAgreementReport(events, reg);
    const notes = agreementLimitationsFor(["health.sleep_hours"], report);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/Cross-source check/);
    expect(notes[0]).toMatch(/apple-health and garmin/);
  });

  it("says nothing about a corroborated metric, because agreement is not evidence", () => {
    const events = days(6).flatMap((date) => night(date, 7.5, 7.52));
    const report = buildSourceAgreementReport(events, reg);
    expect(agreementLimitationsFor(["health.sleep_hours"], report)).toEqual([]);
  });

  it("does not nag about a single-source metric when another is corroborated", () => {
    // The second opinion exists somewhere in the finding, so saying "this one
    // has only one source" would point at the wrong metric.
    const events = days(6).flatMap((date) => night(date, 7.5, 7.52));
    const report = buildSourceAgreementReport(events, reg);
    const notes = agreementLimitationsFor(["health.sleep_hours", "health.resting_hr"], report);
    expect(notes).toEqual([]);
  });

  it("still names a single-source metric when nothing in the finding is corroborated", () => {
    const events = days(6).map((date) => night(date, 7.5, 7.5)[0]!);
    const report = buildSourceAgreementReport(events, reg);
    const notes = agreementLimitationsFor(["health.sleep_hours"], report);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatch(/Only one source measures/);
  });

  it("reports a dispute even when another metric is corroborated, because a dispute is not noise", () => {
    const events = days(6).flatMap((date) => night(date, 8, 6));
    const report = buildSourceAgreementReport(events, reg);
    const notes = agreementLimitationsFor(["health.sleep_hours"], report);
    expect(notes.some((note) => note.startsWith("Cross-source check"))).toBe(true);
  });
});

describe("agreement never becomes a confidence boost", () => {
  it("leaves an empty event set with nothing to claim", () => {
    const report = buildSourceAgreementReport([], registry(sleep));
    expect(report.metrics).toEqual({});
    expect(report.sources).toEqual([]);
    expect(report.raw.independentSources).toBe(false);
  });

  it("produces no limitation for a metric no source reports", () => {
    const report = buildSourceAgreementReport(days(3).flatMap((date) => night(date, 8, 8)), registry(sleep), {
      metricIds: ["health.resting_hr"],
    });
    expect(report.metrics["health.resting_hr"]).toBeUndefined();
    expect(agreementLimitationsFor(["health.resting_hr"], report)).toEqual([]);
  });
});