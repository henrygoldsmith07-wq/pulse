import { describe, expect, it } from "vitest";
import { rankBiserial } from "../src/statistics/effects.js";

describe("rank-biserial evidence-domain integrity", () => {
  it("rejects malformed source group counts", () => {
    for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => rankBiserial(1, invalid, 10)).toThrow(/nA/);
      expect(() => rankBiserial(1, 10, invalid)).toThrow(/nB/);
    }
  });

  it("rejects non-finite and impossible Mann-Whitney U statistics", () => {
    for (const invalid of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(() => rankBiserial(invalid, 10, 10)).toThrow(/u/);
      expect(() => rankBiserial(invalid, 0, 10)).toThrow(/u/);
      expect(() => rankBiserial(invalid, 10, 0)).toThrow(/u/);
    }
    expect(() => rankBiserial(-0.5, 10, 10)).toThrow(/between/);
    expect(() => rankBiserial(100.5, 10, 10)).toThrow(/between/);
  });

  it("requires zero U when either group is empty", () => {
    expect(rankBiserial(0, 0, 10)).toBe(0);
    expect(rankBiserial(0, 10, 0)).toBe(0);
    expect(() => rankBiserial(1, 0, 10)).toThrow(/must be 0/);
    expect(() => rankBiserial(1, 10, 0)).toThrow(/must be 0/);
  });

  it("preserves valid tied-rank fractional U statistics and exact boundaries", () => {
    expect(rankBiserial(0, 10, 10)).toBe(-1);
    expect(rankBiserial(50, 10, 10)).toBe(0);
    expect(rankBiserial(50.5, 10, 10)).toBeCloseTo(0.01);
    expect(rankBiserial(100, 10, 10)).toBe(1);
  });

  it("rejects group products that cannot represent the U domain exactly", () => {
    expect(() => rankBiserial(1, Number.MAX_SAFE_INTEGER, 2)).toThrow(/exact integer range/);
  });
});
