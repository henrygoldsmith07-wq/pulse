/**
 * Analytics rigour pack.
 *
 * Four independent checks aimed at the ways an N-of-1 "discovery" is most
 * often wrong for reasons an ordinary p-value never notices:
 *
 *   1. placeboPermutationTest — does the observed exposure timing beat random
 *      timings? A nonparametric arbiter that complements the parametric
 *      p-value; it never replaces it.
 *   2. negativeOutcomeCheck   — if a behaviour also "predicts" outcomes it has
 *      no plausible route to, the association is probably confounded.
 *   3. detectPseudoreplication— repeated same-day measures pooled as if they
 *      were independent inflate every sample size and shrink every p-value.
 *   4. detectMetricLeakage    — an exposure recorded after the outcome it
 *      claims to explain cannot have caused it; those rows are noise at best.
 *
 * None of these decide anything on their own. Each returns structured facts
 * with its thresholds stated next to the numbers, so the discovery layer —
 * and eventually the user — can weigh them rather than trust them blind.
 */

import type { PulseEvent } from "../events/schema.js";
import { aggregate, observationsFor } from "../metrics/compute.js";
import type { MetricRegistry } from "../metrics/registry.js";
import { pearson, type CorrelationResult } from "../statistics/correlation.js";
import { stdDev } from "../statistics/descriptive.js";
import { createRng } from "../statistics/random.js";
import { MINIMUM_SAMPLE_THRESHOLDS } from "../statistics/safeguards.js";

// --------------------------------------------------------------------------------------
// 1. Placebo permutation test
// --------------------------------------------------------------------------------------

export interface PlaceboPermutationOptions {
  iterations?: number;
  seed?: number | string;
  /** Fewer exposed or unexposed days than this and no permutation is run. */
  minSampleSize?: number;
  /** Outcome variance below this means there is nothing to explain. */
  minOutcomeVariance?: number;
}

export interface PlaceboPermutationResult {
  /** The statistic computed on the real exposure assignment. */
  observedStat: number;
  /**
   * Share of permuted assignments whose statistic was at least as extreme
   * (two-sided), with the +1 correction so p is never exactly zero.
   */
  empiricalP: number;
  permutations: number;
  exposedDays: number;
  unexposedDays: number;
  /** Present only when a guard refused to run the test. */
  skippedReason?: string;
}

/**
 * Permutation test over exposure *timing*.
 *
 * The question it answers: "would a statistic this large arise just by
 * shuffling which days count as exposed?" If random timings routinely beat or
 * match the real one, the parametric p-value — which assumes exchangeability
 * and a specific sampling distribution — is flattering the result.
 *
 * This complements, never replaces, the parametric test reported alongside a
 * finding: the two make different assumptions, agreement between them is the
 * signal, and disagreement is a reason to look again rather than to quietly
 * quote whichever one is smaller.
 */
export function placeboPermutationTest(
  exposure: readonly number[],
  outcome: readonly number[],
  statistic: (exposedOutcomes: readonly number[], unexposedOutcomes: readonly number[]) => number,
  options: PlaceboPermutationOptions = {},
): PlaceboPermutationResult {
  const iterations = Math.max(1, Math.floor(options.iterations ?? 2000));
  const minSampleSize = options.minSampleSize ?? 3;
  const minOutcomeVariance = options.minOutcomeVariance ?? 1e-12;

  if (exposure.length !== outcome.length) {
    throw new Error("placeboPermutationTest requires equal-length exposure and outcome series");
  }

  let exposedCount = 0;
  for (let i = 0; i < exposure.length; i += 1) {
    const label = exposure[i]!;
    if (label !== 0 && label !== 1) {
      throw new Error(`Exposure labels must be exactly 0 or 1 (received ${String(label)} at index ${i})`);
    }
    if (!Number.isFinite(outcome[i]!)) {
      throw new Error(`Outcome series must be finite (index ${i})`);
    }
    if (label === 1) exposedCount += 1;
  }
  const unexposedCount = outcome.length - exposedCount;

  const skipped = (reason: string): PlaceboPermutationResult => ({
    observedStat: NaN,
    empiricalP: NaN,
    permutations: 0,
    exposedDays: exposedCount,
    unexposedDays: unexposedCount,
    skippedReason: reason,
  });

  if (exposedCount < minSampleSize || unexposedCount < minSampleSize) {
    return skipped(
      `Need at least ${minSampleSize} exposed and ${minSampleSize} unexposed days (received ${exposedCount} and ${unexposedCount})`,
    );
  }
  // A constant outcome makes every timing equally good; permuting would turn
  // rounding noise into a confident p-value of exactly 1/(N+1).
  const variance = stdDev(outcome) ** 2;
  if (!(variance >= minOutcomeVariance)) {
    return skipped("Outcome series is constant — no timing can beat any other");
  }

  const exposedValues: number[] = [];
  const unexposedValues: number[] = [];
  for (let i = 0; i < exposure.length; i += 1) {
    (exposure[i] === 1 ? exposedValues : unexposedValues).push(outcome[i]!);
  }

  const observedStat = statistic(exposedValues, unexposedValues);
  if (!Number.isFinite(observedStat)) {
    return skipped("Statistic is not finite on the observed assignment");
  }

  const rng = createRng(options.seed ?? "pulse-placebo");
  let atLeastAsExtreme = 0;
  for (let it = 0; it < iterations; it += 1) {
    // Shuffling the outcomes while holding group sizes fixed preserves the
    // value distribution exactly and destroys only the timing — precisely the
    // null "the labels carry no information".
    const shuffled = rng.shuffle(outcome);
    const permutedStat = statistic(shuffled.slice(0, exposedCount), shuffled.slice(exposedCount));
    if (Math.abs(permutedStat) >= Math.abs(observedStat) - 1e-12) atLeastAsExtreme += 1;
  }
  // +1 in both terms: the observed arrangement is itself a valid permutation,
  // matching the convention in statistics/random.ts.
  const empiricalP = (atLeastAsExtreme + 1) / (iterations + 1);

  return { observedStat, empiricalP, permutations: iterations, exposedDays: exposedCount, unexposedDays: unexposedCount };
}

// --------------------------------------------------------------------------------------
// 2. Negative-outcome check
// --------------------------------------------------------------------------------------

/** Default suspicion threshold for |r| against negative controls. */
const DEFAULT_NEGATIVE_CONTROL_R_THRESHOLD = 0.3;

export interface NegativeOutcomeCheckOptions {
  /** |r| above this (with adequate n) marks a control as suspicious. */
  maxAbsoluteCorrelation?: number;
  /** Aligned days below this and the check abstains rather than clears. */
  minimumAlignedDays?: number;
}

export interface NegativeControlAssociation {
  metricId: string;
  metricName: string;
  correlation: CorrelationResult;
  alignedDays: number;
  adequatelyPowered: boolean;
  suspicious: boolean;
  /** Deterministic sentence explaining the verdict. */
  reason: string;
}

export interface NegativeOutcomeReport {
  exposureMetricId: string;
  controls: NegativeControlAssociation[];
  suspicious: boolean;
  maxAbsoluteCorrelation: number;
  minimumAlignedDays: number;
}

/**
 * Negative-control outcomes.
 *
 * The logic runs the opposite way to discovery: we pick outcomes the exposure
 * should NOT move — calendar free-blocks, day-of-week artefacts, anything
 * downstream of routine rather than biology — and ask whether it moves them
 * anyway. If your study-minutes metric correlates with how many free blocks
 * your calendar had, the "effect on accuracy" is probably scheduling, not
 * studying. One spurious control correlation is grounds for suspicion even
 * when the headline effect looked clean.
 *
 * The check abstains (never silently passes) when there are too few aligned
 * days to judge: absence of evidence here must not be booked as evidence of
 * absence of confounding.
 */
export function negativeOutcomeCheck(
  events: readonly PulseEvent[],
  registry: MetricRegistry,
  exposureMetricId: string,
  controlMetricIds: readonly string[],
  options: NegativeOutcomeCheckOptions = {},
): NegativeOutcomeReport {
  const maxAbsoluteCorrelation = options.maxAbsoluteCorrelation ?? DEFAULT_NEGATIVE_CONTROL_R_THRESHOLD;
  const minimumAlignedDays = options.minimumAlignedDays ?? MINIMUM_SAMPLE_THRESHOLDS.negativeControlDays;

  // registry.require throws on unknown ids, which is the right behaviour at
  // this boundary: a typo'd metric id must fail loudly, not become a silent
  // "no controls available".
  const exposureByDate = dailyValues(events, registry.require(exposureMetricId));

  const controls = controlMetricIds.map((metricId) => {
    const definition = registry.require(metricId);
    const controlByDate = dailyValues(events, definition);

    const sharedDates = [...exposureByDate.keys()].filter((date) => controlByDate.has(date)).sort();
    const alignedDays = sharedDates.length;
    const exposureAligned = sharedDates.map((date) => exposureByDate.get(date)!);
    const controlAligned = sharedDates.map((date) => controlByDate.get(date)!);

    const correlation = pearson(exposureAligned, controlAligned);
    const estimable = Number.isFinite(correlation.r);
    const adequatelyPowered = estimable && alignedDays >= minimumAlignedDays;
    const suspicious = adequatelyPowered && Math.abs(correlation.r) > maxAbsoluteCorrelation;

    let reason: string;
    if (!estimable) {
      reason = correlation.insufficient ?? "Association is not estimable on these days";
    } else if (!adequatelyPowered) {
      reason = `Only ${alignedDays} aligned day(s); need ${minimumAlignedDays} before this control can clear or condemn anything`;
    } else if (suspicious) {
      reason = `|r| = ${Math.abs(correlation.r).toFixed(2)} exceeds the suspicion threshold ${maxAbsoluteCorrelation} over ${alignedDays} days — this outcome should not track the exposure`;
    } else {
      reason = `|r| = ${Math.abs(correlation.r).toFixed(2)} within the threshold ${maxAbsoluteCorrelation} over ${alignedDays} days`;
    }

    return { metricId, metricName: definition.name, correlation, alignedDays, adequatelyPowered, suspicious, reason };
  });

  return {
    exposureMetricId,
    controls,
    suspicious: controls.some((control) => control.suspicious),
    maxAbsoluteCorrelation,
    minimumAlignedDays,
  };
}

/**
 * One value per local day using each metric's own declared aggregation.
 * Pairing raw event rows across metrics would weight busy days several times
 * over; pairing daily aggregates weights each day once, which is the unit the
 * rest of Pulse reasons in.
 */
function dailyValues(
  events: readonly PulseEvent[],
  definition: Parameters<typeof observationsFor>[1],
): Map<string, number> {
  const buckets = new Map<string, number[]>();
  for (const observation of observationsFor(events, definition)) {
    const bucket = buckets.get(observation.localDate);
    if (bucket) bucket.push(observation.value);
    else buckets.set(observation.localDate, [observation.value]);
  }
  const out = new Map<string, number>();
  for (const [date, values] of buckets) out.set(date, aggregate(values, definition.aggregation));
  return out;
}

// --------------------------------------------------------------------------------------
// 3. Pseudoreplication detection
// --------------------------------------------------------------------------------------

/** inflationRatio above this earns a warning ("~2" in the spec). */
const PSEUDOREPLICATION_INFLATION_THRESHOLD = 2;

export interface PseudoreplicationReport {
  totalRows: number;
  distinctDays: number;
  repeatsPerDayMax: number;
  /** totalRows / distinctDays; 1 means one row per day, 0 means no rows. */
  inflationRatio: number;
  /** Plain-language warning, or null when the ratio is unremarkable. */
  warning: string | null;
}

/**
 * Flags pooled intraday repeats masquerading as independent observations.
 *
 * Twelve flashcard reviews logged in one sitting share a mood, a topic and a
 * level of tiredness; counting them as twelve data points inflates n about
 * twelvefold and shrinks p-values far past what the information content
 * supports. The engine clusters by sitting before testing (see
 * metrics/compute.ts); this check exists for comparisons assembled elsewhere
 * that may have forgotten. It reports the arithmetic and lets the caller
 * decide — a ratio slightly above 1 from occasional double-logging is very
 * different from 6× pooling.
 */
export function detectPseudoreplication(rows: readonly { date: string }[]): PseudoreplicationReport {
  const countsByDay = new Map<string, number>();
  for (const row of rows) countsByDay.set(row.date, (countsByDay.get(row.date) ?? 0) + 1);

  const totalRows = rows.length;
  const distinctDays = countsByDay.size;
  const repeatsPerDayMax = distinctDays === 0 ? 0 : Math.max(...countsByDay.values());
  const inflationRatio = distinctDays === 0 ? 0 : totalRows / distinctDays;

  let warning: string | null = null;
  if (distinctDays > 0 && inflationRatio > PSEUDOREPLICATION_INFLATION_THRESHOLD) {
    warning =
      `${totalRows} measurements collapse onto ${distinctDays} days (up to ${repeatsPerDayMax} on one day). ` +
      "Same-day repeats share a mood, an energy level and a context, so they are not independent evidence. " +
      "Cluster to one value per day before trusting any sample size or p-value built on these rows.";
  }

  return { totalRows, distinctDays, repeatsPerDayMax, inflationRatio, warning };
}

// --------------------------------------------------------------------------------------
// 4. Metric leakage detection
// --------------------------------------------------------------------------------------

/** Share of leaking exposure rows below which leakage is called negligible. */
const LEAKAGE_TOLERANCE_SHARE = 0.02;

export interface TimestampedObservation {
  /** Local calendar day (YYYY-MM-DD) — the key both series are joined on. */
  date: string;
  /** ISO-8601 instant the observation was recorded. */
  occurredAt: string;
}

export interface MetricLeakageReport {
  /** Sorted dates on which at least one exposure row leaked. */
  leakingDates: string[];
  /** Fraction of exposure rows recorded after the same-day outcome. */
  shareOfExposureRows: number;
  /** Deterministic plain-language verdict. */
  verdict: string;
}

/**
 * Same-day temporal leakage.
 *
 * For an exposure row to support "this behaviour moved today's outcome", the
 * behaviour must have been recorded *before* the outcome it claims to
 * explain. An evening pill logged after the morning's mood reading cannot
 * have caused that reading; keeping such rows in a same-day analysis lets the
 * future "predict" the past, which flatters lag-zero correlations in either
 * direction. Equal timestamps are treated as not leaking — simultaneous
 * recording order carries no information.
 *
 * Day membership comes from the provided `date` keys rather than being
 * re-derived from the UTC instants: timestamps are UTC while local dates are
 * not, and re-deriving would silently move late-evening rows across days.
 */
export function detectMetricLeakage(
  exposureRows: readonly TimestampedObservation[],
  outcomeRows: readonly TimestampedObservation[],
): MetricLeakageReport {
  const outcomeTimesByDate = indexInstantsByDate(outcomeRows, "outcome");

  let leakingRows = 0;
  const leakingDates = new Set<string>();
  for (const row of exposureRows) {
    const instantMs = parseInstant(row.occurredAt, "exposure");
    assertLocalDate(row.date, "exposure");
    const sameDayOutcomes = outcomeTimesByDate.get(row.date) ?? [];
    if (sameDayOutcomes.some((outcomeMs) => outcomeMs < instantMs)) {
      leakingRows += 1;
      leakingDates.add(row.date);
    }
  }

  const shareOfExposureRows = exposureRows.length === 0 ? 0 : leakingRows / exposureRows.length;

  let verdict: string;
  if (leakingRows === 0) {
    verdict = "No leakage: every exposure observation precedes the same-day outcome it is paired with.";
  } else if (shareOfExposureRows <= LEAKAGE_TOLERANCE_SHARE) {
    verdict =
      `Negligible leakage (${leakingRows} of ${exposureRows.length} exposure rows, ${(shareOfExposureRows * 100).toFixed(1)}%) ` +
      "fall after the same-day outcome; treat those days cautiously but the series is usable.";
  } else {
    verdict =
      `Same-day leakage: ${(shareOfExposureRows * 100).toFixed(0)}% of exposure observations were recorded after the outcome ` +
      "they claim to explain. Those rows cannot support a causal direction — reverse causation or mis-timestamping is the better explanation.";
  }

  return { leakingDates: [...leakingDates].sort(), shareOfExposureRows, verdict };
}

function indexInstantsByDate(rows: readonly TimestampedObservation[], label: string): Map<string, number[]> {
  const byDate = new Map<string, number[]>();
  for (const row of rows) {
    const instantMs = parseInstant(row.occurredAt, label);
    assertLocalDate(row.date, label);
    const bucket = byDate.get(row.date);
    if (bucket) bucket.push(instantMs);
    else byDate.set(row.date, [instantMs]);
  }
  return byDate;
}

function parseInstant(iso: string, label: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`${label} timestamp is not a parseable ISO instant: "${iso}"`);
  return ms;
}

function assertLocalDate(date: string, label: string): void {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`${label} date must be YYYY-MM-DD (received "${date}")`);
  }
}
