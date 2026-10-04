/**
 * Power must describe the test that was actually run.
 *
 * `analyseExperiment` computes a power figure and then shows it to the user
 * verbatim ("this run had 62% power to detect the predicted effect"), and
 * gates a `refuted` verdict on it. It derived that figure from
 * `twoSampleTPower` for *every* design type — but a crossover with enough
 * blocks is analysed with `pairedTTest`/`wilcoxonSignedRank`, which is a
 * materially more powerful design than two independent groups of the same size.
 *
 * The two disagree by a factor of sqrt(2) in the non-centrality: two
 * independent groups of n give lambda = d*sqrt(n/2), while n matched pairs give
 * lambda = d*sqrt(n), because each pair contributes its own difference.
 *
 * The effect was not subtle. At 12 pairs and d = 0.5 the honest power is 0.393;
 * the code reported 0.225. That is bad twice over — the user is shown a wrong
 * number, and a crossover that genuinely had the power to refute a hypothesis
 * could be filed `inconclusive` instead.
 *
 * `design.ts` already knew this: it sizes a crossover with `minSamplePaired`
 * and an independent design with `minSamplePerGroup`, correctly asking for 34
 * pairs where the independent case needs 63. Design and analysis had drifted
 * apart, which is exactly the class of bug these tests exist to prevent.
 */

import { describe, expect, it } from "vitest";
import { minSamplePaired, minSamplePerGroup, pairedTPower, twoSampleTPower } from "../src/statistics/power.js";

describe("pairedTPower", () => {
  it("is more powerful than the two-sample figure at the same n", () => {
    // This is the whole correction. If this ever inverts, the fix has been
    // undone.
    for (const n of [6, 8, 12, 16, 20, 30]) {
      expect(pairedTPower(0.5, n)).toBeGreaterThan(twoSampleTPower(0.5, n));
    }
  });

  it("agrees with the sample-size function that designs crossovers", () => {
    // design.ts sizes a crossover with minSamplePaired, so the analysis must
    // score that same crossover with the matching formula: at the requested
    // n, both say the run is adequately powered.
    for (const effect of [0.4, 0.5, 0.8]) {
      const n = minSamplePaired(effect);
      expect(pairedTPower(effect, n)).toBeGreaterThanOrEqual(0.8);
      // The independent formula at that same n is not yet there — which is
      // exactly the understatement being fixed.
      expect(twoSampleTPower(effect, n)).toBeLessThan(0.8);
    }
  });

  it("needs fewer pairs than an independent design for the same power", () => {
    expect(minSamplePaired(0.5)).toBeLessThan(minSamplePerGroup(0.5));
  });

  it("rises monotonically with the number of pairs", () => {
    let previous = 0;
    for (const n of [4, 6, 8, 10, 12, 16, 20, 30, 40]) {
      const power = pairedTPower(0.5, n);
      expect(power).toBeGreaterThan(previous);
      previous = power;
    }
  });

  it("returns 0 when there are too few pairs to test", () => {
    expect(pairedTPower(0.5, 1)).toBe(0);
    expect(pairedTPower(0.5, 0)).toBe(0);
  });

  it("treats a null effect as undetectable, not as certain power", () => {
    // d = 0 gives the alpha term only. It must never approach 1.
    expect(pairedTPower(0, 20)).toBeLessThan(0.1);
  });

  it("is symmetric in the sign of the effect", () => {
    expect(pairedTPower(-0.5, 12)).toBeCloseTo(pairedTPower(0.5, 12), 10);
  });
});

describe("power stays inside [0, 1]", () => {
  it("does not exceed 1 or fall below 0 anywhere reasonable", () => {
    for (const effect of [0.1, 0.5, 1, 2, 3]) {
      for (const n of [2, 5, 10, 50, 200]) {
        const power = pairedTPower(effect, n);
        expect(power).toBeGreaterThanOrEqual(0);
        expect(power).toBeLessThanOrEqual(1);
      }
    }
  });
});