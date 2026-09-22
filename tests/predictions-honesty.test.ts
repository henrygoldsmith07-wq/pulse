/**
 * Prediction honesty: sensitivity and specificity for the evaluation layer.
 *
 * Mirrors the discovery suite's discipline — planted flaws must be caught,
 * planted cleanliness must not be flagged. Every series here is synthetic and
 * seeded, so a failure reproduces exactly; no test consults the wall clock.
 */

import { describe, expect, it } from "vitest";
import { addDays } from "../src/events/time.js";
import { createRng, normalDeviate } from "../src/statistics/random.js";
import {
  calibrationAssessment,
  conceptDriftCheck,
  contributionsFor,
  driftStatus,
  forecastFailureAnalysis,
  intervalCoverage,
  predictionIntervals,
  seasonalNaiveBaseline,
  usefulnessAssessment,
  retireDecision,
  type ScoredPair,
} from "../src/predictions/evaluation.js";
import { buildFeatureTable, predictNext, trainAndValidate, type FeatureRow, type PredictionModel, type ValidationScore } from "../src/predictions/model.js";
import { createDefaultRegistry } from "../src/metrics/catalogue.js";
import { createSyntheticPulse } from "../src/synthetic/harness.js";

const START = "2025-01-06"; // a Monday

function dateGrid(count: number): string[] {
  return Array.from({ length: count }, (_, i) => addDays(START, i));
}

function weekdayOf(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

function featureRow(features: number[], featureNames: string[], target: number, index = 0): FeatureRow {
  return { date: addDays(START, index), target, features, featureNames };
}

describe("seasonal-naive baseline", () => {
  it("nails a perfectly weekly series (r2 ≈ 1)", () => {
    const series = dateGrid(35).map((date) => ({ date, value: 5 + weekdayOf(date) }));
    const result = seasonalNaiveBaseline(series);
    expect(result.n).toBe(28);
    expect(result.mae).toBeLessThan(1e-9);
    expect(result.r2).toBeGreaterThan(0.999);
  });

  it("loses to pure noise (no weekly structure to exploit)", () => {
    const rng = createRng("seasonal-noise");
    const series = dateGrid(60).map((date) => ({ date, value: normalDeviate(rng, 10, 3) }));
    const result = seasonalNaiveBaseline(series);
    expect(result.r2).toBeLessThan(0.5);
    expect(result.mae).toBeGreaterThan(1);
  });

  it("never scores a day whose lag-7 value is missing", () => {
    // Grid of 28 days with grid index 10 removed: candidates are indices
    // 7..26 except the removed one (19), and index 17 loses its lag (18).
    const all = dateGrid(28).map((date, i) => ({ date, value: weekdayOf(date) + i * 0.1 }));
    const holed = all.filter((_, i) => i !== 10);
    const result = seasonalNaiveBaseline(holed);
    expect(result.n).toBe(19);
  });
});

describe("calibration assessment", () => {
  it("flags a systematically inflated predictor (slope < 1, bias > 0)", () => {
    const rng = createRng("calibration-inflated");
    const xs = Array.from({ length: 200 }, () => 10 + 30 * rng.next());
    const mu = meanOf(xs);
    const pairs = xs.map((x) => ({ predicted: mu + 2 * (x - mu) + 2, observed: x }));
    const result = calibrationAssessment(pairs);
    expect(result.wellCalibrated).toBe(false);
    expect(result.slope).toBeLessThan(0.75);
    expect(result.bias).toBeGreaterThan(0);
    expect(result.reading).toMatch(/miscalibrat|high|slope/i);
  });

  it("passes an honest predictor", () => {
    const rng = createRng("calibration-honest");
    const pairs = Array.from({ length: 300 }, () => {
      const predicted = 10 + 20 * rng.next();
      return { predicted, observed: predicted + normalDeviate(rng, 0, 0.4) };
    });
    const result = calibrationAssessment(pairs);
    expect(result.wellCalibrated).toBe(true);
    expect(Math.abs(result.slope - 1)).toBeLessThan(0.1);
    expect(result.reading).toMatch(/calibrated/i);
  });

  it("builds equal-count decile bins in ascending predicted order", () => {
    const rng = createRng("calibration-bins");
    const pairs = Array.from({ length: 200 }, () => {
      const predicted = rng.next() * 100;
      return { predicted, observed: predicted };
    });
    const result = calibrationAssessment(pairs);
    expect(result.bins.length).toBe(10);
    for (const bin of result.bins) expect(bin.n).toBeGreaterThanOrEqual(3);
    const means = result.bins.map((bin) => bin.meanPredicted);
    for (let i = 1; i < means.length; i += 1) expect(means[i]!).toBeGreaterThan(means[i - 1]!);
  });

  it("reports positive bias when predictions run high by a constant", () => {
    const pairs = Array.from({ length: 50 }, (_, i) => ({ predicted: i + 3, observed: i }));
    const result = calibrationAssessment(pairs);
    expect(result.bias).toBeCloseTo(3, 9);
    expect(result.reading).toMatch(/high/i);
  });
});

function meanOf(values: readonly number[]): number {
  return values.reduce((acc, v) => acc + v, 0) / values.length;
}

describe("prediction intervals and coverage", () => {
  it("states its method as empirical quantiles and warns about honest coverage only", () => {
    const rng = createRng("interval-method");
    const residuals = Array.from({ length: 400 }, () => normalDeviate(rng, 0, 1));
    const set = predictionIntervals(residuals);
    expect(set.method).toBe("empirical-quantile");
    expect(set.intervals.map((entry) => entry.level)).toEqual([0.5, 0.8, 0.95]);
    const coverage = intervalCoverage([{ predicted: 0, observed: 0 }], (p, l) => set.bounds(p, l));
    expect(coverage.note).toMatch(/walk-forward|out-of-sample/i);
  });

  it("achieves PICP ≈ nominal when residuals come from the true error distribution", () => {
    const rng = createRng("interval-picp");
    const residualPool = Array.from({ length: 1500 }, () => normalDeviate(rng, 0, 1));
    const set = predictionIntervals(residualPool);
    const pairs: ScoredPair[] = Array.from({ length: 1200 }, () => ({ predicted: 100, observed: 100 + normalDeviate(rng, 0, 1) }));
    const coverage = intervalCoverage(pairs, (prediction, level) => set.bounds(prediction, level));
    const expected = [0.5, 0.8, 0.95];
    coverage.levels.forEach((entry, i) => {
      expect(entry.level).toBe(expected[i]);
      expect(entry.picp).toBeGreaterThan(expected[i]! - 0.08);
      expect(entry.picp).toBeLessThan(Math.min(1, expected[i]! + 0.08));
      expect(entry.averageWidth).toBeGreaterThan(0);
    });
  });

  it("widens monotonically with the level", () => {
    const rng = createRng("interval-width");
    const residuals = Array.from({ length: 500 }, () => normalDeviate(rng, 0, 2));
    const set = predictionIntervals(residuals);
    const widths = set.intervals.map((entry) => entry.upper - entry.lower);
    expect(widths[2]!).toBeGreaterThan(widths[1]!);
    expect(widths[1]!).toBeGreaterThan(widths[0]!);
  });

  it("lets skew show instead of forcing symmetric bands", () => {
    const rng = createRng("interval-skew");
    // Exponential-shaped errors shifted to be nearly centred but right-skewed.
    const residuals = Array.from({ length: 800 }, () => -Math.log(Math.max(1e-12, rng.next())) - 1);
    const set = predictionIntervals(residuals);
    const band = set.intervals.find((entry) => entry.level === 0.95)!;
    expect(band.upper).toBeGreaterThan(Math.abs(band.lower) * 1.5);
  });
});

describe("drift status", () => {
  it("flags a planted late degradation", () => {
    const errors = [
      ...Array.from({ length: 80 }, (_, i) => Math.sin(i / 7)),
      ...Array.from({ length: 40 }, (_, i) => 5 * Math.sin(i / 7)),
    ];
    const result = driftStatus(errors);
    expect(result.drifted).toBe(true);
    expect(result.ratio).toBeGreaterThan(1.25);
    expect(result.reading).toMatch(/worse|recent/i);
  });

  it("passes stationary oscillating errors", () => {
    const errors = Array.from({ length: 140 }, (_, i) => Math.sin((i * 2 * Math.PI) / 28));
    const result = driftStatus(errors);
    expect(result.drifted).toBe(false);
    expect(Number.isFinite(result.ratio)).toBe(true);
    expect(result.reading).toMatch(/steady/i);
  });

  it("keeps both monitors finite on a full window", () => {
    const rng = createRng("drift-fields");
    const errors = Array.from({ length: 120 }, () => normalDeviate(rng, 0, 1));
    const result = driftStatus(errors);
    expect(Number.isFinite(result.ratio)).toBe(true);
    expect(Number.isFinite(result.trailingRatio)).toBe(true);
  });

  it("declines to judge before there is enough history", () => {
    const result = driftStatus([1, -1, 1, 0.5, -0.5, 1]);
    expect(result.drifted).toBe(false);
    expect(Number.isNaN(result.ratio)).toBe(true);
    expect(result.reading).toMatch(/few/i);
  });
});

describe("concept drift check", () => {
  it("detects a planted sign-flip of one driver's relationship", () => {
    const rng = createRng("concept-flip");
    const names = ["driver_a", "driver_b"];
    const rows: FeatureRow[] = [];
    for (let i = 0; i < 100; i += 1) {
      const a = rng.next() * 10;
      const b = rng.next() * 10;
      const target = (i < 50 ? 0.8 * a : -0.8 * a) + 0.05 * b + normalDeviate(rng, 0, 0.1);
      rows.push(featureRow([a, b], names, target, i));
    }
    const report = conceptDriftCheck(rows);
    expect(report.drifted).toBe(true);
    expect(report.shifts[0]!.name).toBe("driver_a");
    expect(Math.abs(report.shifts[0]!.delta)).toBeGreaterThan(0.5);
    expect(report.topMover).toBe("driver_a");
    expect(report.verdict).toMatch(/moved/i);
    expect(report.verdict).toContain("driver_a");
  });

  it("passes when every relationship holds steady", () => {
    const rng = createRng("concept-stable");
    const rows: FeatureRow[] = [];
    for (let i = 0; i < 100; i += 1) {
      const a = rng.next() * 10;
      rows.push(featureRow([a], ["driver_a"], 0.8 * a + normalDeviate(rng, 0, 0.2), i));
    }
    const report = conceptDriftCheck(rows);
    expect(report.drifted).toBe(false);
    expect(report.verdict).toMatch(/steady|held/i);
  });

  it("refuses to judge without enough rows on both sides", () => {
    const rng = createRng("concept-thin");
    const rows: FeatureRow[] = [];
    for (let i = 0; i < 30; i += 1) {
      const a = rng.next() * 10;
      rows.push(featureRow([a], ["driver_a"], 0.8 * a, i));
    }
    const report = conceptDriftCheck(rows);
    expect(report.shifts.length).toBe(0);
    expect(report.verdict).toMatch(/not enough/i);
  });

  it("skips constant features rather than reporting fake shifts", () => {
    const rng = createRng("concept-constant");
    const rows: FeatureRow[] = [];
    for (let i = 0; i < 60; i += 1) {
      const a = rng.next() * 10;
      rows.push(featureRow([a, 5], ["driver_a", "flat_line"], 0.8 * a, i));
    }
    const report = conceptDriftCheck(rows);
    expect(report.shifts.map((shift) => shift.name)).not.toContain("flat_line");
  });
});

describe("forecast failure analysis", () => {
  it("names biased-low for a predictor that sits under the outcome", () => {
    const pairs = Array.from({ length: 40 }, (_, i) => ({ predicted: i, observed: i + 5 }));
    const analysis = forecastFailureAnalysis(pairs);
    expect(analysis.failureMode).toBe("biased-low");
    expect(analysis.meanError).toBeCloseTo(-5, 9);
    expect(analysis.reading).toMatch(/LOW/);
  });

  it("names biased-high for an over-predicting offset", () => {
    const pairs = Array.from({ length: 40 }, (_, i) => ({ predicted: i + 5, observed: i }));
    const analysis = forecastFailureAnalysis(pairs);
    expect(analysis.failureMode).toBe("biased-high");
    expect(analysis.reading).toMatch(/HIGH/);
  });

  it("calls spiky misses when most days are fine but a few blow up", () => {
    const pairs: ScoredPair[] = [];
    let sign = 1;
    for (let i = 0; i < 48; i += 1) {
      pairs.push({ predicted: 10 + 0.1 * sign, observed: 10 });
      sign = -sign;
    }
    for (let i = 0; i < 8; i += 1) {
      pairs.push({ predicted: 10 + 8 * sign, observed: 10 });
      sign = -sign;
    }
    const analysis = forecastFailureAnalysis(pairs);
    expect(analysis.failureMode).toBe("spiky-misses");
    expect(analysis.bigMissShare).toBeCloseTo(8 / 56, 6);
    expect(analysis.reading).toMatch(/shock|spiky|miss far/i);
  });

  it("exposes a weekday pattern when one weekday misses hardest", () => {
    const pairs: ScoredPair[] = dateGrid(56).map((date, index) => {
      const magnitude = weekdayOf(date) === 0 ? 6 : 0.5; // Sundays miss hardest
      const error = magnitude * (index % 2 === 0 ? 1 : -1);
      return { predicted: 10 + error, observed: 10, date };
    });
    const analysis = forecastFailureAnalysis(pairs);
    expect(analysis.failureMode).toBe("weekday-pattern");
    expect(analysis.dayOfWeek).not.toBeNull();
    expect(analysis.dayOfWeek!.find((bucket) => bucket.day === "Sun")?.meanAbsoluteError).toBeGreaterThan(4);
    expect(analysis.reading).toMatch(/weekday/i);
  });

  it("returns the worst-k dates sorted by absolute error", () => {
    const pairs = [
      { predicted: 10.1, observed: 10, date: "2025-01-06" },
      { predicted: 25, observed: 10, date: "2025-01-07" },
      { predicted: 9.9, observed: 10, date: "2025-01-08" },
      { predicted: -5, observed: 10, date: "2025-01-09" },
    ];
    const analysis = forecastFailureAnalysis(pairs, { worstCount: 2 });
    expect(analysis.worstDates.length).toBe(2);
    expect(Math.abs(analysis.worstDates[0]!.error)).toBeGreaterThanOrEqual(Math.abs(analysis.worstDates[1]!.error));
    expect(["2025-01-07", "2025-01-09"]).toContain(analysis.worstDates[0]!.date);
  });
});

describe("usefulness assessment", () => {
  const block = (mae: number): ValidationScore => ({ n: 30, mae, rmse: mae * 1.2, r2: 0.2 });
  const steadyBaseline = { persistence: [block(6), block(6), block(6), block(6)] };

  it("distinguishes a model that was good overall but recently degraded", () => {
    const result = usefulnessAssessment({
      modelScores: [block(4), block(4), block(5), block(8)],
      baselineScores: steadyBaseline,
    });
    expect(result.beatsOverall).toBe(true);
    expect(result.beatsRecently).toBe(false);
    expect(result.verdict).toBe("fading");
    expect(result.reading).toMatch(/next month/i);
  });

  it("endorses a model that beats every baseline overall and recently", () => {
    const result = usefulnessAssessment({
      modelScores: [block(4), block(4), block(4), block(4)],
      baselineScores: steadyBaseline,
    });
    expect(result.beatsOverall).toBe(true);
    expect(result.beatsRecently).toBe(true);
    expect(result.verdict).toBe("useful");
  });

  it("rejects a model that never beat the best baseline", () => {
    const result = usefulnessAssessment({
      modelScores: [block(9), block(9), block(9), block(9)],
      baselineScores: steadyBaseline,
    });
    expect(result.beatsOverall).toBe(false);
    expect(result.beatsRecently).toBe(false);
    expect(result.verdict).toBe("not-useful");
  });

  it("spots a model that became newly useful even though its record looks worse", () => {
    const result = usefulnessAssessment({
      modelScores: [block(8), block(8), block(4), block(4)],
      baselineScores: { persistence: [block(5), block(5), block(5.6), block(5.6)] },
    });
    expect(result.beatsOverall).toBe(false);
    expect(result.beatsRecently).toBe(true);
    expect(result.verdict).toBe("newly-useful");
  });
});

describe("retirement decision", () => {
  it("retires after N consecutive failures to beat the best baseline", () => {
    const decision = retireDecision({ mae: 6, rmse: 7 }, { mae: 5, rmse: 6 }, { consecutiveFailures: 2, requiredConsecutive: 3 });
    expect(decision.retired).toBe(true);
    expect(decision.reason).toMatch(/consecutive/i);
  });

  it("gives a first failure a warning instead of retiring", () => {
    const decision = retireDecision({ mae: 6, rmse: 7 }, { mae: 5, rmse: 6 });
    expect(decision.retired).toBe(false);
    expect(decision.reason).toMatch(/warning 1 of 3/i);
  });

  it("stays retired-false while the model still beats the baseline", () => {
    const decision = retireDecision({ mae: 4, rmse: 5 }, { mae: 5, rmse: 6 }, { consecutiveFailures: 2 });
    expect(decision.retired).toBe(false);
    expect(decision.reason).toMatch(/still beating/i);
  });
});

describe("feature contributions", () => {
  const model = {
    featureNames: ["sleep_hours", "stress_score", "exercise_minutes"],
    coefficients: [0, 3, -0.5, 1],
    featureScale: "standardized",
    trainMeans: [7, 3, 30],
    trainStds: [1, 2, 5],
  } as unknown as PredictionModel;

  it("ranks the planted dominant driver first, scaled by training z-scores", () => {
    const row = featureRow([9, 2, 40], [...model.featureNames], 42);
    const report = contributionsFor(model, row);
    expect(report.contributions[0]!.name).toBe("sleep_hours");
    expect(report.contributions[0]!.contribution).toBeCloseTo(6, 9);
    expect(report.contributions[1]!.name).toBe("exercise_minutes");
    const magnitudes = report.contributions.map((entry) => Math.abs(entry.contribution));
    for (let i = 1; i < magnitudes.length; i += 1) expect(magnitudes[i - 1]!).toBeGreaterThanOrEqual(magnitudes[i]!);
    expect(report.reading).toMatch(/[↑↓]/);
  });

  it("marks negative pulls with a down arrow", () => {
    const row = featureRow([9, 9, 30], [...model.featureNames], 20);
    const report = contributionsFor(model, row);
    const stress = report.contributions.find((entry) => entry.name === "stress_score")!;
    expect(stress.contribution).toBeLessThan(0);
    expect(report.reading).toContain("↓");
  });

  it("explains legacy raw-coefficient models in raw feature space", () => {
    const legacy = {
      ...model,
      featureScale: undefined,
    } as unknown as PredictionModel;
    const row = featureRow([9, 2, 40], [...legacy.featureNames], 42);
    const report = contributionsFor(legacy, row);

    const sleep = report.contributions.find((entry) => entry.name === "sleep_hours")!;
    const exercise = report.contributions.find((entry) => entry.name === "exercise_minutes")!;
    expect(sleep.contribution).toBeCloseTo(6, 9); // 3 × (9 - 7)
    expect(exercise.contribution).toBeCloseTo(10, 9); // 1 × (40 - 30)
    expect(report.contributions[0]!.name).toBe("exercise_minutes");
  });

  it("says so honestly when training statistics were not retained", () => {
    const bareModel = { ...model, trainMeans: undefined, trainStds: undefined } as unknown as PredictionModel;
    const report = contributionsFor(bareModel, featureRow([9, 2, 40], [...model.featureNames], 42));
    expect(report.contributions.length).toBe(0);
    expect(report.reading).toMatch(/unavailable/i);
  });
});

describe("standardized point prediction", () => {
  it("standardizes new-model features before applying coefficients", () => {
    const model = {
      publishable: true,
      featureNames: ["driver"],
      coefficients: [10, 2],
      featureScale: "standardized",
      trainMeans: [100],
      trainStds: [20],
    } as unknown as PredictionModel;

    expect(predictNext(model, [120])).toBeCloseTo(12, 10);
    expect(predictNext(model, [80])).toBeCloseTo(8, 10);
  });

  it("keeps legacy raw-feature prediction semantics for persisted models", () => {
    const legacy = {
      publishable: true,
      featureNames: ["driver"],
      coefficients: [10, 2],
      trainMeans: [100],
      trainStds: [20],
    } as unknown as PredictionModel;

    expect(predictNext(legacy, [120])).toBeCloseTo(250, 10);
  });
});

describe("integration: trainAndValidate retains the honesty extras", () => {
  const registry = createDefaultRegistry();

  it("attaches seasonalNaive, intervals, coverage and training statistics", async () => {
    const { pulse } = await createSyntheticPulse({ days: 180, seed: "honesty-integration" });
    const model = trainAndValidate(pulse.events(), {
      registry,
      targetMetricId: "study.accuracy",
      driverMetricIds: ["exercise.volume", "wellbeing.readiness"],
    });
    expect(model.baselines.seasonalNaive).toBeDefined();
    expect(model.baselines.seasonalNaive!.n).toBeGreaterThan(0);
    expect(model.intervals).toBeDefined();
    expect(model.intervals!.method).toBe("empirical-quantile");
    expect(model.coverage!.levels.length).toBe(3);
    for (const entry of model.coverage!.levels) {
      expect(entry.picp).toBeGreaterThanOrEqual(0);
      expect(entry.picp).toBeLessThanOrEqual(1);
    }
    expect(model.trainMeans!.length).toBe(model.featureNames.length);
    expect(model.trainStds!.length).toBe(model.featureNames.length);
    expect(model.featureScale).toBe("standardized");
    expect(model.featureNames.some((name) => name.endsWith("_today"))).toBe(false);
    expect(model.featureNames).toContain("exercise.volume_yesterday");
    expect(model.featureNames).toContain("wellbeing.readiness_yesterday_missing");
    expect(model.limitations.join(" ")).toMatch(/lagged by at least one local day/i);
    expect(model.limitations.join(" ")).toMatch(/missingness flag/i);
  });

  it("never exposes a same-day aggregate driver as a model feature", async () => {
    const { pulse } = await createSyntheticPulse({ days: 90, seed: "honesty-no-same-day-leak" });
    const rows = buildFeatureTable(pulse.events(), {
      registry,
      targetMetricId: "study.accuracy",
      driverMetricIds: ["exercise.volume"],
    });

    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows.slice(0, 10)) {
      expect(row.featureNames).toContain("exercise.volume_yesterday");
      expect(row.featureNames).not.toContain("exercise.volume_today");
    }
  });

  it("explains a real forecast through retained statistics", async () => {
    const { pulse } = await createSyntheticPulse({ days: 180, seed: "honesty-contributions" });
    const events = pulse.events();
    const model = trainAndValidate(events, { registry, targetMetricId: "study.accuracy" });
    const rows = buildFeatureTable(events, { registry, targetMetricId: "study.accuracy" });
    const lastRow = rows[rows.length - 1]!;
    const report = contributionsFor(model, lastRow);
    expect(report.contributions.length).toBe(model.featureNames.length);
    expect(report.reading.length).toBeGreaterThan(0);
  });
});
