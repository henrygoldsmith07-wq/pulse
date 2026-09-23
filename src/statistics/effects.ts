/**
 * Effect sizes and confidence intervals.
 *
 * Pulse never reports a p-value on its own. A significant result with a
 * negligible effect is not a finding worth acting on, and the UI is built to
 * show the effect first, so this module is on the critical path for every
 * insight.
 */

export interface Interval {
  low: number;
  high: number;
  /** Confidence level, e.g. 0.95. */
  level: number;
}

export type EffectKind =
  | "cohens_d"
  | "hedges_g"
  | "rank_biserial"
  | "pearson_r"
  | "spearman_rho"
  | "mean_difference"
  | "relative_change";

export type Magnitude = "negligible" | "small" | "moderate" | "large";

export interface EffectSize {
  kind: EffectKind;
  value: number;
  ci?: Interval;
  magnitude: Magnitude;
  /** Plain-language reading of the number, e.g. "8.7% higher". */
  label: string;
}

/** Cohen's conventions for standardised mean differences. */
export function magnitudeForD(d: number): Magnitude {
  assertFinite("d", d);
  const a = Math.abs(d);
  if (a < 0.2) return "negligible";
  if (a < 0.5) return "small";
  if (a < 0.8) return "moderate";
  return "large";
}

/** Conventions for correlation-like quantities on [-1, 1]. */
export function magnitudeForR(r: number): Magnitude {
  assertFinite("r", r);
  if (r < -1 || r > 1) throw new Error(`r must lie between -1 and 1, got ${r}.`);
  const a = Math.abs(r);
  if (a < 0.1) return "negligible";
  if (a < 0.3) return "small";
  if (a < 0.5) return "moderate";
  return "large";
}

function assertFinite(name: string, value: number): void {
  if (!Number.isFinite(value)) throw new Error(`${name} must be finite, got ${String(value)}.`);
}

function assertNonNegativeSd(name: string, value: number): void {
  assertFinite(name, value);
  if (value < 0) throw new Error(`${name} must be non-negative, got ${value}.`);
}

function assertSampleCount(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive safe integer count, got ${String(value)}.`);
  }
}

export function pooledSd(sdA: number, nA: number, sdB: number, nB: number): number {
  assertNonNegativeSd("sdA", sdA);
  assertNonNegativeSd("sdB", sdB);
  assertSampleCount("nA", nA);
  assertSampleCount("nB", nB);
  const df = nA + nB - 2;
  if (df <= 0) throw new Error("Pooled standard deviation requires at least one residual degree of freedom.");
  const variance = ((nA - 1) * sdA * sdA + (nB - 1) * sdB * sdB) / df;
  if (!Number.isFinite(variance)) throw new Error("Pooled variance is outside the supported finite range.");
  return Math.sqrt(variance);
}

export function cohensD(meanA: number, sdA: number, nA: number, meanB: number, sdB: number, nB: number): number {
  assertFinite("meanA", meanA);
  assertFinite("meanB", meanB);
  const sp = pooledSd(sdA, nA, sdB, nB);
  if (sp === 0) {
    if (meanA === meanB) return 0;
    throw new Error("Cohen's d is undefined when pooled standard deviation is zero and group means differ.");
  }
  const d = (meanA - meanB) / sp;
  if (!Number.isFinite(d)) throw new Error("Cohen's d is outside the supported finite range.");
  return d;
}

/**
 * Hedges' g — Cohen's d with the small-sample bias correction. Personal
 * analytics runs on tens of sessions, not thousands, so the correction is not
 * optional here.
 */
export function hedgesG(d: number, nA: number, nB: number): number {
  assertFinite("d", d);
  assertSampleCount("nA", nA);
  assertSampleCount("nB", nB);
  const df = nA + nB - 2;
  if (df <= 0) throw new Error("Hedges' g requires at least one residual degree of freedom.");
  const j = 1 - 3 / (4 * df - 1);
  const g = d * j;
  if (!Number.isFinite(g)) throw new Error("Hedges' g is outside the supported finite range.");
  return g;
}

/** Approximate CI for a standardised mean difference (Hedges 1981). */
export function standardisedDifferenceCi(g: number, nA: number, nB: number, z = 1.959963985): Interval {
  assertFinite("g", g);
  assertFinite("z", z);
  if (z <= 0) throw new Error(`z must be positive, got ${z}.`);
  assertSampleCount("nA", nA);
  assertSampleCount("nB", nB);
  const df = nA + nB - 2;
  if (df <= 0) throw new Error("Standardised-difference CI requires at least one residual degree of freedom.");
  const se = Math.sqrt((nA + nB) / (nA * nB) + (g * g) / (2 * df));
  if (!Number.isFinite(se)) throw new Error("Standardised-difference standard error is outside the supported finite range.");
  return { low: g - z * se, high: g + z * se, level: 0.95 };
}

/** Rank-biserial correlation from a Mann-Whitney U — the non-parametric effect size. */
export function rankBiserial(u: number, nA: number, nB: number): number {
  if (!Number.isSafeInteger(nA) || nA < 0) throw new Error(`nA must be a non-negative safe integer count, got ${String(nA)}.`);
  if (!Number.isSafeInteger(nB) || nB < 0) throw new Error(`nB must be a non-negative safe integer count, got ${String(nB)}.`);
  if (!Number.isFinite(u)) throw new Error(`u must be finite, got ${String(u)}.`);
  if (nA === 0 || nB === 0) {
    if (u !== 0) throw new Error(`u must be 0 when either group is empty, got ${u}.`);
    return 0;
  }
  const maxU = nA * nB;
  if (!Number.isSafeInteger(maxU)) throw new Error("nA * nB exceeds the exact integer range for rank-biserial evidence.");
  if (u < 0 || u > maxU) throw new Error(`u must lie between 0 and nA*nB (${maxU}), got ${u}.`);
  return (2 * u) / maxU - 1;
}

export function relativeChange(from: number, to: number): number {
  if (from === 0) return NaN;
  return (to - from) / Math.abs(from);
}

export function formatPercent(value: number, decimals = 1): string {
  if (!Number.isFinite(value)) return "n/a";
  return `${(value * 100).toFixed(decimals)}%`;
}

export function formatSigned(value: number, decimals = 2): string {
  if (!Number.isFinite(value)) return "n/a";
  return `${value >= 0 ? "+" : ""}${value.toFixed(decimals)}`;
}

export function describeInterval(interval: Interval | undefined, decimals = 2): string {
  if (!interval || !Number.isFinite(interval.low) || !Number.isFinite(interval.high)) return "unavailable";
  return `${interval.low.toFixed(decimals)} to ${interval.high.toFixed(decimals)} (${Math.round(interval.level * 100)}% CI)`;
}

/** True when the interval straddles the null value — i.e. direction is unresolved. */
export function intervalCrossesZero(interval: Interval | undefined): boolean {
  if (!interval || !Number.isFinite(interval.low) || !Number.isFinite(interval.high)) return true;
  return interval.low <= 0 && interval.high >= 0;
}
