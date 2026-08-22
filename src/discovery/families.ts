/**
 * Automatic family grouping for multiple-testing correction.
 *
 * The discovery engine splits Benjamini-Hochberg into one family per outcome
 * metric (engine.ts groups by `candidate.outcomeMetricId`). That is the right
 * granularity only while every outcome is an independent question. When two
 * outcome metrics are two views of ONE underlying signal (e.g. a raw count
 * and a derived ratio from the same events), asking "what affects this?"
 * twice is one question wearing two names, and per-metric families
 * over-correct: each copy of the question pays the full FDR penalty alone.
 *
 * Resolution order, cheapest and most trustworthy first:
 *   1. Derivation metadata — if the metric definition declares what it was
 *      derived from, all descendants of one source share `derived:<source>`.
 *   2. Declared family tag — an explicit editorial grouping wins next.
 *   3. Per-metric fallback — the engine's current behaviour, unchanged.
 *
 * LIMITATION, documented deliberately: neither `MetricDefinition.derivedFrom`
 * nor a `family` tag exists in metrics/registry.ts today, so in practice every
 * metric lands in case 3 and this module is behaviour-neutral until the
 * registry gains metadata. Both fields are read structurally (not imported),
 * so adding either to MetricDefinition upgrades grouping with no change here.
 * The honest alternative — inventing heuristic grouping by name or category —
 * was rejected: silently merging unrelated outcomes would UNDER-correct,
 * which is strictly more dangerous than over-correcting.
 */

import type { Candidate } from "./candidates.js";
import type { MetricDefinition, MetricRegistry } from "../metrics/registry.js";

/**
 * Forward-compatible shape: the optional derivation/family fields a future
 * MetricDefinition may carry. Read structurally so this file does not have
 * to be edited when they arrive.
 */
interface FamilyMetadata {
  /** Id of the underlying source signal this metric was derived from. */
  derivedFrom?: string;
  /** Explicit editorial family tag. */
  family?: string;
}

export function assignFamily(candidate: Candidate, registry: MetricRegistry): string {
  const definition = registry.get(candidate.outcomeMetricId) as
    | (MetricDefinition & FamilyMetadata)
    | undefined;

  // Case 1: derived metrics of one source signal are one hypothesis.
  const derivedFrom = definition?.derivedFrom;
  if (typeof derivedFrom === "string" && derivedFrom.trim() !== "") {
    return `derived:${derivedFrom}`;
  }

  // Case 2: an explicit editorial family tag.
  const family = definition?.family;
  if (typeof family === "string" && family.trim() !== "") {
    return `family:${family}`;
  }

  // Case 3: today's default — one family per outcome metric. Also covers an
  // unknown metric id, where guessing a family would fabricate information.
  return `metric:${candidate.outcomeMetricId}`;
}

export interface FamilyDescription {
  key: string;
  /** Number of candidate comparisons inside the family. */
  size: number;
  /** Distinct outcome metrics contributing, sorted for stable display. */
  memberMetrics: string[];
}

/**
 * Describes the BH families a scan WOULD use, so callers can show how the
 * correction burden is split before running it. Deterministic ordering:
 * families sorted by key, members sorted within.
 */
export function describeFamilies(
  candidates: readonly Candidate[],
  registry: MetricRegistry,
): FamilyDescription[] {
  const grouped = new Map<string, { size: number; members: Set<string> }>();
  for (const candidate of candidates) {
    const key = assignFamily(candidate, registry);
    const entry = grouped.get(key);
    if (entry) {
      entry.size += 1;
      entry.members.add(candidate.outcomeMetricId);
    } else {
      grouped.set(key, { size: 1, members: new Set([candidate.outcomeMetricId]) });
    }
  }

  return [...grouped.entries()]
    .map(([key, entry]) => ({ key, size: entry.size, memberMetrics: [...entry.members].sort() }))
    .sort((a, b) => a.key.localeCompare(b.key));
}
