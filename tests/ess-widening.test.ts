/**
 * Widening a p-value for serial dependence.
 *
 * `effectiveSampleSize` reports a VARIANCE inflation (`n / ess`). The standard
 * error, and every statistic built on it, scale by its square root — which is
 * how the rest of the codebase already uses the same quantity.
 *
 * Discovery multiplied the p-value by the variance factor directly. That
 * under-corrects, and under-corrects worst for exactly the strong-dependence,
 * small-p candidates that turn into findings: it published p = 0.025 where the
 * honest answer is 0.077, and would have published 0.0175 if it had reached for
 * the square root of the wrong side of the equation.
 *
 * The expected values below are worked out by hand from the standard normal
 * (recover z from the two-sided p, divide by sqrt(inflation), read the tail
 * back), so they are reference values rather than a restatement of the code.
 */

import { describe, it, expect } from "vitest";
import { widenTwoSidedPForDependence } from "../src/statistics/robustness.js";

describe("widening a two-sided p for serial dependence", () => {
  it("inflates by the standard-error factor, not the variance factor", () => {
    // z = 2.5, with the series carrying half the independent observations it
    // appears to: 2 * (1 - Phi(2.5 / sqrt(2))) = 0.0773.
    const widened = widenTwoSidedPForDependence(0.0124, 2);
    expect(widened).toBeCloseTo(0.077, 2);

    // The form this replaced, to show the size of the error: ~3x too small.
    expect(0.0124 * 2).toBeCloseTo(0.0248, 4);
    // And sqrt(inflation) applied to the p instead of the statistic would have
    // been smaller than the bug it was meant to fix.
    expect(0.0124 * Math.SQRT2).toBeLessThan(widened);
  });

  it("matches hand-computed reference values across the range that decides findings", () => {
    expect(widenTwoSidedPForDependence(0.05, 4)).toBeCloseTo(0.327, 2); // z 1.960 -> 0.980
    expect(widenTwoSidedPForDependence(0.2, 1.5)).toBeCloseTo(0.295, 2); // z 1.282 -> 1.046
    expect(widenTwoSidedPForDependence(0.001, 8)).toBeCloseTo(0.245, 2); // z 3.291 -> 1.163
    expect(widenTwoSidedPForDependence(0.5, 9)).toBeCloseTo(0.822, 2); // z 0.674 -> 0.225
  });

  it("rises with dependence and never sharpens a p-value", () => {
    let previous = 0;
    for (const inflation of [1, 1.25, 1.5, 2, 3, 5, 10]) {
      const widened = widenTwoSidedPForDependence(0.03, inflation);
      expect(widened).toBeGreaterThanOrEqual(previous);
      expect(widened).toBeGreaterThanOrEqual(0.03);
      expect(widened).toBeLessThanOrEqual(1);
      previous = widened;
    }
  });

  it("leaves an input with nothing to widen alone", () => {
    expect(widenTwoSidedPForDependence(0.04, 1)).toBe(0.04); // no dependence
    expect(widenTwoSidedPForDependence(0.04, 0.5)).toBe(0.04); // deflation is not ours to apply
    expect(widenTwoSidedPForDependence(0.04, NaN)).toBe(0.04);
    expect(widenTwoSidedPForDependence(0.04, Infinity)).toBe(0.04);
    expect(widenTwoSidedPForDependence(1, 4)).toBe(1);
    expect(widenTwoSidedPForDependence(0, 4)).toBe(0);
    expect(widenTwoSidedPForDependence(NaN, 4)).toBeNaN();
  });
});
