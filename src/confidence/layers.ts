/**
 * Layered data confidence.
 *
 * One blended "medium confidence" label hides WHERE the doubt lives. This
 * decomposes it into per-layer scores for a relationship (e.g. sleep â†’
 * study accuracy), each computed from the subsystem that actually owns it:
 *
 *   source      â€” data-quality score of every source feeding either metric
 *   event       â€” measurement hygiene of contributing rows (estimated
 *                 timestamps, synthetic rows, re-import churn)
 *   metric      â€” day coverage of both metric series in the analysis window
 *   timestamp   â€” timezone presence + non-estimated times (alignment risk)
 *   statistical â€” the finding's own confidence grade
 *   confounder  â€” how much of the confounder set was ruled out, and whether
 *                 the effect survived adjustment
 *   replication â€” replication-ledger status mapped onto the scale
 *   action      â€” recommendation evidence Ã— causal status, when one exists
 *
 * Every layer may be null: absence of evidence is reported as absent, not
 * as 50%. `overall` is a weighted mean over PRESENT layers only, and the
 * reading names the weakest layer â€” that is the actionable part.
 */

import type { Pulse } from "../pulse.js";
import { dailySeries } from "../metrics/compute.js";
import type { ReplicationStatus } from "../discovery/finding.js";
import type { Finding } from "../discovery/finding.js";
import { localDate } from "../events/time.js";

export interface ConfidenceLayer {
  id: string;
  label: string;
  /** 0..1, or null when this layer cannot be assessed yet. */
  score: number | null;
  /** Rows/events backing the score, when applicable. */
  n?: number;
  basis: string[];
}

export interface LayeredConfidence {
  outcomeMetricId: string;
  exposureMetricId: string;
  layers: ConfidenceLayer[];
  overall: number | null;
  weakest: ConfidenceLayer | null;
  reading: string;
}

const REPLICATION_SCORE: Record<ReplicationStatus, number> = {
  new: 0.35,
  replicated: 0.75,
  "experimentally-supported": 0.9,
  "failed-to-replicate": 0.15,
  contradicted: 0.05,
};

const CAUSAL_FACTOR: Record<string, number> = {
  experimental: 1,
  association: 0.85,
  observation: 0.7,
  hypothesis: 0.5,
};

interface ContributingEvents {
  events: ReturnType<Pulse["store"]["all"]>;
  sources: Set<string>;
  /** Latest event's local day — the analysis "today", deterministic under pinned clocks. */
  latestLocalDate: string | null;
}

function contributingEvents(pulse: Pulse, outcomeMetricId: string, exposureMetricId: string): ContributingEvents {
  const ids = new Set([outcomeMetricId, exposureMetricId]);
  const allEvents = pulse.store.all();
  const definitionFor = (id: string) => pulse.registry.get(id);
  const events = allEvents.filter((event) => {
    // An event contributes when any of its metric keys belongs to either metric.
    return [...ids].some((metricId) => {
      const def = definitionFor(metricId);
      return def ? event.metrics[def.metricKey] !== undefined : false;
    });
  });
  const sources = new Set(events.map((event) => String(event.source)));
  return { events, sources, latestLocalDate: allEvents.length ? allEvents[allEvents.length - 1]!.localDate : null };
}

export function computeRelationshipConfidence(
  pulse: Pulse,
  options: { outcomeMetricId: string; exposureMetricId: string; windowDays?: number },
): LayeredConfidence {
  const { outcomeMetricId, exposureMetricId } = options;
  const windowDays = options.windowDays ?? 56;
  const layers: ConfidenceLayer[] = [];

  const { events, sources, latestLocalDate } = contributingEvents(pulse, outcomeMetricId, exposureMetricId);
  const contributing = { latestLocalDate };

  // --- SOURCE -------------------------------------------------------------
  const qualities = pulse.quality().filter((q) => sources.has(String(q.source)));
  if (qualities.length > 0) {
    const worst = qualities.reduce((acc, q) => (q.score < acc.score ? q : acc));
    layers.push({
      id: "source",
      label: "Source quality",
      score: worst.score,
      n: qualities.length,
      basis: qualities.map((q) => `${String(q.source)} ${q.grade} (${Math.round(q.score * 100)}%)`),
    });
  } else {
    layers.push({ id: "source", label: "Source quality", score: null, basis: ["No connected source has contributed rows yet."] });
  }

  // --- EVENT ---------------------------------------------------------------
  if (events.length > 0) {
    const estimated = events.filter((e) => e.attributes?.["timeEstimated"] === true).length;
    const synthetic = events.filter((e) => e.provenance.ingestMode === "synthetic").length;
    const clean = events.length - estimated - synthetic;
    layers.push({
      id: "event",
      label: "Event reliability",
      score: clean / events.length,
      n: events.length,
      basis: [
        `${clean}/${events.length} rows carry measured (not estimated) timestamps`,
        ...(synthetic > 0 ? [`${synthetic} synthetic row(s) excluded from trust`] : []),
      ],
    });
  } else {
    layers.push({ id: "event", label: "Event reliability", score: null, basis: ["No contributing events yet."] });
  }

  // --- METRIC ----------------------------------------------------------------
  const today = contributing.latestLocalDate ?? localDate(Date.now(), pulse.timezone);
  const coverageScores: number[] = [];
  const coverageBasis: string[] = [];
  const windowStart = new Date(Date.now() - windowDays * 86_400_000).toISOString().slice(0, 10);
  for (const metricId of [outcomeMetricId, exposureMetricId]) {
    const def = pulse.registry.get(metricId);
    if (!def) continue;
    const series = dailySeries(pulse.store.all(), def, { fillGaps: false, to: today });
    let withData = 0;
    let windowLength = 0;
    for (let i = 0; i < series.dates.length; i += 1) {
      if (series.dates[i]! <= windowStart) continue;
      windowLength += 1;
      const value = series.values[i]!;
      if (Number.isFinite(value)) withData += 1;
    }
    const coverage = windowLength > 0 ? withData / windowLength : 0;
    coverageScores.push(coverage);
    coverageBasis.push(`${def.name}: ${withData}/${windowLength} days`);
  }
  layers.push({
    id: "metric",
    label: "Metric coverage",
    score: coverageScores.length ? Math.min(...coverageScores) : null,
    basis: coverageBasis,
  });

  // --- TIMESTAMP alignment ----------------------------------------------------
  if (events.length > 0) {
    const aligned = events.filter((e) => Boolean(e.timezone) && e.attributes?.["timeEstimated"] !== true).length;
    layers.push({
      id: "timestamp",
      label: "Timestamp alignment",
      score: aligned / events.length,
      n: events.length,
      basis: [`${aligned}/${events.length} rows have an explicit timezone and measured time`],
    });
  } else {
    layers.push({ id: "timestamp", label: "Timestamp alignment", score: null, basis: ["No contributing events yet."] });
  }

  // --- STATISTICAL + CONFOUNDER + REPLICATION (from the pair's best finding) ----
  const related = pulse
    .findings()
    .filter((f) => f.metricIds.includes(outcomeMetricId) && f.metricIds.includes(exposureMetricId))
    .sort((a, b) => b.confidence.score - a.confidence.score);
  const finding: Finding | undefined = related[0];

  if (finding) {
    layers.push({
      id: "statistical",
      label: "Statistical relationship",
      score: finding.confidence.score,
      basis: [`effect ${finding.effect.label}`, ...finding.confidence.reasons.slice(0, 2)],
    });

    const total = finding.confounders.length;
    const controlled = finding.confounders.filter((c) => c.status === "controlled").length;
    layers.push({
      id: "confounder",
      label: "Confounder control",
      score: total > 0 ? controlled / total : null,
      n: total,
      basis:
        total > 0
          ? finding.confounders.map((c) => `${c.name}: ${c.status}`)
          : ["No confounder checks were possible on this relationship."],
    });

    const status = finding.replicationStatus ?? "new";
    layers.push({
      id: "replication",
      label: "Replication",
      score: REPLICATION_SCORE[status],
      basis: [`status: ${status}`],
    });
  } else {
    for (const [id, label] of [
      ["statistical", "Statistical relationship"],
      ["confounder", "Confounder control"],
      ["replication", "Replication"],
    ] as const) {
      layers.push({ id, label, score: null, basis: ["No published finding links these two metrics yet."] });
    }
  }

  // --- ACTION (recommendation linked to either metric) -------------------------
  const recommendation = pulse
    .recommendations()
    .find((r) => r.metricIds.some((id) => id === outcomeMetricId || id === exposureMetricId));
  if (recommendation) {
    const factor = CAUSAL_FACTOR[recommendation.causalStatus] ?? 0.6;
    layers.push({
      id: "action",
      label: "Action confidence",
      score: recommendation.factors.evidenceConfidence * factor,
      basis: [
        `${recommendation.evidenceClass} Â· ${recommendation.causalStatus}`,
        `expected benefit ${recommendation.factors.expectedBenefit.toFixed(2)}`,
      ],
    });
  }

  return assembleLayeredConfidence(outcomeMetricId, exposureMetricId, layers);
}

/** Pure assembly so tests can pin ordering/weakest logic without an engine. */
export function assembleLayeredConfidence(
  outcomeMetricId: string,
  exposureMetricId: string,
  layers: ConfidenceLayer[],
): LayeredConfidence {
  const present = layers.filter((layer) => layer.score !== null) as (ConfidenceLayer & { score: number })[];
  const overall = present.length
    ? present.reduce((sum, layer) => sum + Math.min(1, Math.max(0, layer.score)), 0) / present.length
    : null;

  let weakest: (ConfidenceLayer & { score: number }) | null = null;
  for (const layer of present) {
    if (!weakest || layer.score < weakest.score) weakest = layer;
  }

  let reading: string;
  if (overall === null) {
    reading = "No layer can be assessed yet — keep collecting.";
  } else if (weakest && (weakest.score < 0.5 || weakest.score < overall - 0.1)) {
    // Weak is relative or absolute: a layer dragging clearly below its
    // siblings is the actionable part even when nothing is outright bad.
    reading = `${weakest.label} is the weak link (${Math.round(weakest.score * 100)}%) — improving it raises the whole chain.`;
  } else {
    reading = `All assessable layers are at least moderate (${present
      .map((l) => `${l.label} ${Math.round(l.score * 100)}%`)
      .join(", ")}).`;
  }

  return { outcomeMetricId, exposureMetricId, layers, overall: overall === null ? null : Math.round(overall * 100) / 100, weakest, reading };
}





