/**
 * Scan sensitivity.
 *
 * The property under test is the one the product cannot afford to get wrong:
 * "no effect found" and "no effect was visible" must never be the same
 * statement. These tests pin that the report distinguishes them, that it
 * scales the honest way with more data, and that it never claims more
 * detectability than the days can support.
 */

import { describe, expect, it } from "vitest";
import { assessScanSensitivity, SENSITIVITY_POWER } from "../src/reports/sensitivity.js";
import { createDefaultRegistry } from "../src/metrics/catalogue.js";
import { detectableEffect, minSamplePerGroup } from "../src/statistics/power.js";
import { createSyntheticPulse } from "../src/synthetic/harness.js";

const registry = createDefaultRegistry();

describe("assessScanSensitivity", () => {
  it("reports that no outcome can be sized up when there is no data at all", () => {
    const report = assessScanSensitivity([], registry);
    expect(report.outcomes).toHaveLength(0);
    expect(report.blindOutcomeIds).toHaveLength(0);
    expect(report.reading).toMatch(/No outcome metric has any data yet/);
  });

  it("says a thin dataset cannot see the floor, and does not pretend otherwise", async () => {
    const harness = await createSyntheticPulse({ days: 8, seed: "sensitivity-thin" });
    const report = assessScanSensitivity(harness.pulse.events(), registry);

    expect(report.effectFloor).toBeGreaterThan(0);
    expect(report.power).toBe(SENSITIVITY_POWER);
    // Every outcome is under-powered at eight days, so none may claim to see
    // an effect as small as the floor the scan enforces.
    expect(report.blindOutcomeIds.length).toBe(report.outcomes.length);
    expect(report.reading).toMatch(/has not shown there is no effect/);
  });

  it("becomes sensitive as days accumulate, and says so", async () => {
    const short = await createSyntheticPulse({ days: 8, seed: "sensitivity-grow" });
    const long = await createSyntheticPulse({ days: 240, seed: "sensitivity-grow" });

    const thin = assessScanSensitivity(short.pulse.events(), registry);
    const rich = assessScanSensitivity(long.pulse.events(), registry);

    // More days must never make the scan less able to see something.
    const thinMin = Math.min(...thin.outcomes.filter((o) => Number.isFinite(o.detectableEffect)).map((o) => o.detectableEffect));
    const richMin = Math.min(...rich.outcomes.filter((o) => Number.isFinite(o.detectableEffect)).map((o) => o.detectableEffect));
    expect(richMin).toBeLessThan(thinMin);

    // A loose floor must flip outcomes to sensitive — the mechanism works.
    // (At the real 0.2 SD floor, personal-scale data genuinely stays "not yet":
    // detecting 0.2 SD at 80% power needs ~393 days per side. That is the
    // finding this surface exists to state, not a bug to paper over.)
    const loose = assessScanSensitivity(long.pulse.events(), registry, { effectFloor: 1.0 });
    expect(loose.sensitiveOutcomeIds.length).toBeGreaterThan(0);
    expect(rich.sensitiveOutcomeIds.length).toBeLessThanOrEqual(loose.sensitiveOutcomeIds.length);
  });

  it("projects how many more days are needed, so 'not yet' comes with a plan", async () => {
    const harness = await createSyntheticPulse({ days: 30, seed: "sensitivity-plan" });
    const report = assessScanSensitivity(harness.pulse.events(), registry);

    for (const outcome of report.outcomes) {
      if (outcome.canDetectFloor) {
        // Already sensitive: nothing more is required.
        expect(outcome.daysNeededForFloor).toBe(0);
        continue;
      }
      // Otherwise the projection must be a real, positive plan.
      expect(outcome.daysNeededForFloor).toBeGreaterThan(0);
      // And the projection must be self-consistent: it is the days-per-side
      // the floor actually requires, doubled back to total days.
      const required = minSamplePerGroup(report.effectFloor, SENSITIVITY_POWER);
      expect(outcome.daysNeededForFloor).toBe(Math.max(0, required * 2 - outcome.observedDays));
    }
  });

  it("quotes the detectable effect as a best case over the days it actually has", async () => {
    const harness = await createSyntheticPulse({ days: 120, seed: "sensitivity-exact" });
    const report = assessScanSensitivity(harness.pulse.events(), registry);

    for (const outcome of report.outcomes) {
      // The quoted figure must be the power calculation on the even split of
      // the observed days — no more optimistic than that.
      expect(outcome.daysPerSide).toBe(Math.floor(outcome.observedDays / 2));
      if (outcome.daysPerSide >= 2) {
        expect(outcome.detectableEffect).toBeCloseTo(detectableEffect(outcome.daysPerSide, SENSITIVITY_POWER), 10);
      } else {
        expect(outcome.detectableEffect).toBe(Infinity);
      }
    }
  });

  it("marks an outcome sensitive only when its detectable effect clears the floor", async () => {
    const harness = await createSyntheticPulse({ days: 200, seed: "sensitivity-floor" });
    const report = assessScanSensitivity(harness.pulse.events(), registry, { effectFloor: 0.2 });

    for (const outcome of report.outcomes) {
      const expected = Number.isFinite(outcome.detectableEffect) && outcome.detectableEffect <= 0.2;
      expect(outcome.canDetectFloor).toBe(expected);
    }
    // A looser floor can only ever make more outcomes sensitive, never fewer.
    const loose = assessScanSensitivity(harness.pulse.events(), registry, { effectFloor: 0.8 });
    expect(loose.sensitiveOutcomeIds.length).toBeGreaterThanOrEqual(report.sensitiveOutcomeIds.length);
  });

  it("is deterministic over the same events", async () => {
    const harness = await createSyntheticPulse({ days: 60, seed: "sensitivity-determinism" });
    const first = assessScanSensitivity(harness.pulse.events(), registry);
    const second = assessScanSensitivity(harness.pulse.events(), registry);
    expect(first).toEqual(second);
  });

  it("is reachable through the Pulse facade and agrees with the scan's own floor", async () => {
    const harness = await createSyntheticPulse({ days: 90, seed: "sensitivity-facade" });
    const report = harness.pulse.scanSensitivity();
    // The two statements must not drift: the sensitivity report quotes the
    // floor the scan itself enforced.
    expect(report.effectFloor).toBe(harness.pulse.discover().effectFloor);
  });
});
