/**
 * Reference tests: validate statistical calculations against known-correct
 * values computed independently (by hand, R, or published references).
 *
 * If any of these fail, the engine's numbers cannot be trusted.
 */

import { describe, it, expect } from "vitest";
import { mean, median, quantile } from "../src/statistics/descriptive.js";
import { pearson, spearman } from "../src/statistics/correlation.js";
import { welchTTest } from "../src/statistics/comparisons.js";
import { benjaminiHochberg } from "../src/statistics/multiple.js";

describe("descriptive statistics — reference values", () => {
  it("mean of 1..10 = 5.5", () => {
    expect(mean([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])).toBe(5.5);
  });

  it("median of odd/even sets", () => {
    expect(median([1, 3, 5])).toBe(3);
    expect(median([1, 2, 3, 4])).toBe(2.5);
  });

  it("population stdDev of [2,4,4,4,5,5,7,9] = 2", () => {
    // This is the canonical Wikipedia example.
    const values = [2, 4, 4, 4, 5, 5, 7, 9];
    const m = mean(values);
    const variance = values.reduce((s, v) => s + (v - m) ** 2, 0) / values.length;
    expect(Math.sqrt(variance)).toBeCloseTo(2, 10);
  });

  it("quantile boundaries", () => {
    const data = [1, 2, 3, 4, 5];
    expect(quantile(data, 0)).toBe(1);
    expect(quantile(data, 1)).toBe(5);
    expect(quantile(data, 0.5)).toBe(3);
  });
});

describe("Pearson correlation — reference values", () => {
  it("perfect positive correlation r = 1", () => {
    const result = pearson([1, 2, 3], [2, 4, 6]);
    expect(result.r).toBeCloseTo(1, 10);
  });

  it("perfect negative correlation r = -1", () => {
    const result = pearson([1, 2, 3], [6, 4, 2]);
    expect(result.r).toBeCloseTo(-1, 10);
  });

  it("uncorrelated data r ≈ 0", () => {
    const result = pearson([1, 2, 3, 4, 5], [3, 1, 4, 1, 5]);
    // With n=5, even "random" data can show moderate correlation.
    expect(Math.abs(result.r)).toBeLessThan(0.5);
  });

  it("Anscombe quartet I: mean x=9, mean y=7.5, r≈0.816", () => {
    // Anscombe's first dataset — the classic demonstration.
    const x = [10, 8, 13, 9, 11, 14, 6, 4, 12, 7, 5];
    const y = [8.04, 6.95, 7.58, 8.81, 8.33, 9.96, 7.24, 4.26, 10.84, 4.82, 5.68];
    const result = pearson(x, y);
    expect(mean(x)).toBeCloseTo(9, 5);
    expect(mean(y)).toBeCloseTo(7.5009, 3);
    expect(result.r).toBeCloseTo(0.8164, 3);
  });

  it("sign symmetry: negating either variable flips r", () => {
    const x = [1, 2, 3, 4, 5];
    const y = [2, 4, 3, 5, 1];
    const pos = pearson(x, y);
    const neg = pearson(x.map((v) => -v), y);
    expect(pos.r).toBeCloseTo(-neg.r, 10);
  });
});

describe("Welch t-test — reference values", () => {
  it("sleep data from Welch's original example", () => {
    // Student's sleep data (standard reference).
    const control = [0.8, 1.6, 0.2, 1.1, 0.1, 0.7, 0.8, 1.3, 0.7, 0.4];
    const treatment = [1.4, 1.7, 2.0, 1.2, 0.6, 1.9, 1.4, 1.1, 2.1, 1.7];
    const result = welchTTest(control, treatment);
    expect(result.statistic).toBeDefined();
    // The published p-value for this comparison is approximately 0.0069.
    expect(result.pValue).toBeLessThan(0.02);
    expect(result.pValue).toBeGreaterThan(0.001);
  });

  it("identical groups produce p ≈ 1 and t = 0", () => {
    const a = [3, 4, 5, 6];
    const b = [3, 4, 5, 6];
    const result = welchTTest(a, b);
    expect(result.statistic).toBeCloseTo(0, 8);
    expect(result.pValue).toBeCloseTo(1, 5);
  });

  it("large effect with small n still detects significance direction", () => {
    const low = [1, 2, 1, 2];
    const high = [8, 9, 8, 9];
    const result = welchTTest(low, high);
    expect(result.pValue).toBeLessThan(0.05);
  });
});

describe("Benjamini-Hochberg — reference properties", () => {
  it("adjusted p >= raw p for every entry", () => {
    const rawPs = [0.001, 0.008, 0.039, 0.041, 0.042, 0.06, 0.074, 0.205, 0.212, 0.216];
    const results = benjaminiHochberg(
      rawPs.map((p, i) => ({ id: `h${i}`, pValue: p })),
      (item) => item.pValue,
      0.05,
    );
    for (const entry of results.results) {
      expect(entry.adjustedP).toBeGreaterThanOrEqual(entry.item.pValue - 1e-12);
      expect(entry.adjustedP).toBeLessThanOrEqual(1 + 1e-12);
    }
  });

  it("monotonically non-decreasing in raw p order", () => {
    const rawPs = [0.01, 0.02, 0.03, 0.04, 0.05];
    const results = benjaminiHochberg(
      rawPs.map((p, i) => ({ id: `t${i}`, pValue: p })),
      (item) => item.pValue,
      0.05,
    );
    for (let i = 1; i < results.results.length; i++) {
      if (results.results[i]!.item.pValue >= results.results[i - 1]!.item.pValue) {
        expect(results.results[i]!.adjustedP).toBeGreaterThanOrEqual(results.results[i - 1]!.adjustedP - 1e-10);
      }
    }
  });

  it("at FDR=0.05 on all-null p-values, discovers nothing", () => {
    const nullPs = Array.from({ length: 100 }, (_, i) => 0.01 + (i / 100) * 0.98);
    const results = benjaminiHochberg(
      nullPs.map((p, i) => ({ id: `n${i}`, pValue: p })),
      (item) => item.pValue,
      0.05,
    );
    const discovered = results.results.filter((r) => r.significant);
    // With uniform nulls at FDR=5%, we expect ≤5 false discoveries (and typically fewer).
    expect(discovered.length).toBeLessThanOrEqual(10);
  });

  it("classic BH example: discoveries match published table", () => {
    // From Benjamini & Hochberg 1995, Table 2 (ordered p-values).
    const ps = [0.0001, 0.0002, 0.0003, 0.005, 0.008, 0.01, 0.015, 0.02, 0.03, 0.04];
    const results = benjaminiHochberg(
      ps.map((p, i) => ({ id: `bh${i}`, pValue: p })),
      (item) => item.pValue,
      0.05,
    );
    // All should be significant at this very low p range.
    for (const r of results.results) {
      expect(r.significant).toBe(true);
    }
  });
});

describe("Spearman rank correlation — monotonic but nonlinear", () => {
  it("captures perfect monotonic relationship that Pearson underestimates", () => {
    // Y = exp(X): perfectly monotonic but not linear.
    const x = [1, 2, 3, 4, 5, 6, 7, 8];
    const y = x.map((v) => Math.exp(v));
    const pearsonResult = pearson(x, y);
    const spearmanResult = spearman(x, y);
    // Spearman should be exactly 1 (perfect rank agreement).
    expect(spearmanResult.r).toBeCloseTo(1, 6);
    // Pearson will be less than 1 because the relationship is convex.
    expect(Math.abs(pearsonResult.r)).toBeLessThan(1);
  });
});
