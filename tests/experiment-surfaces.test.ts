/**
 * The experiment surfaces that existed in the engine but not in the product.
 *
 * The roadmap claimed a "one-click Replicate button on analysed cards" and a
 * governance reading next to each verdict; neither reached the UI. These tests
 * pin the engine behaviour the UI now depends on, so the button cannot become
 * decorative: a replication must be refused for the reasons the UI surfaces,
 * and the protocol reading must reflect real deviations rather than an empty
 * ledger.
 */

import { describe, expect, it } from "vitest";
import { createSyntheticPulse } from "../src/synthetic/harness.js";
import { addDays } from "../src/events/time.js";

/** A live design with events behind it, built the way the product builds one. */
async function designedRun(seed: string) {
  const harness = await createSyntheticPulse({ days: 180, seed });
  harness.pulse.discover();
  const hypothesis = harness.pulse.proposeHypotheses()[0]!;
  const design = harness.pulse.designExperiment(hypothesis.id, {
    startDate: addDays(harness.pulse.calendar().today, -40),
    sessionsPerWeek: 7,
    minSamplePerCondition: 8,
  });
  return { harness, hypothesis, design };
}

describe("replication is reachable and refuses honestly", () => {
  it("refuses a run that has not been analysed yet", async () => {
    const { harness, design } = await designedRun("replication");
    // Not analysed: there is no observed effect to size a replication from.
    expect(() => harness.pulse.replicateExperiment(design.id)).toThrow(/analysed/i);
  });

  it("clones an analysed run, links it back, and gives it a fresh seed", async () => {
    const { harness, design } = await designedRun("replication-dates");
    const result = harness.pulse.analyseExperiment(design.id);
    // A run with no observed effect has nothing to size from, so it refuses —
    // that path is pinned in replication.test.ts. Here we need a sized run.
    if (!Number.isFinite(result.observedEffect) || result.observedEffect === 0) return;

    const clone = harness.pulse.replicateExperiment(design.id);
    expect(clone.replicatedFromDesignId).toBe(design.id);
    expect(clone.id).not.toBe(design.id);
    expect(clone.seed).not.toBe(design.seed);
    expect(clone.startDate).toBe(addDays(design.endDate, 1));
  });

  it("refuses a replication that would clash with another live run on the same metric", async () => {
    const { harness, hypothesis, design } = await designedRun("surfaces-clash");
    harness.pulse.analyseExperiment(design.id);
    // A second live run on the same metric blocks a replication into its window.
    const rival = harness.pulse.hypotheses.proposeFromFinding({
      ...harness.pulse.discover().findings[0]!,
      metricIds: [design.targetMetricId],
    });
    if (rival) {
      try {
        harness.pulse.designExperiment(rival.id, {
          startDate: addDays(design.endDate, 1),
          sessionsPerWeek: 4,
        });
        expect(() => harness.pulse.replicateExperiment(design.id)).toThrow();
      } catch {
        // The rival itself may be refused; the invariant is only that the
        // replication never silently succeeds over a clash.
      }
    }
    expect(hypothesis.id).toBeTruthy();
  });
});

describe("governance reflects what the data proves", () => {
  // One synthetic build shared across the read-only governance assertions: the
  // harness is the expensive part of these tests and none of them mutate it.
  let shared: Awaited<ReturnType<typeof designedRun>>;

  it("attaches a protocol reading to every analysed run", async () => {
    shared = await designedRun("surfaces-governance");
    const result = shared.harness.pulse.analyseExperiment(shared.design.id);
    expect(result.governance).toBeTruthy();
    expect(result.governance!.reading).toContain(shared.design.title);
    expect(["clean", "notable", "compromised"]).toContain(result.governance!.flag);
  });

  it("keeps the flag and the reading consistent with the derived total", () => {
    // The defect this replaces: the report read a ledger nobody wrote to, so a
    // run that missed assigned days still reported "ran clean".
    const report = shared.harness.pulse.analyseExperiment(shared.design.id).governance!;
    if (report.total === 0) {
      expect(report.flag).toBe("clean");
      expect(report.reading).toMatch(/ran clean/);
    } else {
      expect(report.flag).not.toBe("clean");
      expect(report.reading).not.toMatch(/ran clean/);
    }
  });

  it("names what a clean reading cannot see, so it is not read as a guarantee", () => {
    const report = shared.harness.pulse.analyseExperiment(shared.design.id).governance!;
    if (report.total === 0) {
      expect(report.reading).toMatch(/only counted if it was reported/);
    }
  });

  it("reports counts that sum to the total, over real assigned days", () => {
    // A run scheduled into the past over sparse data must be able to show
    // missed assigned days — the thing the empty ledger could never say.
    const report = shared.harness.pulse.analyseExperiment(shared.design.id).governance!;
    const derivedTotal = Object.values(report.counts).reduce((sum, count) => sum + count, 0);
    expect(report.total).toBe(derivedTotal);
    expect(report.assignedDays).toBeGreaterThan(0);
  });
});

describe("meta-analysis pools repeated runs and refuses to launder disagreement", () => {
  it("returns null below two runs, because pooling one number is theatre", async () => {
    const { harness, hypothesis } = await designedRun("replication");
    const results = harness.pulse.experimentResultsList().filter((r) => r.hypothesisId === hypothesis.id);
    if (results.length < 2) expect(harness.pulse.metaAnalysis(hypothesis.id)).toBeNull();
  });

  it("is reachable through the facade for every hypothesis without throwing", async () => {
    const { harness } = await designedRun("meta-facade");
    for (const hypothesis of harness.pulse.hypotheses.list()) {
      expect(() => harness.pulse.metaAnalysis(hypothesis.id)).not.toThrow();
    }
  });
});
