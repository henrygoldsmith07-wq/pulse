import { describe, expect, it } from "vitest";
import { twoProportionTest } from "../src/statistics/comparisons.js";

describe("two-proportion input integrity", () => {
  it("rejects malformed trial and success counts", () => {
    for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => twoProportionTest(invalid, 10, 5, 10)).toThrow(/successesA/);
      expect(() => twoProportionTest(5, invalid, 5, 10)).toThrow(/nA/);
      expect(() => twoProportionTest(5, 10, invalid, 10)).toThrow(/successesB/);
      expect(() => twoProportionTest(5, 10, 5, invalid)).toThrow(/nB/);
    }
  });

  it("rejects impossible successes instead of producing invalid probabilities", () => {
    expect(() => twoProportionTest(11, 10, 5, 10)).toThrow(/successesA.*nA/);
    expect(() => twoProportionTest(5, 10, 11, 10)).toThrow(/successesB.*nB/);
  });

  it("rejects invalid confidence levels before they contaminate intervals", () => {
    for (const level of [0, 1, -0.1, 1.1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => twoProportionTest(6, 10, 4, 10, level)).toThrow(/level/);
    }
  });

  it("preserves valid binomial comparisons", () => {
    const result = twoProportionTest(8, 10, 3, 10);
    expect(result.insufficient).toBeUndefined();
    expect(result.meanA).toBe(0.8);
    expect(result.meanB).toBe(0.3);
    expect(result.pValue).toBeGreaterThanOrEqual(0);
    expect(result.pValue).toBeLessThanOrEqual(1);
  });
});
