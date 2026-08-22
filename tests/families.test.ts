/**
 * Family grouping refinement.
 *
 * Ground truth is constructed at the type level: the registry has no
 * derivation metadata today (documented limitation in families.ts), so these
 * tests pin three behaviours that must all hold —
 *   1. today's default: one family per outcome metric, byte-for-byte what the
 *      engine does now, so adopting this module changes nothing;
 *   2. forward compatibility: if a definition ever declares `derivedFrom` or
 *      a `family` tag, grouping upgrades without touching this file;
 *   3. determinism of family descriptions.
 */

import { describe, expect, it } from "vitest";
import { assignFamily, describeFamilies } from "../src/discovery/families.js";
import type { Candidate } from "../src/discovery/candidates.js";
import { MetricRegistry, type MetricDefinition } from "../src/metrics/registry.js";

interface ExtraMeta {
  derivedFrom?: string;
  family?: string;
}

function metric(id: string, extra: ExtraMeta = {}): MetricDefinition {
  return {
    id,
    name: id,
    description: "test metric",
    category: "study",
    source: "revise",
    eventTypes: ["revise.attempt"],
    metricKey: `key_${id}`,
    unit: "count",
    aggregation: "mean",
    direction: "higher-better",
    role: "outcome",
    minSampleForInsight: 20,
    ...extra,
  };
}

function candidate(outcomeMetricId: string, id = `c-${outcomeMetricId}`): Candidate {
  return { id, kind: "lagged-correlation", outcomeMetricId, question: "test question" };
}

function registryWith(...definitions: MetricDefinition[]): MetricRegistry {
  return new MetricRegistry().registerAll(definitions);
}

describe("assignFamily fallback", () => {
  it("keeps one family per outcome metric when no metadata exists", () => {
    // The registry-wide situation today: neither derivedFrom nor family
    // fields exist on MetricDefinition. Grouping must equal the engine's
    // current per-metric behaviour exactly.
    const registry = registryWith(metric("study.accuracy"), metric("study.marks_awarded"));
    expect(assignFamily(candidate("study.accuracy"), registry)).toBe("metric:study.accuracy");
    expect(assignFamily(candidate("study.marks_awarded"), registry)).toBe("metric:study.marks_awarded");
  });

  it("falls back safely for a metric id the registry does not know", () => {
    const registry = registryWith(metric("study.accuracy"));
    expect(assignFamily(candidate("ghost.metric"), registry)).toBe("metric:ghost.metric");
  });

  it("treats blank metadata as absent rather than as a family", () => {
    const registry = registryWith(metric("study.accuracy", { derivedFrom: "  ", family: "" }));
    expect(assignFamily(candidate("study.accuracy"), registry)).toBe("metric:study.accuracy");
  });
});

describe("assignFamily merging", () => {
  it("merges metrics derived from one underlying signal into a single key", () => {
    const registry = registryWith(
      metric("sleep.duration", { derivedFrom: "health.sleep_minutes" }),
      metric("wellbeing.sleep_duration", { derivedFrom: "health.sleep_minutes" }),
    );
    expect(assignFamily(candidate("sleep.duration"), registry)).toBe("derived:health.sleep_minutes");
    expect(assignFamily(candidate("wellbeing.sleep_duration"), registry)).toBe("derived:health.sleep_minutes");
  });

  it("keeps different source signals in different families", () => {
    const registry = registryWith(
      metric("a.one", { derivedFrom: "signal.one" }),
      metric("b.two", { derivedFrom: "signal.two" }),
    );
    const keys = [candidate("a.one"), candidate("b.two")].map((c) => assignFamily(c, registry));
    expect(new Set(keys).size).toBe(2);
  });

  it("honours an explicit declared family tag", () => {
    const registry = registryWith(
      metric("study.accuracy", { family: "study-quality" }),
      metric("study.recall_grade", { family: "study-quality" }),
    );
    expect(assignFamily(candidate("study.accuracy"), registry)).toBe("family:study-quality");
    expect(assignFamily(candidate("study.recall_grade"), registry)).toBe("family:study-quality");
  });

  it("prefers derivation info over a bare family tag when both exist", () => {
    // Derivation is the stronger claim about identity; the tag is editorial.
    const registry = registryWith(metric("study.accuracy", { derivedFrom: "s1", family: "tagged" }));
    expect(assignFamily(candidate("study.accuracy"), registry)).toBe("derived:s1");
  });
});

describe("describeFamilies", () => {
  it("returns an empty list for an empty scan", () => {
    expect(describeFamilies([], registryWith())).toEqual([]);
  });

  it("summarises sizes and members deterministically", () => {
    const registry = registryWith(
      metric("study.accuracy"),
      metric("study.marks_awarded"),
      metric("language.pronunciation"),
    );
    const candidates = [
      candidate("study.accuracy", "c1"),
      candidate("study.accuracy", "c2"),
      candidate("language.pronunciation", "c3"),
      candidate("study.marks_awarded", "c4"),
    ];
    const families = describeFamilies(candidates, registry);
    expect(families.map((f) => f.key)).toEqual([
      "metric:language.pronunciation",
      "metric:study.accuracy",
      "metric:study.marks_awarded",
    ]);
    const accuracy = families.find((f) => f.key === "metric:study.accuracy")!;
    expect(accuracy.size).toBe(2);
    expect(accuracy.memberMetrics).toEqual(["study.accuracy"]);
  });

  it("reports merged membership once derivation metadata exists", () => {
    const registry = registryWith(
      metric("sleep.duration", { derivedFrom: "health.sleep_minutes" }),
      metric("wellbeing.sleep_duration", { derivedFrom: "health.sleep_minutes" }),
      metric("language.pronunciation"),
    );
    const candidates = [
      candidate("sleep.duration", "c1"),
      candidate("wellbeing.sleep_duration", "c2"),
      candidate("sleep.duration", "c3"),
      candidate("language.pronunciation", "c4"),
    ];
    const families = describeFamilies(candidates, registry);
    expect(families.map((f) => f.key)).toEqual(["derived:health.sleep_minutes", "metric:language.pronunciation"]);
    const merged = families[0]!;
    expect(merged.size).toBe(3);
    expect(merged.memberMetrics).toEqual(["sleep.duration", "wellbeing.sleep_duration"]);
  });
});
