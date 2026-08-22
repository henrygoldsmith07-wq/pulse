import { describe, expect, it } from "vitest";
import { addDays } from "../src/events/time.js";
import { createRng, normalDeviate } from "../src/statistics/random.js";
import {
  changePointRobustness,
  interruptedTimeSeries,
  scanChangePoints,
  type DailyPoint,
} from "../src/timeseries/interruptions.js";

const START = "2025-01-06"; // a Monday

function daily(values: number[], start = START): DailyPoint[] {
  return values.map((value, index) => ({ date: addDays(start, index), value }));
}

function noise(seed: string, n: number, sd: number): number[] {
  const rng = createRng(seed);
  return Array.from({ length: n }, () => normalDeviate(rng, 0, sd));
}

const INTERVENTION_30 = addDays(START, 30);

describe("interruptedTimeSeries", () => {
  it("detects a pure level jump as level-only", () => {
    const eps = noise("its-level", 60, 1);
    const points = daily([...Array.from({ length: 30 }, (_, i) => 10 + eps[i]!), ...Array.from({ length: 30 }, (_, i) => 14 + eps[30 + i]!)]);
    const result = interruptedTimeSeries(points, INTERVENTION_30);
    expect(result.sufficient).toBe(true);
    expect(result.levelChange).toBeGreaterThan(3.2);
    expect(result.levelChange).toBeLessThan(4.8);
    expect(result.levelP).toBeLessThan(0.001);
    expect(Math.abs(result.slopeChangePrePost)).toBeLessThan(0.35);
    expect(result.slopeP).toBeGreaterThan(0.05);
    expect(result.reading).toMatch(/LEVEL shift/i);
  });

  it("detects a slope-only regime change without a jump", () => {
    const eps = noise("its-slope-steady", 60, 0.5);
    const values = Array.from({ length: 60 }, (_, t) => (t < 30 ? 0.2 * t : 0.2 * 30 + 0.7 * (t - 30)) + eps[t]!);
    const result = interruptedTimeSeries(daily(values), INTERVENTION_30);
    expect(result.sufficient).toBe(true);
    expect(result.slopeP).toBeLessThan(0.001);
    expect(result.slopeChangePrePost).toBeGreaterThan(0.3);
    expect(result.slopeChangePrePost).toBeLessThan(0.7);
    expect(result.levelP).toBeGreaterThan(0.05);
    expect(result.preFit!.slopePerDay).toBeCloseTo(0.2, 1);
    expect(result.postFit!.slopePerDay).toBeCloseTo(0.7, 1);
    expect(result.reading).toMatch(/SLOPE/i);
  });

  it("finds no interruption in a flat noisy series", () => {
    const values = Array.from({ length: 60 }, (_, i) => 10 + noise("its-flat", 60, 0.3)[i]!);
    const result = interruptedTimeSeries(daily(values), INTERVENTION_30);
    expect(result.sufficient).toBe(true);
    expect(result.levelP).toBeGreaterThan(0.05);
    expect(result.slopeP).toBeGreaterThan(0.05);
    expect(result.reading).toMatch(/No clear interruption/i);
  });

  it("guards the minimum segment length on each side", () => {
    const eps = noise("its-short", 16, 1);
    const points = daily([...Array.from({ length: 10 }, (_, i) => 5 + eps[i]!), ...Array.from({ length: 6 }, (_, i) => 9 + eps[10 + i]!)]);
    const refused = interruptedTimeSeries(points, addDays(START, 10));
    expect(refused.sufficient).toBe(false);
    expect(refused.insufficient).toMatch(/14/);
    expect(Number.isNaN(refused.levelP)).toBe(true);

    const allowed = interruptedTimeSeries(points, addDays(START, 10), { minSegmentDays: 5 });
    expect(allowed.sufficient).toBe(true);
    expect(allowed.levelChange).toBeGreaterThan(2);
  });

  it("honours calendar gaps instead of treating them as steps", () => {
    const eps = noise("its-gaps", 56, 1);
    const full = Array.from({ length: 56 }, (_, i) => (i < 28 ? 10 : 15) + eps[i % eps.length]!);
    // Remove four mid-pre days; day distance must carry the regression.
    const kept = daily(full).filter((_, index) => index < 12 || index > 15);
    const result = interruptedTimeSeries(kept, addDays(START, 28));
    expect(result.nPre).toBe(24);
    expect(result.sufficient).toBe(true);
    expect(result.levelChange).toBeCloseTo(5, 0);
  });

  it("widens standard errors when residuals are autocorrelated", () => {
    const smooth = Array.from({ length: 60 }, (_, i) => (i < 30 ? 0.02 * i : 4 + 0.02 * i));
    const arma = ar1ish("its-autocorr", 60, 0.85, 0.6);
    const result = interruptedTimeSeries(daily(smooth.map((v, i) => v + arma[i]!)), INTERVENTION_30);
    expect(result.seWideningFactor).toBeGreaterThan(1.5);
  });

  it("is deterministic for identical input", () => {
    const eps = noise("its-det", 60, 1);
    const points = daily(Array.from({ length: 60 }, (_, i) => (i < 30 ? 3 : 7) + eps[i]!));
    expect(JSON.stringify(interruptedTimeSeries(points, INTERVENTION_30))).toBe(
      JSON.stringify(interruptedTimeSeries(points, INTERVENTION_30)),
    );
  });
});

/** Small AR(1) helper local to this suite (phi modest so series stays stationary). */
function ar1ish(seed: string, n: number, phi: number, sd: number): number[] {
  const rng = createRng(seed);
  const out: number[] = [];
  let state = 0;
  for (let i = 0; i < n; i += 1) {
    state = phi * state + normalDeviate(rng, 0, sd);
    out.push(state / Math.sqrt(1 - phi * phi));
  }
  return out;
}

describe("changePointRobustness", () => {
  it("localises and SURVIVES resampling for a clean planted break", () => {
    const eps = noise("cp-step", 60, 1);
    const points = daily([...Array.from({ length: 30 }, (_, i) => 10 + eps[i]!), ...Array.from({ length: 30 }, (_, i) => 14 + eps[30 + i]!)]);
    const result = changePointRobustness(points, 30);
    expect(result.verdict).toBe("survives");
    expect(result.ciLow).toBeLessThanOrEqual(30);
    expect(result.ciHigh).toBeGreaterThanOrEqual(30);
    expect(result.shareWithinTolerance).toBeGreaterThanOrEqual(0.6);
    expect(result.claimedDate).toBe(INTERVENTION_30);
    expect(result.reading).toMatch(/SURVIVES resampling/);
  });

  it("calls the timing UNSTABLE when there is only exchangeable noise", () => {
    const points = daily(noise("cp-noise", 60, 1));
    const result = changePointRobustness(points, 30);
    expect(result.verdict).toBe("unstable");
    expect(result.shareWithinTolerance).toBeLessThan(0.35);
    expect(result.ciHigh - result.ciLow).toBeGreaterThan(10);
    expect(result.reading).toMatch(/UNSTABLE/);
  });

  it("refuses candidates that leave no room for minimum-length segments", () => {
    const points = daily(noise("cp-guard", 40, 1));
    const result = changePointRobustness(points, 5);
    expect(result.insufficient).toMatch(/\[7, 33\]/);
    expect(result.bootstraps).toBe(0);
    expect(result.verdict).toBe("unstable");
  });

  it("is deterministic for identical seed", () => {
    const eps = noise("cp-det", 50, 1.5);
    const points = daily(Array.from({ length: 50 }, (_, i) => (i < 25 ? 0 : 6) + eps[i]!));
    expect(JSON.stringify(changePointRobustness(points, 25))).toBe(JSON.stringify(changePointRobustness(points, 25)));
  });
});

describe("scanChangePoints", () => {
  it("ranks a planted break top with permutation significance", () => {
    const eps = noise("scan-step", 60, 1);
    const points = daily([...Array.from({ length: 30 }, (_, i) => 8 + eps[i]!), ...Array.from({ length: 30 }, (_, i) => 16 + eps[30 + i]!)]);
    const scanned = scanChangePoints(points);
    expect(scanned.length).toBeGreaterThan(0);
    const best = scanned.reduce((top, item) => (item.gain > top.gain ? item : top));
    expect(Math.abs(best.index - 30)).toBeLessThanOrEqual(2);
    expect(best.pValue).toBeLessThan(0.05);
  });

  it("returns no significant candidate for pure noise under the permutation null", () => {
    const points = daily(noise("scan-noise", 60, 1));
    const scanned = scanChangePoints(points);
    expect(scanned.length).toBeGreaterThan(0);
    for (const candidate of scanned) {
      expect(candidate.pValue).toBeGreaterThan(0.05);
      expect(candidate.pValue).toBeLessThanOrEqual(1);
    }
  });

  it("suppresses near-duplicate candidates and sorts by index", () => {
    const eps = noise("scan-two-steps", 70, 0.5);
    const values = Array.from({ length: 70 }, (_, i) => (i < 20 ? 0 : i < 45 ? 10 : 20) + eps[i]!);
    const scanned = scanChangePoints(values.map((value, index) => ({ date: addDays(START, index), value })), { topK: 3 });
    for (let i = 1; i < scanned.length; i += 1) {
      expect(scanned[i]!.index - scanned[i - 1]!.index).toBeGreaterThanOrEqual(7);
    }
    expect(JSON.stringify(scanned)).toBe(
      JSON.stringify(
        scanChangePoints(values.map((value, index) => ({ date: addDays(START, index), value })), { topK: 3 }),
      ),
    );
  });
});
