import { describe, expect, it } from "vitest";
import { addDays } from "../src/events/time.js";
import { createRng, normalDeviate } from "../src/statistics/random.js";
import {
  effectiveSampleSize,
  mnarDiagnostics,
  propagateMeasurementError,
} from "../src/statistics/robustness.js";

function ar1(n: number, phi: number, seed: string, sd = 1): number[] {
  const rng = createRng(seed);
  const out: number[] = [];
  let state = 0;
  for (let i = 0; i < n; i += 1) {
    state = phi * state + normalDeviate(rng, 0, sd);
    out.push(state);
  }
  return out;
}

function dates(count: number, start = "2025-03-03"): string[] {
  return Array.from({ length: count }, (_, index) => addDays(start, index));
}

describe("effectiveSampleSize", () => {
  it("keess essentially the whole sample size for white noise", () => {
    const whiteNoise = ar1(240, 0, "ess-white");
    const report = effectiveSampleSize(whiteNoise);
    expect(report.n).toBe(240);
    expect(report.ess / report.n).toBeGreaterThan(0.75);
    expect(report.ess).toBeLessThanOrEqual(report.n);
    expect(report.inflation).toBeLessThan(1.34);
    expect(Math.abs(report.lag1Rho)).toBeLessThan(0.2);
    expect(report.reason).toBeUndefined();
  });

  it("shrinks ESS hard for persistent AR(1) phi=0.7 data", () => {
    const persistent = ar1(240, 0.7, "ess-ar1");
    const report = effectiveSampleSize(persistent);
    expect(report.lag1Rho).toBeGreaterThan(0.5);
    expect(report.lag1Rho).toBeLessThan(0.88);
    // Theory says ess/n ~= (1-phi)/(1+phi) ~= 0.176; pin generous bounds.
    expect(report.ess / report.n).toBeLessThan(0.35);
    expect(report.inflation).toBeGreaterThan(2.8);
  });

  it("refuses to estimate below eight observations", () => {
    const report = effectiveSampleSize([1, 2, 3]);
    expect(report.ess).toBe(3);
    expect(report.inflation).toBe(1);
    expect(report.reason).toMatch(/8 observations/);
  });

  it("reports constants honestly instead of dividing by zero", () => {
    const report = effectiveSampleSize(Array.from({ length: 20 }, () => 5));
    expect(report.ess).toBe(20);
    expect(report.reason).toMatch(/constant/i);
    expect(report.lag1Rho).toBe(0);
  });

  it("truncates at the first non-positive autocorrelation (anti-persistent series keep ESS = n)", () => {
    const alternating = Array.from({ length: 24 }, (_, index) => (index % 2 === 0 ? 1 : -1));
    const report = effectiveSampleSize(alternating);
    expect(report.lag1Rho).toBeLessThan(0);
    expect(report.ess).toBe(report.n);
    expect(report.inflation).toBe(1);
  });

  it("is byte-deterministic for identical input", () => {
    const series = ar1(120, 0.4, "ess-det");
    expect(JSON.stringify(effectiveSampleSize(series))).toBe(JSON.stringify(effectiveSampleSize(series)));
  });
});

describe("propagateMeasurementError", () => {
  it("recovers a planted effect under two-measure attenuation", () => {
    // True association 10, both instruments r = 0.8 -> raw retains sqrt(0.8*0.8) = 0.8 -> 8.
    const observed = Array.from({ length: 6 }, () => ({ value: 8, reliability: 0.8 }));
    const result = propagateMeasurementError(observed, { effect: 8, reliabilityB: 0.8 });
    expect(result.meanReliability).toBeCloseTo(0.8, 10);
    expect(result.attenuationFactor).toBeCloseTo(0.8, 10);
    expect(result.rawEffect).toBe(8);
    expect(result.correctedEffect).not.toBeNull();
    expect(result.correctedEffect!).toBeCloseTo(10, 9);
    expect(result.correctedEffect!).toBeGreaterThan(result.rawEffect);
  });

  it("defaults the second measure's reliability to the first (single-instrument case)", () => {
    const observed = [{ value: 1, reliability: 0.5 }];
    const result = propagateMeasurementError(observed, { effect: 5 });
    expect(result.attenuationFactor).toBeCloseTo(0.5, 10);
    expect(result.correctedEffect).toBeCloseTo(10, 9);
  });

  it("refuses correction below the documented reliability floor", () => {
    const observed = [{ value: 1, reliability: 0.3 }];
    const result = propagateMeasurementError(observed, { effect: 4 });
    expect(result.correctedEffect).toBeNull();
    expect(result.refusedReason).toMatch(/floor/);
    expect(result.reading).toMatch(/refused/i);
  });

  it("explains attenuation toward zero in plain language", () => {
    const result = propagateMeasurementError([{ value: 1, reliability: 0.9 }], { effect: 3, reliabilityB: 0.9 });
    expect(result.reading).toMatch(/toward zero/i);
  });

  it("falls back to the reliability-weighted level and corrects nothing without an explicit effect", () => {
    const result = propagateMeasurementError([
      { value: 10, reliability: 1 },
      { value: 30, reliability: 0.5 },
    ]);
    expect(result.rawEffect).toBeCloseTo((10 * 1 + 30 * 0.5) / 1.5, 10);
    expect(result.correctedEffect).toBeNull();
    expect(result.reading).toMatch(/no effect was supplied/i);
  });

  it("validates reliabilities at the boundary", () => {
    expect(() => propagateMeasurementError([{ value: 1, reliability: 0 }])).toThrow();
    expect(() => propagateMeasurementError([{ value: 1, reliability: 1.2 }])).toThrow();
    expect(() =>
      propagateMeasurementError([{ value: 1, reliability: 0.9 }], { reliabilityB: Number.NaN }),
    ).toThrow();
  });
});

describe("mnarDiagnostics", () => {
  it("computes the missing share exactly", () => {
    const allDates = dates(60);
    const missing = allDates.filter((_, index) => index % 4 === 1);
    const observed = allDates
      .filter((date) => !missing.includes(date))
      .map((date) => ({ date, value: 10 }));
    const result = mnarDiagnostics(observed, missing);
    expect(result.missingShare).toBeCloseTo(0.25, 10);
  });

  it("flags MNAR when gaps follow metric spikes (value-dependent dropout)", () => {
    const rng = createRng("mnar-spikes");
    const allDates = dates(45);
    const missingSet = new Set<number>();
    const values = allDates.map((_, index) => {
      const spike = index % 9 === 4;
      if (spike) missingSet.add(index + 1);
      return (spike ? 90 : 10) + normalDeviate(rng, 0, 1);
    });
    const observedDays = allDates
      .map((date, index) => ({ date, value: values[index]!, missing: missingSet.has(index) }))
      .filter((day) => !day.missing)
      .map((day) => ({ date: day.date, value: day.value }));
    const result = mnarDiagnostics(observedDays, [...missingSet].map((index) => allDates[index]!));
    expect(result.gapRecoveryDelta).not.toBeNull();
    expect(result.gapRecoveryDelta!).toBeLessThan(-5);
    expect(result.recoveryZ).not.toBeNull();
    expect(Math.abs(result.recoveryZ!)).toBeGreaterThan(3);
    expect(result.verdict).toBe("MNAR-suspected");
  });

  it("stays MCAR-plausible for seeded random missingness independent of value", () => {
    const rng = createRng("mnar-mcar-values");
    const allDates = dates(48);
    const missingIndexes = new Set(Array.from({ length: 48 }, (_, index) => index).filter((index) => index % 6 === 2));
    const observedDays = allDates
      .map((date, index) => ({ date, value: 100 + normalDeviate(rng, 0, 3), missing: missingIndexes.has(index) }))
      .filter((day) => !day.missing)
      .map((day) => ({ date: day.date, value: day.value }));
    const missing = [...missingIndexes].map((index) => allDates[index]!);
    const result = mnarDiagnostics(observedDays, missing);
    expect(result.weekendBiasP).not.toBeNull();
    expect(result.weekendBiasP!).toBeGreaterThan(0.05);
    expect(result.covariateShifts).toHaveLength(0);
    expect(result.verdict).toBe("MCAR-plausible");
  });

  it("detects weekend-skewed missingness and suspects MAR", () => {
    const rng = createRng("mnar-weekend-values");
    const allDates = dates(56);
    const missingSet = new Set(allDates.filter((date) => {
      const ms = Date.parse(`${date}T00:00:00Z`);
      const dow = new Date(ms).getUTCDay();
      return dow === 0 || dow === 6;
    }));
    const observedDays = allDates
      .filter((date) => !missingSet.has(date))
      .map((date) => ({ date, value: 50 + normalDeviate(rng, 0, 0.5) }));
    const result = mnarDiagnostics(observedDays, [...missingSet]);
    expect(result.weekendBiasP).not.toBeNull();
    expect(result.weekendBiasP!).toBeLessThan(0.01);
    expect(result.verdict).toBe("MAR-suspected");
    expect(result.missingShare).toBeCloseTo(16 / 56, 6);
  });

  it("detects numeric covariate shifts aligned to the observation frame", () => {
    const rng = createRng("mnar-covariate-values");
    const allDates = dates(48);
    const missingSet = new Set(Array.from({ length: 48 }, (_, index) => index).filter((index) => index % 4 === 3));
    const observedDays = allDates
      .map((date, index) => ({ date, value: 10 + normalDeviate(rng, 0, 1), missing: missingSet.has(index) }))
      .filter((day) => !day.missing)
      .map((day) => ({ date: day.date, value: day.value }));
    const frame = allDates;
    const load = frame.map((_, index) => (missingSet.has(index) ? 3 : 0));
    const result = mnarDiagnostics(observedDays, [...missingSet].map((index) => frame[index]!), { load });
    expect(result.covariateShifts).toHaveLength(1);
    expect(result.covariateShifts[0]!.name).toBe("load");
    expect(result.covariateShifts[0]!.kind).toBe("numeric");
    expect(result.covariateShifts[0]!.shift).toBeGreaterThan(0);
    expect(result.covariateShifts[0]!.p).toBeLessThan(0.01);
    expect(result.verdict).toBe("MAR-suspected");
    expect(result.reading).toMatch(/screening/i);
  });

  it("throws when a covariate is not parallel to the frame", () => {
    const allDates = dates(20);
    const observedDays = allDates.slice(4).map((date) => ({ date, value: 1 }));
    expect(() => mnarDiagnostics(observedDays, allDates.slice(0, 4), { bad: [1, 2, 3] })).toThrow(/parallel|frame/);
  });

  it("returns no recovery signature when gaps touch the frame edge", () => {
    const rng = createRng("mnar-edge-values");
    const allDates = dates(30);
    const missingSet = new Set([0, 1, 28, 29]);
    const observedDays = allDates
      .map((date, index) => ({ date, value: 7 + normalDeviate(rng, 0, 1), missing: missingSet.has(index) }))
      .filter((day) => !day.missing)
      .map((day) => ({ date: day.date, value: day.value }));
    const result = mnarDiagnostics(observedDays, [...missingSet].map((index) => allDates[index]!));
    expect(result.gapRecoveryDelta).toBeNull();
    expect(result.recoveryZ).toBeNull();
    expect(result.verdict).toBe("MCAR-plausible");
  });

  it("is deterministic for fixed inputs and seed", () => {
    const rng = createRng("mnar-determinism");
    const allDates = dates(42);
    const missingSet = new Set(Array.from({ length: 42 }, (_, index) => index).filter((index) => index % 7 === 5));
    const observedDays = allDates
      .map((date, index) => ({ date, value: 20 + normalDeviate(rng, 0, 2), missing: missingSet.has(index) }))
      .filter((day) => !day.missing)
      .map((day) => ({ date: day.date, value: day.value }));
    const missing = [...missingSet].map((index) => allDates[index]!);
    const first = mnarDiagnostics(observedDays, missing, undefined, { seed: "det-check" });
    const second = mnarDiagnostics(observedDays, missing, undefined, { seed: "det-check" });
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });
});
