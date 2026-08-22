/**
 * Association-discovery detectors.
 *
 * The main engine answers five question shapes, all essentially linear or
 * two-group comparisons. These detectors cover shapes the engine structurally
 * cannot see: (1) monotonic-but-nonlinear — "more X, consistently more Y, but
 * not linearly", which Pearson can miss entirely while Kendall's tau sees it;
 * (2) dose-response — does the outcome move stepwise through exposure tiers,
 * or is the "trend" one lucky bucket; (3) interaction — an exposure that helps
 * one subgroup and not another averages into a misleading single number;
 * (4) effect stability — an average of +2 built from +6 then -2 is not stable.
 *
 * Everything here is pure, deterministic, and refuses honestly: when the
 * sample cannot support the question the result carries `insufficient`
 * rather than a number pretending otherwise.
 *
 * WIRING STATUS (documented-only, deliberately): these detectors ship
 * standalone. Wiring them into `discoverRelationships` needs either new
 * candidate kinds or post-hoc enrichment — both risk disturbing a green suite
 * for no behavioural gain yet. The minimal seam when wanted:
 *
 *   // ASSOCIATIONS: DiscoveryOptions — associationChecks?: boolean;
 *   // ASSOCIATIONS: end of discoverRelationships, before findings.sort —
 *   // if (options.associationChecks) { enrich(evaluated) -> findings/rejected }
 */

import { assertFinite, mean, quantile } from "../statistics/descriptive.js";
import { normalCdf, tTwoSidedP } from "../statistics/distributions.js";
import { pearson, solveLeastSquares } from "../statistics/correlation.js";
import { createRng } from "../statistics/random.js";

// --- 1. Monotonic association (Kendall tau vs Pearson r) -------------------

/**
 * Local Kendall tau-b despite `mannKendall` in timeseries/trend.ts: that
 * function tests ONE series against its own sequence order (trend over time);
 * association needs tau-b between TWO paired series — concordant/discordant
 * pairs across both coordinates, tie-corrected in each.
 */
export function kendallTauB(
  x: readonly number[],
  y: readonly number[],
): { tau: number; pValue: number } {
  assertFinite(x, "x");
  assertFinite(y, "y");
  const n = x.length;
  if (n !== y.length) throw new Error("kendallTauB requires equal-length series");
  if (n < 2) return { tau: NaN, pValue: NaN };

  let s = 0;
  for (let i = 0; i < n - 1; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      s += Math.sign(x[j]! - x[i]!) * Math.sign(y[j]! - y[i]!);
    }
  }

  // Tied pairs support neither concordance nor discordance; uncorrected they
  // silently shrink |tau| and inflate the test statistic. `tieTerm` gives the
  // tau-b denominator term C(t,2) and the Var(S) correction t(t-1)(2t+5).
  const countsOf = (values: readonly number[]): Map<number, number> => {
    const counts = new Map<number, number>();
    for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
    return counts;
  };
  const tieTerm = (values: readonly number[], cubic: boolean): number => {
    let term = 0;
    for (const t of countsOf(values).values()) if (t > 1) term += cubic ? t * (t - 1) * (2 * t + 5) : (t * (t - 1)) / 2;
    return term;
  };

  const pairTotal = (n * (n - 1)) / 2;
  const denomX = pairTotal - tieTerm(x, false);
  const denomY = pairTotal - tieTerm(y, false);
  if (denomX <= 0 || denomY <= 0) return { tau: 0, pValue: 1 };

  // Standard large-sample Var(S), tie-corrected per series. Cross-series
  // joint ties are rare on continuous daily data; omitting them is negligible.
  const variance = (n * (n - 1) * (2 * n + 5) - tieTerm(x, true) - tieTerm(y, true)) / 18;
  const tau = s / Math.sqrt(denomX * denomY);
  if (!(variance > 0)) return { tau, pValue: 1 };

  // Continuity correction toward zero, mirroring mannKendall.
  const z = s > 0 ? (s - 1) / Math.sqrt(variance) : s < 0 ? (s + 1) / Math.sqrt(variance) : 0;
  return { tau, pValue: Math.min(1, 2 * (1 - normalCdf(Math.abs(z)))) };
}

/** Thresholds for calling an association monotone-but-not-linear. */
export const MONOTONIC_THRESHOLDS = {
  minimumN: 12,
  tauThreshold: 0.3,
  pearsonCeiling: 0.15,
  alpha: 0.05,
} as const;

export interface MonotonicAssociationResult {
  n: number;
  pearsonR: number;
  kendallTau: number;
  tauPValue: number;
  /** Ranks move together strongly while the straight-line fit stays weak. */
  monotonicButNonlinear: boolean;
  reading: string;
  insufficient?: string;
}

function emptyMonotonic(n: number, reason: string): MonotonicAssociationResult {
  return { n, pearsonR: NaN, kendallTau: NaN, tauPValue: NaN, monotonicButNonlinear: false, reading: reason, insufficient: reason };
}

export interface MonotonicOptions {
  minimumN?: number;
  tauThreshold?: number;
  pearsonCeiling?: number;
  alpha?: number;
}

/**
 * Flag rule (defaults in MONOTONIC_THRESHOLDS): n >= 12, |tau| >= 0.30, tau
 * significant at alpha 0.05, and |r| < 0.15 — together implying Pearson is
 * less than half the rank association: much weaker, not merely smaller.
 */
export function checkMonotonicAssociation(
  outcome: readonly number[],
  exposure: readonly number[],
  options: MonotonicOptions = {},
): MonotonicAssociationResult {
  const minimumN = options.minimumN ?? MONOTONIC_THRESHOLDS.minimumN;
  const tauThreshold = options.tauThreshold ?? MONOTONIC_THRESHOLDS.tauThreshold;
  const pearsonCeiling = options.pearsonCeiling ?? MONOTONIC_THRESHOLDS.pearsonCeiling;
  const alpha = options.alpha ?? MONOTONIC_THRESHOLDS.alpha;

  if (outcome.length !== exposure.length) {
    throw new Error("checkMonotonicAssociation requires equal-length series");
  }
  const n = outcome.length;
  // Below the sample floor even a strong-looking tau is one unusual week
  // wearing a costume; refuse rather than report.
  if (n < minimumN) {
    return emptyMonotonic(n, `Only ${n} paired days; the monotonic check needs at least ${minimumN}`);
  }

  const linear = pearson(exposure, outcome);
  if (linear.insufficient === "One series is constant") {
    return emptyMonotonic(n, "One series is constant; a monotone association is not defined");
  }
  if (linear.insufficient) return emptyMonotonic(n, linear.insufficient);

  const kendall = kendallTauB(exposure, outcome);

  const monotonicButNonlinear =
    n >= minimumN &&
    Math.abs(kendall.tau) >= tauThreshold &&
    kendall.pValue <= alpha &&
    Math.abs(linear.r) < pearsonCeiling;

  const direction = kendall.tau > 0 ? "more" : "less";
  let reading: string;
  if (monotonicButNonlinear) {
    reading = `Ranks move together (${direction} exposure tends to mean ${direction} outcome) but the straight line misses: ` +
      `the association is monotone but not linear (Kendall tau ${kendall.tau.toFixed(2)} vs Pearson r ${linear.r.toFixed(2)}).`;
  } else if (Math.abs(kendall.tau) >= tauThreshold && Math.abs(linear.r) >= pearsonCeiling) {
    reading = `A conventional linear association explains this pattern (r = ${linear.r.toFixed(2)}, tau = ${kendall.tau.toFixed(2)}); no separate nonlinear story is needed.`;
  } else {
    reading = `No consistent monotone association detected (tau = ${kendall.tau.toFixed(2)}, p = ${kendall.pValue.toFixed(3)}, r = ${linear.r.toFixed(2)}).`;
  }

  return { n, pearsonR: linear.r, kendallTau: kendall.tau, tauPValue: kendall.pValue, monotonicButNonlinear, reading };
}

// --- 2. Dose-response across exposure tiers -------------------------------

export interface DoseBucket {
  index: number;
  label: string;
  range: { low: number; high: number };
  n: number;
  meanOutcome: number;
}

export interface DoseResponseResult {
  buckets: DoseBucket[];
  n: number;
  /** Outcome change per tier step, from OLS of outcome on tier rank. */
  trendSlope: number;
  contrastP: number;
  /** Bucket means never reverse direction between adjacent tiers. */
  monotone: boolean;
  reading: string;
  insufficient?: string;
}

function emptyDoseResponse(reason: string): DoseResponseResult {
  return { buckets: [], n: 0, trendSlope: NaN, contrastP: NaN, monotone: false, reading: reason, insufficient: reason };
}

export interface DoseResponseOptions {
  /** Number of exposure tiers: 3 (terciles) or 4 (quartiles). */
  tiers?: 3 | 4;
  /** Every tier must hold at least this many days or the check refuses. */
  minPerTier?: number;
}

/**
 * Buckets exposure into terciles/quartiles by quantile cutpoints, then asks
 * whether the outcome steps up (or down) across tiers. The contrast regresses
 * raw per-day outcome on tier rank (0,1,2...) rather than comparing k bucket
 * means alone: every day contributes to the residual variance, which separates
 * a real trend test from fitting three points and calling it significant.
 */
export function doseResponse(
  exposure: readonly number[],
  outcome: readonly number[],
  options: DoseResponseOptions = {},
): DoseResponseResult {
  const tierCount = options.tiers ?? 3;
  const minPerTier = options.minPerTier ?? 5;

  if (exposure.length !== outcome.length) {
    throw new Error("doseResponse requires equal-length series");
  }
  const n = exposure.length;
  if (tierCount < 2) return emptyDoseResponse(`Unsupported tier count ${tierCount}`);
  if (n < tierCount * minPerTier) {
    return emptyDoseResponse(`Only ${n} paired days; a ${tierCount}-tier dose-response needs at least ${tierCount * minPerTier}`);
  }
  assertFinite(exposure, "exposure");
  assertFinite(outcome, "outcome");
  if (quantile(exposure, 1) === quantile(exposure, 0)) {
    return emptyDoseResponse("Exposure has no variation to bucket");
  }

  // Quantile cutpoints (type-7, matching descriptive.quantile elsewhere).
  const cuts: number[] = [];
  for (let k = 1; k < tierCount; k += 1) cuts.push(quantile(exposure, k / tierCount));

  // Ties land in the lower tier: deterministic, and a cutpoint value is
  // evidence about the boundary, not the next tier.
  const tierOf = (value: number): number => {
    let idx = 0;
    while (idx < tierCount - 1 && value > cuts[idx]!) idx += 1;
    return idx;
  };
  const tierOutcome: number[][] = Array.from({ length: tierCount }, () => []);
  const tierExposure: number[][] = Array.from({ length: tierCount }, () => []);
  const tierRank = new Array<number>(n);
  for (let i = 0; i < n; i += 1) {
    const idx = tierOf(exposure[i]!);
    tierRank[i] = idx;
    tierOutcome[idx]!.push(outcome[i]!);
    tierExposure[idx]!.push(exposure[i]!);
  }

  if (tierOutcome.some((values) => values.length < minPerTier)) {
    const sizes = tierOutcome.map((values) => values.length).join("/");
    return emptyDoseResponse(`A tier holds fewer than ${minPerTier} days (${sizes}); dose tiers this thin manufacture step effects from noise`);
  }

  const buckets: DoseBucket[] = tierOutcome.map((values, index) => ({
    index,
    label: `tier ${index + 1} of ${tierCount}`,
    range: { low: Math.min(...tierExposure[index]!), high: Math.max(...tierExposure[index]!) },
    n: values.length,
    meanOutcome: mean(values),
  }));

  const design = tierRank.map((rank) => [1, rank]);
  const coefficients = solveLeastSquares(design, [...outcome]);
  const slope = coefficients[1]!;
  const fitted = design.map((row) => row[0]! * coefficients[0]! + row[1]! * slope);
  const residualSs = outcome.reduce((total, value, i) => total + (value - fitted[i]!) ** 2, 0);
  const df = n - 2;

  const meanRank = mean(tierRank);
  const rankSs = tierRank.reduce((total, rank) => total + (rank - meanRank) ** 2, 0);

  let contrastP: number;
  if (df <= 0 || rankSs === 0) {
    contrastP = NaN;
  } else if (residualSs <= 1e-12) {
    // Perfect fit: nonzero slope leaves no doubt about direction; a zero
    // slope on zero residuals means there was never anything to test.
    contrastP = slope === 0 ? 1 : 0;
  } else {
    const seSlope = Math.sqrt(residualSs / df / rankSs);
    contrastP = tTwoSidedP(slope / seSlope, df);
  }

  // Adjacent tiers must not reverse: a U-shape fails even with a significant
  // overall slope, because "more helps then harms" is actionable differently.
  const EPSILON = 1e-12;
  const diffs = buckets.slice(1).map((b, i) => b.meanOutcome - buckets[i]!.meanOutcome);
  const rising = diffs.every((d) => d >= -EPSILON);
  const falling = diffs.every((d) => d <= EPSILON);
  const monotone = rising || falling;

  const significant = Number.isFinite(contrastP) && contrastP <= 0.05;
  const pText = Number.isFinite(contrastP) ? contrastP.toPrecision(3) : "not estimable";
  let reading: string;
  if (significant && monotone && slope > 0) {
    reading =
      `The outcome rises stepwise with exposure (tier means ${buckets[0]!.meanOutcome.toFixed(2)} -> ` +
      `${buckets[tierCount - 1]!.meanOutcome.toFixed(2)}, slope ${slope.toFixed(3)} per tier, p = ${pText})`;
  } else if (significant && monotone && slope < 0) {
    reading = `The outcome falls stepwise as exposure rises (slope ${slope.toFixed(3)} per tier, p = ${pText})`;
  } else if (significant && !monotone) {
    reading =
      `There is an overall trend (p = ${pText}) but the tier means are not monotone, so this is not a clean dose-response`;
  } else if (monotone) {
    reading = `The tier means point one way but the trend is not statistically clear (p = ${pText}); treat as suggestive only`;
  } else {
    reading = `No clear dose-response pattern: tier means do not move consistently as exposure rises (p = ${pText})`;
  }

  return { buckets, n, trendSlope: slope, contrastP, monotone, reading };
}

// --- 3. Interaction between an exposure and a binary attribute ------------

export interface InteractionCells {
  /** Attribute absent: outcome values with exposure present / absent. */
  aExposed: readonly number[];
  aUnexposed: readonly number[];
  /** Attribute present: outcome values with exposure present / absent. */
  bExposed: readonly number[];
  bUnexposed: readonly number[];
}

export interface InteractionResult {
  n: number;
  effectA: number;
  effectB: number;
  differenceOfDifferences: number;
  interactionP: number;
  heterogeneous: boolean;
  reading: string;
  permutations: number;
  insufficient?: string;
}

function emptyInteraction(reason: string, permutations: number): InteractionResult {
  return {
    n: 0, effectA: NaN, effectB: NaN, differenceOfDifferences: NaN,
    interactionP: NaN, heterogeneous: false, reading: reason, permutations, insufficient: reason,
  };
}

const cellMeanDiff = (exposed: readonly number[], unexposed: readonly number[]): number =>
  mean([...exposed]) - mean([...unexposed]);

export interface InteractionOptions {
  /** Permutation resamples; 500 keeps the p-value floor near 1/501 ≈ 0.002. */
  permutations?: number;
  seed?: number | string;
  /** Smallest cell that supports a mean comparison. */
  minPerCell?: number;
  alpha?: number;
}/**
 * Tests whether the exposure's effect differs between two subgroups. The
 * permutation shuffles exposure labels WITHIN each subgroup rather than
 * globally: global shuffling would also break the subgroup main effects, so
 * main-effect differences would leak into the null distribution of the
 * difference-of-differences. Stratified shuffling isolates exactly the
 * quantity being tested.
 */
export function testInteraction(
  cells: InteractionCells,
  options: InteractionOptions = {},
): InteractionResult {
  const permutations = options.permutations ?? 500;
  const minPerCell = options.minPerCell ?? 8;
  const alpha = options.alpha ?? 0.05;
  const rng = createRng(options.seed ?? "pulse-interaction");

  const sizes = [cells.aExposed.length, cells.aUnexposed.length, cells.bExposed.length, cells.bUnexposed.length];
  if (sizes.some((size) => size < minPerCell)) {
    return emptyInteraction(`Interaction needs at least ${minPerCell} observations per cell (have ${sizes.join("/")})`, permutations);
  }
  for (const [name, values] of Object.entries(cells)) {
    assertFinite(values, name);
  }

  const effectA = cellMeanDiff(cells.aExposed, cells.aUnexposed);
  const effectB = cellMeanDiff(cells.bExposed, cells.bUnexposed);
  const observed = effectB - effectA;

  const permuteStratum = (exposed: readonly number[], unexposed: readonly number[]): number => {
    const pool = [...exposed, ...unexposed];
    const shuffled = rng.shuffle(pool);
    return mean(shuffled.slice(0, exposed.length)) - mean(shuffled.slice(exposed.length));
  };

  let atLeastAsExtreme = 0;
  for (let it = 0; it < permutations; it += 1) {
    const dodPerm = permuteStratum(cells.bExposed, cells.bUnexposed) - permuteStratum(cells.aExposed, cells.aUnexposed);
    if (Math.abs(dodPerm) >= Math.abs(observed) - 1e-12) atLeastAsExtreme += 1;
  }
  // +1 in numerator and denominator: the observed arrangement is itself a
  // valid permutation, keeping the p-value strictly above zero.
  const interactionP = (atLeastAsExtreme + 1) / (permutations + 1);
  const heterogeneous = interactionP <= alpha;

  const reading = heterogeneous
    ? `The effect differs between subgroups: ${effectB.toFixed(2)} when the attribute is present vs ${effectA.toFixed(2)} without it (difference of differences ${observed.toFixed(2)}, permutation p = ${interactionP.toPrecision(3)})`
    : `No credible difference in effect between subgroups (difference of differences ${observed.toFixed(2)}, permutation p = ${interactionP.toPrecision(3)})`;

  const n = sizes.reduce((total, size) => total + size, 0);
  return { n, effectA, effectB, differenceOfDifferences: observed, interactionP, heterogeneous, reading, permutations };
}

// --- 4. Heterogeneous-effect stability over time ---------------------------

const SEGMENT_LABELS: Record<number, readonly string[]> = {
  2: ["first half", "second half"],
  3: ["first third", "middle third", "final third"],
  4: ["first quarter", "second quarter", "third quarter", "final quarter"],
};

/** Segment effect magnitudes within this factor of each other read as stable. */
export const STABLE_SPREAD_MAX = 2;

export interface SegmentEffect {
  label: string;
  n: number;
  /** Mean per-day effect inside the segment. */
  effect: number;
}

export interface HeterogeneityResult {
  segmentEffects: SegmentEffect[];
  /** Max magnitude over min; NaN when no segment effect is alive. */
  spreadRatio: number;
  consistentDirection: boolean;
  verdict: string;
  insufficient?: string;
}

function emptyHeterogeneity(reason: string): HeterogeneityResult {
  return { segmentEffects: [], spreadRatio: NaN, consistentDirection: false, verdict: reason, insufficient: reason };
}
export interface HeterogeneityOptions {
  /** Split the period into 2 halves, 3 thirds or 4 quarters. */
  segments?: 2 | 3 | 4;
  /** Fewest per-day effects a segment may hold. */
  minPerSegment?: number;
}

/**
 * Splits a run of per-day effects into consecutive time blocks and asks
 * whether the effect survives everywhere. Feeds the honesty layer behind
 * "works on some weeks, not others": a pooled average can look respectable
 * while the underlying effect is switching on and off.
 */
export function heterogeneousStability(
  perDayEffects: readonly number[],
  options: HeterogeneityOptions = {},
): HeterogeneityResult {
  const segmentCount = options.segments ?? 2;
  const minPerSegment = options.minPerSegment ?? 4;
  const labels = SEGMENT_LABELS[segmentCount];

  if (!labels) return emptyHeterogeneity(`Unsupported segment count ${segmentCount}`);
  assertFinite(perDayEffects, "perDayEffects");

  if (perDayEffects.length < segmentCount * minPerSegment) {
    return emptyHeterogeneity(`Only ${perDayEffects.length} daily effects; splitting into ${segmentCount} needs at least ${segmentCount * minPerSegment} (${minPerSegment} per segment)`);
  }

  const segmentEffects: SegmentEffect[] = [];
  for (let s = 0; s < segmentCount; s += 1) {
    const start = Math.floor((s * perDayEffects.length) / segmentCount);
    const end = Math.floor(((s + 1) * perDayEffects.length) / segmentCount);
    const slice = perDayEffects.slice(start, end);
    segmentEffects.push({ label: labels[s]!, n: slice.length, effect: mean(slice) });
  }
  // Magnitudes use an epsilon floor: an effect of 1e-15 next to one of 5 is
  // "nothing vs something", not a ratio of 5e14.
  const EPSILON = 1e-9;
  const magnitudes = segmentEffects.map((segment) => Math.abs(segment.effect));
  const maxMagnitude = Math.max(...magnitudes);
  const alive = magnitudes.filter((m) => m > EPSILON);
  const spreadRatio = alive.length === 0 || maxMagnitude <= EPSILON ? NaN : maxMagnitude / Math.min(...alive);

  const signOf = (effect: number): number => (Math.abs(effect) <= EPSILON ? 0 : Math.sign(effect));
  const signs = segmentEffects.map((segment) => signOf(segment.effect));
  const consistentDirection = signs.every((sign) => sign !== 0) && new Set(signs).size === 1;

  let verdict: string;
  if (alive.length === 0) {
    verdict = "No measurable effect in any period";
  } else if (!consistentDirection) {
    verdict = "The effect reverses between periods — it works at some times and not others";
  } else if (spreadRatio > STABLE_SPREAD_MAX) {
    verdict = `Same direction throughout but much stronger in some periods (largest segment is ${spreadRatio.toFixed(1)}x the smallest)`;
  } else {
    verdict = "The effect is stable across the period";
  }

  return { segmentEffects, spreadRatio, consistentDirection, verdict };
}
