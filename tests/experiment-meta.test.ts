/**
 * Repeated-experiment meta-analysis.
 *
 * These tests pin the fixed-effect inverse-variance pooling: hand-computed
 * weights and pooled effects, the variance-derivation ladder (explicit SE,
 * standardised-effect CI, raw CI with or without a pooled SD), Cochran's Q
 * and I², the guards (k<2, missing variances skip with reasons, zero
 * variances never weighted), and readings that refuse to dress up
 * heterogeneity as consensus. All numbers below are worked by hand.
 */

import { describe, expect, it } from "vitest";
import { compareRuns, metaAnalyse, type MetaRun } from "../src/experiments/meta.js";

/** Two runs with explicit standard errors — the cleanest IVW fixture. */
const EXPLICIT: MetaRun[] = [
  { experimentId: "exp-a", observedEffect: 0.4, standardError: 0.1 },
  { experimentId: "exp-b", observedEffect: 0.8, standardError: 0.2 },
];

describe("metaAnalyse — fixed-effect pooling", () => {
  it("weights runs by inverse variance and pools exactly", () => {
    const result = metaAnalyse(EXPLICIT);
    // wA = 1/0.01 = 100, wB = 1/0.04 = 25; pooled = (40 + 20) / 125 = 0.48.
    expect(result.k).toBe(2);
    expect(result.pooledEffect).toBeCloseTo(0.48, 10);
    expect(result.se).toBeCloseTo(Math.sqrt(1 / 125), 10);
    expect(result.weights.map((weight) => weight.weight)).toEqual([expect.closeTo(100, 6), expect.closeTo(25, 6)]);
  });

  it("builds a symmetric 95% interval from the pooled standard error", () => {
    const result = metaAnalyse(EXPLICIT);
    const halfWidth = 1.959963984540054 * result.se;
    expect(result.ci95.low).toBeCloseTo(result.pooledEffect - halfWidth, 10);
    expect(result.ci95.high).toBeCloseTo(result.pooledEffect + halfWidth, 10);
  });

  it("computes Cochran's Q and I² for two disagreeing runs", () => {
    const result = metaAnalyse(EXPLICIT);
    // Q = 100·(0.08)² + 25·(0.32)² = 3.2; df = 1; I² = (3.2−1)/3.2 = 0.6875.
    expect(result.q).toBeCloseTo(3.2, 10);
    expect(result.df).toBe(1);
    expect(result.i2).toBeCloseTo(0.6875, 10);
  });

  it("is deterministic", () => {
    expect(metaAnalyse(EXPLICIT)).toEqual(metaAnalyse(EXPLICIT));
  });
});

describe("metaAnalyse — variance derivation", () => {
  it("derives the SE from the standardised-effect CI that Pulse comparisons ship", () => {
    // A stock ExperimentResult shape: effect is hedges_g, comparison.effect.ci
    // is its own interval. Width 0.4 -> se = 0.4 / (2×1.96) ≈ 0.10204 each,
    // so equal-width intervals pool as an unweighted mean.
    const stock = (): MetaRun => ({
      experimentId: "stock",
      observedEffect: 0.42,
      comparison: { effect: { value: 0.42, ci: { low: 0.22, high: 0.62 } } },
    });
    const result = metaAnalyse([stock(), stock()]);
    expect(result.k).toBe(2);
    expect(result.pooledEffect).toBeCloseTo(0.42, 10);
    expect(result.weights[0]!.standardError).toBeCloseTo(0.4 / (2 * 1.959963984540054), 10);
    expect(result.weights[0]!.weight).toBeCloseTo(result.weights[1]!.weight, 10);
    expect(result.i2).toBeCloseTo(0, 10);
  });

  it("standardises a raw-unit effect by the supplied pooled SD", () => {
    // Raw difference 2.0 on a CI of width 4 -> seRaw = 4/(2×1.96); pooledSd=10
    // divides both: d = 0.2, se = seRaw/10. Pooled against an explicit run.
    const raw: MetaRun = {
      experimentId: "raw",
      observedEffect: 2.0,
      pooledSd: 10,
      differenceCi: { low: -2, high: 2 },
    };
    const explicit: MetaRun = { experimentId: "explicit", observedEffect: 0.4, standardError: 0.1 };
    const result = metaAnalyse([raw, explicit]);
    expect(result.included).toEqual(["raw", "explicit"]);
    const weightSum = result.weights.reduce((sum, weight) => sum + weight.weight, 0);
    expect(result.pooledEffect).toBeCloseTo((0.2 * (weightSum - 100) + 0.4 * 100) / weightSum, 10);
    expect(result.weights[0]!.effect).toBeCloseTo(0.2, 10);
  });

  it("falls back to one unit-weight pseudo-observation when only a raw CI exists", () => {
    // sd ≈ width/(2×1.96) taken from the run's own interval leaves unit
    // information: both runs weigh exactly 1 regardless of their widths.
    // d_narrow = 2/(4/(2Z)) = Z; d_wide = 4/(16/(2Z)) = Z/2; pooled = 3Z/4.
    const runs: MetaRun[] = [
      { experimentId: "narrow", observedEffect: 2.0, differenceCi: { low: -2, high: 2 } },
      { experimentId: "wide", observedEffect: 4.0, differenceCi: { low: -8, high: 8 } },
    ];
    const result = metaAnalyse(runs);
    expect(result.weights.map((weight) => weight.weight)).toEqual([expect.closeTo(1, 10), expect.closeTo(1, 10)]);
    expect(result.pooledEffect).toBeCloseTo(0.75 * 1.959963984540054, 8);
    expect(result.weights[0]!.standardError).toBe(1);
  });

  it("prefers an explicit standard error over any interval", () => {
    const run: MetaRun = {
      experimentId: "both",
      observedEffect: 0.5,
      standardError: 0.1,
      differenceCi: { low: -10, high: 10 },
    };
    const twin: MetaRun = { experimentId: "twin", observedEffect: 0.5, standardError: 0.1 };
    const result = metaAnalyse([run, twin]);
    for (const weight of result.weights) {
      expect(weight.weight).toBeCloseTo(100, 6);
    }
  });
});

describe("metaAnalyse — guards and skips", () => {
  it("refuses to pool fewer than two usable runs", () => {
    expect(() => metaAnalyse([])).toThrow(/at least two usable runs, got 0/);
    expect(() => metaAnalyse([EXPLICIT[0]!])).toThrow(/at least two usable runs, got 1/);
  });

  it("skips runs without a finite effect, naming them and the reason", () => {
    const runs: MetaRun[] = [...EXPLICIT, { experimentId: "exp-dead", observedEffect: NaN }];
    const result = metaAnalyse(runs);
    expect(result.included).toEqual(["exp-a", "exp-b"]);
    expect(result.skipped).toEqual([
      { experimentId: "exp-dead", reason: "no finite observed effect" },
    ]);
    expect(result.reading).toMatch(/k=2 runs/);
  });

  it("names every skip when nothing usable remains", () => {
    const runs: MetaRun[] = [
      { experimentId: "dead-a", observedEffect: NaN },
      { experimentId: "no-interval", observedEffect: 0.5 },
    ];
    try {
      metaAnalyse(runs);
      expect.unreachable("metaAnalyse should have thrown");
    } catch (error) {
      expect((error as Error).message).toMatch(/got 0\. Skipped: dead-a \(no finite observed effect\); no-interval/);
      expect((error as Error).message).toMatch(/no usable interval/);
    }
  });

  it("skips non-positive or non-finite variances with reasons instead of weighting them", () => {
    const zeroSe: MetaRun = { experimentId: "zero-se", observedEffect: 0.5, standardError: 0 };
    const negativeSe: MetaRun = { experimentId: "neg-se", observedEffect: 0.5, standardError: -0.1 };
    const badSd: MetaRun = { experimentId: "bad-sd", observedEffect: 0.5, pooledSd: 0 };
    // Every variance path failing leaves nothing to pool -> the k<2 guard
    // throws and names the skip reasons.
    expect(() => metaAnalyse([zeroSe, negativeSe])).toThrow(/at least two usable runs/);
    expect(() => metaAnalyse([zeroSe, negativeSe])).toThrow(/not positive and finite/);
    const result = metaAnalyse([...EXPLICIT, zeroSe, badSd]);
    expect(result.included).toEqual(["exp-a", "exp-b"]);
    expect(result.skipped.map((skip) => skip.experimentId)).toEqual(["zero-se", "bad-sd"]);
    expect(result.skipped[1]!.reason).toMatch(/pooledSd must be a positive/);
  });
});

describe("metaAnalyse — heterogeneity and honest readings", () => {
  it("reports consistent homogeneous runs plainly", () => {
    const runs: MetaRun[] = [
      { experimentId: "r1", observedEffect: 0.42, standardError: 0.1 },
      { experimentId: "r2", observedEffect: 0.42, standardError: 0.1 },
      { experimentId: "r3", observedEffect: 0.42, standardError: 0.1 },
    ];
    const result = metaAnalyse(runs);
    expect(result.q).toBeCloseTo(0, 10);
    expect(result.i2).toBeCloseTo(0, 10);
    expect(result.directionConsistent).toBe(true);
    expect(result.reading).toMatch(/k=3 runs, consistent direction, pooled d=0\.42/);
  });

  it("flags moderate heterogeneity as indicative rather than established", () => {
    // Two equal-weight runs 0.25 apart at se 0.1 -> Q = 3.125, df = 1,
    // I² = (3.125 − 1)/3.125 ≈ 0.68 — inside the moderate band.
    const runs: MetaRun[] = [
      { experimentId: "low", observedEffect: 0.4, standardError: 0.1 },
      { experimentId: "high", observedEffect: 0.65, standardError: 0.1 },
    ];
    const result = metaAnalyse(runs);
    expect(result.q).toBeCloseTo(3.125, 6);
    expect(result.i2).toBeGreaterThan(0.25);
    expect(result.i2).toBeLessThan(0.75);
    expect(result.reading).toMatch(/indicative, not established/);
  });

  it("refuses to endorse a pooled value over heterogeneous runs", () => {
    const runs: MetaRun[] = [
      { experimentId: "small", observedEffect: 0.4, standardError: 0.05 },
      { experimentId: "same", observedEffect: 0.42, standardError: 0.05 },
      { experimentId: "wild", observedEffect: 1.5, standardError: 0.05 },
    ];
    const result = metaAnalyse(runs);
    expect(result.i2).toBeGreaterThan(0.75);
    expect(result.directionConsistent).toBe(true);
    expect(result.reading).toMatch(/heterogeneous/);
    expect(result.reading).toMatch(/not trustworthy/);
    expect(result.reading).toMatch(/compare the individual runs/);
  });

  it("says when runs do not even agree on direction", () => {
    // Loose intervals: opposite signs but well within each other's noise.
    const runs: MetaRun[] = [
      { experimentId: "up", observedEffect: 0.5, standardError: 1 },
      { experimentId: "down", observedEffect: -0.5, standardError: 1 },
    ];
    const result = metaAnalyse(runs);
    expect(result.i2).toBe(0);
    expect(result.directionConsistent).toBe(false);
    expect(result.reading).toMatch(/mixed directions/);
  });

  it("carries the caller's label into the reading", () => {
    const result = metaAnalyse(EXPLICIT, { label: "caffeine → focus" });
    expect(result.reading).toMatch(/^caffeine → focus: k=2 runs/);
  });
});

describe("compareRuns", () => {
  it("summarises agreeing repeats", () => {
    const comparison = compareRuns([
      { experimentId: "a", observedEffect: 0.42 },
      { experimentId: "b", observedEffect: 0.51 },
      { experimentId: "c", observedEffect: 0.38 },
    ]);
    expect(comparison.k).toBe(3);
    expect(comparison.directionConsistent).toBe(true);
    expect(comparison.signAgreement).toBe(1);
    expect(comparison.spread).toBeCloseTo(0.13, 10);
    expect(comparison.reading).toMatch(/all in the same direction, spread 0\.13/);
  });

  it("calls fragile findings fragile when directions split", () => {
    const comparison = compareRuns([
      { experimentId: "up", observedEffect: 0.6 },
      { experimentId: "down", observedEffect: -0.2 },
    ]);
    expect(comparison.signAgreement).toBeCloseTo(0.5, 10);
    expect(comparison.reading).toMatch(/do not agree on direction/);
    expect(comparison.reading).toMatch(/fragile/);
  });

  it("ignores invalid runs and refuses an entirely empty comparison", () => {
    const comparison = compareRuns([
      { experimentId: "good", observedEffect: 0.3 },
      { experimentId: "dead", observedEffect: NaN },
    ]);
    expect(comparison.k).toBe(1);
    expect(comparison.reading).toMatch(/repeat run:/);
    expect(() => compareRuns([{ experimentId: "dead", observedEffect: NaN }])).toThrow(/finite effect/);
    expect(() => compareRuns([])).toThrow(/finite effect/);
  });
});
