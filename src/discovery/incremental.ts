/**
 * Incremental discovery.
 *
 * The problem this solves, measured rather than assumed: on a two-year
 * history a full discovery scan took ~20s, and it ran in full after every
 * automatic sync — every five minutes and on every tab focus. Cost grew with
 * history length forever.
 *
 * The design refuses the tempting shortcut. Caching "the last few findings"
 * would be wrong, because multiple-testing correction depends on the whole
 * candidate family: reusing a corrected p-value computed against a stale
 * family silently changes the false-discovery rate, which trades a slow app
 * for wrong statistics. So the cache sits at the only layer where reuse is
 * provably safe: a candidate's *own* statistical evaluation, keyed by a
 * fingerprint of exactly the data it reads.
 *
 * The equivalence argument, in one paragraph: a candidate evaluation is a
 * pure function of its two metrics' observation rows (the extractors are pure
 * and the statistics are deterministic). The fingerprint covers precisely
 * those rows plus the metric definitions involved, so a cache hit means the
 * pure function would return the same value again — reuse cannot change a
 * number. Everything downstream — serial-dependence widening, family
 * grouping, BH/BY correction, effect gates, confounder checks, finding
 * composition, rejection trail — runs fresh over the complete candidate set
 * on every scan. A family is therefore corrected over its full membership
 * every time any member is recomputed, and a family whose members are all
 * cache hits is corrected over exactly the same numbers a full scan would
 * compute, because every one of those numbers is proven unchanged.
 *
 * What a scan with one new day costs: candidates whose metrics saw no change
 * are cache hits; every candidate involving a changed metric recomputes, and
 * since a family groups candidates by outcome metric, each affected family is
 * recomputed whole. That is the granularity the statistics actually require.
 */

import type { EvaluatedCandidate } from "./candidates.js";
import { hash128 } from "../events/hash.js";
import type { MetricRegistry } from "../metrics/registry.js";
import { stableHash } from "../events/hash.js";

/** Stores and recalls per-candidate statistical evaluations by input fingerprint. */
export interface CandidateEvaluationCache {
  recall(candidateId: string, fingerprint: string): EvaluatedCandidate | undefined;
  store(candidateId: string, fingerprint: string, result: EvaluatedCandidate): void;
}

export interface EvaluationCacheStats {
  hits: number;
  misses: number;
  entries: number;
}

export class DiscoveryEvaluationCache implements CandidateEvaluationCache {
  private readonly entries = new Map<string, { fingerprint: string; result: EvaluatedCandidate }>();
  private hits = 0;
  private misses = 0;

  recall(candidateId: string, fingerprint: string): EvaluatedCandidate | undefined {
    const entry = this.entries.get(candidateId);
    if (entry && entry.fingerprint === fingerprint) {
      this.hits += 1;
      return entry.result;
    }
    this.misses += 1;
    return undefined;
  }

  store(candidateId: string, fingerprint: string, result: EvaluatedCandidate): void {
    this.entries.set(candidateId, { fingerprint, result });
  }

  /**
   * Drops entries for candidates the current scan no longer generates (a
   * metric vanished, or its definition stopped producing candidates), so
   * memory tracks the live candidate set rather than the union of every scan.
   */
  retain(liveCandidateIds: ReadonlySet<string>): void {
    for (const id of [...this.entries.keys()]) {
      if (!liveCandidateIds.has(id)) this.entries.delete(id);
    }
  }

  clear(): void {
    this.entries.clear();
    this.hits = 0;
    this.misses = 0;
  }

  stats(): EvaluationCacheStats {
    return { hits: this.hits, misses: this.misses, entries: this.entries.size };
  }
}

/**
 * The input identity of one candidate's evaluation: the fingerprints of the
 * observations behind its outcome (and exposure, when it has one), the metric
 * definitions themselves, and the candidate's own parameters.
 *
 * Definition hashes are included because a metric-definition change — a new
 * range gate, a renamed aggregation, a changed min-sample floor — alters what
 * extraction produces without any event changing. Excluding them would let a
 * redefinition silently reuse statistics computed under the old rules.
 */
export function candidateInputFingerprint(
  candidateId: string,
  outcomeMetricId: string,
  exposureMetricId: string | undefined,
  views: { fingerprintFor(ids: readonly string[]): string },
  registry: MetricRegistry,
): string {
  const ids = exposureMetricId ? [outcomeMetricId, exposureMetricId] : [outcomeMetricId];
  const definitions = ids.map((id) => {
    const definition = registry.get(id);
    return definition ? stableHash(definition) : "missing";
  });
  return hash128(`${candidateId}\n${views.fingerprintFor(ids)}\n${definitions.join("\n")}`);
}

/**
 * What the engine last successfully analysed, and what it is looking at now.
 *
 * The UI reads this instead of inventing its own "busy" flag: a scan that has
 * not run since the store's revision moved is `stale`, a scan in flight is
 * `analysing`, and a scan that completed against the current boundary is
 * `ready`. Fingerprints cover the non-event inputs a scan depends on, so a
 * consent change or a source-quality change is visible here even when no
 * event arrived.
 */
export interface AnalysisState {
  status: "idle" | "analysing" | "stale" | "ready";
  /** Store revision the last successful scan analysed. */
  analysedRevision: number;
  /** Store revision now. */
  currentRevision: number;
  lastAnalysedAt: string | null;
  lastMode: "full" | "incremental" | null;
  candidatesEvaluated: number;
  candidatesReused: number;
  familiesRecomputed: number;
  findingsCount: number;
}

export interface ScanBoundary {
  revision: number;
  eventCount: number;
  /** Digest of consent grants, quality grades and metric definitions. */
  contextFingerprint: string;
}

/**
 * Digest of every non-event input a scan's output depends on: consent
 * (which sources' events exist at all), source-quality grades (which feed
 * confidence composition), and metric definitions (which drive extraction and
 * candidate generation). When this moves, the previous scan's composed
 * output is stale even if no event arrived.
 */
export function scanContextFingerprint(
  consent: { list(): { source: string; granted: boolean; scopes?: readonly string[] }[] },
  qualities: readonly unknown[],
  registry: MetricRegistry,
): string {
  return hash128(
    [
      stableHash(
        consent
          .list()
          .map((grant) => ({ source: String(grant.source), granted: grant.granted, scopes: [...(grant.scopes ?? [])] }))
          .sort((a, b) => a.source.localeCompare(b.source)),
      ),
      stableHash(qualities),
      stableHash(registry.list()),
    ].join("\n"),
  );
}
