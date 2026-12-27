/**
 * Prediction honesty toolkit.
 *
 * The walk-forward gate in model.ts decides whether a model may be shown at
 * all. This module answers every question that gate cannot: is the model
 * *calibrated* (does a "70%" mean 70%), how wide are its honest error bands,
 * is it quietly getting worse, has the world stopped obeying it, and — the
 * question users actually care about — is it still better than a rule of
 * thumb *this month*, not merely over the whole history.
 *
 * Everything here is pure and deterministic. Each function takes the numbers
 * it judges rather than re-fitting anything, so callers (and tests) can
 * compose them against known ground truth. Where a judgement call exists —
 * a calibration band, a drift ratio — it is a named constant with the
 * reasoning written next to it.
 */

import type { FeatureRow, PredictionModel, ValidationScore } from "./model.js";
import { addDays } from "../events/time.js";
import { solveLeastSquares } from "../statistics/correlation.js";
import { mean, quantile, stdDev } from "../statistics/descriptive.js";

/** One predicted-versus-observed pair, optionally carrying its date. */
export interface ScoredPair {
  predicted: number;
  observed: number;
  date?: string;
}

// --- 1. seasonal-naive baseline ------------------------------------------------

/**
 * Predict each day from the same weekday one week earlier.
 *
 * Persistence (yesterday's value) is the baseline everyone remembers, but
 * human routines are weekly: sleep, study and exercise track the day of the
 * week harder than they track yesterday. A model that cannot beat this lag-7
 * echo has learned nothing a calendar did not already know.
 *
 * Scoring is walk-forward by construction — the prediction for day t uses
 * only the value at t−7 — and any day whose lag-7 value is missing is never
 * scored, so the score's `n` can be smaller than other baselines'.
 */
export function seasonalNaiveBaseline(dailySeries: readonly { date: string; value: number }[]): ValidationScore {
  const byDate = new Map<string, number>();
  for (const point of dailySeries) {
    if (Number.isFinite(point.value)) byDate.set(point.date, point.value);
  }

  const predictions: number[] = [];
  const actuals: number[] = [];
  for (const point of dailySeries) {
    const lag = byDate.get(addDays(point.date, -7));
    // A gap anywhere in the week breaks the chain; scoring an invented zero
    // would flatter or damn the baseline for data that does not exist.
    if (lag === undefined || !Number.isFinite(point.value)) continue;
    predictions.push(lag);
    actuals.push(point.value);
  }

  let absoluteError = 0;
  let squaredError = 0;
  const n = predictions.length;
  if (n === 0) return { n: 0, mae: NaN, rmse: NaN, r2: NaN };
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

// --- 2. calibration ------------------------------------------------------------

export interface CalibrationBin {
  meanPredicted: number;
  meanObserved: number;
  n: number;
  mae: number;
}

export interface CalibrationAssessment {
  bins: CalibrationBin[];
  /** Mean error (predicted − observed). Positive = systematically high. */
  bias: number;
  /** Slope of observed regressed on predicted; 1 is perfect. */
  slope: number;
  wellCalibrated: boolean;
  reading: string;
}

/** Slope within [1 − tolerance, 1 + tolerance] counts as calibrated. */
const SLOPE_TOLERANCE = 0.25;
/** |bias| below this fraction of the outcome's SD is practically negligible. */
const BIAS_SD_FRACTION = 0.1;

/**
 * Decile-binned calibration of predicted against observed.
 *
 * A small MAE says the model is accurate on average; calibration says whether
 * it is trustworthy at each level — a model that predicts 90 and delivers 60
 * twice as often as it should will still post a decent MAE while being useless
 * for planning a heavy day. Slope uses least squares of observed~predicted so
 * shrinkage (slope < 1, predictions too timid) and inflation (slope > 1) are
 * distinguished from plain offset bias.
 */
export function calibrationAssessment(
  pairs: readonly ScoredPair[],
  opts: { minBinN?: number } = {},
): CalibrationAssessment {
  const minBinN = opts.minBinN ?? 3;
  const predicted = pairs.map((pair) => pair.predicted);
  const observed = pairs.map((pair) => pair.observed);
  const bias = pairs.length ? mean(predicted.map((p, i) => p - observed[i]!)) : NaN;

  // Equal-count deciles of the predicted distribution: binning by fixed value
  // ranges leaves empty tails on skewed predictors, which is most of them.
  const sortedByPredicted = [...pairs].sort((a, b) => a.predicted - b.predicted);
  const bins: CalibrationBin[] = [];
  for (let d = 0; d < 10; d += 1) {
    const start = Math.floor((d * sortedByPredicted.length) / 10);
    const end = Math.floor(((d + 1) * sortedByPredicted.length) / 10);
    const slice = sortedByPredicted.slice(start, end);
    // A bin of two points would report a mean that is mostly noise, and the
    // calibration curve reads smoother than the evidence warrants.
    if (slice.length < minBinN) continue;
    bins.push({
      meanPredicted: mean(slice.map((pair) => pair.predicted)),
      meanObserved: mean(slice.map((pair) => pair.observed)),
      n: slice.length,
      mae: mean(slice.map((pair) => Math.abs(pair.predicted - pair.observed))),
    });
  }

  let slope = NaN;
  if (pairs.length >= 3 && stdDev(predicted) > 0) {
    const design = pairs.map((pair) => [1, pair.predicted]);
    slope = solveLeastSquares(design, [...observed])[1] ?? NaN;
  }

  const outcomeSd = stdDev(observed);
  const slopeOk = Number.isFinite(slope) && Math.abs(slope - 1) <= SLOPE_TOLERANCE;
  const biasOk = Number.isFinite(bias) && Number.isFinite(outcomeSd) && Math.abs(bias) <= BIAS_SD_FRACTION * outcomeSd;
  const wellCalibrated = slopeOk && biasOk;

  let reading: string;
  if (!Number.isFinite(slope)) {
    reading = "Not enough variation in the predictions to judge calibration.";
  } else if (!slopeOk && !biasOk) {
    reading = `Predictions are miscalibrated: the response slope is ${slope.toFixed(2)} (1 is ideal) and errors average ${bias >= 0 ? "+" : ""}${bias.toFixed(2)}.`;
  } else if (!slopeOk) {
    reading =
      slope < 1
        ? `Predictions are too timid — reality moves more than the forecast does (slope ${slope.toFixed(2)}).`
        : `Predictions overshoot: reality moves less than the forecast claims (slope ${slope.toFixed(2)}).`;
  } else if (!biasOk) {
    reading = `Predictions run consistently ${bias >= 0 ? "high" : "low"} by ${Math.abs(bias).toFixed(2)} on average.`;
  } else {
    reading = "Predictions are calibrated: across the range, what is promised is close to what arrives.";
  }

  return { bins, bias, slope, wellCalibrated, reading };
}

// --- 3. prediction intervals ---------------------------------------------------

export interface IntervalAtLevel {
  level: number;
  low: number;
  high: number;
}

export interface PredictionIntervalSet {
  /**
   * "empirical-quantile": bounds come from residual quantiles, not a normal
   * assumption, so a skewed error distribution shows up as asymmetric bands
   * instead of being averaged away.
   */
  method: "empirical-quantile";
  intervals: Array<{ level: number; lower: number; upper: number }>;
  bounds(prediction: number, level: number): { low: number; high: number };
}

/**
 * Empirical prediction intervals from validation residuals.
 *
 * Quantile intervals are preferred over mean ± z·σ because forecast errors on
 * behavioural data lean one way (you skip days; you rarely overshoot your own
 * log), and a symmetric Gaussian band hides exactly the tail that ruins plans.
 */
export function predictionIntervals(residuals: readonly number[], levels: readonly number[] = [0.5, 0.8, 0.95]): PredictionIntervalSet {
  const intervals = levels.map((level) => {
    const alpha = (1 - level) / 2;
    return { level, lower: quantile(residuals, alpha), upper: quantile(residuals, 1 - alpha) };
  });
  return {
    method: "empirical-quantile",
    intervals,
    bounds(prediction: number, level: number): { low: number; high: number } {
      const match = intervals.find((entry) => entry.level === level) ?? intervals[intervals.length - 1];
      return { low: prediction + (match?.lower ?? 0), high: prediction + (match?.upper ?? 0) };
    },
  };
}

export interface CoverageReport {
  levels: Array<{ level: number; picp: number; averageWidth: number }>;
  note: string;
}

/**
 * PICP — how often the observed value actually fell inside each interval.
 *
 * Only coverage measured on walk-forward residuals counts. Coverage computed
 * in-sample is circular: the model has already seen those outcomes, so the
 * bands look tighter and better than they are. This function trusts the caller
 * to feed honest pairs and says so rather than verifying it.
 */
export function intervalCoverage(
  pairs: readonly ScoredPair[],
  intervalFor: (prediction: number, level: number) => { low: number; high: number },
  levels: readonly number[] = [0.5, 0.8, 0.95],
): CoverageReport {
  const evaluated = levels.map((level) => {
    let covered = 0;
    let widthTotal = 0;
    for (const pair of pairs) {
      const bounds = intervalFor(pair.predicted, level);
      if (pair.observed >= bounds.low && pair.observed <= bounds.high) covered += 1;
      widthTotal += bounds.high - bounds.low;
    }
    return { level, picp: pairs.length ? covered / pairs.length : NaN, averageWidth: pairs.length ? widthTotal / pairs.length : NaN };
  });
  return {
    levels: evaluated,
    note: "Coverage is only meaningful when the residuals behind the intervals came from out-of-sample (walk-forward) predictions.",
  };
}

// --- 4. drift ------------------------------------------------------------------

export interface DriftStatus {
  /**
   * late-half MAE ÷ early-half MAE. 1 is stationary; above 1 is worsening.
   * Infinity when the early half had zero error and the late half did not;
   * 1 when both halves were error-free.
   */
  ratio: number;
  /** Same ratio over the last k days versus the k before them. */
  trailingRatio: number;
  drifted: boolean;
  reading: string;
}

/** A halving-window or trailing-window MAE growth past this ratio flags drift. */
const DRIFT_RATIO_FLAG = 1.25;

/**
 * Two independent degradation monitors, because each catches what the other
 * misses: the halves ratio sees slow rot spread over months, the trailing
 * window sees a sharp recent slide that the halves average away. Either one
 * crossing the flag is enough to warn — missing a real decline costs the user
 * trust in every future forecast, a false alarm costs one glance.
 */
export function driftStatus(
  errorsChronological: readonly number[],
  opts: { flagRatio?: number; trailingWindow?: number } = {},
): DriftStatus {
  const flagRatio = opts.flagRatio ?? DRIFT_RATIO_FLAG;
  const n = errorsChronological.length;
  if (n < 14) {
    return { ratio: NaN, trailingRatio: NaN, drifted: false, reading: "Too few validated forecasts yet to judge whether the model is drifting." };
  }

  const maeOf = (values: readonly number[]): number => values.reduce((acc, v) => acc + Math.abs(v), 0) / Math.max(1, values.length);
  // A zero-error window has no finite ratio: later errors against a perfect
  // window are an unbounded worsening (Infinity), and zero against zero is
  // unchanged (1). Returning NaN here made the reading print "NaN×" whenever
  // the other monitor flagged drift, and called a perfect-then-wrong model
  // "steady".
  const ratioOf = (later: number, earlier: number): number => {
    if (earlier > 0) return later / earlier;
    return later > 0 ? Infinity : 1;
  };

  const half = Math.floor(n / 2);
  const early = maeOf(errorsChronological.slice(0, half));
  const late = maeOf(errorsChronological.slice(half));
  const ratio = ratioOf(late, early);

  const k = opts.trailingWindow ?? Math.min(Math.max(7, Math.floor(n / 4)), Math.floor(half));
  const priorK = maeOf(errorsChronological.slice(Math.max(0, n - 2 * k), n - k));
  const lastK = maeOf(errorsChronological.slice(n - k));
  const trailingRatio = ratioOf(lastK, priorK);

  const drifted = ratio >= flagRatio || trailingRatio >= flagRatio;

  const worstRatio = Math.max(ratio, trailingRatio);
  const reading = drifted
    ? Number.isFinite(worstRatio)
      ? `The model is getting worse on recent days — recent errors run ${worstRatio.toFixed(2)}× the earlier rate. Trust its forecasts less until this settles.`
      : "The model is getting worse on recent days — the earlier comparison window had zero error and the recent window does not. Trust its forecasts less until this settles."
    : "Forecast errors have stayed steady over time; no sign yet that the pattern the model learned is wearing out.";

  return { ratio, trailingRatio, drifted, reading };
}

// --- 5. concept drift ----------------------------------------------------------

export interface ConceptDriftShift {
  name: string;
  rBefore: number;
  rAfter: number;
  delta: number;
}

export interface ConceptDriftReport {
  shifts: ConceptDriftShift[];
  topMover: string | null;
  drifted: boolean;
  verdict: string;
}

/** A before/after correlation change at least this large is treated as a move. */
const CONCEPT_DRIFT_THRESHOLD = 0.4;
/** Fewer usable rows than this on either side of the split and Δr is noise. */
const MIN_ROWS_PER_SIDE = 20;

function safeCorrelation(xs: readonly number[], ys: readonly number[]): number {
  const sx = stdDev(xs);
  const sy = stdDev(ys);
  if (!Number.isFinite(sx) || !Number.isFinite(sy) || sx === 0 || sy === 0) return NaN;
  const mx = mean(xs);
  const my = mean(ys);
  let covariance = 0;
  for (let i = 0; i < xs.length; i += 1) covariance += (xs[i]! - mx) * (ys[i]! - my);
  return Math.max(-1, Math.min(1, covariance / (xs.length - 1) / (sx * sy)));
}

/**
 * Has the relationship the model learned actually moved?
 *
 * Coefficients measure an average over training history; they go stale
 * silently. Comparing each feature's correlation with the target before and
 * after a midpoint exposes the specific driver whose meaning changed ("sleep
 * used to predict recovery positively; since the injury it predicts nothing"),
 * which a global MAE figure cannot name.
 */
export function conceptDriftCheck(featureRows: readonly FeatureRow[], midpointIndex?: number): ConceptDriftReport {
  const midpoint = midpointIndex ?? Math.floor(featureRows.length / 2);
  const before = featureRows.slice(0, midpoint);
  const after = featureRows.slice(midpoint);
  const names = featureRows[0]?.featureNames ?? [];

  if (before.length < MIN_ROWS_PER_SIDE || after.length < MIN_ROWS_PER_SIDE) {
    return { shifts: [], topMover: null, drifted: false, verdict: "Not enough history on both sides of the midpoint to test whether relationships moved." };
  }

  const shifts: ConceptDriftShift[] = [];
  for (let j = 0; j < names.length; j += 1) {
    // Filter x and y TOGETHER: dropping one side's non-finite values
    // independently would silently desync the paired observations.
    const pairedBefore = before.map((row) => ({ x: row.features[j]!, y: row.target })).filter((pair) => Number.isFinite(pair.x) && Number.isFinite(pair.y));
    const pairedAfter = after.map((row) => ({ x: row.features[j]!, y: row.target })).filter((pair) => Number.isFinite(pair.x) && Number.isFinite(pair.y));
    const rBefore = safeCorrelation(pairedBefore.map((pair) => pair.x), pairedBefore.map((pair) => pair.y));
    const rAfter = safeCorrelation(pairedAfter.map((pair) => pair.x), pairedAfter.map((pair) => pair.y));
    // Constant features carry no relationship on that side — skipping them
    // reports "unknown", never a fake Δr built from zeros.
    if (!Number.isFinite(rBefore) || !Number.isFinite(rAfter)) continue;
    shifts.push({ name: names[j]!, rBefore, rAfter, delta: rAfter - rBefore });
  }

  shifts.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
  const top = shifts[0];
  const drifted = Boolean(top && Math.abs(top.delta) >= CONCEPT_DRIFT_THRESHOLD);
  const verdict = drifted && top
    ? `The relationship the model learned has moved: ${top.name} stopped tracking the target the way it did (${top.rBefore.toFixed(2)} before, ${top.rAfter.toFixed(2)} after). Re-fit before trusting its advice.`
    : "Every feature's relationship with the target has held steady across the period; no sign the model's mental map went stale.";

  return { shifts, topMover: top?.name ?? null, drifted, verdict };
}

// --- 6. failure analysis ---------------------------------------------------------

export interface FailureProfile {
  /** Mean error (predicted − observed). Negative = systematically under-predicting. */
  meanError: number;
  bigMissShare: number;
  worstDates: Array<{ date: string; error: number }>;
  dayOfWeek: Array<{ day: string; n: number; meanError: number; meanAbsoluteError: number }> | null;
  failureMode: "biased-high" | "biased-low" | "spiky-misses" | "weekday-pattern" | "mixed";
  reading: string;
}

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/**
 * Why is the model wrong?
 *
 * An aggregate MAE treats all mistakes as one budget. But a model that is
 * reliably 10 low needs a different fix (recalibrate the offset) than a model
 * that is right except on Fridays and spikes (add structure), and users
 * forgive them differently too. Bias is checked first because a systematic
 * offset contaminates every other statistic downstream.
 */
export function forecastFailureAnalysis(
  pairs: readonly ScoredPair[],
  meta: { worstCount?: number; bigMissMultiple?: number } = {},
): FailureProfile {
  const worstCount = meta.worstCount ?? 3;
  const errors = pairs.map((pair) => pair.predicted - pair.observed);
  const absoluteErrors = errors.map(Math.abs);
  const meanError = mean(errors);
  const meanAbsoluteError = mean(absoluteErrors);

  // "Big miss" is relative to the model's own typical miss, not a global unit:
  // 30 minutes is enormous for sleep and trivial for steps.
  const bigMissMultiple = meta.bigMissMultiple ?? 2.5;
  const typicalError = medianOf(absoluteErrors);
  const threshold = typicalError * bigMissMultiple;
  const bigMissShare = absoluteErrors.filter((value) => value > threshold).length / Math.max(1, errors.length);

  const dated = pairs.filter((pair): pair is ScoredPair & { date: string } => typeof pair.date === "string");
  let dayOfWeek: FailureProfile["dayOfWeek"] = null;
  if (dated.length >= 14) {
    dayOfWeek = DAY_NAMES.map((day, dowIndex) => {
      const bucket = dated.filter((pair) => new Date(`${pair.date}T00:00:00Z`).getUTCDay() === dowIndex);
      return {
        day,
        n: bucket.length,
        meanError: bucket.length ? mean(bucket.map((pair) => pair.predicted - pair.observed)) : NaN,
        meanAbsoluteError: bucket.length ? mean(bucket.map((pair) => Math.abs(pair.predicted - pair.observed))) : NaN,
      };
    });
  }

  const worstDates = pairs
    .map((pair, index) => ({ date: pair.date ?? `#${index}`, error: errors[index]! }))
    .sort((a, b) => Math.abs(b.error) - Math.abs(a.error))
    .slice(0, worstCount);

  const weekdayWorstMeanAbs = dayOfWeek
    ? Math.max(...dayOfWeek.filter((bucket) => bucket.n >= 3).map((bucket) => bucket.meanAbsoluteError), 0)
    : 0;
  const weekdayPattern = dayOfWeek !== null && weekdayWorstMeanAbs > 1.4 * meanAbsoluteError;
  const directionalBias = Math.abs(meanError) > 0.35 * meanAbsoluteError;

  let failureMode: FailureProfile["failureMode"];
  if (weekdayPattern) failureMode = "weekday-pattern";
  else if (directionalBias) failureMode = meanError < 0 ? "biased-low" : "biased-high";
  else if (bigMissShare >= 0.12) failureMode = "spiky-misses";
  else failureMode = "mixed";

  const modeSentence: Record<FailureProfile["failureMode"], string> = {
    "biased-high": `Forecasts run consistently HIGH by ${Math.abs(meanError).toFixed(2)} on average — trim the offset.`,
    "biased-low": `Forecasts run consistently LOW by ${Math.abs(meanError).toFixed(2)} on average — raise the offset.`,
    "spiky-misses": `Most days are close, but ${(bigMissShare * 100).toFixed(0)}% of days miss far beyond the usual error — occasional shocks dominate.`,
    "weekday-pattern": `Errors concentrate on particular weekdays (${worstWeekday(dayOfWeek)}) — the weekly rhythm is not fully captured.`,
    mixed: "Errors show no single dominant pattern — ordinary scatter rather than a fixable flaw.",
  };

  return {
    meanError,
    bigMissShare,
    worstDates,
    dayOfWeek,
    failureMode,
    reading: `${modeSentence[failureMode]} Worst misses: ${worstDates.map((entry) => `${entry.date} (${entry.error >= 0 ? "+" : ""}${entry.error.toFixed(2)})`).join(", ")}.`,
  };
}

function medianOf(values: readonly number[]): number {
  return quantile([...values], 0.5);
}

function worstWeekday(profile: FailureProfile["dayOfWeek"]): string {
  if (!profile) return "none";
  const eligible = profile.filter((bucket) => bucket.n >= 3);
  if (eligible.length === 0) return "none";
  return eligible.reduce((worst, bucket) => (bucket.meanAbsoluteError > worst.meanAbsoluteError ? bucket : worst)).day;
}

// --- 7. usefulness ----------------------------------------------------------------

export interface UsefulnessInput {
  /** Chronological block scores (e.g., monthly) for the model. */
  modelScores: readonly ValidationScore[];
  /** Matching chronological block scores per baseline, keyed by name. */
  baselineScores: Readonly<Record<string, readonly ValidationScore[]>>;
  /** How many trailing blocks count as "recently". Defaults to a quarter. */
  recentWindow?: number;
}

export interface UsefulnessReport {
  beatsOverall: boolean;
  beatsRecently: boolean;
  verdict: string;
  reading: string;
}

/**
 * Does the model beat the BEST baseline lately, not merely in aggregate?
 *
 * Non-stationary data lets a model coast: strong early months prop up the
 * overall figure long after the edge has gone. Overall and recent windows are
 * judged separately and honestly reported even when they disagree, because
 * "accurate last month ≠ useful next month" cuts both ways — a model can also
 * be mediocre overall and newly excellent.
 */
export function usefulnessAssessment(input: UsefulnessInput): UsefulnessReport {
  const blockCount = input.modelScores.length;
  const recentWindow = Math.max(1, Math.min(input.recentWindow ?? Math.max(1, Math.ceil(blockCount / 4)), blockCount));

  const weightedMae = (scores: readonly ValidationScore[]): number => {
    const usable = scores.filter((entry) => entry.n > 0 && Number.isFinite(entry.mae));
    const totalWeight = usable.reduce((acc, entry) => acc + entry.n, 0);
    if (totalWeight === 0) return NaN;
    return usable.reduce((acc, entry) => acc + entry.mae * entry.n, 0) / totalWeight;
  };

  const sliceRecent = <T>(items: readonly T[]): T[] => items.slice(blockCount - recentWindow);

  const modelOverall = weightedMae(input.modelScores);
  const modelRecent = weightedMae(sliceRecent(input.modelScores));

  let bestOverall = Infinity;
  let bestRecent = Infinity;
  let bestOverallName = "";
  let bestRecentName = "";
  for (const [name, scores] of Object.entries(input.baselineScores)) {
    const overall = weightedMae(scores);
    const recent = weightedMae(sliceRecent(scores));
    if (Number.isFinite(overall) && overall < bestOverall) {
      bestOverall = overall;
      bestOverallName = name;
    }
    if (Number.isFinite(recent) && recent < bestRecent) {
      bestRecent = recent;
      bestRecentName = name;
    }
  }

  const beatsOverall = modelOverall < bestOverall;
  const beatsRecently = modelRecent < bestRecent;

  let verdict: string;
  if (beatsOverall && beatsRecently) verdict = "useful";
  else if (beatsRecently) verdict = "newly-useful";
  else if (beatsOverall) verdict = "fading";
  else verdict = "not-useful";

  const reading =
    verdict === "useful"
      ? `It beats every simple baseline both overall and on the most recent window (${bestRecentName}: ${bestRecent.toFixed(2)} vs ${modelRecent.toFixed(2)} MAE recently).`
      : verdict === "fading"
        ? `Accurate last month ≠ useful next month: it wins overall but no longer beats ${bestRecentName} (${bestRecent.toFixed(2)} vs ${modelRecent.toFixed(2)} MAE) on recent days.`
        : verdict === "newly-useful"
          ? `Its overall record is worse than ${bestOverallName}'s, but on recent days it is now the better forecaster (${modelRecent.toFixed(2)} vs ${bestRecent.toFixed(2)} MAE).`
          : `It does not beat the best simple baseline overall or recently (${bestRecentName}: ${bestRecent.toFixed(2)} vs ${modelRecent.toFixed(2)} MAE) — the baseline is doing the work.`;

  return { beatsOverall, beatsRecently, verdict, reading };
}

// --- 8. retirement ----------------------------------------------------------------

export interface RetireOptions {
  /**
   * How many *previous* consecutive assessments already failed to beat the
   * baseline (the caller keeps this counter between calls).
   */
  consecutiveFailures?: number;
  /** Retire once failures reach this many consecutive assessments. */
  requiredConsecutive?: number;
}

export interface RetireDecision {
  retired: boolean;
  reason: string;
}

/**
 * Contract: the CALLER owns the streak. Pass the count of immediately
 * preceding failed assessments in `opts.consecutiveFailures`; this function
 * adds the current assessment and retires when the total reaches
 * `requiredConsecutive`. On retirement the caller stops forecasting with this
 * model; on recovery (a passing assessment) reset the counter to zero. A single
 * bad window never retires anything — one illness or holiday would otherwise
 * kill an otherwise sound model.
 */
export function retireDecision(
  recent: { mae: number; rmse: number },
  baselineBest: { mae: number; rmse: number },
  opts: RetireOptions = {},
): RetireDecision {
  const requiredConsecutive = opts.requiredConsecutive ?? 3;
  const consecutiveFailures = opts.consecutiveFailures ?? 0;
  const beatsBaseline = Number.isFinite(recent.mae) && recent.mae < baselineBest.mae;

  if (beatsBaseline) {
    return { retired: false, reason: "Still beating the best simple baseline on the trailing window." };
  }

  const streak = consecutiveFailures + 1;
  if (streak >= requiredConsecutive) {
    return {
      retired: true,
      reason: `Failed to beat the best simple baseline for ${streak} consecutive assessments (MAE ${recent.mae.toFixed(2)} vs ${baselineBest.mae.toFixed(2)}); retired rather than shown misleading forecasts.`,
    };
  }
  return {
    retired: false,
    reason: `This window lost to the baseline (MAE ${recent.mae.toFixed(2)} vs ${baselineBest.mae.toFixed(2)}); warning ${streak} of ${requiredConsecutive} before retirement.`,
  };
}

// --- 9. feature contributions -------------------------------------------------------

export interface FeatureContribution {
  name: string;
  contribution: number;
}

export interface ContributionReport {
  contributions: FeatureContribution[];
  reading: string;
}

/**
 * Per-feature contributions for ONE prediction row.
 *
 * contribution_i = coefficient_i × z-score of that feature in the row, using
 * the means and standard deviations retained from training. Standardising puts
 * features measured in different units (hours, counts, flags) onto one scale,
 * so magnitudes compare fairly and the ranking answers "what drove THIS
 * forecast" rather than "which feature has the biggest raw numbers".
 */
export function contributionsFor(model: PredictionModel, row: FeatureRow): ContributionReport {
  const means = model.trainMeans;
  const stds = model.trainStds;
  if (!means || !stds || model.coefficients.length < row.features.length + 1) {
    return { contributions: [], reading: "This model was trained without retained feature statistics, so per-feature contributions are unavailable." };
  }

  const contributions: FeatureContribution[] = row.featureNames.map((name, i) => {
    const std = stds[i] ?? 0;
    // A feature that never varied in training has no z-scale; its coefficient
    // times anything would invent influence, so it contributes zero.
    const z = std > 0 ? (row.features[i]! - (means[i] ?? 0)) / std : 0;
    return { name, contribution: (model.coefficients[i + 1] ?? 0) * z };
  });

  contributions.sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution));
  const arrowFor = (value: number): string => (value > 0 ? "↑" : value < 0 ? "↓" : "·");
  const reading = `Top drivers of this forecast: ${contributions
    .slice(0, 3)
    .map((entry) => `${entry.name} ${arrowFor(entry.contribution)} ${entry.contribution >= 0 ? "+" : ""}${entry.contribution.toFixed(2)}`)
    .join("; ")}.`;

  return { contributions, reading };
}
