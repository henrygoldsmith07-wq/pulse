/**
 * Pure selective-deletion predicates.
 *
 * "Delete my data" is only trustworthy when the user can see *exactly* what
 * will go before it does. This module turns a declarative selection —
 * sources, categories, types, metric keys, a date window — into the pair of
 * lists a confirmation UI needs: what matches and what survives. It is pure
 * by contract: the input array is never mutated (a deep-frozen input works),
 * and both outputs are fresh arrays in input order.
 *
 * Semantics, precisely:
 *
 *  - Within one filter, dimensions combine with AND ("source revise AND type
 *    revise.review"); values inside a dimension combine with OR ("sources
 *    [revise, arise]" means either).
 *  - All matching is exact string equality. There is deliberately no glob or
 *    substring mode: a fuzzy deletion predicate is how the wrong data dies.
 *  - Unknown sources/categories/types simply match nothing — fail-closed
 *    silence. A typo in a deletion request must never widen what is deleted,
 *    and an unrecognised value cannot be silently reinterpreted.
 *  - `dateFrom`/`dateTo` are INCLUSIVE on both ends, unlike the store's
 *    query (whose upper bound is exclusive): a confirmation UI speaks in
 *    human ranges like "everything up to and including Friday", and an
 *    off-by-one at the boundary would either strand or slaughter a day.
 */

import type { PulseEvent } from "./schema.js";
import { toInstant } from "./time.js";

/** Declarative selection; every dimension is optional and absent = no constraint. */
export interface SelectionFilter {
  /** Exact source ids. */
  sources?: readonly string[];
  /** Inclusive lower bound on occurredAt (anything `toInstant` reads). */
  dateFrom?: string | number | Date;
  /** Inclusive upper bound on occurredAt. */
  dateTo?: string | number | Date;
  /** Exact category names. */
  categories?: readonly string[];
  /** Exact metric keys; an event matches if it carries ANY listed key. */
  metricKeys?: readonly string[];
  /** Exact event types (underscored forms included). */
  types?: readonly string[];
}

export type SelectionPredicate = (event: PulseEvent) => boolean;

export type ComposeMode = "all" | "any";

function asSet(values: readonly string[] | undefined): Set<string> | null {
  return values && values.length > 0 ? new Set(values) : null;
}

function predicateOf(selection: SelectionFilter | SelectionPredicate): SelectionPredicate {
  if (typeof selection === "function") return selection;
  const sources = asSet(selection.sources);
  const categories = asSet(selection.categories);
  const types = asSet(selection.types);
  const metricKeys = asSet(selection.metricKeys);
  // An empty date window (both bounds given but inverted) still behaves
  // honestly: nothing falls between it, so nothing matches.
  const fromMs = selection.dateFrom === undefined ? null : toInstant(selection.dateFrom);
  const toMs = selection.dateTo === undefined ? null : toInstant(selection.dateTo);

  return (event: PulseEvent): boolean => {
    if (sources && !sources.has(event.source)) return false;
    if (categories && !categories.has(event.category)) return false;
    if (types && !types.has(event.type)) return false;
    if (metricKeys) {
      let carries = false;
      for (const key of metricKeys) {
        if (event.metrics[key] !== undefined) {
          carries = true;
          break;
        }
      }
      if (!carries) return false;
    }
    const at = toInstant(event.occurredAt);
    if (fromMs !== null && at < fromMs) return false;
    if (toMs !== null && at > toMs) return false;
    return true;
  };
}

/**
 * Splits events into `{matching, kept}` for a selection. Never mutates the
 * input; both lists are fresh arrays preserving input order, so rendering
 * the two sides of a confirmation dialog needs no re-sorting.
 */
export function selectEvents(
  events: readonly PulseEvent[],
  selection: SelectionFilter | SelectionPredicate,
): { matching: PulseEvent[]; kept: PulseEvent[] } {
  const predicate = predicateOf(selection);
  const matching: PulseEvent[] = [];
  const kept: PulseEvent[] = [];
  for (const event of events) {
    (predicate(event) ? matching : kept).push(event);
  }
  return { matching, kept };
}

/**
 * Composes several selections into one predicate.
 *
 * Precedence, outermost to innermost: within a filter, dimensions AND and
 * their values OR (see module header); across filters, the mode decides —
 * `"all"` keeps an event only when EVERY filter matches it (intersection),
 * `"any"` keeps it when AT LEAST ONE does (union). The zero-filter
 * identities follow set algebra and fail safe: `"all"` of nothing is
 * everything, `"any"` of nothing is NOTHING — composing an empty `"any"`
 * cannot accidentally become a select-all on a delete path.
 */
export function composeSelect(
  ...parts: ReadonlyArray<SelectionFilter | SelectionPredicate | ComposeMode>
): SelectionPredicate {
  const last = parts[parts.length - 1];
  const hasMode = typeof last === "string";
  const mode: ComposeMode = hasMode ? (last as ComposeMode) : "all";
  if (mode !== "all" && mode !== "any") {
    throw new Error(`composeSelect: mode must be "all" or "any" (received "${String(mode)}")`);
  }
  const filters = (hasMode ? parts.slice(0, -1) : [...parts]) as ReadonlyArray<SelectionFilter | SelectionPredicate>;
  const predicates = filters.map((part) => predicateOf(part));

  if (predicates.length === 0) {
    return mode === "all"
      ? (): boolean => true
      : (): boolean => false;
  }
  if (mode === "all") {
    return (event: PulseEvent): boolean => predicates.every((predicate) => predicate(event));
  }
  return (event: PulseEvent): boolean => predicates.some((predicate) => predicate(event));
}

export interface SelectionSummary {
  count: number;
  bySource: Record<string, number>;
  byCategory: Record<string, number>;
  /** Earliest/latest occurredAt among matching events; null when nothing matched. */
  dateRange: { from: string | null; to: string | null };
}

/**
 * Totals a matching list for a confirmation UI. ISO instants from
 * normalisation are fixed-width UTC strings, so lexicographic min/max are
 * chronological min/max without any parsing.
 */
export function summariseSelection(matching: readonly PulseEvent[]): SelectionSummary {
  const bySource: Record<string, number> = {};
  const byCategory: Record<string, number> = {};
  let from: string | null = null;
  let to: string | null = null;

  for (const event of matching) {
    bySource[event.source] = (bySource[event.source] ?? 0) + 1;
    byCategory[event.category] = (byCategory[event.category] ?? 0) + 1;
    if (from === null || event.occurredAt < from) from = event.occurredAt;
    if (to === null || event.occurredAt > to) to = event.occurredAt;
  }

  return { count: matching.length, bySource, byCategory, dateRange: { from, to } };
}
