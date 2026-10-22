/**
 * Pulse — the engine façade.
 *
 * Wires the core loop together:
 *   COLLECT -> NORMALISE -> VALIDATE -> ANALYSE -> DISCOVER -> HYPOTHESISE
 *   -> EXPERIMENT -> RECOMMEND -> MEASURE -> LEARN
 *
 * This is the only stateful object in the system. Everything it calls is a
 * pure function over events, which is why the whole analytic stack can be
 * tested without constructing one.
 */

import type { PulseEvent, SourceId } from "./events/schema.js";
import { MemoryEventStore, type AnyPersistenceAdapter } from "./events/store.js";
import { addDays, localDate, toInstant } from "./events/time.js";
import { SyncEngine, type SyncOptions, type SyncReport } from "./connectors/sync.js";
import type { Connector } from "./connectors/types.js";
import { buildConnectorDashboard, type ConnectorDashboard } from "./connectors/dashboard.js";
import { ConsentRegistry, type ConsentAdapter } from "./privacy/consent.js";
import { createDefaultRegistry } from "./metrics/catalogue.js";
import { sourcesOf, type MetricRegistry } from "./metrics/registry.js";
import { scoreAll, type QualityContext, type SourceQuality } from "./quality/score.js";
import { discoverRelationships, type DiscoveryReport } from "./discovery/engine.js";
import {
  DiscoveryEvaluationCache,
  scanContextFingerprint,
  type AnalysisState,
  type ScanBoundary,
} from "./discovery/incremental.js";
import { MetricViews } from "./discovery/views.js";
import { buildDiscoveryInbox, type DiscoveryInboxItem } from "./discovery/inbox.js";
import { ReplicationLedger } from "./discovery/replication.js";
import { ContradictionLedger } from "./discovery/contradictions.js";
import { relationshipSubject } from "./discovery/relationship.js";
import { InsightHistory, type InsightHistoryAdapter } from "./history/insight-history.js";
import { searchEvidence, type EvidenceHit, type RejectedClaim } from "./search/evidence-search.js";
import { InsightCollectionStore, type InsightCollectionsAdapter } from "./history/insight-collections.js";
import {
  CausalHypothesisLibrary,
  type CausalLibraryAdapter,
  type CausalLibraryEntry,
} from "./hypotheses/library.js";
import type { Finding } from "./discovery/finding.js";
import { HypothesisTracker, type Hypothesis } from "./hypotheses/tracker.js";
import {
  assignmentDateForOutcome,
  designExperiment,
  extendedAssignments,
  replicateDesign,
  type DesignOptions,
  type ExperimentDesign,
} from "./experiments/design.js";
import { observationsFor } from "./metrics/compute.js";
import {
  assertUnchanged,
  deviationReport,
  mergeDeviationEntries,
  type DeviationEntry,
} from "./experiments/governance.js";
import { metaAnalyse, type MetaAnalysis, type MetaRun } from "./experiments/meta.js";
import {
  instantiateExperimentTemplate,
  listExperimentTemplates,
  type ExperimentTemplate,
  type ExperimentTemplateOptions,
} from "./experiments/templates.js";
import { analyseExperiment, type ExperimentResult } from "./experiments/analysis.js";
import { ExperimentLayer, type ExperimentStoreAdapter } from "./experiments/layer.js";
import {
  adaptiveEndDate,
  buildCalendar,
  ExperimentConflictError,
  findSameMetricOverlaps,
  findMutuallyExclusiveOverlaps,
  MutuallyExclusiveConflictError,
  type ExperimentCalendar,
} from "./experiments/calendar.js";
import { evaluateStopping, type StopDecision } from "./experiments/stopping.js";
import { rankRecommendations, type Recommendation } from "./recommendations/rank.js";
import { CalibrationLedger, type CalibrationAdapter } from "./history/calibration.js";
import { ForqOutcomeLedger, type ForqOutcomeAdapter } from "./forq/ledger.js";
import { forqOutcomeReport, type ForqOutcomeReport } from "./forq/insights.js";
import { computeRelationshipConfidence } from "./confidence/layers.js";
import { selfAssess, type SelfAssessment } from "./evaluate/self-assessment.js";
import { assessScanSensitivity, type ScanSensitivity } from "./reports/sensitivity.js";
import { evaluateOutcomeFromStore } from "./recommendations/evaluate.js";
import { StudyRunner, chainAnalysis, type StudyAdapter, type StudyStatus } from "./study/runner.js";
import { protocolFingerprint, STUDY_PROTOCOL, type ProtocolDoc } from "./study/protocol.js";

import { narrate, type LanguageModel, type NarrativeRequest, type NarrativeResult } from "./ai/guard.js";
import { PredictionOutcomeLedger, type PredictionLedgerAdapter } from "./predictions/tracker.js";
import { selectEvents, summariseSelection, type SelectionFilter, type SelectionSummary } from "./events/select.js";
import {
  validateExport,
  validatePulseEventV1,
  toRawEventInput,
  EXPORT_PROTOCOL,
  EXPORT_VERSION,
  type PulseEventExportV1,
  type PulseEventV1,
} from "./protocol/v1.js";
import { normaliseEvent } from "./events/normalise.js";

export interface ProtocolIngestResult {
  app: string;
  appVersion: string;
  generatedAt: string;
  offered: number;
  accepted: number;
  duplicates: number;
  rejected: { id: string; issues: string[] }[];
  storedIds: string[];
}
import { FeedbackStore, type FeedbackAdapter } from "./recommendations/feedback.js";
import {
  RecommendationValueTracker,
  type RecommendationResponse,
  type RecommendationValueAdapter,
  type RecommendationEvidenceUpdate,
} from "./recommendations/value.js";
import { buildTimeline, type Timeline, type TimelineOptions } from "./timeseries/timeline.js";
import { buildWeeklyBrief, type WeeklyBrief } from "./reports/brief.js";
import { buildTodayBrief, type TodayBrief } from "./reports/today.js";
import { buildKnowledgeGraph, type KnowledgeGraph } from "./knowledge/graph.js";
import { buildClaimNode, buildEvidenceGraph, type AuthoredClaimInput, type EvidenceGraph } from "./evidence-graph/graph.js";
import type { ClaimNode } from "./evidence-graph/types.js";
import { ask, askWithClassifier, type Answer, type AskContext } from "./ask/answer.js";
import type { ClassifierClient } from "./ask/classifier.js";
import {
  applySavedAi,
  createMemoryAiSettingsStore,
  loadAiSettings,
  saveAiSettings,
  type AiSettings,
  type AiSettingsStore,
} from "./ai/settings.js";
import { createPersonalEvidenceApi, type PersonalEvidenceApi } from "./evidence-api/index.js";
import { buildExport, deleteSource, type DeletionReport, type PulseExport } from "./privacy/export.js";
import { buildResearchExport, type ResearchExport } from "./privacy/research-export.js";
import { PrivacyAuditLog, type AuditAction, type AuditAdapter } from "./privacy/audit.js";
import { buildStatisticalInspection, type StatisticalInspection, type StatisticalInspectorOptions } from "./statistics/inspector.js";
import { diagnoseLongitudinal, type LongitudinalDiagnostics } from "./quality/longitudinal.js";
import { explainFinding, explainRecommendation, type ProvenanceExplanation } from "./provenance/explain.js";
import { buildEvidenceMetrics, type EvidenceMetrics } from "./reports/evidence-metrics.js";
import type { OutcomeEvaluationResult } from "./recommendations/evaluate.js";
import { reconcileEvents } from "./connectors/reconcile.js";
import { buildSourceAgreementReport } from "./discovery/source-agreement.js";

/**
 * The experiment layer's persistence contract.
 *
 * Re-exported from the service that owns it (src/experiments/layer.ts) so
 * existing importers of `ExperimentStoreAdapter` from the facade keep working.
 */
export type { ExperimentSnapshot, ExperimentStoreAdapter } from "./experiments/layer.js";

export interface PulseOptions {
  timezone?: string;
  adapter?: AnyPersistenceAdapter;
  /** Persists the insight history; without one the history lives for the process. */
  historyAdapter?: InsightHistoryAdapter;
  /** Persists user-authored insight collections; without one they live for the process. */
  collectionsAdapter?: InsightCollectionsAdapter;
  /** Persists the causal hypothesis library; without one it lives for the process. */
  libraryAdapter?: CausalLibraryAdapter;
  /** Persists recommendation snapshots, responses and outcome evidence. */
  recommendationAdapter?: RecommendationValueAdapter;
  /** Persists finding corrections, dismissals and muted topics. */
  feedbackAdapter?: FeedbackAdapter;
  /** Persists which sources the user connected; without one, nothing stays connected across a reload. */
  consentAdapter?: ConsentAdapter;
  /**
   * Where the AI mode settings live — including a provider API key, if the
   * user pasted one. The real vault supplies an encrypted store (the vault
   * passphrase, which is never stored); without one the settings do not
   * survive a reload.
   */
  aiSettingsStore?: AiSettingsStore;
  /** Persists the confidence-calibration ledger (grades vs later outcomes). */
  calibrationAdapter?: CalibrationAdapter;
  /** Persists the prediction-vs-outcome ledger. */
  predictionAdapter?: PredictionLedgerAdapter;
  /** Persists the Forq outcome ledger (one immutable record per planned meal). */
  forqAdapter?: ForqOutcomeAdapter;
  /** Persists longitudinal study checkpoints (pre-registered observation calendar). */
  studyAdapter?: StudyAdapter;
  /** Persists pre-registered experiment designs and their verdicts across reloads. */
  experimentsAdapter?: ExperimentStoreAdapter;
  /**
   * Persists the privacy audit trail — the append-only, hash-chained record
   * of what was connected, revoked, deleted, exported and synced.
   *
   * Without one the trail still works, but it lives for the process only: the
   * point of an audit trail is that it survives the thing it is auditing, so
   * a real installation must give it one.
   */
  auditAdapter?: AuditAdapter;
  /**
   * The language model behind narrative rewrites. Three states, each honest:
   *  - null (default): fully deterministic. AI is opt-in, never ambient —
   *    the browser bundle carries no project keys and reads no secrets.
   *  - a LanguageModel: use exactly this (the seam every AI feature runs
   *    through; the numeric guard still applies downstream).
   *
   * Runtime reconfiguration goes through setAiModel(), which the Settings
   * UI drives from the user's OFFLINE / BYOK / LOCAL choice.
   */
  aiModel?: LanguageModel | null;
  /**
   * The classifier.dev semantic fallback for Ask routing, or null.
   *
   * null (default) means questions are parsed by the deterministic rules alone
   * and NOTHING leaves the device. A client is installed only by an explicit
   * user consent recorded in Settings; see `setClassifier` and
   * `resolveClassifierClient`.
   */
  classifier?: ClassifierClient | null;
  /**
   * Negative-control outcome metrics: outcomes no exposure should move.
   * When set, every discovery whose exposure also tracks a control carries
   * an explicit suspicion limitation in its confidence grade.
   */
  negativeControlMetricIds?: readonly string[];
  registry?: MetricRegistry;
  now?: () => number;
  /** Expected weekly cadence per source, used by the quality scorer. */
  expectedCadence?: Record<string, number>;
}

export class Pulse {
  readonly store: MemoryEventStore;
  readonly consent: ConsentRegistry;
  readonly registry: MetricRegistry;
  /** Outcomes no exposure should move; drives the discovery negative-control limitation. */
  readonly negativeControlMetricIds: readonly string[];
  readonly feedback: FeedbackStore;
  readonly hypotheses: HypothesisTracker;
  readonly replication: ReplicationLedger;
  readonly contradictions: ContradictionLedger;
  /** Where the AI mode settings live. The vault encrypts this; see AiSettingsStore. */
  private readonly aiSettingsStore: AiSettingsStore;
  readonly value: RecommendationValueTracker;
  readonly insightHistory: InsightHistory;
  /** Confidence grades vs later outcomes — the calibration honesty loop. */
  readonly calibration: CalibrationLedger;
  /** Issued predictions resolved against observed outcomes. */
  readonly predictions: PredictionOutcomeLedger;
  /** One immutable outcome record per planned Forq meal. */
  readonly forqOutcomes: ForqOutcomeLedger;
  /** The pre-registered longitudinal study over this device's real history. */
  readonly study: StudyRunner;
  /**
   * Designs, verdicts, pre-registration locks and protocol deviations, plus the
   * one write path that keeps them in the vault.
   */
  private readonly experimentLayer: ExperimentLayer;
  /** The configured language model; null means narrate() stays deterministic. */
  aiModel: LanguageModel | null;
  /**
   * The Ask classifier, or null when the user has not consented. Null is the
   * default and means nothing about the user's questions leaves the device.
   * Installed only via `setClassifier`, driven from the Settings consent.
   */
  classifier: ClassifierClient | null;
  readonly insightCollections: InsightCollectionStore;
  readonly causalLibrary: CausalHypothesisLibrary;
  /**
   * The privacy audit trail: an append-only, hash-chained record of what was
   * connected, revoked, deleted, exported and synced.
   *
   * It was a library with no writer — the format was verified, cross-app
   * chains were merged with it, and no shipped path ever wrote an entry. A
   * trail nobody writes cannot answer "what did Pulse do with my data?",
   * which is the only question it exists to answer.
   */
  readonly audit: PrivacyAuditLog;
  readonly timezone: string;

  private readonly connectors = new Map<SourceId, Connector>();
  private readonly syncEngine: SyncEngine;
  private readonly syncReports = new Map<SourceId, SyncReport>();
  /**
   * Serialises audit writes.
   *
   * `PrivacyAuditLog.append` derives an entry's sequence number from the last
   * entry, so two appends that overlap would both claim the same number and
   * break the chain. Chaining every write through one promise makes the
   * sequence total without making any caller async.
   */
  private auditQueue: Promise<void> = Promise.resolve();
  private readonly now: () => number;
  private readonly expectedCadence: Record<string, number>;
  private readonly authoredClaims = new Map<string, ClaimNode>();
  private cachedFindings: Finding[] = [];
  /** The last full discovery report, kept so monitoring reads never re-scan. */
  private lastDiscoveryReport: DiscoveryReport | null = null;
  /**
   * Reuse store for per-candidate statistics. A hit is proven identical to a
   * recomputation by its input fingerprint, so reuse can never change a
   * number the family correction sees; it only skips the work.
   */
  private readonly discoveryCache = new DiscoveryEvaluationCache();
  /**
   * Per-metric analytical views, maintained across scans from the store's
   * change log. A scan that finds nothing changed re-extracts nothing; one
   * that finds a day's events re-aggregates only the metrics those events
   * touched. Built from scratch whenever the log cannot account for the gap.
   */
  private discoveryViews: MetricViews | null = null;
  /** Store revision `discoveryViews` reflects. */
  private viewsRevision = -1;
  /** Store revision the last successful scan analysed (the incremental boundary). */
  private analysedRevision = 0;
  private lastAnalysedAt: string | null = null;
  private lastScanMode: "full" | "incremental" | null = null;
  /** Non-event inputs the analysed boundary was computed under. */
  private analysedContextFingerprint: string | null = null;
  /** True while a scan is in flight, so the UI shows work rather than silence. */
  private analysisRunning = false;
  /** Questions the last scan asked and declined to publish — the searchable rejection trail. */
  private lastRejected: RejectedClaim[] = [];
  private historyPersistQueue: Promise<void> = Promise.resolve();
  private libraryPersistQueue: Promise<void> = Promise.resolve();
  private recommendationPersistQueue: Promise<void> = Promise.resolve();
  private recommendationPersistedRevision = 0;

  constructor(options: PulseOptions = {}) {
    this.timezone = options.timezone ?? "UTC";
    this.now = options.now ?? Date.now;
    this.store = new MemoryEventStore(options.adapter);
    this.consent = new ConsentRegistry(this.now, options.consentAdapter ?? null);
    this.registry = options.registry ?? createDefaultRegistry();
    this.negativeControlMetricIds = [...(options.negativeControlMetricIds ?? [])];
    this.feedback = new FeedbackStore(this.now, options.feedbackAdapter ?? undefined);
    this.hypotheses = new HypothesisTracker(this.now);
    this.replication = new ReplicationLedger(this.now);
    this.contradictions = new ContradictionLedger(this.now);
    this.value = new RecommendationValueTracker(this.now, options.recommendationAdapter ?? null);
    this.insightHistory = new InsightHistory(options.historyAdapter);
    this.calibration = new CalibrationLedger(options.calibrationAdapter);
    this.predictions = new PredictionOutcomeLedger(options.predictionAdapter);
    this.forqOutcomes = new ForqOutcomeLedger(options.forqAdapter);
    this.study = new StudyRunner(options.studyAdapter);
    this.experimentLayer = new ExperimentLayer(options.experimentsAdapter ?? null);
    this.aiSettingsStore = options.aiSettingsStore ?? createMemoryAiSettingsStore();
    this.aiModel = options.aiModel !== undefined ? options.aiModel : null;
    this.classifier = options.classifier !== undefined ? options.classifier : null;
    this.insightCollections = new InsightCollectionStore(this.now, options.collectionsAdapter);
    this.causalLibrary = new CausalHypothesisLibrary(options.libraryAdapter, this.now);
    this.syncEngine = new SyncEngine(this.store, this.consent);
    this.expectedCadence = options.expectedCadence ?? {};
    this.audit = new PrivacyAuditLog(options.auditAdapter ?? null, { now: this.now });
  }

  /**
   * Restores every persisted ledger, in dependency order.
   *
   * Two rules this method exists to enforce:
   *
   *  1. `store` and `consent` come first. Events decide what the engine can
   *     analyse; consent decides which sources may be read at all. Every
   *     downstream read (sync sweeps, the dashboard, AI eligibility) assumes
   *     both are already in memory.
   *  2. Each ledger is restored exactly once, in one place. This method used to
   *     restore the experiment layer twice — a copy/paste that survived only
   *     because re-applying the same keys to the same maps happened to be a
   *     no-op. The restore now lives behind `ExperimentLayer.restore()`, which
   *     is idempotent by construction, so a future duplicate cannot silently
   *     double-apply.
   *
   * Calling `load()` twice is safe: every restore is keyed by a stable
   * identifier, so reloading converges on the same state rather than
   * duplicating it.
   */
  async load(): Promise<void> {
    await this.store.load();
    // Consent immediately after events: everything downstream (sync sweeps,
    // the dashboard, AI eligibility) asks which sources are connected.
    await this.consent.load();

    // Experiment layer: pre-registered designs and their verdicts survive
    // reloads, so a crossover started last week is still a crossover today.
    // Restored before the ledgers that reason over them.
    await this.experimentLayer.restore();

    // The evidence ledgers, in the order the UI depends on.
    await this.insightHistory.load();
    await this.insightCollections.load();
    await this.causalLibrary.load();
    await this.value.load();
    await this.feedback.load();
    await this.calibration.load();
    await this.predictions.load();
    await this.forqOutcomes.load();
    await this.study.load();
    // The audit trail is restored last: it records what happened to the other
    // ledgers, so it is read after the state it describes is back in memory.
    await this.audit.load();
  }

  // --- AUDIT -------------------------------------------------------------

  /**
   * Appends one entry to the privacy audit trail.
   *
   * Synchronous by design: the write is queued rather than awaited, so the
   * synchronous paths that grant consent do not have to become async. The
   * queue preserves order, and `flushAudit()` waits for it when a caller
   * needs the entry on disk before it continues.
   */
  private recordAudit(
    action: AuditAction,
    subject: { kind: string; id: string | null } | null = null,
    meta?: Record<string, unknown>,
  ): void {
    this.auditQueue = this.auditQueue
      .then(() => this.audit.append(action, subject, meta))
      .then(() => undefined)
      // A failed write must not take the app down: the action the user asked
      // for has already happened, and losing the audit line is bad but losing
      // the app is worse. The next write continues the chain from what did
      // land.
      .catch(() => undefined);
  }

  /** Waits for every queued audit write to reach storage. */
  async flushAudit(): Promise<void> {
    await this.auditQueue;
  }

  /**
   * Records that an export was created.
   *
   * Called by the download action, not by `export()` itself: the export
   * payload is rebuilt on every render to read one field out of it, and a
   * trail that recorded a download per render would be worse than no trail.
   */
  async recordExportCreated(options: { format: "research" | "full"; count: number }): Promise<void> {
    this.recordAudit("export.created", { kind: "export", id: options.format }, { format: options.format, count: options.count });
    await this.flushAudit();
  }

  // --- COLLECT ----------------------------------------------------------

  registerConnector(connector: Connector): this {
    this.connectors.set(connector.id, connector);
    return this;
  }

  listConnectors(): Connector[] {
    return [...this.connectors.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  }

  requireConnector(id: SourceId): Connector {
    const connector = this.connectors.get(id);
    if (!connector) throw new Error(`No connector registered for "${id}"`);
    return connector;
  }

  /** Grants consent for a single source. */
  connect(id: SourceId, options: { scopes?: string[]; allowAiProcessing?: boolean } = {}): void {
    this.consent.grant(this.requireConnector(id), options);
    this.recordAudit("consent.granted", { kind: "source", id: String(id) });
  }

  /** Bulk connect. Sources requiring explicit permission are returned, not enabled. */
  connectAll(): { granted: SourceId[]; skipped: SourceId[] } {
    const result = this.consent.grantAll(this.listConnectors());
    for (const id of result.granted) this.recordAudit("consent.granted", { kind: "source", id: String(id) });
    return result;
  }

  async sync(id: SourceId, options: Partial<SyncOptions> = {}): Promise<SyncReport> {
    const report = await this.syncEngine.sync(this.requireConnector(id), {
      timezone: this.timezone,
      now: this.now,
      ...options,
    });
    this.syncReports.set(id, report);
    // A sync is the moment data was read out of a source and into Pulse, so
    // it belongs in the trail: the user can then see not just what was
    // connected but when it was actually read.
    this.recordAudit("sync.completed", { kind: "source", id: String(id) }, { count: report.fetched });
    return report;
  }

  async syncAll(options: Partial<SyncOptions> = {}): Promise<SyncReport[]> {
    const reports: SyncReport[] = [];
    for (const connector of this.listConnectors()) {
      if (!this.consent.isGranted(connector.id)) continue;
      reports.push(await this.sync(connector.id, options));
    }
    return reports;
  }

  async backfill(id: SourceId, fromDate: string): Promise<SyncReport> {
    const report = await this.syncEngine.backfill(this.requireConnector(id), fromDate, {
      timezone: this.timezone,
      now: this.now,
    });
    this.syncReports.set(id, report);
    return report;
  }

  events(options: { includeSensitive?: boolean } = {}): PulseEvent[] {
    return this.store.query({ includeSensitive: options.includeSensitive ?? false });
  }

  // --- VALIDATE ---------------------------------------------------------

  /**
   * Source quality. With `through`, quality is judged only on the data that
   * existed at the historical cutoff — freshness is measured against the
   * replay moment, and sync telemetry from after the cutoff is ignored —
   * so a historical scan can never be graded by the future.
   */
  quality(options: { through?: string } = {}): SourceQuality[] {
    const through = options.through;
    const context: QualityContext = {
      nowMs: through ? this.cutoffInstant(through) : this.now(),
      timezone: this.timezone,
      definitions: this.registry.list(),
    };
    const perSource = new Map<SourceId, Partial<QualityContext>>();
    for (const [source, report] of this.syncReports) {
      if (through && !this.atOrBeforeCutoff(report.finishedAt, through)) continue;
      perSource.set(source, {
        syncReport: report,
        ...(this.expectedCadence[String(source)] !== undefined
          ? { expectedEventsPerWeek: this.expectedCadence[String(source)] }
          : {}),
      });
    }
    const events = through
      ? this.store.all().filter((event) => this.beforeCutoff(event.occurredAt, through))
      : this.store.all();
    return scoreAll(events, context, perSource);
  }

  /**
   * The instant a `through` cut-off refers to. A bare date means "everything
   * strictly before that local day starts", matching discovery's string
   * filter; a full timestamp is its own instant.
   */
  private cutoffInstant(through: string): number {
    if (/^\d{4}-\d{2}-\d{2}$/.test(through)) return Date.parse(`${through}T00:00:00.000Z`);
    const ms = Date.parse(through);
    return Number.isFinite(ms) ? ms : this.now();
  }

  /** Strictly before the cutoff (bare-date cutoffs exclude their whole day). */
  private beforeCutoff(iso: string, through: string): boolean {
    return toInstant(iso) < this.cutoffInstant(through);
  }

  /** At or before the cutoff — used for metadata such as sync-report times. */
  private atOrBeforeCutoff(iso: string, through: string): boolean {
    return toInstant(iso) <= this.cutoffInstant(through);
  }

  /**
   * Returns connector state in the same shape as the health dashboard.
   * Keeping this on the facade means the UI cannot accidentally calculate
   * freshness from a different clock or a different event set.
   *
   * With `asOf`, returns a point-in-time snapshot: only events and sync
   * reports that existed at the cutoff are visible, and freshness is judged
   * against the cutoff rather than the current clock.
   */
  connectorDashboard(options: { windowDays?: number; asOf?: string } = {}): ConnectorDashboard {
    const asOf = options.asOf;
    if (!asOf) {
      return buildConnectorDashboard(this.listConnectors(), this.store.all(), {
        timezone: this.timezone,
        now: this.now,
        ...(options.windowDays !== undefined ? { windowDays: options.windowDays } : {}),
        syncReports: [...this.syncReports.values()],
        connectedSources: this.listConnectors()
          .filter((connector) => this.consent.isGranted(connector.id))
          .map((connector) => connector.id),
      });
    }
    const cutoffMs = Math.min(this.cutoffInstant(asOf), this.now());
    return buildConnectorDashboard(
      this.listConnectors(),
      this.store.all().filter((event) => this.beforeCutoff(event.occurredAt, asOf)),
      {
        timezone: this.timezone,
        now: () => cutoffMs,
        ...(options.windowDays !== undefined ? { windowDays: options.windowDays } : {}),
        syncReports: [...this.syncReports.values()].filter((report) =>
          this.atOrBeforeCutoff(report.finishedAt, asOf),
        ),
        connectedSources: this.listConnectors()
          .filter((connector) => this.consent.isGranted(connector.id))
          .map((connector) => connector.id),
      },
    );
  }

  // --- ANALYSE / DISCOVER -----------------------------------------------

  timeline(options: TimelineOptions = {}): Timeline {
    return buildTimeline(this.store.all(), options);
  }

  /**
   * The per-metric views for a current scan, advanced from the store's change
   * log when it can account for the gap and rebuilt when it cannot.
   *
   * The log is the ground truth for "what changed": inserts, updates (with
   * the row they replaced) and deletes are all recorded, so a metric's
   * aggregates are updated only when a change could alter its extracted rows.
   * When the log has compacted past the last analysed boundary — or the store
   * was reloaded — there is no honest delta, and the whole view is rebuilt.
   * That is the safe default: a full rebuild is always correct, merely slow.
   */
  private currentViews(events: readonly PulseEvent[], includeSensitive: boolean): MetricViews {
    const revision = this.store.revision;
    // A view built without sensitive rows can never serve a scan that wants
    // them (and vice versa), so the sensitivity mode is part of the key. The
    // overwhelmingly common scan excludes them; only that variant is kept.
    if (this.discoveryViews && this.viewsRevision === revision && !includeSensitive) return this.discoveryViews;

    if (this.discoveryViews && this.viewsRevision < revision && !includeSensitive) {
      const span = this.store.changesSince(this.viewsRevision);
      if (!span.overflow && span.changes.length > 0) {
        // A delete appears in the log as a delete with the row it removed, so
        // the same fold handles all three mutation kinds.
        this.discoveryViews.applyChanges(span.changes, this.registry, { includeSensitive: false });
        this.viewsRevision = revision;
        return this.discoveryViews;
      }
    }

    const views = new MetricViews(events, this.registry);
    if (!includeSensitive) {
      this.discoveryViews = views;
      this.viewsRevision = revision;
    }
    return views;
  }

  discover(
    options: {
      includeSensitive?: boolean;
      limit?: number;
      fdrLevel?: number;
      through?: string;
      /** Full-scan fallback: recompute everything, reusing nothing. */
      forceFull?: boolean;
    } = {},
  ): DiscoveryReport {
    this.analysisRunning = true;
    try {
      return this.runDiscovery(options);
    } finally {
      this.analysisRunning = false;
    }
  }

  private runDiscovery(
    options: {
      includeSensitive?: boolean;
      limit?: number;
      fdrLevel?: number;
      through?: string;
      forceFull?: boolean;
    },
  ): DiscoveryReport {
    const events = this.events({ includeSensitive: options.includeSensitive ?? false });
    // A `through` cut-off re-renders the past: what did the engine believe
    // given only the data available up to that moment?
    const through = options.through;
    const scanEvents = through ? events.filter((event) => event.occurredAt <= through) : events;
    // A historical scan is graded by the data that existed at the cutoff —
    // quality computed from the full current dataset would leak the future
    // into the replay's confidence grades.
    const qualities = through ? this.quality({ through }) : this.quality();
    // A historical `through` replay must never reuse current-state statistics
    // — the cache and the maintained views describe the present, and replaying
    // the past through them would leak the future into history. Replays build
    // their own views and stay cache-free.
    const cache = through ? undefined : this.discoveryCache;
    const views = through ? undefined : this.currentViews(scanEvents, options.includeSensitive ?? false);
    // Do the connected sources agree about what they are measuring? Computed
    // once per scan over exactly the events the scan analyses, so a finding can
    // never be cautioned about a disagreement that lived in data the scan did
    // not see. Cheap next to the scan and pure, so it is not cached.
    const sourceAgreement = buildSourceAgreementReport(scanEvents, this.registry);
    const report = discoverRelationships(scanEvents, {
      registry: this.registry,
      qualities,
      now: this.now,
      ...(cache ? { evaluationCache: cache } : {}),
      ...(options.forceFull ? { forceFull: true } : {}),
      ...(views ? { views } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(options.fdrLevel !== undefined ? { fdrLevel: options.fdrLevel } : {}),
      ...(this.negativeControlMetricIds.length ? { negativeControlMetricIds: this.negativeControlMetricIds } : {}),
      sourceAgreement,
    });
    report.findings = this.replication.annotate(report.findings);
    // Contradictions override replication status: a claim seen pointing both
    // ways is suspect, however often one side of it has been replicated.
    report.findings = this.contradictions.annotate(report.findings);
    this.cachedFindings = report.findings;
    // The rejection trail is evidence too: every question asked and declined,
    // with the question phrased as the engine asked it, for the evidence search.
    this.lastRejected = report.rejected.map(({ candidate, reason }) => ({
      kind: candidate.kind,
      question: candidate.question,
      outcomeMetricId: candidate.outcomeMetricId,
      exposureMetricId: candidate.exposureMetricId ?? null,
      reason,
    }));
    this.pauseContradictedHypotheses();
    // The library reads the same ledger as the evidence graph: a belief whose
    // pair is observed pointing both ways is withdrawn until an experiment
    // settles it. Reconcile on every scan, so the ledger's verdict is what
    // the UI shows and a cleared conflict restores the standing.
    this.causalLibrary.reconcileContradictions(
      new Set(
        this.contradictions.list().map((record) => relationshipSubject(record.outcomeMetricId, record.exposureMetricId)),
      ),
    );
    this.persistCausalLibrary();
    this.insightHistory.recordScan({
      at: new Date(this.now()).toISOString(),
      eventCount: scanEvents.length,
      findings: report.findings,
      rejected: report.rejected.map(({ candidate, reason }) => ({
        outcomeMetricId: candidate.outcomeMetricId,
        exposureMetricId: candidate.exposureMetricId ?? null,
        reason,
        question: candidate.question,
      })),
      totals: {
        findings: report.findings.length,
        rejected: report.rejected.length,
        familySize: report.familySize,
        familyCount: report.familyCount,
        expectedFalseDiscoveries: report.expectedFalseDiscoveries,
      },
    });
    this.persistInsightHistory();
    // Cached for monitoring reads: evidenceMetrics() and friends must be able
    // to report scan totals without triggering another scan.
    this.lastDiscoveryReport = report;
    // Record the successfully analysed boundary. A `through` replay re-renders
    // history and proves nothing about the present, so it never advances it.
    if (!through) {
      this.analysedRevision = this.store.revision;
      this.lastAnalysedAt = new Date(this.now()).toISOString();
      this.lastScanMode = report.evaluationsReused > 0 ? "incremental" : "full";
      this.analysedContextFingerprint = scanContextFingerprint(this.consent, qualities, this.registry);
    }
    return report;
  }

  /**
   * The analysis state the UI reads instead of guessing: what has been
   * analysed, what has changed underneath it, and whether a scan is running.
   *
   * `stale` means data or context moved since the last successful scan — the
   * caller should run `discover()` (cheap when little changed) before
   * presenting findings as current.
   */
  analysisState(): AnalysisState {
    const currentRevision = this.store.revision;
    const last = this.lastDiscoveryReport;
    const analysing = this.analysisRunning;
    const boundaryFingerprint = scanContextFingerprint(this.consent, this.quality(), this.registry);
    const contextChanged = boundaryFingerprint !== this.analysedContextFingerprint;
    const status: AnalysisState["status"] = analysing
      ? "analysing"
      : this.lastDiscoveryReport === null || contextChanged || currentRevision !== this.analysedRevision
        ? "stale"
        : "ready";
    return {
      status,
      analysedRevision: this.analysedRevision,
      currentRevision,
      lastAnalysedAt: this.lastAnalysedAt,
      lastMode: this.lastScanMode,
      candidatesEvaluated: last?.candidatesEvaluated ?? 0,
      candidatesReused: last?.evaluationsReused ?? 0,
      familiesRecomputed: last?.familyCount ?? 0,
      findingsCount: this.cachedFindings.length,
    };
  }

  /** The boundary a completed scan analysed — the incremental discovery checkpoint. */
  analysisBoundary(): ScanBoundary {
    return {
      revision: this.analysedRevision,
      eventCount: this.store.size,
      contextFingerprint: this.analysedContextFingerprint ?? scanContextFingerprint(this.consent, this.quality(), this.registry),
    };
  }

  /**
   * Writes the insight history through a serial queue. Every scan triggers a
   * persist and encryption is genuinely async, so without the queue two writes
   * could complete out of order and leave an older snapshot on disk.
   */
  private persistInsightHistory(): void {
    this.historyPersistQueue = this.historyPersistQueue
      .then(() => this.insightHistory.persist())
      .then(() => this.calibration.persist())
      .catch((error: unknown) => {
        console.error("Pulse: failed to persist insight history", error);
      });
  }

  /**
   * Lifts a finding into the personal causal hypothesis library. A finding
   * already cited there is a no-op, so rescans and reloads never duplicate.
   */
  promoteFindingToLibrary(finding: Finding): CausalLibraryEntry | null {
    const entry = this.causalLibrary.addFromFinding(finding);
    if (entry) this.persistCausalLibrary();
    return entry;
  }

  /** Serialised like the history, so racing encrypts cannot leave a stale blob. */
  private persistCausalLibrary(): void {
    this.libraryPersistQueue = this.libraryPersistQueue
      .then(() => this.causalLibrary.persist())
      .catch((error: unknown) => {
        console.error("Pulse: failed to persist causal hypothesis library", error);
      });
  }

  /** Serialised because the browser adapter encrypts the whole recommendation ledger. */
  private persistRecommendationValue(): void {
    this.recommendationPersistQueue = this.recommendationPersistQueue
      .then(async () => {
        if (this.value.revision <= this.recommendationPersistedRevision) return;
        await this.value.persist();
        this.recommendationPersistedRevision = this.value.revision;
      })
      .catch((error: unknown) => {
        console.error("Pulse: failed to persist recommendation value", error);
      });
  }

  findings(): Finding[] {
    return this.cachedFindings;
  }

  discoveryInbox(limit?: number): DiscoveryInboxItem[] {
    return buildDiscoveryInbox({
      findings: this.cachedFindings,
      recommendations: this.recommendations(),
      feedback: this.feedback,
      value: this.value,
      hypotheses: this.hypotheses.list(),
      history: this.insightHistory.history(),
      ...(limit !== undefined ? { limit } : {}),
    });
  }

  /** Re-runs selected statistical diagnostics without changing the finding ledger. */
  inspectStatistics(options: StatisticalInspectorOptions): StatisticalInspection {
    return buildStatisticalInspection(
      {
        events: this.events(),
        registry: this.registry,
        findings: this.cachedFindings,
        qualities: this.quality(),
      },
      options,
    );
  }

  /**
   * Evidence search: findings, the rejection trail, experiments and
   * hypotheses, ranked deterministically by how much of the query they
   * mention. Absence is inspectable — search is how you see that a metric
   * was checked and why it was not published.
   */
  search(query: string, options: { limit?: number } = {}): EvidenceHit[] {
    return searchEvidence(
      query,
      {
        findings: this.cachedFindings,
        rejected: this.lastRejected,
        hypotheses: this.hypotheses.list(),
        experiments: this.listDesigns(),
        experimentResults: this.experimentResultsList(),
        registry: this.registry,
      },
      options,
    );
  }

  /**
   * A finding that has been seen pointing both ways withdraws the hypotheses
   * derived from it: acting on conflicted evidence is how a personal tool does
   * harm. The withdrawal is reversible — a contradicted hypothesis may still
   * be tested, and a completed experiment moves it out of that state.
   */
  private pauseContradictedHypotheses(): void {
    const contradictedFindingIds = new Set(
      this.cachedFindings
        .filter((finding) => finding.replicationStatus === "contradicted")
        .map((finding) => finding.id),
    );
    for (const hypothesis of this.hypotheses.list()) {
      if (!hypothesis.originFindingId || !contradictedFindingIds.has(hypothesis.originFindingId)) continue;
      if (hypothesis.status === "contradicted" || hypothesis.status === "abandoned") continue;
      this.hypotheses.transition(
        hypothesis.id,
        "contradicted",
        `The originating finding (${hypothesis.originFindingId}) has been observed pointing both ways; the claim is withdrawn until an experiment settles it`,
      );
    }
  }

  // --- HYPOTHESISE / EXPERIMENT -----------------------------------------

  /** Turns every experiment-worthy finding into a tracked hypothesis. */
  proposeHypotheses(): Hypothesis[] {
    const proposed: Hypothesis[] = [];
    for (const finding of this.cachedFindings) {
      const hypothesis = this.hypotheses.proposeFromFinding(finding);
      if (hypothesis) proposed.push(hypothesis);
    }
    return proposed;
  }

  designExperiment(hypothesisId: string, options: Omit<DesignOptions, "now">): ExperimentDesign {
    const hypothesis = this.hypotheses.get(hypothesisId);
    if (!hypothesis) throw new Error(`Unknown hypothesis: ${hypothesisId}`);
    const design = designExperiment(hypothesis, { ...options, now: this.now });
    return this.registerDesign(hypothesis, design);
  }

  designExperimentFromTemplate(
    hypothesisId: string,
    templateId: string,
    options: Omit<ExperimentTemplateOptions, "now">,
  ): ExperimentDesign {
    const hypothesis = this.hypotheses.get(hypothesisId);
    if (!hypothesis) throw new Error(`Unknown hypothesis: ${hypothesisId}`);
    const design = instantiateExperimentTemplate(hypothesis, templateId, { ...options, now: this.now });
    return this.registerDesign(hypothesis, design);
  }

  listExperimentTemplates(): ExperimentTemplate[] {
    return listExperimentTemplates();
  }

  /**
   * One-click replication (P1 #13). Clones an analysed run, sized from the
   * effect that run actually observed rather than the original prediction,
   * and puts its hypothesis back under test. The original is excluded from
   * the scheduling checks — a replication necessarily repeats its metric and
   * slot — but a clash with any *other* live run still refuses it.
   */
  replicateExperiment(
    designId: string,
    options: { startDate?: string; seed?: string } = {},
  ): ExperimentDesign {
    const original = this.experimentLayer.getDesign(designId);
    if (!original) throw new Error(`Unknown experiment: ${designId}`);
    const result = this.experimentLayer.getResult(designId);
    if (!result) {
      throw new Error(`Experiment ${designId} must be analysed before it can be replicated`);
    }
    if (!Number.isFinite(result.observedEffect) || result.observedEffect === 0) {
      throw new Error(
        `Experiment ${designId} reported no observed effect, so there is nothing to size a replication from`,
      );
    }
    const hypothesis = this.hypotheses.get(original.hypothesisId);
    if (!hypothesis) throw new Error(`Unknown hypothesis: ${original.hypothesisId}`);

    const design = replicateDesign(original, {
      startDate: options.startDate ?? addDays(original.endDate, 1),
      observedEffect: result.observedEffect,
      ...(options.seed === undefined ? {} : { seed: options.seed }),
      now: this.now,
    });
    const registered = this.registerDesign(hypothesis, design, { ignoreDesignIds: [original.id] });
    // The original run already moved the hypothesis to a terminal state; the
    // replication is what puts it back under test.
    if (hypothesis.status !== "testing") {
      this.hypotheses.transition(hypothesis.id, "testing", `Replication ${registered.id} designed`);
    }
    return registered;
  }

  private registerDesign(
    hypothesis: Hypothesis,
    design: ExperimentDesign,
    options: { ignoreDesignIds?: readonly string[] } = {},
  ): ExperimentDesign {
    const ignored = new Set(options.ignoreDesignIds ?? []);
    const scheduled = this.listDesigns().filter((entry) => !ignored.has(entry.id));
    // The calendar is a scheduler, not a to-do list: a run that shares days
    // with a live same-metric run is refused before it can start, so the
    // metric is never measured under two conditions at once (P1 #9).
    const overlaps = findSameMetricOverlaps(scheduled, design);
    if (overlaps.length > 0) {
      throw new ExperimentConflictError(design, overlaps);
    }
    // Two runs may measure different metrics and still be unfollowable if they
    // assign the same behaviour slot on the same day (P1 #10).
    const exclusive = findMutuallyExclusiveOverlaps(scheduled, design);
    if (exclusive.length > 0) {
      throw new MutuallyExclusiveConflictError(design, exclusive);
    }
    // Registration is the layer's job: it stores the design, freezes its
    // pre-registration fingerprint, opens the version ledger and queues the
    // vault write, so a design can never exist in memory only.
    this.experimentLayer.registerDesign(design, localDate(this.now(), this.timezone));
    this.hypotheses.linkExperiment(hypothesis.id, design.id);
    if (hypothesis.status === "proposed") {
      this.hypotheses.transition(hypothesis.id, "testing", `Experiment ${design.id} designed`);
    }
    return design;
  }

  getDesign(id: string): ExperimentDesign | undefined {
    return this.experimentLayer.getDesign(id);
  }

  listDesigns(): ExperimentDesign[] {
    return this.experimentLayer.listDesigns();
  }

  /**
   * Persists every queued store (insight history, calibration, collections).
   * Write-through ledgers (predictions, Forq outcomes) have nothing to flush.
   * Call before page unload or after bulk operations.
   */
  async flush(): Promise<void> {
    const run = async (): Promise<void> => {
      await this.insightHistory.persist();
      await this.calibration.persist();
      await this.insightCollections.persist();
      // The experiment layer has its own serial queue for designs and verdicts.
      // Flushing it here keeps a just-registered design from being lost when
      // the user navigates away before the queue has drained.
      await this.experimentLayer.flush();
      // Which sources are connected decides whether anything is collected at
      // all, so it flushes with the rest rather than only on its own queue.
      await this.consent.persist();
    };
    this.historyPersistQueue = this.historyPersistQueue.then(run);
    return this.historyPersistQueue;
  }

  /** MEASURE: analyses a run and moves its hypothesis to a terminal state. */
  analyseExperiment(designId: string): ExperimentResult {
    const design = this.experimentLayer.getDesign(designId);
    if (!design) throw new Error(`Unknown experiment: ${designId}`);
    // Pre-registration check: the stored design must still match the
    // fingerprint frozen when it was registered. An edited protocol is a
    // protocol violation, never a silent amendment of a running experiment.
    const lock = this.experimentLayer.lockFor(designId);
    if (lock) assertUnchanged(design, lock);
    const hypothesis = this.hypotheses.get(design.hypothesisId);

    const qualities = this.quality();
    const result = analyseExperiment(design, this.store.all(), {
      registry: this.registry,
      predictedEffect: hypothesis?.predictedEffect ?? 0.4,
      dataQuality: qualities.length ? Math.min(...qualities.map((quality) => quality.score)) : 0.8,
      now: this.now,
    });
    // The deviation reading travels with the result so the UI can show the
    // run's discipline next to its effect — a verdict is not just the number.
    // It merges what the analysis proved from the schedule (missed days,
    // out-of-window sessions, sessions on no-condition days) with what the
    // person reported (a condition followed on the wrong day, which no metric
    // observation can see). Reporting only the human entries let a run with no
    // complaints describe itself as a run with no deviations.
    const mergedDeviations = mergeDeviationEntries(
      this.experimentLayer.deviations.list(design.id),
      result.deviations ?? [],
    );
    result.governance = deviationReport(
      mergedDeviations,
      design,
      extendedAssignments(design, result.effectiveEndDate ?? design.endDate),
    );
    this.experimentLayer.putResult(result);

    // A contradicted hypothesis is still allowed to run its experiment: a
    // controlled test is exactly what settles a conflicted observational claim.
    if (hypothesis && (hypothesis.status === "testing" || hypothesis.status === "contradicted")) {
      const next =
        result.verdict === "supported" ? "supported" : result.verdict === "refuted" ? "refuted" : "inconclusive";
      this.hypotheses.transition(hypothesis.id, next, result.summary);
    }
    // The experiment's verdict advances the origin finding's replication status.
    if (hypothesis?.originFindingId) {
      this.replication.recordExperimentResult(
        hypothesis.originFindingId,
        result.verdict,
        design.replicatedFromDesignId ? `replication of ${design.replicatedFromDesignId}` : undefined,
      );
      // And it is a calibration data point: this confidence grade, resolved
      // against reality. The ledger answers "how often has 'high' meant
      // high?" — the question every grade implicitly promises to answer.
      this.calibration.record({
        grade: result.confidence.level,
        claimId: hypothesis.originFindingId,
        resolvedAs:
          result.verdict === "supported" ? "held" : result.verdict === "refuted" ? "reversed" : "unclear",
        at: new Date(this.now()).toISOString(),
      });
    }
    // And it lands in the causal library under the belief it tested, moving
    // that belief's standing when the verdict is decisive.
    this.causalLibrary.recordExperimentResult(result, hypothesis ?? null);
    this.persistCausalLibrary();
    return result;
  }

  experimentResultsList(): ExperimentResult[] {
    return this.experimentLayer.listResults();
  }

  /**
   * Records a protocol deviation against a live run. The ledger is the only
   * write path — the analysis reads it, so a deviation logged late still
   * reaches the next verdict's governance note.
   *
   * `reason` is the answer the person gave, when the entry came from a
   * reported missing day. It is what lets the panel show that answer again
   * instead of asking a second time, and it is what makes a reported entry
   * unique per day: changing your mind replaces the day's reason rather than
   * adding a second one that would count the day twice.
   */
  recordDeviation(input: {
    designId: string;
    date: string;
    kind: DeviationEntry["kind"];
    reason?: string;
    detail?: string;
  }): DeviationEntry {
    return this.experimentLayer.recordDeviation(input);
  }

  /** One design's (or every design's) protocol deviations, oldest first. */
  listDeviations(designId?: string): DeviationEntry[] {
    return this.experimentLayer.listDeviations(designId);
  }

  /** The reason a person gave for one missing day, when they have given one. */
  reasonForMissingDay(designId: string, date: string): string | undefined {
    return this.experimentLayer.reasonForMissingDay(designId, date);
  }

  /** Every stored revision of one experiment design, oldest first. */
  experimentVersionHistory(designId: string) {
    return this.experimentLayer.versionHistory(designId);
  }

  /**
   * Fixed-effect meta-analysis across a hypothesis's repeated runs. Returns
   * null below two runs: pooling one number with itself is theatre, not
   * evidence, and the honest answer for k=1 is the run itself.
   */
  metaAnalysis(hypothesisId: string): MetaAnalysis | null {
    const runs: MetaRun[] = this.experimentResultsList()
      .filter((result) => result.hypothesisId === hypothesisId)
      .map((result) => ({
        experimentId: result.experimentId,
        observedEffect: result.observedEffect,
        differenceCi: result.differenceCi,
        comparison: { effect: { ci: result.comparison?.effect?.ci ?? null } },
      }));
    if (runs.length < 2) return null;
    return metaAnalyse(runs, { label: hypothesisId });
  }

  // --- RECOMMEND --------------------------------------------------------

  recommendations(limit?: number): Recommendation[] {
    const ranked = rankRecommendations(this.cachedFindings, this.experimentResultsList(), {
      registry: this.registry,
      feedback: this.feedback,
      value: this.value,
      now: this.now,
      today: localDate(this.now(), this.timezone),
      ...(limit !== undefined ? { limit } : {}),
    });
    for (const recommendation of ranked) this.value.recommended(recommendation.id, recommendation);
    this.persistRecommendationValue();
    return ranked;
  }

  // --- RECOMMENDATION VALUE ----------------------------------------------

  recommendationFunnel() {
    return this.value.funnel();
  }

  acceptRecommendation(id: string): void {
    this.value.accepted(id);
    this.persistRecommendationValue();
  }

  followRecommendation(id: string): void {
    this.value.followed(id);
    this.persistRecommendationValue();
  }

  respondToRecommendation(id: string, response: RecommendationResponse, note?: string): void {
    this.value.respond(id, response, undefined, note);
    this.persistRecommendationValue();
  }

  recordRecommendationOutcome(
    id: string,
    helped: boolean,
    note?: string,
    options: { window?: { from: string; to: string } | null; uncertainty?: string | null; adherence?: number | null; observedOutcome?: string | null } = {},
  ): void {
    this.value.recordOutcome(id, helped, note, options);
    this.persistRecommendationValue();
  }

  /** Direct aggregate adherence update for a recommendation (for example, 5/7 days). */
  setRecommendationAdherence(id: string, adherence: number): void {
    if (!this.value.valueOf(id)) return;
    this.value.setAdherenceScore(id, adherence);
    this.persistRecommendationValue();
  }

  /**
   * Records one follow-through observation: did the person actually do the
   * thing the recommendation asked for?
   *
   * This is the **feasibility channel** (channel 2 of the learning policy),
   * and it had no way in. The engine computes a feasibility multiplier from
   * the follow-through rate, the ranker applies it, and the caveat it writes
   * — "Pulse re-ordered this suggestion from whether you followed through on
   * it" — could never appear, because nothing could record a follow-through.
   *
   * It is deliberately separate from the *outcome* channel: "I did it" and
   * "it helped" are different facts, and conflating them is exactly what the
   * `RecommendationValueTracker` exists to prevent. The UI asks them as two
   * separate questions.
   */
  recordRecommendationAdherence(id: string, followed: boolean, detail?: string): void {
    this.value.recordAdherence(id, followed, detail);
    this.persistRecommendationValue();
  }

  recordRecommendationEvidence(
    id: string,
    evidence: Omit<RecommendationEvidenceUpdate, "recordedAt">,
  ): void {
    this.value.recordEvidence(id, evidence);
    this.persistRecommendationValue();
  }

  // --- EXPERIMENT CALENDAR -------------------------------------------------

  /**
   * The experiment calendar.
   *
   * Two things are computed here rather than by the caller, because both need
   * the live event store and this is the only place that has it:
   *
   * - **Adaptive end dates (P1 #4).** A scheduled end is a guess about how fast
   *   the person records sessions. The projection re-derives the end from the
   *   observed rate, so a slow run extends (never early, hard-capped) instead
   *   of quietly ending short of its planned sample.
   * - **Live stopping decisions (P1 #5).** A pre-registered rule can prove a
   *   run cannot answer its question — conditional power below the futility
   *   floor, projected adherence below the floor with no recovery left, or the
   *   worst source's quality collapsed. Evaluating them here is what stops a
   *   doomed run burning its remaining length collecting data that never could
   *   have answered anything.
   *
   * Nothing is spontaneous: only rules stored on the design at registration are
   * consulted, so a rule that appears after the run started has no voice.
   */
  calendar(): ExperimentCalendar {
    const today = localDate(this.now(), this.timezone);
    const events = this.store.all();
    const results = this.experimentResultsList();
    const analysed = new Set(results.map((result) => result.experimentId));

    const projectedEnds = new Map<string, string>();
    const stoppingByDesign = new Map<string, StopDecision>();

    for (const design of this.listDesigns()) {
      // A finished run is the analysis's job, not a projection's: re-projecting
      // an analysed design would rewrite history.
      if (analysed.has(design.id)) continue;
      const definition = this.registry.require(design.targetMetricId);
      const observationDates = observationsFor(events, definition).map((observation) =>
        assignmentDateForOutcome(design, observation.localDate),
      );
      projectedEnds.set(design.id, adaptiveEndDate(design, observationDates, today));

      const stop = evaluateStopping(design, events, { registry: this.registry, today, timezone: this.timezone, nowMs: this.now() });
      if (stop) stoppingByDesign.set(design.id, stop);
    }

    return buildCalendar(this.listDesigns(), results, today, projectedEnds, stoppingByDesign);
  }

  // --- LEARN ------------------------------------------------------------

  knowledgeGraph(): KnowledgeGraph {
    return buildKnowledgeGraph({
      definitions: this.registry.list(),
      findings: this.cachedFindings,
      hypotheses: this.hypotheses.list(),
      experiments: this.experimentResultsList(),
    });
  }

  // --- LEARN (personal evidence graph) ----------------------------------

  /** Records a belief the person holds, optionally linked to engine evidence. */
  recordClaim(input: AuthoredClaimInput): ClaimNode {
    const claim = buildClaimNode(input, this.now);
    this.authoredClaims.set(claim.id, claim);
    return claim;
  }

  /** "What do I believe, and what is the evidence?" */
  evidenceGraph(): EvidenceGraph {
    return buildEvidenceGraph({
      findings: this.cachedFindings,
      hypotheses: this.hypotheses.list(),
      experiments: this.experimentResultsList(),
      authored: [...this.authoredClaims.values()],
      contradictions: this.contradictions.list(),
      now: this.now,
    });
  }

  /** Read-only, versioned access to the current personal evidence graph. */
  personalEvidence(): PersonalEvidenceApi {
    return createPersonalEvidenceApi(() => this.evidenceGraph(), this.now, {
      fullExport: (options) => this.export(options),
      researchExport: (options) => this.researchExport(options),
    });
  }

  /** @deprecated Use personalEvidence() for the stable public entry point. */
  personalEvidenceApi(): PersonalEvidenceApi {
    return this.personalEvidence();
  }

  weeklyBrief(weekOf?: string): WeeklyBrief {
    return buildWeeklyBrief({
      registry: this.registry,
      weekOf: weekOf ?? localDate(this.now(), this.timezone),
      events: this.store.all(),
      findings: this.cachedFindings,
      recommendations: this.recommendations(),
      experiments: this.experimentResultsList(),
      // Withdrawals are reported the week they happen, straight from the
      // library's standing history, in the person's own timezone.
      causalEntries: this.causalLibrary.list(),
      timezone: this.timezone,
      qualities: this.quality(),
      now: this.now,
    });
  }

  todayBrief(): TodayBrief {
    return buildTodayBrief({
      registry: this.registry,
      today: localDate(this.now(), this.timezone),
      events: this.store.all(),
      findings: this.cachedFindings,
      recommendations: this.recommendations(),
      qualities: this.quality(),
      timezone: this.timezone,
      now: this.now,
    });
  }

  ask(question: string): Answer {
    return ask(question, this.askContext());
  }

  /**
   * Ask with the optional classifier.dev semantic fallback.
   *
   * Only meaningful once `setClassifier` has installed a client, which happens
   * solely from an explicit user consent in Settings. With no client this is
   * byte-for-byte the same answer as `ask` and makes no network call.
   */
  async askWithClassifier(question: string): Promise<Answer> {
    return askWithClassifier(question, this.askContext());
  }

  /** The single place an AskContext is built, so both ask paths stay in step. */
  private askContext(): AskContext {
    return {
      events: this.events(),
      registry: this.registry,
      findings: this.cachedFindings,
      recommendations: this.recommendations(),
      hypotheses: this.hypotheses.list(),
      today: localDate(this.now(), this.timezone),
      weeklyBriefHeadline: this.weeklyBrief().headline,
      classifier: this.classifier ?? undefined,
    };
  }

  // --- ORGANISE ---------------------------------------------------------

  createInsightCollection(title: string) {
    return this.insightCollections.create(title);
  }

  renameInsightCollection(id: string, title: string) {
    return this.insightCollections.rename(id, title);
  }

  addFindingToInsightCollection(collectionId: string, finding: Finding) {
    return this.insightCollections.addInsight(collectionId, ReplicationLedger.signature(finding));
  }

  removeInsightFromCollection(collectionId: string, signature: string) {
    return this.insightCollections.removeInsight(collectionId, signature);
  }

  deleteInsightCollection(id: string): boolean {
    return this.insightCollections.delete(id);
  }

  // --- LONGITUDINAL & PROVENANCE --------------------------------------

  longitudinalDiagnostics(): LongitudinalDiagnostics {
    return diagnoseLongitudinal(this.store.all(), {
      syncReports: [...this.syncReports.values()],
      connectors: this.listConnectors(),
      connectedSources: this.listConnectors().filter((c) => this.consent.isGranted(c.id)).map((c) => c.id),
      timezone: this.timezone,
      now: this.now,
    });
  }

  explainFinding(findingId: string): ProvenanceExplanation | null {
    const finding = this.cachedFindings.find((f) => f.id === findingId);
    if (!finding) return null;
    return explainFinding(finding, {
      events: this.store.all(),
      registry: this.registry,
      qualities: this.quality(),
      dashboard: this.connectorDashboard(),
    });
  }

  explainRecommendation(recommendationId: string): ProvenanceExplanation | null {
    const rec = this.recommendations().find((r) => r.id === recommendationId);
    if (!rec) return null;
    const finding = rec.sourceKind === "finding" ? this.cachedFindings.find((f) => f.id === rec.sourceId) ?? null : null;
    const findingExpl = finding ? this.explainFinding(finding.id) : null;
    return explainRecommendation(rec, findingExpl);
  }

  /**
   * Narrative rewrite through the configured language model. The numeric
   * guard always applies downstream: whatever the model returns may only
   * rephrase numbers this engine actually computed, and any failure — no
   * model, network error, refusal, invented figure — degrades to the
   * deterministic copy. AI here is a phrasing upgrade, never an authority.
   */
  narrate(request: NarrativeRequest): Promise<NarrativeResult> {
    return narrate(request, this.aiModel ?? undefined);
  }

  /**
   * Runtime AI reconfiguration — the Settings UI's write path for the
   * OFFLINE / BYOK / LOCAL choice. Passing null returns to deterministic
   * output immediately; nothing else about the engine changes.
   */
  setAiModel(model: LanguageModel | null): void {
    this.aiModel = model;
  }

  /**
   * Installs (or removes, with null) the Ask classifier. Driven by the
   * Settings consent; passing null is how the user revokes it.
   */
  setClassifier(client: ClassifierClient | null): void {
    this.classifier = client;
  }

  /**
   * The saved AI mode and key, if any.
   *
   * The record lives wherever the vault put it: the real vault encrypts it
   * with the passphrase, and the demo keeps its own copy in its own
   * namespace so it can never overwrite a real user's settings.
   */
  async aiSettings(): Promise<AiSettings> {
    return loadAiSettings(this.aiSettingsStore);
  }

  /** Writes the AI settings record — a provider key included — to the vault. */
  async saveAiSettings(settings: AiSettings): Promise<void> {
    await saveAiSettings(settings, this.aiSettingsStore);
  }

  /**
   * Installs whatever the user configured. With no saved settings (or
   * mode=offline) this leaves the engine fully deterministic.
   */
  async applyAiSettings(): Promise<void> {
    await applySavedAi(this, this.aiSettingsStore);
  }

  /**
   * Answers the six outcome questions over every sealed Forq record: did
   * Forq save money, do pantry-first meals get cooked, which recommendations
   * waste less, does batch cooking save time, are cook-time estimates
   * accurate, and what predicts a skipped meal. Sections below their
   * minimum-sample floors come back null rather than as confident noise.
   */
  forqInsights(): ForqOutcomeReport {
    return forqOutcomeReport(this.forqOutcomes.list());
  }

  /** The pre-registered protocol this study runs under. */
  studyProtocol(): ProtocolDoc {
    return STUDY_PROTOCOL;
  }

  /** The protocol's tamper seal — changes if measurement rules ever change. */
  studyFingerprint(): string {
    return protocolFingerprint();
  }

  /** Where the longitudinal study stands: phase, frozen checkpoints, chain screening. */
  studyStatus(): StudyStatus {
    return this.study.status(this);
  }

  /**
   * Phase-3 cascade screening: does the evidence support
   * exercise → sleep → readiness → study duration → accuracy as a chain,
   * rather than only a raw first↔last correlation?
   */
  chainAnalysis(chain?: readonly string[]): ReturnType<typeof chainAnalysis> {
    return chainAnalysis(this, chain);
  }

  /**
   * Layered confidence for a relationship: source, event, metric-coverage,
   * timestamp-alignment, statistical, confounder, replication and action
   * layers, each from the subsystem that owns it — instead of one blended
   * label that hides where the doubt lives.
   */
  relationshipConfidence(
    options: { outcomeMetricId: string; exposureMetricId: string; windowDays?: number },
  ): ReturnType<typeof computeRelationshipConfidence> {
    return computeRelationshipConfidence(this, options);
  }

  /**
   * Pulse graded on its own performance: prediction accuracy, recommendation
   * outcomes, insight replication and experiment yields, broken down per
   * subsystem with conservative grades and explicit recommend/no-recommend
   * gates. Epistemic honesty as an interface.
   */
  selfAssessment(): SelfAssessment {
    return selfAssess(this);
  }

  /**
   * What the last scan could actually have found.
   *
   * A true negative and a blind scan look identical to a user, and that is the
   * most dangerous ambiguity this product has: it enforces an effect-size
   * floor, corrects across a family of questions and holds data out for
   * replication, so on a few weeks of data the honest output is often
   * "nothing" — which is also what a broken product shows. This states, per
   * outcome, the smallest effect the available days could have detected, so
   * "no effect found" can be told apart from "no effect was visible".
   */
  scanSensitivity(): ScanSensitivity {
    return assessScanSensitivity(this.store.all(), this.registry, {
      effectFloor: this.discover().effectFloor,
    });
  }

  /**
   * Automatically computes the outcome for a preregistered recommendation
   * using the frozen ExpectedOutcomeTarget and the event store. Does NOT
   * trust caller-supplied baseline/observed values — reads the store directly.
   *
   * Returns null when there is no accepted evaluable target. When the target
   * exists but the windows are still too thin, returns an unevaluable result
   * without advancing the recommendation to "measured".
   */
  async evaluateRecommendationOutcome(recommendationId: string): Promise<OutcomeEvaluationResult | null> {
    const value = this.value.valueOf(recommendationId);
    if (!value?.expectedOutcomeTarget?.evaluable) return null;
    if (!value.acceptedAt) return null;

    const target = value.expectedOutcomeTarget;
    const evaluation = evaluateOutcomeFromStore(this, {
      targetMetricId: target.targetMetricId,
      direction: target.direction,
      minimumMeaningfulEffect: target.minimumMeaningfulEffect,
      acceptedAt: value.acceptedAt,
      evaluationWindowDays: target.evaluationWindowDays,
      baselineWindowDays: target.baselineWindowDays,
      timezone: this.timezone,
      now: this.now,
    });

    // "Insufficient data" is a diagnostic state, not a measurement. Filing it
    // as channel 3 would inflate the funnel and teach the ranking from nulls.
    if (!evaluation.evaluable) return evaluation;

    // Preserve the deterministic evaluator's provenance verbatim: sample
    // counts, metric-definition version, quality score and evaluator version.
    this.value.recordMeasuredOutcomeRecord(recommendationId, evaluation.record);
    this.persistRecommendationValue();
    return evaluation;
  }

  /** Attaches an actual ExperimentResult snapshot to a recommendation. */
  attachExperimentEvidence(recommendationId: string, designId: string): void {
    const result = this.experimentLayer.getResult(designId);
    if (!result) return;
    this.value.recordExperimentEvidence(recommendationId, result);
    this.persistRecommendationValue();
  }

  evidenceMetrics(): EvidenceMetrics {
    // Reads the cached last scan: calling evidenceMetrics() must never
    // truncate `cachedFindings` via a limited re-run, add an insight-history
    // scan, extend the rejection trail, or move any ledger.
    const report = this.lastDiscoveryReport;
    const inbox = this.discoveryInbox();
    const retired = inbox.filter((i) => i.state === "retired").length;
    return buildEvidenceMetrics({
      findings: this.cachedFindings,
      replication: this.replication.list(),
      contradictions: this.contradictions.list(),
      inboxTotal: inbox.length,
      retiredCount: retired,
      value: this.value,
      designs: this.listDesigns(),
      results: this.experimentResultsList(),
      syncReports: [...this.syncReports.values()],
      connectedCount: this.listConnectors().filter((c) => this.consent.isGranted(c.id)).length,
      familySize: report?.familySize ?? this.cachedFindings.length,
      expectedFalseDiscoveries: report?.expectedFalseDiscoveries ?? 0,
    });
  }

  reconciledEvents(options: { sourcePrecedence?: readonly SourceId[] } = {}): ReturnType<typeof reconcileEvents> {
    return reconcileEvents(this.store.all(), {
      sourcePrecedence: options.sourcePrecedence,
      connectedSources: this.listConnectors().filter((c) => this.consent.isGranted(c.id)).map((c) => c.id),
    });
  }

  /**
   * Selective deletion, confirmation-first by construction. The filter is
   * evaluated twice on purpose: callers show `summariseSelection(matching)`
   * before committing, so the user confirms exactly what will go — a typo in
   * a filter must narrow the deletion, never widen it.
   */
  async deleteEvents(
    filter: SelectionFilter,
  ): Promise<{ summary: SelectionSummary; removed: number }> {
    const { matching } = selectEvents(this.store.all(), filter);
    const summary = summariseSelection(matching);
    const removed = await this.store.deleteByIds(matching.map((event) => event.dedupeKey));
    return { summary, removed };
  
  }

  /**
   * Ingests a sibling app's Pulse Event Protocol export (V1). The envelope
   * is validated first; valid records flow through the standard ingest
   * pipeline (dedupe, local-date derivation, provenance), invalid ones are
   * rejected WITH their issues rather than silently dropped - an app update
   * that breaks the contract shows up here, loudly.
   */
  async ingestProtocolExport(
    exportValue: unknown,
    options: { ingestMode?: "live" | "backfill"; timezone?: string } = {},
  ): Promise<ProtocolIngestResult> {
    const { issues, eventIssues } = validateExport(exportValue);
    if (!Array.isArray((exportValue as { events?: unknown })?.events)) {
      throw new Error(`Protocol export rejected: ${issues.join("; ") || "events must be an array"}`);
    }
    const envelope = exportValue as PulseEventExportV1;
    if (envelope.protocol !== EXPORT_PROTOCOL || envelope.exportVersion !== EXPORT_VERSION) {
      throw new Error(`Protocol export rejected: ${issues.join("; ")}`);
    }
    const timezone = options.timezone ?? this.timezone;
    const accepted: string[] = [];
    const duplicates: string[] = [];
    const rejected: { id: string; issues: string[] }[] = [];
    const syncId = `protocol-${envelope.app}-${Date.parse(envelope.generatedAt) || Date.now()}`;

    for (const [index, record] of envelope.events.entries()) {
      const recordIssues = eventIssues.get(index) ?? validatePulseEventV1(record);
      if (recordIssues.length > 0) {
        rejected.push({ id: String((record as { id?: unknown })?.id ?? `#${index}`), issues: recordIssues });
        continue;
      }
      const v1 = record as PulseEventV1;
      const event = normaliseEvent(toRawEventInput(v1), {
        connectorId: v1.source,
        connectorVersion: v1.sourceVersion,
        syncId,
        ingestMode: options.ingestMode ?? "live",
        timezone,
      });
      const put = await this.store.put([event]);
      if (put.inserted > 0 || put.updated > 0) accepted.push(v1.id);
      else if (put.duplicates > 0) duplicates.push(v1.id);
    }
    return {
      app: String(envelope.app),
      appVersion: String(envelope.appVersion),
      generatedAt: String(envelope.generatedAt),
      offered: envelope.events.length,
      accepted: accepted.length,
      duplicates: duplicates.length,
      rejected,
      storedIds: accepted,
    };
  }

  // --- PRIVACY ----------------------------------------------------------

  /**
   * The shareable form of the data: de-identified, statistics-first, with no
   * raw events or free text. Same consent rules as the full export — sensitive
   * sources are excluded unless asked for by name.
   */
  researchExport(options: { includeSensitive?: boolean } = {}): ResearchExport {
    return buildResearchExport(this.store, this.consent, {
      ...options,
      now: this.now,
      timezone: this.timezone,
      findings: this.cachedFindings,
      qualities: this.quality(),
      experimentDesigns: this.listDesigns(),
      experimentResults: this.experimentResultsList(),
      hypotheses: this.hypotheses.list(),
      insightHistory: this.insightHistory.history(),
    });
  }

  export(options: { includeSensitive?: boolean } = {}): PulseExport {
    return buildExport(this.store, this.consent, {
      ...options,
      now: this.now,
      findings: this.cachedFindings,
      hypotheses: this.hypotheses.list(),
      experimentDesigns: this.listDesigns(),
      experimentResults: this.experimentResultsList(),
      feedback: this.feedback.list(),
      replication: this.replication.list(),
      contradictions: this.contradictions.list(),
      recommendationValue: this.value.list(),
      insightHistory: this.insightHistory.snapshot(),
      rejected: this.lastRejected,
      insightCollections: this.insightCollections.list(),
      causalLibrary: this.causalLibrary.snapshot(),
    });
  }

  /** Revokes consent, deletes the data, and drops any findings that relied on it. */
  async forgetSource(source: SourceId): Promise<DeletionReport> {
    const report = await deleteSource(this.store, this.consent, source, {
      findings: this.cachedFindings,
      hypotheses: this.hypotheses.list(),
    }, this.now);
    const invalidated = new Set(report.invalidatedFindings);
    this.cachedFindings = this.cachedFindings.filter((finding) => !invalidated.has(finding.id));
    const keepFindingIds = new Set(this.cachedFindings.map((finding) => finding.id));
    this.replication.prune(keepFindingIds);
    this.contradictions.prune(keepFindingIds);
    // A finding built on deleted data is unverifiable; so is its history, and
    // so is the library evidence it supplied. Drain the queues first so no
    // in-flight write lands after the prune.
    await this.historyPersistQueue;
    this.insightCollections.prune(new Set(this.cachedFindings.map((finding) => ReplicationLedger.signature(finding))));
    this.insightHistory.pruneBySources([source]);
    await this.insightHistory.persist();
    await this.libraryPersistQueue;
    this.causalLibrary.pruneEvidence(new Set(report.invalidatedFindings), new Set(report.invalidatedHypotheses));
    await this.causalLibrary.persist();
    await this.insightCollections.persist();
    this.value.pruneBySource(source);
    this.persistRecommendationValue();
    await this.recommendationPersistQueue;
    const deletedMetricIds = this.registry.list().filter((definition) => sourcesOf(definition).includes(source)).map((definition) => definition.id);
    this.feedback.pruneByMetrics(deletedMetricIds, report.invalidatedFindings);
    await this.feedback.persist();
    this.syncReports.delete(source);
    // Two entries, because two different things happened and one label would
    // hide one of them: the permission to read the source was withdrawn, and
    // the data that had been read was destroyed. The second carries the count
    // so "deleted" is a quantity the user can check, not an adjective.
    this.recordAudit("consent.revoked", { kind: "source", id: String(source) });
    this.recordAudit("source.deleted", { kind: "source", id: String(source) }, { count: report.eventsDeleted });
    await this.flushAudit();
    return report;
  }
}






