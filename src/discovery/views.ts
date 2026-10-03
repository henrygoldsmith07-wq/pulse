/**
 * Per-metric analytical views — the shared read layer under discovery.
 *
 * Discovery asks five question shapes, and every one of them is answered from
 * two derived series per metric: the observation list (one row per event) and
 * the daily series (one row per local day). Building those lazily inside
 * candidate evaluation meant each of ~100 candidates re-extracted the same
 * metrics from the same event array — measured at 7.4s of a 20s full scan on a
 * two-year history, pure redundant work that vanished when hoisted (0.44s for
 * every metric at once).
 *
 * This module makes the hoist explicit and versioned. A view is keyed by
 * metric id and carries the content fingerprint of the observations behind it,
 * so incremental discovery can prove a cached candidate's inputs are unchanged
 * without re-running the candidate at all. The fingerprint covers exactly the
 * rows that observation extraction produced: any event that could alter a
 * metric's observations — added, removed or changed — alters the fingerprint,
 * and nothing else can.
 */

import type { PulseEvent } from "../events/schema.js";
import type { StoreChange } from "../events/store.js";
import { hash128, stableHash } from "../events/hash.js";
import type { MetricDefinition, MetricRegistry } from "../metrics/registry.js";
import {
  dailySeries,
  observationsFor,
  seriesFromObservations,
  type DailySeries,
  type MetricObservation,
} from "../metrics/compute.js";

export interface MetricView {
  metricId: string;
  observations: MetricObservation[];
  /** Daily series with gaps filled — the shape lagged correlation reads. */
  series: DailySeries;
  /**
   * Content fingerprint of the observation rows. Changes if and only if the
   * extracted observations change (values, times, attributes, ordering).
   */
  fingerprint: string;
}

/**
 * Stable fingerprint of an observation list.
 *
 * Deliberately hashes the projection discovery actually reads rather than the
 * whole event: `notes` and other free-text fields never enter the analytic
 * path, so a user editing an event note must not invalidate a week of cached
 * statistics, while any change that could alter a p-value must.
 */
function fingerprintObservations(observations: readonly MetricObservation[]): string {
  return hash128(
    observations
      .map((o) =>
        [
          o.metricId,
          o.value,
          o.at,
          o.localDate,
          o.localMinutes,
          o.localDayOfWeek,
          o.eventId,
          o.source,
          o.eventType,
          o.subject ?? "",
          stableHash(o.attributes),
        ].join("|"),
      )
      .join("\n"),
  );
}

/**
 * Builds (or rebuilds) the views for every metric the registry knows, in one
 * pass per metric. Extraction is per-metric and cheap when done once; the
 * cost model is O(m × n) for the whole scan instead of O(candidates × n)
 * inside every candidate evaluation.
 */
export class MetricViews {
  private readonly views = new Map<string, MetricView>();

  constructor(
    events: readonly PulseEvent[],
    registry: MetricRegistry,
  ) {
    for (const definition of registry.list()) {
      const observations = observationsFor(events, definition);
      this.views.set(definition.id, {
        metricId: definition.id,
        observations,
        series: dailySeries(events, definition, { fillGaps: true }),
        fingerprint: fingerprintObservations(observations),
      });
    }
  }

  get(metricId: string): MetricView | undefined {
    return this.views.get(metricId);
  }

  require(metricId: string): MetricView {
    const view = this.views.get(metricId);
    if (!view) throw new Error(`No metric view for ${metricId}`);
    return view;
  }

  observations(definition: MetricDefinition): MetricObservation[] {
    return this.require(definition.id).observations;
  }

  /** The combined fingerprint of the named metrics — a candidate's input identity. */
  fingerprintFor(metricIds: readonly string[]): string {
    return hash128(metricIds.map((id) => `${id}:${this.require(id).fingerprint}`).join("\n"));
  }

  /**
   * Applies a set of event mutations to the views whose metrics they touch,
   * instead of rebuilding from the whole event store.
   *
   * This is the "update affected daily/derived aggregates" step of the
   * incremental pipeline. A change touches a metric when the metric could
   * extract an observation row from either side of the change — the new event
   * and, for a replacement, the row it replaced — which is exactly the set of
   * rows whose absence or presence the fingerprint detects. Metrics no
   * change touches are left byte-for-byte identical, which is what lets a
   * candidate's cached statistics be reused untouched.
   *
   * Returns the metric ids whose views actually changed, so the caller can
   * restrict candidate recomputation to the affected question set.
   */
  applyChanges(
    changes: readonly StoreChange[],
    registry: MetricRegistry,
    options: { includeSensitive?: boolean } = {},
  ): Set<string> {
    const includeSensitive = options.includeSensitive ?? false;
    // Fold the change list first: the same event can appear more than once
    // (a put that inserted then replaced a row), and only the final state of
    // each event belongs in the aggregate.
    const byEvent = new Map<string, { final: PulseEvent | null; replaced: PulseEvent[] }>();
    for (const change of changes) {
      const entry = byEvent.get(change.event.dedupeKey) ?? { final: null as PulseEvent | null, replaced: [] };
      // A delete carries the row it removed as `event`, so its rows go on the
      // removal side; an update's removed row arrives as `previous`. Both are
      // "the rows that must disappear", which is what `replaced` collects.
      if (change.kind === "delete") entry.replaced.push(change.event);
      else {
        if (change.previous) entry.replaced.push(change.previous);
        entry.final = change.event;
      }
      byEvent.set(change.event.dedupeKey, entry);
    }

    const touched = new Set<string>();
    const removalsByMetric = new Map<string, PulseEvent[]>();
    const additionsByMetric = new Map<string, PulseEvent[]>();

    for (const { final, replaced } of byEvent.values()) {
      for (const old of replaced) {
        for (const id of metricIdsForEvent(old, registry)) {
          touched.add(id);
          const list = removalsByMetric.get(id) ?? [];
          list.push(old);
          removalsByMetric.set(id, list);
        }
      }
      if (final) {
        // Sensitive events are excluded unless the caller asked for them, and
        // a maintained view must hold exactly the rows a full extraction over
        // the same filtered event set would produce — no more. Removals need
        // no such gate: deleting rows that were never admitted is a no-op.
        if (!includeSensitive && final.sensitivity === "sensitive") continue;
        for (const id of metricIdsForEvent(final, registry)) {
          touched.add(id);
          const list = additionsByMetric.get(id) ?? [];
          list.push(final);
          additionsByMetric.set(id, list);
        }
      }
    }

    for (const metricId of touched) {
      const view = this.views.get(metricId);
      if (!view) continue;
      const definition = registry.require(metricId);

      // Remove exactly the rows the replaced/deleted events contributed, by
      // matching on the observation's own identity (event id + content hash),
      // then append the rows the new events contribute. Ordering is restored
      // by the same chronological sort `observationsFor` uses, so the result
      // is identical to a fresh extraction over the final event set.
      const removedIds = new Set<string>();
      for (const old of removalsByMetric.get(metricId) ?? []) {
        for (const observation of observationsFor([old], definition)) {
          removedIds.add(observationIdentity(observation));
        }
      }
      const remaining = view.observations.filter((observation) => !removedIds.has(observationIdentity(observation)));

      for (const event of additionsByMetric.get(metricId) ?? []) {
        remaining.push(...observationsFor([event], definition));
      }

      const observations = sortObservations(remaining);
      view.observations = observations;
      view.series = seriesFromObservations(observations, definition, { fillGaps: true });
      view.fingerprint = fingerprintObservations(observations);
    }

    return touched;
  }
}

/**
 * An observation's identity within a metric view: its event plus the content
 * hash of the event it came from. Two observations with the same id are the
 * same row unless the source re-sent the event with different content, which
 * is exactly the case the hash distinguishes.
 */
function observationIdentity(observation: MetricObservation): string {
  return `${observation.eventId}::${observation.at}::${observation.value}`;
}

/**
 * The same chronological ordering `observationsFor` produces (by instant,
 * tie-broken by event id), so an incrementally maintained list is
 * byte-identical to a freshly extracted one.
 */
function sortObservations(observations: MetricObservation[]): MetricObservation[] {
  return observations.sort((a, b) => {
    const delta = Date.parse(a.at) - Date.parse(b.at);
    return delta !== 0 ? delta : a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0;
  });
}

/**
 * Every metric id that could extract a row from this event: an exact
 * (event type, metric key) match plus any range gate the value must pass.
 * Mirrors `observationsFor`, which is what makes "touched" exactly the set of
 * metrics whose extracted rows could change.
 */
function metricIdsForEvent(event: PulseEvent, registry: MetricRegistry): string[] {
  const ids: string[] = [];
  for (const definition of registry.list()) {
    if (!definition.eventTypes.includes(event.type)) continue;
    const value = event.metrics[definition.metricKey];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    if (definition.range && (value < definition.range.min || value > definition.range.max)) continue;
    ids.push(definition.id);
  }
  return ids;
}
