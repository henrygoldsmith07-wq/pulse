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

const MAX_SUPPORTED_SAMPLE = 10_000_000;
const MAX_SUPPORTED_EFFECT = 1_000_000;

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

/**
 * Converts a probability to a z score but refuses floating-point boundary
 * collapse. Values can be mathematically inside (0, 1) while being so close to
 * an endpoint that a derived probability such as 1-alpha/2 rounds to exactly
 * 1. Treating the resulting Infinity as evidence would silently corrupt power
 * gates and preregistered sample sizes.
 */
function finiteQuantile(probability: number, context: string): number {
  if (!(probability > 0 && probability < 1)) {
    throw new Error(`${context} is outside the numerically representable open probability interval.`);
  }
  const z = normalQuantile(probability);
  if (!Number.isFinite(z)) {
    throw new Error(`${context} produces a non-finite normal quantile.`);
  }
  return z;
}

function criticalValues(power: number, alpha: number): { za: number; zb: number } {
  requireProbability("power", power);
  requireProbability("alpha", alpha);
  return {
    za: finiteQuantile(1 - alpha / 2, "alpha"),
    zb: finiteQuantile(power, "power"),
  };
}

function requireSampleSize(name: string, value: number): number {
  requireFinite(name, value);
  if (value < 0) throw new Error(`${name} must be non-negative, got ${value}.`);
  return value;
}

function requireSupportedSample(value: number, context: string): number {
  if (!Number.isFinite(value) || !Number.isSafeInteger(value) || value > MAX_SUPPORTED_SAMPLE) {
    throw new Error(`${context} exceeds the supported sample-size limit of ${MAX_SUPPORTED_SAMPLE}.`);
  }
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
  const crit = finiteQuantile(1 - alpha / 2, "alpha") * (1 + 1 / (4 * df));
  return normalCdf(ncp - crit) + normalCdf(-ncp - crit);
}

/**
 * Effective per-group sample size for two unequal independent groups.
 * Uses the reciprocal form to avoid overflowing nA*nB for very large finite inputs.
 */
export function effectiveNPerGroup(nA: number, nB: number): number {
  if (!Number.isFinite(nA) || !Number.isFinite(nB) || nA <= 0 || nB <= 0) return 0;
  return 2 / (1 / nA + 1 / nB);
}

/** Minimum per-group sample for a target power. Returns Infinity for a zero effect. */
export function minSamplePerGroup(effectSize: number, power = 0.8, alpha = 0.05): number {
  const d = Math.abs(requireFinite("effectSize", effectSize));
  const { za, zb } = criticalValues(power, alpha);
  if (d === 0) return Infinity;

  const approx = Math.max(2, Math.ceil((2 * (za + zb) ** 2) / (d * d)));
  if (!Number.isFinite(approx) || approx > MAX_SUPPORTED_SAMPLE) {
    throw new Error(`Required sample size exceeds the supported search limit for effectSize=${d}, power=${power}, alpha=${alpha}.`);
  }

  let hi = approx;
  while (twoSampleTPower(d, hi, alpha) < power) {
    if (hi >= MAX_SUPPORTED_SAMPLE) {
      throw new Error(`Required sample size exceeds the supported search limit for effectSize=${d}, power=${power}, alpha=${alpha}.`);
    }
    hi = Math.min(MAX_SUPPORTED_SAMPLE, Math.max(hi + 1, Math.ceil(hi * 1.5)));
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
  const { za, zb } = criticalValues(power, alpha);
  if (d === 0) return Infinity;
  const required = Math.max(6, Math.ceil((za + zb) ** 2 / (d * d)) + 2);
  return requireSupportedSample(required, "Required paired sample size");
}

/** Smallest standardised effect this sample could detect at the given power. */
export function detectableEffect(nPerGroup: number, power = 0.8, alpha = 0.05): number {
  requireSampleSize("nPerGroup", nPerGroup);
  criticalValues(power, alpha);
  if (nPerGroup < 2) return Infinity;

  let lo = 0;
  let hi = 1;
  while (twoSampleTPower(hi, nPerGroup, alpha) < power) {
    if (hi >= MAX_SUPPORTED_EFFECT) {
      throw new Error(`Detectable effect exceeds the supported search limit of ${MAX_SUPPORTED_EFFECT}.`);
    }
    hi = Math.min(MAX_SUPPORTED_EFFECT, hi * 2);
  }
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
  const { za, zb } = criticalValues(power, alpha);
  if (rho > 1) throw new Error(`r must lie between -1 and 1, got ${r}.`);
  if (rho === 0) return Infinity;
  // |r| = 1 is a valid perfect correlation. Fisher's z tends to Infinity,
  // so the asymptotic formula reaches its minimum usable correlation sample.
  if (rho === 1) return 4;
  const z = 0.5 * Math.log((1 + rho) / (1 - rho));
  const required = Math.ceil(((za + zb) / z) ** 2 + 3);
  return requireSupportedSample(required, "Required correlation sample size");
}

export function assess(effectSize: number, nPerGroup: number, alpha = 0.05, target = 0.8): PowerResult {
  criticalValues(target, alpha);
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
