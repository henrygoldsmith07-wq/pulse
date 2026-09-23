/**
 * Prediction models.
 *
 * Last in the build order, and deliberately the most constrained part of
 * Pulse. A personal dataset is small, non-stationary and self-selected — the
 * conditions under which prediction models are most likely to look impressive
 * in-sample and be worthless out of it.
 *
 * Two rules make this safe to ship:
 *
 *  1. Validation is walk-forward only. The model is never scored on data that
 *     existed before it was fitted, because a shuffled split on a time series
 *     leaks the future into the training set and inflates every number.
 *  2. A model that does not beat the naive baselines by a clear margin is
 *     marked unpublishable and the UI shows nothing. "Slightly better than
 *     guessing yesterday's value" is not a prediction worth acting on.
 */

import type { PulseEvent } from "../events/schema.js";
import { addDays } from "../events/time.js";
import { dailySeries, type DailySeries } from "../metrics/compute.js";
import type { MetricDefinition, MetricRegistry } from "../metrics/registry.js";
import { solveLeastSquares } from "../statistics/correlation.js";
import { mean, median, stdDev } from "../statistics/descriptive.js";
import { intervalCoverage, predictionIntervals } from "./evaluation.js";
import type { CoverageReport, PredictionIntervalSet } from "./evaluation.js";

export interface FeatureRow {
  date: string;
  target: number;
  features: number[];
  featureNames: string[];
}

export interface ValidationScore {
  n: number;
  mae: number;
  rmse: number;
  /** Share of variance explained, out of sample. Can be negative. */
  r2: number;
}

export interface PredictionModel {
  targetMetricId: string;
  featureNames: string[];
  coefficients: number[];
  /**
   * Coefficient feature space. Absent means legacy raw-feature coefficients;
   * new models are fitted in standardized feature space.
   */
  featureScale?: "raw" | "standardized";
  trainedOn: number;
  validation: ValidationScore;
  baselines: {
    /** Predict the previous observed value. */
    persistence: ValidationScore;
    /** Predict the trailing median. */
    rollingMedian: ValidationScore;
    /**
     * Predict the same weekday one week earlier. Optional so previously
     * persisted models (and any consumer constructing this shape) stay valid.
     */
    seasonalNaive?: ValidationScore;
  };
  /** True only when the model clearly beats all three baselines on enough data. */
  publishable: boolean;
  /** Why it is or is not publishable, in the user's language. */
  verdict: string;
  limitations: string[];
  /** Training-feature means, retained to explain individual forecasts. Optional. */
  trainMeans?: number[];
  trainStds?: number[];
  /** Empirical residual intervals from the walk-forward run. Optional. */
  intervals?: PredictionIntervalSet;
  /** How often walk-forward observations fell inside those intervals. Optional. */
  coverage?: CoverageReport;
}

export interface PredictionOptions {
  registry: MetricRegistry;
  targetMetricId: string;
  /**
   * Driver metrics offered as previous-day features.
   *
   * Same-day aggregates are deliberately excluded: without event-level
   * availability guarantees, a value recorded later in the day can leak the
   * future into an earlier target and make walk-forward validation look better
   * than a real forecast.
   */
  driverMetricIds?: string[];
  /** Days of history before the first prediction is attempted. */
  minTrainDays?: number;
  /** Ridge penalty. Small but non-zero: features here are highly collinear. */
  ridge?: number;
  /** Minimum improvement over the better baseline to be publishable. */
  minImprovement?: number;
}

export function buildFeatureTable(events: readonly PulseEvent[], options: PredictionOptions): FeatureRow[] {
  const target = options.registry.require(options.targetMetricId);
  const targetSeries = dailySeries(events, target, { fillGaps: true });

  const drivers = (options.driverMetricIds ?? [])
    .map((id) => options.registry.get(id))
    .filter((definition): definition is MetricDefinition => Boolean(definition))
    .map((definition) => ({ definition, series: dailySeries(events, definition, { fillGaps: true }) }));

  const valueAt = (series: DailySeries, date: string): number | null => {
    const index = series.dates.indexOf(date);
    if (index < 0) return null;
    const value = series.values[index]!;
    return Number.isFinite(value) ? value : null;
  };

  const rows: FeatureRow[] = [];
  const history: number[] = [];

  for (let i = 0; i < targetSeries.dates.length; i += 1) {
    const date = targetSeries.dates[i]!;
    const value = targetSeries.values[i]!;

    // Features are computed strictly from earlier local-calendar days. Daily
    // aggregates do not prove when during the day they became available, so a
    // same-day driver is never admitted by default.
    const previous = history.length ? history[history.length - 1]! : null;
    const trailing = history.slice(-14);

    if (Number.isFinite(value)) history.push(value);
    if (previous === null || trailing.length < 5) continue;

    const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
    const featureNames = ["previous_value", "trailing_median", "trailing_sd", "is_weekend"];
    const features = [previous, median(trailing), stdDev(trailing) || 0, dow === 0 || dow === 6 ? 1 : 0];

    for (const driver of drivers) {
      const priorDay = valueAt(driver.series, addDays(date, -1));
      featureNames.push(`${driver.definition.id}_yesterday`);
      features.push(priorDay ?? 0);

      // For continuous/averaged metrics, no observation is not a real zero.
      // Keep the imputed numeric column but pair it with an explicit flag so
      // the model can distinguish "missing" from "measured zero".
      const zeroIsSemantic =
        driver.definition.aggregation === "sum" || driver.definition.aggregation === "count";
      if (!zeroIsSemantic) {
        featureNames.push(`${driver.definition.id}_yesterday_missing`);
        features.push(priorDay === null ? 1 : 0);
      }
    }

    if (!Number.isFinite(value)) continue;
    rows.push({ date, target: value, features, featureNames });
  }

  return rows;
}

/**
 * Walk-forward validation: fit on everything up to day t, predict day t+1,
 * repeat. Slow relative to a single fit, and the only version worth trusting.
 */
export function trainAndValidate(events: readonly PulseEvent[], options: PredictionOptions): PredictionModel {
  const rows = buildFeatureTable(events, options);
  const minTrain = options.minTrainDays ?? 30;
  const ridge = options.ridge ?? 1e-3;
  const minImprovement = options.minImprovement ?? 0.05;

  const featureNames = rows[0]?.featureNames ?? [];
  const limitations: string[] = [];
  if ((options.driverMetricIds?.length ?? 0) > 0) {
    limitations.push(
      "Driver metrics are lagged by at least one local day so validation cannot use same-day values that may have been recorded after the target.",
      "Missing continuous driver days are imputed as zero only alongside an explicit missingness flag; they are never silently treated as measured zero.",
    );
  }

  if (rows.length < minTrain + 15) {
    return unpublishable(
      options.targetMetricId,
      featureNames,
      `Only ${rows.length} usable days; at least ${minTrain + 15} are needed before a model can be validated.`,
      ["Personal prediction needs months of consistent logging, not weeks."],
    );
  }

  const predictions: number[] = [];
  const actuals: number[] = [];
  const persistencePredictions: number[] = [];
  const medianPredictions: number[] = [];
  const seasonalPredictions: number[] = [];
  const seasonalActuals: number[] = [];
  const targetByDate = new Map(rows.map((row) => [row.date, row.target]));

  for (let split = minTrain; split < rows.length; split += 1) {
    const train = rows.slice(0, split);
    const test = rows[split]!;

    const scaling = featureScaling(train, featureNames.length);
    const design = train.map((row) => [1, ...standardize(row.features, scaling.means, scaling.stds)]);
    const targets = train.map((row) => row.target);
    const coefficients = solveRidge(design, targets, ridge);
    const testFeatures = standardize(test.features, scaling.means, scaling.stds);

    let prediction = coefficients[0] ?? 0;
    for (let j = 0; j < testFeatures.length; j += 1) {
      prediction += (coefficients[j + 1] ?? 0) * testFeatures[j]!;
    }

    predictions.push(prediction);
    actuals.push(test.target);
    // previous_value and trailing_median are features 0 and 1 by construction.
    persistencePredictions.push(test.features[0]!);
    medianPredictions.push(test.features[1]!);
    // Seasonal-naive is scored only when last week's same weekday exists;
    // its n can therefore fall short of the other scores by design.
    const lagWeekValue = targetByDate.get(addDays(test.date, -7));
    if (lagWeekValue !== undefined) {
      seasonalPredictions.push(lagWeekValue);
      seasonalActuals.push(test.target);
    }
  }

  const validation = score(predictions, actuals);
  const persistence = score(persistencePredictions, actuals);
  const rollingMedian = score(medianPredictions, actuals);
  const seasonalNaive = score(seasonalPredictions, seasonalActuals);

  // Beating the best baseline implies beating all three; a NaN seasonal-naive
  // (no complete weeks) simply drops out of the comparison.
  const baselineMaes = [persistence.mae, rollingMedian.mae, seasonalNaive.mae].filter(Number.isFinite);
  const bestBaseline = Math.min(...baselineMaes);
  const improvement = bestBaseline > 0 ? (bestBaseline - validation.mae) / bestBaseline : 0;

  const publishable = validation.n >= 25 && validation.r2 > 0 && improvement >= minImprovement;

  if (validation.r2 <= 0) limitations.push("The model explains none of the out-of-sample variance.");
  if (improvement < minImprovement) {
    limitations.push(
      `It beats the strongest of the three simple baselines by ${(improvement * 100).toFixed(1)}%, which is below the ${(minImprovement * 100).toFixed(0)}% bar for showing a prediction at all.`,
    );
  }
  limitations.push("Predictions describe patterns in your past behaviour and will degrade whenever your routine changes.");

  // Final coefficients are fitted on everything, for inspection only —
  // the reported scores come from the walk-forward run above. Standardising
  // makes the ridge penalty and explanation coefficients independent of the
  // original feature unit (minutes vs kilograms vs ratios).
  const fullScaling = featureScaling(rows, featureNames.length);
  const fullDesign = rows.map((row) => [
    1,
    ...standardize(row.features, fullScaling.means, fullScaling.stds),
  ]);
  const coefficients = solveRidge(fullDesign, rows.map((row) => row.target), ridge);
  const trainMeans = fullScaling.means;
  const trainStds = fullScaling.stds;

  // Intervals and coverage come straight from the retained walk-forward
  // residuals — in-sample residuals would flatter every band.
  let intervals: PredictionIntervalSet | undefined;
  let coverage: CoverageReport | undefined;
  if (predictions.length >= 20) {
    intervals = predictionIntervals(predictions.map((value, i) => value - actuals[i]!));
    coverage = intervalCoverage(
      predictions.map((value, i) => ({ predicted: value, observed: actuals[i]! })),
      (predicted, level) => intervals!.bounds(predicted, level),
    );
  }

  return {
    targetMetricId: options.targetMetricId,
    featureNames,
    coefficients,
    featureScale: "standardized",
    trainedOn: rows.length,
    validation,
    baselines: { persistence, rollingMedian, seasonalNaive },
    publishable,
    verdict: publishable
      ? `Validated on ${validation.n} out-of-sample days, beating all three simple baselines by ${(improvement * 100).toFixed(1)}% on average error.`
      : `Not shown: this model does not predict your ${options.targetMetricId} better than a simple rule of thumb.`,
    limitations,
    trainMeans,
    trainStds,
    ...(intervals && coverage ? { intervals, coverage } : {}),
  };
}

function unpublishable(
  targetMetricId: string,
  featureNames: string[],
  verdict: string,
  limitations: string[],
): PredictionModel {
  const empty: ValidationScore = { n: 0, mae: NaN, rmse: NaN, r2: NaN };
  return {
    targetMetricId,
    featureNames,
    coefficients: [],
    trainedOn: 0,
    validation: empty,
    baselines: { persistence: empty, rollingMedian: empty, seasonalNaive: empty },
    publishable: false,
    verdict,
    limitations,
  };
}

function featureScaling(
  rows: readonly FeatureRow[],
  width: number,
): { means: number[]; stds: number[] } {
  const means = Array.from({ length: width }, (_, index) =>
    mean(rows.map((row) => row.features[index] ?? 0)),
  );
  const stds = Array.from({ length: width }, (_, index) =>
    stdDev(rows.map((row) => row.features[index] ?? 0)),
  );
  return { means, stds };
}

function standardize(features: readonly number[], means: readonly number[], stds: readonly number[]): number[] {
  return features.map((value, index) => {
    const std = stds[index] ?? 0;
    return std > 1e-12 ? (value - (means[index] ?? 0)) / std : 0;
  });
}

function solveRidge(design: readonly (readonly number[])[], targets: readonly number[], ridge: number): number[] {
  // solveLeastSquares already applies a small ridge to the non-intercept
  // diagonal; scale the design's later columns when a stronger penalty is
  // wanted rather than duplicating the solver.
  if (ridge <= 1e-8) return solveLeastSquares(design, targets);
  const augmentedDesign = [...design.map((row) => [...row])];
  const augmentedTargets = [...targets];
  const width = design[0]?.length ?? 0;
  const penalty = Math.sqrt(ridge);
  for (let j = 1; j < width; j += 1) {
    const row = new Array<number>(width).fill(0);
    row[j] = penalty;
    augmentedDesign.push(row);
    augmentedTargets.push(0);
  }
  return solveLeastSquares(augmentedDesign, augmentedTargets);
}

export function score(predictions: readonly number[], actuals: readonly number[]): ValidationScore {
  const n = predictions.length;
  if (n === 0) return { n: 0, mae: NaN, rmse: NaN, r2: NaN };

  let absoluteError = 0;
  let squaredError = 0;
  for (let i = 0; i < n; i += 1) {
    const error = predictions[i]! - actuals[i]!;
    absoluteError += Math.abs(error);
    squaredError += error * error;
  }
  const actualMean = mean(actuals);
  const totalSquares = actuals.reduce((acc, value) => acc + (value - actualMean) ** 2, 0);

  return {
    n,
    mae: absoluteError / n,
    rmse: Math.sqrt(squaredError / n),
    r2: totalSquares > 0 ? 1 - squaredError / totalSquares : NaN,
  };
}

/** Point prediction for the next day, only when the model earned the right to make one. */
export function predictNext(model: PredictionModel, latestFeatures: readonly number[]): number | null {
  if (!model.publishable || model.coefficients.length === 0) return null;
  const features =
    model.featureScale === "standardized" && model.trainMeans && model.trainStds
      ? standardize(latestFeatures, model.trainMeans, model.trainStds)
      : [...latestFeatures];

  let prediction = model.coefficients[0] ?? 0;
  for (let i = 0; i < features.length; i += 1) {
    prediction += (model.coefficients[i + 1] ?? 0) * features[i]!;
  }
  return prediction;
}
