/**
 * First-run readiness: what Pulse can and cannot answer yet.
 *
 * The problem this exists for: a new user opens Pulse and sees an empty
 * dashboard, which reads as "the product is broken" rather than "you have not
 * given it anything to work with". The honest answer is progress, not a void:
 * how many days of data each source has, which metrics are ready to be
 * analysed, and exactly how many more distinct days a relationship needs
 * before Pulse is willing to ask it.
 *
 * Every number here is deterministic and derived from the same floors the
 * discovery engine enforces (`checkIndependence` in candidates.ts), so the
 * onboarding message and the engine can never disagree: if this says nine
 * more days are needed, the engine will refuse the question until then.
 */

import type { PulseEvent } from "../events/schema.js";
import type { MetricRegistry } from "../metrics/registry.js";
import { observationsFor } from "../metrics/compute.js";

/**
 * The independence floor the discovery engine enforces: a relationship needs
 * 14 distinct days of data in total, and 5 on each side of a comparison,
 * before it is willing to ask the question at all. Mirrored here so the
 * onboarding copy can promise exactly what the engine will do.
 */
export const MIN_DISTINCT_DAYS_FOR_RELATIONSHIP = 14;
export const MIN_DISTINCT_DAYS_PER_SIDE = 5;

export interface SourceReadiness {
  source: string;
  connected: boolean;
  observedDays: number;
  earliestDate: string | null;
  latestDate: string | null;
  eventCount: number;
  /** Plain-language state, never a bare score. */
  status: "no-data" | "collecting" | "useful" | "rich";
  message: string;
}

export interface MetricReadiness {
  metricId: string;
  metricName: string;
  role: string;
  observedDays: number;
  observationCount: number;
  /**
   * How many more distinct days this metric needs before any relationship
   * about it can be tested. Zero when it is ready.
   */
  daysNeeded: number;
  ready: boolean;
  message: string;
}

export interface ReadinessReport {
  /** The one-sentence product explanation, shown before anything else. */
  whatPulseDoes: string;
  totalEvents: number;
  totalObservedDays: number;
  earliestDate: string | null;
  latestDate: string | null;
  sources: SourceReadiness[];
  metrics: MetricReadiness[];
  /** Metrics with enough data to ask questions about today. */
  readyMetricIds: string[];
  /** The headline progress sentence. */
  progressMessage: string;
  /** True when there is genuinely nothing yet — the welcome, not a dashboard. */
  isEmpty: boolean;
  /** True when there is enough to run discovery and show a real result. */
  canAnalyse: boolean;
  nextStep: string;
}

const DAY_MS = 86_400_000;

function daySpan(dates: readonly string[]): number {
  return new Set(dates).size;
}

/**
 * Assesses what the current data can support. Pure over its inputs: the same
 * events always produce the same report, so the onboarding can be tested
 * against fixed datasets and trusted in the product.
 */
export function assessReadiness(
  events: readonly PulseEvent[],
  registry: MetricRegistry,
  options: { connectedSources?: readonly string[] } = {},
): ReadinessReport {
  const observedDates = new Set(events.map((event) => event.localDate));
  const sortedDates = [...observedDates].sort();
  const totalObservedDays = observedDates.size;
  const earliestDate = sortedDates[0] ?? null;
  const latestDate = sortedDates[sortedDates.length - 1] ?? null;

  const bySource = new Map<string, PulseEvent[]>();
  for (const event of events) {
    const list = bySource.get(String(event.source)) ?? [];
    list.push(event);
    bySource.set(String(event.source), list);
  }

  const connected = options.connectedSources ?? [...bySource.keys()];
  const sources: SourceReadiness[] = connected.map((source) => {
    const rows = bySource.get(source) ?? [];
    const dates = rows.map((event) => event.localDate);
    const days = daySpan(dates);
    const sorted = [...new Set(dates)].sort();
    const status: SourceReadiness["status"] =
      days === 0 ? "no-data" : days < 7 ? "collecting" : days < 28 ? "useful" : "rich";
    return {
      source,
      connected: true,
      observedDays: days,
      earliestDate: sorted[0] ?? null,
      latestDate: sorted[sorted.length - 1] ?? null,
      eventCount: rows.length,
      status,
      message: describeSource(source, days, status),
    };
  });

  const metrics: MetricReadiness[] = registry.list().map((definition) => {
    const observations = observationsFor(events, definition);
    const days = daySpan(observations.map((observation) => observation.localDate));
    const daysNeeded = Math.max(0, MIN_DISTINCT_DAYS_FOR_RELATIONSHIP - days);
    const ready = daysNeeded === 0;
    return {
      metricId: definition.id,
      metricName: definition.name,
      role: definition.role,
      observedDays: days,
      observationCount: observations.length,
      daysNeeded,
      ready,
      message: ready
        ? `${definition.name} has ${days} distinct days — enough to test relationships.`
        : `${definition.name} has ${days} day${days === 1 ? "" : "s"}. Around ${daysNeeded} more distinct day${daysNeeded === 1 ? "" : "s"} are needed before this relationship can be tested reliably.`,
    };
  });

  const readyMetricIds = metrics.filter((metric) => metric.ready).map((metric) => metric.metricId);
  const isEmpty = totalObservedDays === 0;
  const canAnalyse = readyMetricIds.length > 0;

  return {
    whatPulseDoes:
      "Pulse watches the data your life already produces, works out what is actually associated with what, and is honest about how much of it to believe.",
    totalEvents: events.length,
    totalObservedDays,
    earliestDate,
    latestDate,
    sources,
    metrics,
    readyMetricIds,
    progressMessage: describeProgress(sources, metrics, totalObservedDays),
    isEmpty,
    canAnalyse,
    nextStep: describeNextStep(isEmpty, canAnalyse, metrics),
  };
}

function describeSource(source: string, days: number, status: SourceReadiness["status"]): string {
  switch (status) {
    case "no-data":
      return `${source} is connected but has sent nothing yet.`;
    case "collecting":
      return `${source} has ${days} day${days === 1 ? "" : "s"} of data — early days yet.`;
    case "useful":
      return `${source} has ${days} days of data and is starting to be useful.`;
    default:
      return `${source} has ${days} days of data — plenty to compare against.`;
  }
}

function describeProgress(
  sources: readonly SourceReadiness[],
  metrics: readonly MetricReadiness[],
  totalDays: number,
): string {
  if (totalDays === 0) {
    return "No data yet. Connect a source or import a file, and Pulse starts learning immediately.";
  }
  const readyCount = metrics.filter((metric) => metric.ready).length;
  const withData = sources.filter((source) => source.observedDays > 0).length;
  const parts: string[] = [];
  if (withData > 0) {
    parts.push(`${withData} of ${sources.length} connected source${sources.length === 1 ? "" : "s"} have data`);
  }
  parts.push(`${readyCount} of ${metrics.length} metric${metrics.length === 1 ? "" : "s"} are ready to analyse`);
  if (totalDays > 0) parts.push(`${totalDays} distinct day${totalDays === 1 ? "" : "s"} observed`);
  return `Pulse has ${parts.join(", ")}.`;
}

function describeNextStep(
  isEmpty: boolean,
  canAnalyse: boolean,
  metrics: readonly MetricReadiness[],
): string {
  if (isEmpty) {
    return "Connect a source or import a CSV/JSON file to begin.";
  }
  if (canAnalyse) {
    return "Enough data exists to run discovery. Ask Pulse what it has found.";
  }
  const closest = [...metrics].sort((a, b) => b.observedDays - a.observedDays)[0];
  return closest
    ? `${closest.metricName} is closest, with ${closest.observedDays} day${closest.observedDays === 1 ? "" : "s"}. Keep collecting — Pulse will say so the moment it is ready.`
    : "Keep collecting data. Pulse will tell you when there is enough to say something.";
}

/**
 * The calendar distance in days between two dates, used by the UI to explain
 * a coverage gap without recomputing anything.
 */
export function daysBetweenDates(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}
