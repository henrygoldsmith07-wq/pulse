import { describe, expect, it } from "vitest";
import {
  assess,
  detectableEffect,
  effectiveNPerGroup,
  minSampleForCorrelation,
  minSamplePaired,
  minSamplePerGroup,
  twoSampleTPower,
} from "../src/statistics/power.js";

describe("power-analysis contract integrity", () => {
  it("rejects invalid probabilities instead of turning them into NaN-backed protocol numbers", () => {
    for (const alpha of [0, 1, -0.01, 1.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => twoSampleTPower(0.5, 64, alpha)).toThrow(/alpha/);
    }

    for (const power of [0, 1, -0.1, 1.1, Number.NaN]) {
      expect(() => minSamplePerGroup(0.5, power)).toThrow(/power/);
      expect(() => minSamplePaired(0.5, power)).toThrow(/power/);
      expect(() => detectableEffect(64, power)).toThrow(/power/);
      expect(() => minSampleForCorrelation(0.3, power)).toThrow(/power/);
      expect(() => assess(0.5, 64, 0.05, power)).toThrow(/target|power/);
    }
  });

  it("rejects mathematically valid probabilities that collapse to infinite z-scores", () => {
    const tinyAlpha = Number.MIN_VALUE;
    expect(() => twoSampleTPower(0.5, 64, tinyAlpha)).toThrow(/alpha.*representable|alpha.*non-finite/i);
    expect(() => minSamplePerGroup(0.5, 0.8, tinyAlpha)).toThrow(/alpha.*representable|alpha.*non-finite/i);
    expect(() => minSamplePaired(0.5, 0.8, tinyAlpha)).toThrow(/alpha.*representable|alpha.*non-finite/i);
    expect(() => minSampleForCorrelation(0.3, 0.8, tinyAlpha)).toThrow(/alpha.*representable|alpha.*non-finite/i);
    expect(() => detectableEffect(64, 0.8, tinyAlpha)).toThrow(/alpha.*representable|alpha.*non-finite/i);
  });

  it("rejects non-finite effects and sample sizes at the statistical boundary", () => {
    expect(() => twoSampleTPower(Number.NaN, 64)).toThrow(/effectSize/);
    expect(() => minSamplePerGroup(Number.POSITIVE_INFINITY)).toThrow(/effectSize/);
    expect(() => minSamplePaired(Number.NaN)).toThrow(/effectSize/);
    expect(() => minSampleForCorrelation(Number.NaN)).toThrow(/r/);
    expect(() => detectableEffect(Number.NaN)).toThrow(/nPerGroup/);
    expect(() => detectableEffect(-1)).toThrow(/nPerGroup/);
  });

  it("rejects corrupted effective group counts instead of disguising them as zero evidence", () => {
    for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => effectiveNPerGroup(invalid, 10)).toThrow(/nA/);
      expect(() => effectiveNPerGroup(10, invalid)).toThrow(/nB/);
    }
    expect(effectiveNPerGroup(0, 10)).toBe(0);
    expect(effectiveNPerGroup(10, 0)).toBe(0);
  });

  it("rejects impossible correlation coefficients but accepts perfect correlation", () => {
    for (const r of [-1.000001, 1.000001, -2, 2]) {
      expect(() => minSampleForCorrelation(r)).toThrow(/between -1 and 1/i);
    }
    expect(minSampleForCorrelation(1)).toBe(4);
    expect(minSampleForCorrelation(-1)).toBe(4);
    expect(minSampleForCorrelation(0)).toBe(Infinity);
  });

  it("never returns a sample size that fails its own requested power", () => {
    for (const effect of [0.2, 0.35, 0.5, 0.8]) {
      for (const target of [0.6, 0.8, 0.95]) {
        const n = minSamplePerGroup(effect, target, 0.05);
        expect(Number.isInteger(n)).toBe(true);
        expect(twoSampleTPower(effect, n, 0.05)).toBeGreaterThanOrEqual(target);
        if (n > 2) expect(twoSampleTPower(effect, n - 1, 0.05)).toBeLessThan(target);
      }
    }
  });

  it("fails loudly when any requested design exceeds the supported sample range", () => {
    expect(() => minSamplePerGroup(0.00001, 0.99, 0.05)).toThrow(/search limit/i);
    expect(() => minSamplePaired(1e-12, 0.99, 0.05)).toThrow(/sample-size limit/i);
    expect(() => minSampleForCorrelation(1e-12, 0.99, 0.05)).toThrow(/sample-size limit/i);
  });

  it("expands detectable-effect search instead of silently returning the old hard cap", () => {
    const effect = detectableEffect(2, 0.999999, 0.05);
    expect(effect).toBeGreaterThan(5);
    expect(twoSampleTPower(effect, 2, 0.05)).toBeGreaterThanOrEqual(0.999999 - 1e-12);
  });

  it("computes effective sample size without overflowing huge finite group counts", () => {
    const huge = Number.MAX_VALUE / 4;
    const effective = effectiveNPerGroup(huge, huge);
    expect(Number.isFinite(effective)).toBe(true);
    expect(effective).toBeCloseTo(huge, 10);
  });
});
