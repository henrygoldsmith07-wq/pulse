/**
 * Incremental ↔ full discovery equivalence.
 *
 * The single property that makes caching acceptable in a statistical engine:
 * an incremental scan — one that reuses every candidate evaluation whose
 * input rows are provably unchanged — must produce exactly the same
 * analytical outcome as the identical scan with reuse switched off.
 *
 * "Exactly" is literal: the same findings, in the same order, with the same
 * statistics, the same corrected p-values, the same family sizes, and the
 * same rejection trail with the same reasons. A partial re-scan that quietly
 * reuses a corrected p-value computed against a stale family would pass a
 * loose comparison and still change the false-discovery rate, so the
 * comparison below is on serialised output, not a hand-picked subset.
 *
 * How the comparisons are framed, and why:
 *
 *   - REUSE EQUIVALENCE runs the same mutation sequence on two engines that
 *     differ in exactly one thing — `forceFull`. Everything downstream of the
 *     cache (widening, family correction, finding composition, rejection
 *     trail) is recomputed fresh on both, so byte-equality isolates the cache.
 *
 *   - DATA EQUIVALENCE compares an incremental engine's scan against a cold
 *     engine's first scan over the same final data. The discovery statistics
 *     must match exactly; the replication/contradiction status is compared
 *     separately because it is *supposed* to depend on scan history — a claim
 *     seen twice is `replicated`, and that is a fact about the engine's
 *     history, not about the data. Comparing it against a cold engine would
 *     be asserting that the replication ledger does not work.
 *
 * The scenario matrix mirrors how real data actually changes:
 *   - additions (a sync that lands one new day)
 *   - deletions (forget a source, delete a range, delete selected events)
 *   - upstream edits (the same record re-sent with different content)
 *   - changed quality scores (a source degrades between scans)
 *   - metric-definition changes (a registry swap)
 *   - consent changes (a source is revoked)
 *   - contradictory findings (a later scan sees the same pair point the other way)
 *   - sensitive-event inclusion (a scan that opts into rows others exclude)
 */

import { describe, expect, it } from "vitest";
import { Pulse } from "../src/pulse.js";
import { normaliseEvent } from "../src/events/normalise.js";
import type { SourceId } from "../src/events/schema.js";
import type { RawEventInput } from "../src/events/normalise.js";
import { createDefaultRegistry, DEFAULT_METRICS } from "../src/metrics/catalogue.js";
import { MetricRegistry, type MetricDefinition } from "../src/metrics/registry.js";
import { createRng } from "../src/statistics/random.js";
import { discoverRelationships, type DiscoveryReport } from "../src/discovery/engine.js";
import { DiscoveryEvaluationCache } from "../src/discovery/incremental.js";

const NOW_MS = Date.parse("2026-01-10T00:00:00Z");
const TZ = "UTC";

/**
 * The discovery statistics a scan claims. Deliberately excludes the
 * replication/contradiction status, which the facade's ledgers own and which
 * depends on scan history by design (see the header).
 */
function analyticalOutcome(report: DiscoveryReport): unknown {
  return {
    findings: report.findings.map((finding) => ({
      id: finding.id,
      title: finding.title,
      statement: finding.statement,
      metricIds: finding.metricIds,
      sources: finding.sources,
      sampleSize: finding.sampleSize,
      sampleDescription: finding.sampleDescription,
      effect: finding.effect,
      test: finding.test,
      confidence: finding.confidence,
      confounders: finding.confounders,
      causalityNote: finding.causalityNote,
      nextAction: finding.nextAction,
      evidence: finding.evidence,
      tags: finding.tags,
      counterfactual: finding.counterfactual ?? null,
    })),
    rejected: report.rejected.map((entry) => ({
      kind: entry.candidate.kind,
      question: entry.candidate.question,
      outcomeMetricId: entry.candidate.outcomeMetricId,
      exposureMetricId: entry.candidate.exposureMetricId ?? null,
      reason: entry.reason,
    })),
    familySize: report.familySize,
    familyCount: report.familyCount,
    largestFamilySize: report.largestFamilySize,
    candidatesGenerated: report.candidatesGenerated,
    candidatesEvaluated: report.candidatesEvaluated,
    fdrLevel: report.fdrLevel,
    fdrMethod: report.fdrMethod,
    essWidenedCandidates: report.essWidenedCandidates,
    expectedFalseDiscoveries: report.expectedFalseDiscoveries,
  };
}

/** The ledger-owned fields, compared only between engines with equal histories. */
function ledgerOutcome(report: DiscoveryReport): unknown {
  return report.findings.map((finding) => ({
    id: finding.id,
    replicationStatus: finding.replicationStatus ?? null,
    contradictionNote: finding.contradictionNote ?? null,
  }));
}

const ctx = {
  connectorId: "equivalence-harness",
  connectorVersion: "1.0.0",
  syncId: "equivalence",
  ingestMode: "synthetic" as const,
  timezone: TZ,
  now: () => NOW_MS,
};

/** One day of study + training + sleep, deterministic in its seed. */
function dayRecords(dayIndex: number, seed = "eq", direction: 1 | -1 = 1): RawEventInput[] {
  const rng = createRng(`${seed}:${dayIndex}`);
  const base = NOW_MS - (400 - dayIndex) * 86_400_000;
  const rpe = 5 + Math.sin(dayIndex / 7) * 1.5 + rng.next();
  // `direction` plants the sign of the effort→accuracy relationship, so a
  // negative half genuinely pushes the same claim the other way and the
  // contradiction ledger has something real to record.
  const accuracy = Math.min(0.98, Math.max(0.2, 0.55 + direction * 0.02 * (rpe - 5) + rng.next() * 0.15));
  const records: RawEventInput[] = [];
  for (let i = 0; i < 10; i += 1) {
    records.push({
      source: "revise",
      sourceEventId: `eq-review-${dayIndex}-${i}`,
      type: "revise.review",
      category: "study",
      occurredAt: new Date(base + (9 + i) * 3_600_000).toISOString(),
      metrics: { accuracy, response_ms: 4_000 + rng.next() * 8_000 },
      subject: i % 2 ? "physics" : "maths",
    });
  }
  records.push({
    source: "arise",
    sourceEventId: `eq-workout-${dayIndex}`,
    type: "arise.workout",
    category: "exercise",
    occurredAt: new Date(base + 17 * 3_600_000).toISOString(),
    metrics: { mean_rpe: rpe, total_volume_kg: 4_000 + rng.next() * 3_000 },
  });
  records.push({
    source: "wearable",
    sourceEventId: `eq-daily-${dayIndex}`,
    type: "wearable.daily",
    category: "wellbeing",
    occurredAt: new Date(base + 6 * 3_600_000).toISOString(),
    metrics: { sleep_minutes: 300 + Math.round(rng.next() * 180), resting_hr_bpm: 52 + Math.round(rng.next() * 12) },
  });
  return records;
}

function eventsFor(records: readonly RawEventInput[]) {
  return records.map((record) => normaliseEvent(record, ctx));
}

function freshPulse(): Pulse {
  return new Pulse({ timezone: TZ, now: () => NOW_MS });
}

/**
 * Runs `steps` against two engines that differ only in whether scans may
 * reuse cached evaluations, and asserts the final scans are byte-identical
 * including the ledger state. This is the cache-equivalence property.
 */
async function sameSequenceSameAnswer(
  steps: (engine: Pulse, forceFull: boolean) => Promise<void>,
): Promise<{ reused: number; total: number }> {
  const incremental = freshPulse();
  const full = freshPulse();
  await steps(incremental, false);
  await steps(full, true);

  const a = incremental.discover({ forceFull: true });
  const b = full.discover({ forceFull: true });
  // Both final scans are forced-full, so the comparison isolates the *history*
  // of reuse: if any earlier incremental scan had left a wrong cached value in
  // the engine's derived state, the ledgers or the cache would show it here.
  expect(JSON.stringify(analyticalOutcome(a))).toBe(JSON.stringify(analyticalOutcome(b)));
  expect(JSON.stringify(ledgerOutcome(a))).toBe(JSON.stringify(ledgerOutcome(b)));

  // And the same scan through the reuse path must equal the forced one.
  const c = incremental.discover();
  expect(JSON.stringify(analyticalOutcome(c))).toBe(JSON.stringify(analyticalOutcome(a)));
  expect(JSON.stringify(ledgerOutcome(c))).toBe(JSON.stringify(ledgerOutcome(a)));

  return { reused: c.evaluationsReused, total: c.candidatesGenerated };
}

describe("incremental discovery is byte-equivalent to full rediscovery", () => {
  it("adding one source's day changes only what it must, and matches a cold scan of the same data", async () => {
    const before = Array.from({ length: 120 }, (_, day) => dayRecords(day)).flat();
    // A realistic tiny sync: one source lands its new day (a wearable band's
    // daily row), not every source at once. The full-day case is covered by
    // the mutation-sequence test below.
    const newRows = dayRecords(120).filter((record) => record.source === "wearable");
    const after = [...before, ...newRows];

    const truth = freshPulse();
    await truth.store.put(eventsFor(after));
    const truthReport = truth.discover();

    const incremental = freshPulse();
    await incremental.store.put(eventsFor(before));
    incremental.discover();
    await incremental.store.put(eventsFor(newRows));
    const report = incremental.discover();

    expect(JSON.stringify(analyticalOutcome(report))).toBe(JSON.stringify(analyticalOutcome(truthReport)));
    // The tiny sync must actually reuse: candidates whose metrics saw nothing
    // new are served from the cache rather than recomputed.
    expect(report.evaluationsReused).toBeGreaterThan(0);
  });

  it("the same mutation sequence answers the same whether or not reuse happened", async () => {
    const history = Array.from({ length: 120 }, (_, day) => dayRecords(day)).flat();
    await sameSequenceSameAnswer(async (engine, forceFull) => {
      await engine.store.put(eventsFor(history));
      engine.discover({ forceFull });
      await engine.store.put(eventsFor(dayRecords(120)));
      engine.discover({ forceFull });
    });
  });

  it("a scan with nothing new is exactly the previous scan", async () => {
    const history = Array.from({ length: 120 }, (_, day) => dayRecords(day)).flat();
    const engine = freshPulse();
    await engine.store.put(eventsFor(history));
    const first = analyticalOutcome(engine.discover());
    const second = analyticalOutcome(engine.discover());
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("forgetting a source answers like a history that never had it (statistics)", async () => {
    const history = Array.from({ length: 120 }, (_, day) => dayRecords(day)).flat();
    const truth = freshPulse();
    await truth.store.put(eventsFor(history.filter((record) => record.source !== "wearable")));
    const truthReport = truth.discover();

    const incremental = freshPulse();
    await incremental.store.put(eventsFor(history));
    incremental.discover();
    await incremental.forgetSource("wearable" as SourceId);
    const report = incremental.discover();

    expect(JSON.stringify(analyticalOutcome(report))).toBe(JSON.stringify(analyticalOutcome(truthReport)));
  });

  it("deleting a range answers like a history that never had it (statistics)", async () => {
    const history = Array.from({ length: 120 }, (_, day) => dayRecords(day)).flat();
    const from = new Date(NOW_MS - (400 - 60) * 86_400_000).toISOString();
    const to = new Date(NOW_MS - (400 - 70) * 86_400_000).toISOString();
    const kept = history.filter((record) => {
      const at = String(record.occurredAt);
      return !(String(record.source) === "arise" && at >= from && at < to);
    });
    const truth = freshPulse();
    await truth.store.put(eventsFor(kept));
    const truthReport = truth.discover();

    const incremental = freshPulse();
    await incremental.store.put(eventsFor(history));
    incremental.discover();
    await incremental.store.deleteRange("arise" as SourceId, from, to);
    const report = incremental.discover();

    expect(JSON.stringify(analyticalOutcome(report))).toBe(JSON.stringify(analyticalOutcome(truthReport)));
  });

  it("an upstream edit answers like the edited data (statistics)", async () => {
    const history = Array.from({ length: 120 }, (_, day) => dayRecords(day)).flat();
    const editedRow = {
      ...dayRecords(50).find((record) => record.sourceEventId === "eq-workout-50")!,
      metrics: { mean_rpe: 9.5, total_volume_kg: 12_000 },
    };
    const merged = history.map((record) =>
      record.sourceEventId === "eq-workout-50" ? editedRow : record,
    );
    const truth = freshPulse();
    await truth.store.put(eventsFor(merged));
    const truthReport = truth.discover();

    const incremental = freshPulse();
    await incremental.store.put(eventsFor(history));
    incremental.discover();
    await incremental.store.put(eventsFor([editedRow]));
    const report = incremental.discover();

    expect(JSON.stringify(analyticalOutcome(report))).toBe(JSON.stringify(analyticalOutcome(truthReport)));
  });

  it("deleting selected events answers like the same history without them", async () => {
    const history = Array.from({ length: 120 }, (_, day) => dayRecords(day)).flat();
    const doomed = eventsFor(dayRecords(60));
    const truth = freshPulse();
    await truth.store.put(eventsFor(history).filter((event) => !doomed.some((d) => d.dedupeKey === event.dedupeKey)));
    const truthReport = truth.discover();

    const incremental = freshPulse();
    await incremental.store.put(eventsFor(history));
    incremental.discover();
    await incremental.store.deleteByIds(doomed.map((event) => event.dedupeKey));
    const report = incremental.discover();

    expect(JSON.stringify(analyticalOutcome(report))).toBe(JSON.stringify(analyticalOutcome(truthReport)));
  });

  it("the same deletion sequence answers the same whether or not reuse happened", async () => {
    const history = Array.from({ length: 120 }, (_, day) => dayRecords(day)).flat();
    const doomedKeys = eventsFor(dayRecords(60)).map((event) => event.dedupeKey);
    await sameSequenceSameAnswer(async (engine, forceFull) => {
      await engine.store.put(eventsFor(history));
      engine.discover({ forceFull });
      await engine.store.deleteByIds(doomedKeys);
      engine.discover({ forceFull });
    });
  });

  it("a quality change (a source degrading) matches a full scan graded the same way", async () => {
    const history = Array.from({ length: 120 }, (_, day) => dayRecords(day)).flat();
    const events = eventsFor(history);
    const degraded = createDefaultRegistry();

    // The same data graded two ways: the second scan's quality input differs,
    // which must change the confidence composition even though no event moved.
    const engine = freshPulse();
    await engine.store.put(events);
    engine.discover();
    const poorQualities = engine.quality().map((entry) => ({
      ...entry,
      score: entry.score * 0.4,
      grade: "poor" as const,
    }));

    const cache = new DiscoveryEvaluationCache();
    const full = discoverRelationships(engine.events(), {
      registry: degraded,
      qualities: poorQualities,
      now: () => NOW_MS,
    });
    const cached = discoverRelationships(engine.events(), {
      registry: degraded,
      qualities: poorQualities,
      now: () => NOW_MS,
      evaluationCache: cache,
    });

    expect(JSON.stringify(analyticalOutcome(cached))).toBe(JSON.stringify(analyticalOutcome(full)));
  });

  it("a consent change (source revoked) answers like the remaining data (statistics)", async () => {
    const history = Array.from({ length: 120 }, (_, day) => dayRecords(day)).flat();
    const truth = freshPulse();
    await truth.store.put(eventsFor(history.filter((record) => record.source !== "arise")));
    const truthReport = truth.discover();

    const incremental = freshPulse();
    await incremental.store.put(eventsFor(history));
    incremental.discover();
    await incremental.forgetSource("arise" as SourceId);
    const report = incremental.discover();

    expect(JSON.stringify(analyticalOutcome(report))).toBe(JSON.stringify(analyticalOutcome(truthReport)));
  });

  it("a metric-definition change is honoured, and the result matches a cold scan", () => {
    const history = Array.from({ length: 120 }, (_, day) => dayRecords(day)).flat();
    const events = eventsFor(history);

    // Two registries that disagree about one metric's floor. Catalogue
    // definitions are shared module-level objects, so each registry is built
    // from its own clones — mutating one must never leak into the other.
    const loose = registryFrom((definition) => ({ ...definition }));
    const strict = registryFrom((definition) =>
      definition.id === "study.accuracy"
        ? // Past the dataset's observation count (1200), so the floor genuinely
          // gates the metric out — a floor still below it would leave every
          // output unchanged and prove nothing about invalidation.
          { ...definition, minSampleForInsight: definition.minSampleForInsight + 100_000 }
        : { ...definition },
    );

    const cache = new DiscoveryEvaluationCache();
    const first = discoverRelationships(events, { registry: loose, now: () => NOW_MS, evaluationCache: cache });
    const second = discoverRelationships(events, { registry: strict, now: () => NOW_MS, evaluationCache: cache });

    // The stricter definition must change what is published — if the cache had
    // ignored the definition, these would be equal and the cache would be wrong.
    expect(JSON.stringify(analyticalOutcome(second))).not.toBe(JSON.stringify(analyticalOutcome(first)));
    // And the second scan must equal a cold scan under the same definition.
    const truth = discoverRelationships(events, { registry: strict, now: () => NOW_MS });
    expect(JSON.stringify(analyticalOutcome(second))).toBe(JSON.stringify(analyticalOutcome(truth)));
  });

  it("a contradicted finding is marked identically however the data arrived", async () => {
    // A claim seen pointing one way, then the same claim pointing the other:
    // the contradiction ledger must flag both sides, and the flag must not
    // depend on whether the scans reused cached statistics. The second scan
    // swaps the data rather than pooling it, because one scan over pooled data
    // computes one correlation — a contradiction needs two opposing sightings.
    const positive = Array.from({ length: 120 }, (_, day) => dayRecords(day, "pos", 1)).flat();
    const negative = Array.from({ length: 120 }, (_, day) => dayRecords(200 + day, "neg", -1)).flat();

    await sameSequenceSameAnswer(async (engine, forceFull) => {
      await engine.store.put(eventsFor(positive));
      engine.discover({ forceFull });
      // Forget the first period's rows and land the opposing one.
      await engine.store.deleteByIds(eventsFor(positive).map((event) => event.dedupeKey));
      await engine.store.put(eventsFor(negative));
      engine.discover({ forceFull });
    });

    const incremental = freshPulse();
    await incremental.store.put(eventsFor(positive));
    incremental.discover();
    await incremental.store.deleteByIds(eventsFor(positive).map((event) => event.dedupeKey));
    await incremental.store.put(eventsFor(negative));
    const report = incremental.discover();
    expect(report.findings.some((finding) => finding.replicationStatus === "contradicted")).toBe(true);
  });

  it("a scan that adds sensitive rows never reuses views built without them", () => {
    const history = Array.from({ length: 120 }, (_, day) => dayRecords(day)).flat();
    const journal: RawEventInput = {
      source: "reflect",
      sourceEventId: "eq-journal-1",
      type: "reflect.entry",
      category: "wellbeing",
      occurredAt: new Date(NOW_MS - 20 * 86_400_000).toISOString(),
      metrics: { mood: 3 },
      sensitivity: "sensitive",
    };
    // The engine takes pre-filtered event sets, so the exclusion is the
    // caller's: a normal scan sees history, an includeSensitive scan sees
    // history + the journal row.
    const withoutSensitive = eventsFor(history);
    const withSensitive = [...withoutSensitive, normaliseEvent(journal, ctx)];
    const registry = createDefaultRegistry();

    const cache = new DiscoveryEvaluationCache();
    const excluded = discoverRelationships(withoutSensitive, { registry, now: () => NOW_MS, evaluationCache: cache });
    const included = discoverRelationships(withSensitive, { registry, now: () => NOW_MS, evaluationCache: cache });

    // Different event sets must produce different answers; equal ones would
    // mean the sensitive rows leaked through a cached view.
    expect(JSON.stringify(analyticalOutcome(included))).not.toBe(JSON.stringify(analyticalOutcome(excluded)));
    // And the second scan must equal its own cold scan over the same events.
    expect(JSON.stringify(analyticalOutcome(included))).toBe(
      JSON.stringify(analyticalOutcome(discoverRelationships(withSensitive, { registry, now: () => NOW_MS }))),
    );
  });

  it("forceFull and cached paths agree on identical data (the fallback is exact)", () => {
    const history = Array.from({ length: 120 }, (_, day) => dayRecords(day)).flat();
    const events = eventsFor(history);
    const registry = createDefaultRegistry();
    const cache = new DiscoveryEvaluationCache();
    const cached = discoverRelationships(events, { registry, now: () => NOW_MS, evaluationCache: cache });
    const forced = discoverRelationships(events, { registry, now: () => NOW_MS, evaluationCache: cache, forceFull: true });
    expect(JSON.stringify(analyticalOutcome(forced))).toBe(JSON.stringify(analyticalOutcome(cached)));
    expect(JSON.stringify(analyticalOutcome(cached))).toBe(
      JSON.stringify(analyticalOutcome(discoverRelationships(events, { registry, now: () => NOW_MS }))),
    );
  });
});

function registryFrom(clone: (definition: MetricDefinition) => MetricDefinition): MetricRegistry {
  return new MetricRegistry().registerAll(DEFAULT_METRICS.map(clone));
}
