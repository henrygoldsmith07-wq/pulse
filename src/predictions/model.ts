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
 *
 * And one rule makes it *honest*, which is not the same thing:
 *
 *  3. A feature may only use information that existed before the forecast was
 *     made. Walk-forward splitting alone does not guarantee this — it stops
 *     future *rows* entering training, while a feature row can still carry
 *     information from after the outcome it is predicting. Every feature is
 *     therefore built against an explicit `forecastHour` cutoff, and the
 *     boundary is structural: same-day driver values are aggregated from
 *     observations, not from a daily total, so "before the cutoff" is enforced
 *     by the data that can reach the column rather than by a comment.
 */

import type { PulseEvent } from "../events/schema.js";
import { addDays } from "../events/time.js";
import { aggregate, dailySeries, observationsFor, type DailySeries, type MetricObservation } from "../metrics/compute.js";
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
  /**
   * Local minutes-from-midnight at which this row's forecast was made.
   *
   * Recorded per row so a stored feature table can be audited after the fact —
   * a model whose cutoff is not recoverable from its own rows cannot prove it
   * respected the boundary. Optional so hand-built fixtures stay valid.
   */
  forecastMinutes?: number;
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
  /**
   * The timing boundary this model was built under. Optional so models
   * persisted before this field existed still load.
   */
  contract?: ForecastContract;
}

/**
 * The temporal contract a model was built under.
 *
 * A forecast is only meaningful relative to what was knowable when it was
 * made. This is that statement, carried on the model, so nothing downstream —
 * validation scores, the UI, a persisted copy reloaded months later — has to
 * assume it.
 */
export interface ForecastContract {
  /** Local hour-of-day at which each forecast was made (0–23). */
  forecastHour: number;
  /**
   * Whether any same-day driver observation could legally enter a feature.
   * False at hour 0, where nothing from the target day is known yet.
   */
  sameDayEligible: boolean;
  reading: string;
}

export interface PredictionOptions {
  registry: MetricRegistry;
  targetMetricId: string;
  /** Driver metrics offered as same-day and previous-day features. */
  driverMetricIds?: string[];
  /** Days of history before the first prediction is attempted. */
  minTrainDays?: number;
  /** Ridge penalty. Small but non-zero: features here are highly collinear. */
  ridge?: number;
  /** Minimum improvement over the better baseline to be publishable. */
  minImprovement?: number;
  /**
   * Local hour-of-day (0–23) at which each forecast is made.
   *
   * This is the fix for prediction leakage, and the default is the point.
   *
   * A same-day driver feature may only aggregate observations that occurred
   * *before* this hour. Previously the feature was the entire day's aggregate
   * of that driver while the target was the entire day's aggregate of the
   * outcome — so a driver event at 22:00 was used to "predict" a target that
   * had itself been produced by events up to 23:59. That is not a forecast; it
   * is a correlation computed with part of the answer in hand. Worse, the
   * walk-forward validation scored the model on those same leaky rows, so the
   * reported out-of-sample R² and MAE were inflated by exactly the future
   * information being smuggled in. The comment in this file already claimed
   * same-day drivers were "known before the outcome"; nothing in the code ever
   * checked it, so the claim rested on a hope about metric semantics.
   *
   * Default 0 — local midnight — is deliberately the strictest setting: at
   * midnight nothing from the target day has happened yet, so no same-day
   * driver can be observed and the `_today` features collapse to a constant.
   * A constant feature earns no influence, so the model quietly stops leaning
   * on it. Raising the hour is the caller explicitly claiming "by this time of
   * day the driver is already recorded", and that claim becomes auditable
   * because it is stored on the model.
   */
  forecastHour?: number;
}

/**
 * Validates the forecast cutoff and converts it to local minutes.
 *
 * Rejects rather than coerces: an impossible cutoff is a caller bug that would
 * otherwise produce a quietly wrong model, and a forecast whose timing is
 * ambiguous cannot claim to be honest evidence.
 */
export function resolveForecastMinutes(forecastHour: number | undefined): number {
  const hour = forecastHour ?? 0;
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new Error(`forecastHour must be a whole local hour between 0 and 23, received ${String(forecastHour)}`);
  }
  return hour * 60;
}

/**
 * Aggregates a driver's same-day value using only what had happened by the
 * cutoff.
 *
 * Returns null when nothing qualified, which is not the same as zero: "the day
 * had not started" must not be recorded as "the driver was zero", or the model
 * learns a relationship out of an absence that is really a timing boundary.
 * Callers substitute the zero sentinel, and because the column is then
 * constant across every row it carries no influence anyway.
 */
function aggregateBeforeCutoff(
  observations: readonly MetricObservation[],
  definition: MetricDefinition,
  date: string,
  cutoffMinutes: number,
): number | null {
  const values: number[] = [];
  for (const observation of observations) {
    // Strictly before, not at-or-before: an observation landing exactly on the
    // cutoff has no defensible ordering relative to the outcome, and the whole
    // purpose of this boundary is to leave no room for argument.
    if (observation.localDate === date && observation.localMinutes < cutoffMinutes) {
      values.push(observation.value);
    }
  }
  return values.length === 0 ? null : aggregate(values, definition.aggregation);
}

export function describeForecastContract(forecastHour: number | undefined): ForecastContract {
  const hour = forecastHour ?? 0;
  const sameDayEligible = hour > 0;
  return {
    forecastHour: hour,
    sameDayEligible,
    reading: sameDayEligible
      ? `Forecasts are made at ${String(hour).padStart(2, "0")}:00 local, so a driver metric counts as a same-day signal only for events already recorded by that time.`
      : "Forecasts are made at local midnight, so no event from the target day itself can act as a predictor — only complete earlier days are used.",
  };
}

export function buildFeatureTable(events: readonly PulseEvent[], options: PredictionOptions): FeatureRow[] {
  const target = options.registry.require(options.targetMetricId);
  const targetSeries = dailySeries(events, target, { fillGaps: true });

  // The cutoff is resolved (and rejected if impossible) before any row is
  // built, so an invalid boundary cannot produce a half-honest table.
  const cutoffMinutes = resolveForecastMinutes(options.forecastHour);

  // Drivers keep their observations rather than only a daily series: the
  // boundary is *inside* a day, so a pre-aggregated daily value can no longer
  // express it. Both forms are built once, outside the day loop — rebuilding a
  // series per day would re-scan every event for every row.
  const drivers = (options.driverMetricIds ?? [])
    .map((id) => options.registry.get(id))
    .filter((definition): definition is MetricDefinition => Boolean(definition))
    .map((definition) => ({
      definition,
      observations: observationsFor(events, definition),
      series: dailySeries(events, definition, { fillGaps: true }),
    }));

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

    // Features come strictly from *earlier* days, plus same-day driver values
    // that had already occurred by the forecast cutoff.
    const previous = history.length ? history[history.length - 1]! : null;
    const trailing = history.slice(-14);

    if (Number.isFinite(value)) history.push(value);
    if (previous === null || trailing.length < 5) continue;

    const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
    const featureNames = ["previous_value", "trailing_median", "trailing_sd", "is_weekend"];
    const features = [previous, median(trailing), stdDev(trailing) || 0, dow === 0 || dow === 6 ? 1 : 0];

    for (const driver of drivers) {
      // Yesterday is a complete day by construction, so it is always safe.
      // Today is filtered to the cutoff, which at the default hour of 0 can
      // never contain anything.
      const sameDay = aggregateBeforeCutoff(driver.observations, driver.definition, date, cutoffMinutes);
      const priorDay = valueAt(driver.series, addDays(date, -1));
      featureNames.push(`${driver.definition.id}_today`, `${driver.definition.id}_yesterday`);
      features.push(sameDay ?? 0, priorDay ?? 0);
    }

    if (!Number.isFinite(value)) continue;
    rows.push({ date, target: value, features, featureNames, forecastMinutes: cutoffMinutes });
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
  const contract = describeForecastContract(options.forecastHour);

  if (rows.length < minTrain + 15) {
    return unpublishable(
      options.targetMetricId,
      featureNames,
      `Only ${rows.length} usable days; at least ${minTrain + 15} are needed before a model can be validated.`,
      ["Personal prediction needs months of consistent logging, not weeks."],
      contract,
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

    const design = train.map((row) => [1, ...row.features]);
    const targets = train.map((row) => row.target);
    const coefficients = solveRidge(design, targets, ridge);

    let prediction = coefficients[0] ?? 0;
    for (let j = 0; j < test.features.length; j += 1) prediction += (coefficients[j + 1] ?? 0) * test.features[j]!;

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
  // the reported scores come from the walk-forward run above.
  const fullDesign = rows.map((row) => [1, ...row.features]);
  const coefficients = solveRidge(fullDesign, rows.map((row) => row.target), ridge);

  // Feature statistics retained so per-forecast contributions (see
  // evaluation.ts contributionsFor) can standardise against training scales.
  const trainMeans = featureNames.map((_, j) => mean(rows.map((row) => row.features[j] ?? NaN)));
  const trainStds = featureNames.map((_, j) => stdDev(rows.map((row) => row.features[j] ?? NaN)));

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
    contract,
    ...(intervals && coverage ? { intervals, coverage } : {}),
  };
}

function unpublishable(
  targetMetricId: string,
  featureNames: string[],
  verdict: string,
  limitations: string[],
  contract?: ForecastContract,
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
    ...(contract ? { contract } : {}),
  };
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
  let prediction = model.coefficients[0] ?? 0;
  for (let i = 0; i < latestFeatures.length; i += 1) {
    prediction += (model.coefficients[i + 1] ?? 0) * latestFeatures[i]!;
  }
  return prediction;
}
