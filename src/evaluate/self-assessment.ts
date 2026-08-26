/**
 * Pulse's self-evaluation: what the engine can honestly say about its own
 * performance, per subsystem.
 *
 * The deterministic engine is distinctive; an engine that also KNOWS where
 * it is weak is trustworthy. This module aggregates four existing ledgers â€”
 * prediction outcomes, recommendation value funnel, insight replication /
 * reversals, and experiment verdicts â€” into per-subsystem report cards with
 * conservative grades and explicit gates:
 *
 *   "Sleep predictions are currently weak, so Pulse will not make sleep
 *    recommendations until its own numbers improve."
 *
 * Grading rubrics are documented heuristics with minimum-sample floors;
 * below the floor the grade is 'insufficient-evidence' rather than a number
 * wearing a costume.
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

// --- rubrics (documented so they can be argued with) ----------------------------

export function gradePredictionAccuracy(resolved: number, mae: number | null): CompetenceGrade {
  if (resolved < 8 || mae === null) return "insufficient-evidence";
  if (mae <= 0.08) return "strong";
  if (mae <= 0.15) return "moderate";
  return "weak";
}

export function gradeRecommendationOutcomes(measured: number, helpRate: number | null): CompetenceGrade {
  if (measured < 5 || helpRate === null) return "insufficient-evidence";
  if (helpRate >= 0.6) return "strong";
  if (helpRate >= 0.4) return "moderate";
  return "weak";
}

export function gradeInsightStability(tracked: number, replicationRate: number | null, reversalRate: number | null): CompetenceGrade {
  if (tracked < 5 || replicationRate === null) return "insufficient-evidence";
  if ((reversalRate ?? 0) > 0.2) return "weak";
  if (replicationRate >= 0.5) return "strong";
  if (replicationRate >= 0.25) return "moderate";
  return "weak";
}

export function gradeExperimentYield(decisive: number, supportedShare: number | null): CompetenceGrade {
  if (decisive < 3 || supportedShare === null) return "insufficient-evidence";
  if (supportedShare >= 0.5) return "strong";
  if (supportedShare > 0) return "moderate";
  return "weak";
}

// --- aggregation -----------------------------------------------------------------

interface SubsystemAccumulator {
  predictions: { resolved: number; absErrors: number[]; signedSum: number };
  recommendations: { made: number; accepted: number; completed: number; helped: number };
  insights: { tracked: Set<string>; replicated: Set<string>; reversed: Set<string> };
  experiments: { completed: number; supported: number; refuted: number; inconclusive: number };
}

function emptyAccumulator(): SubsystemAccumulator {
  return {
    predictions: { resolved: 0, absErrors: [], signedSum: 0 },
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
  /** The gate: may Pulse recommend in this subsystem today? */
  canRecommend: { allowed: boolean; reason: string };
}

export interface SelfAssessment {
  generatedAt: string;
  totals: {
    predictionsIssued: number;
    predictionsResolved: number;
    predictionMae: number | null;
    calibrationScore: number | null;
    recommendationsMade: number;
    recommendationsAccepted: number;
    recommendationsCompleted: number;
    recommendationsHelped: number;
    insightReplicationRate: number | null;
    insightReversalRate: number | null;
    experimentsCompleted: number;
    experimentsSupported: number;
    experimentsRefuted: number;
    experimentsInconclusive: number;
  };
  subsystems: SubsystemReport[];
  /** Sorted weakest-first by overall grade â€” the honest headline. */
  reading: string;
}

function worstGrade(grades: CompetenceGrade[]): CompetenceGrade {
  let worst: CompetenceGrade = "strong";
  for (const g of grades) if (GRADE_RANK[g] < GRADE_RANK[worst]) worst = g;
  return worst;
}

/**
 * Builds the self-assessment from live ledgers. Everything comes through
 * Pulse's public surface, so this is exactly what the UI would show.
 */
export function selfAssess(pulse: Pulse): SelfAssessment {
  const generatedAt = new Date().toISOString();
  const acc = new Map<string, SubsystemAccumulator>();
  const sub = (metricId: string): SubsystemAccumulator => {
    const name = classifyMetric(metricId);
    let entry = acc.get(name);
    if (!entry) {
      entry = emptyAccumulator();
      acc.set(name, entry);
    }
    return entry;
  };

  // Predictions.
  const allPredictions = pulse.predictions.list();
  const issuedBySubsystem = new Map<string, number>();
  for (const record of allPredictions as PredictionRecord[]) {
    const name = classifyMetric(record.targetMetricId);
    issuedBySubsystem.set(name, (issuedBySubsystem.get(name) ?? 0) + 1);
    if (!record.outcome) continue;
    const entry = sub(record.targetMetricId);
    const error = record.outcome.observedValue - record.predictedValue;
    entry.predictions.resolved += 1;
    entry.predictions.absErrors.push(Math.abs(error));
    entry.predictions.signedSum += error;
  }

  // Recommendations (value ledger).
  for (const value of pulse.value.list()) {
    const ids = value.provenance.metricIds?.length ? value.provenance.metricIds : ["general"];
    const name = classifyMetric(ids[0]!);
    const entry = sub(name);
    entry.recommendations.made += 1;
    if (value.stage !== undefined && ["accepted", "followed", "measured"].includes(String(value.stage))) {
      entry.recommendations.accepted += 1;
    }
    if (String(value.stage) === "measured") entry.recommendations.completed += 1;
    if (value.outcome === "helped") entry.recommendations.helped += 1;
  }

  // Insights + reversals via findings and contradiction ledger.
  const contradictedPairs = new Set(
    pulse.contradictions.list().map((r) => `${r.outcomeMetricId}|${r.exposureMetricId ?? ""}`),
  );
  for (const finding of pulse.findings()) {
    const name = classifyMetric(finding.metricIds[0] ?? "general");
    const entry = sub(name);
    entry.insights.tracked.add(finding.id);
    const status = finding.replicationStatus ?? "new";
    if (status === "replicated" || status === "experimentally-supported") entry.insights.replicated.add(finding.id);
    if (status === "contradicted" || contradictedPairs.has(`${finding.metricIds[0]}|${finding.metricIds[1] ?? ""}`)) {
      entry.insights.reversed.add(finding.id);
    }
  }

  // Experiments.
  for (const result of pulse.experimentResultsList()) {
    const name = classifyMetric(result.targetMetricId ?? result.experimentId);
    const entry = sub(name);
    entry.experiments.completed += 1;
    if (result.verdict === "supported") entry.experiments.supported += 1;
    else if (result.verdict === "refuted") entry.experiments.refuted += 1;
    else if (result.verdict === "inconclusive") entry.experiments.inconclusive += 1;
  }

  // --- assemble reports -----------------------------------------------------
  const subsystems: SubsystemReport[] = [];
  for (const [name, entry] of [...acc.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const pResolved = entry.predictions.resolved;
    const mae =
      entry.predictions.absErrors.length > 0
        ? entry.predictions.absErrors.reduce((s, e) => s + e, 0) / entry.predictions.absErrors.length
        : null;
    const bias = entry.predictions.resolved > 0 ? entry.predictions.signedSum / entry.predictions.resolved : null;
    const predictionsGrade = gradePredictionAccuracy(pResolved, mae);

    const recs = entry.recommendations;
    const helpRate = recs.completed > 0 ? recs.helped / recs.completed : null;
    const recsGrade = gradeRecommendationOutcomes(recs.completed, helpRate);

    const tracked = entry.insights.tracked.size;
    const replicationRate = tracked > 0 ? entry.insights.replicated.size / tracked : null;
    const reversalRate = tracked > 0 ? entry.insights.reversed.size / tracked : null;
    const insightsGrade = gradeInsightStability(tracked, replicationRate, reversalRate);

    const exp = entry.experiments;
    const decisive = exp.supported + exp.refuted;
    const supportedShare = decisive > 0 ? exp.supported / decisive : null;
    const experimentsGrade = gradeExperimentYield(decisive, supportedShare);

    const grades: CompetenceGrade[] = [];
    if (predictionsGrade !== "insufficient-evidence") grades.push(predictionsGrade);
    if (recsGrade !== "insufficient-evidence") grades.push(recsGrade);
    if (insightsGrade !== "insufficient-evidence") grades.push(insightsGrade);
    if (experimentsGrade !== "insufficient-evidence") grades.push(experimentsGrade);
    const overall: CompetenceGrade = grades.length ? worstGrade(grades) : "insufficient-evidence";

    // Recommendation gate: only speak where measured outcomes earned it, and
    // never where our own predictions in this subsystem are demonstrably weak.
    const allowed =
      (recsGrade === "strong" || recsGrade === "moderate") && predictionsGrade !== "weak";
    const reason = !allowed
      ? recsGrade === "insufficient-evidence"
        ? `Only ${recs.completed} measured outcome(s) â€” below the evidence floor for recommending about ${name}.`
        : predictionsGrade === "weak"
          ? `Own ${name} predictions are weak (MAE ${(mae ?? 0).toFixed(2)}) â€” holding recommendations until they improve.`
          : `Outcome quality in ${name} is ${recsGrade}.`
      : `Demonstrated outcomes support advising about ${name}.`;

    subsystems.push({
      subsystem: name,
      predictions: {
        resolved: pResolved,
        mae: mae === null ? null : Math.round(mae * 1000) / 1000,
        bias: bias === null ? null : Math.round(bias * 1000) / 1000,
        grade: predictionsGrade,
      },
      recommendations: {
        made: recs.made,
        accepted: recs.accepted,
        completed: recs.completed,
        helped: recs.helped,
        helpRate: helpRate === null ? null : Math.round(helpRate * 100) / 100,
        grade: recsGrade,
      },
      insights: {
        tracked,
        replicated: entry.insights.replicated.size,
        reversalCount: entry.insights.reversed.size,
        replicationRate: replicationRate === null ? null : Math.round(replicationRate * 100) / 100,
        reversalRate: reversalRate === null ? null : Math.round(reversalRate * 100) / 100,
        grade: insightsGrade,
      },
      experiments: { ...exp, grade: experimentsGrade },
      overall,
      canRecommend: { allowed, reason },
    });
  }

  // Global totals.
  const globalScores = pulse.predictions.scores();
  const funnel = pulse.recommendationFunnel();
  const findings = pulse.findings();
  const replicatedGlobal = findings.filter(
    (f) => f.replicationStatus === "replicated" || f.replicationStatus === "experimentally-supported",
  ).length;
  const reversedGlobal = findings.filter((f) => f.replicationStatus === "contradicted").length;

  const totals = {
    predictionsIssued: allPredictions.length,
    predictionsResolved: globalScores.n,
    predictionMae: globalScores.mae,
    calibrationScore: pulse.calibration.score(),
    recommendationsMade: funnel.recommended,
    recommendationsAccepted: funnel.accepted,
    recommendationsCompleted: funnel.measured,
    recommendationsHelped: funnel.helped,
    insightReplicationRate: findings.length ? Math.round((replicatedGlobal / findings.length) * 100) / 100 : null,
    insightReversalRate: findings.length ? Math.round((reversedGlobal / findings.length) * 100) / 100 : null,
    experimentsCompleted: pulse.experimentResultsList().length,
    experimentsSupported: pulse.experimentResultsList().filter((r) => r.verdict === "supported").length,
    experimentsRefuted: pulse.experimentResultsList().filter((r) => r.verdict === "refuted").length,
    experimentsInconclusive: pulse.experimentResultsList().filter((r) => r.verdict === "inconclusive").length,
  };

  // Headline: name the weakest subsystem that has any graded signal.
  const graded = subsystems.filter((s) => s.overall !== "insufficient-evidence");
  const weakest = [...graded].sort(
    (a, b) => GRADE_RANK[a.overall] - GRADE_RANK[b.overall],
  )[0];
  const reading =
    graded.length === 0
      ? "No subsystem has enough measured outcomes to grade yet."
      : weakest
        ? `Weakest subsystem: ${weakest.subsystem} (${weakest.overall}). ${weakest.canRecommend.allowed ? "" : "Recommendations there are held back until the numbers improve."}`
        : "All subsystems are grading strong.";

  return { generatedAt, totals, subsystems, reading };
}



