/**
 * The real vault must persist EVERYTHING the engine owns — especially the
 * longitudinal study. A pre-registered design or a frozen checkpoint that
 * vanishes on reload is not persistence; it is amnesia dressed as software.
 *
 * These tests run createRealPulse twice over the SAME memory driver and
 * passphrase, simulating close/reload, then assert every ledger survived.
 */

import { describe, it, expect } from "vitest";
import { createRealPulse } from "../src/ui/realMode.js";
import { createMemoryKvDriver, type KvDriver } from "../src/events/idb.js";

const PASSPHRASE = "a long vault passphrase";

/** One driver, two engines: the second construction is the "reload". */
function reloadPair() {
  const kv: KvDriver = createMemoryKvDriver();
  const open = () => createRealPulse(PASSPHRASE, { driver: kv });
  return { open };
}

describe("the real vault survives a reload", () => {
  it("keeps the longitudinal study enrolled with its frozen checkpoints", async () => {
    const { open } = reloadPair();
    const pulse = await open();
    const study = pulse.study;
    const startMs = Date.parse("2026-08-01T09:00:00Z");

    // Enrol + freeze the day-7 checkpoint.
    await study.runDay(pulse, { now: () => startMs });
    const frozen = await study.runDay(pulse, { now: () => startMs + 8 * 86_400_000 });
    expect(frozen?.day).toBe(7);

    // "Reload": a brand-new engine over the same encrypted vault.
    const reloaded = await open();
    expect(reloaded.study.startedAt).toBe(new Date(startMs).toISOString());
    expect(reloaded.study.list().map((c) => c.day)).toEqual([7]);
    // The calendar continues instead of restarting: next due is 30, not 7.
    const later = await reloaded.study.runDay(reloaded, { now: () => startMs + 31 * 86_400_000 });
    expect(later?.day).toBe(30);
  });

  it("keeps prediction records and their resolutions", async () => {
    const { open } = reloadPair();
    const pulse = await open();
    const record = await pulse.predictions.record({
      targetMetricId: "wellbeing.sleep_duration",
      predictedValue: 7.5,
      targetDate: "2026-08-20",
      issuedAt: "2026-08-19T09:00:00Z",
      horizonDays: 1,
      modelTag: "test",
    });
    await pulse.predictions.resolve(record.id, { observedValue: 7.1, resolvedAt: "2026-08-21T09:00:00Z" });

    const reloaded = await open();
    const resolved = reloaded.predictions.list({ resolvedOnly: true });
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.outcome?.observedValue).toBeCloseTo(7.1, 5);
  });

  it("keeps calibration entries after a flush", async () => {
    const { open } = reloadPair();
    const pulse = await open();
    pulse.calibration.record({
      grade: "high",
      claimId: "claim-1",
      resolvedAs: "held",
      at: "2026-08-01T00:00:00Z",
    });
    // Real lifecycle: the queue flushes on scan/unload, not on record().
    await pulse.flush();

    const reloaded = await open();
    const table = reloaded.calibration.table();
    const high = table.find((row) => row.grade === "high");
    expect(high?.issued ?? 0).toBeGreaterThan(0);
  });

  it("keeps Forq outcome records sealed across reloads", async () => {
    const { open } = reloadPair();
    const pulse = await open();
    const meal = await pulse.forqOutcomes.plan({
      date: "2026-08-20",
      recipeId: "dahl",
      recommendation: { source: "forq", reasons: ["pantry-first"], predictedCost: 4.8, predictedTime: 25 },
    });
    await pulse.forqOutcomes.recordExecution(meal.id, { cooked: true, substituted: false, skipped: false, actualCookMinutes: 31 });

    const reloaded = await open();
    const restored = reloaded.forqOutcomes.get(meal.id)!;
    expect(restored.execution?.actualCookMinutes).toBe(31);
    // And immutability still holds after a reload.
    await expect(
      reloaded.forqOutcomes.recordExecution(meal.id, { cooked: false, substituted: false, skipped: true }),
    ).rejects.toThrow(/immutable execution section/);
  });

  it("keeps connected sources connected — the whole point of connecting them", async () => {
    const { open } = reloadPair();
    const pulse = await open();
    // Every source this build knows how to read is registered up front, so a
    // restored grant always has a connector to sync through.
    expect(pulse.listConnectors().map((connector) => String(connector.id))).toContain("arise");
    pulse.connect("arise");
    await pulse.flush();

    const reloaded = await open();
    expect(reloaded.consent.isGranted("arise")).toBe(true);
    // Reflect was never granted, and a reload must not invent consent.
    expect(reloaded.consent.isGranted("reflect")).toBe(false);
    // And the restored grant is what the sync sweep looks for.
    expect(reloaded.listConnectors().some((connector) => reloaded.consent.isGranted(connector.id))).toBe(true);
  });

  it("keeps a revoked source revoked", async () => {
    const { open } = reloadPair();
    const pulse = await open();
    pulse.connect("arise");
    pulse.consent.revoke("arise");
    await pulse.flush();

    const reloaded = await open();
    expect(reloaded.consent.isGranted("arise")).toBe(false);
    expect(reloaded.consent.get("arise")?.revokedAt).toBeTruthy();
  });

  it("keeps insight collections after a flush", async () => {
    const { open } = reloadPair();
    const pulse = await open();
    pulse.createInsightCollection("Reload survivors");
    await pulse.flush();

    const reloaded = await open();
    expect(reloaded.insightCollections.list().map((c) => c.title)).toContain("Reload survivors");
  });

  it("keeps pre-registered experiment designs and their verdicts", async () => {
    const { open } = reloadPair();
    const pulse = await open();
    pulse.discover();
    const hypothesis = pulse.proposeHypotheses()[0];
    if (!hypothesis) return; // seed-dependent guard
    const design = pulse.designExperiment(hypothesis.id, { startDate: "2026-08-01" });
    pulse.recordDeviation({
      designId: design.id,
      date: "2026-08-02",
      kind: "missed-assigned",
      detail: "missed session before reload",
    });
    expect(pulse.experimentVersionHistory(design.id)).toHaveLength(1);
    const result = pulse.analyseExperiment(design.id);
    await pulse.flush();

    const reloaded = await open();
    expect(reloaded.listDesigns().some((d) => d.id === design.id)).toBe(true);
    expect(reloaded.listDeviations(design.id)).toEqual([
      expect.objectContaining({
        designId: design.id,
        date: "2026-08-02",
        kind: "missed-assigned",
      }),
    ]);
    expect(reloaded.experimentVersionHistory(design.id)).toHaveLength(1);

    const restoredHypothesis = reloaded.hypotheses.get(hypothesis.id);
    expect(restoredHypothesis).toBeDefined();
    expect(restoredHypothesis!.experimentIds).toContain(design.id);
    expect(restoredHypothesis!.predictedEffect).toBe(hypothesis.predictedEffect);
    expect(restoredHypothesis!.history.length).toBeGreaterThanOrEqual(hypothesis.history.length);

    const restoredResult = reloaded.experimentResultsList().find((r) => r.experimentId === result.experimentId);
    expect(restoredResult).toBeDefined();
    expect(restoredResult!.verdict).toBe(result.verdict);
    expect(typeof restoredResult!.observedEffect).toBe("number");

    // The preregistration lock must survive reload too. A caller can obtain
    // the design object for inspection, but changing an analysis-relevant
    // field is still detected before the next analysis runs.
    const restoredDesign = reloaded.getDesign(design.id)!;
    restoredDesign.minSamplePerCondition += 1;
    expect(() => reloaded.analyseExperiment(design.id)).toThrow(/Protocol violation/);
  });
});
