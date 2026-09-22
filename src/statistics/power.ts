/**
 * Power and sample-size arithmetic.
 *
 * Used in two places: gating discoveries (refusing to report an
 * underpowered comparison as a finding) and designing experiments (telling the
 * user up front how many sessions they need before the answer means anything).
 */

import { normalCdf, normalQuantile } from "./distributions.js";

export interface PowerResult {
  power: number;
  /** Effect the design can detect at the requested power — the honest headline. */
  detectableEffect: number;
  n: number;
}

function requireFinite(name: string, value: number): number {
  if (!Number.isFinite(value)) throw new Error(`${name} must be a finite number, got ${String(value)}.`);
  return value;
}

function requireProbability(name: string, value: number): number {
  requireFinite(name, value);
  if (value <= 0 || value >= 1) {
    throw new Error(`${name} must lie strictly between 0 and 1, got ${value}.`);
  }
  return value;
}

function requireSampleSize(name: string, value: number): number {
  requireFinite(name, value);
  if (value < 0) throw new Error(`${name} must be non-negative, got ${value}.`);
  return value;
}

/**
 * Power of a two-sample t-test, normal approximation with a df adjustment.
 * Accurate to within ~0.02 of the exact non-central t for n >= 10 per group,
 * which is well inside the precision this decision needs.
 */
export function twoSampleTPower(effectSize: number, nPerGroup: number, alpha = 0.05): number {
  requireFinite("effectSize", effectSize);
  requireSampleSize("nPerGroup", nPerGroup);
  requireProbability("alpha", alpha);
  if (nPerGroup < 2) return 0;
  const ncp = Math.abs(effectSize) * Math.sqrt(nPerGroup / 2);
  const df = 2 * nPerGroup - 2;
  const crit = normalQuantile(1 - alpha / 2) * (1 + 1 / (4 * df));
  return normalCdf(ncp - crit) + normalCdf(-ncp - crit);
}

/**
 * Effective per-group sample size for two unequal independent groups.
 *
 * This is the harmonic mean of nA and nB. For equal groups n vs n it is n,
 * not n/2. Passing half the harmonic mean into a function that already expects
 * n-per-group double-penalises sample size and systematically understates power.
 */
export function effectiveNPerGroup(nA: number, nB: number): number {
  if (!Number.isFinite(nA) || !Number.isFinite(nB) || nA <= 0 || nB <= 0) return 0;
  return (2 * nA * nB) / (nA + nB);
}

/** Minimum per-group sample for a target power. Returns Infinity for a zero effect. */
export function minSamplePerGroup(effectSize: number, power = 0.8, alpha = 0.05): number {
  const d = Math.abs(requireFinite("effectSize", effectSize));
  requireProbability("power", power);
  requireProbability("alpha", alpha);
  if (d === 0) return Infinity;

  const za = normalQuantile(1 - alpha / 2);
  const zb = normalQuantile(power);
  const approx = Math.max(2, Math.ceil((2 * (za + zb) ** 2) / (d * d)));
  const limit = 10_000_000;
  if (approx > limit) {
    throw new Error(`Required sample size exceeds the supported search limit for effectSize=${d}, power=${power}, alpha=${alpha}.`);
  }

  // The closed form is only a starting point. It can land on either side of
  // the true threshold because twoSampleTPower includes a small-df correction.
  // Find a powered upper bound, then binary-search the first powered integer.
  let hi = approx;
  while (twoSampleTPower(d, hi, alpha) < power) {
    if (hi >= limit) {
      throw new Error(`Required sample size exceeds the supported search limit for effectSize=${d}, power=${power}, alpha=${alpha}.`);
    }
    hi = Math.min(limit, Math.max(hi + 1, Math.ceil(hi * 1.5)));
  }

  let lo = 2;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (twoSampleTPower(d, mid, alpha) >= power) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/** Minimum number of pairs for a paired/crossover design. */
export function minSamplePaired(effectSize: number, power = 0.8, alpha = 0.05): number {
  const d = Math.abs(requireFinite("effectSize", effectSize));
  requireProbability("power", power);
  requireProbability("alpha", alpha);
  if (d === 0) return Infinity;
  const za = normalQuantile(1 - alpha / 2);
  const zb = normalQuantile(power);
  return Math.max(6, Math.ceil((za + zb) ** 2 / (d * d)) + 2);
}

/** Smallest standardised effect this sample could detect at the given power. */
export function detectableEffect(nPerGroup: number, power = 0.8, alpha = 0.05): number {
  requireSampleSize("nPerGroup", nPerGroup);
  requireProbability("power", power);
  requireProbability("alpha", alpha);
  if (nPerGroup < 2) return Infinity;
  let lo = 0.001;
  let hi = 5;
  for (let i = 0; i < 80; i += 1) {
    const mid = (lo + hi) / 2;
    if (twoSampleTPower(mid, nPerGroup, alpha) < power) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/** Minimum sample per group for a correlation of magnitude `r`. */
export function minSampleForCorrelation(r: number, power = 0.8, alpha = 0.05): number {
  const rho = Math.abs(requireFinite("r", r));
  requireProbability("power", power);
  requireProbability("alpha", alpha);
  if (rho === 0 || rho >= 1) return Infinity;
  const z = 0.5 * Math.log((1 + rho) / (1 - rho));
  const za = normalQuantile(1 - alpha / 2);
  const zb = normalQuantile(power);
  return Math.ceil(((za + zb) / z) ** 2 + 3);
}

export function assess(effectSize: number, nPerGroup: number, alpha = 0.05, target = 0.8): PowerResult {
  requireProbability("target", target);
  return {
    power: twoSampleTPower(effectSize, nPerGroup, alpha),
    detectableEffect: detectableEffect(nPerGroup, target, alpha),
    n: nPerGroup,
  };
}

/**
 * Whether a comparison is worth reporting at all.
 *
 * A non-significant result from an underpowered comparison is "we don't know",
 * not "no effect" — the distinction matters enough that the discovery layer
 * refuses to publish either verdict when this returns false.
 */
export function isAdequatelyPowered(nA: number, nB: number, expectedEffect = 0.5, alpha = 0.05): boolean {
  requireFinite("expectedEffect", expectedEffect);
  requireProbability("alpha", alpha);
  return twoSampleTPower(expectedEffect, effectiveNPerGroup(nA, nB), alpha) >= 0.5;
}
