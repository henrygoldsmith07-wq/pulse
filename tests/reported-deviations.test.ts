/**
 * Human-reported protocol deviations: the one kind no machine can derive.
 *
 * `deriveDeviations` reads the schedule and the sessions, so it can see a
 * missed day, a session outside the window and a session on a no-condition day.
 * It cannot see which condition the person actually followed. That makes
 * `condition-mismatch` — the most damaging kind, because it poisons the
 * contrast itself — entirely dependent on the person saying so.
 *
 * Two defects made that impossible:
 *
 *  1. `Pulse.recordDeviation` had no caller anywhere in `src/`, and the
 *     "Reason for missing data" dropdown in the trust panel wrote to local
 *     component state that was discarded on unmount. The governance reading
 *     promised "only counted if it was reported" while there was no way to
 *     report anything.
 *  2. `ExperimentSnapshot` persisted designs and results but not deviations, so
 *     even a recorded deviation would have been erased by a reload — silently
 *     resetting the count to zero.
 *
 * These tests pin the write path, the persistence round-trip, and the
 * deliberate refusal to blame adherence for the pipeline's failures.
 */

import { describe, expect, it } from "vitest";
import { DeviationLedger } from "../src/experiments/governance.js";
import {
  MISSING_DATA_REASONS,
  deviationDetailForReason,
  deviationKindForReason,
  type MissingDataReason,
} from "../src/experiments/data-quality.js";
import { ExperimentLayer, type ExperimentSnapshot } from "../src/experiments/layer.js";
import { createSyntheticPulse } from "../src/synthetic/harness.js";
import { addDays } from "../src/events/time.js";

describe("reason to deviation mapping", () => {
  it("treats a changed routine and a skipped condition as deviations", () => {
    // These are days the person reports as not comparable, or not carried out.
    expect(deviationKindForReason("travel")).toBe("missed-assigned");
    expect(deviationKindForReason("illness")).toBe("missed-assigned");
    expect(deviationKindForReason("forgot")).toBe("missed-assigned");
  });

  it("refuses to blame adherence for the pipeline's failures", () => {
    // The person did what the design asked and the measurement was lost.
    // `stopping.ts` scores this on the data-quality dimension instead.
    expect(deviationKindForReason("device-off")).toBeNull();
    expect(deviationKindForReason("connector-gap")).toBeNull();
  });

  it("infers nothing from a label that says nothing", () => {
    expect(deviationKindForReason("other")).toBeNull();
  });

  it("covers every reason the UI can offer, so none is silently dropped", () => {
    // A new option added without a mapping decision would otherwise vanish
    // without anyone noticing which bucket it fell into.
    for (const reason of MISSING_DATA_REASONS) {
      const kind = deviationKindForReason(reason.id as MissingDataReason);
      expect(kind === null || kind === "missed-assigned").toBe(true);
    }
  });

  it("carries a plain-language detail so the export explains itself", () => {
    expect(deviationDetailForReason("forgot")).toMatch(/measurement was missed/i);
    expect(deviationDetailForReason("travel")).toMatch(/outside the normal routine/i);
  });
});

describe("the deviation ledger survives a reload", () => {
  it("round-trips reported entries and keeps their sequence", () => {
    const ledger = new DeviationLedger();
    ledger.record({ designId: "exp-1", date: "2025-07-03", kind: "condition-mismatch", detail: "swapped arms" });
    ledger.record({ designId: "exp-1", date: "2025-07-01", kind: "missed-assigned" });
    ledger.record({ designId: "exp-2", date: "2025-07-02", kind: "missed-assigned" });

    const restored = new DeviationLedger();
    restored.restore(ledger.snapshot());

    expect(restored.snapshot()).toEqual(ledger.snapshot());
    // Same-day insertion order is preserved, which is what `seq` exists for.
    expect(restored.list("exp-1").map((entry) => entry.date)).toEqual(["2025-07-01", "2025-07-03"]);
  });

  it("continues the sequence after a restore instead of reusing numbers", () => {
    const ledger = new DeviationLedger();
    ledger.record({ designId: "exp-1", date: "2025-07-01", kind: "missed-assigned" });
    ledger.record({ designId: "exp-1", date: "2025-07-01", kind: "condition-mismatch" });

    const restored = new DeviationLedger();
    restored.restore(ledger.snapshot());
    const next = restored.record({ designId: "exp-1", date: "2025-07-02", kind: "missed-assigned" });
    // A reused sequence number would reorder same-day entries against the stored ones.
    expect(next.seq).toBeGreaterThan(Math.max(...ledger.snapshot().map((entry) => entry.seq)));
    expect(new Set(restored.snapshot().map((entry) => entry.seq)).size).toBe(restored.snapshot().length);
    // Same-day order is stable across the round trip.
    expect(restored.list("exp-1").map((entry) => entry.kind)).toEqual([
      "missed-assigned",
      "condition-mismatch",
      "missed-assigned",
    ]);
  });

  it("drops a malformed or unknown stored entry rather than counting it", () => {
    // A record written by an older version must not silently deflate severity.
    const ledger = new DeviationLedger();
    ledger.restore([
      { designId: "exp-1", date: "2025-07-01", kind: "missed-assigned", detail: "", seq: 1 },
      { designId: "exp-1", date: "2025-07-02", kind: "not-a-kind" as never, detail: "", seq: 2 },
      { designId: "", date: "2025-07-03", kind: "missed-assigned", detail: "", seq: 3 },
      { designId: "exp-1", date: "", kind: "missed-assigned", detail: "", seq: 4 },
    ]);
    expect(ledger.snapshot()).toHaveLength(1);
    expect(ledger.countByKind("exp-1")["missed-assigned"]).toBe(1);
  });

  it("restores through the experiment layer, so a reload keeps the report honest", async () => {
    let saved: ExperimentSnapshot | null = null;
    const adapter = {
      load: async () => saved,
      save: async (snapshot: ExperimentSnapshot) => {
        saved = snapshot;
      },
    };

    const first = new ExperimentLayer(adapter);
    first.recordDeviation({
      designId: "exp-1",
      date: "2025-07-02",
      kind: "condition-mismatch",
      detail: "Followed the other condition.",
    });
    await first.flush();
    expect(saved).not.toBeNull();
    expect(saved!.deviations).toHaveLength(1);

    // A second session over the same store must see what was reported.
    const second = new ExperimentLayer(adapter);
    await second.restore();
    expect(second.listDeviations("exp-1")).toHaveLength(1);
    expect(second.listDeviations("exp-1")[0]!.kind).toBe("condition-mismatch");
  });

  it("still loads a snapshot written before deviations were persisted", async () => {
    // Backward compatibility: an older vault has no `deviations` key at all.
    const legacy = { designs: [], results: [] } as unknown as ExperimentSnapshot;
    const layer = new ExperimentLayer({ load: async () => legacy, save: async () => {} });
    await expect(layer.restore()).resolves.toBeUndefined();
    expect(layer.listDeviations()).toHaveLength(0);
  });
});

describe("a reported deviation reaches the next verdict's governance note", () => {
  it("counts a human-reported mismatch that no derivation could find", async () => {    const harness = await createSyntheticPulse({ days: 200, seed: "reported-deviation" });
    harness.pulse.discover();
    const hypothesis = harness.pulse.proposeHypotheses()[0];
    if (!hypothesis) return;

    const design = harness.pulse.designExperiment(hypothesis.id, {
      startDate: addDays(harness.pulse.calendar().today, -40),
      sessionsPerWeek: 7,
      minSamplePerCondition: 8,
    });
    // A condition mismatch is invisible to the analysis; only the person can say.
    harness.pulse.recordDeviation({
      designId: design.id,
      date: design.startDate,
      kind: "condition-mismatch",
      detail: "Followed the wrong condition.",
    });

    const report = harness.pulse.analyseExperiment(design.id).governance!;
    expect(report.counts["condition-mismatch"]).toBe(1);
    expect(report.total).toBeGreaterThanOrEqual(1);
    // And it is ranked as the most damaging kind, not averaged away.
    expect(report.worstKind).toBe("condition-mismatch");
    expect(report.reading).not.toMatch(/ran clean/);
  });
});

describe("the answer a person gives is kept, and read back", () => {
  it("keeps a reason that is not a deviation, without counting it", () => {
    // "The device was off" is a fact about the pipeline. It must survive a
    // reload — an answer that disappears was never taken — but it must not be
    // counted against the run's discipline.
    const ledger = new DeviationLedger();
    ledger.record({
      designId: "exp-1",
      date: "2025-07-01",
      kind: "reported-missing-day",
      reason: "device-off",
      detail: "No measurement because the recording device was unavailable.",
    });
    expect(ledger.list("exp-1")).toHaveLength(1);
    expect(ledger.list("exp-1")[0]!.reason).toBe("device-off");
    expect(ledger.countByKind("exp-1")["missed-assigned"]).toBe(0);
    expect(ledger.reasonFor("exp-1", "2025-07-01")).toBe("device-off");
  });

  it("replaces a day's reason when the person changes their mind", () => {
    // A day has one reason. Appending a second entry would count the same
    // day twice in the severity report, and that count is what a verdict is
    // read against.
    const ledger = new DeviationLedger();
    ledger.record({ designId: "exp-1", date: "2025-07-01", kind: "missed-assigned", reason: "travel", detail: "Away." });
    ledger.record({ designId: "exp-1", date: "2025-07-01", kind: "missed-assigned", reason: "forgot", detail: "Missed it." });
    expect(ledger.list("exp-1")).toHaveLength(1);
    expect(ledger.reasonFor("exp-1", "2025-07-01")).toBe("forgot");
    expect(ledger.countByKind("exp-1")["missed-assigned"]).toBe(1);
  });

  it("drops the day's count when a reported deviation becomes an explanation", () => {
    // Changing the answer from "travel" (a protocol departure) to "the device
    // was off" (a pipeline failure) has to lower the count, not just add to
    // it. Otherwise the run keeps a deviation the person has explained away.
    const ledger = new DeviationLedger();
    ledger.record({ designId: "exp-1", date: "2025-07-01", kind: "missed-assigned", reason: "travel", detail: "Away." });
    expect(ledger.countByKind("exp-1")["missed-assigned"]).toBe(1);
    ledger.record({ designId: "exp-1", date: "2025-07-01", kind: "reported-missing-day", reason: "device-off", detail: "Off." });
    expect(ledger.countByKind("exp-1")["missed-assigned"]).toBe(0);
    expect(ledger.reasonFor("exp-1", "2025-07-01")).toBe("device-off");
  });

  it("still keeps two genuine departures on the same day apart", () => {
    // An entry without a reason is not a reported answer — a day can carry
    // two real departures, and merging them would hide one.
    const ledger = new DeviationLedger();
    ledger.record({ designId: "exp-1", date: "2025-07-01", kind: "missed-assigned" });
    ledger.record({ designId: "exp-1", date: "2025-07-01", kind: "condition-mismatch" });
    expect(ledger.list("exp-1")).toHaveLength(2);
  });

  it("restores a reported reason through a reload", () => {
    const ledger = new DeviationLedger();
    ledger.record({ designId: "exp-1", date: "2025-07-01", kind: "reported-missing-day", reason: "other", detail: "Something else." });
    const restored = new DeviationLedger();
    restored.restore(ledger.snapshot());
    expect(restored.reasonFor("exp-1", "2025-07-01")).toBe("other");
  });

  it("reaches the person through the facade, and comes back after a reload", async () => {
    const harness = await createSyntheticPulse({ days: 200, seed: "reported-deviation" });
    harness.pulse.discover();
    const hypothesis = harness.pulse.proposeHypotheses()[0];
    if (!hypothesis) return;

    const design = harness.pulse.designExperiment(hypothesis.id, {
      startDate: addDays(harness.pulse.calendar().today, -40),
      sessionsPerWeek: 7,
      minSamplePerCondition: 8,
    });
    harness.pulse.recordDeviation({
      designId: design.id,
      date: design.startDate,
      kind: "missed-assigned",
      reason: "travel",
      detail: "The day was outside the normal routine.",
    });
    expect(harness.pulse.reasonForMissingDay(design.id, design.startDate)).toBe("travel");
    // And it is a real deviation, so the verdict's governance note sees it.
    const report = harness.pulse.analyseExperiment(design.id).governance!;
    expect(report.counts["missed-assigned"]).toBeGreaterThanOrEqual(1);
  });
});
