/** Self-assessment evidence-integrity and live-engine regression tests. */
import { describe, it, expect } from "vitest";
import { createSyntheticPulse } from "../src/synthetic/harness.js";
import {
  classifyMetric,
  gradeExperimentYield,
  gradeInsightStability,
  gradePredictionAccuracy,
  gradeRecommendationOutcomes,
} from "../src/evaluate/self-assessment.js";

describe("subsystem classification", () => {
  it("maps the metric vocabulary onto human subsystems", () => {
    expect(classifyMetric("study.accuracy")).toBe("study");
    expect(classifyMetric("wellbeing.sleep_duration")).toBe("sleep");
    expect(classifyMetric("sleep.efficiency")).toBe("sleep");
    expect(classifyMetric("exercise.volume")).toBe("exercise");
    expect(classifyMetric("forq.meal_energy_kcal")).toBe("nutrition");
    expect(classifyMetric("language.pronunciation")).toBe("language");
  });
  it("falls back to the namespace for unknown prefixes", () => expect(classifyMetric("mood.daily_score")).toBe("mood"));
});

describe("grading contracts fail closed", () => {
  it("never upgrades corrupted prediction evidence", () => {
    expect(gradePredictionAccuracy(8, Number.NaN)).toBe("insufficient-evidence");
    expect(gradePredictionAccuracy(8, Number.POSITIVE_INFINITY)).toBe("insufficient-evidence");
    expect(gradePredictionAccuracy(8, -0.01)).toBe("insufficient-evidence");
    expect(gradePredictionAccuracy(8.5, 0.01)).toBe("insufficient-evidence");
    expect(gradePredictionAccuracy(-8, 0.01)).toBe("insufficient-evidence");
    expect(gradePredictionAccuracy(8, 0.08)).toBe("strong");
  });

  it("rejects impossible recommendation rates instead of grading them strong", () => {
    expect(gradeRecommendationOutcomes(5, Number.NaN)).toBe("insufficient-evidence");
    expect(gradeRecommendationOutcomes(5, 1.01)).toBe("insufficient-evidence");
    expect(gradeRecommendationOutcomes(5, -0.01)).toBe("insufficient-evidence");
    expect(gradeRecommendationOutcomes(5.5, 0.8)).toBe("insufficient-evidence");
    expect(gradeRecommendationOutcomes(5, 0.6)).toBe("strong");
  });

  it("requires both insight rates to be valid probabilities", () => {
    expect(gradeInsightStability(5, 0.8, null)).toBe("insufficient-evidence");
    expect(gradeInsightStability(5, 0.8, Number.NaN)).toBe("insufficient-evidence");
    expect(gradeInsightStability(5, 1.2, 0)).toBe("insufficient-evidence");
    expect(gradeInsightStability(5, 0.8, -0.1)).toBe("insufficient-evidence");
    expect(gradeInsightStability(5, 0.5, 0.2)).toBe("strong");
  });

  it("rejects corrupted experiment evidence", () => {
    expect(gradeExperimentYield(3, Number.NaN)).toBe("insufficient-evidence");
    expect(gradeExperimentYield(3, 1.1)).toBe("insufficient-evidence");
    expect(gradeExperimentYield(3.2, 0.8)).toBe("insufficient-evidence");
    expect(gradeExperimentYield(3, 0.5)).toBe("strong");
  });
});

describe("self-assessment over a live engine", () => {
  it("reports honest zeros before anything happens", async () => {
    const harness = await createSyntheticPulse({ days: 5, seed: "self-empty" });
    const report = harness.pulse.selfAssessment();
    expect(report.totals.predictionsIssued).toBe(0);
    expect(report.totals.recommendationsMade).toBeGreaterThanOrEqual(0);
    expect(report.reading).toMatch(/to grade yet|Weakest subsystem/i);
  });

  it("never claims advice is withheld, because the gate does not withhold it", async () => {
    // canRecommend requires >= 5 measured outcomes, and outcomes can only
    // accrue once recommendations have been issued. Enforcing it as a
    // suppression filter would deadlock a new user at zero advice forever, so
    // it is deliberately a statement of standing, not a filter. The wording
    // must match that: Pulse may say its advice is unproven, never that it is
    // holding advice back.
    // Seed "deadlock-probe" is used because it deterministically yields
    // recommendations while every gate stays closed (0 measured outcomes).
    const harness = await createSyntheticPulse({ days: 180, seed: "deadlock-probe" });
    harness.pulse.discover();
    const report = harness.pulse.selfAssessment();
    const text = [report.reading, ...report.subsystems.map((s) => s.canRecommend.reason)].join(" ");
    expect(text).not.toMatch(/held back|holding recommendations/i);

    // And prove the gate is genuinely not wired into issuance: with every
    // gate closed (0 measured outcomes), recommendations still come out.
    expect(report.totals.recommendationsCompleted).toBe(0);
    expect(report.subsystems.every((s) => !s.canRecommend.allowed)).toBe(true);
    expect(harness.pulse.recommendations().length).toBeGreaterThan(0);
  });

  it("grades planted prediction accuracy per subsystem and gates recommendations", async () => {
    const harness = await createSyntheticPulse({ days: 180, seed: "self-grading" });
    harness.pulse.discover();
    const pulse = harness.pulse;
    for (let i = 0; i < 8; i += 1) {
      const issuedAt = new Date(Date.parse("2026-03-01T09:00:00Z") + i * 86_400_000).toISOString();
      const record = await pulse.predictions.record({ targetMetricId: "study.accuracy", predictedValue: 0.7, targetDate: `2026-03-${String(i + 2).padStart(2, "0")}`, issuedAt, horizonDays: 1, modelTag: "test" });
      await pulse.predictions.resolve(record.id, { observedValue: 0.72 + (i % 2 === 0 ? 0.01 : -0.01), resolvedAt: issuedAt });
    }
    for (let i = 0; i < 9; i += 1) {
      const issuedAt = new Date(Date.parse("2026-03-01T10:00:00Z") + i * 86_400_000).toISOString();
      const record = await pulse.predictions.record({ targetMetricId: "wellbeing.sleep_duration", predictedValue: 8.5, targetDate: `2026-03-${String(i + 2).padStart(2, "0")}`, issuedAt, horizonDays: 1, modelTag: "test" });
      await pulse.predictions.resolve(record.id, { observedValue: 5.5, resolvedAt: issuedAt });
    }
    const report = pulse.selfAssessment();
    const byName = new Map(report.subsystems.map((s) => [s.subsystem, s]));
    expect(byName.get("study")!.predictions.grade).toBe("strong");
    expect(byName.get("study")!.predictions.mae).toBeCloseTo(0.02, 5);
    expect(byName.get("sleep")!.predictions.grade).toBe("weak");
    expect(byName.get("sleep")!.canRecommend.allowed).toBe(false);
    expect(report.totals.predictionsIssued).toBeGreaterThanOrEqual(17);
    expect(report.reading).toMatch(/Weakest subsystem/);
  });

  it("recommendation outcomes flow into grades and the funnel totals", async () => {
    const harness = await createSyntheticPulse({ days: 180, seed: "self-recs" });
    const pulse = harness.pulse;
    pulse.discover();
    const recs = pulse.recommendations().slice(0, 6);
    if (recs.length < 5) return;
    recs.forEach((rec, index) => {
      pulse.respondToRecommendation(rec.id, index % 2 === 0 ? "try-this" : "already-doing-this");
      if (index < 5) {
        // Subjective feedback is intentionally not a measurement. Use the
        // metric-backed channel so self-assessment only grades real outcomes.
        pulse.value.recordMeasuredOutcome(rec.id, {
          baselineValue: 0.5,
          observedValue: index < 4 ? 0.6 : 0.4,
          window: { from: "2026-03-01", to: "2026-03-14" },
        });
      }
    });
    const report = pulse.selfAssessment();
    expect(report.totals.recommendationsCompleted).toBe(5);
    expect(report.totals.recommendationsHelped).toBe(4);
    expect(report.subsystems.filter((s) => s.recommendations.grade !== "insufficient-evidence").length).toBeGreaterThan(0);
  });
});
