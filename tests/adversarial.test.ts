/**
 * Adversarial specificity suite.
 *
 * Each test loads a trap dataset from `src/synthetic/adversarial.ts` through
 * the REAL discovery path (`discoverRelationships` over the default metric
 * registry â€” the same engine, gates and confounder machinery production data
 * hits) and asserts the honest outcome:
 *
 *   - the trap really is armed (a naive analysis WOULD be fooled), and
 *   - Pulse either stays silent or publishes only with the caveat named.
 *
 * Where the engine's behaviour was defective, the defect was pinned loudly as
 * such rather than quietly asserted as desired behaviour; pins that have
 * since been fixed are kept as positive regressions guards (see the Simpson's
 * block). Fixed seeds: every dataset below is rebuilt
 * byte-identically from the seed strings listed in each describe block; no
 * wall-clock time enters any assertion (discovery runs on a fixed clock).
 */

import { describe, expect, it } from "vitest";
import type { PulseEvent } from "../src/events/schema.js";
import { createDefaultRegistry } from "../src/metrics/catalogue.js";
import { discoverRelationships, type DiscoveryReport } from "../src/discovery/engine.js";
import { clusterBySitting, dailySeries, observationsFor } from "../src/metrics/compute.js";
import { splitByExposureWindow } from "../src/timeseries/lag.js";
import { crossCorrelate } from "../src/timeseries/lag.js";
import { stratifiedEffect } from "../src/discovery/confounders.js";
import { pairedTTest, welchTTest } from "../src/statistics/comparisons.js";
import { pearson, spearman } from "../src/statistics/correlation.js";
import { outlierSensitivity } from "../src/statistics/safeguards.js";
import { mnarDiagnostics } from "../src/statistics/robustness.js";
import { eachLocalDate } from "../src/events/time.js";
import {
  autocorrelatedNulls,
  mnarGaps,
  mcarGaps,
  outlierInjection,
  regressionToMean,
  seasonalFalseCorrelation,
  simpsonsParadox,
} from "../src/synthetic/adversarial.js";

const registry = createDefaultRegistry();
/** Fixed clock so discovery output never depends on when the suite runs. */
const NOW = () => Date.parse("2025-06-01T00:00:00Z");
const FDR_LEVEL = 0.05;
/** Seeds for the AR-null FDR pressure sweep â€” fixed so results are CI-gateable. */
const AR_NULL_SEEDS = Array.from({ length: 12 }, (_, i) => `adv-ar-null-${i + 1}`);

function discover(events: readonly PulseEvent[]): DiscoveryReport {
  return discoverRelationships(events, { registry, now: NOW });
}

describe("Simpson's paradox (seed: adversarial-simpsons)", () => {
  const dataset = simpsonsParadox();

  it("arms the trap: pooled exposed-vs-unexposed comparison flips sign", () => {
    const outcome = observationsFor(dataset.events, registry.require("study.accuracy"));
    const exposures = observationsFor(dataset.events, registry.require("exercise.effort"));
    const split = splitByExposureWindow(outcome, exposures, { windowHours: 4 });
    expect(split.exposed.length).toBeGreaterThanOrEqual(8);
    expect(split.unexposed.length).toBeGreaterThanOrEqual(8);
    const pooled = welchTTest(clusterBySitting(split.exposed).values, clusterBySitting(split.unexposed).values);
    // By construction each stratum shows +0.08, yet the aggregate is negative.
    expect(pooled.difference).toBeLessThan(-0.03);
    expect(pooled.pValue).toBeLessThan(0.01);
  });

  it("the stratified re-estimate keeps the within-stratum direction", () => {
    // src/discovery/confounders.ts stratifiedEffect pools within-stratum
    // differences precisely so this reversal cannot hide.
    const outcome = observationsFor(dataset.events, registry.require("study.accuracy"));
    const exposures = observationsFor(dataset.events, registry.require("exercise.effort"));
    const split = splitByExposureWindow(outcome, exposures, { windowHours: 4 });
    const adjustment = stratifiedEffect(split.exposed, split.unexposed);
    expect(adjustment.rawDifference).toBeLessThan(0);
    expect(adjustment.adjustedDifference).toBeGreaterThan(0.03);
    expect(adjustment.survivesAdjustment).toBe(false);
  });

  it("discovery names the grouping attribute instead of reporting a silent flip", () => {
    const report = discover(dataset.events);
    const flipped = report.findings.filter(
      (finding) =>
        finding.tags.includes("exposure-window") &&
        finding.metricIds.includes("study.accuracy") &&
        /within 4h/.test(finding.title),
    );
    // The pooled comparison is highly significant, so at least one finding
    // publishes â€” and every one of them must carry the named confounder.
    expect(flipped.length).toBeGreaterThan(0);
    for (const finding of flipped) {
      const timeOfDay = finding.confounders.find((confounder) => confounder.id === "time-of-day");
      expect(timeOfDay?.status, finding.title).toBe("uncontrolled");
      expect(finding.confidence.limitations.join(" ")).toMatch(/could not be controlled|time of day/i);
      // Statement direction matches the (flipped) pooled data, but never
      // without the confounder being named alongside it.
      expect(finding.statement).toMatch(/lower/i);
    }
  });

  it("never proposes an experiment for the flipped aggregate (regression guard, ex-known-defect)", () => {
    // Formerly pinned as `it.fails`: all exposed sessions sit in ONE hour
    // band, so usableStrata < 2 and the engine used to leave
    // adjustmentSurvived true — recommending a crossover experiment off a
    // Simpson-flipped aggregate while its own confounders array said
    // time-of-day was uncontrolled. The engine now gates directly on the
    // post-adjustment confounder status (engine.ts composeFinding), matching
    // the discovery.test.ts invariant that an uncontrolled confounder never
    // earns a two-week experiment. These assertions are the positive guard.
    const report = discover(dataset.events);
    const flipped = report.findings.filter((finding) => /within 4h/.test(finding.title));
    expect(flipped.length).toBeGreaterThan(0);
    for (const finding of flipped) {
      const timeOfDay = finding.confounders.find((confounder) => confounder.id === "time-of-day");
      expect(timeOfDay?.status).toBe("uncontrolled");
      expect(finding.nextAction?.kind, finding.title).not.toBe("run-experiment");
      // The limitation names the honest reason: nothing was adjustable.
      expect(finding.confidence.limitations.join(" "), finding.title).toMatch(/could not be controlled|too few comparable hour bands/i);
      expect(finding.tags, finding.title).toContain("exploratory");
    }
  });
});

describe("Regression to the mean (seed: adversarial-regression-mean)", () => {
  const dataset = regressionToMean();

  it("arms the trap: naive before/after shows a large significant improvement", () => {
    const accuracy = observationsFor(dataset.events, registry.require("study.accuracy"));
    expect(accuracy.length).toBe(56);
    // First half selected-for-lows vs untouched second half â€” nothing happened
    // in between except French speaking starting, by construction coincidental.
    const naive = pairedTTest(accuracy.slice(0, 28).map((o) => o.value), accuracy.slice(28).map((o) => o.value));
    expect(naive.difference).toBeGreaterThan(0.08);
    expect(naive.pValue).toBeLessThan(0.001);
  });

  it("discovery attributes the improvement to nothing", () => {
    const report = discover(dataset.events);
    // Honest behaviour here is silence: every candidate that could have
    // carried the artefact was rejected (thin groups, independence floors).
    expect(report.findings).toEqual([]);
    expect(report.rejected.length).toBeGreaterThan(0);
    // In particular nothing proposes acting on the coincident behaviour.
    for (const finding of report.findings) {
      expect(finding.nextAction?.kind).not.toBe("run-experiment");
    }
  });
});

describe("Seasonal false correlation (seed: adversarial-seasonal)", () => {
  const dataset = seasonalFalseCorrelation();

  it("arms the trap: naive daily correlation between unrelated metrics is strong", () => {
    // The metrics ride the same weekly wave one day out of phase, so the
    // association peaks when the driver leads by one day — precisely the
    // best-lag selection discovery performs.
    const aligned = crossCorrelate(
      dailySeries(dataset.events, registry.require("language.speaking_minutes")),
      dailySeries(dataset.events, registry.require("language.recall_accuracy")),
      { maxLagDays: 2 },
    );
    expect(aligned.best).not.toBeNull();
    expect(Math.abs(aligned.best!.correlation.r)).toBeGreaterThan(0.7);
    expect(aligned.best!.correlation.pValue).toBeLessThan(1e-9);
  });

  it("whatever publishes carries the safeguards: exploratory, observe-only, series adjustment attached", () => {
    const report = discover(dataset.events);
    const pairFindings = report.findings.filter(
      (finding) =>
        finding.tags.includes("lagged-correlation") &&
        finding.metricIds.includes("language.recall_accuracy") &&
        finding.metricIds.includes("language.speaking_minutes"),
    );
    expect(pairFindings.length).toBeGreaterThan(0);
    for (const finding of pairFindings) {
      // Exploratory stage + autocorrelation limitation: the smoothness
      // safeguards engaged (engine.ts confidence composition).
      expect(finding.tags).toContain("exploratory");
      expect(finding.confidence.limitations.join(" ")).toMatch(/autocorrelation|serial correlation|effective sample/i);
      expect(finding.confidence.level).not.toBe("high");
      expect(finding.nextAction?.kind).not.toBe("run-experiment");
      // assessSeriesConfounders ran: trend and weekly-rhythm entries exist.
      const ids = finding.confounders.map((confounder) => confounder.id);
      expect(ids).toContain("secular-trend");
      expect(ids).toContain("day-of-week");
    }
  });

  it("surfaces the weekly rhythm itself rather than hiding it", () => {
    const report = discover(dataset.events);
    const weekly = report.findings.filter((finding) => finding.tags.includes("day-of-week"));
    // The wave is real structure in the data; Pulse reports it under the
    // day-of-week question where it belongs, with the day-of-week confounder
    // explicitly uncontrolled on those very findings.
    expect(weekly.length).toBeGreaterThan(0);
    for (const finding of weekly) {
      expect(/weekend/i.test(`${finding.title} ${finding.statement}`)).toBe(true);
      const dayOfWeek = finding.confounders.find((confounder) => confounder.id === "day-of-week");
      expect(dayOfWeek?.status).toBe("uncontrolled");
      expect(finding.nextAction?.kind).not.toBe("run-experiment");
    }
  });
});

describe("Autocorrelated nulls (seeds: adv-ar-null-1..12)", () => {
  interface SeedOutcome {
    seed: string;
    familySize: number;
    pairFindings: DiscoveryReport["findings"];
  }

  const outcomes: SeedOutcome[] = AR_NULL_SEEDS.map((seed) => {
    const dataset = autocorrelatedNulls(seed);
    const report = discover(dataset.events);
    return {
      seed,
      familySize: report.familySize,
      pairFindings: report.findings.filter(
        (finding) =>
          finding.metricIds.includes("study.accuracy") && finding.metricIds.includes("language.speaking_minutes"),
      ),
    };
  });

  it("keeps published null-pair findings within the per-seed family budget", () => {
    for (const outcome of outcomes) {
      // BH cannot publish more than the family allows even when p-values are
      // anti-conservative; more than one link per two-comparison family would
      // mean the correction itself is broken.
      expect(outcome.pairFindings.length, outcome.seed).toBeLessThanOrEqual(1);
    }
  });

  it("every leaked null finding is annotated with the autocorrelation penalty", () => {
    // The honest mitigation the engine HAS: effective-sample-size widening
    // must be spelled out wherever serial dependence leaks a discovery.
    const leaked = outcomes.flatMap((outcome) => outcome.pairFindings);
    for (const finding of leaked) {
      expect(finding.confidence.limitations.join(" "), finding.title).toMatch(
        /autocorrelation|serial correlation|effective sample/i,
      );
      expect(finding.nextAction?.kind).not.toBe("run-experiment");
    }
  });

  it("aggregate false discoveries exceed the nominal budget only within documented tolerance", () => {
    // Nominal expectation: fdrLevel x sum(familySize) â‰ˆ 0.05 x 24 = 1.2.
    // Measured across these fixed seeds BEFORE mitigation: 4 publications.
    // The engine now widens candidate p-values by the ESS inflation factor
    // wherever the outcome series' lag-1 autocorrelation exceeds 0.5
    // (engine.ts, before family correction), which drops this to 3 — every
    // leak still carrying its ESS annotation (asserted above).
    // Tolerance +2 pins that improvement. It is NOT tightened to the exact
    // budget because the remaining excess has a named cause the per-series
    // widening cannot see: the best-of-lag scan multiplies looks across
    // lags, so the effective family is larger than the nominal one even
    // after ESS inflation of each candidate p. Closing that fully needs a
    // lag-aware effective-family-size correction, which would shift default
    // behaviour beyond a defect fix.
    const totalPairFindings = outcomes.reduce((total, outcome) => total + outcome.pairFindings.length, 0);
    const totalFamilySize = outcomes.reduce((total, outcome) => total + outcome.familySize, 0);
    expect(totalFamilySize).toBeGreaterThan(0);
    expect(totalPairFindings).toBeLessThanOrEqual(FDR_LEVEL * totalFamilySize + 2);
  });
});

describe("Informative missingness (seeds: adversarial-mnar / adversarial-mcar-control)", () => {
  function diagnose(dataset: ReturnType<typeof mnarGaps>) {
    const byDate = new Map<string, number>();
    for (const event of dataset.events) byDate.set(event.localDate, event.metrics.mood!);
    const frame = eachLocalDate(dataset.frame!.start, dataset.frame!.end);
    const observed = frame.filter((date) => byDate.has(date)).map((date) => ({ date, value: byDate.get(date)! }));
    const missing = frame.filter((date) => !byDate.has(date));
    // Window 2 keeps the diagnostic focused on the gap edges, where the
    // fingerprint lives; default options otherwise.
    return mnarDiagnostics(observed, missing, undefined, { seed: "adversarial-missingness-diag", recoveryWindowDays: 2 });
  }

  it("flags the value-dependent gaps as MNAR-suspected", () => {
    const result = diagnose(mnarGaps());
    expect(result.verdict).toBe("MNAR-suspected");
    expect(Math.abs(result.recoveryZ!)).toBeGreaterThanOrEqual(2.5);
    expect(result.nRecoveryGaps).toBeGreaterThanOrEqual(5);
    // The MAR routes must NOT be what fired: missingness tracks the value,
    // not the calendar.
    expect(result.weekendBiasP ?? 1).toBeGreaterThan(0.05);
  });

  it("leaves the random-gap control MCAR-plausible", () => {
    const result = diagnose(mcarGaps());
    expect(result.verdict).toBe("MCAR-plausible");
    expect(result.recoveryZ === null || Math.abs(result.recoveryZ)).toBeLessThan(2.5);
  });
});

describe("Outlier injection (seed: adversarial-outliers)", () => {
  const dataset = outlierInjection();

  it("arms the trap: the mean-based comparison inherits the spikes", () => {
    const outcome = observationsFor(dataset.events, registry.require("study.accuracy"));
    const exposures = observationsFor(dataset.events, registry.require("exercise.effort"));
    const split = splitByExposureWindow(outcome, exposures, { windowHours: 4 });
    const raw = welchTTest(clusterBySitting(split.exposed).values, clusterBySitting(split.unexposed).values);
    // Three 0.97s against a ~0.55 baseline manufacture a visible effect from
    // genuinely null data.
    expect(raw.effect.value).toBeGreaterThan(0.25);
  });

  it("the MAD screen flags exactly the injected days and kills the signal", () => {
    // src/statistics/safeguards.ts outlierSensitivity: median/MAD masking at
    // cutoff 3.5, stability judged on effect retention.
    const outcome = observationsFor(dataset.events, registry.require("study.accuracy"));
    const exposures = observationsFor(dataset.events, registry.require("exercise.effort"));
    const split = splitByExposureWindow(outcome, exposures, { windowHours: 4 });
    const sensitivity = outlierSensitivity(clusterBySitting(split.exposed).values, clusterBySitting(split.unexposed).values);
    expect(sensitivity.removedA).toBe(3);
    expect(sensitivity.removedB).toBe(0);
    expect(sensitivity.retention).toBeLessThan(0.5);
    expect(sensitivity.stable).toBe(false);
    expect(Math.abs(sensitivity.withoutOutliers.effect.value)).toBeLessThan(0.15);
  });

  it("rank correlation resists what Pearson inherits", () => {
    const aligned = alignLag0(dataset.events, "exercise.effort", "study.accuracy");
    const parametric = pearson(aligned.x, aligned.y);
    const ranked = spearman(aligned.x, aligned.y);
    // Leverage points drag Pearson well above the rank-based estimate.
    expect(parametric.r - ranked.r).toBeGreaterThan(0.15);
    expect(ranked.pValue).toBeGreaterThan(parametric.pValue * 3);
  });

  it("discovery does not endorse the spike-driven signal", () => {
    const report = discover(dataset.events);
    const pairFindings = report.findings.filter(
      (finding) => finding.metricIds.includes("study.accuracy") && finding.sources.includes("arise"),
    );
    for (const finding of pairFindings) {
      expect(finding.nextAction?.kind).not.toBe("run-experiment");
      if (pairFindings.length > 0) {
        expect(finding.confidence.limitations.join(" ")).toMatch(/outlier/i);
      }
    }
    // Silence must have a documented reason: the exposure-window candidates
    // were rejected through the correction with reasons recorded.
    const rejectedExposure = report.rejected.filter((rejection) => rejection.candidate.kind === "exposure-window");
    expect(rejectedExposure.length).toBeGreaterThan(0);
    for (const rejection of rejectedExposure) {
      expect(rejection.reason).toMatch(/correction|too small|groups/i);
    }
  });
});

/** Lag-0 aligned daily values for two registry metrics, via the real compute path. */
function alignLag0(
  events: readonly PulseEvent[],
  metricXId: string,
  metricYId: string,
): { x: number[]; y: number[] } {
  const xSeries = dailySeries(events, registry.require(metricXId));
  const yByDate = new Map<string, number>();
  const ySeries = dailySeries(events, registry.require(metricYId));
  for (let i = 0; i < ySeries.dates.length; i += 1) {
    if (Number.isFinite(ySeries.values[i]!)) yByDate.set(ySeries.dates[i]!, ySeries.values[i]!);
  }
  const x: number[] = [];
  const y: number[] = [];
  for (let i = 0; i < xSeries.dates.length; i += 1) {
    const xv = xSeries.values[i]!;
    const yv = yByDate.get(xSeries.dates[i]!);
    if (Number.isFinite(xv) && yv !== undefined && Number.isFinite(yv)) {
      x.push(xv);
      y.push(yv);
    }
  }
  return { x, y };
}

