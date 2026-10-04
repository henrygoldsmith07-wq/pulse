/**
 * Cross-source agreement, expressed per metric for the discovery pipeline.
 *
 * `connectors/agreement.ts` already computes, for every pair of connected
 * sources measuring the same quantity, how closely they agree. That module was
 * written, tested and exported — and then never called by anything except its
 * own test, so a disagreement between two connected sources stayed invisible to
 * every downstream confidence grade. This file is the missing adapter: it turns
 * that report into one small, per-metric verdict the discovery engine can read
 * without importing connector concerns.
 *
 * The verdict answers a question the rest of the pipeline was silently assuming:
 * *when several sources are connected, do they actually tell the same story?*
 *
 * A watch and a phone that disagree by 15% about sleep on most nights are not
 * two measurements that happen to differ; they are one measurement with an
 * unmodelled ±15% error bar. Any finding resting on that series inherits that
 * error bar, and until now nothing said so. Worse, the direction of the finding
 * may be an artefact of which device happened to be worn.
 *
 * What this deliberately does NOT do:
 *
 * - It never raises confidence. Agreement between sources that are really one
 *   device wearing two hats is exactly the illusion `connectors/reconcile.ts`
 *   exists to prevent, so corroboration is reported as provenance only. The
 *   observational ceiling in `statistics/confidence.ts` and the evidence ladder
 *   in `recommendations/ladder.ts` are untouched.
 * - It never makes a causal claim. "Two devices agree" is not "the thing
 *   causes the thing"; it is a statement about the measurement, not the world.
 *
 * The states are deliberately coarse. The purpose is a limitation string a
 * person can read and argue with, not a statistic to rank findings by.
 */

import type { PulseEvent } from "../events/schema.js";
import type { MetricDefinition, MetricRegistry } from "../metrics/registry.js";
import { crossSourceAgreement, type CrossSourceAgreementReport, type SourceAgreementPair } from "../connectors/agreement.js";

/**
 * How much to trust a metric's measurement when more than one source carries it.
 *
 *  corroborated  - two or more connected sources measured it and told a
 *                  consistent story. Reported as provenance; never as a
 *                  confidence boost (see the module note).
 *  disputed      - two or more connected sources measured it and disagreed.
 *                  The series carries the size of that disagreement as an
 *                  unmodelled error, and any finding resting on it says so.
 *  single-source - exactly one source carries it, so there is no second
 *                  measurement to check it against. Recorded, not alarmed about:
 *                  most personal metrics legitimately have one source.
 *  unknown       - nothing to compare, or the sources did not overlap in time
 *                  often enough to say anything either way.
 */
export type MetricAgreementState = "corroborated" | "disputed" | "single-source" | "unknown";

/** Minimum matched timestamps before two sources are considered comparable at all. */
const MIN_MATCHES_FOR_COMPARISON = 3;

export interface MetricAgreement {
  metricId: string;
  state: MetricAgreementState;
  /** Distinct connected sources that carry this metric at all. */
  sourceCount: number;
  /**
   * Sources that measure the same thing and are told apart here because they
   * disagree. Only meaningful for "disputed".
   */
  disagreeingSources: string[];
  /** Mean relative disagreement between those sources, as a fraction. */
  meanRelativeDifference: number | null;
  /** The pairs that produced the verdict, for display and export. */
  pairs: SourceAgreementPair[];
  /** Ready-to-read limitation, or null when there is nothing to add. */
  limitation: string | null;
}

export interface SourceAgreementReport {
  metrics: Record<string, MetricAgreement>;
  /** Sources that contributed a measurement to any metric examined. */
  sources: string[];
  /** The underlying report, kept for the inspector and the export. */
  raw: CrossSourceAgreementReport;
}

export interface SourceAgreementOptions {
  /** Restrict the analysis to these metrics; defaults to every available metric. */
  metricIds?: readonly string[];
}

/**
 * Collects every (source, value, timestamp, metric) measurement for the metrics
 * under examination.
 *
 * Only events from two *different* sources produce a comparison; the store's
 * dedupe already handles the same source reporting twice.
 */
function measurementsFor(
  events: readonly PulseEvent[],
  registry: MetricRegistry,
  metricIds: readonly string[],
): { measurements: { source: string; value: number; at: string; metricId: string }[]; covered: Set<string> } {
  const wanted = new Set(metricIds);
  const definitions = registry.available(events).filter((definition) => wanted.has(definition.id));
  const byMetricKey = new Map<string, { source: string; value: number; at: string; metricId: string }[]>();
  const covered = new Set<string>();

  for (const definition of definitions) {
    const readings = readingsOf(definition, events);
    if (readings.length === 0) continue;
    covered.add(definition.id);
    for (const reading of readings) {
      const list = byMetricKey.get(definition.id);
      if (list) list.push({ source: String(reading.source), value: reading.value, at: reading.at, metricId: definition.id });
      else byMetricKey.set(definition.id, [{ source: String(reading.source), value: reading.value, at: reading.at, metricId: definition.id }]);
    }
  }

  return { measurements: [...byMetricKey.values()].flat(), covered };
}

/**
 * Reads one metric's values out of the events that carry it.
 *
 * Deliberately raw rather than routed through the metric extractors: agreement
 * is a statement about what the *devices* reported, and aggregating a source's
 * readings into a daily roll-up before comparing them would compare two
 * different quantities. Reconciliation (which decides what is analysed) has
 * already run by the time this is called.
 */
function readingsOf(
  definition: MetricDefinition,
  events: readonly PulseEvent[],
): { source: string; value: number; at: string }[] {
  const readings: { source: string; value: number; at: string }[] = [];
  for (const event of events) {
    if (!definition.eventTypes.includes(event.type)) continue;
    const value = event.metrics[definition.metricKey];
    if (!Number.isFinite(value)) continue;
    readings.push({ source: String(event.source), value: value as number, at: event.occurredAt });
  }
  return readings;
}

function verdictFor(metricId: string, readings: readonly { source: string }[], pairs: readonly SourceAgreementPair[]): MetricAgreement {
  const sourceCount = new Set(readings.map((reading) => reading.source)).size;
  const comparable = pairs.filter((pair) => pair.n >= MIN_MATCHES_FOR_COMPARISON);

  if (comparable.length === 0) {
    // One source, or several that never lined up in time. Both are honest
    // "nothing to compare" rather than "everything agrees".
    const state: MetricAgreementState = sourceCount <= 1 ? "single-source" : "unknown";
    return {
      metricId,
      state,
      sourceCount,
      disagreeingSources: [],
      meanRelativeDifference: null,
      pairs: [],
      limitation: state === "single-source" ? singleSourceLimitation(metricId, sourceCount) : null,
    };
  }

  const inconsistent = comparable.filter((pair) => !pair.consistent);
  if (inconsistent.length > 0) {
    // The worst pair decides. If two devices that measure the same thing cannot
    // agree, a disagreement anywhere is worth surfacing on a finding that
    // depends on the quantity. The consistency bar itself (agreement rate,
    // correlation and minimum overlap) is `crossSourceAgreement`'s to set, so
    // there is exactly one place where it is defined.
    const worst = inconsistent.reduce((a, b) => (b.meanRelativeDifference > a.meanRelativeDifference ? b : a));
    return {
      metricId,
      state: "disputed",
      sourceCount,
      disagreeingSources: [worst.sourceA, worst.sourceB],
      meanRelativeDifference: worst.meanRelativeDifference,
      pairs: [...comparable],
      limitation: disputedLimitation(worst),
    };
  }

  return {
    metricId,
    state: "corroborated",
    sourceCount,
    disagreeingSources: [],
    meanRelativeDifference: comparable[0]!.meanRelativeDifference,
    pairs: [...comparable],
    limitation: null,
  };
}

function disputedLimitation(pair: SourceAgreementPair): string {
  const pct = Math.round(pair.meanRelativeDifference * 100);
  return (
    `Cross-source check: ${pair.sourceA} and ${pair.sourceB} measure ${pair.metricId} differently ` +
    `(mean gap ${pct}% across ${pair.n} matched readings). The size and direction of this relationship ` +
    `may partly reflect which device was worn rather than what happened.`
  );
}

function singleSourceLimitation(metricId: string, sourceCount: number): string | null {
  // A metric no source carries reached `single-source` only by having a single
  // definition and no readings; there is nothing to be single about.
  if (sourceCount === 0) return null;
  return (
    `Only one source measures ${metricId}, so its readings cannot be checked against a second ` +
    `independent measurement. A second source would corroborate this before it is trusted.`
  );
}

/**
 * Computes the per-metric agreement verdict for a set of events.
 *
 * Pure and deterministic: the same events and registry always produce the same
 * report, and nothing here reaches outside the module. Costs one pass over the
 * events per metric, which is why `metricIds` is normally scoped to the metrics
 * a scan actually cares about rather than the whole catalogue.
 */
export function buildSourceAgreementReport(
  events: readonly PulseEvent[],
  registry: MetricRegistry,
  options: SourceAgreementOptions = {},
): SourceAgreementReport {
  const metricIds =
    options.metricIds && options.metricIds.length > 0
      ? [...options.metricIds]
      : registry.available(events).map((definition) => definition.id);

  if (events.length === 0 || metricIds.length === 0) {
    return {
      metrics: {},
      sources: [],
      raw: { sources: [], metrics: [], pairs: [], overallAgreementRate: NaN, independentSources: false },
    };
  }

  const { measurements, covered } = measurementsFor(events, registry, metricIds);
  if (measurements.length === 0) {
    return {
      metrics: {},
      sources: [],
      raw: { sources: [], metrics: [], pairs: [], overallAgreementRate: NaN, independentSources: false },
    };
  }

  const raw = crossSourceAgreement(measurements);
  const metrics: Record<string, MetricAgreement> = {};
  for (const metricId of covered) {
    const readings = measurements.filter((measurement) => measurement.metricId === metricId);
    const pairs = raw.pairs.filter((pair) => pair.metricId === metricId);
    metrics[metricId] = verdictFor(metricId, readings, pairs);
  }

  return { metrics, sources: raw.sources, raw };
}

/**
 * The limitations a finding's own metrics contribute.
 *
 * Disputed metrics are returned first and always: a finding built on a
 * measurement two devices disagree about is the case worth reading. A
 * single-source note is included only when the finding has no other metric to
 * cross-check against, so a finding measured by one source but paired with a
 * corroborated one is not nagged about the wrong thing.
 */
export function agreementLimitationsFor(
  metricIds: readonly string[],
  report: SourceAgreementReport | undefined,
): string[] {
  if (!report) return [];
  const disputes: string[] = [];
  const singleSource: string[] = [];
  let corroborated = 0;

  for (const metricId of metricIds) {
    const agreement = report.metrics[metricId];
    if (!agreement) continue;
    if (agreement.state === "disputed" && agreement.limitation) disputes.push(agreement.limitation);
    else if (agreement.state === "single-source" && agreement.limitation) singleSource.push(agreement.limitation);
    else if (agreement.state === "corroborated") corroborated += 1;
  }

  // A corroborated metric elsewhere in the finding already does the job of a
  // second opinion, so the single-source note would be noise.
  return corroborated > 0 ? disputes : [...disputes, ...singleSource];
}