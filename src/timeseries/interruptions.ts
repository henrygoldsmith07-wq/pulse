/**
 * Interruption analysis: did something that HAPPENED ON A DATE move the series?
 *
 * Two complementary tools live here.
 *
 * `interruptedTimeSeries` fits the classic segmented regression (Box–Tiao;
 * Bernal et al. 2017): level change at the intervention plus slope change
 * post-vs-pre, estimated by OLS. OLS rather than Theil-Sen here because the
 * quantity of interest is a coefficient CONTRAST between segments with an
 * interpretable standard error, not a robust summary of one monotone trend.
 * The known weakness — autocorrelated daily residuals deflate OLS standard
 * errors — is handled honestly but approximately: standard errors are widened
 * by the lag-1 effective-sample-size inflation of the residuals. A full
 * Newey-West HAC covariance would estimate a Bartlett-weighted sum over many
 * lags, which on short personal series spends degrees of freedom we do not
 * have; the single-lag inflation captures most of what AR(1)-like daily noise
 * does and is documented as an approximation, never labelled exact.
 *
 * `changePointRobustness` asks the prior question every experiment start date
 * deserves: does the claimed break survive resampling, or would the eye have
 * found "a break" anywhere it looked? We bootstrap the LOCATION of the
 * maximum-SSE-reduction split; if resampled locations scatter away from the
 * claimed index, the honest answer is that the timing is unstable and nothing
 * should be attributed to it. The sampling distribution of an argmax statistic
 * has no usable closed form, which is why simulation rather than a formula.
 *
 * All procedures are seeded and deterministic, and none of them observes
 * anything about the world beyond the numbers passed in: an interrupted time
 * series is an observational design wearing an experiment's clothes, and every
 * reading below says so.
 */

import { quantile } from "../statistics/descriptive.js";
import { solveLeastSquares } from "../statistics/correlation.js";
import { tTwoSidedP } from "../statistics/distributions.js";
import { createRng } from "../statistics/random.js";
import { effectiveSampleSize } from "../statistics/robustness.js";
import { daysBetween } from "../events/time.js";

/** One observed day. Dates must be YYYY-MM-DD and unique after preparation. */
export interface DailyPoint {
  date: string;
  value: number;
}

const LOCAL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface PreparedSeries {
  dates: string[];
  values: number[];
}

/**
 * Chronological preparation with loud boundary failures. Non-finite values
 * poison every downstream aggregate silently, and duplicate dates make
 * "index" ambiguous — both are rejected here rather than absorbed quietly,
 * matching the schema layer's strictness philosophy.
 */
export function prepareDaily(points: readonly DailyPoint[]): PreparedSeries {
  const sorted = [...points].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const dates: string[] = [];
  const values: number[] = [];
  for (const point of sorted) {
    if (!LOCAL_DATE_RE.test(point.date)) throw new Error(`Expected YYYY-MM-DD date, received: ${point.date}`);
    if (!Number.isFinite(point.value)) throw new Error(`Non-finite value on ${point.date} must be dropped or repaired before analysis`);
    if (dates.length > 0 && dates[dates.length - 1] === point.date) throw new Error(`Duplicate date ${point.date}`);
    dates.push(point.date);
    values.push(point.value);
  }
  return { dates, values };
}

function meanOf(values: readonly number[]): number {
  let total = 0;
  for (const value of values) total += value;
  return values.length > 0 ? total / values.length : NaN;
}

function sumSquaredError(values: readonly number[]): number {
  const m = meanOf(values);
  let total = 0;
  for (const value of values) total += (value - m) ** 2;
  return total;
}

/**
 * SSE reduction from allowing a mean break immediately before index `split`:
 * SSE(one mean over all) − [SSE(left) + SSE(right)]. Non-negative by the
 * ANOVA partition inequality, zero iff both segment means coincide.
 */
export function sseGainAtSplit(values: readonly number[], split: number): number {
  const left = values.slice(0, split);
  const right = values.slice(split);
  return sumSquaredError(values) - sumSquaredError(left) - sumSquaredError(right);
}

/** Split in [lo, hi] maximising SSE reduction; ties keep the earliest (stable). */
function bestSplit(values: readonly number[], lo: number, hi: number): number {
  let bestIndex = lo;
  let bestGain = -Infinity;
  for (let split = lo; split <= hi; split += 1) {
    const gain = sseGainAtSplit(values, split);
    if (gain > bestGain) {
      bestGain = gain;
      bestIndex = split;
    }
  }
  return bestIndex;
}

// ---------------------------------------------------------------------------
// Interrupted time series (segmented regression)
// ---------------------------------------------------------------------------

export interface InterruptedTimeSeriesOptions {
  /** Minimum observed days required on EACH side of the intervention. Default 14. */
  minSegmentDays?: number;
  /** Alpha used only for phrasing the reading. Default 0.05. */
  alpha?: number;
}

export interface SegmentFit {
  n: number;
  slopePerDay: number;
  /** Fitted value at the intervention boundary (tc = 0). */
  fittedAtIntervention: number;
  firstFitted: number;
  lastFitted: number;
}

export interface InterruptedTimeSeriesResult {
  n: number;
  nPre: number;
  nPost: number;
  /** Estimated jump in level at the intervention day. */
  levelChange: number;
  /** Estimated change in slope (units/day) post vs pre. */
  slopeChangePrePost: number;
  levelSe: number;
  slopeSe: number;
  /** Autocorrelation widening applied to both SEs (≥ 1). */
  seWideningFactor: number;
  levelP: number;
  slopeP: number;
  preFit: SegmentFit | null;
  postFit: SegmentFit | null;
  sufficient: boolean;
  insufficient?: string;
  reading: string;
}

function emptyInterrupted(prepared: PreparedSeries, nPre: number, nPost: number, reason: string): InterruptedTimeSeriesResult {
  return {
    n: prepared.values.length,
    nPre,
    nPost,
    levelChange: NaN,
    slopeChangePrePost: NaN,
    levelSe: NaN,
    slopeSe: NaN,
    seWideningFactor: 1,
    levelP: NaN,
    slopeP: NaN,
    preFit: null,
    postFit: null,
    sufficient: false,
    insufficient: reason,
    reading: `Not analysed: ${reason}`,
  };
}

interface DesignRow {
  tc: number;
  post: number;
  value: number;
}

/** OLS fit of value on [1, tc] for one segment, reported relative to the boundary. */
function fitSegment(rows: readonly DesignRow[]): SegmentFit | null {
  const n = rows.length;
  if (n < 2) return null;
  const design = rows.map((row) => [1, row.tc]);
  const target = rows.map((row) => row.value);
  const coefficients = solveLeastSquares(design, target);
  const intercept = coefficients[0] ?? NaN;
  const slope = coefficients[1] ?? NaN;
  if (!Number.isFinite(intercept) || !Number.isFinite(slope)) return null;
  return {
    n,
    slopePerDay: slope,
    fittedAtIntervention: intercept,
    firstFitted: intercept + slope * rows[0]!.tc,
    lastFitted: intercept + slope * rows[n - 1]!.tc,
  };
}

/**
 * Segmented regression for a single daily series around a dated intervention.
 *
 * Model: y = β0 + β1·tc + β2·post + β3·tc·post, with tc measured in days
 * relative to the intervention. β2 is therefore exactly the LEVEL CHANGE at
 * the intervention and β3 the SLOPE CHANGE post-vs-pre; centring tc at the
 * boundary keeps these the direct coefficients instead of end-of-window
 * contrasts, and keeps X'X well conditioned.
 *
 * Standard errors come from σ²·diag((X'X)⁻¹) and are widened by
 * sqrt(n / ESS(residuals)) — a lag-1-style approximation to Newey-West HAC
 * (documented, not exact). Gaps are honoured: tc uses real calendar distance,
 * so a missing week is a gap, not a step.
 */
export function interruptedTimeSeries(
  points: readonly DailyPoint[],
  interventionDate: string,
  options: InterruptedTimeSeriesOptions = {},
): InterruptedTimeSeriesResult {
  const minSegmentDays = Math.max(4, options.minSegmentDays ?? 14);
  const alpha = options.alpha ?? 0.05;

  if (!LOCAL_DATE_RE.test(interventionDate)) throw new Error(`Expected YYYY-MM-DD intervention date, received: ${interventionDate}`);
  const prepared = prepareDaily(points);

  const nPreRaw = prepared.dates.filter((date) => date < interventionDate).length;
  const nPostRaw = prepared.values.length - nPreRaw;
  if (nPreRaw < minSegmentDays || nPostRaw < minSegmentDays) {
    return emptyInterrupted(
      prepared,
      nPreRaw,
      nPostRaw,
      `Need at least ${minSegmentDays} observed days before AND after the intervention (received ${nPreRaw} pre, ${nPostRaw} post)`,
    );
  }

  const firstDate = prepared.dates[0]!;
  const tcAtIntervention = daysBetween(firstDate, interventionDate);
  const rows: DesignRow[] = prepared.dates.map((date, index) => {
    const tc = daysBetween(firstDate, date) - tcAtIntervention;
    return { tc, post: date >= interventionDate ? 1 : 0, value: prepared.values[index]! };
  });

  // Full model: [1, tc, post, tc*post].
  const design = rows.map((row) => [1, row.tc, row.post, row.tc * row.post]);
  const target = rows.map((row) => row.value);
  const beta = solveLeastSquares(design, target);
  const levelChange = beta[2] ?? NaN;
  const slopeChangePrePost = beta[3] ?? NaN;
  if (!Number.isFinite(levelChange) || !Number.isFinite(slopeChangePrePost)) {
    return emptyInterrupted(prepared, nPreRaw, nPostRaw, "Design matrix was singular — the series cannot support the segmented model");
  }

  const fitted = design.map((row) =>
    row.reduce((total, entry, j) => total + entry * (beta[j] ?? 0), 0),
  );
  const residuals = target.map((value, i) => value - fitted[i]!);
  const rss = residuals.reduce((total, residual) => total + residual ** 2, 0);
  const p = 4;
  const df = prepared.values.length - p;
  const sigma2 = rss / df;

  // Variance of coefficients needs diag((X'X)⁻¹). solveLeastSquares solves
  // normal equations XᵀXb = Xᵀy for a passed design; feeding it the SYMMETRIC
  // matrix A = X'X with target e_j makes it solve A²z = Ae_j, hence z = A⁻¹e_j.
  // The routine's ridge term is diagonal, preserving the symmetry this relies on.
  const xtx: number[][] = Array.from({ length: p }, () => new Array<number>(p).fill(0));
  for (let i = 0; i < design.length; i += 1) {
    const row = design[i]!;
    for (let j = 0; j < p; j += 1) {
      for (let k = 0; k < p; k += 1) xtx[j]![k]! += row[j]! * row[k]!;
    }
  }
  const variances = new Array<number>(p).fill(NaN);
  for (let j = 0; j < p; j += 1) {
    const unit = new Array<number>(p).fill(0);
    unit[j] = 1;
    const solution = solveLeastSquares(xtx, unit);
    variances[j] = solution[j]!;
  }

  // Lag-1 widening: sqrt(n / ESS(residuals)), reusing the robustness module's
  // truncated-autocorrelation machinery. Approximation to Newey-West — see header.
  const ess = effectiveSampleSize(residuals);
  const widening = Number.isFinite(ess.inflation) ? Math.sqrt(Math.max(1, ess.inflation)) : 1;

  const levelSe = sigma2 > 0 ? Math.sqrt(Math.max(0, variances[2]!) * sigma2) * widening : NaN;
  const slopeSe = sigma2 > 0 ? Math.sqrt(Math.max(0, variances[3]!) * sigma2) * widening : NaN;
  const levelP = Number.isFinite(levelSe) && levelSe > 0 ? tTwoSidedP(levelChange / levelSe, df) : NaN;
  const slopeP = Number.isFinite(slopeSe) && slopeSe > 0 ? tTwoSidedP(slopeChangePrePost / slopeSe, df) : NaN;

  const preRows = rows.filter((row) => row.post === 0);
  const postRows = rows.filter((row) => row.post === 1);
  const preFit = fitSegment(preRows);
  const postFit = fitSegment(postRows);

  const levelSig = Number.isFinite(levelP) && levelP < alpha;
  const slopeSig = Number.isFinite(slopeP) && slopeP < alpha;
  const fmtLevel = `${levelChange >= 0 ? "+" : ""}${levelChange.toFixed(2)} units`;
  const fmtSlope = `${slopeChangePrePost >= 0 ? "+" : ""}${slopeChangePrePost.toFixed(3)} units/day`;
  let conclusion: string;
  if (!Number.isFinite(levelP) || !Number.isFinite(slopeP)) {
    conclusion = "Residuals are too regular (near-zero variance) to price uncertainty — treat the point estimates as descriptive only.";
  } else if (levelSig && !slopeSig) {
    conclusion = `The evidence supports an immediate LEVEL shift at ${interventionDate} without a trajectory change.`;
  } else if (!levelSig && slopeSig) {
    conclusion = `The evidence supports a SLOPE (trajectory) change after ${interventionDate} without an immediate jump.`;
  } else if (levelSig && slopeSig) {
    conclusion = "Both the immediate level and the post-intervention trajectory moved.";
  } else {
    conclusion = "No clear interruption: neither the level jump nor the slope change clears α.";
  }
  const reading =
    `Interrupted time-series segmented regression over ${prepared.values.length} observed days (${nPreRaw} pre / ${nPostRaw} post, minimum ${minSegmentDays} per side). ` +
    `Level change at intervention ${fmtLevel} (p = ${Number.isFinite(levelP) ? levelP.toFixed(4) : "n/a"}); ` +
    `slope change post-vs-pre ${fmtSlope} (p = ${Number.isFinite(slopeP) ? slopeP.toFixed(4) : "n/a"}). ` +
    `Standard errors were widened ×${widening.toFixed(2)} for residual autocorrelation (lag-1 approximation to Newey-West). ` +
    `${conclusion} A single-series observational model: concurrent events other than the named intervention remain rival explanations.`;

  return {
    n: prepared.values.length,
    nPre: nPreRaw,
    nPost: nPostRaw,
    levelChange,
    slopeChangePrePost,
    levelSe,
    slopeSe,
    seWideningFactor: widening,
    levelP,
    slopeP,
    preFit,
    postFit,
    sufficient: true,
    reading,
  };
}

// ---------------------------------------------------------------------------
// Change-point robustness and scan
// ---------------------------------------------------------------------------

export interface ChangePointRobustnessOptions {
  /** Bootstrap resamples for the location distribution. Default 300. */
  bootstraps?: number;
  /** Days within which a resampled location counts as agreeing with the claim. Default 3. */
  toleranceDays?: number;
  /** Minimum segment length each side of any candidate split. Default 7. */
  minSegmentLength?: number;
  /** Share of resamples inside tolerance needed to call the timing stable. Default 0.6. */
  shareThreshold?: number;
  seed?: number | string;
}

export interface ChangePointRobustnessResult {
  claimedIndex: number;
  claimedDate: string | null;
  n: number;
  bootstraps: number;
  toleranceDays: number;
  /** 2.5th percentile of bootstrap locations (day indices). */
  ciLow: number;
  /** 97.5th percentile of bootstrap locations. */
  ciHigh: number;
  /** Fraction of bootstrap locations within ±toleranceDays of the claim. */
  shareWithinTolerance: number;
  verdict: "survives" | "unstable";
  reading: string;
  insufficient?: string;
}

/**
 * Does the CLAIMED change-point location survive resampling?
 *
 * Each replicate resamples WITHIN the two segments defined by the claimed
 * split (model-based bootstrap) and relocates the maximum-SSE-reduction
 * split. Resampling within segments is deliberate: an unconditional i.i.d.
 * resample would draw pre- and post-values into both regimes, scrambling the
 * very break the claim asserts and guaranteeing scatter regardless of truth.
 * Conditioning on the claimed segmentation instead asks the question a
 * sceptical reviewer asks — "if these two regimes were real but sampled
 * again, where would the boundary have landed?" If the answer concentrates
 * near the claim, the break survives; if it scatters, the timing is
 * unstable and nothing should be attributed to it. The scheme ignores serial
 * dependence within segments, which makes concentration look BETTER than
 * truth under positive autocorrelation — noted here because every other
 * conservatism below leans the opposite way.
 */
export function changePointRobustness(
  points: readonly DailyPoint[],
  candidateChangeIndex: number,
  options: ChangePointRobustnessOptions = {},
): ChangePointRobustnessResult {
  const bootstraps = Math.max(30, Math.floor(options.bootstraps ?? 300));
  const tolerance = Math.max(0, options.toleranceDays ?? 3);
  const minSegmentLength = Math.max(2, options.minSegmentLength ?? 7);
  const shareThreshold = options.shareThreshold ?? 0.6;
  const rng = createRng(options.seed ?? "pulse-changepoint");

  const { dates, values } = prepareDaily(points);
  const n = values.length;
  const lo = minSegmentLength;
  const hi = n - minSegmentLength;

  if (hi < lo || !Number.isInteger(candidateChangeIndex) || candidateChangeIndex < lo || candidateChangeIndex > hi) {
    return {
      claimedIndex: candidateChangeIndex,
      claimedDate: dates[candidateChangeIndex] ?? null,
      n,
      bootstraps: 0,
      toleranceDays: tolerance,
      ciLow: NaN,
      ciHigh: NaN,
      shareWithinTolerance: NaN,
      verdict: "unstable",
      insufficient: `Candidate change index must be an integer in [${lo}, ${hi}] for n = ${n} with minimum segment length ${minSegmentLength}`,
      reading: "Not analysed: the claimed change point leaves no room for a minimum-length segment on one side.",
    };
  }

  // Segment-wise bootstrap: preserve the claimed regimes, perturb the sampling.
  const claimedPre = values.slice(0, candidateChangeIndex);
  const claimedPost = values.slice(candidateChangeIndex);
  const sample = new Array<number>(n);
  const locations: number[] = [];
  for (let iteration = 0; iteration < bootstraps; iteration += 1) {
    for (let i = 0; i < candidateChangeIndex; i += 1) sample[i] = claimedPre[rng.int(claimedPre.length)]!;
    for (let i = candidateChangeIndex; i < n; i += 1) sample[i] = claimedPost[rng.int(claimedPost.length)]!;
    locations.push(bestSplit(sample, lo, hi));
  }
  const sorted = [...locations].sort((a, b) => a - b);
  const ciLow = quantile(sorted, 0.025);
  const ciHigh = quantile(sorted, 0.975);
  const within = locations.filter((location) => Math.abs(location - candidateChangeIndex) <= tolerance).length;
  const shareWithinTolerance = within / bootstraps;
  const survives = shareWithinTolerance >= shareThreshold && candidateChangeIndex >= ciLow && candidateChangeIndex <= ciHigh;

  const reading = survives
    ? `Across ${bootstraps} resamples the maximum-reduction split lands within ±${tolerance} days of the claimed index ${candidateChangeIndex} in ${(shareWithinTolerance * 100).toFixed(0)}% of replicates (95% range [${ciLow.toFixed(1)}, ${ciHigh.toFixed(1)}]) — the apparent break SURVIVES resampling.`
    : `Across ${bootstraps} resamples the maximum-reduction split lands within ±${tolerance} days of the claimed index only ${(shareWithinTolerance * 100).toFixed(0)}% of the time (95% range [${ciLow.toFixed(1)}, ${ciHigh.toFixed(1)}]) — the TIMING IS UNSTABLE, SO ATTRIBUTE NOTHING TO IT: the same data support breaks far from where you looked.`;

  return {
    claimedIndex: candidateChangeIndex,
    claimedDate: dates[candidateChangeIndex] ?? null,
    n,
    bootstraps,
    toleranceDays: tolerance,
    ciLow,
    ciHigh,
    shareWithinTolerance,
    verdict: survives ? "survives" : "unstable",
    reading,
  };
}

export interface ScannedChangePoint {
  index: number;
  date: string | null;
  /** SSE reduction from splitting before this index. */
  gain: number;
  /** Seeded permutation p against the max-gain null (shared, conservative). */
  pValue: number;
}

export interface ScanChangePointsOptions {
  topK?: number;
  minSegmentLength?: number;
  permutations?: number;
  seed?: number | string;
}

/**
 * Single-change-point scan with a permutation null.
 *
 * Reports the top-k splits by SSE reduction, suppressing candidates closer
 * than minSegmentLength apart so one broad shift does not flood the list.
 * Significance comes from shuffling the whole series (destroying any regime
 * structure while preserving the marginal distribution) and recording the MAX
 * gain per shuffle; every reported candidate is compared against that shared
 * max-null. Comparing all candidates to a max-null is deliberately
 * conservative for the lower-ranked ones — a scan that reports many
 * "significant" splits is usually describing one shift plus its echoes.
 */
export function scanChangePoints(
  points: readonly DailyPoint[],
  options: ScanChangePointsOptions = {},
): ScannedChangePoint[] {
  const topK = Math.max(1, options.topK ?? 3);
  const minSegmentLength = Math.max(2, options.minSegmentLength ?? 7);
  const permutations = Math.max(50, options.permutations ?? 200);
  const rng = createRng(options.seed ?? "pulse-cp-scan");

  const { dates, values } = prepareDaily(points);
  const n = values.length;
  const lo = minSegmentLength;
  const hi = n - minSegmentLength;
  if (hi < lo) return [];

  const candidates: { index: number; gain: number }[] = [];
  for (let split = lo; split <= hi; split += 1) {
    candidates.push({ index: split, gain: sseGainAtSplit(values, split) });
  }
  candidates.sort((a, b) => b.gain - a.gain);
  const selected: { index: number; gain: number }[] = [];
  for (const candidate of candidates) {
    if (selected.every((chosen) => Math.abs(chosen.index - candidate.index) >= minSegmentLength)) selected.push(candidate);
    if (selected.length >= topK) break;
  }

  // Null distribution of the maximum gain under exchangeability.
  const nullMax: number[] = [];
  const shuffled = [...values];
  for (let iteration = 0; iteration < permutations; iteration += 1) {
    const mixed = rng.shuffle(shuffled);
    let max = 0;
    for (let split = lo; split <= hi; split += 1) {
      const gain = sseGainAtSplit(mixed, split);
      if (gain > max) max = gain;
    }
    nullMax.push(max);
  }
  nullMax.sort((a, b) => a - b);

  return selected
    .map((candidate) => {
      const exceed = nullMax.filter((value) => value >= candidate.gain - 1e-12).length;
      return {
        index: candidate.index,
        date: dates[candidate.index] ?? null,
        gain: candidate.gain,
        // +1/+1 keeps p strictly positive: the observed arrangement is itself
        // one possible shuffle.
        pValue: (exceed + 1) / (permutations + 1),
      };
    })
    .sort((a, b) => a.index - b.index);
}
