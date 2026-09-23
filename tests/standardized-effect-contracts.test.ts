import { describe, expect, it } from "vitest";
import { cohensD, hedgesG, pooledSd, standardisedDifferenceCi } from "../src/statistics/effects";

describe("standardized effect evidence contracts", () => {
  it("preserves valid standardized-effect calculations", () => {
    expect(pooledSd(2, 10, 2, 10)).toBe(2);
    expect(cohensD(5, 2, 10, 3, 2, 10)).toBe(1);
    expect(hedgesG(1, 10, 10)).toBeCloseTo(1 - 3 / 71);
    const ci = standardisedDifferenceCi(0.5, 10, 10);
    expect(ci.low).toBeLessThan(0.5);
    expect(ci.high).toBeGreaterThan(0.5);
  });

  it.each([
    [NaN, 10, 1, 10],
    [Infinity, 10, 1, 10],
    [-1, 10, 1, 10],
    [1, 1.5, 1, 10],
    [1, 0, 1, 10],
    [1, Number.MAX_SAFE_INTEGER + 1, 1, 10],
  ])("rejects malformed pooled-SD evidence", (sdA, nA, sdB, nB) => {
    expect(() => pooledSd(sdA, nA, sdB, nB)).toThrow();
  });

  it("rejects an effect when different means have zero variance", () => {
    expect(() => cohensD(2, 0, 10, 1, 0, 10)).toThrow(/undefined/);
    expect(cohensD(2, 0, 10, 2, 0, 10)).toBe(0);
  });

  it.each([NaN, Infinity, -Infinity])("rejects non-finite means (%s)", (mean) => {
    expect(() => cohensD(mean, 1, 10, 0, 1, 10)).toThrow();
    expect(() => cohensD(0, 1, 10, mean, 1, 10)).toThrow();
  });

  it("rejects invalid Hedges g inputs rather than propagating corrupted evidence", () => {
    expect(() => hedgesG(NaN, 10, 10)).toThrow();
    expect(() => hedgesG(0.5, 1.5, 10)).toThrow();
    expect(() => hedgesG(0.5, 1, 1)).toThrow(/degree of freedom/);
  });

  it("rejects invalid standardized-difference confidence interval inputs", () => {
    expect(() => standardisedDifferenceCi(NaN, 10, 10)).toThrow();
    expect(() => standardisedDifferenceCi(0.5, 0, 10)).toThrow();
    expect(() => standardisedDifferenceCi(0.5, 10, 10, 0)).toThrow(/positive/);
    expect(() => standardisedDifferenceCi(0.5, 10, 10, Infinity)).toThrow();
  });
});
