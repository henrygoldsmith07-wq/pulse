/**
 * Automatic outcome evaluation for preregistered recommendations.
 *
 * Instead of trusting caller-supplied baseline/observed values, this reads
 * the event store directly using the frozen ExpectedOutcomeTarget:
 *
 *   baseline window  → mean of the target metric in the N days before acceptance
 *   outcome window   → mean of the target metric in the N days after acceptance
 *   delta            → outcome − baseline
 *   direction        → from the frozen target (increase/decrease)
 *
 * The result preserves full provenance: which metric definition version was
 * used, how many observations backed each window, and what data-quality
 * score applied during the measurement.
 *
 * ## Why there is a counterfactual here
 *
 * `delta = outcome − baseline` is a before/after comparison with no control
 * arm, and for one person's daily data it is exactly the number most likely to
 * mislead. Sleep was already climbing before you started taking the
 * supplement; the metric would have moved anyway. The raw delta then credits
 * the action for someone else's improvement, or blames it for a decline that
 * was already underway — and because the result feeds the outcome-learning
 * loop (`recommendations/value.ts`), that misattribution is not cosmetic: it
 * changes which actions the ranker prefers next time.
 *
 * So the evaluator fits the metric's own recent trajectory and reports what it
 * would have done *without* the action, alongside the change actually observed.
 * Both numbers are returned. `delta` keeps its original meaning and its original
 * threshold semantics so existing consumers and stored records are unaffected;
 * the counterfactual is strictly additive, and it is what an honest reading of
 * "did this work?" should be based on.
 *
 * The attribution wording is deliberately "consistent with" and never "because
 * of". A before/after design still has no counterfactual arm, no randomisation
 * and no control for anything that changed alongside the action; all this does
 * is subtract the part of the movement that the metric's own prior trend
 * already predicts.
 */

import type { Pulse } from "../pulse.js";
import type { MeasuredOutcomeRecord } from "../recommendations/value.js";
import { dailySeries } from "../metrics/compute.js";
import { addDays, localDate } from "../events/time.js";
import { theilSenSlope } from "../timeseries/trend.js";
import { mad } from "../statistics/descriptive.js";

export interface OutcomeEvaluationResult {
  record: MeasuredOutcomeRecord;
  /** True when enough data existed in both windows to compute a meaningful delta. */
  evaluable: boolean;
  reason: string;
  /**
   * How the observed change compares to what the metric was already doing.
   *
   * Null when the counterfactual could not be fitted — the evaluation is still
   * valid without it, just less well attributed.
   */
  attribution: AttributionAssessment | null;
}

/**
 * How an observed outcome stands against the metric's prior trajectory.
 *
 * None of these states claims the action caused anything. They say only how
 * much of the movement the metric's own recent trend did not already explain,
 * which is a statement about attribution strength, not causation.
 */
export type AttributionVerdict =
  /** Movement clearly exceeds what the prior trend alone would have produced. */
  | "consistent-with-action"
  /** The metric did what it was already going to do anyway. */
  | "no-clear-attribution"
  /** The metric moved against the action's direction, beyond the prior trend. */
  | "counter-indicated"
  /** The prior trend could not be fitted, so nothing can be said. */
  | "unavailable";

export interface AttributionAssessment {
  verdict: AttributionVerdict;
  /**
   * Where the metric would be expected to sit in the outcome window had the
   * action not been taken, extrapolated from the pre-period trend.
   */
  counterfactualValue: number;
  /** Observed change minus the change the prior trend predicts. */
  trendAdjustedDelta: number;
  /** Robust (Theil–Sen) slope of the pre-period, per day. */
  trendPerDay: number;
  /** Days of pre-period the trend was fitted on. */
  trendN: number;
  /** Plain reading for the user. Never a causal claim. */
  reading: string;
}

const EVALUATION_VERSION = "pulse-outcome-eval-v1";

/**
 * Minimum distinct pre-period days before a trend is fitted at all.
 *
 * Three points cannot separate a trend from curvature; below this the honest
 * answer is that no counterfactual exists, and the raw delta stands alone.
 */
const MIN_TREND_DAYS = 4;

/**
 * Extra days looked back beyond the baseline window when fitting the trend.
 *
 * The registered baseline window is deliberately short — it is sized for a
 * before/after mean, not for a slope. Fitting a trend needs roughly three
 * times as much again to be anything but noise.
 */
const TREND_LOOKBACK_DAYS = 21;

/**
 * How much of the metric's own day-to-day scatter a trend-adjusted change must
 * clear before an action is credited with any of it.
 *
 * Personal daily data is noisy enough that a small deviation from trend is
 * ordinary variation, not signal. Without this an action gets credit for noise
 * every time the metric wobbles.
 */
const ATTRIBUTION_MARGIN = 0.25;

/**
 * Floor on that margin, as a fraction of the metric's own level.
 *
 * A metric that is perfectly flat has zero scatter, and a zero margin would let
 * a rounding error read as a real effect. One percent of the level is the
 * smallest movement worth attributing to anything.
 */
const ATTRIBUTION_RELATIVE_FLOOR = 0.01;

/**
 * Fits the pre-period trend and compares the observed outcome against it.
 *
 * Theil–Sen rather than least squares because one strange week should not
 * decide whether an action is believed. The counterfactual is deliberately
 * plain — trend continuation, no seasonality — because a fancier extrapolation
 * would be easier to over-read than it deserves.
 *
 * The line is anchored properly: slope and intercept are fitted together over
 * the pre-period, so a level shift is not silently folded into the slope. What
 * is compared is the observed outcome mean against the *predicted* value for
 * the outcome window, which is the question "what would this metric have been,
 * had nothing changed?" — rather than a difference of two differences, whose
 * arithmetic drifts as the windows move apart.
 */
function assessAttribution(
  prePoints: readonly { value: number; day: number }[],
  trendSpanDays: number,
  outcomeMean: number,
  baselineMean: number,
  direction: string,
  evaluationWindowDays: number,
): AttributionAssessment {
  const trendN = prePoints.length;
  // Day offsets, not observation indices: a missing day is a gap in time, not
  // a shorter interval. Compressing gaps into consecutive x steps overstated
  // the per-day slope and anchored the extrapolation on the wrong day.
  const x = prePoints.map((point) => point.day);
  const y = prePoints.map((point) => point.value);
  const trendPerDay = trendN >= MIN_TREND_DAYS ? theilSenSlope(x, y) : NaN;

  if (!Number.isFinite(trendPerDay)) {
    return {
      verdict: "unavailable",
      counterfactualValue: NaN,
      trendAdjustedDelta: NaN,
      trendPerDay: NaN,
      trendN,
      reading: `Only ${trendN} days before the change, so no trend could be fitted. The raw change is reported without saying how much of it the metric was already on its way to.`,
    };
  }

  // Anchor the fitted line through the pre-period's own centre of mass, then
  // extrapolate to the midpoint of the outcome window. That midpoint sits
  // (evaluationWindowDays + 3) / 2 days after the last pre-period day, which
  // is the last day of the trend series even when the final days are missing.
  const meanX = mean(x);
  const meanY = mean(y);
  const intercept = meanY - trendPerDay * meanX;
  const daysFromPrePeriodStart = (trendSpanDays - 1) + (evaluationWindowDays + 3) / 2;
  const counterfactualValue = intercept + trendPerDay * daysFromPrePeriodStart;
  const trendAdjustedDelta = outcomeMean - counterfactualValue;

  // The margin is scaled to how much this metric normally moves on its own.
  const noise = mad(y);
  const level = Math.abs(baselineMean) > 0 ? Math.abs(baselineMean) : 1;
  const margin = Math.max(ATTRIBUTION_MARGIN * noise, ATTRIBUTION_RELATIVE_FLOOR * level);

  const improved =
    direction === "increase" ? trendAdjustedDelta > margin : direction === "decrease" ? trendAdjustedDelta < -margin : Math.abs(trendAdjustedDelta) > margin;
  const worsened = direction === "increase" ? trendAdjustedDelta < -margin : direction === "decrease" ? trendAdjustedDelta > margin : false;

  const perDay = trendPerDay.toFixed(3);
  const adjusted = trendAdjustedDelta.toFixed(2);
  const verdict: AttributionVerdict = improved ? "consistent-with-action" : worsened ? "counter-indicated" : "no-clear-attribution";

  const reading =
    verdict === "consistent-with-action"
      ? `The metric was moving ${perDay} per day before the change and would have carried on doing so; it moved ${adjusted} beyond where that trend put it, which is consistent with the action rather than explained away by the trend. This is a before/after comparison, not a controlled test.`
      : verdict === "counter-indicated"
        ? `The metric moved ${adjusted} beyond what its previous trend of ${perDay} per day predicted, and in the direction opposite to the action. That counts against this action, though a before/after comparison alone cannot rule out something else changing at the same time.`
        : `The metric did roughly what it was already on course to do: its previous trend of ${perDay} per day accounts for the observed change, so nothing here is attributable to the action itself.`;

  return {
    verdict,
    counterfactualValue,
    trendAdjustedDelta,
    trendPerDay,
    trendN,
    reading,
  };
}

export function evaluateOutcomeFromStore(
  pulse: Pulse,
  options: {
    targetMetricId: string;
    direction: "increase" | "decrease" | string;
    minimumMeaningfulEffect: number | null;
    acceptedAt: string;
    evaluationWindowDays: number;
    baselineWindowDays: number;
    /** User calendar used by stored event localDate values. */
    timezone?: string;
    /** Injectable clock keeps evaluator provenance deterministic in tests and exports. */
    now?: () => number;
  },
): OutcomeEvaluationResult {
  const registry = pulse.registry;
  const definition = registry.get(options.targetMetricId);
  if (!definition) {
    return {
      record: emptyRecord(options, options.now),
      evaluable: false,
      reason: `Metric "${options.targetMetricId}" not found in registry.`,
      attribution: null,
    };
  }

  const acceptedMs = Date.parse(options.acceptedAt);
  if (!Number.isFinite(acceptedMs)) {
    return {
      record: emptyRecord(options, options.now),
      evaluable: false,
      reason: "acceptedAt is not a parseable date.",
      attribution: null,
    };
  }

  // Windows are local-calendar windows because the metric series is keyed by
  // event.localDate. UTC slicing here would move an acceptance near midnight
  // into the wrong day for many timezones.
  const timezone = options.timezone ?? "UTC";
  const acceptedDate = localDate(acceptedMs, timezone);
  const baseStart = addDays(acceptedDate, -options.baselineWindowDays);
  const baseEnd = addDays(acceptedDate, -1);
  const evalStart = addDays(acceptedDate, 1);
  const evalEnd = addDays(acceptedDate, options.evaluationWindowDays);

  // Compute daily series for both windows.
  const allEvents = pulse.store.all();
  const baseSeries = dailySeries(allEvents, definition, { fillGaps: true, from: baseStart, to: baseEnd });
  const evalSeries = dailySeries(allEvents, definition, { fillGaps: true, from: evalStart, to: evalEnd });

  // Mean of non-NaN values in each window.
  const baselineValues = baseSeries.values.filter((v) => Number.isFinite(v));
  const outcomeValues = evalSeries.values.filter((v) => Number.isFinite(v));
  const baselineN = baselineValues.length;
  const outcomeN = outcomeValues.length;

  const MIN_BASELINE_N = 3;
  const MIN_OUTCOME_N = 3;

  if (baselineN < MIN_BASELINE_N || outcomeN < MIN_OUTCOME_N) {
    return {
      record: emptyRecord(options, options.now),
      evaluable: false,
      reason:
        `Insufficient data: ${baselineN} baseline observation(s) and ${outcomeN} outcome observation(s)` +
        ` (minimum ${MIN_BASELINE_N} each).`,
      attribution: null,
    };
  }

  const baselineMean = mean(baselineValues);
  const outcomeMean = mean(outcomeValues);
  const delta = outcomeMean - baselineMean;

  // Data-quality score during the evaluation window.
  const qualities = pulse.quality({ through: evalEnd });
  const relevantQuality = qualities.filter((q) => {
    const def = registry.get(options.targetMetricId);
    return def ? String(q.source) === def.source : false;
  });
  const dataQuality =
    relevantQuality.length > 0
      ? relevantQuality.reduce((sum, q) => sum + q.score, 0) / relevantQuality.length
      : null;

  // Direction-aware threshold check.
  const threshold = options.minimumMeaningfulEffect;
  let meetsThreshold: boolean | null = null;
  if (threshold !== null && Number.isFinite(delta)) {
    meetsThreshold =
      options.direction === "increase" ? delta >= threshold : delta <= -threshold;
  } else if (Number.isFinite(delta)) {
    // No explicit threshold: use the sign relative to direction.
    meetsThreshold =
      options.direction === "increase" ? delta > 0 : delta < 0;
  }

  // Metric definition version — use schemaVersion as proxy.
  const metricDefinitionVersion = `registry-${definition.id}-v1`;

  const record: MeasuredOutcomeRecord = {
    at: new Date((options.now ?? Date.now)()).toISOString(),
    observedValue: round2(outcomeMean),
    baselineValue: round2(baselineMean),
    delta: round2(delta),
    meetsThreshold,
    window: { from: evalStart, to: evalEnd },
    note: null,
    targetMetricId: options.targetMetricId,
    metricDefinitionVersion,
    baselineN,
    outcomeN,
    dataQuality: dataQuality !== null ? Math.round(dataQuality * 100) / 100 : null,
    evaluationVersion: EVALUATION_VERSION,
  };

  // What the metric was already on course to do, fitted over a longer pre-period
  // than the baseline window alone. The baseline window is short by design (it
  // is what the target registered), and four or five points cannot separate a
  // trend from curvature, so the trend gets its own longer look-back. Missing
  // days stay missing — an invented zero would manufacture a downward slope.
  const trendStart = addDays(baseStart, -TREND_LOOKBACK_DAYS);
  const trendSeries = dailySeries(allEvents, definition, { fillGaps: true, from: trendStart, to: baseEnd });
  const trendPoints = trendSeries.values
    .map((value, day) => ({ value, day }))
    .filter((point) => Number.isFinite(point.value));
  const attribution = assessAttribution(
    trendPoints,
    trendSeries.values.length,
    outcomeMean,
    baselineMean,
    options.direction,
    options.evaluationWindowDays,
  );

  return {
    record,
    evaluable: true,
    reason: `${baselineN} baseline / ${outcomeN} outcome observations; Δ=${round2(delta)}.`,
    attribution,
  };
}

function emptyRecord(
  options: { targetMetricId?: string },
  now: (() => number) | undefined,
): MeasuredOutcomeRecord {
  return {
    at: new Date((now ?? Date.now)()).toISOString(),
    observedValue: null,
    baselineValue: null,
    delta: null,
    meetsThreshold: null,
    window: null,
    note: null,
    targetMetricId: options.targetMetricId ?? null,
    metricDefinitionVersion: null,
    baselineN: null,
    outcomeN: null,
    dataQuality: null,
    evaluationVersion: EVALUATION_VERSION,
  };
}

function mean(values: readonly number[]): number {
  return values.reduce((sum, v) => sum + v, 0) / values.length;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}
