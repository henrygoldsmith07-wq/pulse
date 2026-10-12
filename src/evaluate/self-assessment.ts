/**
 * Pulse's self-evaluation: conservative subsystem report cards and recommendation gates.
 */

import type { Pulse } from "../pulse.js";
import type { PredictionRecord } from "../predictions/tracker.js";

export type CompetenceGrade = "strong" | "moderate" | "weak" | "insufficient-evidence";

const GRADE_RANK: Record<CompetenceGrade, number> = {
  strong: 3,
  moderate: 2,
  weak: 1,
  "insufficient-evidence": 0,
};

/** Maps a metric id onto a human subsystem. Unknown prefixes fall back to their namespace. */
export function classifyMetric(metricId: string): string {
  const id = metricId.toLowerCase();
  if (id.startsWith("study.")) return "study";
  if (id.includes("sleep")) return "sleep";
  if (id.startsWith("exercise.") || id === "wellbeing.steps" || id === "wellbeing.resting_heart_rate") return "exercise";
  if (id.includes("forq") || id.includes("nutrition") || id.includes("energy_intake")) return "nutrition";
  const dot = metricId.indexOf(".");
  return dot > 0 ? metricId.slice(0, dot) : metricId;
}

function validCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function validRate(value: number | null): value is number {
  return value !== null && Number.isFinite(value) && value >= 0 && value <= 1;
}

export function gradePredictionAccuracy(resolved: number, mae: number | null): CompetenceGrade {
  if (!validCount(resolved) || resolved < 8 || mae === null || !Number.isFinite(mae) || mae < 0) return "insufficient-evidence";
  if (mae <= 0.08) return "strong";
  if (mae <= 0.15) return "moderate";
  return "weak";
}

export function gradeRecommendationOutcomes(measured: number, helpRate: number | null): CompetenceGrade {
  if (!validCount(measured) || measured < 5 || !validRate(helpRate)) return "insufficient-evidence";
  if (helpRate >= 0.6) return "strong";
  if (helpRate >= 0.4) return "moderate";
  return "weak";
}

export function gradeInsightStability(tracked: number, replicationRate: number | null, reversalRate: number | null): CompetenceGrade {
  if (!validCount(tracked) || tracked < 5 || !validRate(replicationRate) || !validRate(reversalRate)) return "insufficient-evidence";
  if (reversalRate > 0.2) return "weak";
  if (replicationRate >= 0.5) return "strong";
  if (replicationRate >= 0.25) return "moderate";
  return "weak";
}

export function gradeExperimentYield(decisive: number, supportedShare: number | null): CompetenceGrade {
  if (!validCount(decisive) || decisive < 3 || !validRate(supportedShare)) return "insufficient-evidence";
  if (supportedShare >= 0.5) return "strong";
  if (supportedShare > 0) return "moderate";
  return "weak";
}

interface SubsystemAccumulator {
  predictions: { resolved: number; absErrors: number[]; signedSum: number; invalid: boolean };
  recommendations: { made: number; accepted: number; completed: number; helped: number };
  insights: { tracked: Set<string>; replicated: Set<string>; reversed: Set<string> };
  experiments: { completed: number; supported: number; refuted: number; inconclusive: number };
}

function emptyAccumulator(): SubsystemAccumulator {
  return {
    predictions: { resolved: 0, absErrors: [], signedSum: 0, invalid: false },
    recommendations: { made: 0, accepted: 0, completed: 0, helped: 0 },
    insights: { tracked: new Set(), replicated: new Set(), reversed: new Set() },
    experiments: { completed: 0, supported: 0, refuted: 0, inconclusive: 0 },
  };
}

export interface SubsystemReport {
  subsystem: string;
  predictions: { resolved: number; mae: number | null; bias: number | null; grade: CompetenceGrade };
  recommendations: { made: number; accepted: number; completed: number; helped: number; helpRate: number | null; grade: CompetenceGrade };
  insights: { tracked: number; replicated: number; reversalCount: number; replicationRate: number | null; reversalRate: number | null; grade: CompetenceGrade };
  experiments: { completed: number; supported: number; refuted: number; inconclusive: number; grade: CompetenceGrade };
  overall: CompetenceGrade;
  canRecommend: { allowed: boolean; reason: string };
}

export interface SelfAssessment {
  generatedAt: string;
  totals: {
    predictionsIssued: number; predictionsResolved: number; predictionMae: number | null; calibrationScore: number | null;
    recommendationsMade: number; recommendationsAccepted: number; recommendationsCompleted: number; recommendationsHelped: number;
    insightReplicationRate: number | null; insightReversalRate: number | null;
    experimentsCompleted: number; experimentsSupported: number; experimentsRefuted: number; experimentsInconclusive: number;
  };
  subsystems: SubsystemReport[];
  reading: string;
}

function worstGrade(grades: CompetenceGrade[]): CompetenceGrade {
  let worst: CompetenceGrade = "strong";
  for (const g of grades) if (GRADE_RANK[g] < GRADE_RANK[worst]) worst = g;
  return worst;
}

export function selfAssess(pulse: Pulse): SelfAssessment {
  const generatedAt = new Date().toISOString();
  const acc = new Map<string, SubsystemAccumulator>();
  const sub = (metricId: string): SubsystemAccumulator => {
    const name = classifyMetric(metricId);
    let entry = acc.get(name);
    if (!entry) { entry = emptyAccumulator(); acc.set(name, entry); }
    return entry;
  };

  const allPredictions = pulse.predictions.list();
  for (const record of allPredictions as PredictionRecord[]) {
    if (!record.outcome) continue;
    const entry = sub(record.targetMetricId);
    const observed = record.outcome.observedValue;
    const predicted = record.predictedValue;
    if (!Number.isFinite(observed) || !Number.isFinite(predicted)) {
      entry.predictions.invalid = true;
      continue;
    }
    const error = observed - predicted;
    if (!Number.isFinite(error)) {
      entry.predictions.invalid = true;
      continue;
    }
    entry.predictions.resolved += 1;
    entry.predictions.absErrors.push(Math.abs(error));
    entry.predictions.signedSum += error;
  }

  for (const value of pulse.value.list()) {
    const ids = value.provenance.metricIds?.length ? value.provenance.metricIds : ["general"];
    const entry = sub(classifyMetric(ids[0]!));
    entry.recommendations.made += 1;
    if (value.stage !== undefined && ["accepted", "followed", "measured"].includes(String(value.stage))) entry.recommendations.accepted += 1;
    if (String(value.stage) === "measured") entry.recommendations.completed += 1;
    if (value.outcome === "helped") entry.recommendations.helped += 1;
  }

  const contradictedPairs = new Set(pulse.contradictions.list().map((r) => `${r.outcomeMetricId}|${r.exposureMetricId ?? ""}`));
  for (const finding of pulse.findings()) {
    const entry = sub(finding.metricIds[0] ?? "general");
    entry.insights.tracked.add(finding.id);
    const status = finding.replicationStatus ?? "new";
    if (status === "replicated" || status === "experimentally-supported") entry.insights.replicated.add(finding.id);
    if (status === "contradicted" || contradictedPairs.has(`${finding.metricIds[0]}|${finding.metricIds[1] ?? ""}`)) entry.insights.reversed.add(finding.id);
  }

  for (const result of pulse.experimentResultsList()) {
    const entry = sub(result.targetMetricId ?? result.experimentId);
    entry.experiments.completed += 1;
    if (result.verdict === "supported") entry.experiments.supported += 1;
    else if (result.verdict === "refuted") entry.experiments.refuted += 1;
    else if (result.verdict === "inconclusive") entry.experiments.inconclusive += 1;
  }

  const subsystems: SubsystemReport[] = [];
  for (const [name, entry] of [...acc.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const pResolved = entry.predictions.resolved;
    const mae = !entry.predictions.invalid && entry.predictions.absErrors.length > 0 ? entry.predictions.absErrors.reduce((s, e) => s + e, 0) / entry.predictions.absErrors.length : null;
    const bias = !entry.predictions.invalid && pResolved > 0 ? entry.predictions.signedSum / pResolved : null;
    const predictionsGrade = entry.predictions.invalid ? "insufficient-evidence" : gradePredictionAccuracy(pResolved, mae);

    const recs = entry.recommendations;
    const recommendationLedgerValid = validCount(recs.made) && validCount(recs.accepted) && validCount(recs.completed) && validCount(recs.helped) && recs.helped <= recs.completed && recs.completed <= recs.accepted && recs.accepted <= recs.made;
    const helpRate = recommendationLedgerValid && recs.completed > 0 ? recs.helped / recs.completed : null;
    const recsGrade = recommendationLedgerValid ? gradeRecommendationOutcomes(recs.completed, helpRate) : "insufficient-evidence";

    const tracked = entry.insights.tracked.size;
    const replicationRate = tracked > 0 ? entry.insights.replicated.size / tracked : null;
    const reversalRate = tracked > 0 ? entry.insights.reversed.size / tracked : null;
    const insightsGrade = gradeInsightStability(tracked, replicationRate, reversalRate);

    const exp = entry.experiments;
    const decisive = exp.supported + exp.refuted;
    const experimentLedgerValid = validCount(exp.completed) && validCount(exp.supported) && validCount(exp.refuted) && validCount(exp.inconclusive) && exp.supported + exp.refuted + exp.inconclusive <= exp.completed;
    const supportedShare = experimentLedgerValid && decisive > 0 ? exp.supported / decisive : null;
    const experimentsGrade = experimentLedgerValid ? gradeExperimentYield(decisive, supportedShare) : "insufficient-evidence";

    const grades: CompetenceGrade[] = [];
    if (predictionsGrade !== "insufficient-evidence") grades.push(predictionsGrade);
    if (recsGrade !== "insufficient-evidence") grades.push(recsGrade);
    if (insightsGrade !== "insufficient-evidence") grades.push(insightsGrade);
    if (experimentsGrade !== "insufficient-evidence") grades.push(experimentsGrade);
    const overall = grades.length ? worstGrade(grades) : "insufficient-evidence";

    const allowed = recommendationLedgerValid && (recsGrade === "strong" || recsGrade === "moderate") && predictionsGrade !== "weak" && !entry.predictions.invalid;
    // Wording matters here. This gate records whether Pulse has *earned* the
    // standing to advise about a subsystem; it is deliberately NOT wired into
    // `recommendations()` as a suppression filter, because `allowed` requires
    // >= 5 measured outcomes, and outcomes can only accrue if advice was issued
    // in the first place — enforcing it would deadlock a new user at zero
    // advice forever. Say what is true: advice here is unproven, not withheld.
    const reason = !allowed
      ? !recommendationLedgerValid || entry.predictions.invalid
        ? `Invalid evidence detected for ${name}; Pulse cannot vouch for its own advice here.`
        : recsGrade === "insufficient-evidence"
          ? `Only ${recs.completed} measured outcome(s) — below the floor Pulse requires before it calls advice about ${name} proven.`
          : predictionsGrade === "weak"
            ? `Own ${name} predictions are weak (MAE ${(mae ?? 0).toFixed(2)}) — advice here is unproven until they improve.`
            : `Outcome quality in ${name} is ${recsGrade}.`
      : `Demonstrated outcomes support advising about ${name}.`;

    subsystems.push({
      subsystem: name,
      predictions: { resolved: pResolved, mae: mae === null ? null : Math.round(mae * 1000) / 1000, bias: bias === null ? null : Math.round(bias * 1000) / 1000, grade: predictionsGrade },
      recommendations: { ...recs, helpRate: helpRate === null ? null : Math.round(helpRate * 100) / 100, grade: recsGrade },
      insights: { tracked, replicated: entry.insights.replicated.size, reversalCount: entry.insights.reversed.size, replicationRate: replicationRate === null ? null : Math.round(replicationRate * 100) / 100, reversalRate: reversalRate === null ? null : Math.round(reversalRate * 100) / 100, grade: insightsGrade },
      experiments: { ...exp, grade: experimentsGrade }, overall, canRecommend: { allowed, reason },
    });
  }

  const globalScores = pulse.predictions.scores();
  const funnel = pulse.recommendationFunnel();
  const findings = pulse.findings();
  const replicatedGlobal = findings.filter((f) => f.replicationStatus === "replicated" || f.replicationStatus === "experimentally-supported").length;
  const reversedGlobal = findings.filter((f) => f.replicationStatus === "contradicted").length;
  const results = pulse.experimentResultsList();
  const totals = {
    predictionsIssued: allPredictions.length, predictionsResolved: globalScores.n, predictionMae: globalScores.mae, calibrationScore: pulse.calibration.score(),
    recommendationsMade: funnel.recommended, recommendationsAccepted: funnel.accepted, recommendationsCompleted: funnel.measured, recommendationsHelped: funnel.helped,
    insightReplicationRate: findings.length ? Math.round((replicatedGlobal / findings.length) * 100) / 100 : null,
    insightReversalRate: findings.length ? Math.round((reversedGlobal / findings.length) * 100) / 100 : null,
    experimentsCompleted: results.length, experimentsSupported: results.filter((r) => r.verdict === "supported").length,
    experimentsRefuted: results.filter((r) => r.verdict === "refuted").length, experimentsInconclusive: results.filter((r) => r.verdict === "inconclusive").length,
  };

  const graded = subsystems.filter((s) => s.overall !== "insufficient-evidence");
  const weakest = [...graded].sort((a, b) => GRADE_RANK[a.overall] - GRADE_RANK[b.overall])[0];
  const reading = graded.length === 0 ? "No subsystem has enough measured outcomes to grade yet." : weakest ? `Weakest subsystem: ${weakest.subsystem} (${weakest.overall}). ${weakest.canRecommend.allowed ? "" : "Pulse treats advice there as unproven until the numbers improve."}` : "All subsystems are grading strong.";
  return { generatedAt, totals, subsystems, reading };
}
