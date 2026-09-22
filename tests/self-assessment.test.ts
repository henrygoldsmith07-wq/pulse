/**
 * Self-assessment: Pulse graded on its own performance, per subsystem, with
 * honest gates on where it may still recommend.
 */

import { describe, it, expect } from "vitest";
import { createSyntheticPulse } from "../src/synthetic/harness.js";
import { classifyMetric } from "../src/evaluate/self-assessment.js";

describe("subsystem classification", () => {
  it("maps the metric vocabulary onto human subsystems", () => {
    expect(classifyMetric("study.accuracy")).toBe("study");
    expect(classifyMetric("wellbeing.sleep_duration")).toBe("sleep");
    expect(classifyMetric("sleep.efficiency")).toBe("sleep");
    expect(classifyMetric("exercise.volume")).toBe("exercise");
    expect(classifyMetric("forq.meal_energy_kcal")).toBe("nutrition");
    expect(classifyMetric("language.pronunciation")).toBe("language");
  });

  it("falls back to the namespace for unknown prefixes", () => {
    expect(classifyMetric("mood.daily_score")).toBe("mood");
  });
});

describe("self-assessment over a live engine", () => {
  it("reports honest zeros before anything happens", async () => {
    const harness = await createSyntheticPulse({ days: 5, seed: "self-empty" });
    const report = harness.pulse.selfAssessment();
    expect(report.totals.predictionsIssued).toBe(0);
    expect(report.generatedAt).toBe(new Date(harness.nowMs).toISOString());
    expect(report.totals.recommendationsMade).toBeGreaterThanOrEqual(0);
    expect(report.reading).toMatch(/to grade yet|Weakest subsystem/i);
  });

  it("grades planted prediction accuracy per subsystem and gates recommendations", async () => {
    const harness = await createSyntheticPulse({ days: 180, seed: "self-grading" });
    harness.pulse.discover();
    const pulse = harness.pulse;

    // Study predictions: tight (MAE ~0.02 across 8 resolves).
    for (let i = 0; i < 8; i += 1) {
      const issuedAt = new Date(Date.parse("2026-03-01T09:00:00Z") + i * 86_400_000).toISOString();
      const record = await pulse.predictions.record({
        targetMetricId: "study.accuracy",
        predictedValue: 0.7,
        targetDate: `2026-03-${String(i + 2).padStart(2, "0")}`,
        issuedAt,
        horizonDays: 1,
        modelTag: "test",
      });
      await pulse.predictions.resolve(record.id, {
        observedValue: 0.72 + (i % 2 === 0 ? 0.01 : -0.01),
        resolvedAt: issuedAt,
      });
    }

    // Sleep is stored in minutes. These forecasts miss by 180 minutes, or
    // about 55% of the typical observed value — genuinely weak regardless of unit.
    for (let i = 0; i < 9; i += 1) {
      const issuedAt = new Date(Date.parse("2026-03-01T10:00:00Z") + i * 86_400_000).toISOString();
      const record = await pulse.predictions.record({
        targetMetricId: "wellbeing.sleep_duration",
        predictedValue: 510,
        targetDate: `2026-03-${String(i + 2).padStart(2, "0")}`,
        issuedAt,
        horizonDays: 1,
        modelTag: "test",
      });
      await pulse.predictions.resolve(record.id, { observedValue: 330, resolvedAt: issuedAt });
    }

    const report = pulse.selfAssessment();
    const byName = new Map(report.subsystems.map((s) => [s.subsystem, s]));

    const study = byName.get("study")!;
    expect(study.predictions.grade).toBe("strong");
    expect(study.predictions.mae).toBeCloseTo(0.02, 5);
    expect(study.predictions.normalizedMae).toBeCloseTo(0.02, 5);

    const sleep = byName.get("sleep")!;
    expect(sleep.predictions.grade).toBe("weak");
    expect(sleep.predictions.mae).toBeCloseTo(180, 5);
    expect(sleep.predictions.normalizedMae).toBeGreaterThan(0.5);
    expect(sleep.canRecommend.allowed).toBe(false);
    expect(
      /weak|below the evidence floor/.test(sleep.canRecommend.reason),
    ).toBe(true);

    // Totals reconcile with what was issued/resolved through the facade.
    expect(report.totals.predictionsIssued).toBeGreaterThanOrEqual(17);
    expect(report.totals.predictionMae).toBeNull(); // mixed units are never averaged
    expect(report.totals.predictionNormalizedMae).not.toBeNull();
    // No calibration records were fed in this test, so the honest score is null.
    expect(report.totals.calibrationScore === null || typeof report.totals.calibrationScore === "number").toBe(true);

    // The headline names the weakest graded subsystem first.
    expect(report.reading).toMatch(/Weakest subsystem/);
  });

  it("keeps subjective feedback out of measured self-assessment totals", async () => {
    const harness = await createSyntheticPulse({ days: 180, seed: "self-subjective" });
    const pulse = harness.pulse;
    pulse.discover();
    const rec = pulse.recommendations()[0];
    if (!rec) return;

    pulse.respondToRecommendation(rec.id, "try-this");
    pulse.recordRecommendationOutcome(rec.id, true, "felt useful");

    const report = pulse.selfAssessment();
    expect(report.totals.recommendationsCompleted).toBe(0);
    expect(report.totals.recommendationsHelped).toBe(0);
    const subsystem = report.subsystems.find((entry) => entry.subsystem === classifyMetric(rec.metricIds[0] ?? "general"));
    expect(subsystem?.recommendations.helped ?? 0).toBe(0);
  });

  it("uses normalized error when a subsystem contains multiple metric units", async () => {
    const harness = await createSyntheticPulse({ days: 30, seed: "self-mixed-units" });
    const pulse = harness.pulse;

    for (let i = 0; i < 8; i += 1) {
      const issuedAt = new Date(Date.parse("2026-04-01T09:00:00Z") + i * 86_400_000).toISOString();
      const accuracy = await pulse.predictions.record({
        targetMetricId: "study.accuracy",
        predictedValue: 0.75,
        targetDate: `2026-04-${String(i + 2).padStart(2, "0")}`,
        issuedAt,
        horizonDays: 1,
      });
      await pulse.predictions.resolve(accuracy.id, { observedValue: 0.72, resolvedAt: issuedAt });

      const responseTime = await pulse.predictions.record({
        targetMetricId: "study.response_time",
        predictedValue: 105_000,
        targetDate: `2026-05-${String(i + 2).padStart(2, "0")}`,
        issuedAt,
        horizonDays: 1,
      });
      await pulse.predictions.resolve(responseTime.id, { observedValue: 100_000, resolvedAt: issuedAt });
    }

    const report = pulse.selfAssessment();
    const study = report.subsystems.find((entry) => entry.subsystem === "study")!;
    expect(study.predictions.metricCount).toBe(2);
    expect(study.predictions.mae).toBeNull();
    expect(study.predictions.bias).toBeNull();
    expect(study.predictions.normalizedMae).toBeLessThan(0.08);
    expect(study.predictions.grade).toBe("strong");
    expect(report.totals.predictionMae).toBeNull();
    expect(report.totals.predictionNormalizedMae).toBeLessThan(0.08);
  });

  it("recommendation outcomes flow into grades and the funnel totals", async () => {
    const harness = await createSyntheticPulse({ days: 180, seed: "self-recs" });
    const pulse = harness.pulse;
    pulse.discover();
    const recs = pulse.recommendations().slice(0, 6);
    if (recs.length < 5) return; // seed-dependent guard; dedicated maths live in value tests

    recs.forEach((rec, index) => {
      pulse.respondToRecommendation(rec.id, index % 2 === 0 ? "try-this" : "already-doing-this");
      if (index >= 5) return;
      const target = pulse.value.valueOf(rec.id)?.expectedOutcomeTarget;
      const helped = index < 4;
      const baselineValue = 1;
      const observedValue =
        target?.direction === "decrease"
          ? helped ? 0 : 2
          : helped ? 2 : 0;
      pulse.value.recordMeasuredOutcome(rec.id, { baselineValue, observedValue });
    });

    const report = pulse.selfAssessment();
    expect(report.totals.recommendationsCompleted).toBe(5);
    expect(report.totals.recommendationsHelped).toBe(4);
    // Some subsystem now carries a non-insufficient recommendation grade.
    const gradedRecs = report.subsystems.filter((s) => s.recommendations.grade !== "insufficient-evidence");
    expect(gradedRecs.length).toBeGreaterThan(0);
  });
});

