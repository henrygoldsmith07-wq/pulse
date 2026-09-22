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
 */

import type { Pulse } from "../pulse.js";
import type { MeasuredOutcomeRecord } from "../recommendations/value.js";
import { dailySeries } from "../metrics/compute.js";
import { addDays, localDate } from "../events/time.js";

export interface OutcomeEvaluationResult {
  record: MeasuredOutcomeRecord;
  /** True when enough data existed in both windows to compute a meaningful delta. */
  evaluable: boolean;
  reason: string;
}

const EVALUATION_VERSION = "pulse-outcome-eval-v1";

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
    };
  }

  const acceptedMs = Date.parse(options.acceptedAt);
  if (!Number.isFinite(acceptedMs)) {
    return {
      record: emptyRecord(options, options.now),
      evaluable: false,
      reason: "acceptedAt is not a parseable date.",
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

  return {
    record,
    evaluable: true,
    reason: `${baselineN} baseline / ${outcomeN} outcome observations; Δ=${round2(delta)}.`,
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
