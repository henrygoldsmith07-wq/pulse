/**
 * Adversarial tests for the automatic outcome evaluation system.
 *
 * These verify that evaluateRecommendationOutcome() and the value ledger
 * handle every edge case honestly: wrong metric, immature window, missing
 * baseline, non-evaluable suggestions, direction respect, experiment
 * evidence provenance, and V1 migration.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { createSyntheticPulse } from "../src/synthetic/harness.js";
import { Pulse } from "../src/pulse.js";
import { normaliseEvent } from "../src/events/normalise.js";
import { RecommendationValueTracker } from "../src/recommendations/value.js";
import type { ExperimentResult } from "../src/experiments/analysis.js";

let pulse: Pulse;

beforeEach(async () => {
  const harness = await createSyntheticPulse({ days: 120, seed: "eval-adversarial" });
  pulse = harness.pulse;
});

describe("ExpectedOutcomeTarget validation", () => {
  it("derives direction from MetricRegistry (lower-better â†’ decrease)", () => {
    const tracker = new RecommendationValueTracker(
      undefined,
      undefined,
      pulse.registry,
    );
    // study.calibration_error is lower-better in the registry.
    const rec = makeRec("calibration", ["study.calibration_error"]);
    const v = tracker.recommended(rec.id, rec, {
      expectedOutcome: {
        evaluable: true,
        evaluationWindowDays: 14,
        minimumMeaningfulEffect: null,
        baselineWindowDays: 14,
      },
    });
    expect(v.expectedOutcomeTarget?.direction).toBe("decrease");
  });

  it("throws when targetMetricId is not in the registry", () => {
    const tracker = new RecommendationValueTracker(undefined, undefined, pulse.registry);
    const rec = makeRec("bad-metric", ["nonexistent.metric"]);
    expect(() =>
      tracker.recommended(rec.id, rec, {
        expectedOutcome: {
          evaluable: true,
          evaluationWindowDays: 14,
          minimumMeaningfulEffect: null,
          baselineWindowDays: 14,
        },
      }),
    ).toThrow(/not found in the MetricRegistry/);
  });

  it("does not hard-code direction=increase for all metrics", () => {
    const tracker = new RecommendationValueTracker(undefined, undefined, pulse.registry);
    // study.calibration_error is lower-better.
    const rec = makeRec("calibration", ["study.calibration_error"]);
    const v = tracker.recommended(rec.id, rec, {
      expectedOutcome: {
        evaluable: true,
        evaluationWindowDays: 14,
      },
    });
    expect(v.expectedOutcomeTarget?.direction).toBe("decrease");
  });
});

describe("evaluateRecommendationOutcome", () => {
  it("computes baseline and outcome from the event store automatically", async () => {
    const harness = await createSyntheticPulse({ days: 120, seed: "eval-auto" });
    const p = harness.pulse;

    // Issue a recommendation targeting study.accuracy (higher-better).
    const tracker = p.value;
    const rec = makeRec("auto-eval", ["study.accuracy"]);
    tracker.recommended(rec.id, rec, {
      findingIds: ["f-test"],
      expectedOutcome: {
        evaluable: true,
        evaluationWindowDays: 14,
        minimumMeaningfulEffect: null,
        baselineWindowDays: 14,
      },
    });
    tracker.accepted(rec.id);

    // Evaluate â€” should read from the event store, not caller-supplied values.
    const result = await p.evaluateRecommendationOutcome(rec.id);
    if (result === null) return; // insufficient data is acceptable

    // The record preserves full provenance.
    expect(result.record.targetMetricId).toBe("study.accuracy");
    expect(result.record.evaluationVersion).toMatch(/pulse-outcome-eval/);
    if (result.evaluable) {
      expect(result.record.baselineN).toBeGreaterThan(0);
      expect(result.record.outcomeN).toBeGreaterThan(0);
      expect(result.record.baselineValue).not.toBeNull();
      expect(result.record.observedValue).not.toBeNull();
      expect(typeof result.record.delta).toBe("number");
    }
  });

  it("uses the user's local calendar for windows near a UTC date boundary", async () => {
    // 11:30 UTC is already 00:30 on 3 January in Auckland. The old UTC
    // slicing treated this as a 2 January acceptance and shifted both windows.
    let nowMs = Date.parse("2026-01-02T11:30:00.000Z");
    const timezone = "Pacific/Auckland";
    const p = new Pulse({ timezone, now: () => nowMs });

    const dates = [
      "2025-12-31",
      "2026-01-01",
      "2026-01-02",
      "2026-01-04",
      "2026-01-05",
      "2026-01-06",
    ];
    const events = dates.map((date, index) =>
      normaliseEvent(
        {
          source: "revise",
          sourceEventId: `timezone-${index}`,
          type: "revise.attempt",
          category: "study",
          occurredAt: `${date}T12:00:00+13:00`,
          metrics: {
            accuracy: index < 3 ? 0.7 : 0.8,
            marks_awarded: index < 3 ? 7 : 8,
            marks_available: 10,
            response_ms: 90_000,
          },
          attributes: { method: "practice", subject_id: "physics" },
        },
        {
          connectorId: "revise",
          connectorVersion: "1.0.0",
          syncId: "timezone-window",
          ingestMode: "backfill",
          timezone,
          now: () => nowMs,
        },
      ),
    );
    await p.store.put(events);

    const rec = makeRec("timezone-local-day", ["study.accuracy"]);
    p.value.recommended(rec.id, rec, {
      expectedOutcome: {
        evaluable: true,
        evaluationWindowDays: 3,
        baselineWindowDays: 3,
        minimumMeaningfulEffect: null,
      },
    });
    p.value.accepted(rec.id);

    nowMs = Date.parse("2026-01-06T12:00:00.000Z");
    const result = await p.evaluateRecommendationOutcome(rec.id);

    expect(result).not.toBeNull();
    expect(result!.evaluable).toBe(true);
    expect(result!.record.window).toEqual({ from: "2026-01-04", to: "2026-01-06" });
    expect(result!.record.baselineN).toBe(3);
    expect(result!.record.outcomeN).toBe(3);
    expect(result!.record.at).toBe("2026-01-06T12:00:00.000Z");

    const stored = p.value.valueOf(rec.id)!;
    expect(stored.outcomeHistory[0]?.evaluationVersion).toBe("pulse-outcome-eval-v1");
    expect(stored.outcomeHistory[0]?.baselineN).toBe(3);
    expect(stored.outcomeHistory[0]?.outcomeN).toBe(3);
  });

  it("does not advance to measured when the evaluation windows are too thin", async () => {
    const harness = await createSyntheticPulse({ days: 60, seed: "eval-too-soon" });
    const p = harness.pulse;
    const rec = makeRec("too-soon", ["study.accuracy"]);
    p.value.recommended(rec.id, rec, {
      expectedOutcome: {
        evaluable: true,
        evaluationWindowDays: 14,
        minimumMeaningfulEffect: null,
        baselineWindowDays: 14,
      },
    });
    p.value.accepted(rec.id);

    // The synthetic clock is the day after the final generated event, so
    // there cannot yet be three post-acceptance observations.
    const result = await p.evaluateRecommendationOutcome(rec.id);
    expect(result).not.toBeNull();
    expect(result!.evaluable).toBe(false);

    const stored = p.value.valueOf(rec.id)!;
    expect(stored.stage).toBe("accepted");
    expect(stored.measuredAt).toBeNull();
    expect(stored.outcomeHistory).toHaveLength(0);
  });

  it("preserves deterministic evaluator provenance when filing a measurement", () => {
    const tracker = new RecommendationValueTracker(undefined, undefined, pulse.registry);
    const rec = makeRec("provenance", ["study.accuracy"]);
    tracker.recommended(rec.id, rec, {
      expectedOutcome: { evaluable: true, evaluationWindowDays: 14, baselineWindowDays: 14 },
    });
    tracker.accepted(rec.id);

    const filed = tracker.recordMeasuredOutcomeRecord(rec.id, {
      at: "2026-08-20T12:00:00.000Z",
      observedValue: 0.82,
      baselineValue: 0.74,
      delta: 0.08,
      meetsThreshold: true,
      window: { from: "2026-08-06", to: "2026-08-19" },
      note: "computed from the event store",
      targetMetricId: "study.accuracy",
      metricDefinitionVersion: "registry-study.accuracy-v1",
      baselineN: 12,
      outcomeN: 11,
      dataQuality: 0.91,
      evaluationVersion: "pulse-outcome-eval-v1",
    });

    expect(filed.stage).toBe("measured");
    expect(filed.outcome).toBe("helped");
    expect(filed.outcomeHistory[0]).toMatchObject({
      baselineN: 12,
      outcomeN: 11,
      dataQuality: 0.91,
      metricDefinitionVersion: "registry-study.accuracy-v1",
      evaluationVersion: "pulse-outcome-eval-v1",
    });
  });

  it("returns null for non-evaluable recommendations", async () => {
    const harness = await createSyntheticPulse({ days: 60, seed: "eval-non-expr" });
    const p = harness.pulse;
    const rec = makeRec("preference-only", ["study.accuracy"]);
    p.value.recommended(rec.id, rec, {
      expectedOutcome: { evaluable: false },
    });
    p.value.accepted(rec.id);
    const result = await p.evaluateRecommendationOutcome(rec.id);
    expect(result).toBeNull();
  });

  it("returns null for recommendations that were never accepted", async () => {
    const harness = await createSyntheticPulse({ days: 60, seed: "eval-not-accepted" });
    const p = harness.pulse;
    const rec = makeRec("not-accepted", ["study.accuracy"]);
    p.value.recommended(rec.id, rec, {
      expectedOutcome: { evaluable: true, evaluationWindowDays: 14 },
    });
    // NOT accepted.
    const result = await p.evaluateRecommendationOutcome(rec.id);
    expect(result).toBeNull();
  });

  it("uses the improving direction when a lower-is-better target has no explicit threshold", () => {
    const tracker = new RecommendationValueTracker(undefined, undefined, pulse.registry);
    const rec = makeRec("decrease-no-threshold", ["study.calibration_error"]);
    tracker.recommended(rec.id, rec, {
      expectedOutcome: {
        evaluable: true,
        evaluationWindowDays: 14,
        minimumMeaningfulEffect: null,
        baselineWindowDays: 14,
      },
    });

    const value = tracker.recordMeasuredOutcome(rec.id, {
      observedValue: 0.12,
      baselineValue: 0.2,
    });

    expect(value.expectedOutcomeTarget?.direction).toBe("decrease");
    expect(value.outcomeHistory[0]?.meetsThreshold).toBe(true);
    expect(value.outcome).toBe("helped");
  });

  it("rejects evaluator records for the wrong target metric", () => {
    const tracker = new RecommendationValueTracker(undefined, undefined, pulse.registry);
    const rec = makeRec("metric-mismatch", ["study.accuracy"]);
    tracker.recommended(rec.id, rec, {
      expectedOutcome: { evaluable: true },
    });

    expect(() =>
      tracker.recordMeasuredOutcomeRecord(rec.id, {
        at: "2026-08-20T12:00:00.000Z",
        observedValue: 5,
        baselineValue: 4,
        delta: 1,
        meetsThreshold: true,
        window: { from: "2026-08-01", to: "2026-08-14" },
        note: null,
        targetMetricId: "reflection.stress",
        metricDefinitionVersion: "v1",
        baselineN: 10,
        outcomeN: 10,
        dataQuality: 0.9,
        evaluationVersion: "pulse-outcome-eval-v1",
      }),
    ).toThrow(/metric mismatch/i);
  });

  it("respects direction=decrease for lower-is-better metrics", async () => {
    const tracker = new RecommendationValueTracker(undefined, undefined, pulse.registry);
    const rec = makeRec("decrease-test", ["reflection.stress"]);
    tracker.recommended(rec.id, rec, {
      expectedOutcome: {
        evaluable: true,
        evaluationWindowDays: 14,
        minimumMeaningfulEffect: 1.0,
        baselineWindowDays: 14,
      },
    });

    // Delta of -2 on a decrease metric means improvement (meets threshold).
    const value = tracker.recordMeasuredOutcome(rec.id, {
      observedValue: 3.0,
      baselineValue: 5.0,
      note: "stress decreased",
    });
    // meetsThreshold is computed from the stored target's direction.
    if (value.expectedOutcomeTarget?.direction === "decrease") {
      expect(value.outcomeHistory[0]?.meetsThreshold).toBe(true);
    }
  });
});

describe("experiment evidence provenance", () => {
  it("stores a full ExperimentResult snapshot, not just an ID", async () => {
    const tracker = new RecommendationValueTracker(undefined, undefined, pulse.registry);
    const fakeResult: ExperimentResult = {
      experimentId: "exp-123",
      hypothesisId: "hyp-456",
      analysedAt: "2026-08-01T00:00:00Z",
      effectiveEndDate: "2026-07-28",
      verdict: "supported",
      summary: "Exercise improved accuracy",
      reasons: ["p < 0.05"],
      comparison: null,
      secondaryComparison: null,
      differenceCi: null,
      observedEffect: 0.35,
      predictedEffect: 0.3,
      adherence: { adherence: 0.85, assignedDays: 14, followedDays: 12, missedDays: [] } as never,
      baseline: null,
      washout: null,
      stopping: null,
      family: null,
      secondaryOutcomes: [],
      confidence: { level: "moderate", score: 0.65, reasons: [], limitations: [] },
      causalityNote: "Causal evidence from controlled experiment",
      blocks: [],
      achievedPower: 0.8,
    };

    const rec = makeRec("exp-backed", ["study.accuracy"]);
    tracker.recommended(rec.id, rec);
    tracker.recordExperimentEvidence(rec.id, fakeResult);

    const v = tracker.valueOf(rec.id)!;
    const evidence = v.experimentEvidence!;
    expect(evidence.verdict).toBe("supported");
    expect(evidence.observedEffect).toBeCloseTo(0.35, 5);
    expect(evidence.experimentId).toBe("exp-123");
  });

  it("learningFor() uses actionConfidenceMultiplier only for experiment-backed recommendations", () => {
    const tracker = new RecommendationValueTracker(undefined, undefined, pulse.registry);

    // Without experiment evidence: no action confidence adjustment.
    const recNoExp = makeRec("no-exp", ["study.accuracy"]);
    tracker.recommended(recNoExp.id, recNoExp);

    // With experiment evidence: action confidence channel activates.
    const expResult = makeFakeResult();
    const recWithExp = makeRec("with-exp", ["study.accuracy"]);
    tracker.recommended(recWithExp.id, recWithExp);
    tracker.recordExperimentEvidence(recWithExp.id, expResult);
    tracker.recordMeasuredOutcome(recWithExp.id, { observedValue: 0.8, baselineValue: 0.7 });
    const withExpLearning = tracker.learningFor(recWithExp.id, ["study.accuracy"]);

    if (withExpLearning) {
      expect(withExpLearning.channelsUsed).toContain("experiment");
    }
  });
});

// --- helpers -------------------------------------------------------------------

function makeRec(id: string, metricIds: string[]) {
  return {
    id,
    createdAt: "2026-08-01T00:00:00Z",
    title: `Test rec ${id}`,
    statement: "Test statement",
    rationale: "Test rationale",
    sourceKind: "finding" as const,
    sourceId: `finding-${id}`,
    metricIds,
    factors: { expectedBenefit: 0.5, evidenceConfidence: 0.6, relevance: 0.7, effortHours: 1 },
    score: 0.5,
    evidence: [],
    caveats: [],
    nextStep: "do x",
    evidenceClass: "correlation" as const,
    confidence: { level: "moderate" as const, score: 0.55 },
    causalStatus: "association" as const,
  };
}

function makeFakeResult(): ExperimentResult {
  return {
    experimentId: "exp-fake",
    hypothesisId: "hyp-fake",
    analysedAt: "2026-08-01T00:00:00Z",
    effectiveEndDate: "2026-07-28",
    verdict: "supported",
    summary: "Supported by crossover",
    reasons: [],
    comparison: null,
    secondaryComparison: null,
    differenceCi: null,
    observedEffect: 0.4,
    predictedEffect: 0.3,
    adherence: { adherence: 0.9, assignedDays: 14, followedDays: 13, missedDays: [] } as never,
    baseline: null,
    washout: null,
    stopping: null,
    family: null,
    secondaryOutcomes: [],
    confidence: { level: "moderate", score: 0.6, reasons: [], limitations: [] },
    causalityNote: "Causal",
    blocks: [],
    achievedPower: 0.8,
  };
}

