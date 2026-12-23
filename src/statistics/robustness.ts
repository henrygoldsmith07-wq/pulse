/**
 * Robustness screens: how much information does a sample really contain?
 *
 * Three failure modes quietly corrupt personal-analytics claims:
 *
 *  1. Serial correlation. Consecutive days are not independent draws. An
 *     AR(1) process with phi = 0.7 carries roughly (1 - phi) / (1 + phi)
 *     ≈ 18% of its nominal information about the mean, yet every naive
 *     formula keeps dividing by n. Reporting ESS instead of n turns
 *     confident nonsense back into an honest shrug.
 *
 *  2. Measurement error. A noisy instrument does not merely blur an
 *     estimate — it biases estimated associations TOWARD zero
 *     (attenuation). Disattenuation is legitimate when reliability is known
 *     and respectable, and self-deception when it is not: dividing by a
 *     small attenuation factor manufactures large effects out of noise.
 *     Hence the explicit refusal floor rather than a silent correction.
 *
 *  3. Informative missingness. Gaps are data about the process. If days go
 *     missing precisely when the metric misbehaves (MNAR), or whenever some
 *     covariate flips (MAR), averages computed on observed days only are
 *     silently biased. The mechanism itself cannot be proven from data at
 *     hand — Rubin's definitions make that impossible without assumptions —
 *     so this module screens for the fingerprints of predictability and
 *     labels the result as screening, never proof.
 *
 * Everything here is pure, seeded and deterministic: identical inputs give
 * byte-identical outputs, because a diagnostic that wobbles between
 * refreshes teaches the user to ignore diagnostics.
 */

import { assertFinite, clamp, mean, stdDev, variance } from "./descriptive.js";
import { normalCdf, normalQuantile } from "./distributions.js";
import { permutationTest } from "./random.js";
import { daysBetween } from "../events/time.js";

// ---------------------------------------------------------------------------
// Effective sample size under autocorrelation
// ---------------------------------------------------------------------------

export interface EffectiveSampleSizeResult {
  /** Nominal number of observations. */
  n: number;
  /** Autocorrelation-adjusted sample size, clamped to [1, n]. */
  ess: number;
  /** n / ess — the multiplicative inflation of the naive variance of the mean. */
  inflation: number;
  /** Sample autocorrelation at lag 1 (0 when not estimable). */
  lag1Rho: number;
  /** Present when a guard fired and ESS was forced to equal n. */
  reason?: string;
}

export interface EffectiveSampleSizeOptions {
  /**
   * Hard cap on the largest lag scanned. Default 28 — four weeks of daily
   * data is the longest memory personal schedules plausibly have, and
   * sample autocorrelations beyond ~n/4 lags are dominated by noise.
   */
  maxLag?: number;
}

/** Pearson correlation of a series with itself offset by `lag` (separate means, as in safeguards.ts). */
function lagCorrelation(values: readonly number[], lag: number): number {
  if (values.length - lag < 2) return 0;
  const x = values.slice(lag);
  const y = values.slice(0, values.length - lag);
  const mx = mean(x);
  const my = mean(y);
  let num = 0;
  let xx = 0;
  let yy = 0;
  for (let i = 0; i < x.length; i += 1) {
    const dx = x[i]! - mx;
    const dy = y[i]! - my;
    num += dx * dy;
    xx += dx * dx;
    yy += dy * dy;
  }
  return xx === 0 || yy === 0 ? 0 : num / Math.sqrt(xx * yy);
}

/**
 * Effective sample size under positive autocorrelation:
 *
 *   ess = n / (1 + 2 * Σ ρ_k)
 *
 * with ρ_k the sample autocorrelations. The sum runs over lags 1..min(⌊n/4⌋, 28)
 * and is TRUNCATED AT THE FIRST NON-POSITIVE AUTOCORRELATION. Why:
 *  - Only positive ρ inflate Var(mean); once the sample ACF turns non-positive,
 *    later terms would deflate it. Long-lag sample estimates are dominated by
 *    sampling noise, so trusting them adds noise, not signal.
 *  - Stopping early therefore errs conservative for persistent (the dangerous)
 *    series and clamps ESS ≤ n for anti-persistent ones — an anti-persistent
 *    series genuinely carries MORE information than iid, but claiming it buys
 *    fragility for no analytical benefit.
 * This is the standard "initial positive sequence"-style rule used throughout
 * the ESS literature, simplified to a single truncation point.
 */
export function effectiveSampleSize(
  series: readonly number[],
  options: EffectiveSampleSizeOptions = {},
): EffectiveSampleSizeResult {
  const n = series.length;
  if (n === 0) return { n: 0, ess: 0, inflation: 1, lag1Rho: 0, reason: "Empty series" };
  assertFinite(series, "series");
  if (n < 8) {
    // Below eight points the lag-⌊n/4⌋ window holds at most one usable lag and
    // the estimate is a coin flip; reporting n unchanged with a reason is more
    // honest than a pseudo-precise deflation.
    return { n, ess: n, inflation: 1, lag1Rho: lagCorrelation(series, 1), reason: `Fewer than 8 observations (${n}) — autocorrelation not estimable, ESS set to n` };
  }
  if (variance(series) === 0) {
    return { n, ess: n, inflation: 1, lag1Rho: 0, reason: "Constant series — no autocorrelation exists and none is needed" };
  }

  const maxLag = Math.max(1, Math.min(Math.floor(n / 4), options.maxLag ?? 28));
  let positiveSum = 0;
  for (let lag = 1; lag <= maxLag; lag += 1) {
    const rho = lagCorrelation(series, lag);
    if (!Number.isFinite(rho) || rho <= 0) break;
    positiveSum += rho;
  }

  const ess = clamp(n / (1 + 2 * positiveSum), 1, n);
  return { n, ess, inflation: n / ess, lag1Rho: lagCorrelation(series, 1) };
}

/**
 * Lag-1 autocorrelation above which nominal p-values are treated as
 * anti-conservative and widened by the ESS inflation factor before family
 * correction. At rho ≤ 0.5 the inflation factor stays within the noise of
 * the ESS estimate itself, so no widening is applied — ordinary weakly
 * autocorrelated data keeps exactly the behaviour it always had.
 *
 * Shared by discovery (engine.ts) and the statistical inspector so the two
 * surfaces cannot disagree about when a series is dependent enough to widen.
 */
export const AR_WIDEN_LAG1_RHO = 0.5;

/**
 * Widens a two-sided p-value for the standard error that serial dependence
 * inflates.
 *
 * `effectiveSampleSize` reports `inflation = n / ess`, which its own doc calls
 * the inflation of the naive VARIANCE of the mean. The standard error, and every
 * statistic built on it, therefore scale by the square root — which is how the
 * rest of this codebase uses the same quantity: `safeguards.ts` labels it
 * `standardErrorMultiplier`, `interruptions.ts` multiplies an SE by
 * `Math.sqrt(ess.inflation)`.
 *
 * Multiplying the p-value by the variance factor instead under-corrects, and
 * under-corrects worst exactly where findings get made: at z = 2.5 with
 * inflation 2 it yields 0.025 where the honest answer is 0.077.
 *
 * So the p-value goes back through the statistic: recover z from the two-sided
 * p, shrink z by sqrt(inflation), and read the tail off the normal. That is
 * exact for a normally-distributed statistic and a documented approximation for
 * the t-based ones — the same standing approximation this widening path already
 * makes.
 *
 * Widening only: the result is never below `p`, and an input with nothing to
 * widen (no dependence, non-finite, a p already at 0 or 1) comes back unchanged.
 */
export function widenTwoSidedPForDependence(p: number, inflation: number): number {
  if (!Number.isFinite(p) || p <= 0 || p >= 1) return p;
  if (!Number.isFinite(inflation) || inflation <= 1) return p;
  const z = normalQuantile(1 - p / 2);
  // Below ~2e-16 the `1 - p/2` argument rounds to exactly 1, where the normal
  // quantile is infinite and the tail cannot be evaluated. Fall back to the
  // crude linear widening rather than silently leaving a tiny p unwidened.
  if (!Number.isFinite(z) || z <= 0) return Math.min(1, p * inflation);
  return Math.min(1, Math.max(p, 2 * (1 - normalCdf(z / Math.sqrt(inflation)))));
}

// ---------------------------------------------------------------------------
// Attenuation (measurement-error) correction for reported associations
// ---------------------------------------------------------------------------

export interface AttenuationObservation {
  value: number;
  /** Reliability of this observation's instrument, strictly in (0, 1]. */
  reliability: number;
}

export interface PropagateMeasurementErrorOptions {
  /**
   * The reported association measured on noisy instruments. When omitted,
   * rawEffect falls back to the reliability-weighted level of the observed
   * values and NO correction is attempted (a level is not an association;
   * disattenuating a mean would be meaningless).
   */
  effect?: number;
  /**
   * Mean reliability of the second measure when the association involves two
   * different instruments (classic test-retest disattenuation). Defaults to
   * the first measure's mean reliability, giving the single-instrument case.
   */
  reliabilityB?: number;
  /**
   * Refusal floor. Default 0.5: below it more than half the observed variance
   * is measurement error, and dividing it back out amplifies noise faster
   * than signal — psychometric convention treats such corrections as
   * uninterpretable at realistic sample sizes.
   */
  reliabilityFloor?: number;
}

export interface PropagateMeasurementErrorResult {
  n: number;
  /** Mean reliability of the first measure. */
  meanReliability: number;
  /** sqrt(rA * rB) — the fraction of the true association the raw estimate retains. */
  attenuationFactor: number;
  rawEffect: number;
  /** Null when no effect was supplied or the reliability floor refused the correction. */
  correctedEffect: number | null;
  /** Present when correctedEffect is null despite an effect being supplied. */
  refusedReason?: string;
  reading: string;
}

/**
 * Disattenuation of a reported association for known measurement error.
 *
 * Classical measurement error leaves the OLS slope unbiased in direction but
 * shrinks it toward zero proportionally to instrument reliability; with two
 * measures of reliability rA and rB the raw estimate retains sqrt(rA*rB) of
 * the truth, so corrected = raw / sqrt(rA*rB). The correction is a division,
 * and divisions by small numbers explode — hence the documented floor and the
 * honest framing: correction widens real uncertainty, it never narrows it.
 */
export function propagateMeasurementError(
  observed: readonly AttenuationObservation[],
  options: PropagateMeasurementErrorOptions = {},
): PropagateMeasurementErrorResult {
  if (observed.length === 0) throw new Error("propagateMeasurementError requires at least one observation");
  for (const item of observed) {
    if (!Number.isFinite(item.value)) throw new Error(`Observation value must be finite (found ${String(item.value)})`);
    if (!Number.isFinite(item.reliability) || item.reliability <= 0 || item.reliability > 1) {
      throw new Error(`Reliability must lie in (0, 1] (found ${String(item.reliability)})`);
    }
  }
  const reliabilityB = options.reliabilityB ?? mean(observed.map((item) => item.reliability));
  if (!Number.isFinite(reliabilityB) || reliabilityB <= 0 || reliabilityB > 1) {
    throw new Error(`options.reliabilityB must lie in (0, 1] (found ${String(reliabilityB)})`);
  }
  const effectProvided = options.effect !== undefined;
  if (effectProvided && !Number.isFinite(options.effect!)) throw new Error("options.effect must be finite");

  const meanReliability = mean(observed.map((item) => item.reliability));
  const attenuationFactor = Math.sqrt(meanReliability * reliabilityB);

  // With no explicit association there is nothing to disattenuate: report the
  // reliability-weighted level as rawEffect for convenience, correct nothing.
  const rawEffect = effectProvided ? options.effect! : (() => {
    const totalWeight = observed.reduce((total, item) => total + item.reliability, 0);
    return totalWeight > 0
      ? observed.reduce((total, item) => total + item.value * item.reliability, 0) / totalWeight
      : NaN;
  })();

  const floor = options.reliabilityFloor ?? 0.5;
  let correctedEffect: number | null = null;
  let refusedReason: string | undefined;

  if (!effectProvided) {
    // No correction attempted — see options.effect doc.
  } else if (Math.min(meanReliability, reliabilityB) < floor) {
    refusedReason =
      `Correction refused: mean reliability ${meanReliability.toFixed(3)}${options.reliabilityB !== undefined ? ` (second measure ${reliabilityB.toFixed(3)})` : ""} ` +
      `is below the ${floor} floor. Disattenuation divides by a small factor, amplifying measurement noise into a confidently wrong effect.`;
  } else {
    correctedEffect = rawEffect / attenuationFactor;
  }

  const parts: string[] = [
    "Measurement error biases observed associations TOWARD zero (attenuation): the raw estimate understates the true effect.",
    `Attenuation factor retained by the noisy measures: ${attenuationFactor.toFixed(3)} (sqrt(rA*rB)).`,
  ];
  if (correctedEffect !== null) {
    parts.push(
      `Disattenuated estimate ${correctedEffect.toFixed(3)} = raw ${rawEffect.toFixed(3)} ÷ ${attenuationFactor.toFixed(3)}. ` +
      "Treat it as a correction whose uncertainty is wider than the raw one, not as a sharper number — the reliability estimates themselves carry error.",
    );
  } else if (refusedReason) {
    parts.push(refusedReason);
  } else {
    parts.push("No effect was supplied, so no correction was applied; supply options.effect to disattenuate an association.");
  }

  const result: PropagateMeasurementErrorResult = {
    n: observed.length,
    meanReliability,
    attenuationFactor,
    rawEffect,
    correctedEffect,
    reading: parts.join(" "),
  };
  if (refusedReason !== undefined) result.refusedReason = refusedReason;
  return result;
}

// ---------------------------------------------------------------------------
// Missingness-mechanism screening (MCAR / MAR / MNAR fingerprints)
// ---------------------------------------------------------------------------

export interface MissingnessDay {
  date: string;
  value: number;
}

export type MissingnessVerdict = "MCAR-plausible" | "MAR-suspected" | "MNAR-suspected";

export interface CovariateShift {
  name: string;
  /** Seeded permutation p-value for a shift between observed and missing days. */
  p: number;
  /** Mean(missing) − Mean(observed) of the encoded covariate. */
  shift: number;
  kind: "numeric" | "modal-category";
}

export interface MnarDiagnosticsOptions {
  /** Family-wise alpha for the MAR tests (Bonferroni-split across the family). Default 0.05. */
  alpha?: number;
  /** Permutation resamples per test. Default 999. */
  permutations?: number;
  /** Observed values averaged on each side of a gap. Default 3. */
  recoveryWindowDays?: number;
  /** Minimum number of interior gaps before the recovery signature may fire. Default 2. */
  minRecoveryGaps?: number;
  /** |recoveryZ| needed to suspect MNAR. Default 2.5. */
  recoveryZThreshold?: number;
  seed?: number | string;
}

export interface MnarDiagnosticsResult {
  nObserved: number;
  nMissing: number;
  /** missingDates.length / frame size. */
  missingShare: number;
  /** Permutation p for a weekend/weekday skew between missing and observed days; null when untestable. */
  weekendBiasP: number | null;
  covariateShifts: CovariateShift[];
  /** Mean over interior gaps of (post-gap mean − pre-gap mean); null when no interior gaps. */
  gapRecoveryDelta: number | null;
  /** t-like statistic of the per-gap deltas across gaps; null when too few gaps or zero spread. */
  recoveryZ: number | null;
  nRecoveryGaps: number;
  verdict: MissingnessVerdict;
  reading: string;
}

const LOCAL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** UTC weekday (0 = Sunday). Screening-only: local zones that cross the UTC date line shift weekdays. */
function utcDayOfWeek(dateISO: string): number {
  if (!LOCAL_DATE_RE.test(dateISO)) throw new Error(`Expected YYYY-MM-DD date, received: ${dateISO}`);
  const ms = Date.parse(`${dateISO}T00:00:00Z`);
  return new Date(ms).getUTCDay();
}

function isWeekend(dateISO: string): boolean {
  const dow = utcDayOfWeek(dateISO);
  return dow === 0 || dow === 6;
}

interface GapRun {
  start: string;
  end: string;
}

function dayAfter(dateISO: string): string {
  const ms = Date.parse(`${dateISO}T00:00:00Z`) + 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

function dayBefore(dateISO: string): string {
  const ms = Date.parse(`${dateISO}T00:00:00Z`) - 86_400_000;
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Screens whether MISSINGNESS looks predictable from what is observable.
 *
 * Contract: `dailyValues` holds the OBSERVED days only (null-as-missing is
 * the caller's job); `missingDates` lists calendar days with no value.
 * When `covariates` is given, each array must be PARALLEL to the sorted
 * union of observed and missing dates (the "frame") — a mismatch throws.
 * Numeric covariates are compared as mean shifts; string covariates are
 * reduced to a modal-category indicator (documented approximation).
 * All p-values come from seeded permutation tests, so results are stable
 * run-to-run.
 *
 * THIS IS HEURISTIC SCREENING, NOT PROOF. Missingness mechanisms are defined
 * relative to unobserved quantities; no finite dataset can confirm MCAR, and
 * a clean screen here is consistent with MNAR driven by something we never
 * recorded. The verdict ranks evidence: a gap-recovery signature (values
 * systematically lower/higher right before gaps than right after — the
 * classic fingerprint of dropping out when the metric disappoints) suspects
 * MNAR; calendar or covariate shifts suspect MAR; otherwise MCAR remains
 * plausible.
 */
export function mnarDiagnostics(
  dailyValues: readonly MissingnessDay[],
  missingDates: readonly string[],
  covariates?: Record<string, (string | number)[]>,
  options: MnarDiagnosticsOptions = {},
): MnarDiagnosticsResult {
  const alpha = options.alpha ?? 0.05;
  const permutations = options.permutations ?? 999;
  const window = Math.max(1, options.recoveryWindowDays ?? 3);
  const minGaps = Math.max(2, options.minRecoveryGaps ?? 2);
  const zThreshold = options.recoveryZThreshold ?? 2.5;
  const seed = options.seed ?? "pulse-mnar";

  for (const day of dailyValues) {
    if (!LOCAL_DATE_RE.test(day.date)) throw new Error(`Expected YYYY-MM-DD date, received: ${day.date}`);
    if (!Number.isFinite(day.value)) throw new Error(`Observed value on ${day.date} must be finite`);
  }

  const observedByDate = new Map<string, number>();
  for (const day of dailyValues) observedByDate.set(day.date, day.value);

  // Observed wins: a date listed both places is treated as observed (an
  // upstream de-duplication bug must not silently shrink the sample).
  const missingSet = new Set<string>();
  for (const date of missingDates) {
    if (!LOCAL_DATE_RE.test(date)) throw new Error(`Expected YYYY-MM-DD date, received: ${date}`);
    if (!observedByDate.has(date)) missingSet.add(date);
  }

  const frameDates = [...new Set([...observedByDate.keys(), ...missingSet])].sort();

  const nObserved = observedByDate.size;
  const nMissing = missingSet.size;
  const missingShare = frameDates.length > 0 ? nMissing / frameDates.length : 0;

  // --- Calendar skew -----------------------------------------------------
  let weekendBiasP: number | null = null;
  if (nMissing >= 3 && nObserved >= 3) {
    const obsIndicator = frameDates.filter((d) => observedByDate.has(d)).map((d) => (isWeekend(d) ? 1 : 0));
    const missIndicator = frameDates.filter((d) => missingSet.has(d)).map((d) => (isWeekend(d) ? 1 : 0));
    weekendBiasP = permutationTest(obsIndicator, missIndicator, { iterations: permutations, seed: `${seed}-weekend` }).pValue;
  }

  // --- Covariate shifts ----------------------------------------------------
  const covariateShifts: CovariateShift[] = [];
  if (covariates !== undefined && frameDates.length > 0) {
    for (const [name, raw] of Object.entries(covariates)) {
      if (raw.length !== frameDates.length) {
        throw new Error(
          `Covariate "${name}" must be parallel to the ${frameDates.length}-day frame (sorted union of observed and missing dates); received ${raw.length}`,
        );
      }
      const allNumeric = raw.every((v) => typeof v === "number");
      let modal: string | null = null;
      if (!allNumeric) {
        const counts = new Map<string, number>();
        for (const v of raw) {
          const key = String(v);
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
        for (const [key, count] of counts) {
          if (modal === null || count > counts.get(modal)!) modal = key;
        }
      }
      const encode = (v: string | number): number => (typeof v === "number" ? v : v === modal ? 1 : 0);
      const observedVals: number[] = [];
      const missingVals: number[] = [];
      frameDates.forEach((date, index) => {
        const encoded = encode(raw[index]!);
        (missingSet.has(date) ? missingVals : observedVals).push(encoded);
      });
      if (observedVals.length < 3 || missingVals.length < 3) continue;
      const shift = mean(missingVals) - mean(observedVals);
      const { pValue } = permutationTest(observedVals, missingVals, { iterations: permutations, seed: `${seed}-${name}` });
      covariateShifts.push({ name, p: pValue, shift, kind: allNumeric ? "numeric" : "modal-category" });
    }
  }

  // --- Gap-recovery signature ---------------------------------------------
  const sortedMissing = [...missingSet].sort();
  const runs: GapRun[] = [];
  for (const date of sortedMissing) {
    const last = runs[runs.length - 1];
    if (last && daysBetween(last.end, date) === 1) last.end = date;
    else runs.push({ start: date, end: date });
  }

  const perGapDeltas: number[] = [];
  for (const run of runs) {
    const preAnchor = dayBefore(run.start);
    const postAnchor = dayAfter(run.end);
    if (!observedByDate.has(preAnchor) || !observedByDate.has(postAnchor)) continue;
    const before: number[] = [];
    let cursor = preAnchor;
    while (before.length < window && observedByDate.has(cursor)) {
      before.unshift(observedByDate.get(cursor)!);
      cursor = dayBefore(cursor);
    }
    const after: number[] = [];
    cursor = postAnchor;
    while (after.length < window && observedByDate.has(cursor)) {
      after.push(observedByDate.get(cursor)!);
      cursor = dayAfter(cursor);
    }
    if (before.length > 0 && after.length > 0) perGapDeltas.push(mean(after) - mean(before));
  }

  const gapRecoveryDelta = perGapDeltas.length > 0 ? mean(perGapDeltas) : null;
  const deltaSpread = perGapDeltas.length >= 2 ? stdDev(perGapDeltas) : 0;
  const recoveryZ =
    gapRecoveryDelta !== null && deltaSpread > 0 && perGapDeltas.length >= minGaps
      ? gapRecoveryDelta / (deltaSpread / Math.sqrt(perGapDeltas.length))
      : null;
  const mnarSignal = recoveryZ !== null && Number.isFinite(recoveryZ) && Math.abs(recoveryZ) >= zThreshold;

  // --- Verdict -------------------------------------------------------------
  // Bonferroni across the family of MAR tests actually run, so a fishing trip
  // with many covariates does not manufacture a MAR story at alpha .05 each.
  const familySize = covariateShifts.length + (weekendBiasP !== null ? 1 : 0);
  const marThreshold = alpha / Math.max(1, familySize);
  const weekendHits = weekendBiasP !== null && weekendBiasP < marThreshold;
  const shiftedCovariates = covariateShifts.filter((shift) => shift.p < marThreshold);
  const marSignal = weekendHits || shiftedCovariates.length > 0;

  const verdict: MissingnessVerdict = mnarSignal ? "MNAR-suspected" : marSignal ? "MAR-suspected" : "MCAR-plausible";

  const parts: string[] = [
    `${(missingShare * 100).toFixed(1)}% of the ${frameDates.length}-day frame is missing (${nMissing} of ${frameDates.length}).`,
  ];
  if (weekendBiasP === null) parts.push("Too few days on one side to test weekend/weekday skew.");
  else parts.push(`Weekend/weekday skew between missing and observed days: p = ${weekendBiasP.toFixed(3)}.`);
  if (covariateShifts.length > 0) {
    parts.push(
      shiftedCovariates.length > 0
        ? `Covariate distribution shifts on missing days (Bonferroni α = ${marThreshold.toFixed(3)}): ${shiftedCovariates.map((s) => `${s.name} p=${s.p.toFixed(3)}`).join(", ")}.`
        : `No covariate shifted beyond Bonferroni α = ${marThreshold.toFixed(3)} across ${covariateShifts.length} test(s).`,
    );
  }
  if (gapRecoveryDelta === null) {
    parts.push("No fully-bounded gaps, so no gap-recovery signature is available.");
  } else {
    parts.push(
      `Gap-recovery signature: values average ${gapRecoveryDelta >= 0 ? "+" : ""}${gapRecoveryDelta.toFixed(2)} after gaps versus before ` +
      `(${perGapDeltas.length} bounded gap(s)${recoveryZ !== null ? `, recovery z = ${recoveryZ.toFixed(2)}` : ""}).`,
    );
  }
  switch (verdict) {
    case "MNAR-suspected":
      parts.push("The gap-recovery pattern suggests days go missing when the metric moves off its neighbourhood — missingness looks VALUE-dependent (MNAR-suspected).");
      break;
    case "MAR-suspected":
      parts.push("Missingness tracks observable predictors (calendar/covariates) — condition analyses on them or restrict to comparable strata (MAR-suspected).");
      break;
    default:
      parts.push("No predictable structure found, so missing completely at random remains plausible — plausible, never proven.");
  }
  parts.push("Heuristic screening against observable predictors of missingness; not proof of any mechanism.");

  return {
    nObserved,
    nMissing,
    missingShare,
    weekendBiasP,
    covariateShifts,
    gapRecoveryDelta,
    recoveryZ,
    nRecoveryGaps: perGapDeltas.length,
    verdict,
    reading: parts.join(" "),
  };
}
