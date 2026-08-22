/**
 * Repeated-experiment meta-analysis.
 *
 * One experiment is one observation of a question; the question is settled by
 * how several runs of it agree. This module pools completed runs that share a
 * hypothesis/metric pair with a fixed-effect inverse-variance weighted mean,
 * then asks the question the pooled number always tempts people to skip: do
 * these runs belong in the same sentence at all? Cochran's Q and I² answer
 * that, and the plain-language reading refuses to launder heterogeneity into
 * a tidy average — a pooled effect over disagreeing runs is reported as
 * untrustworthy, not as consensus.
 *
 * Per-run sampling variances are resolved in priority order:
 *
 *  1. explicit `standardError` — full caller control;
 *  2. `comparison.effect.ci` — the standardised-effect interval Pulse's own
 *     comparators ship (`standardisedDifferenceCi`), so a stock
 *     `ExperimentResult` wires in correctly with no extra fields;
 *  3. `differenceCi` — the raw-metric interval, usable two ways: with a
 *     supplied `pooledSd` (effect and SE both divided by it, per
 *     "effect / pooled SD"), or, when no SD exists, the width itself stands
 *     in for the SD (`sd ≈ (high−low)/(2×1.96)`) and the run contributes one
 *     unit-weight pseudo-observation — because a CI width alone cannot
 *     identify both the scale and the precision of an effect, and pretending
 *     otherwise would invent certainty.
 */

import type { ExperimentVerdict } from "./analysis.js";

/** Two-sided 95% normal quantile, matching statistics/comparisons.ts. */
const Z_95 = 1.959963984540054;

/** A confidence interval on any scale — structural, so existing results fit. */
interface IntervalLike {
  low: number;
  high: number;
}

/**
 * One run's contribution. A stock `ExperimentResult` satisfies this shape
 * as-is (observedEffect is already standardised; comparison carries the
 * standardised-effect CI). The extra fields exist for imported results.
 */
export interface MetaRun {
  experimentId: string;
  /** Standardised effect (SD units), or raw units when `pooledSd` divides it. */
  observedEffect: number;
  /** Explicit sampling SE of the standardised effect; overrides derivation. */
  standardError?: number;
  /** Pooled SD used to standardise a raw-unit effect ("effect / pooled SD"). */
  pooledSd?: number;
  /** Raw-metric mean-difference interval (ExperimentResult.differenceCi). */
  differenceCi?: IntervalLike | null;
  /** Stock comparison object; its `effect.ci` is the preferred variance source. */
  comparison?: { effect?: { value?: number; ci?: IntervalLike | null } | null } | null;
}

export interface MetaWeight {
  experimentId: string;
  effect: number;
  standardError: number;
  weight: number;
}

export interface SkippedRun {
  experimentId: string;
  reason: string;
}

export interface MetaAnalysis {
  /** Number of runs actually pooled. */
  k: number;
  included: string[];
  skipped: SkippedRun[];
  pooledEffect: number;
  se: number;
  ci95: { low: number; high: number };
  /** Cochran's Q statistic. */
  q: number;
  df: number;
  /** Heterogeneity as a share of total variation (Higgins cutoffs .25/.5/.75). */
  i2: number;
  weights: MetaWeight[];
  directionConsistent: boolean;
  reading: string;
}

function usableInterval(ci: IntervalLike | null | undefined): ci is IntervalLike {
  return (
    !!ci &&
    Number.isFinite(ci.low) &&
    Number.isFinite(ci.high) &&
    ci.high > ci.low
  );
}

/**
 * Resolves one run's standardised effect and sampling variance, or a skip
 * reason. See the module header for the derivation order and its rationale.
 */
function resolveRun(run: MetaRun): { effect: number; se: number } | { skipReason: string } {
  if (!Number.isFinite(run.observedEffect)) {
    return { skipReason: "no finite observed effect" };
  }
  const pooledSd = run.pooledSd;
  if (pooledSd !== undefined && (!Number.isFinite(pooledSd) || pooledSd <= 0)) {
    return { skipReason: "pooledSd must be a positive finite number" };
  }

  if (run.standardError !== undefined) {
    if (!Number.isFinite(run.standardError) || run.standardError <= 0) {
      return { skipReason: "explicit standard error was not positive and finite" };
    }
    return { effect: run.observedEffect / (pooledSd ?? 1), se: run.standardError };
  }

  const effectCi = run.comparison?.effect?.ci;
  if (usableInterval(effectCi)) {
    return { effect: run.observedEffect, se: (effectCi.high - effectCi.low) / (2 * Z_95) };
  }

  if (usableInterval(run.differenceCi)) {
    const width = run.differenceCi!.high - run.differenceCi!.low;
    const seRaw = width / (2 * Z_95);
    if (pooledSd !== undefined) {
      return { effect: run.observedEffect / pooledSd, se: seRaw / pooledSd };
    }
    // No external SD: the width stands in for it, leaving this run one unit
    // of information (see module header) rather than dropping real data.
    return { effect: run.observedEffect / seRaw, se: 1 };
  }

  return { skipReason: "no usable interval to derive a sampling variance from" };
}

/**
 * Pools repeated runs sharing a hypothesis/metric pair. Guards: fewer than
 * two *usable* runs throws (naming every skip reason); non-positive or
 * non-finite variances are skipped, never weighted. Fixed-effect throughout —
 * random-effects estimation would add a between-run variance estimated from
 * two or three points, which is decoration, not correction; heterogeneity is
 * surfaced honestly instead.
 */
export function metaAnalyse(runs: readonly MetaRun[], opts: { label?: string } = {}): MetaAnalysis {
  const skipped: SkippedRun[] = [];
  const pooled: MetaWeight[] = [];

  for (const run of runs) {
    const resolved = resolveRun(run);
    if ("skipReason" in resolved) {
      skipped.push({ experimentId: run.experimentId, reason: resolved.skipReason });
      continue;
    }
    pooled.push({
      experimentId: run.experimentId,
      effect: resolved.effect,
      standardError: resolved.se,
      weight: 1 / (resolved.se * resolved.se),
    });
  }

  const label = opts.label ? `${opts.label}: ` : "";
  if (pooled.length < 2) {
    const why = skipped.map((skip) => `${skip.experimentId} (${skip.reason})`).join("; ");
    throw new Error(
      `Meta-analysis needs at least two usable runs, got ${pooled.length}` +
        (skipped.length > 0 ? `. Skipped: ${why}.` : "."),
    );
  }

  const weightSum = pooled.reduce((sum, entry) => sum + entry.weight, 0);
  const pooledEffect = pooled.reduce((sum, entry) => sum + entry.weight * entry.effect, 0) / weightSum;
  const se = Math.sqrt(1 / weightSum);

  // Cochran's Q and I²: how much the runs disagree beyond their own intervals.
  const df = pooled.length - 1;
  let q = 0;
  for (const entry of pooled) q += entry.weight * (entry.effect - pooledEffect) ** 2;
  const i2 = !Number.isFinite(q) || q <= df ? 0 : Math.min(1, (q - df) / q);

  const effects = pooled.map((entry) => entry.effect);
  const directionConsistent = effects.every((effect) => effect > 0) || effects.every((effect) => effect < 0);
  const fmt = (value: number): string => value.toFixed(2);
  const ciText = `95% CI ${fmt(pooledEffect - Z_95 * se)} to ${fmt(pooledEffect + Z_95 * se)}`;

  let reading: string;
  if (i2 >= 0.75) {
    reading =
      `${label}k=${pooled.length} runs are heterogeneous (I²=${Math.round(i2 * 100)}%) — the pooled value of ` +
      `${fmt(pooledEffect)} is not trustworthy; compare the individual runs instead.`;
  } else if (i2 >= 0.25) {
    reading =
      `${label}k=${pooled.length} runs pool to ${fmt(pooledEffect)} (${ciText}), but I²=${Math.round(i2 * 100)}% means ` +
      `real variation between runs — read the pooled value as indicative, not established.`;
  } else {
    reading =
      `${label}k=${pooled.length} runs, ${directionConsistent ? "consistent direction" : "mixed directions"}, ` +
      `pooled d=${fmt(pooledEffect)} (${ciText}); little variation between runs.`;
  }

  return {
    k: pooled.length,
    included: pooled.map((entry) => entry.experimentId),
    skipped,
    pooledEffect,
    se,
    ci95: { low: pooledEffect - Z_95 * se, high: pooledEffect + Z_95 * se },
    q,
    df,
    i2,
    weights: pooled,
    directionConsistent,
    reading,
  };
}

export interface RunsComparison {
  k: number;
  effects: number[];
  /** Share of runs pointing the same way as the majority. */
  signAgreement: number;
  spread: number;
  directionConsistent: boolean;
  reading: string;
}

/**
 * Quick side-by-side of repeated runs of the same design, before any pooling:
 * do they point the same way, and how tightly? Runs without a finite effect
 * are ignored (an invalid run has nothing to compare). Needs at least one.
 */
export function compareRuns(
  runs: readonly { experimentId: string; observedEffect: number; verdict?: ExperimentVerdict }[],
): RunsComparison {
  const effects = runs.filter((run) => Number.isFinite(run.observedEffect)).map((run) => run.observedEffect);
  if (effects.length === 0) throw new Error("compareRuns needs at least one run with a finite effect.");

  const positives = effects.filter((effect) => effect > 0).length;
  const negatives = effects.filter((effect) => effect < 0).length;
  const majority = Math.max(positives, negatives);
  const directionConsistent = positives === 0 || negatives === 0;
  const spread = Math.max(...effects) - Math.min(...effects);
  const list = effects.map((effect) => `${effect >= 0 ? "+" : ""}${effect.toFixed(2)}`).join(", ");

  const reading = directionConsistent
    ? `${effects.length} repeat run${effects.length === 1 ? "" : "s"}: effects ${list} — all in the same direction, spread ${spread.toFixed(2)}.`
    : `${effects.length} repeat runs: effects ${list} — they do not agree on direction, so treat the finding as fragile.`;

  return {
    k: effects.length,
    effects,
    signAgreement: effects.length > 0 ? majority / effects.length : 0,
    spread,
    directionConsistent,
    reading,
  };
}
