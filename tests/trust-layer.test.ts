import { describe, expect, it } from "vitest";
import { buildReplicationSchedule } from "../src/discovery/replication-schedule.js";
import type { Finding } from "../src/discovery/finding.js";
import { detectInvalidExperimentDays } from "../src/experiments/data-quality.js";
import type { ExperimentDesign } from "../src/experiments/design.js";
import { MetricRegistry } from "../src/metrics/registry.js";
import { buildReliabilityProfiles } from "../src/quality/profiles.js";
import type { SourceQuality } from "../src/quality/score.js";
import type { PulseEvent } from "../src/events/schema.js";

function finding(id: string, status: Finding["replicationStatus"]): Finding {
  return {
    id,
    createdAt: "2025-07-01T00:00:00Z",
    evidenceClass: "correlation",
    replicationStatus: status,
    title: `${id} relationship`,
    statement: "A measurable relationship was observed.",
    metricIds: ["study.accuracy", "exercise.volume"],
    sources: ["revise"],
    sampleSize: 40,
    sampleDescription: "40 observations",
    effect: { kind: "hedges_g", value: 0.4, magnitude: "small", label: "+0.40 SD" },
    confidence: { level: "moderate", score: 0.6, reasons: [], limitations: [] },
    confounders: [],
    causalityNote: "This is an association, not a cause.",
    nextAction: null,
    evidence: [
      {
        kind: "events",
        description: "40 observations",
        metricIds: ["study.accuracy"],
        sources: ["revise"],
        eventCount: 40,
        dateRange: { from: "2025-06-01", to: "2025-06-30" },
      },
    ],
    tags: [],
  };
}

function event(date: string, attributes: Record<string, string | number | boolean> = {}): PulseEvent {
  return {
    id: `event-${date}`,
    schemaVersion: 2,
    source: "revise",
    sourceEventId: `source-${date}`,
    type: "revise.attempt",
    category: "study",
    occurredAt: `${date}T12:00:00Z`,
    timezone: "UTC",
    localDate: date,
    localMinutes: 720,
    localDayOfWeek: 2,
    metrics: { accuracy: 0.8 },
    attributes,
    sensitivity: "normal",
    provenance: {
      connectorId: "revise",
      connectorVersion: "1.0.0",
      syncId: "sync-test",
      ingestedAt: "2025-07-03T00:00:00Z",
      ingestMode: "synthetic",
      rawHash: `hash-${date}`,
    },
    dedupeKey: `revise:${date}`,
  };
}

function experimentDesign(): ExperimentDesign {
  return {
    id: "exp-test",
    hypothesisId: "hyp-test",
    createdAt: "2025-07-01T00:00:00Z",
    type: "ab",
    title: "Test experiment",
    hypothesis: "Practice changes accuracy.",
    conditionA: { id: "A", label: "With practice", instruction: "Practise" },
    conditionB: { id: "B", label: "Without practice", instruction: "Do not practise" },
    targetMetricId: "study.accuracy",
    minSamplePerCondition: 2,
    durationDays: 2,
    blockDays: 1,
    startDate: "2025-07-01",
    endDate: "2025-07-02",
    assignments: [
      { date: "2025-07-01", condition: "A", block: 0 },
      { date: "2025-07-02", condition: "B", block: 0 },
    ],
    likelyConfounders: [],
    analysisMethod: "test",
    successCriteria: "test",
    seed: "test",
    invalidations: [],
  };
}

function designWithBaselineAndWashout(): ExperimentDesign {
  return {
    ...experimentDesign(),
    type: "crossover",
    durationDays: 4,
    blockDays: 1,
    washoutDays: 1,
    baselineDays: 1,
    endDate: "2025-07-06",
    assignments: [
      { date: "2025-07-01", condition: null, block: 0 },
      { date: "2025-07-02", condition: "A", block: 0 },
      { date: "2025-07-03", condition: "B", block: 0 },
      { date: "2025-07-04", condition: null, block: 0 },
      { date: "2025-07-05", condition: "A", block: 1 },
      { date: "2025-07-06", condition: "B", block: 1 },
    ],
  };
}

function accuracyRegistry(): MetricRegistry {
  return new MetricRegistry().register({
    id: "study.accuracy",
    name: "Accuracy",
    description: "Study accuracy",
    category: "study",
    source: "revise",
    eventTypes: ["revise.attempt"],
    metricKey: "accuracy",
    unit: "percent",
    aggregation: "mean",
    direction: "higher-better",
    role: "outcome",
    minSampleForInsight: 1,
  });
}

describe("Pulse evidence trust layer", () => {
  it("schedules contradicted claims ahead of fresh and stable claims", () => {
    const queue = buildReplicationSchedule(
      [finding("new", "new"), finding("replicated", "replicated"), finding("conflict", "contradicted")],
      [],
      { today: "2025-07-01" },
    );

    expect(queue.map((entry) => entry.findingId)).toEqual(["conflict", "new", "replicated"]);
    expect(queue[0]?.priority).toBe("urgent");
    expect(queue[0]?.intervalDays).toBe(7);
    expect(queue[2]?.intervalDays).toBe(30);
  });

  it("flags assigned experiment days with an explicit missing-data classification", () => {
    const invalidDays = detectInvalidExperimentDays(experimentDesign(), [event("2025-07-01")], accuracyRegistry());

    expect(invalidDays).toEqual([
      { date: "2025-07-02", condition: "B", reason: "missing-measurement", defaultClassification: "connector-gap" },
    ]);
  });

  it("pairs lagged outcomes to their assignment day when flagging missing days", () => {
    // A next-morning outcome dated X reflects the assignment of X - 1: the
    // outcome for 07-01 lands on 07-02 and the outcome for 07-02 lands on
    // 07-03, after the stored window. Neither assignment day is missing.
    const design = { ...experimentDesign(), outcomeLagDays: 1 };
    const invalidDays = detectInvalidExperimentDays(design, [event("2025-07-02"), event("2025-07-03")], accuracyRegistry());
    expect(invalidDays).toEqual([]);
  });

  it("flags the assignment day whose lagged outcome never arrived, not the day before", () => {
    // Only 07-01's outcome arrived (on 07-02); 07-02's outcome (due 07-03)
    // never did. The missing day is 07-02, not 07-01.
    const design = { ...experimentDesign(), outcomeLagDays: 1 };
    const invalidDays = detectInvalidExperimentDays(design, [event("2025-07-02")], accuracyRegistry());
    expect(invalidDays).toEqual([
      { date: "2025-07-02", condition: "B", reason: "missing-measurement", defaultClassification: "connector-gap" },
    ]);
  });

  it("does not count an outcome dated before the first assignment as measuring it", () => {
    // With a one-day lag, an outcome dated 07-01 reflects the day before the
    // run, so neither assignment day has its own measurement.
    const design = { ...experimentDesign(), outcomeLagDays: 1 };
    const invalidDays = detectInvalidExperimentDays(design, [event("2025-07-01")], accuracyRegistry());
    expect(invalidDays.map((day) => day.date)).toEqual(["2025-07-01", "2025-07-02"]);
  });

  it("does not flag baseline or washout days as invalid experiment days", () => {
    // Baseline (07-01) and washout (07-04) assign no condition, so they cannot
    // be failed; every assigned day has its measurement.
    const design = designWithBaselineAndWashout();
    const events = ["2025-07-02", "2025-07-03", "2025-07-05", "2025-07-06"].map((date) => event(date));
    expect(detectInvalidExperimentDays(design, events, accuracyRegistry())).toEqual([]);
  });

  it("flags only the missed assigned day when baseline and washout days are unmeasured", () => {
    // 07-05 is the only assigned day without a measurement; the unmeasured
    // baseline and washout days must not crowd it out of the invalid-day list.
    const design = designWithBaselineAndWashout();
    const events = ["2025-07-02", "2025-07-03", "2025-07-06"].map((date) => event(date));
    expect(detectInvalidExperimentDays(design, events, accuracyRegistry())).toEqual([
      { date: "2025-07-05", condition: "A", reason: "missing-measurement", defaultClassification: "connector-gap" },
    ]);
  });

  it("keeps source reliability separate from unattributed device reliability", () => {
    const quality: SourceQuality = {
      source: "revise",
      score: 0.82,
      grade: "good",
      dimensions: [
        { id: "completeness", score: 0.9, explanation: "Complete" },
        { id: "freshness", score: 0.8, explanation: "Fresh" },
      ],
      issues: [],
      eventCount: 2,
      firstEventDate: "2025-07-01",
      lastEventDate: "2025-07-02",
      daysWithData: 2,
      coverageDays: 2,
    };

    const profiles = buildReliabilityProfiles([quality], [event("2025-07-01"), event("2025-07-02", { origin_device: "band-a" })]);

    expect(profiles.sources[0]?.status).toBe("strong");
    expect(profiles.devices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "source:revise", status: "unrated" }),
        expect.objectContaining({ id: "band-a", status: "strong" }),
      ]),
    );
  });
});
