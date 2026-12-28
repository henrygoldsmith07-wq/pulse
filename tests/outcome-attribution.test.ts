/**
 * Attribution of a recommendation's outcome against the metric's own trend.
 *
 * The raw before/after delta cannot tell "the action worked" from "the metric
 * was already doing that". These tests pin the counterfactual that separates
 * them, and pin the fact that the existing delta and threshold semantics are
 * untouched — the counterfactual is additive, not a replacement.
 */

import { describe, it, expect } from "vitest";
import { Pulse } from "../src/pulse.js";
import { normaliseEvent } from "../src/events/normalise.js";
import type { AttributionAssessment } from "../src/recommendations/evaluate.js";

const TZ = "UTC";

/**
 * Builds a store whose accuracy series is `accuracyFor(dayIndex)`, accepts a
 * recommendation on `acceptedAt`, and returns what the evaluator concluded.
 *
 * Data runs from 1 January well past the evaluation window so the outcome
 * window is genuinely populated — otherwise the before/after evaluation is
 * (correctly) unevaluable and there is nothing to attribute.
 */
async function attributionFor(
  accuracyFor: (dayIndex: number) => number,
  {
    acceptedAt = "2025-02-15",
    evaluationWindowDays = 7,
    baselineWindowDays = 7,
    totalDays = 60,
    skip,
  }: {
    acceptedAt?: string;
    evaluationWindowDays?: number;
    baselineWindowDays?: number;
    totalDays?: number;
    skip?: (dayIndex: number) => boolean;
  } = {},
): Promise<{ attribution: AttributionAssessment | null; evaluable: boolean; delta: number | null }> {
  const nowMs = Date.parse(`${acceptedAt}T12:00:00Z`);
  const p = new Pulse({ timezone: TZ, now: () => nowMs });

  const events = [];
  for (let i = 0; i < totalDays; i += 1) {
    if (skip?.(i)) continue;
    const date = new Date(Date.parse("2025-01-01T00:00:00Z") + i * 86_400_000).toISOString().slice(0, 10);
    const accuracy = accuracyFor(i);
    events.push(
      normaliseEvent(
        {
          source: "revise",
          sourceEventId: `trend-${i}`,
          type: "revise.attempt",
          category: "study",
          occurredAt: `${date}T12:00:00Z`,
          metrics: {
            accuracy,
            marks_awarded: Math.round(accuracy * 10),
            marks_available: 10,
          },
          attributes: { method: "practice", subject_id: "physics" },
        },
        {
          connectorId: "revise",
          connectorVersion: "1.0.0",
          syncId: "trend-sync",
          ingestMode: "backfill",
          timezone: TZ,
          now: () => nowMs,
        },
      ),
    );
  }
  await p.store.put(events);

  const rec = {
    id: `rec-trend-${acceptedAt}`,
    createdAt: `${acceptedAt}T00:00:00Z`,
    title: "Test",
    statement: "Test",
    rationale: "Test",
    sourceKind: "finding" as const,
    sourceId: "finding-trend",
    metricIds: ["study.accuracy"],
    factors: { expectedBenefit: 0.5, evidenceConfidence: 0.6, relevance: 0.7, effortHours: 1 },
    score: 0.5,
    evidence: [],
    caveats: [],
    nextStep: "do x",
    evidenceClass: "correlation" as const,
    confidence: { level: "moderate" as const, score: 0.55 },
    causalStatus: "association" as const,
  };
  p.value.recommended(rec.id, rec, {
    expectedOutcome: { evaluable: true, evaluationWindowDays, baselineWindowDays, minimumMeaningfulEffect: null },
  });
  p.value.accepted(rec.id);

  const result = await p.evaluateRecommendationOutcome(rec.id);
  return {
    attribution: result?.attribution ?? null,
    evaluable: result?.evaluable ?? false,
    delta: result?.record.delta ?? null,
  };
}

/** Day index of 2025-02-15 in a series starting 2025-01-01. */
const ACCEPTED_INDEX = 45;

describe("recommendation outcome attribution vs. prior trend", () => {
  it("credits the action when the metric steps above where its trend was heading", async () => {
    // Flat at 0.70, then a genuine step up once the action starts.
    const { attribution, evaluable } = await attributionFor((i) => (i < ACCEPTED_INDEX + 1 ? 0.7 : 0.85));
    expect(evaluable).toBe(true);
    expect(attribution).not.toBeNull();
    expect(attribution!.verdict).toBe("consistent-with-action");
    expect(attribution!.trendAdjustedDelta).toBeGreaterThan(0);
  });

  it("does NOT credit the action when the metric just continued a trend it already had", async () => {
    // This is the whole reason the counterfactual exists: a steady climb across
    // the whole period. The raw before/after delta is clearly positive, but it
    // is entirely explained by where the metric was already going.
    const { attribution, evaluable, delta } = await attributionFor((i) => 0.5 + i * 0.008);
    expect(evaluable).toBe(true);
    // The raw delta looks like a success...
    expect(delta!).toBeGreaterThan(0);
    // ...but the prior trend accounts for it.
    expect(attribution).not.toBeNull();
    expect(attribution!.trendPerDay).toBeGreaterThan(0);
    expect(attribution!.verdict).toBe("no-clear-attribution");
  });

  it("flags a move opposite to the action's direction beyond the prior trend", async () => {
    // Flat at 0.8, then drops after an "improve accuracy" action.
    const { attribution, evaluable } = await attributionFor((i) => (i < ACCEPTED_INDEX + 1 ? 0.8 : 0.5));
    expect(evaluable).toBe(true);
    expect(attribution).not.toBeNull();
    expect(attribution!.verdict).toBe("counter-indicated");
    expect(attribution!.trendAdjustedDelta).toBeLessThan(0);
  });

  it("says the trend is unavailable when there are too few pre-period days", async () => {
    // Accepted on day 3, so only a couple of days precede it.
    const { attribution } = await attributionFor((i) => (i < 3 ? 0.7 : 0.9), {
      acceptedAt: "2025-01-04",
      evaluationWindowDays: 7,
      baselineWindowDays: 7,
      totalDays: 20,
    });
    // Either the evaluation itself is too thin (no attribution at all), or the
    // trend reports itself unavailable. Both are honest; neither invents one.
    if (attribution) expect(attribution.verdict).toBe("unavailable");
  });

  it("keeps the trend on calendar days when the pre-period has gaps", async () => {
    // The metric climbs steadily across the whole period, so the action gets
    // no credit. Every other day of the trend look-back (days 17–37) is
    // missing: the trend must still be fitted per calendar day and
    // extrapolated from the last pre-period day, not from the last observed
    // one. Compressing the gaps into consecutive steps overstated the slope
    // and pushed the counterfactual past the outcome, reading as
    // "counter-indicated" for a metric that simply continued its trend.
    const { attribution, evaluable } = await attributionFor((i) => 0.5 + i * 0.008, {
      skip: (i) => i >= 17 && i < 38 && i % 2 === 1,
    });
    expect(evaluable).toBe(true);
    expect(attribution).not.toBeNull();
    expect(attribution!.verdict).toBe("no-clear-attribution");
    expect(Math.abs(attribution!.trendAdjustedDelta)).toBeLessThan(0.02);
  });

  it("never uses causal language in the attribution reading", async () => {
    const { attribution } = await attributionFor((i) => 0.5 + i * 0.008);
    expect(attribution).not.toBeNull();
    const reading = attribution!.reading.toLowerCase();
    expect(reading).not.toMatch(/\bcaused\b/);
    expect(reading).not.toMatch(/\bbecause of the (action|recommendation)\b/);
    expect(reading).toMatch(/consistent|already|attributable|course/);
  });
});

describe("the counterfactual is additive, not a replacement", () => {
  it("leaves the raw delta and threshold semantics unchanged", async () => {
    const { delta, evaluable, attribution } = await attributionFor((i) => (i < ACCEPTED_INDEX + 1 ? 0.7 : 0.85));
    expect(evaluable).toBe(true);
    // Raw delta still means outcome - baseline (0.85 - 0.70).
    expect(delta).toBeCloseTo(0.15, 2);
    // And attribution rides alongside it without altering it.
    expect(attribution).not.toBeNull();
    expect(attribution!.verdict).toBe("consistent-with-action");
  });

  it("still evaluates (and reports a delta) even when no trend can be fitted", async () => {
    const result = await attributionFor((i) => (i < 3 ? 0.7 : 0.9), {
      acceptedAt: "2025-01-04",
      evaluationWindowDays: 7,
      baselineWindowDays: 7,
      totalDays: 20,
    });
    // The before/after evaluation does not depend on the counterfactual.
    expect(result.evaluable).toBe(true);
    expect(result.delta).not.toBeNull();
  });
});