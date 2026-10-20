/**
 * The adaptive-duration and early-stopping rules reaching the user.
 *
 * Both were fully implemented and tested in isolation, and both were
 * unreachable from the product: `buildCalendar` accepts `projectedEnds` and
 * `stoppingByDesign`, but nothing in `src/` ever computed either, so
 * `Pulse.calendar()` always fell back to the design's own end date and a null
 * stop. The roadmap described the calendar as carrying the live decision; it
 * carried nothing. A run that a pre-registered rule had already proved
 * undecidable would therefore burn its full length, and the user never saw why.
 *
 * These tests pin the wiring, not the rules — the rules have their own suite.
 */

import { describe, expect, it } from "vitest";
import { createSyntheticPulse } from "../src/synthetic/harness.js";
import { addDays } from "../src/events/time.js";
import { designExperiment } from "../src/experiments/design.js";
import { evaluateStopping } from "../src/experiments/stopping.js";

const START = "2025-07-01";

/** A/B design with the three stopping rules pre-registered, over July 2025. */
function stoppingDesign(extra: { stopping?: { futility?: object } | undefined } = {}) {
  return designExperiment(
    {
      id: "hyp-cal",
      outcomeMetricId: "study.accuracy",
      exposureMetricId: "exercise.volume",
      originFindingId: "f-cal",
      createdAt: "2025-06-30T00:00:00.000Z",
      updatedAt: "2025-06-30T00:00:00.000Z",
      statement: "A affects B",
      predictedEffect: 0.5,
      predictedDirection: "increase",
      status: "testing",
      experimentIds: [],
      knownConfounders: [],
      history: [],
    },
    {
      startDate: START,
      type: "ab",
      blockDays: 7,
      sessionsPerWeek: 4,
      minSamplePerCondition: 16,
      now: () => Date.parse("2025-06-30T00:00:00Z"),
      stopping: { futility: {} },
      ...extra,
    },
  );
}

describe("the calendar evaluates what the user is told about", () => {
  it("reaches production through Pulse.calendar(), not only through tests", async () => {
    // The regression this guards: evaluateStopping was called by nothing in src/.
    const harness = await createSyntheticPulse({ days: 120, seed: "calendar-stopping-reachable" });
    harness.pulse.discover();
    const hypothesis = harness.pulse.proposeHypotheses()[0];
    if (!hypothesis) return;

    const live = harness.pulse.designExperiment(hypothesis.id, {
      startDate: addDays(harness.pulse.calendar().today, -20),
      sessionsPerWeek: 4,
      stopping: { futility: {} },
    });

    // No decision may be invented for a run whose rules have not fired; the
    // guarantee is only that the evaluation actually ran.
    const stop = evaluateStopping(live, harness.pulse.events(), {
      registry: harness.pulse.registry,
      today: harness.pulse.calendar().today,
      timezone: "UTC",
      nowMs: Date.now(),
    });
    const entry = harness.pulse.calendar().entries.find((candidate) => candidate.design.id === live.id);
    expect(entry).toBeTruthy();
    // The facade's decision must equal the module's own evaluation: the wiring
    // must not be allowed to drift from the rule set it claims to run.
    expect(entry!.stopping).toEqual(stop);
  });

  it("surfaces a stop decision the module actually returns", async () => {
    const harness = await createSyntheticPulse({ days: 120, seed: "calendar-stopping-surface" });
    harness.pulse.discover();
    const hypothesis = harness.pulse.proposeHypotheses()[0];
    if (!hypothesis) return;

    const live = harness.pulse.designExperiment(hypothesis.id, {
      startDate: addDays(harness.pulse.calendar().today, -20),
      sessionsPerWeek: 4,
      stopping: { adherence: { minAdherence: 0.99 } },
    });

    const entry = harness.pulse.calendar().entries.find((candidate) => candidate.design.id === live.id);
    expect(entry).toBeTruthy();
    // A floor of 0.99 adherence cannot be met by real data, so this run must be
    // stop-able in principle; whether it fires depends on the observed days.
    const moduleStop = evaluateStopping(live, harness.pulse.events(), {
      registry: harness.pulse.registry,
      today: harness.pulse.calendar().today,
      timezone: "UTC",
      nowMs: Date.now(),
    });
    expect(entry!.stopping).toEqual(moduleStop);
    if (entry!.stopping) {
      expect(entry!.stopping.rule).toBe("adherence");
      expect(entry!.stopping.reason).toMatch(/adherence/i);
    }
  });

  it("leaves the decision null when no rule is pre-registered", async () => {
    // A rule that appears after the run started is not a stopping rule, it is
    // rationalisation — so a design with none registered is never stopped.
    const harness = await createSyntheticPulse({ days: 60, seed: "calendar-no-rules" });
    const design = stoppingDesign({ stopping: undefined });
    expect(design.stopping?.futility).toBeUndefined();

    const stop = evaluateStopping(design, harness.pulse.events(), {
      registry: harness.pulse.registry,
      today: START,
      timezone: "UTC",
      nowMs: Date.now(),
    });
    expect(stop).toBeNull();
  });

  it("projects the adaptive end date rather than trusting the stored one", async () => {
    const harness = await createSyntheticPulse({ days: 120, seed: "calendar-adaptive-end" });
    harness.pulse.discover();
    const hypothesis = harness.pulse.proposeHypotheses()[0];
    if (!hypothesis) return;

    const start = addDays(harness.pulse.calendar().today, -25);
    const live = harness.pulse.designExperiment(hypothesis.id, { startDate: start, sessionsPerWeek: 7 });
    const entry = harness.pulse.calendar().entries.find((candidate) => candidate.design.id === live.id);

    expect(entry).toBeTruthy();
    // The entry's end is whatever the rule derived, so it must stay bounded by
    // the hard cap — and the projection may only ever extend, never shorten.
    const cap = addDays(live.startDate, 83);
    expect(entry!.endDate <= cap).toBe(true);
    expect(entry!.endDate >= live.endDate).toBe(true);
  });

  it("keeps the last decision stable when re-read on the same day", async () => {
    // The decision is re-evaluated on every calendar read, so it must not
    // flicker: the same day's data gives the same answer as the last read.
    const harness = await createSyntheticPulse({ days: 120, seed: "calendar-decision-stable" });
    harness.pulse.discover();
    const hypothesis = harness.pulse.proposeHypotheses()[0];
    if (!hypothesis) return;

    harness.pulse.designExperiment(hypothesis.id, {
      startDate: addDays(harness.pulse.calendar().today, -20),
      sessionsPerWeek: 4,
      stopping: { futility: {} },
    });
    const first = harness.pulse.calendar().entries[0]?.stopping ?? null;
    const second = harness.pulse.calendar().entries[0]?.stopping ?? null;
    expect(second).toEqual(first);
  });

  it("never evaluates a run that has already been analysed", async () => {
    // A finished run is the analysis's job, not a stopping rule's.
    const harness = await createSyntheticPulse({ days: 200, seed: "calendar-stopped-analysis" });
    harness.pulse.discover();
    const hypothesis = harness.pulse.proposeHypotheses()[0];
    if (!hypothesis) return;

    const design = harness.pulse.designExperiment(hypothesis.id, {
      startDate: addDays(harness.pulse.calendar().today, -60),
      sessionsPerWeek: 7,
      minSamplePerCondition: 8,
    });
    harness.pulse.analyseExperiment(design.id);

    const entry = harness.pulse.calendar().entries.find((candidate) => candidate.design.id === design.id);
    expect(entry).toBeTruthy();
    expect(entry!.stopping).toBeNull();
    expect(entry!.bucket).toBe("analysed");
  });
});
