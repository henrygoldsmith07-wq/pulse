/**
 * Evidence integrity at the confidence decision layer.
 *
 * ## What this pins, and why it is not where the first attempt aimed
 *
 * The original attempt made the descriptive primitives (`clamp`, `round`,
 * `sum`, `mean`, …) throw on non-finite input. That looked like failing
 * closed, but it inverted the engine's contract instead of enforcing it:
 *
 *   - NaN is a legitimate signal here. A daily series marks a day with no data
 *     as NaN "never silently zero"; an effect that cannot be estimated is NaN;
 *     `mean([])` is NaN, and `comparisons.ts` relies on exactly that.
 *   - So the throw fired on the *honest* path, not the corrupt one. An
 *     experiment without an estimable effect reached `gradeConfidence` with
 *     `effectMagnitude: NaN`, `clamp` threw, and `analyseExperiment` crashed
 *     instead of returning `inconclusive` — turning "not enough data" into a
 *     runtime error, which is the one thing this codebase must never do.
 *
 * The real defect it was reaching for lives one layer up, in `gradeConfidence`:
 * a non-finite input there does not fail loudly, it poisons the arithmetic and
 * returns `score: NaN` alongside `level: "very-low"`. That reads as safe while
 * being broken — the score sorts unpredictably, renders blank, exports as NaN,
 * and slips past `Math.min(score, 0.74)`, so the observational cap is escaped
 * by arithmetic accident rather than by design.
 *
 * These tests therefore pin two things: the decision layer fails closed and
 * explains itself, and the primitives stay total.
 */

import { describe, expect, it } from "vitest";
import { gradeConfidence } from "../src/statistics/confidence.js";
import { clamp, mad, mean, quantile, round, slope, sum } from "../src/statistics/descriptive.js";

/** Otherwise excellent evidence — so anything wrong is attributable to the one bad input. */
function confidentInput(overrides: Partial<Parameters<typeof gradeConfidence>[0]> = {}) {
  return {
    evidenceClass: "experiment" as const,
    sampleSize: 40,
    effectMagnitude: 0.5,
    adjustedP: 0.01,
    dataQuality: 0.9,
    familySize: 1,
    uncontrolledConfounders: 0,
    ...overrides,
  };
}

describe("gradeConfidence fails closed on unreadable evidence", () => {
  it("returns a real number, never NaN, when the effect is not estimable", () => {
    const out = gradeConfidence(confidentInput({ effectMagnitude: NaN }));
    expect(Number.isNaN(out.score)).toBe(false);
    expect(out.score).toBe(0);
    expect(out.level).toBe("very-low");
  });

  it("names the unreadable input instead of silently grading it low", () => {
    const out = gradeConfidence(confidentInput({ effectMagnitude: NaN }));
    expect(out.limitations.join(" ")).toMatch(/effect magnitude/i);
    // The honest explanation must be present: this was not a weak result.
    expect(out.limitations.join(" ")).not.toHaveLength(0);
  });

  it("names every unreadable input, not just the first", () => {
    const out = gradeConfidence(confidentInput({ sampleSize: NaN, effectMagnitude: NaN, adjustedP: Infinity }));
    const text = out.limitations.join(" ");
    expect(text).toMatch(/sample size/i);
    expect(text).toMatch(/effect magnitude/i);
    expect(text).toMatch(/adjusted p-value/i);
  });

  it("keeps the observational cap intact when a correlation cannot be graded", () => {
    // Before the fix, Math.min(NaN, 0.74) was NaN, so the cap was escaped by
    // accident. A non-estimable correlation must grade at the bottom, not at
    // the ceiling.
    const out = gradeConfidence({
      evidenceClass: "correlation",
      sampleSize: 500,
      effectMagnitude: NaN,
      adjustedP: 0.0001,
      dataQuality: 1,
      familySize: 2,
      uncontrolledConfounders: 0,
      replicatedOutOfSample: true,
    });
    expect(Number.isFinite(out.score)).toBe(true);
    expect(out.score).toBeLessThanOrEqual(0.74);
    expect(out.score).toBe(0);
  });

  it("still grades readable evidence exactly as before", () => {
    // n = 40, p = 0.01, quality 0.9, a real effect and a controlled design:
    // high confidence is the correct reading, and the fail-closed guard must
    // not drag it down.
    const out = gradeConfidence(confidentInput());
    expect(out.score).toBeGreaterThan(0.75);
    expect(out.level).toBe("high");
    expect(out.limitations).toEqual([]);
  });

  it("does not treat a genuinely absent optional input as corrupt", () => {
    // `adjustedP` is optional and routinely absent; undefined is not NaN.
    const out = gradeConfidence({
      evidenceClass: "correlation",
      sampleSize: 40,
      effectMagnitude: 0.5,
      dataQuality: 0.9,
      familySize: 2,
      uncontrolledConfounders: 0,
    });
    expect(Number.isFinite(out.score)).toBe(true);
    expect(out.score).toBeGreaterThan(0);
  });
});

describe("descriptive primitives stay total", () => {
  // The regression this branch exists to prevent: throwing from here breaks the
  // inconclusive path and turns honest NaN into a crash.

  it("propagates NaN rather than throwing", () => {
    expect(mean([1, NaN])).toBeNaN();
    expect(sum([1, NaN])).toBeNaN();
    expect(quantile([1, NaN], 0.5)).toBeNaN();
    expect(mad([1, NaN])).toBeNaN();
    expect(slope([1, NaN], [1, 2])).toBeNaN();
  });

  it("keeps the empty-series contract the engine depends on", () => {
    expect(mean([])).toBeNaN();
    expect(quantile([], 0.5)).toBeNaN();
    expect(mad([])).toBeNaN();
    expect(slope([1], [2])).toBeNaN();
    expect(slope([1, 1], [2, 3])).toBeNaN();
  });

  it("leaves clamp and round total, because callers pass unestimated values", () => {
    // rank.ts clamps `finding.effect.value`, which is NaN when not estimable.
    expect(clamp(NaN, 0, 1)).toBeNaN();
    expect(round(NaN)).toBeNaN();
    expect(clamp(0.5, 0, 1)).toBe(0.5);
    expect(round(1.2345, 2)).toBe(1.23);
  });

  it("still rejects an inverted clamp range, which is a caller bug not evidence", () => {
    // Distinguishing a bad *argument* from bad *evidence* — this predates the
    // fail-closed work and stays.
    expect(() => clamp(0.5, 1, 0)).toThrow(/low <= high/);
  });
});