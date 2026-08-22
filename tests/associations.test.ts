/**
 * Association-discovery detectors against planted ground truth.
 *
 * Every shape here is constructed, not sampled: the suite knows the answer
 * before it runs, so a detector that drifts cannot hide behind noise. The
 * monotone-but-nonlinear shape is worth calling out: analysis (and the
 * calibration runs that fixed these tests) shows that NO smooth curve plus
 * symmetric noise reaches |tau| >= 0.3 while |r| < 0.15 — Pearson and rank
 * association decay in lockstep under additive noise. The shape that does
 * fire is the realistic one: a monotone spine whose linear fit is destroyed
 * by a few extreme days. That is what "monotone but not linear" means on
 * personal data, and the test pins exactly that.
 */

import { describe, expect, it } from "vitest";
import {
  checkMonotonicAssociation,
  doseResponse,
  heterogeneousStability,
  kendallTauB,
  testInteraction,
} from "../src/discovery/associations.js";
import { createRng, normalDeviate } from "../src/statistics/random.js";

/** Monotone spine (y = 2x) with six extreme saturating days. */
function spikedSpine(): { x: number[]; y: number[] } {
  const spikes = new Map([
    [5, 500],
    [15, -500],
    [25, 500],
    [35, -500],
    [45, 500],
    [55, -500],
  ]);
  const x: number[] = [];
  const y: number[] = [];
  for (let i = 1; i <= 60; i += 1) {
    x.push(i);
    y.push(2 * i + (spikes.get(i) ?? 0));
  }
  return { x, y };
}

/** Outcome steps up by tier with light seeded noise; exposure is uniform days. */
function stepDose(tierMeans: readonly number[], sigma = 1, perTier = 20): { exposure: number[]; outcome: number[] } {
  const rng = createRng(`dose-${tierMeans.join("-")}-${sigma}`);
  const exposure: number[] = [];
  const outcome: number[] = [];
  for (let tier = 0; tier < tierMeans.length; tier += 1) {
    for (let i = 0; i < perTier; i += 1) {
      exposure.push(tier * perTier + i + 1);
      outcome.push(tierMeans[tier]! + sigma * normalDeviate(rng));
    }
  }
  return { exposure, outcome };
}

describe("kendall tau-b", () => {
  it("returns 1 for perfectly increasing pairs", () => {
    const x = [1, 2, 3, 4, 5];
    const { tau } = kendallTauB(x, [10, 20, 30, 40, 50]);
    expect(tau).toBeCloseTo(1, 10);
  });

  it("returns -1 for perfectly inverted pairs", () => {
    const x = [1, 2, 3, 4, 5];
    const { tau } = kendallTauB(x, [50, 40, 30, 20, 10]);
    expect(tau).toBeCloseTo(-1, 10);
  });

  it("corrects for ties instead of silently shrinking", () => {
    // Two tied blocks of three: concordant pairs 0, discordant 9, tie-corrected
    // denominator sqrt(15 * 9) — tau-b = -9 / sqrt(135), not the naive -1.
    const { tau } = kendallTauB([1, 2, 3, 4, 5, 6], [3, 3, 3, 1, 1, 1]);
    expect(tau).toBeCloseTo(-9 / Math.sqrt(15 * 9), 6);
  });

  it("refuses unequal-length series loudly", () => {
    expect(() => kendallTauB([1, 2], [1])).toThrow(/equal-length/);
  });
});

describe("monotonic association check", () => {
  it("calls a clean linear relationship what it is", () => {
    const x = Array.from({ length: 40 }, (_, i) => i + 1);
    const y = x.map((v) => 2 * v + 3);
    const result = checkMonotonicAssociation(y, x);
    expect(result.monotonicButNonlinear).toBe(false);
    expect(result.reading).toMatch(/[Ll]inear association explains/);
    expect(Math.abs(result.kendallTau)).toBeGreaterThan(0.95);
  });

  it("flags a monotone spine wrecked by extreme days as monotone but not linear", () => {
    const { x, y } = spikedSpine();
    const result = checkMonotonicAssociation(y, x);
    expect(result.monotonicButNonlinear).toBe(true);
    expect(result.kendallTau).toBeGreaterThan(0.7);
    expect(Math.abs(result.pearsonR)).toBeLessThan(0.15);
    expect(result.reading).toMatch(/monotone but not linear/i);
    // Ranks barely moved; the straight line missed almost everything.
    expect(result.tauPValue).toBeLessThan(0.001);
  });

  it("does not overclaim on mildly curved noisy data", () => {
    // Log-shaped outcome with moderate noise: tau clears the floor but Pearson
    // stays well inside the ceiling's neighbourhood — no nonlinear story.
    const rng = createRng("assoc-log-specificity");
    const x: number[] = [];
    const y: number[] = [];
    for (let i = 1; i <= 60; i += 1) {
      x.push(i);
      y.push(Math.log(i) + 2 * normalDeviate(rng));
    }
    const result = checkMonotonicAssociation(y, x);
    expect(result.monotonicButNonlinear).toBe(false);
    expect(Math.abs(result.pearsonR)).toBeGreaterThanOrEqual(0.15);
  });

  it("refuses to judge below the sample floor", () => {
    const x = [1, 2, 3, 4, 5, 6, 7, 8];
    const result = checkMonotonicAssociation(x.map((v) => 2 * v), x);
    expect(result.insufficient).toMatch(/at least 12/);
    expect(result.monotonicButNonlinear).toBe(false);
  });

  it("refuses a constant series outright", () => {
    const result = checkMonotonicAssociation(new Array(30).fill(7), Array.from({ length: 30 }, (_, i) => i));
    expect(result.insufficient).toMatch(/constant/i);
    expect(Number.isNaN(result.kendallTau)).toBe(true);
  });

  it("rejects mismatched lengths", () => {
    expect(() => checkMonotonicAssociation([1, 2, 3], [1, 2])).toThrow(/equal-length/);
  });

  it("is deterministic for identical inputs", () => {
    const { x, y } = spikedSpine();
    expect(checkMonotonicAssociation(y, x)).toEqual(checkMonotonicAssociation(y, x));
  });
});

describe("dose-response", () => {
  it("reads a step-dose pattern as rising stepwise", () => {
    const { exposure, outcome } = stepDose([10, 20, 30]);
    const result = doseResponse(exposure, outcome, { tiers: 3 });
    expect(result.insufficient).toBeUndefined();
    expect(result.monotone).toBe(true);
    expect(result.contrastP).toBeLessThan(0.001);
    expect(result.trendSlope).toBeGreaterThan(8);
    expect(result.trendSlope).toBeLessThan(12);
    expect(result.reading).toMatch(/rises stepwise/i);
    expect(result.buckets).toHaveLength(3);
    expect(result.buckets[0]!.meanOutcome).toBeLessThan(result.buckets[1]!.meanOutcome);
    expect(result.buckets[1]!.meanOutcome).toBeLessThan(result.buckets[2]!.meanOutcome);
    // Every day lands in a bucket; ranges are honest about coverage.
    expect(result.buckets.reduce((total, b) => total + b.n, 0)).toBe(60);
  });

  it("reads an inverted step as falling stepwise", () => {
    const { exposure, outcome } = stepDose([30, 20, 10]);
    const result = doseResponse(exposure, outcome);
    expect(result.monotone).toBe(true);
    expect(result.trendSlope).toBeLessThan(0);
    expect(result.reading).toMatch(/falls stepwise/i);
  });

  it("refuses to bless a U-shape as a dose-response", () => {
    const { exposure, outcome } = stepDose([10, 35, 25], 0.5);
    const result = doseResponse(exposure, outcome);
    expect(result.monotone).toBe(false);
    expect(result.reading).toMatch(/not monotone/i);
  });

  it("stays quiet under pure noise", () => {
    const rng = createRng("dose-null");
    const exposure = Array.from({ length: 60 }, (_, i) => i + 1);
    const outcome = Array.from({ length: 60 }, () => normalDeviate(rng));
    const result = doseResponse(exposure, outcome);
    expect(result.monotone && result.contrastP <= 0.05).toBe(false);
  });

  it("quartile buckets are supported end to end", () => {
    const { exposure, outcome } = stepDose([5, 10, 15, 20], 1, 15);
    const result = doseResponse(exposure, outcome, { tiers: 4 });
    expect(result.buckets).toHaveLength(4);
    expect(result.reading).toMatch(/rises stepwise/i);
  });

  it("refuses when there are too few paired days", () => {
    const result = doseResponse([1, 2, 3, 4, 5, 6, 7, 8], [1, 2, 3, 4, 5, 6, 7, 8]);
    expect(result.insufficient).toMatch(/at least 15/);
  });

  it("refuses when quantile ties leave a tier too thin", () => {
    // Twenty identical low values plus a few high ones: the tercile cutpoints
    // collapse into the tie block, starving a tier below its guard.
    const exposure = [...new Array(20).fill(1), 100, 200, 300];
    const outcome = exposure.map((v) => v / 100);
    const result = doseResponse(exposure, outcome, { tiers: 3, minPerTier: 5 });
    expect(result.insufficient).toMatch(/fewer than 5 days/i);
  });

  it("refuses an exposure with nothing to bucket", () => {
    const result = doseResponse(new Array(30).fill(4), Array.from({ length: 30 }, (_, i) => i));
    expect(result.insufficient).toMatch(/no variation/i);
  });
});

describe("interaction effect", () => {
  const cell = (centre: number): number[] =>
    Array.from({ length: 12 }, (_, i) => centre + i * 0.1);

  it("detects a crossed design where the effect flips sign between subgroups", () => {
    const result = testInteraction({
      aExposed: cell(10),
      aUnexposed: cell(0),
      bExposed: cell(0),
      bUnexposed: cell(10),
    });
    expect(result.heterogeneous).toBe(true);
    expect(result.effectA).toBeCloseTo(10, 0);
    expect(result.effectB).toBeCloseTo(-10, 0);
    expect(result.differenceOfDifferences).toBeLessThan(-19);
    // Seeded permutation floor: 500 resamples can never report below 1/501.
    expect(result.interactionP).toBeGreaterThanOrEqual(1 / 501);
    expect(result.interactionP).toBeLessThanOrEqual(0.01);
    expect(result.reading).toMatch(/differs between subgroups/i);
  });

  it("sees parallel effects as no credible interaction", () => {
    const result = testInteraction(
      { aExposed: cell(5), aUnexposed: cell(0), bExposed: cell(5), bUnexposed: cell(0) },
      { seed: "parallel-check" },
    );
    expect(result.differenceOfDifferences).toBeCloseTo(0, 6);
    expect(result.heterogeneous).toBe(false);
    expect(result.interactionP).toBeGreaterThan(0.2);
    expect(result.reading).toMatch(/No credible difference/i);
  });

  it("is byte-identical across runs with the same seed", () => {
    const cells = { aExposed: cell(3), aUnexposed: cell(0), bExposed: cell(4), bUnexposed: cell(1) };
    expect(testInteraction(cells, { seed: "twice" })).toEqual(testInteraction(cells, { seed: "twice" }));
  });

  it("honours a requested permutation count", () => {
    const result = testInteraction(
      { aExposed: cell(2), aUnexposed: cell(0), bExposed: cell(2), bUnexposed: cell(0) },
      { permutations: 50 },
    );
    expect(result.permutations).toBe(50);
    expect(result.interactionP).toBeGreaterThanOrEqual(1 / 51);
  });

  it("refuses when any cell is below the sample guard", () => {
    const result = testInteraction({ aExposed: cell(1), aUnexposed: cell(0), bExposed: [1], bUnexposed: cell(0) });
    expect(result.insufficient).toMatch(/at least 8.*\(have 12\/12\/1\/12\)/);
  });
});

describe("heterogeneous-effect stability", () => {
  it("calls a constant effect stable", () => {
    const result = heterogeneousStability(new Array(16).fill(5));
    expect(result.consistentDirection).toBe(true);
    expect(result.spreadRatio).toBeCloseTo(1, 10);
    expect(result.verdict).toMatch(/stable across the period/i);
    expect(result.segmentEffects).toHaveLength(2);
  });

  it("reports reversal plainly when halves disagree on sign", () => {
    const effects = [...new Array(12).fill(5), ...new Array(12).fill(-5)];
    const result = heterogeneousStability(effects);
    expect(result.consistentDirection).toBe(false);
    expect(result.spreadRatio).toBeCloseTo(1, 10);
    expect(result.verdict).toMatch(/reverses/i);
  });

  it("keeps direction but flags amplification across quarters", () => {
    const effects = [
      ...new Array(8).fill(1),
      ...new Array(8).fill(1.2),
      ...new Array(8).fill(4.8),
      ...new Array(8).fill(5),
    ];
    const result = heterogeneousStability(effects, { segments: 4 });
    expect(result.segmentEffects.map((s) => s.label)).toEqual(["first quarter", "second quarter", "third quarter", "final quarter"]);
    expect(result.consistentDirection).toBe(true);
    expect(result.spreadRatio).toBeGreaterThan(3);
    expect(result.verdict).toMatch(/stronger in some periods/i);
  });

  it("admits when there is no effect anywhere", () => {
    const result = heterogeneousStability(new Array(12).fill(0));
    expect(Number.isNaN(result.spreadRatio)).toBe(true);
    expect(result.verdict).toMatch(/no measurable effect/i);
  });

  it("refuses to split data too thin", () => {
    const result = heterogeneousStability([1, 2, 1.5, 2.5, 1, 2], { segments: 2 });
    expect(result.insufficient).toMatch(/needs at least 8/);
  });

  it("supports thirds with their own labels", () => {
    const effects = [...new Array(6).fill(2), ...new Array(6).fill(2), ...new Array(6).fill(2)];
    const result = heterogeneousStability(effects, { segments: 3 });
    expect(result.segmentEffects[0]!.label).toBe("first third");
    expect(result.segmentEffects[2]!.label).toBe("final third");
    expect(result.segmentEffects.every((s) => s.n === 6)).toBe(true);
  });
});
