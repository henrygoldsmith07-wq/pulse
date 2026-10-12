/**
 * Recommendation ranking.
 *
 *   score = expected benefit x evidence confidence x relevance / effort
 *
 * Each factor is normalised to 0..1 (effort in hours, floored so the division
 * cannot explode) and every one of them is reported alongside the score, so a
 * ranking can always be argued with.
 *
 * The single most important rule here is the direction check: a metric
 * declared `lower-better` can only produce a recommendation that lowers it.
 * Without that, an engine that maximises effect size will cheerfully suggest
 * increasing your stress because the effect was large.
 */

import { hash128 } from "../events/hash.js";
import { clamp } from "../statistics/descriptive.js";
import { confidenceWeight } from "../statistics/confidence.js";
import type { ConfidenceLevel, EvidenceClass } from "../statistics/confidence.js";
import type { MetricRegistry } from "../metrics/registry.js";
import type { EvidenceRef, Finding, NextActionKind } from "../discovery/finding.js";
import type { ExperimentResult } from "../experiments/analysis.js";
import { actionIsPermitted, downgradeAction, evidenceRung, type EvidenceRung } from "./ladder.js";
import type { FeedbackStore } from "./feedback.js";
import type { RecommendationValueTracker, LearningPolicy } from "./value.js";
import { daysBetween } from "../events/time.js";

export type RecommendationSource = "finding" | "experiment" | "data-quality";

export type RecommendationCausalStatus = "experimental" | "association" | "hypothesis" | "observation";

export interface RecommendationConfidence {
  level: ConfidenceLevel;
  score: number;
}

export interface RecommendationFactors {
  /** 0..1 — how much better things could plausibly get. */
  expectedBenefit: number;
  /** 0..1 — how much the evidence can be trusted. */
  evidenceConfidence: number;
  /** 0..1 — how much this matters to the user right now. */
  relevance: number;
  /** Hours. Floored at 0.25 so trivial actions do not dominate. */
  effortHours: number;
}

export interface Recommendation {
  id: string;
  createdAt: string;
  title: string;
  /** The full, specific, evidence-carrying sentence the user reads. */
  statement: string;
  rationale: string;
  sourceKind: RecommendationSource;
  sourceId: string;
  metricIds: string[];
  factors: RecommendationFactors;
  score: number;
  evidence: EvidenceRef[];
  caveats: string[];
  /** What to actually do, phrased as an instruction. */
  nextStep: string;
  /** Explicit provenance retained when the recommendation is filed. */
  evidenceClass: EvidenceClass;
  confidence: RecommendationConfidence;
  causalStatus: RecommendationCausalStatus;
  /**
   * Where this sits on the evidence ladder; see ./ladder.ts.
   *
   * Optional because it is derived from fields that were already present, and
   * making it required would have invalidated every hand-built Recommendation
   * in the suite for no gain. Consumers that need it should call
   * `evidenceRung()` rather than assume it is present.
   */
  rung?: EvidenceRung;
}

export interface RankOptions {
  registry: MetricRegistry;
  now?: () => number;
  feedback?: FeedbackStore;
  /** Prior recommendation outcomes used for conservative adaptation. */
  value?: RecommendationValueTracker;
  /** Today's date, for recency scoring. */
  today?: string;
  limit?: number;
}

export function scoreOf(factors: RecommendationFactors): number {
  const effort = Math.max(0.25, factors.effortHours);
  return (factors.expectedBenefit * factors.evidenceConfidence * factors.relevance) / effort;
}

export function rankRecommendations(
  findings: readonly Finding[],
  experiments: readonly ExperimentResult[],
  options: RankOptions,
): Recommendation[] {
  const now = options.now ?? Date.now;
  const today = options.today ?? new Date(now()).toISOString().slice(0, 10);
  const recommendations: Recommendation[] = [];

  for (const finding of findings) {
    const recommendation = fromFinding(finding, options, today, now());
    if (recommendation) recommendations.push(recommendation);
  }
  for (const experiment of experiments) {
    const recommendation = fromExperiment(experiment, now());
    if (recommendation) recommendations.push(recommendation);
  }

  const ranked = recommendations
    .filter(
      (recommendation) =>
        !options.value?.isSuppressed(recommendation.id) && !options.value?.isDeferred(recommendation.id, today),
    )
    .map((recommendation) => applyOutcomeLearning({ ...recommendation, score: scoreOf(recommendation.factors) }, options.value))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));

  return options.limit ? ranked.slice(0, options.limit) : ranked;
}

function fromFinding(
  finding: Finding,
  options: RankOptions,
  today: string,
  nowMs: number,
): Recommendation | null {
  // A claim seen pointing both ways is withdrawn: recommending an action on
  // it would be acting on conflicted evidence.
  if (finding.replicationStatus === "contradicted") return null;

  const proposed = finding.nextAction;
  if (!proposed || proposed.kind === "observe") return null;

  const outcome = options.registry.get(finding.metricIds[0] ?? "");
  if (!outcome) return null;

  // Direction gate. A neutral metric has no "better", so it cannot ground a
  // recommendation to change behaviour — only to investigate.
  const effectSign = Math.sign(finding.effect.value);
  if (outcome.direction === "neutral" && proposed.kind === "adjust-behaviour") return null;
  const improves =
    outcome.direction === "higher-better" ? effectSign > 0 : outcome.direction === "lower-better" ? effectSign < 0 : true;
  if (!improves && proposed.kind !== "collect-more-data") return null;

  // Every safety gate above has now run against the action the producer
  // proposed. Only what survives that is eligible for demotion.
  //
  // The order matters, and was briefly wrong. The direction gate is a safety
  // check: this effect moves the metric the wrong way, so anything built on
  // it would be harmful. Demoting first turned a rejected "adjust-behaviour"
  // into "collect-more-data", which that gate explicitly lets through, and a
  // recommendation that should never have existed quietly came back.
  //
  // A finding carries whatever nextAction its producer chose, and that choice
  // was made without reference to how the evidence was produced. A
  // correlation can arrive carrying an imperative to change behaviour, which
  // is exactly the escalation this product exists to refuse: the ranker scores
  // it highly and Today presents it as the one action to take. So the action
  // is checked against the evidence class and replication status backing it,
  // and demoted to the strongest thing that IS supported rather than dropped.
  // The finding is still worth reporting; it just cannot ask for more than it
  // has earned.
  const permitted = actionIsPermitted(finding.evidenceClass, finding.replicationStatus, proposed.kind);
  const action = permitted
    ? proposed
    : { ...proposed, kind: downgradeAction(finding.evidenceClass, finding.replicationStatus) };
  // Demoting to "observe" leaves nothing worth recommending. That is an honest
  // outcome rather than a lost one: the finding stays in the evidence views.
  if (action.kind === "observe") return null;

  const expectedBenefit = clamp(Math.abs(finding.effect.value) / 0.8, 0, 1);
  const evidenceConfidence = confidenceWeight(finding.confidence.level);
  const relevance = relevanceOf(finding, options, today);
  if (relevance <= 0) return null; // The user dismissed this topic.

  const factors: RecommendationFactors = {
    expectedBenefit,
    evidenceConfidence,
    relevance,
    effortHours: Math.max(0.25, action.effortHours),
  };

  const id = `rec-${hash128(`${finding.id}:${action.kind}`).slice(0, 16)}`;

  const caveats = [
    finding.causalityNote,
    ...finding.confidence.limitations,
    ...finding.confounders.filter((c) => c.status === "uncontrolled").map((c) => `Not controlled: ${c.name.toLowerCase()} — ${c.detail}`),
  ].filter(Boolean);

  return {
    id,
    createdAt: new Date(nowMs).toISOString(),
    title: action.summary,
    statement: `${finding.statement} ${action.summary}.`,
    rationale: action.rationale,
    sourceKind: "finding",
    sourceId: finding.id,
    metricIds: finding.metricIds,
    factors,
    score: scoreOf(factors),
    evidence: finding.evidence,
    caveats,
    nextStep: nextStepFor(finding, action.kind),
    evidenceClass: finding.evidenceClass,
    confidence: { level: finding.confidence.level, score: finding.confidence.score },
    causalStatus: causalStatusFor(finding.evidenceClass),
    // Which rung of the evidence ladder this sits on. Carried so the UI can
    // explain why an action was demoted without re-deriving it from the finding.
    rung: evidenceRung(finding.evidenceClass, finding.replicationStatus),
  };
}

function fromExperiment(experiment: ExperimentResult, nowMs: number): Recommendation | null {
  const now = new Date(nowMs).toISOString();
  const metricIds = experiment.targetMetricId ? [experiment.targetMetricId] : [];

  if (experiment.verdict === "supported") {
    const factors: RecommendationFactors = {
      expectedBenefit: clamp(Math.abs(experiment.observedEffect) / 0.8, 0, 1),
      evidenceConfidence: confidenceWeight(experiment.confidence.level),
      relevance: 1,
      // Adopting something you already proved works is the cheapest action there is.
      effortHours: 0.5,
    };
    return {
      id: `rec-${hash128(`${experiment.experimentId}:adopt`).slice(0, 16)}`,
      createdAt: now,
      title: "Adopt the condition that won your experiment",
      statement: `${experiment.summary} Make it your default.`,
      rationale: "You tested this yourself under controlled conditions, which is the strongest evidence Pulse can offer.",
      sourceKind: "experiment",
      sourceId: experiment.experimentId,
      metricIds,
      factors,
      score: scoreOf(factors),
      evidence: [
        {
          kind: "experiment",
          description: `${experiment.adherence.conditionASessions} vs ${experiment.adherence.conditionBSessions} sessions across the run`,
          metricIds,
          sources: [],
          eventCount: experiment.adherence.conditionASessions + experiment.adherence.conditionBSessions,
          dateRange: null,
        },
      ],
      caveats: [experiment.causalityNote, ...experiment.confidence.limitations],
      nextStep: "Keep the winning condition and re-check in a month in case the effect fades.",
      evidenceClass: "experiment",
      confidence: { level: experiment.confidence.level, score: experiment.confidence.score },
      causalStatus: "experimental",
    };
  }

  if (experiment.verdict === "inconclusive" && experiment.achievedPower < 0.6) {
    const factors: RecommendationFactors = {
      expectedBenefit: 0.4,
      evidenceConfidence: 0.5,
      relevance: 0.8,
      effortHours: 2,
    };
    return {
      id: `rec-${hash128(`${experiment.experimentId}:extend`).slice(0, 16)}`,
      createdAt: now,
      title: "Extend the experiment rather than abandoning it",
      statement: `${experiment.summary} It stopped short of the sample it needed, so the result is not evidence of no effect.`,
      rationale: `The run reached only ${Math.round(experiment.achievedPower * 100)}% power, so a real effect of the predicted size would probably have been missed.`,
      sourceKind: "experiment",
      sourceId: experiment.experimentId,
      metricIds,
      factors,
      score: scoreOf(factors),
      evidence: [],
      caveats: ["Extending a run mid-flight risks stopping when the numbers look good — decide the new end date now, not later."],
      nextStep: "Set a new end date up front and run to it regardless of what the interim numbers show.",
      evidenceClass: "experiment",
      confidence: { level: experiment.confidence.level, score: experiment.confidence.score },
      causalStatus: "experimental",
    };
  }

  return null;
}

function causalStatusFor(evidenceClass: EvidenceClass): RecommendationCausalStatus {
  switch (evidenceClass) {
    case "experiment":
      return "experimental";
    case "correlation":
      return "association";
    case "hypothesis":
      return "hypothesis";
    default:
      return "observation";
  }
}

function applyOutcomeLearning(
  recommendation: Recommendation,
  value: RecommendationValueTracker | undefined,
): Recommendation {
  if (!value) return recommendation;
  const learning = value.learningFor(recommendation.id, recommendation.metricIds);
  if (!learning) return recommendation;

  const factors: RecommendationFactors = {
    ...recommendation.factors,
    // Preference feedback and observed feasibility both affect whether an
    // action is worth surfacing now; neither changes the underlying statistic.
    relevance: clamp(
      recommendation.factors.relevance *
        learning.relevanceMultiplier *
        learning.feasibilityMultiplier,
      0,
      1,
    ),
    // Evidence learning stays in the evidence factor. Observational follow-up
    // adjusts hypothesis weight; controlled experiment follow-up adjusts action
    // confidence. User feedback never enters this factor.
    evidenceConfidence: clamp(
      recommendation.factors.evidenceConfidence *
        learning.hypothesisEvidenceMultiplier *
        learning.actionConfidenceMultiplier,
      0,
      1,
    ),
  };
  const caveats = learning.contradictory
    ? [...recommendation.caveats, "Earlier outcome reports were mixed, so Pulse has reduced confidence in this action."]
    : recommendation.caveats;
  // `channelsUsed` records which evidence channels moved this score, and was
  // previously computed and dropped on the floor. Without it the only visible
  // explanation for a changed ranking is the binary `contradictory` caveat, so
  // a user whose own feedback or follow-up measurements adapted the list could
  // not see what the adaptation had learned from. The honest reading is the
  // same one the LearningPolicy doc gives: each channel tunes a different
  // thing, and none of them is a cause.
  const learningNote = learningChannelsNote(learning.channelsUsed);
  return {
    ...recommendation,
    factors,
    caveats: learningNote ? [...caveats, learningNote] : caveats,
    score: scoreOf(factors),
  };
}

/**
 * One sentence naming what adapted this recommendation's ranking, or null when
 * no channel moved it. Written per channel rather than as a generic "Pulse
 * learned from your history", because the whole point is that the channels are
 * different in kind: your rating of a suggestion, whether you followed it, what
 * you measured afterwards, and what a controlled experiment found are not the
 * same evidence, and collapsing them would be the exact conflation
 * `RecommendationValueTracker` exists to prevent.
 */
function learningChannelsNote(channels: LearningPolicy["channelsUsed"]): string | null {
  if (channels.length === 0) return null;
  const parts: string[] = [];
  if (channels.includes("feedback")) {
    parts.push("how you have rated suggestions like this");
  }
  if (channels.includes("adherence")) {
    parts.push("whether you followed through on it");
  }
  if (channels.includes("observational-outcome")) {
    parts.push("what you measured after trying it");
  }
  if (channels.includes("experiment")) {
    parts.push("a controlled experiment you ran");
  }
  const list =
    parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`;
  return `Pulse re-ordered this suggestion from ${list}. Those signals tune how useful and feasible it looks; they are not evidence that it works.`;
}

/**
 * Relevance blends recency of the evidence with user feedback. Dismissing a
 * topic zeroes it out rather than merely demoting it — a suggestion someone
 * has actively rejected should disappear, not creep back next week.
 */
function relevanceOf(finding: Finding, options: RankOptions, today: string): number {
  const dateRange = finding.evidence[0]?.dateRange;
  let recency = 0.7;
  if (dateRange) {
    const age = Math.max(0, daysBetween(dateRange.to, today));
    recency = clamp(2 ** (-age / 45), 0.15, 1);
  }

  const feedback = options.feedback;
  if (!feedback) return recency;
  if (feedback.isDismissed(finding.id)) return 0;
  for (const metricId of finding.metricIds) {
    if (feedback.isTopicMuted(metricId)) return 0;
  }
  return clamp(recency * feedback.relevanceMultiplier(finding.metricIds), 0, 1);
}

/**
 * The instruction the user actually reads.
 *
 * Takes the *permitted* action kind rather than the finding's own, because the
 * two can differ: a finding whose proposed next step outran its evidence has
 * already been demoted by the time it gets here, and its instruction has to
 * match what it was actually allowed to ask for. Falling back to the summary
 * would reintroduce exactly the imperative the ladder removed.
 */
function nextStepFor(finding: Finding, permittedKind: NextActionKind): string {
  const summary = finding.nextAction?.summary;
  switch (permittedKind) {
    case "run-experiment":
      return "Open the experiment designer — Pulse will propose conditions, a target sample and an end date.";
    case "collect-more-data":
      return "Keep logging as normal; Pulse will re-check once there are enough sessions.";
    case "adjust-behaviour":
      return summary ?? "No action recommended yet.";
    default:
      return "No action needed.";
  }
}
