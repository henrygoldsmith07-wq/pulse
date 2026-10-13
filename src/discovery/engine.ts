/**
 * Relationship discovery.
 *
 * The pipeline, in order, and every step is a filter:
 *   1. generate candidates    — only questions worth asking
 *   2. evaluate               — with minimum-sample gates
 *   3. correct for the family — Benjamini-Hochberg by default (Benjamini-
 *      Yekutieli on request), across everything tested
 *   4. require a real effect  — statistical significance alone is not a finding
 *   5. check confounders      — and re-estimate within strata
 *   6. replicate out of sample — split the period in half
 *   7. grade and compose      — deterministic sentence, never generated text
 *
 * Steps 3-6 exist because the failure mode of a tool like this is not missing
 * a real effect; it is confidently reporting a false one.
 */

import type { PulseEvent, SourceId } from "../events/schema.js";
import { hash128 } from "../events/hash.js";
import type { MetricRegistry } from "../metrics/registry.js";
import { benjaminiHochberg, benjaminiYekutieli } from "../statistics/multiple.js";
import { gradeConfidence } from "../statistics/confidence.js";
import { causalityCaveat } from "../statistics/confidence.js";
import { magnitudeForD, type EffectSize } from "../statistics/effects.js";
import { isAdequatelyPowered } from "../statistics/power.js";
import { effectiveSampleSize, widenTwoSidedPForDependence } from "../statistics/robustness.js";
import { autocorrelationControl, effectStability, outlierSensitivity } from "../statistics/safeguards.js";
import type { SourceQuality } from "../quality/score.js";
import { qualityForSources } from "../quality/score.js";
import {
  applyAdjustment,
  assessConfounders,
  assessSeriesConfounders,
  countUncontrolled,
  stratifiedEffect,
} from "./confounders.js";
import { daysBetween } from "../events/time.js";
import { evaluateCandidate, generateCandidates, type Candidate, type CandidateContext, type EvaluatedCandidate } from "./candidates.js";
import { MetricViews } from "./views.js";
import {
  DiscoveryEvaluationCache,
  candidateInputFingerprint,
  type CandidateEvaluationCache,
} from "./incremental.js";
import { compareFindings, validateFinding, type Confounder, type Finding } from "./finding.js";
import { counterfactualForComparison, counterfactualForCorrelation } from "./counterfactuals.js";
import { assignFamily } from "./families.js";
import { negativeOutcomeCheck } from "./rigour.js";
import { phrase, proposeNextAction } from "./phrasing.js";
import { checkHoldout, checkReplication } from "./holdout.js";
import { agreementLimitationsFor, type SourceAgreementReport } from "./source-agreement.js";

/**
 * Lag-1 autocorrelation above which nominal p-values are treated as
 * anti-conservative and widened by the ESS inflation factor before family
 * correction. At rho ≤ 0.5 the inflation factor stays within the noise of
 * the ESS estimate itself, so no widening is applied — ordinary weakly
 * autocorrelated data keeps exactly the behaviour it always had.
 */
const AR_WIDEN_LAG1_RHO = 0.5;

export interface DiscoveryOptions {
  registry: MetricRegistry;
  qualities?: readonly SourceQuality[];
  /**
   * Reuse store for per-candidate statistical evaluations. Purely a
   * performance seam: a hit is proven identical to a recomputation by the
   * input fingerprint, and family correction, finding composition and the
   * rejection trail always run fresh over the complete candidate set, so
   * output cannot depend on what is cached. Omit for a cold scan.
   */
  evaluationCache?: CandidateEvaluationCache;
  /**
   * Full-scan fallback: recompute every candidate even when the cache could
   * prove a reuse valid. Used for cold scans, audit passes and the
   * equivalence tests — and the safe answer whenever reuse is in doubt.
   */
  forceFull?: boolean;
  /**
   * Pre-built per-metric views. When supplied, the scan uses them instead of
   * extracting every metric again — this is how the incremental path feeds
   * aggregates maintained from the change log into an otherwise unchanged
   * scan. Must describe exactly `events`; the fingerprints it reports are
   * what cache reuse is judged against, so a caller that maintains views
   * incorrectly loses correctness, not just speed.
   */
  views?: MetricViews;
  /** FDR level for the family. */
  fdrLevel?: number;
  /**
   * Family-correction variant. "bh" (Benjamini-Hochberg, default) controls
   * the false discovery rate when tests are independent or positively
   * associated; "by" (Benjamini-Yekutieli) divides every threshold by the
   * dependence factor c(m) = Σ 1/i and stays valid under arbitrary
   * dependence, at a real cost in power. Choose "by" when the family's
   * p-values are known or feared to lean on each other.
   */
  fdrMethod?: "bh" | "by";
  /** Minimum |standardised effect| worth reporting. */
  minEffect?: number;
  exposureWindowsHours?: readonly number[];
  maxLagDays?: number;
  splitAttributes?: readonly string[];
  /**
   * Negative-control outcome metrics: outcomes the exposure should NOT move.
   * When set, every published finding whose exposure also tracks a control
   * carries an explicit suspicion limitation — the cheapest honest test of
   * "is this discovery or just this person's everything-moves-together week".
   */
  negativeControlMetricIds?: readonly string[];
  /**
   * Per-metric cross-source agreement, computed once per scan.
   *
   * When several connected sources measure the same quantity, the question of
   * whether they agree is a question about the *measurement*, and it has to be
   * answered before a finding that rests on that series can be trusted. This
   * report only ever adds limitations (see ./source-agreement.ts): it can
   * surface a disputed measurement, and it never raises confidence, because
   * sources that are really one device wearing two hats would otherwise read as
   * corroboration. Omit it and behaviour is exactly as before.
   */
  sourceAgreement?: SourceAgreementReport;
  /** Deterministic clock. */
  now?: () => number;
  /** Cap on findings returned. */
  limit?: number;
}

export interface DiscoveryReport {
  findings: Finding[];
  /** Candidates that were evaluated but did not survive, with the reason. */
  rejected: { candidate: Candidate; reason: string }[];
  /** Total comparisons made across the whole scan. */
  familySize: number;
  /** Number of separate outcome families the scan was split into. */
  familyCount: number;
  /** Comparisons in the largest single family. */
  largestFamilySize: number;
  candidatesGenerated: number;
  candidatesEvaluated: number;
  /**
   * Candidate evaluations reused from the cache because a fingerprint proved
   * their inputs unchanged. Zero on a cold scan. Family correction, finding
   * composition and the rejection trail always ran fresh regardless.
   */
  evaluationsReused: number;
  fdrLevel: number;
  /** Which family-correction procedure ran ("bh" by default). */
  fdrMethod: "bh" | "by";
  /**
   * How many candidate p-values were widened for serial dependence before
   * the family correction saw them (see the ESS widening note in
   * `discoverRelationships`). Zero unless daily outcome series showed high
   * lag-1 autocorrelation.
   */
  essWidenedCandidates: number;
  expectedFalseDiscoveries: number;
  /**
   * The effect-size floor this scan enforced. Exposed so the scan's own
   * sensitivity report (`reports/sensitivity.ts`) can compare what the data
   * could detect against what the scan claims to care about, instead of the
   * two statements being written down separately and drifting apart.
   */
  effectFloor: number;
}

export function discoverRelationships(
  events: readonly PulseEvent[],
  options: DiscoveryOptions,
): DiscoveryReport {
  const fdrLevel = options.fdrLevel ?? 0.05;
  const fdrMethod = options.fdrMethod ?? "bh";
  const minEffect = options.minEffect ?? 0.2;
  const now = options.now ?? Date.now;

  const context: CandidateContext = {
    events,
    registry: options.registry,
    // One extraction pass per metric for the whole scan, shared by every
    // candidate. Identical rows to per-candidate extraction (same pure
    // extractors), and the reason a scan no longer costs candidates × events.
    views: options.views ?? new MetricViews(events, options.registry),
    ...(options.exposureWindowsHours ? { exposureWindowsHours: options.exposureWindowsHours } : {}),
    ...(options.maxLagDays !== undefined ? { maxLagDays: options.maxLagDays } : {}),
    ...(options.splitAttributes ? { splitAttributes: options.splitAttributes } : {}),
  };

  const candidates = generateCandidates(context);
  const rejected: DiscoveryReport["rejected"] = [];
  const evaluated: EvaluatedCandidate[] = [];
  const cache = options.evaluationCache;
  if (cache instanceof DiscoveryEvaluationCache) {
    cache.retain(new Set(candidates.map((candidate) => candidate.id)));
  }
  let reusedEvaluations = 0;

  for (const candidate of candidates) {
    // Reuse only the candidate's own statistical layer, and only when a
    // fingerprint of exactly its input rows proves the recomputation would
    // return what the cache holds. Everything downstream of this loop is
    // recomputed fresh on every scan.
    let result: EvaluatedCandidate | undefined;
    let fingerprint: string | null = null;
    if (cache && !options.forceFull) {
      fingerprint = candidateInputFingerprint(
        candidate.id,
        candidate.outcomeMetricId,
        candidate.exposureMetricId,
        context.views!,
        options.registry,
      );
      result = cache.recall(candidate.id, fingerprint);
      if (result) reusedEvaluations += 1;
    }
    if (!result) {
      result = evaluateCandidate(candidate, context);
      if (cache) {
        // Recomputing still refreshes the cache — `forceFull` forbids reuse,
        // not learning.
        cache.store(
          candidate.id,
          fingerprint ?? candidateInputFingerprint(candidate.id, candidate.outcomeMetricId, candidate.exposureMetricId, context.views!, options.registry),
          result,
        );
      }
    }
    if (result.skipped) {
      rejected.push({ candidate, reason: result.skipped });
      continue;
    }
    if (!Number.isFinite(result.pValue)) {
      rejected.push({ candidate, reason: "Test could not be computed on this data" });
      continue;
    }
    evaluated.push(result);
  }

  // --- Serial-dependence widening (before the family sees any p-value) ----
  // Under strong positive autocorrelation the nominal p-values of the daily
  // lag scans are anti-conservative roughly n/ESS-fold: the test still
  // divides by n although the outcome series carries only ESS independent
  // observations, and the best-of-lag scan multiplies looks. The single,
  // documented mitigation: where the aligned OUTCOME series shows high lag-1
  // autocorrelation (> AR_WIDEN_LAG1_RHO), each candidate's p-value is widened
  // for the standard error that dependence inflates — the square root of the
  // ESS variance factor, pushed back through the statistic
  // (robustness.widenTwoSidedPForDependence) — BEFORE family correction.
  // Weakly autocorrelated series pass through untouched: widening is never
  // applied below the rho gate, so every default expectation on ordinary data
  // holds unchanged. Group comparisons have no daily series and are never
  // widened.
  const widenedP = new Map<EvaluatedCandidate, number>();
  let essWidenedCandidates = 0;
  for (const result of evaluated) {
    let p = result.pValue;
    const series = result.alignedOutcome;
    if (series && series.length >= 8) {
      const ess = effectiveSampleSize(series);
      if (ess.lag1Rho > AR_WIDEN_LAG1_RHO && Number.isFinite(ess.inflation)) {
        p = widenTwoSidedPForDependence(p, ess.inflation);
        essWidenedCandidates += 1;
      }
    }
    widenedP.set(result, p);
  }

  // Benjamini-Hochberg controls the false discovery rate *within a family of
  // related hypotheses*. "What affects my study accuracy" and "what affects my
  // French pronunciation" are separate questions asked of separate data, and
  // pooling them into one family over-corrects: an effect on one outcome would
  // be penalised for every unrelated question asked about another. So the
  // family is one outcome metric, and both numbers — the family and the total
  // scan — are reported to the user. Benjamini-Yekutieli is available for
  // families whose p-values cannot be assumed even positively associated; it
  // trades power for validity under arbitrary dependence.
  const byOutcome = new Map<string, EvaluatedCandidate[]>();
  for (const result of evaluated) {
    // Families are derived, not assumed: metrics sharing a derivation signal
    // or an editorial family tag correct together, and the fallback key is
    // exactly the per-outcome grouping this scan has always used.
    const key = assignFamily(result.candidate, options.registry);
    const bucket = byOutcome.get(key);
    if (bucket) bucket.push(result);
    else byOutcome.set(key, [result]);
  }

  const findings: Finding[] = [];
  let expectedFalseDiscoveries = 0;
  const correctionMethod = fdrMethod === "by" ? benjaminiYekutieli : benjaminiHochberg;
  const correctionMethodName = fdrMethod === "by" ? "benjamini_yekutieli" : "benjamini_hochberg";

  for (const family of byOutcome.values()) {
    const corrected = correctionMethod(family, (item) => widenedP.get(item) ?? item.pValue, fdrLevel);
    expectedFalseDiscoveries += corrected.summary.expectedFalseDiscoveries;

    for (const entry of corrected.results) {
      const result = entry.item;
      if (!entry.significant) {
        rejected.push({
          candidate: result.candidate,
          reason: `Did not survive correction across the ${corrected.summary.familySize} comparisons made about ${result.candidate.outcomeMetricId} (p = ${result.pValue.toFixed(3)}, adjusted ${entry.adjustedP.toFixed(3)})`,
        });
        continue;
      }
      if (result.effectMagnitude < minEffect) {
        rejected.push({
          candidate: result.candidate,
          reason: `Statistically detectable but too small to matter (effect ${result.effectMagnitude.toFixed(2)} < ${minEffect})`,
        });
        continue;
      }

      const finding = composeFinding(result, entry.adjustedP, corrected.summary.familySize, events, options, now(), correctionMethodName);
      if (!finding) continue;

      const problems = validateFinding(finding);
      if (problems.length) {
        rejected.push({ candidate: result.candidate, reason: `Failed evidence checks: ${problems.join("; ")}` });
        continue;
      }
      if (options.negativeControlMetricIds?.length && result.candidate.exposureMetricId) {
        const control = negativeOutcomeCheck(
          events,
          options.registry,
          result.candidate.exposureMetricId,
          options.negativeControlMetricIds,
        );
        if (control.suspicious) {
          finding.confidence.limitations.push(
            `Negative-control check: ${result.candidate.exposureMetricId} also tracks a control outcome it should not move — treat the direction as suspect`,
          );
        }
      }
      findings.push(finding);
    }
  }

  findings.sort(compareFindings);

  return {
    findings: options.limit ? findings.slice(0, options.limit) : findings,
    rejected,
    familySize: evaluated.length,
    familyCount: byOutcome.size,
    largestFamilySize: Math.max(0, ...[...byOutcome.values()].map((family) => family.length)),
    candidatesGenerated: candidates.length,
    candidatesEvaluated: evaluated.length,
    evaluationsReused: reusedEvaluations,
    fdrLevel,
    fdrMethod,
    essWidenedCandidates,
    expectedFalseDiscoveries,
    effectFloor: minEffect,
  };
}

function composeFinding(
  result: EvaluatedCandidate,
  adjustedP: number,
  familySize: number,
  events: readonly PulseEvent[],
  options: DiscoveryOptions,
  nowMs: number,
  correctionMethodName: string,
): Finding | null {
  const registry = options.registry;
  const outcome = registry.require(result.candidate.outcomeMetricId);
  const driver = result.candidate.exposureMetricId ? registry.get(result.candidate.exposureMetricId) : undefined;

  const metricIds = [outcome.id, ...(driver ? [driver.id] : [])];
  const sources = [...new Set([outcome.source, ...(driver ? [driver.source] : [])])] as SourceId[];

  let confounders: Confounder[] = [];
  let adjustmentSurvived = true;
  /**
   * Why adjustment failed, when the reason is not the shrinkage the default
   * message describes (e.g. there were no comparable strata to adjust within
   * at all). Null keeps the long-standing "difference disappears" wording.
   */
  let adjustmentFailureNote: string | null = null;

  if (result.candidate.kind === "lagged-correlation" && result.alignedDates) {
    // A daily correlation has no groups to balance, but it has the same
    // structural threats: a shared trend and a shared weekly rhythm.
    const origin = result.alignedDates[0]!;
    const dayIndex = result.alignedDates.map((date) => daysBetween(origin, date));
    const isWeekend = result.alignedDates.map((date) => {
      const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
      return dow === 0 || dow === 6 ? 1 : 0;
    });
    const assessment = assessSeriesConfounders(result.alignedDriver!, result.alignedOutcome!, dayIndex, isWeekend);
    confounders = assessment.confounders;
    adjustmentSurvived = assessment.survivesAdjustment;
  } else if (result.groupA.length && result.groupB.length) {
    confounders = assessConfounders(result.groupA, result.groupB, {
      compositionAttributes: ["subject_id", "method", "skill"],
      timesAreReliable: result.candidate.kind !== "time-of-day",
    });
    // Time of day is the confounder worth actually adjusting for; for the
    // time-of-day question itself that would be circular, so it is skipped.
    //
    // The gate reads the confounder's POST-ADJUSTMENT status, not merely the
    // stratified estimate: when every exposed session sits in one hour band
    // there are no comparable strata, `applyAdjustment` records exactly that,
    // and an uncontrolled confounder must fail this finding even though no
    // shrinkage was measurable. This is the suite's pinned invariant — never
    // endorse an experiment while a confounder could not be ruled out.
    if (result.candidate.kind !== "time-of-day") {
      const adjustment = stratifiedEffect(result.groupA, result.groupB);
      confounders = applyAdjustment(confounders, "time-of-day", adjustment);
      const timeOfDay = confounders.find((confounder) => confounder.id === "time-of-day");
      if (timeOfDay?.status === "uncontrolled") {
        adjustmentSurvived = false;
        adjustmentFailureNote =
          adjustment.usableStrata >= 2
            ? null
            : "Time of day could not be controlled: sessions fall in too few comparable hour bands to adjust within";
      } else if (adjustment.usableStrata >= 2) {
        adjustmentSurvived = adjustment.survivesAdjustment;
      }
    }
  }

  const replicated = checkReplication(result);
  const holdout = checkHoldout(result);
  const replicatedOutOfSample = replicated && holdout.holdoutReplicates;
  const uncontrolled = countUncontrolled(confounders);
  const dataQuality = qualityForSources(options.qualities ?? [], sources);

  const effect: EffectSize = result.comparison
    ? result.comparison.effect
    : result.correlation
      ? result.correlation.effect
      : { kind: "mean_difference", value: NaN, magnitude: "negligible", label: "not estimable" };

  const powered = result.comparison
    ? isAdequatelyPowered(result.comparison.nA, result.comparison.nB, 0.4)
    : result.sampleSize >= 20;

  // Counterfactual stress test: would the claim survive losing the sittings
  // that most support it? Run after the finding has already passed every
  // gate, so fragility is reported about a real finding, never a would-be one.
  const counterfactual = result.comparison
    ? counterfactualForComparison(result, { pValue: result.pValue, adjustedP })
    : result.correlation
      ? counterfactualForCorrelation(result, { pValue: result.pValue, adjustedP })
      : undefined;
  const groupAValues = result.groupA.map((observation) => observation.value);
  const groupBValues = result.groupB.map((observation) => observation.value);
  const stability =
    groupAValues.length >= 6 && groupBValues.length >= 6
      ? effectStability(groupAValues, groupBValues)
      : undefined;
  const outlierCheck =
    groupAValues.length >= 3 && groupBValues.length >= 3
      ? outlierSensitivity(groupAValues, groupBValues)
      : undefined;
  const autocorrelation = result.alignedOutcome ? autocorrelationControl(result.alignedOutcome) : undefined;
  const timestampUncertain = [...result.groupA, ...result.groupB].some(
    (observation) => observation.attributes.time_estimated === true || Number(observation.attributes.timestamp_uncertainty_minutes ?? 0) > 0,
  );

  const confidence = gradeConfidence({
    evidenceClass: "correlation",
    sampleSize: result.sampleSize,
    effectMagnitude: result.effectMagnitude,
    adjustedP,
    dataQuality,
    familySize,
    uncontrolledConfounders: uncontrolled + (adjustmentSurvived ? 0 : 1),
    replicatedOutOfSample: replicatedOutOfSample,
    reverseCausationPlausible: result.candidate.kind === "lagged-correlation" && !result.forwardDominant,
    ...(autocorrelation ? { effectiveSampleSize: autocorrelation.effectiveSampleSize } : {}),
    ...(stability ? { effectStable: stability.stable } : {}),
    ...(outlierCheck ? { outlierStable: outlierCheck.stable } : {}),
    ...(options.qualities?.length ? { reliability: dataQuality } : {}),
    timestampUncertain,
  });

  if (!powered) {
    confidence.limitations.push("The comparison is underpowered; treat the size of the effect as provisional");
  }
  if (!adjustmentSurvived) {
    confidence.limitations.push(
      adjustmentFailureNote ?? "Most of the difference disappears once time of day is held constant",
    );
  }
  if (!holdout.independent) {
    confidence.limitations.push(`Holdout check: ${holdout.reason ?? "not enough holdout data"} — treat as exploratory until a later window confirms it`);
  } else if (!holdout.holdoutReplicates) {
    confidence.limitations.push("Effect did not hold in the independent holdout window (last 20% of days); exploratory, not confirmatory");
  }
  if (stability && !stability.stable) {
    confidence.limitations.push("Effect direction varied across time blocks — robustness check flags instability");
  }
  if (outlierCheck && !outlierCheck.stable) {
    confidence.limitations.push("Effect is sensitive to outliers — a few extreme days drive the signal");
  }
  if (autocorrelation && autocorrelation.effectiveSampleSize < result.sampleSize * 0.6) {
    confidence.limitations.push(`Autocorrelation detected (effective n ≈ ${Math.round(autocorrelation.effectiveSampleSize)} vs ${result.sampleSize}) — sample is less independent than it looks`);
  }
  // A lag scan's directional claim ("exposure leads outcome") rests on having
  // compared more than one delay. When only one lag clears the sample floor,
  // the multiplicity correction is a 1x no-op (p * 1): the scan paid nothing for
  // having searched. The peak is retained (correlation.confidence caveats cover
  // it generally), but the temporal ordering is not independently supported,
  // so flag it explicitly rather than let the strongest-of-one read as evidence
  // of direction. Guarded so it cannot attach to non-lagged or null results.
  if (result.candidate.kind === "lagged-correlation" && result.lagsTested !== undefined && result.lagsTested < 2) {
    confidence.limitations.push(
      "Only one lag survived the sample floor, so the scan paid no multiple-testing penalty — the temporal ordering is not independently supported; treat the direction as suggestive, not established",
    );
  }

  // Measurement agreement, before anything about the relationship itself.
  //
  // Every other limitation here is about the *data being independent enough* —
  // sittings, days, autocorrelated series. This one is about the data being
  // *true*: when two connected sources measure the outcome differently, the
  // series carries that disagreement as an unmodelled error bar, and the
  // effect may be tracking which device was worn rather than what happened.
  //
  // It is a limitation and only a limitation. It is deliberately added after
  // `gradeConfidence` so it cannot move a score, because a second source
  // agreeing is not independent evidence — that is the illusion
  // `connectors/reconcile.ts` exists to dismantle — and the observational
  // ceiling must hold regardless of how many gadgets agree.
  const agreementNotes = agreementLimitationsFor(metricIds, options.sourceAgreement);
  for (const note of agreementNotes) {
    if (!confidence.limitations.includes(note)) confidence.limitations.push(note);
  }

  const { title, statement, sampleDescription } = phrase(result, outcome.name, driver?.name);
  const dateRange = rangeOf([...result.groupA, ...result.groupB]);

  // Exploratory vs confirmatory: replicated across halves and holdout is confirmatory
  const exploratory = !(replicatedOutOfSample && powered && adjustmentSurvived);
  const stageTag = exploratory ? "exploratory" : "confirmatory";
  return {
    id: `finding-${hash128(`${result.candidate.id}:${result.sampleSize}`).slice(0, 16)}`,
    createdAt: new Date(nowMs).toISOString(),
    evidenceClass: "correlation",
    title,
    statement,
    metricIds,
    sources,
    sampleSize: result.sampleSize,
    sampleDescription,
    effect,
    test: {
      name: result.comparison?.test ?? result.correlation?.method ?? "unknown",
      statistic: result.comparison?.statistic ?? result.correlation?.r ?? NaN,
      pValue: result.pValue,
      adjustedP,
      familySize,
      correctionMethod: correctionMethodName,
    },
    counterfactual,
    confidence,
    confounders,
    causalityNote: causalityCaveat("correlation") ?? "",
    nextAction: proposeNextAction(result, confidence.level, adjustmentSurvived, outcome),
    evidence: [
      {
        kind: "events",
        description: `${result.sampleSize} observations of ${outcome.name}${driver ? ` paired with ${driver.name}` : ""}`,
        metricIds,
        sources,
        eventCount: countEvents(events, sources),
        dateRange,
      },
    ],
    tags: [result.candidate.kind, outcome.category, ...(driver ? [driver.category] : []), stageTag],
  };
}

function rangeOf(observations: readonly { localDate: string }[]): { from: string; to: string } | null {
  if (observations.length === 0) return null;
  const dates = observations.map((o) => o.localDate).sort();
  return { from: dates[0]!, to: dates[dates.length - 1]! };
}

function countEvents(events: readonly PulseEvent[], sources: readonly SourceId[]): number {
  return events.filter((event) => sources.includes(event.source)).length;
}

/** Re-exported so callers can label an effect without importing the stats module. */
export { magnitudeForD };
