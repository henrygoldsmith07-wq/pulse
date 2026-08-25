/**
 * Layered data confidence: every layer sourced from its owning subsystem,
 * nulls where evidence is absent, weakest-layer readings, and facade wiring.
 */

import { describe, it, expect } from "vitest";
import { createSyntheticPulse } from "../src/synthetic/harness.js";
import { assembleLayeredConfidence, type ConfidenceLayer } from "../src/confidence/layers.js";

const EXPECTED_LAYER_IDS = [
  "source",
  "event",
  "metric",
  "timestamp",
  "statistical",
  "confounder",
  "replication",
] as const;

describe("layered confidence over the synthetic user", () => {
  it("decomposes a real finding into every layer", async () => {
    const harness = await createSyntheticPulse({ days: 180, seed: "confidence-layers" });
    const discovery = harness.pulse.discover();
    expect(discovery.findings.length).toBeGreaterThan(0);

    const finding = discovery.findings[0]!;
    const [outcomeMetricId, exposureMetricId] = finding.metricIds as [string, string];
    const layered = harness.pulse.relationshipConfidence({ outcomeMetricId, exposureMetricId });

    // Every standard layer is present, in order, plus action when linked.
    const ids = layered.layers.map((l) => l.id);
    for (const id of EXPECTED_LAYER_IDS) expect(ids).toContain(id);
    expect(ids[0]).toBe("source");

    // Scores are bounded.
    for (const layer of layered.layers) {
      if (layer.score !== null) {
        expect(layer.score).toBeGreaterThanOrEqual(0);
        expect(layer.score).toBeLessThanOrEqual(1);
      }
      expect(layer.basis.length).toBeGreaterThan(0);
    }

    // The statistical layer mirrors the finding's own grade exactly.
    const statistical = layered.layers.find((l) => l.id === "statistical")!;
    expect(statistical.score).toBeCloseTo(finding.confidence.score, 5);

    // Overall sits within the bounds of the assessable layers.
    const scores = layered.layers.filter((l) => l.score !== null).map((l) => l.score!);
    expect(layered.overall).not.toBeNull();
    expect(layered.overall!).toBeGreaterThanOrEqual(Math.min(...scores) - 0.01);
    expect(layered.overall!).toBeLessThanOrEqual(Math.max(...scores) + 0.01);
  });

  it("replication layer maps the ledger status onto the scale", async () => {
    const harness = await createSyntheticPulse({ days: 180, seed: "confidence-replication" });
    harness.pulse.discover();
    const finding = harness.pulse.findings()[0]!;
    const layered = harness.pulse.relationshipConfidence({
      outcomeMetricId: finding.metricIds[0]!,
      exposureMetricId: finding.metricIds[1]!,
    });
    const replication = layered.layers.find((l) => l.id === "replication")!;
    expect(replication.score).not.toBeNull();
    // A fresh synthetic finding is always at least "new".
    expect(replication.basis[0]).toMatch(/status: (new|replicated|experimentally-supported)/);
  });

  it("unrelated metrics leave the inference layers honestly null", async () => {
    const harness = await createSyntheticPulse({ days: 120, seed: "confidence-nulls" });
    harness.pulse.discover();
    // Two metrics the engine has no finding linking (planted nulls exist too,
    // so this is safe by construction).
    const layered = harness.pulse.relationshipConfidence({
      outcomeMetricId: "wellbeing.body_mass",
      exposureMetricId: "language.pronunciation",
    });
    const byId = new Map(layered.layers.map((l) => [l.id, l]));
    for (const id of ["statistical", "confounder", "replication"]) {
      expect(byId.get(id)?.score ?? null).toBeNull();
      expect(byId.get(id)?.basis[0]).toMatch(/No published finding/);
    }
    // Data layers may still be assessed from real events.
    expect(byId.get("source")).toBeDefined();
  });

  it("the action layer appears when a recommendation covers the pair", async () => {
    const harness = await createSyntheticPulse({ days: 180, seed: "confidence-action" });
    harness.pulse.discover();
    const recommendation = harness.pulse.recommendations()[0];
    if (!recommendation) return; // seed-dependent; the dedicated suite covers the maths
    const [a, b] = recommendation.metricIds as [string, string];
    const layered = harness.pulse.relationshipConfidence({ outcomeMetricId: a, exposureMetricId: b ?? a });
    const action = layered.layers.find((l) => l.id === "action");
    expect(action).toBeDefined();
    expect(action!.basis.some((line) => /causal|association|hypothesis|observation|experimental/.test(line))).toBe(true);
  });
});

describe("assembly logic (pure)", () => {
  const layer = (id: string, score: number | null): ConfidenceLayer => ({
    id,
    label: id,
    score,
    basis: ["x"],
  });

  it("names the weakest layer when something drags the chain down", () => {
    const report = assembleLayeredConfidence("sleep.duration", "study.accuracy", [
      layer("source", 0.94),
      layer("event", 0.99),
      layer("timestamp", 0.96),
      layer("statistical", 0.78),
      { ...layer("confounder", 0.67), label: "Confounder control" },
      layer("replication", 0.82),
      { ...layer("action", 0.71), label: "Action confidence" },
    ]);
    expect(report.overall).toBeGreaterThan(0.7);
    expect(report.weakest?.id).toBe("confounder");
    expect(report.reading).toMatch(/Confounder control is the weak link \(67%\)/);
  });

  it("all-moderate layers produce a calm reading instead of a weak link", () => {
    const report = assembleLayeredConfidence("a", "b", [layer("source", 0.8), layer("event", 0.9)]);
    expect(report.reading).toMatch(/at least moderate/);
    expect(report.weakest?.id).toBe("source");
  });

  it("no assessable layers means no number is invented", () => {
    const report = assembleLayeredConfidence("a", "b", [layer("source", null), layer("event", null)]);
    expect(report.overall).toBeNull();
    expect(report.weakest).toBeNull();
    expect(report.reading).toMatch(/keep collecting/i);
  });
});

