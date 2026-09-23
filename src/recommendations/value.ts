/**
 * Recommendation value and outcome ledger â€” V2.
 *
 * Three distinct evidence channels, never conflated:
 *
 * 1. USER FEEDBACK     subjective: useful / not useful / preference
 * 2. ADHERENCE         did the user actually follow the intervention?
 * 3. MEASURED OUTCOME  did the preregistered target metric change in the
 *                      evaluation window?
 *
 * Only channel 3 can strengthen a causal claim. Channels 1 and 2 tune
 * relevance and feasibility without touching the evidence grade.
 *
 * Provenance is explicit: a recommendation preserves immutable references
 * to the finding IDs, metric IDs, experiment ID and engine version that
 * produced it. The legacy `discoveryIds` field (which actually contained
 * metric IDs) is migrated to `provenance.metricIds` on load.
 */

import type { SourceId } from "../events/schema.js";
import type { Recommendation } from "./rank.js";
import type { MetricRegistry } from "../metrics/registry.js";
import type { ExperimentResult } from "../experiments/analysis.js";

export type RecommendationStage = "recommended" | "accepted" | "followed" | "measured";

export type RecommendationResponse =
  | "try-this"
  | "already-doing-this"
  | "not-today"
  | "not-useful"
  | "dont-suggest-again";

// --- provenance ---------------------------------------------------------------

/** Immutable references preserved at issue time. */
export interface RecommendationProvenance {
  /** Finding IDs whose evidence supported this recommendation. */
  findingIds: string[];
  /** Metric IDs the recommendation targets (what `discoveryIds` actually held). */
  metricIds: string[];
  /** Experiment ID if this recommendation arose from or led to an experiment. */
  experimentId: string | null;
  /** Evidence reference IDs for drill-down. */
  evidenceIds: string[];
  /** Engine version at issue time, so old recommendations can be traced to the code that made them. */
  engineVersion: string;
}

// --- expected outcome target ----------------------------------------------------

/** Structured pre-registered evaluation target, frozen at issue time. */
export interface ExpectedOutcomeTarget {
  targetMetricId: string;
  direction: "increase" | "decrease";
  /** Evaluation window in days after acceptance. */
  evaluationWindowDays: number;
  /** Minimum meaningful effect (in the metric's own scale). Null when not justifiable. */
  minimumMeaningfulEffect: number | null;
  /** Baseline window in days before acceptance. */
  baselineWindowDays: number;
  /** Optional expected range [low, high] when the evidence supports a quantitative prediction. */
  expectedRange?: [number, number] | null;
  /** Frozen at issue time; never modified. */
  issuedAt: string;
  /** True when the evidence justified a quantitative prediction. False = preference suggestion only. */
  evaluable: boolean;
}

// --- outcome channels ------------------------------------------------------------

/** Channel 1: user-reported subjective feedback. Tunes relevance only. */
export interface UserFeedbackRecord {
  response: RecommendationResponse;
  at: string;
  note: string | null;
}

/** Channel 2: adherence â€” did the user actually perform the intervention? */
export interface AdherenceRecord {
  followed: boolean;
  at: string;
  detail: string | null;
}

/** Channel 3: measured outcome against the preregistered target. */
export interface MeasuredOutcomeRecord {
  at: string;
  /** Observed value of the target metric during the evaluation window. */
  observedValue: number | null;
  /** Baseline value before the intervention (for comparison). */
  baselineValue: number | null;
  /** Change from baseline in the metric's own scale. */
  delta: number | null;
  /** True when the delta meets or exceeds the minimum meaningful effect (if one was set). */
  meetsThreshold: boolean | null;
  /** Evaluation window used. */
  window: { from: string; to: string } | null;
  note: string | null;
  // --- provenance (V2) ---
  /** The metric that was measured. */
  targetMetricId: string | null;
  /** Metric definition version at evaluation time. */
  metricDefinitionVersion: string | null;
  /** Number of observations in the baseline window. */
  baselineN: number | null;
  /** Number of observations in the outcome window. */
  outcomeN: number | null;
  /** Data-quality score during the outcome window (0..1). */
  dataQuality: number | null;
  /** Which evaluator computed this result. */
  evaluationVersion: string;
}

/** Later evidence attached to a recommendation (e.g. new experiment result). */
export interface RecommendationEvidenceUpdate {
  recordedAt: string;
  description: string;
  metricIds: string[];
  sources: SourceId[];
  eventCount: number;
  dateRange: { from: string; to: string } | null;
}

/** A snapshot of the actual ExperimentResult — not just an ID reference. */
export interface ExperimentEvidenceSnapshot {
  experimentId: string;
  verdict: "supported" | "refuted" | "inconclusive" | "invalid";
  observedEffect: number;
  confidenceScore: number;
  adherenceScore: number | null;
  analysisMethod: string;
  designType: string;
  recordedAt: string;
}

// --- main record -----------------------------------------------------------------

export interface RecommendationValue {
  recommendationId: string;
  recommendation: Recommendation | null;

  // --- provenance (V2) ---
  provenance: RecommendationProvenance;

  // --- pre-registered expected outcome (V2) ---
  expectedOutcomeTarget: ExpectedOutcomeTarget | null;

  // --- confidence at issue time ---
  confidenceAtIssue: { level: string; score: number } | null;
  issuedAt: string;

  // --- lifecycle stage ---
  stage: RecommendationStage;
  recommendedAt: string;
  acceptedAt: string | null;
  followedAt: string | null;
  measuredAt: string | null;
  respondedAt: string | null;

  // --- three separate outcome channels ---
  /** Channel 1: subjective feedback history. Tunes relevance only. */
  responseHistory: UserFeedbackRecord[];
  latestResponse: RecommendationResponse | null;

  /** Channel 2: adherence records. Informs feasibility. */
  adherenceHistory: AdherenceRecord[];
  adherenceScore: number | null;

  /** Channel 3: measured outcomes against the preregistered target. */
  outcomeHistory: MeasuredOutcomeRecord[];

  /** Later evidence updates (e.g. experiment result arrives). */
  laterEvidence: RecommendationEvidenceUpdate[];

  /** Snapshot of the actual ExperimentResult — not just an ID reference. */
  experimentEvidence: ExperimentEvidenceSnapshot | null;

  /** Legacy compatibility: overall direction for quick display. Derived from channel 3. */
  outcome: "helped" | "did-not-help" | null;
  /** Legacy compatibility: evaluation window. */
  evaluationWindow: { from: string; to: string } | null;
  /** Legacy compatibility: adherence score. */
  adherence: number | null;
  observedOutcome: string | null;
  outcomeUncertainty: string | null;
  evidenceDelta: "strengthened" | "weakened" | "unchanged" | null;
  /** Schema version for migration support. */
  schemaVersion: 1 | 2;
}

export interface RecommendationValueSnapshot {
  version: 2;
  values: RecommendationValue[];
}

export interface RecommendationValueAdapter {
  load(): Promise<RecommendationValueSnapshot | null>;
  save(snapshot: RecommendationValueSnapshot): Promise<void>;
}

// --- learning policy ----------------------------------------------------------------

/**
 * Evidence-class-specific learning signals.
 *
 * Each channel updates exactly one thing:
 *   preference feedback â†’ suggestion relevance (UX tuning)
 *   adherence           â†’ feasibility/practicality score
 *   observational       â†’ hypothesis evidence strength (never causal)
 *   experiment          â†’ intervention efficacy confidence
 *   replicated          â†’ stronger action confidence
 */
export interface LearningPolicy {
  /** From user feedback: multiplier on future relevance ranking. */
  relevanceMultiplier: number;
  /** From adherence: how feasible this recommendation is in practice. */
  feasibilityMultiplier: number;
  /** From observational outcomes: adjustment to hypothesis evidence weight. */
  hypothesisEvidenceMultiplier: number;
  /** From controlled experiments: adjustment to action confidence. */
  actionConfidenceMultiplier: number;
  contradictory: boolean;
  /** Which evidence channels contributed to this learning signal. */
  channelsUsed: ("feedback" | "adherence" | "observational-outcome" | "experiment")[];
}

const SNAPSHOT_VERSION = 2 as const;
const STAGE_ORDER: Record<RecommendationStage, number> = {
  recommended: 0,
  accepted: 1,
  followed: 2,
  measured: 3,
};

const RESPONSE_WEIGHT: Record<RecommendationResponse, number> = {
  "try-this": 0.04,
  "already-doing-this": 0.06,
  "not-today": 0,
  "not-useful": -0.18,
  "dont-suggest-again": -0.25,
};

export class RecommendationValueTracker {
  private values = new Map<string, RecommendationValue>();
  private changeRevision = 0;
  private loaded = false;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly adapter: RecommendationValueAdapter | null = null,
    /** Registry for validating target metric IDs and deriving direction. */
    private readonly registry: MetricRegistry | null = null,
  ) {}

  async load(): Promise<void> {
    if (this.loaded || !this.adapter) {
      this.loaded = true;
      return;
    }
    const snapshot = await this.adapter.load();
    if (snapshot && Array.isArray(snapshot.values)) {
      // Migration: v1 snapshots lack provenance/expectedOutcomeTarget/schemaVersion.
      this.values = new Map(snapshot.values.map((value) => [value.recommendationId, migrateToV2(value)]));
    }
    this.loaded = true;
  }

  async persist(): Promise<void> {
    if (this.adapter) await this.adapter.save(this.toSnapshot());
  }

  get revision(): number {
    return this.changeRevision;
  }

  /**
   * Registers a recommendation with full provenance.
   * `findingIds` are the actual finding IDs (not metric IDs).
   * `expectedOutcome` freezes a structured pre-registered evaluation target.
   */
  recommended(
    id: string,
    recommendation?: Recommendation,
    options: {
      findingIds?: string[];
      experimentId?: string | null;
      engineVersion?: string;
      expectedOutcome?: Partial<Omit<ExpectedOutcomeTarget, "issuedAt">> & { evaluable: boolean };
    } = {},
  ): RecommendationValue {
    const value = this.ensure(id, recommendation, options);
    if (recommendation && value.recommendation === null) {
      value.recommendation = cloneRecommendation(recommendation);
      this.changed();
    }
    return value;
  }

  accepted(id: string): RecommendationValue {
    return this.advance(id, "accepted");
  }

  followed(id: string): RecommendationValue {
    return this.advance(id, "followed");
  }

  respond(id: string, response: RecommendationResponse, recommendation?: Recommendation, note?: string): RecommendationValue {
    const value = this.ensure(id, recommendation);
    const at = new Date(this.now()).toISOString();
    value.latestResponse = response;
    value.respondedAt = at;
    value.responseHistory.push({ response, at, note: note ?? null });
    if (response === "try-this") this.advanceInPlace(value, "accepted", at);
    if (response === "already-doing-this") this.advanceInPlace(value, "followed", at);
    this.changed();
    return value;
  }

  /** Records one adherence observation separately from outcome. */
  recordAdherence(id: string, followed: boolean, detail?: string): RecommendationValue {
    const value = this.ensure(id);
    const at = new Date(this.now()).toISOString();
    value.adherenceHistory.push({ followed, at, detail: detail ?? null });
    const followedCount = value.adherenceHistory.filter((entry) => entry.followed).length;
    value.adherenceScore =
      value.adherenceHistory.length > 0 ? followedCount / value.adherenceHistory.length : null;
    // Keep the legacy aggregate field aligned with the V2 adherence channel.
    value.adherence = value.adherenceScore;
    if (followed) this.advanceInPlace(value, "followed", at);
    this.changed();
    return value;
  }

  /**
   * Stores an aggregate adherence score supplied by a trusted caller.
   *
   * This exists for integrations that know "5 of 7 days" but do not have the
   * individual daily observations. It deliberately does not fabricate boolean
   * adherence-history rows. The score still participates in persistence and
   * the lifecycle, unlike the old Pulse-side private-map mutation.
   */
  setAdherenceScore(id: string, adherence: number): RecommendationValue {
    if (!Number.isFinite(adherence)) {
      throw new Error("Recommendation adherence must be a finite number");
    }
    const value = this.ensure(id);
    const at = new Date(this.now()).toISOString();
    const score = clamp(adherence, 0, 1);
    value.adherenceScore = score;
    value.adherence = score;
    if (score > 0) this.advanceInPlace(value, "followed", at);
    this.changed();
    return value;
  }

  /**
   * Records a caller-supplied measured outcome.
   *
   * The target direction is respected even when no minimum meaningful effect
   * was pre-registered: for a lower-is-better metric, a negative delta is the
   * improving direction.
   */
  recordMeasuredOutcome(
    id: string,
    outcome: {
      observedValue?: number | null;
      baselineValue?: number | null;
      window?: { from: string; to: string } | null;
      note?: string;
    },
  ): RecommendationValue {
    const value = this.ensure(id);
    const at = new Date(this.now()).toISOString();
    const observed = outcome.observedValue ?? null;
    const baseline = outcome.baselineValue ?? null;
    const delta = observed !== null && baseline !== null ? observed - baseline : null;
    const target = value.expectedOutcomeTarget;
    const threshold = target?.minimumMeaningfulEffect ?? null;
    const direction = target?.direction ?? "increase";
    const meetsThreshold =
      delta === null
        ? null
        : threshold !== null
          ? direction === "increase"
            ? delta >= threshold
            : delta <= -threshold
          : direction === "increase"
            ? delta > 0
            : delta < 0;

    return this.recordMeasuredOutcomeRecord(id, {
      at,
      observedValue: observed,
      baselineValue: baseline,
      delta,
      meetsThreshold,
      window: outcome.window ?? null,
      note: outcome.note ?? null,
      targetMetricId: target?.targetMetricId ?? null,
      metricDefinitionVersion: null,
      baselineN: null,
      outcomeN: null,
      dataQuality: null,
      evaluationVersion: "caller-supplied",
    });
  }

  /**
   * Files a complete measurement produced by Pulse's deterministic evaluator.
   * All provenance is retained verbatim instead of being downgraded to a
   * caller-supplied record.
   */
  recordMeasuredOutcomeRecord(id: string, record: MeasuredOutcomeRecord): RecommendationValue {
    const value = this.ensure(id);
    const targetMetricId = value.expectedOutcomeTarget?.targetMetricId ?? null;
    if (targetMetricId && record.targetMetricId && record.targetMetricId !== targetMetricId) {
      throw new Error(
        `Recommendation outcome metric mismatch: expected "${targetMetricId}", received "${record.targetMetricId}"`,
      );
    }

    const stored: MeasuredOutcomeRecord = {
      ...record,
      window: record.window ? { ...record.window } : null,
    };
    value.outcomeHistory.push(stored);

    const hasMeasurement =
      stored.observedValue !== null &&
      Number.isFinite(stored.observedValue) &&
      stored.baselineValue !== null &&
      Number.isFinite(stored.baselineValue) &&
      stored.delta !== null &&
      Number.isFinite(stored.delta);

    if (hasMeasurement) {
      value.measuredAt = value.measuredAt ?? stored.at;
      value.observedOutcome = `${stored.delta! > 0 ? "+" : ""}${stored.delta!.toFixed(2)}`;
      if (stored.window) value.evaluationWindow = { ...stored.window };
      this.advanceInPlace(value, "measured", stored.at);

      const helpedCount = value.outcomeHistory.filter((entry) => entry.meetsThreshold === true).length;
      const notHelpedCount = value.outcomeHistory.filter((entry) => entry.meetsThreshold === false).length;
      if (helpedCount > notHelpedCount) value.outcome = "helped";
      else if (notHelpedCount > helpedCount) value.outcome = "did-not-help";
      else value.outcome = null;

      if (helpedCount > 0 && notHelpedCount > 0) value.evidenceDelta = "weakened";
      else if (helpedCount + notHelpedCount > 1) {
        value.evidenceDelta = helpedCount > notHelpedCount ? "strengthened" : "weakened";
      } else {
        value.evidenceDelta = "unchanged";
      }
    }

    this.changed();
    return value;
  }

  /**
   * Records a user-reported impression as channel 1 feedback only.
   *
   * It deliberately does not touch `outcome`: that field is reserved for
   * channel 3 measurements so the "measured / helped" funnel can never count
   * a button press as an observed metric change.
   */
  recordOutcome(
    id: string,
    helped: boolean,
    note?: string,
    options: { window?: { from: string; to: string } | null; uncertainty?: string | null; adherence?: number | null; observedOutcome?: string | null } = {},
  ): RecommendationValue {
    const value = this.ensure(id);
    const at = new Date(this.now()).toISOString();
    value.responseHistory.push({
      response: helped ? "try-this" : "not-useful",
      at,
      note: note ?? `[user-reported] ${helped ? "helped" : "did not help"}`,
    });
    if (options.window !== undefined) value.evaluationWindow = options.window;
    if (options.adherence !== undefined && options.adherence !== null) {
      const score = clamp(options.adherence, 0, 1);
      value.adherence = score;
      value.adherenceScore = score;
      if (score > 0) this.advanceInPlace(value, "followed", at);
    }
    if (options.observedOutcome) value.observedOutcome = options.observedOutcome;
    if (options.uncertainty !== undefined) value.outcomeUncertainty = options.uncertainty;
    this.changed();
    return value;
  }

  recordEvidence(id: string, evidence: Omit<RecommendationEvidenceUpdate, "recordedAt">): RecommendationValue {
    const value = this.ensure(id);
    value.laterEvidence.push({ ...evidence, recordedAt: new Date(this.now()).toISOString() });
    this.changed();
    return value;
  }

  /**
   * Attaches an actual ExperimentResult to this recommendation. The full
   * result is snapshotted so downstream code can distinguish
   * experiment-backed claims from observational ones without chasing IDs.
   */
  recordExperimentEvidence(id: string, result: ExperimentResult): RecommendationValue {
    const value = this.ensure(id);
    const at = new Date(this.now()).toISOString();
    if (value.provenance.experimentId === null) {
      value.provenance.experimentId = result.experimentId;
    }
    value.experimentEvidence = {
      experimentId: result.experimentId,
      verdict: result.verdict,
      observedEffect: result.observedEffect,
      confidenceScore: result.confidence.score,
      adherenceScore: result.adherence?.adherence ?? null,
      analysisMethod: "crossover",
      designType: (result as unknown as { type?: string }).type ?? "crossover",
      recordedAt: at,
    };
    this.changed();
    return value;
  }

  valueOf(id: string): RecommendationValue | undefined {
    const value = this.values.get(id);
    return value ? cloneValue(value) : undefined;
  }

  list(): RecommendationValue[] {
    return [...this.values.values()].sort((a, b) => a.recommendedAt.localeCompare(b.recommendedAt)).map(cloneValue);
  }

  isSuppressed(id: string): boolean {
    return this.values.get(id)?.latestResponse === "dont-suggest-again";
  }

  isDeferred(id: string, today: string): boolean {
    const value = this.values.get(id);
    return value?.latestResponse === "not-today" && value.respondedAt?.slice(0, 10) === today;
  }

  /**
   * Evidence-class-specific learning.
   *
   * Different channels update different things:
   *   feedback responses â†’ relevance only
   *   adherence â†’ feasibility only
   *   measured outcomes (observational) â†’ hypothesis evidence weight only
   *   experiment-backed outcomes â†’ action confidence only
   *
   * A "helped" button press can tune UX relevance but NEVER strengthens
   * a causal claim or boosts action confidence.
   */
  learningFor(id: string, metricIds: readonly string[]): LearningPolicy | null {
    const relevant = [...this.values.values()].filter((value) => {
      if (value.recommendationId === id) return true;
      return (
        value.provenance.metricIds.some((metricId) => metricIds.includes(metricId)) ||
        value.provenance.findingIds.some(() => false) // finding IDs don't match metric IDs by design
      );
    });
    if (relevant.length === 0) return null;

    const allResponses = relevant.flatMap((v) => v.responseHistory);
    const allAdherence = relevant.flatMap((v) => v.adherenceHistory);
    // Every ordinary post-recommendation metric comparison is observational,
    // regardless of how the recommendation originated. Controlled evidence has
    // its own typed ExperimentEvidenceSnapshot below.
    const observationalOutcomes = relevant.flatMap((v) => v.outcomeHistory);
    const newExperimentEvidence = relevant.flatMap((v) => {
      const evidence = v.experimentEvidence;
      if (!evidence) return [];
      // If the recommendation itself was issued from this exact experiment,
      // that result is already baked into its initial evidence confidence.
      // Treating it as later learning would count the same experiment twice.
      const wasOriginalBasis =
        v.recommendation?.sourceKind === "experiment" &&
        v.recommendation.sourceId === evidence.experimentId;
      return wasOriginalBasis ? [] : [evidence];
    });

    const channelsUsed: LearningPolicy["channelsUsed"] = [];
    let contradictory = false;

    // Channel 1: feedback -> relevance
    let relevanceMultiplier = 1;
    if (allResponses.length > 0) {
      channelsUsed.push("feedback");
      const responseSum = allResponses.reduce((sum, entry) => sum + (RESPONSE_WEIGHT[entry.response] ?? 0), 0);
      relevanceMultiplier = clamp(1 + responseSum / (allResponses.length + 4), 0.55, 1.35);
    }

    // Channel 2: adherence -> feasibility
    let feasibilityMultiplier = 1;
    if (allAdherence.length >= 3) {
      channelsUsed.push("adherence");
      const followedRate = allAdherence.filter((a) => a.followed).length / allAdherence.length;
      feasibilityMultiplier = clamp(0.7 + followedRate * 0.6, 0.6, 1.2);
    }

    // Channel 3: post-recommendation measurements are observational evidence.
    let hypothesisEvidenceMultiplier = 1;
    if (observationalOutcomes.length >= 5) {
      channelsUsed.push("observational-outcome");
      const metThreshold = observationalOutcomes.filter((o) => o.meetsThreshold === true).length;
      const didNotMeet = observationalOutcomes.filter((o) => o.meetsThreshold === false).length;
      contradictory = metThreshold > 0 && didNotMeet > 0;
      const delta = (metThreshold - didNotMeet) / (observationalOutcomes.length + 4);
      hypothesisEvidenceMultiplier = clamp(1 + 0.4 * delta, 0.7, 1.25);
    }

    // Channel 4: only actual controlled ExperimentResult snapshots may adjust
    // action confidence. A neutral prior makes one experiment move ranking
    // modestly; repeated independent results are needed for a large change.
    let actionConfidenceMultiplier = 1;
    if (newExperimentEvidence.length > 0) {
      channelsUsed.push("experiment");
      const supported = newExperimentEvidence.filter((e) => e.verdict === "supported");
      const refuted = newExperimentEvidence.filter((e) => e.verdict === "refuted");
      if (supported.length > 0 && refuted.length > 0) contradictory = true;
      const supportWeight = supported.reduce((sum, e) => sum + e.confidenceScore, 0);
      const refuteWeight = refuted.reduce((sum, e) => sum + e.confidenceScore, 0);
      const decisiveCount = supported.length + refuted.length;
      if (decisiveCount > 0) {
        const signal = (supportWeight - refuteWeight) / (decisiveCount + 2);
        actionConfidenceMultiplier = clamp(1 + 0.3 * signal, 0.8, 1.15);
      }
    }

    if (channelsUsed.length === 0) return null;

    return { relevanceMultiplier, feasibilityMultiplier, hypothesisEvidenceMultiplier, actionConfidenceMultiplier, contradictory, channelsUsed };
  }

  funnel(): FunnelSummary {
    const all = [...this.values.values()];
    const recommended = all.length;
    const accepted = all.filter((v) => STAGE_ORDER[v.stage] >= STAGE_ORDER.accepted).length;
    const followed = all.filter((v) => STAGE_ORDER[v.stage] >= STAGE_ORDER.followed).length;
    const measured = all.filter((v) => v.stage === "measured").length;
    // Outcome labels only count once the recommendation reached the measured
    // stage. This also protects migrated ledgers that may carry a legacy
    // user-reported outcome string.
    const helped = all.filter((v) => v.stage === "measured" && v.outcome === "helped").length;
    const didNotHelp = all.filter((v) => v.stage === "measured" && v.outcome === "did-not-help").length;
    const rate = (numerator: number, denominator: number): number => (denominator === 0 ? 0 : numerator / denominator);
    return {
      recommended,
      accepted,
      followed,
      measured,
      helped,
      didNotHelp,
      acceptanceRate: rate(accepted, recommended),
      followThroughRate: rate(followed, accepted),
      measuredRate: rate(measured, recommended),
      helpRate: rate(helped, measured),
      valueScore: measured === 0 ? 0 : (helped - didNotHelp) / measured,
    };
  }

  toSnapshot(): RecommendationValueSnapshot {
    return { version: SNAPSHOT_VERSION, values: this.list() };
  }

  pruneBySource(source: SourceId): void {
    let changed = false;
    for (const [id, value] of this.values) {
      const referencesSource =
        value.recommendation?.evidence.some((evidence) => evidence.sources.includes(source)) ||
        value.laterEvidence.some((evidence) => evidence.sources.includes(source));
      if (referencesSource) {
        this.values.delete(id);
        changed = true;
      }
    }
    if (changed) this.changed();
  }

  static fromSnapshot(snapshot: RecommendationValueSnapshot, now: () => number = Date.now, adapter?: RecommendationValueAdapter): RecommendationValueTracker {
    const tracker = new RecommendationValueTracker(now, adapter ?? null);
    if (snapshot && Array.isArray(snapshot.values)) {
      tracker.values = new Map(snapshot.values.map((value) => [value.recommendationId, migrateToV2(value)]));
    }
    tracker.loaded = true;
    return tracker;
  }

  private ensure(id: string, recommendation?: Recommendation, options?: { findingIds?: string[]; experimentId?: string | null; engineVersion?: string; expectedOutcome?: Partial<Omit<ExpectedOutcomeTarget, "issuedAt">> & { evaluable: boolean } }): RecommendationValue {
    let value = this.values.get(id);
    if (!value) {
      const at = new Date(this.now()).toISOString();

      // Build explicit provenance from what we actually have.
      const provenance: RecommendationProvenance = {
        findingIds: options?.findingIds ??
          (recommendation && recommendation.sourceKind === "finding" && recommendation.sourceId
            ? [recommendation.sourceId]
            : []),
        metricIds: recommendation ? [...recommendation.metricIds] : [],
        experimentId:
          options?.experimentId ??
          (recommendation?.sourceKind === "experiment" && recommendation.sourceId ? recommendation.sourceId : null),
        evidenceIds: recommendation?.evidence.map((_, i) => `ev-${i}`) ?? [],
        engineVersion: options?.engineVersion ?? "unknown",
      };

      // Freeze a structured expected outcome when justifiable.
      // Direction is derived from the MetricRegistry's declared direction for
      // the target metric — never hard-coded to "increase".
      let expectedOutcomeTarget: ExpectedOutcomeTarget | null = null;
      const targetMetricId = recommendation?.metricIds[0] ?? "";
      const metricDef = this.registry?.get(targetMetricId) ?? null;

      if (options?.expectedOutcome?.evaluable && recommendation && recommendation.metricIds.length > 0) {
        // Only validate against registry when one is available.
        if (!metricDef && this.registry) {
          throw new Error(
            `RecommendationValue: targetMetricId "${targetMetricId}" not found in the MetricRegistry. Cannot evaluate.`,
          );
        }
        const direction =
          metricDef
            ? (metricDef.direction === "lower-better" ? "decrease" : "increase")
            : (options.expectedOutcome.direction === "decrease" ? "decrease" : "increase");
        expectedOutcomeTarget = {
          targetMetricId,
          direction,
          evaluationWindowDays: options.expectedOutcome.evaluationWindowDays ?? 14,
          minimumMeaningfulEffect: options.expectedOutcome.minimumMeaningfulEffect ?? null,
          baselineWindowDays: options.expectedOutcome.baselineWindowDays ?? 14,
          expectedRange: options.expectedOutcome.expectedRange ?? null,
          issuedAt: at,
          evaluable: true,
        };
      } else {
        // Non-evaluable: honest preference suggestion without causal prediction.
        const direction = metricDef
          ? (metricDef.direction === "lower-better" ? "decrease" : "increase")
          : "increase";
        expectedOutcomeTarget = {
          targetMetricId,
          direction,
          evaluationWindowDays: 14,
          minimumMeaningfulEffect: null,
          baselineWindowDays: 14,
          expectedRange: null,
          issuedAt: at,
          evaluable: false,
        };
      }

      value = {
        recommendationId: id,
        recommendation: recommendation ? cloneRecommendation(recommendation) : null,
        provenance,
        expectedOutcomeTarget,
        confidenceAtIssue: recommendation ? { level: recommendation.confidence.level, score: recommendation.confidence.score } : null,
        issuedAt: at,
        stage: "recommended",
        recommendedAt: at,
        acceptedAt: null,
        followedAt: null,
        measuredAt: null,
        respondedAt: null,
        responseHistory: [],
        latestResponse: null,
        adherenceHistory: [],
        adherenceScore: null,
        outcomeHistory: [],
        laterEvidence: [],
        // Legacy compatibility fields derived from V2 state.
        outcome: null,
        evaluationWindow: null,
        adherence: null,
        observedOutcome: null,
        outcomeUncertainty: null,
        evidenceDelta: null,
        experimentEvidence: null,
        schemaVersion: 2,
      };
      this.values.set(id, value);
      this.changed();
    }
    // Enrich missing provenance when an older ledger entry meets the current
    // recommendation again. This repairs V2 records created before experiment
    // source IDs were retained, without replacing provenance that already exists.
    let enriched = false;
    if (recommendation && value.provenance.metricIds.length === 0) {
      value.provenance.metricIds = [...recommendation.metricIds];
      value.confidenceAtIssue = { level: recommendation.confidence.level, score: recommendation.confidence.score };
      enriched = true;
    }
    if (
      recommendation?.sourceKind === "experiment" &&
      recommendation.sourceId &&
      value.provenance.experimentId === null
    ) {
      value.provenance.experimentId = recommendation.sourceId;
      enriched = true;
    }
    if (enriched) this.changed();
    return value;
  }

  private advance(id: string, stage: RecommendationStage): RecommendationValue {
    const value = this.ensure(id);
    const before = value.stage;
    this.advanceInPlace(value, stage, new Date(this.now()).toISOString());
    if (value.stage !== before) this.changed();
    return value;
  }

  private advanceInPlace(value: RecommendationValue, stage: RecommendationStage, at: string): void {
    if (STAGE_ORDER[stage] <= STAGE_ORDER[value.stage]) return;
    value.stage = stage;
    // A later lifecycle state implies the earlier states happened too. Filling
    // their timestamps keeps the funnel monotonic and gives the evaluator a
    // real acceptance anchor even for "already doing this" / direct follow-up.
    if (STAGE_ORDER[stage] >= STAGE_ORDER.accepted) value.acceptedAt = value.acceptedAt ?? at;
    if (STAGE_ORDER[stage] >= STAGE_ORDER.followed) value.followedAt = value.followedAt ?? at;
    if (stage === "measured") value.measuredAt = value.measuredAt ?? at;
  }

  private changed(): void {
    this.changeRevision += 1;
  }
}

export interface FunnelSummary {
  recommended: number;
  accepted: number;
  followed: number;
  measured: number;
  helped: number;
  didNotHelp: number;
  acceptanceRate: number;
  followThroughRate: number;
  measuredRate: number;
  helpRate: number;
  valueScore: number;
}

// --- migration -------------------------------------------------------------------

/**
 * Migrates a v1 record to v2. The key fix: `discoveryIds` held metric IDs
 * while claiming to be finding IDs. We move them to
 * `provenance.metricIds` honestly and set `findingIds` from
 * `recommendation.sourceId` when available (which IS a finding ID).
 */
function migrateToV2(value: RecommendationValue): RecommendationValue {
  if (value.schemaVersion === 2) return normaliseV2(value);

  // V1 â†’ V2 migration.
  const legacyDiscoveryIds = (value as unknown as { discoveryIds?: string[] }).discoveryIds ?? [];

  // These were METRIC IDs mislabelled as discovery IDs.
  const metricIds = [...legacyDiscoveryIds];

  // The actual finding ID lives in recommendation.sourceId when sourceKind === "finding".
  const findingIds =
    value.recommendation?.sourceKind === "finding" && value.recommendation.sourceId
      ? [value.recommendation.sourceId]
      : [];

  const provenance: RecommendationProvenance = {
    findingIds,
    metricIds,
    experimentId:
      value.recommendation?.sourceKind === "experiment" && value.recommendation.sourceId
        ? value.recommendation.sourceId
        : null,
    evidenceIds: (value.recommendation?.evidence ?? []).map((_, i) => `ev-${i}`) ?? [],
    engineVersion: "pre-v2",
  };

  // Migrate the old free-text expectedOutcome into a structured non-evaluable
  // target (the old format carried no quantitative prediction).
  const expectedOutcomeTarget: ExpectedOutcomeTarget = {
    targetMetricId: metricIds[0] ?? "",
    direction: "increase",
    evaluationWindowDays: 14,
    minimumMeaningfulEffect: null,
    baselineWindowDays: 14,
    expectedRange: null,
    issuedAt: value.issuedAt ?? value.recommendedAt,
    evaluable: false,
  };

  const base = { ...value } as Record<string, unknown>;
  base.schemaVersion = 2;
  base.provenance = provenance;
  base.expectedOutcomeTarget = expectedOutcomeTarget;
  base.responseHistory = ((value as unknown as { responseHistory?: UserFeedbackRecord[] }).responseHistory ?? []).map((r) => ({ response: r.response, at: r.at, note: r.note }));
  base.latestResponse = ((value as unknown as { response?: string }).response ?? null);
  base.adherenceHistory = [];
  base.adherenceScore = value.adherence ?? null;
  base.outcomeHistory = [];
  delete base.discoveryIds;
  delete base.response;
  return normaliseV2(base as unknown as RecommendationValue);
}

function normaliseV2(value: RecommendationValue): RecommendationValue {
  const fallbackProvenance: RecommendationProvenance = {
    findingIds: [],
    metricIds: (value as unknown as { discoveryIds?: string[] }).discoveryIds ?? [],
    experimentId:
      value.recommendation?.sourceKind === "experiment" && value.recommendation.sourceId
        ? value.recommendation.sourceId
        : null,
    evidenceIds: [],
    engineVersion: "unknown",
  };
  const provenance = value.provenance ? { ...value.provenance } : fallbackProvenance;
  if (
    provenance.experimentId === null &&
    value.recommendation?.sourceKind === "experiment" &&
    value.recommendation.sourceId
  ) {
    provenance.experimentId = value.recommendation.sourceId;
  }

  return {
    ...value,
    provenance,
    expectedOutcomeTarget: value.expectedOutcomeTarget ?? null,
    responseHistory: [...(value.responseHistory ?? [])],
    adherenceHistory: [...(value.adherenceHistory ?? [])],
    outcomeHistory: [...(value.outcomeHistory ?? [])],
    laterEvidence: [...(value.laterEvidence ?? [])],
    latestResponse: value.latestResponse ?? null,
    schemaVersion: 2,
    // Keep legacy fields present for backward-compatible rendering.
    discoveryIdsRemoved: true,
  } as RecommendationValue;
}



function cloneRecommendation(recommendation: Recommendation): Recommendation {
  return {
    ...recommendation,
    metricIds: [...recommendation.metricIds],
    factors: { ...recommendation.factors },
    evidence: recommendation.evidence.map((evidence) => ({ ...evidence, metricIds: [...evidence.metricIds], sources: [...evidence.sources] })),
    caveats: [...recommendation.caveats],
    confidence: { ...recommendation.confidence },
  };
}

function cloneValue(value: RecommendationValue): RecommendationValue {
  return {
    ...value,
    provenance: {
      ...value.provenance,
      findingIds: [...value.provenance.findingIds],
      metricIds: [...value.provenance.metricIds],
      evidenceIds: [...value.provenance.evidenceIds],
    },
    expectedOutcomeTarget: value.expectedOutcomeTarget ? { ...value.expectedOutcomeTarget } : null,
    confidenceAtIssue: value.confidenceAtIssue ? { ...value.confidenceAtIssue } : null,
    recommendation: value.recommendation ? cloneRecommendation(value.recommendation) : null,
    responseHistory: value.responseHistory.map((entry) => ({ ...entry })),
    adherenceHistory: value.adherenceHistory.map((entry) => ({ ...entry })),
    outcomeHistory: value.outcomeHistory.map((entry) => ({ ...entry })),
    laterEvidence: value.laterEvidence.map((entry) => ({ ...entry, metricIds: [...entry.metricIds], sources: [...entry.sources] })),
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function createMemoryRecommendationValueAdapter(): RecommendationValueAdapter {
  let snapshot: RecommendationValueSnapshot | null = null;
  return {
    async load() {
      return snapshot ? { version: snapshot.version, values: snapshot.values.map(cloneValue) } : null;
    },
    async save(next) {
      snapshot = { version: next.version, values: next.values.map(cloneValue) };
    },
  };
}

// Backward compat export for callers importing the old name.



