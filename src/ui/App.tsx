/**
 * The Pulse UI shell.
 *
 * Deliberately thin. Every number rendered here was computed by the engine;
 * this layer chooses what to show and in what order, and nothing else. That
 * separation is what lets the entire analytic stack be tested without a DOM.
 *
 * The evidence view leads, not a dashboard: the first thing on screen is what
 * Pulse believes and why, with the caveats attached rather than buried.
 *
 * What lives here is the shell itself: the tab model, the primary/secondary
 * navigation, the state App owns across views, and the panels that are specific
 * to it. Tab bodies that stand on their own have been moved to `./panels/` so
 * this file stays the shell rather than becoming the application.
 */

import { useCallback, useEffect, useMemo, useState } from "react";
import type { Pulse } from "../pulse.js";
import type { Finding } from "../discovery/finding.js";
import type { InsightChange, InsightScanRecord } from "../history/insight-history.js";
import type { MetricRegistry } from "../metrics/registry.js";
import type { RejectedClaim } from "../search/evidence-search.js";
import type { RecommendationResponse } from "../recommendations/value.js";
import { relationshipSubject } from "../discovery/relationship.js";
import { derivePeriods } from "../experiments/design.js";
import { FindingCard, REPLICATION_LABEL, type CardLayers } from "./FindingCard.js";
import { EvidencePanel } from "./EvidencePanel.js";
import { LibraryPanel } from "./LibraryPanel.js";
import { ProductTrustPanel, type FeedbackAction } from "./ProductTrustPanel.js";
import { StatisticalInspector } from "./StatisticalInspector.js";
import { AiSettingsSection } from "./AiSettings.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { AccountSettingsSection } from "./AccountSettings.js";
import { ImportPanel } from "./import/ImportPanel.js";
import { TimelinePanel } from "./panels/TimelinePanel.js";
import { TodayPanel } from "./panels/TodayPanel.js";
import { OnboardingPanel } from "./panels/OnboardingPanel.js";
import { assessReadiness } from "../reports/readiness.js";
import { AskPanel } from "./panels/AskPanel.js";
import { SourcesPanel } from "./panels/SourcesPanel.js";
import { EVIDENCE_HIT_LABEL } from "../search/evidence-search.js";
import { deviationDetailForReason, deviationLedgerKindForReason, type MissingDataReason } from "../experiments/data-quality.js";
import type { ProvenanceExplanation } from "../provenance/explain.js";

// "evidence" is the evidence graph; the searchable trail of findings and
// declined questions is its own tab so neither view has to give way.
export type TabId =
  | "today"
  | "insights"
  | "history"
  | "evidence"
  | "search"
  | "inspector"
  | "timeline"
  | "experiments"
  | "ask"
  | "library"
  | "sources";

const SECONDARY_LABEL: Partial<Record<TabId, string>> = {
  insights: "Findings & brief",
};

const TABS: { id: TabId; label: string }[] = [
  { id: "today", label: "Today" },
  { id: "insights", label: "Findings & brief" },
  { id: "history", label: "History" },
  { id: "evidence", label: "Evidence" },
  { id: "search", label: "Evidence search" },
  { id: "inspector", label: "Inspector" },
  { id: "timeline", label: "Timeline" },
  { id: "experiments", label: "Experiments" },
  { id: "ask", label: "Ask Pulse" },
  { id: "library", label: "Hypothesis library" },
  { id: "sources", label: "Sources & privacy" },
];

// Primary navigation — three questions for everyday use, plus a library for
// everything archival. The hierarchy exists because eleven equal-weight tabs
// is a product decision nobody made: a new user had to understand the
// evidence graph and the statistical inspector before they could find out
// what changed today. Advanced tools stay powerful; they just stop being the
// first thing anyone sees.
export type PrimaryId = "today" | "discover" | "test" | "library";

export const PRIMARY_TABS: { id: PrimaryId; label: string; question: string; defaultTab: TabId }[] = [
  { id: "today", label: "Today", question: "What changed, and what to do.", defaultTab: "today" },
  { id: "discover", label: "Discover", question: "What Pulse has learned.", defaultTab: "insights" },
  { id: "test", label: "Test", question: "Turn an idea into an experiment.", defaultTab: "experiments" },
  { id: "library", label: "Library", question: "Everything else, kept powerful.", defaultTab: "evidence" },
];

// Discover is the exploration experience: findings, their evidence state, and
// the trends behind them. Test is the experiment journey: hypotheses worth
// testing, active runs, and the answers to ask along the way. Library gathers
// the archival and diagnostic tools — the evidence graph, the journey through
// history, the raw search, the statistical inspector and source management —
// so none of them has to be understood to use the product.
export const DISCOVER_TABS: TabId[] = ["insights", "timeline"];
export const TEST_TABS: TabId[] = ["experiments", "library", "ask"];
export const LIBRARY_TABS: TabId[] = ["evidence", "history", "search", "inspector", "sources"];

export function primaryForTab(tab: TabId): PrimaryId {
  if (tab === "today") return "today";
  if ((DISCOVER_TABS as readonly string[]).includes(tab)) return "discover";
  if ((TEST_TABS as readonly string[]).includes(tab)) return "test";
  return "library";
}

function secondaryLabel(id: TabId): string {
  return SECONDARY_LABEL[id] ?? (TABS.find((entry) => entry.id === id)?.label ?? id);
}

export interface AppProps {
  pulse: Pulse;
  /**
   * Which world this is. The demo runs a synthetic benchmark person, so the
   * product says so on every screen: a person must never have to wonder
   * whether the record on screen is theirs.
   */
  mode?: "demo" | "real";
}

/**
 * The window the layered-confidence breakdown measures coverage over. Stated
 * on the panel rather than left implicit, because a coverage percentage with no
 * period attached is not a fact about anything. Mirrors the engine's own
 * default in `confidence/layers.ts`.
 */
const CONFIDENCE_LAYER_WINDOW_DAYS = 56;

export function App({ pulse, mode = "real" }: AppProps): React.JSX.Element {
  const [tab, setTab] = useState<TabId>("today");
  const [askPrefill, setAskPrefill] = useState("");
  const [suppressedFindingIds, setSuppressedFindingIds] = useState<string[]>([]);
  // A ledger record the reader just asked to see; scrolled to once the
  // evidence view has rendered it.
  const [pendingContradiction, setPendingContradiction] = useState<string | null>(null);
  // Bumped whenever the engine's derived state changes, so memoised views
  // recompute without the component owning any analytic state itself.
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  // Why the last experiment proposal was refused, shown where the user asked.
  const [experimentError, setExperimentError] = useState<string | null>(null);
  // A search hit asked to open a finding's card or its history journey: where
  // to go and when, so a repeat click on the same destination still
  // re-scrolls and re-highlights.
  const [focusRequest, setFocusRequest] = useState<
    | { destination: "insights"; findingId: string; at: number }
    | { destination: "history"; signature: string; at: number }
    | { destination: "scan"; scanId: string; reason: string; at: number }
    | null
  >(null);

  // The scan card opened from a rejection is a journey: it survives leaving
  // the History tab so a drill-in to a finding can return via the
  // back-to-scan pill — only the flash is transient.
  const [openScan, setOpenScan] = useState<{ scanId: string; reason: string } | null>(null);

  const onOpenFinding = useCallback((findingId: string) => {
    // The drill-in keeps the scan journey open: the back-to-scan pill is the
    // way back from the finding card to the scan that contained it.
    setFocusRequest({ destination: "insights", findingId, at: Date.now() });
    setTab("insights");
  }, []);

  const onOpenHistory = useCallback((signature: string) => {
    // Opening a journey replaces the scan context — one destination at a time.
    setOpenScan(null);
    setFocusRequest({ destination: "history", signature, at: Date.now() });
    setTab("history");
  }, []);

  const onOpenScan = useCallback((scanId: string, reason: string) => {
    setOpenScan({ scanId, reason });
    setFocusRequest({ destination: "scan", scanId, reason, at: Date.now() });
    setTab("history");
  }, []);

  // The evidence search is lifted so it survives tab switches: a deep link
  // from a result can return to the exact query that started the journey.
  const [searchInput, setSearchInput] = useState("");
  const [searchSubmitted, setSearchSubmitted] = useState("");
  const submitSearch = useCallback((value: string) => {
    setSearchInput(value);
    setSearchSubmitted(value);
    // A new query starts a new journey: the previous scan is no longer the
    // destination a back-to-scan pill should return to.
    setOpenScan(null);
  }, []);

  // The tab switch above happened; now bring the target into view and let the
  // highlight fade instead of sticking.
  useEffect(() => {
    if (!focusRequest) return;
    const elementId =
      focusRequest.destination === "insights"
        ? `finding-${focusRequest.findingId}`
        : focusRequest.destination === "history"
          ? `history-${focusRequest.signature}`
          : `scan-${focusRequest.scanId}`;
    const element = document.getElementById(elementId);
    if (element && typeof element.scrollIntoView === "function") {
      element.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    const timer = window.setTimeout(() => setFocusRequest(null), 2200);
    return () => window.clearTimeout(timer);
  }, [focusRequest]);

  // `revision` is a deliberate dependency, not a redundant one: the engine is
  // external mutable state that React cannot observe, so bumping the counter
  // is what tells these memos to recompute after feedback or a revocation.
  /* eslint-disable react-hooks/exhaustive-deps */
  const discovery = useMemo(() => pulse.discover(), [pulse, revision]);
  const brief = useMemo(() => pulse.weeklyBrief(), [pulse, revision]);
  const recommendations = useMemo(() => pulse.recommendations(5), [pulse, revision]);
  const todayBrief = useMemo(() => pulse.todayBrief(), [pulse, revision]);
  const discoveryInbox = useMemo(() => pulse.discoveryInbox(8), [pulse, revision]);
  const funnel = useMemo(() => pulse.recommendationFunnel(), [pulse, revision]);
  const quality = useMemo(() => pulse.quality(), [pulse, revision]);
  const readiness = useMemo(
    () => assessReadiness(pulse.events(), pulse.registry, { connectedSources: pulse.listConnectors().map((c) => c.id) }),
    [pulse, revision],
  );
  // First-run onboarding only: shown when there is not yet enough data for
  // the product to say anything. A user who can be analysed goes straight to
  // Today — the empty state is the one thing that must never be the home.
  //
  // "First-run" describes when it appears by itself, not that it can only
  // appear once. It used to be a one-way door: dismissing it hid the coverage
  // and readiness summary for good, and a user who later wanted to know how
  // much history Pulse had, or how much of it was enough, had nowhere to ask.
  // `setupRequested` opens it on demand from the sources view.
  const [onboardingDismissed, setOnboardingDismissed] = useState(false);
  const [setupRequested, setSetupRequested] = useState(false);
  const showOnboarding = setupRequested || (!onboardingDismissed && !readiness.canAnalyse);
  const insightHistory = useMemo(() => pulse.insightHistory.history(), [pulse, revision]);
  const recordBySubject = useMemo(
    () =>
      new Map(
        pulse.contradictions
          .list()
          .map((record) => [relationshipSubject(record.outcomeMetricId, record.exposureMetricId), record]),
      ),
    [pulse, revision],
  );
  /* eslint-enable react-hooks/exhaustive-deps */

  const onFeedback = useCallback(
    (findingId: string, verdict: FeedbackAction) => {
      const finding = discovery.findings.find((candidate) => candidate.id === findingId);
      const metricIds = finding?.metricIds ?? [];
      if (verdict === "bad-data") {
        pulse.feedback.record(findingId, "wrong", metricIds, "User marked the supporting measurement as bad data");
      } else if (verdict === "stop-investigating") {
        pulse.feedback.dismiss(findingId);
        for (const metricId of metricIds) pulse.feedback.muteTopic(metricId);
        setSuppressedFindingIds((current) => (current.includes(findingId) ? current : [...current, findingId]));
      } else {
        pulse.feedback.record(findingId, verdict, metricIds);
      }
      refresh();
    },
    [discovery.findings, pulse, refresh],
  );

  const onRecommendationOutcome = useCallback(
    (recommendationId: string, helped: boolean) => {
      pulse.recordRecommendationOutcome(recommendationId, helped);
      refresh();
    },
    [pulse, refresh],
  );

  /**
   * One follow-through observation: did the person actually do it?
   *
   * Kept apart from the outcome on purpose. "I did it" and "it helped" are
   * different facts — the engine scores feasibility from the first and
   * evidence from the second, and asking one question for both would let a
   * person who did the thing but got no benefit be recorded as a failure to
   * follow through.
   */
  const onRecommendationAdherence = useCallback(
    (recommendationId: string, followed: boolean) => {
      pulse.recordRecommendationAdherence(recommendationId, followed);
      refresh();
    },
    [pulse, refresh],
  );

  const onRecommendationResponse = useCallback(
    (recommendationId: string, response: RecommendationResponse) => {
      pulse.respondToRecommendation(recommendationId, response);
      refresh();
    },
    [pulse, refresh],
  );

  const onDesignExperiment = useCallback(
    (finding: Finding) => {
      const hypothesis = pulse.hypotheses.proposeFromFinding(finding);
      if (!hypothesis) return;
      try {
        pulse.designExperiment(hypothesis.id, {
          startDate: brief.weekEnd,
          sessionsPerWeek: 4,
        });
        setExperimentError(null);
      } catch (error) {
        // The engine refuses same-metric overlaps at proposal time (P1 #9);
        // surface the refusal instead of letting the click vanish silently.
        setExperimentError(
          error instanceof Error ? error.message : "Could not start the experiment — please try again.",
        );
      }
      refresh();
    },
    [brief.weekEnd, pulse, refresh],
  );

  // The destination pills mirror each other: whichever journey is active and
  // you are not currently on shows its way back. Both can be active at once
  // (search "sleep" → scan → finding), so they share a sticky bar.
  const backToSearchVisible = searchSubmitted !== "" && tab !== "search";
  const backToScanVisible = openScan !== null && tab !== "history";
  const openAsk = useCallback((question = "") => {
    setAskPrefill(question);
    setTab("ask");
  }, []);

  // The Ask button in the Today hero advertises a keyboard shortcut, so the
  // shortcut has to exist. Cmd/Ctrl-K opens Ask from anywhere in the app —
  // including from inside a text field, where a stray "k" is just a letter.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!(event.metaKey || event.ctrlKey)) return;
      if (event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      openAsk();
    };
    globalThis.addEventListener?.("keydown", onKeyDown);
    return () => globalThis.removeEventListener?.("keydown", onKeyDown);
  }, [openAsk]);

  const openContradiction = useCallback((recordId: string) => {
    setPendingContradiction(recordId);
    setTab("evidence");
  }, []);

  /**
   * Records why an assigned day has no measurement.
   *
   * The dropdown that asks this question used to write to local component state
   * and nothing else, so the answer was discarded the moment the panel
   * unmounted. It now reaches the ledger, which is persisted, so the answer
   * survives a reload and the panel can show it again rather than asking a
   * second time. That matters because a condition followed on the wrong day is
   * the one deviation no metric observation can reveal — the governance report
   * can only count it if the person says so, which makes this the path that
   * report's own caveat depends on.
   *
   * Every reason is recorded. The kind says whether the reason implies that
   * the protocol was not followed; the reasons that mean the pipeline's fault
   * rather than the person's (`device-off`, `connector-gap`) are stored under
   * the kind that is never counted, because `stopping.ts` scores those on the
   * data-quality dimension, and blaming adherence for a broken connector would
   * penalise the user for something they did not do.
   */
  const onClassifyMissingDay = useCallback(
    (designId: string, date: string, reason: MissingDataReason) => {
      pulse.recordDeviation({
        designId,
        date,
        kind: deviationLedgerKindForReason(reason),
        reason,
        detail: deviationDetailForReason(reason),
      });
      refresh();
    },
    [pulse, refresh],
  );

  /**
   * The full provenance chain for a finding, built on demand.
   *
   * `pulse.explainFinding` answers the product's own tagline — "evidence about
   * you, with its working shown" — down to the source record IDs, connector
   * versions, ingest times and the algorithm version. It had no caller in the
   * UI at all, so the disclosure that promised it showed a four-line summary
   * instead. It is built when the disclosure is first opened rather than up
   * front, because it filters the whole event store per finding and a page of
   * findings would pay that cost for a panel nobody asked to see.
   */
  const [provenance, setProvenance] = useState<Record<string, ProvenanceExplanation>>({});
  const onRequestProvenance = useCallback(
    (findingId: string) => {
      setProvenance((current) => {
        if (current[findingId]) return current;
        const explanation = pulse.explainFinding(findingId);
        return explanation ? { ...current, [findingId]: explanation } : current;
      });
    },
    [pulse],
  );

  /**
   * The working behind a recommendation, built on demand.
   *
   * `pulse.explainRecommendation` had no caller in the UI at all. It answers
   * the question a recommendation most needs answered — why this one, why now,
   * and by how much — and the card that asks the person to act on it showed a
   * class label where the arithmetic should have been. A recommendation is the
   * one thing in Pulse that asks for behaviour change, so it is the one thing
   * that most needs to be arguable.
   *
   * It is built when the disclosure is first opened, for the same reason the
   * finding provenance is: building it re-ranks the recommendations and
   * filters the whole event store.
   */
  const [recommendationWorking, setRecommendationWorking] = useState<Record<string, ProvenanceExplanation>>({});
  const onRequestRecommendationWorking = useCallback(
    (recommendationId: string) => {
      setRecommendationWorking((current) => {
        if (current[recommendationId]) return current;
        const explanation = pulse.explainRecommendation(recommendationId);
        return explanation ? { ...current, [recommendationId]: explanation } : current;
      });
    },
    [pulse],
  );

  /**
   * The per-layer confidence breakdown for a finding's relationship.
   *
   * `pulse.relationshipConfidence` answers "where does the doubt actually
   * live?" — it scores source quality, event reliability, metric coverage,
   * timestamp alignment, the statistics, confounder control and replication
   * separately, each from the subsystem that owns it, instead of collapsing
   * them into one blended "moderate". It had no caller in the UI, so the
   * disclosure titled "How this confidence was reached" listed the reasons and
   * never showed which layer was the weak link — the one actionable part.
   *
   * A relationship needs two metrics. A method-split finding (one outcome, no
   * exposure) has nothing to decompose, so no panel is built for it rather
   * than decomposing against a fabricated second metric.
   */
  const [layers, setLayers] = useState<Record<string, CardLayers>>({});
  const onRequestLayers = useCallback(
    (findingId: string) => {
      const finding = pulse.findings().find((candidate) => candidate.id === findingId);
      if (!finding || finding.metricIds.length < 2) return;
      const [outcomeMetricId, exposureMetricId] = finding.metricIds as [string, string];
      setLayers((current) => {
        if (current[findingId]) return current;
        const report = pulse.relationshipConfidence({ outcomeMetricId, exposureMetricId });
        return { ...current, [findingId]: { report, windowDays: CONFIDENCE_LAYER_WINDOW_DAYS } };
      });
    },
    [pulse],
  );

  // Once the evidence view has rendered the targeted record, bring it into
  // view. The effect runs after commit, when the anchor exists in the DOM.
  useEffect(() => {
    if (tab !== "evidence" || !pendingContradiction) return;
    const target = document.getElementById(`contradiction-${pendingContradiction}`);
    if (target?.scrollIntoView) target.scrollIntoView({ behavior: "smooth", block: "start" });
    setPendingContradiction(null);
  }, [tab, pendingContradiction]);

  const visibleFindings = discovery.findings.filter((finding) => !suppressedFindingIds.includes(finding.id));

  return (
    <div className="app">
      {/*
        Skip link. Content panels hold an unbounded number of focusable
        controls — every finding card, hypothesis and recommendation — so a
        keyboard user tabbing forward from inside a panel has to traverse the
        whole panel before wrapping back to the navigation. On a real dataset
        that is thousands of stops. This puts the navigation one keypress away
        from the top of the document, which is what the WAI-ARIA authoring
        practice calls for when a page's focusable count is data-driven.
      */}
      <a className="skip-link" href="#primary-sections">
        Skip to navigation
      </a>

      <header className="app__header">
        <div className="app__brand">
          <img src="/logo.svg" alt="" width={28} height={28} className="app__logo" aria-hidden="true" />
          <h1>Pulse</h1>
        </div>
        {mode === "demo" ? (
          <p className="app__demo-badge" role="status">
            <strong>Demo</strong> — a synthetic person with planted effects, not your data.
          </p>
        ) : null}
        <form
          className="universal-ask"
          onSubmit={(event) => {
            event.preventDefault();
            const value = new FormData(event.currentTarget).get("question");
            openAsk(typeof value === "string" ? value : "");
          }}
        >
          <label htmlFor="universal-ask-input">Ask Pulse</label>
          <input id="universal-ask-input" name="question" placeholder="Ask about your own data…" />
          <button type="submit" aria-label="Open Ask Pulse">Open</button>
        </form>
      </header>

      <nav id="primary-sections" aria-label="Primary sections" tabIndex={-1}>
        <ul className="primary-tabs" role="tablist">
          {PRIMARY_TABS.map((entry) => {
            const isActive = primaryForTab(tab) === entry.id;
            return (
              <li key={entry.id} role="none">
                <button
                  type="button"
                  role="tab"
                  id={`primary-tab-${entry.id}`}
                  aria-selected={isActive}
                  className={isActive ? "tab tab--active tab--primary" : "tab tab--primary"}
                  onClick={() => setTab(entry.defaultTab)}
                  title={entry.question}
                >
                  <span className="tab__label">{entry.label}</span>
                  <span className="tab__question">{entry.question}</span>
                </button>
              </li>
            );
          })}
        </ul>
      </nav>
      {primaryForTab(tab) === "discover" ? (
        <nav aria-label="Discover sections">
          <ul className="tabs tabs--secondary" role="tablist">
            {DISCOVER_TABS.map((id) => {
              const label = secondaryLabel(id);
              return (
                <li key={id} role="none">
                  <button
                    type="button"
                    role="tab"
                    id={`tab-${id}`}
                    aria-selected={tab === id}
                    aria-controls={`panel-${id}`}
                    className={tab === id ? "tab tab--active" : "tab"}
                    onClick={() => setTab(id)}
                  >
                    {label}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>
      ) : null}
      {primaryForTab(tab) === "test" ? (
        <nav aria-label="Test sections">
          <ul className="tabs tabs--secondary" role="tablist">
            {TEST_TABS.map((id) => {
              const label = secondaryLabel(id);
              return (
                <li key={id} role="none">
                  <button
                    type="button"
                    role="tab"
                    id={`tab-${id}`}
                    aria-selected={tab === id}
                    aria-controls={`panel-${id}`}
                    className={tab === id ? "tab tab--active" : "tab"}
                    onClick={() => setTab(id)}
                  >
                    {label}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>
      ) : null}
      {primaryForTab(tab) === "library" ? (
        <nav aria-label="Library sections">
          <ul className="tabs tabs--secondary" role="tablist">
            {LIBRARY_TABS.map((id) => {
              const label = secondaryLabel(id);
              return (
                <li key={id} role="none">
                  <button
                    type="button"
                    role="tab"
                    id={`tab-${id}`}
                    aria-selected={tab === id}
                    aria-controls={`panel-${id}`}
                    className={tab === id ? "tab tab--active" : "tab"}
                    onClick={() => setTab(id)}
                  >
                    {label}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>
      ) : null}

      <main>
        <ErrorBoundary key={tab} label="This section of Pulse">
        {showOnboarding ? (
          <OnboardingPanel
            readiness={readiness}
            onImport={() => setTab("sources")}
            onConnect={() => setTab("sources")}
            onAnalyse={() => setTab("insights")}
            onContinue={() => {
              setOnboardingDismissed(true);
              setSetupRequested(false);
            }}
          />
        ) : null}
        {backToSearchVisible || backToScanVisible ? (
          <div className="destination-bar">
            {backToSearchVisible ? (
              <button
                type="button"
                className="back-to-search"
                onClick={() => {
                  setSearchInput(searchSubmitted);
                  setTab("search");
                }}
              >
                ← Back to search: “{searchSubmitted}”
              </button>
            ) : null}
            {backToScanVisible ? (
              <button
                type="button"
                className="back-to-scan"
                onClick={() => onOpenScan(openScan!.scanId, openScan!.reason)}
              >
                ← Back to scan: {openScan!.scanId}
              </button>
            ) : null}
          </div>
        ) : null}
        {tab === "history" ? (
          <HistoryPanel
            pulse={pulse}
            revision={revision}
            highlightSignature={focusRequest?.destination === "history" ? focusRequest.signature : null}
            openScan={openScan}
            highlightScan={focusRequest?.destination === "scan"}
            onOpenFinding={onOpenFinding}
          />
        ) : null}
        {tab === "today" ? (
          <TodayPanel
            pulse={pulse}
            brief={todayBrief}
            findings={visibleFindings}
            recommendations={recommendations}
            onRecommendationResponse={onRecommendationResponse}
            onRecommendationOutcome={onRecommendationOutcome}
            onOpenFinding={onOpenFinding}
            onTestThis={(findingId) => {
              setExperimentError(null);
              const target = discovery.findings.find((candidate) => candidate.id === findingId);
              if (target) onDesignExperiment(target);
            }}
            onOpenAsk={(question) => openAsk(question)}
          />
        ) : null}
        {tab === "insights" ? (
          <section role="tabpanel" id="panel-insights" aria-labelledby="tab-insights" tabIndex={-1}>
            <ProductTrustPanel
              pulse={pulse}
              findings={visibleFindings}
              discovery={discovery}
              quality={quality}
              recommendations={recommendations}
              todayBrief={todayBrief}
              discoveryInbox={discoveryInbox}
              revision={revision}
              onFeedback={onFeedback}
              onRecommendationResponse={onRecommendationResponse}
              onRecommendationOutcome={onRecommendationOutcome}
              onRecommendationAdherence={onRecommendationAdherence}
              recommendationWorking={
                recommendations[0] ? (recommendationWorking[recommendations[0].id] ?? null) : null
              }
              onRequestRecommendationWorking={onRequestRecommendationWorking}
              onDesignExperiment={onDesignExperiment}
              onOpenAsk={() => openAsk()}
              onClassifyMissingDay={onClassifyMissingDay}
              onChange={refresh}
            />
            <h2>This week</h2>
            <p className="brief__headline">{brief.headline}</p>

            {brief.withdrawnBeliefs.length > 0 ? (
              <div className="card" role="alert">
                <h3>Withdrawn beliefs</h3>
                <p className="muted">
                  {brief.withdrawnBeliefs.length === 1
                    ? "A belief was withdrawn this week: its evidence now points both ways, so Pulse no longer stands behind it."
                    : `${brief.withdrawnBeliefs.length} beliefs were withdrawn this week: their evidence now points both ways, so Pulse no longer stands behind them.`}
                </p>
                <ul>
                  {brief.withdrawnBeliefs.map((belief) => {
                    const record = recordBySubject.get(
                      relationshipSubject(belief.outcomeMetricId, belief.exposureMetricId),
                    );
                    return (
                      <li key={`${belief.statement}-${belief.cause}`} className="warn">
                        <strong>{belief.statement}</strong> <span className="muted">{belief.note}</span>
                        {record ? (
                          <button type="button" onClick={() => openContradiction(record.id)}>
                            View the contradictory evidence
                          </button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ) : null}

            <h2>What Pulse believes</h2>
            <p className="muted">
              {discovery.findings.length} finding(s) survived correction across {discovery.familySize} comparisons, split
              into {discovery.familyCount} families of related questions (largest: {discovery.largestFamilySize}), at a{" "}
              {Math.round(discovery.fdrLevel * 100)}% false-discovery rate. Expect roughly{" "}
              {discovery.expectedFalseDiscoveries.toFixed(1)} of them to be false.
            </p>

            {experimentError ? (
              <div className="calendar__conflict" role="alert">
                <p>
                  <strong>Experiment not started:</strong> {experimentError}
                </p>
              </div>
            ) : null}

            {visibleFindings.length === 0 ? (
              <p className="empty">
                Nothing in your data yet meets the evidence bar. That is a result, not a gap — Pulse would rather show
                you nothing than something it cannot stand behind.
              </p>
            ) : (
              visibleFindings.map((finding) => (
                <FindingCard
                  key={finding.id}
                  finding={finding}
                  onFeedback={onFeedback}
                  onDesignExperiment={onDesignExperiment}
                  provenance={provenance[finding.id] ?? null}
                  onRequestProvenance={onRequestProvenance}
                  layers={layers[finding.id] ?? null}
                  onRequestLayers={onRequestLayers}
                  highlight={
                    focusRequest !== null && focusRequest.destination === "insights" && focusRequest.findingId === finding.id
                  }
                />
              ))
            )}

            <h2>Insight history</h2>
            <p className="muted">
              {insightHistory.length} insight(s) tracked across {pulse.insightHistory.size()} scan(s). Each scan is a
              point-in-time photograph of the evidence; insights are matched across scans by the relationship they
              describe, so this shows how each one grew or faded as your data accumulated.
            </p>
            {insightHistory.length === 0 ? (
              <p className="empty">
                No insight has been seen across more than one scan yet — history builds as Pulse rescans your data.
              </p>
            ) : (
              insightHistory.map((entry) => (
                <article key={entry.signature} className="card history-entry">
                  <h3>{entry.title}</h3>
                  <p className="muted">
                    First seen {entry.firstSeenAt.slice(0, 10)} · last seen {entry.lastSeenAt.slice(0, 10)} · present
                    in {entry.appearances} of {entry.episodes.length} scan(s) · {REPLICATION_LABEL[entry.latestStatus]}
                  </p>
                  <ul className="history-episodes">
                    {entry.episodes.map((episode, index) => (
                      <li key={`${episode.scanId}-${index}`}>
                        <time>{episode.at.slice(0, 10)}</time>
                        <span className={`history-change history-change--${episode.change}`}>{episode.change}</span>
                        {episode.finding ? (
                          <span className="muted">
                            {episode.change === "reversed" && episode.previousEffectLabel
                              ? `${episode.previousEffectLabel} → ${episode.finding.effect.label}`
                              : `effect ${episode.finding.effect.label}`}{" "}
                            · {episode.finding.confidence.level} confidence · n={episode.finding.sampleSize}
                          </span>
                        ) : (
                          <span className="muted">{episode.note ?? "No longer meets the evidence bar"}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                </article>
              ))
            )}

            <h2>Worth doing next</h2>
            <p className="muted">
              Recommendation value: {funnel.recommended} shown · {funnel.accepted} accepted · {funnel.followed} followed ·{" "}
              {funnel.measured} measured ({funnel.helped} helped, {funnel.didNotHelp} did not)
            </p>
            {recommendations.length === 0 ? (
              <p className="empty">No recommendation is justified by the evidence available.</p>
            ) : (
              <ol className="recommendations">
                {recommendations.map((recommendation) => (
                  <li key={recommendation.id} className="card">
                    <h3>{recommendation.title}</h3>
                    <p>{recommendation.statement}</p>
                    <p className="muted">{recommendation.rationale}</p>
                    {recommendation.nextStep ? <p className="recommendation-card__step"><strong>What to do:</strong> {recommendation.nextStep}</p> : null}
                    {recommendation.evidence.length ? (
                      <p className="muted recommendation-card__support">
                        <strong>What supports it:</strong>{" "}
                        {recommendation.evidence.map((reference) => reference.description).join("; ")}
                      </p>
                    ) : null}
                    <dl className="factors">
                      <div>
                        <dt>Expected benefit</dt>
                        <dd>{recommendation.factors.expectedBenefit.toFixed(2)}</dd>
                      </div>
                      <div>
                        <dt>Evidence confidence</dt>
                        <dd>{recommendation.factors.evidenceConfidence.toFixed(2)}</dd>
                      </div>
                      <div>
                        <dt>Relevance</dt>
                        <dd>{recommendation.factors.relevance.toFixed(2)}</dd>
                      </div>
                      <div>
                        <dt>Effort</dt>
                        <dd>{recommendation.factors.effortHours} h</dd>
                      </div>
                    </dl>
                    {recommendation.caveats.length > 0 ? (
                      <details>
                        <summary>Caveats</summary>
                        <ul>
                          {recommendation.caveats.map((caveat) => (
                            <li key={caveat}>{caveat}</li>
                          ))}
                        </ul>
                      </details>
                    ) : null}
                    <div className="actions">
                      <button type="button" onClick={() => onRecommendationOutcome(recommendation.id, true)}>
                        It helped
                      </button>
                      <button type="button" onClick={() => onRecommendationOutcome(recommendation.id, false)}>
                        It didn't help
                      </button>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </section>
        ) : null}

        {tab === "evidence" ? <EvidencePanel pulse={pulse} revision={revision} onChanged={refresh} /> : null}
        {tab === "inspector" ? <StatisticalInspector pulse={pulse} revision={revision} /> : null}
        {tab === "timeline" ? <TimelinePanel pulse={pulse} revision={revision} /> : null}
        {tab === "experiments" ? <ExperimentsPanel pulse={pulse} revision={revision} startDate={brief.weekEnd} onChange={refresh} /> : null}
        {tab === "ask" ? <AskPanel key={askPrefill} pulse={pulse} initialQuestion={askPrefill} /> : null}
        {tab === "library" ? (
          <LibraryPanel pulse={pulse} findings={discovery.findings} revision={revision} onChange={refresh} />
        ) : null}
        {tab === "search" ? (
          <EvidenceSearchPanel
            pulse={pulse}
            revision={revision}
            searchInput={searchInput}
            searchSubmitted={searchSubmitted}
            onSearchInputChange={setSearchInput}
            onSearchSubmit={submitSearch}
            onOpenFinding={onOpenFinding}
            onOpenHistory={onOpenHistory}
            onOpenScan={onOpenScan}
          />
        ) : null}
        {tab === "sources" ? (
          <SettingsPanel
            pulse={pulse}
            quality={quality}
            revision={revision}
            onChange={refresh}
            onShowSetup={() => setSetupRequested(true)}
          />
        ) : null}
        </ErrorBoundary>
      </main>
    </div>
  );
}

function SettingsPanel({
  pulse,
  quality,
  revision,
  onChange,
  onShowSetup,
}: {
  pulse: Pulse;
  quality: ReturnType<Pulse["quality"]>;
  revision: number;
  onChange: () => void;
  onShowSetup: () => void;
}): React.JSX.Element {
  return (
    <div className="settings">
      <ImportPanel pulse={pulse} onDone={onChange} />
      <AiSettingsSection pulse={pulse} />

      <AccountSettingsSection />

      <section className="settings__section" aria-labelledby="settings-setup-heading">
        <h2 id="settings-setup-heading">Setup guide</h2>
        <p className="muted">
          What Pulse does, how much history you have, and how much of it is enough for it to test a relationship.
        </p>
        <div className="actions">
          <button type="button" onClick={onShowSetup}>
            Show the setup guide
          </button>
        </div>
      </section>

      <section className="settings__section" aria-labelledby="settings-sources-heading">
        <h2 id="settings-sources-heading">Sources, privacy and data quality</h2>
        <p className="muted">
          Connect the apps Pulse may read; revoke or delete any source at any time. Everything runs on this device.
          Sensitive sources must be granted on their own, and app-side opt-ins are shown per source — “paused at
          source” means you switched it off in the source app itself. Quality is scored per source across freshness,
          coverage and consistency.
        </p>
        <SourcesPanel pulse={pulse} quality={quality} revision={revision} onChange={onChange} />
      </section>

      <section className="settings__section" aria-labelledby="settings-advanced-heading">
        <h2 id="settings-advanced-heading">Advanced inspector</h2>
        <p className="muted">Full statistical detail for the current findings — for when you want the controls, not the summary.</p>
        <StatisticalInspector pulse={pulse} revision={revision} />
      </section>
    </div>
  );
}

const CHANGE_LABEL: Record<InsightChange, string> = {
  appeared: "Appeared",
  disappeared: "Disappeared",
  strengthened: "Strengthened",
  weakened: "Weakened",
  reversed: "Reversed",
  unchanged: "Unchanged",
};

function formatDay(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * The insight history: each finding's journey across discovery scans — when
 * it appeared, whether it strengthened or weakened as data accumulated, and
 * when it stopped meeting the evidence bar.
 */
function HistoryPanel({
  pulse,
  revision,
  highlightSignature,
  openScan,
  highlightScan,
  onOpenFinding,
}: {
  pulse: Pulse;
  revision: number;
  /** A search hit asked to open this insight's journey — flash its entry. */
  highlightSignature: string | null;
  /** A rejection hit asked to open the scan that produced it — render it here, persistently. */
  openScan: { scanId: string; reason: string } | null;
  /** Transient: the scan card was just opened, so flash it. */
  highlightScan: boolean;
  onOpenFinding: (findingId: string) => void;
}): React.JSX.Element {
  // As above: `revision` is how this view learns the engine changed.
  /* eslint-disable react-hooks/exhaustive-deps */
  const entries = useMemo(() => pulse.insightHistory.history(), [pulse, revision]);
  const scanCount = useMemo(() => pulse.insightHistory.size(), [pulse, revision]);
  const scans = useMemo(() => pulse.insightHistory.listScans(), [pulse, revision]);
  const currentFindingIds = useMemo(
    () => new Set(pulse.findings().map((finding) => finding.id)),
    [pulse, revision],
  );
  /* eslint-enable react-hooks/exhaustive-deps */
  const focusedScan = openScan ? scans.find((scan) => scan.scanId === openScan.scanId) ?? null : null;

  return (
    <section role="tabpanel" id="panel-history" aria-labelledby="tab-history" tabIndex={-1}>
      <h2>How the insights have changed</h2>
      <p className="muted">
        {scanCount} discovery scan(s) recorded; {entries.length} insight(s) tracked across them. Identical re-scans of
        unchanged data are not recorded.
      </p>

      {focusedScan ? (
        <ScanDetail
          scan={focusedScan}
          focusRejectionReason={openScan!.reason}
          highlight={highlightScan}
          currentFindingIds={currentFindingIds}
          onOpenFinding={onOpenFinding}
          registry={pulse.registry}
        />
      ) : null}

      {entries.length === 0 ? (
        <p className="empty">
          Nothing to show yet. Pulse records every discovery scan, and this view will show how each insight appeared,
          strengthened, weakened or disappeared as your data grew.
        </p>
      ) : (
        entries.map((entry) => (
          <article
            key={entry.signature}
            id={`history-${entry.signature}`}
            className={`card history-entry${highlightSignature === entry.signature ? " history-entry--highlight" : ""}`}
          >
            <header className="history-entry__header">
              <h3>{entry.title}</h3>
              {entry.latestStatus === "contradicted" ? (
                <span className="pill pill--replication-contradicted">{REPLICATION_LABEL[entry.latestStatus]}</span>
              ) : (
                <span className="finding__meta">{REPLICATION_LABEL[entry.latestStatus]}</span>
              )}
            </header>
            <p className="muted">
              First seen {formatDay(entry.firstSeenAt)} · last seen {formatDay(entry.lastSeenAt)} · {entry.appearances}{" "}
              appearance(s) across {scanCount} scan(s)
            </p>
            <ol className="history-entry__episodes">
              {entry.episodes.map((episode) => (
                <li key={episode.scanId} className={`history-episode history-episode--${episode.change}`}>
                  <span className="history-episode__change">{CHANGE_LABEL[episode.change]}</span>
                  <span className="history-episode__at">{formatDay(episode.at)}</span>
                  {episode.present && episode.finding ? (
                    currentFindingIds.has(episode.finding.id) ? (
                      <button
                        type="button"
                        className="history-episode__finding-button"
                        onClick={() => onOpenFinding(episode.finding!.id)}
                      >
                        {episode.finding.effect.label} — {episode.finding.sampleDescription}
                      </button>
                    ) : (
                      <span className="muted">
                        {episode.finding.effect.label} — {episode.finding.sampleDescription}
                      </span>
                    )
                  ) : null}
                  {!episode.present && episode.note ? <span className="muted">{episode.note}</span> : null}
                </li>
              ))}
            </ol>
          </article>
        ))
      )}
    </section>
  );
}

function ExperimentsPanel({
  pulse,
  revision,
  startDate,
  onChange,
}: {
  pulse: Pulse;
  revision: number;
  startDate: string;
  onChange: () => void;
}): React.JSX.Element {
  // As above: `revision` is how this view learns the engine changed.
  /* eslint-disable react-hooks/exhaustive-deps */
  const designs = useMemo(() => pulse.listDesigns(), [pulse, revision]);
  const results = useMemo(() => pulse.experimentResultsList(), [pulse, revision]);
  const calendar = useMemo(() => pulse.calendar(), [pulse, revision]);
  const templates = useMemo(() => pulse.listExperimentTemplates(), [pulse, revision]);
  const hypotheses = useMemo(
    () => pulse.hypotheses.list().filter((hypothesis) => hypothesis.status !== "abandoned"),
    [pulse, revision],
  );
  // One run is one observation of a question. Where a question has been run
  // more than once, the pooled answer — and whether the runs even belong in
  // the same sentence — is the thing worth showing.
  const metaAnalyses = useMemo(
    () =>
      hypotheses
        .map((hypothesis) => ({ hypothesis, meta: pulse.metaAnalysis(hypothesis.id) }))
        .filter((entry): entry is { hypothesis: (typeof hypotheses)[number]; meta: NonNullable<ReturnType<Pulse["metaAnalysis"]>> } => entry.meta !== null),
    [hypotheses, pulse],
  );
  /* eslint-enable react-hooks/exhaustive-deps */
  const [selectedHypothesisId, setSelectedHypothesisId] = useState("");
  const [selectedTemplateId, setSelectedTemplateId] = useState("");
  // Why a replication was refused, shown where the user asked for it. The
  // engine refuses an unanalysed run, a run with no observed effect to size
  // from, and a clash with another live run on the same metric — each of which
  // is a real answer that must not vanish into a silent click.
  const [replicationError, setReplicationError] = useState<string | null>(null);
  const selectedHypothesis = hypotheses.find((hypothesis) => hypothesis.id === (selectedHypothesisId || hypotheses[0]?.id));
  const selectedTemplate = templates.find((template) => template.id === (selectedTemplateId || templates[0]?.id));
  const resultById = new Map(results.map((result) => [result.experimentId, result]));
  const conflictDates = new Set(calendar.conflicts.map((conflict) => conflict.date));

  return (
    <section role="tabpanel" id="panel-experiments" aria-labelledby="tab-experiments" tabIndex={-1}>
      <h2>Personal experiments</h2>
      {replicationError ? (
        <div className="calendar__conflict" role="alert">
          <p>
            <strong>Replication not started:</strong> {replicationError}
          </p>
        </div>
      ) : null}
      {calendar.entries.length > 0 ? (
        <div className="card">
          <p>
            <strong>{calendar.summary.active}</strong> active ·{" "}
            <strong>{calendar.summary.upcoming}</strong> upcoming ·{" "}
            <strong>{calendar.summary.completed}</strong> awaiting analysis ·{" "}
            <strong>{calendar.summary.analysed}</strong> analysed
            {calendar.nextAnalysisDate ? <> — next analysis {calendar.nextAnalysisDate}</> : null}
          </p>
          {calendar.conflicts.length > 0 ? (
            <div className="calendar__conflict" role="alert">
              <p>
                <strong>{calendar.conflicts.length === 1 ? "Scheduling conflict" : "Scheduling conflicts"}:</strong>{" "}
                {calendar.conflicts.length === 1
                  ? "one day has"
                  : `${calendar.conflicts.length} days have`}{" "}
                more than one experiment assigned — you would be asked to run both.
              </p>
              <ul>
                {calendar.conflicts.map((conflict) => (
                  <li key={conflict.date}>
                    {conflict.date}: {conflict.titles.join(" and ")}
                    {conflict.sameMetric ? <> both target {conflict.metricIds.join(", ")}</> : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {calendar.entries.some((entry) => entry.stopping) ? (
            /*
              A pre-registered rule has proven this run cannot answer its
              question. The reason is what makes it actionable: a futility stop
              is inconclusive (never refuted), an adherence stop names the days
              that were missed, and a quality stop names the source that went
              quiet. Without this the run would burn its remaining length
              collecting data that could never have answered anything.
            */
            <div className="calendar__conflict" role="alert">
              <p>
                <strong>Stopped early by a pre-registered rule:</strong>
              </p>
              <ul>
                {calendar.entries
                  .filter((entry) => entry.stopping)
                  .map((entry) => (
                    <li key={entry.design.id}>
                      <strong>{entry.design.title}</strong> — {entry.stopping!.reason}
                      {entry.stopping!.rule === "futility"
                        ? " Inconclusive, not refuted: this run did not find the effect, and it could not have."
                        : null}
                    </li>
                  ))}
              </ul>
            </div>
          ) : null}

          {calendar.active.some((entry) => entry.todayCondition) ? (
            <ul>
              {calendar.active
                .filter((entry) => entry.todayCondition)
                .map((entry) => (
                  <li key={entry.design.id}>
                    <strong>Today:</strong> {entry.design.title} — 
                    {entry.todayCondition === "A" ? entry.design.conditionA.label : entry.design.conditionB.label}
                    {entry.todayPeriod
                      ? ` · Day ${entry.todayPeriod.dayInPeriod}/${entry.todayPeriod.period.dayCount}`
                      : null}
                    : {entry.todayInstruction}
                  </li>
                ))}
            </ul>
          ) : null}
          {calendar.schedule.length > 0 ? (
            <details>
              <summary>Upcoming schedule ({calendar.schedule.length} assignments)</summary>
              <ul>
                {calendar.schedule.map((assignment) => (
                  <li
                    key={`${assignment.date}-${assignment.experimentId}`}
                    className={conflictDates.has(assignment.date) ? "warn" : undefined}
                  >
                    {assignment.date}: {assignment.title} — {assignment.period}
                    {conflictDates.has(assignment.date) ? " — conflicts with another experiment" : ""}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </div>
      ) : null}

      {metaAnalyses.length > 0 ? (
        <section className="card" aria-labelledby="meta-analysis-heading">
          <h3 id="meta-analysis-heading">Across repeated runs</h3>
          <p className="muted">
            A question is settled by how several runs of it agree. These pool the completed runs that share a
            hypothesis, and refuse to average runs that disagree.
          </p>
          {metaAnalyses.map(({ hypothesis, meta }) => (
            <article key={hypothesis.id} className="meta-analysis">
              <h4>{hypothesis.outcomeMetricId}</h4>
              <p>{meta.reading}</p>
              <dl className="finding__stats">
                <div>
                  <dt>Runs pooled</dt>
                  <dd>{meta.k}</dd>
                </div>
                <div>
                  <dt>Pooled effect</dt>
                  <dd>{meta.pooledEffect.toFixed(2)} SD</dd>
                </div>
                <div>
                  <dt>95% interval</dt>
                  <dd>
                    {meta.ci95.low.toFixed(2)} to {meta.ci95.high.toFixed(2)}
                  </dd>
                </div>
                <div>
                  <dt>Agreement (I²)</dt>
                  <dd>{Math.round(meta.i2 * 100)}%</dd>
                </div>
              </dl>
              {meta.skipped.length > 0 ? (
                <details>
                  <summary>{meta.skipped.length} run(s) could not be pooled</summary>
                  <ul>
                    {meta.skipped.map((skip) => (
                      <li key={skip.experimentId} className="muted">
                        {skip.experimentId}: {skip.reason}
                      </li>
                    ))}
                  </ul>
                </details>
              ) : null}
            </article>
          ))}
        </section>
      ) : null}

      <section className="card" aria-labelledby="experiment-templates-heading">        <h3 id="experiment-templates-heading">Experiment templates</h3>
        <p>
          Choose a tested structure for a hypothesis. Pulse records the template and version on the design so the run
          stays reproducible and auditable.
        </p>
        <div className="actions">
          <label htmlFor="experiment-template-hypothesis">Hypothesis</label>
          <select
            id="experiment-template-hypothesis"
            value={selectedHypothesis?.id ?? ""}
            onChange={(event) => setSelectedHypothesisId(event.currentTarget.value)}
            disabled={hypotheses.length === 0}
          >
            {hypotheses.length === 0 ? <option value="">No testable hypotheses yet</option> : null}
            {hypotheses.map((hypothesis) => (
              <option key={hypothesis.id} value={hypothesis.id}>
                {hypothesis.outcomeMetricId} · {hypothesis.status}
              </option>
            ))}
          </select>
          <label htmlFor="experiment-template-select">Template</label>
          <select
            id="experiment-template-select"
            value={selectedTemplate?.id ?? ""}
            onChange={(event) => setSelectedTemplateId(event.currentTarget.value)}
            disabled={templates.length === 0}
          >
            {templates.map((template) => (
              <option key={template.id} value={template.id}>
                {template.name} · v{template.version}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={!selectedHypothesis || !selectedTemplate}
            onClick={() => {
              if (!selectedHypothesis || !selectedTemplate) return;
              pulse.designExperimentFromTemplate(selectedHypothesis.id, selectedTemplate.id, { startDate });
              onChange();
            }}
          >
            Create experiment from template
          </button>
        </div>
        <ul>
          {templates.map((template) => (
            <li key={template.id}>
              <strong>{template.name} · v{template.version}</strong> — {template.description}
              <ul>
                {template.caveats.map((caveat) => (
                  <li key={caveat}>{caveat}</li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
        {hypotheses.length === 0 ? <p className="muted">Templates become selectable after Pulse proposes a testable hypothesis.</p> : null}
      </section>

      {designs.length === 0 ? (
        <p className="empty">
          No experiments yet. Pulse proposes one when an association is strong enough and the behaviour is something you
          control.
        </p>
      ) : (
        designs.map((design) => {
          const result = resultById.get(design.id);
          return (
            <article key={design.id} className="card">
              <h3>{design.title}</h3>
              <p>{design.hypothesis}</p>
              <dl className="finding__stats">
                <div>
                  <dt>Design</dt>
                  <dd>{design.type}</dd>
                </div>
                {design.templateId ? (
                  <div>
                    <dt>Template</dt>
                    <dd>
                      {design.templateId} · v{design.templateVersion ?? 1}
                    </dd>
                  </div>
                ) : null}
                <div>
                  <dt>Condition A</dt>
                  <dd>{design.conditionA.instruction}</dd>
                </div>
                <div>
                  <dt>Condition B</dt>
                  <dd>{design.conditionB.instruction}</dd>
                </div>
                <div>
                  <dt>Target metric</dt>
                  <dd>{design.targetMetricId}</dd>
                </div>
                <div>
                  <dt>Minimum sample</dt>
                  <dd>{design.minSamplePerCondition} sessions per condition</dd>
                </div>
                <div>
                  <dt>Runs</dt>
                  <dd>
                    {design.startDate} to {design.endDate} ({design.durationDays} days)
                  </dd>
                </div>
                <div>
                  <dt>Periods</dt>
                  <dd>
                    <ul>
                      {derivePeriods(design).map((period) => (
                        <li key={period.index}>
                          Period {period.index}: {period.label} — {period.startDate} to {period.endDate} (
                          {period.dayCount} {period.dayCount === 1 ? "day" : "days"})
                        </li>
                      ))}
                    </ul>
                  </dd>
                </div>
                <div>
                  <dt>Analysis</dt>
                  <dd>{design.analysisMethod}</dd>
                </div>
              </dl>
              <details>
                <summary>Likely confounders and success criteria</summary>
                <ul>
                  {design.likelyConfounders.map((confounder) => (
                    <li key={confounder}>{confounder}</li>
                  ))}
                </ul>
                <p>{design.successCriteria}</p>
              </details>

              {result ? (
                <div className={`verdict verdict--${result.verdict}`}>
                  <h4>Result: {result.verdict}</h4>
                  <p>{result.summary}</p>
                  <p className="muted">{result.causalityNote}</p>
                  <ul>
                    {result.reasons.map((reason) => (
                      <li key={reason}>{reason}</li>
                    ))}
                  </ul>
                  {/*
                    How well the run followed its own protocol, stated next to
                    the effect rather than left in an export. A verdict is not
                    just the number, and a run that drifted is a different claim
                    from a clean one even at the same effect size.
                  */}
                  {result.governance ? (
                    <p className={`governance governance--${result.governance.flag}`}>
                      <strong>Protocol:</strong> {result.governance.reading}
                      {result.governance.total > 0 ? (
                        <span className="muted">
                          {" "}
                          ({Object.entries(result.governance.counts)
                            .filter(([, count]) => count > 0)
                            .map(([kind, count]) => `${count} × ${kind.replace(/-/g, " ")}`)
                            .join(", ")})
                        </span>
                      ) : null}
                    </p>
                  ) : null}
                  {/*
                    Replication (P1 #13). A single run is one observation of a
                    question; the sample is re-derived from the effect this run
                    actually observed, so a strong result needs fewer sessions
                    and a weak one many more.
                  */}
                  <div className="actions">
                    <button
                      type="button"
                      onClick={() => {
                        try {
                          pulse.replicateExperiment(design.id, { startDate });
                          setReplicationError(null);
                        } catch (error) {
                          setReplicationError(
                            error instanceof Error ? error.message : "Could not replicate this run.",
                          );
                        }
                        onChange();
                      }}
                    >
                      Replicate this run
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    pulse.analyseExperiment(design.id);
                    onChange();
                  }}
                >
                  Analyse this run
                </button>
              )}
            </article>
          );
        })
      )}
    </section>
  );
}

const SUGGESTED_SEARCHES = ["accuracy", "evening", "sleep", "method", "pronunciation"];

/**
 * Evidence search: findings, the rejection trail, experiments and
 * hypotheses, ranked by how much of the query each mentions. Absence is
 * inspectable here — search is how a user sees that a metric was checked
 * and why it was not published.
 */
function EvidenceSearchPanel({
  pulse,
  revision,
  searchInput,
  searchSubmitted,
  onSearchInputChange,
  onSearchSubmit,
  onOpenFinding,
  onOpenHistory,
  onOpenScan,
}: {
  pulse: Pulse;
  revision: number;
  /** Lifted so a deep link can return to the exact query — see App. */
  searchInput: string;
  searchSubmitted: string;
  onSearchInputChange: (value: string) => void;
  onSearchSubmit: (value: string) => void;
  onOpenFinding: (findingId: string) => void;
  onOpenHistory: (signature: string) => void;
  onOpenScan: (scanId: string, reason: string) => void;
}): React.JSX.Element {
  // Which rejection hit has its context expanded, keyed by `${kind}:${title}`.
  const [expanded, setExpanded] = useState<string | null>(null);

  // As above: `revision` is how this view learns the engine changed.
  /* eslint-disable react-hooks/exhaustive-deps */
  const hits = useMemo(() => pulse.search(searchSubmitted), [pulse, revision, searchSubmitted]);
  const rejected = useMemo(() => pulse.export().rejected, [pulse, revision]);
  // Only offer a journey link when the insight actually has one — a search
  // hit that is newer than every recorded scan cannot be opened in History.
  const historySignatures = useMemo(
    () => new Set(pulse.insightHistory.history().map((entry) => entry.signature)),
    [pulse, revision],
  );
  const scans = useMemo(() => pulse.insightHistory.listScans(), [pulse, revision]);
  /* eslint-enable react-hooks/exhaustive-deps */

  return (
    <section role="tabpanel" id="panel-search" aria-labelledby="tab-search" tabIndex={-1}>
      <h2>Evidence search</h2>
      <p className="muted">
        Everything Pulse knows is searchable: published findings, the {rejected.length} question(s) the last scan checked
        and declined to publish, experiments and hypotheses. Absence is inspectable — search is how you see that a
        metric was checked and why it was not reported.
      </p>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          onSearchSubmit(searchInput);
        }}
      >
        <label htmlFor="evidence-input">Search the evidence</label>
        <input
          id="evidence-input"
          type="search"
          value={searchInput}
          onChange={(event) => onSearchInputChange(event.target.value)}
          placeholder="e.g. accuracy, evening, sleep"
        />
        <button type="submit">Search</button>
      </form>

      <ul className="suggestions">
        {SUGGESTED_SEARCHES.map((suggestion) => (
          <li key={suggestion}>
            <button type="button" onClick={() => onSearchSubmit(suggestion)}>
              {suggestion}
            </button>
          </li>
        ))}
      </ul>

      {searchSubmitted === "" ? (
        <p className="empty">
          Try a metric you care about, a behaviour, or a time of day. A finding that failed the evidence bar still
          shows up here, with the reason it was not published.
        </p>
      ) : hits.length === 0 ? (
        <p className="empty">Nothing in the evidence matches “{searchSubmitted}”.</p>
      ) : (
        <ol className="evidence-results">
          {hits.map((hit, index) => {
            const hitKey = `${hit.kind}:${hit.title}`;
            const contextId = `rejection-context-${index}`;
            const isExpanded = expanded === hitKey;
            return (
              <li key={hitKey} className="card evidence-hit">
                <header className="history-entry__header">
                  <h3>
                    {hit.finding ? (
                      <button
                        type="button"
                        className="evidence-hit__title-button"
                        onClick={() => onOpenFinding(hit.finding!.id)}
                      >
                        {hit.title}
                      </button>
                    ) : (
                      hit.title
                    )}
                  </h3>
                  <span className="finding__meta">{EVIDENCE_HIT_LABEL[hit.kind]}</span>
                </header>
                <p>{hit.summary}</p>
                {hit.finding ? (
                  <p className="muted">
                    {hit.finding.replicationStatus ? (
                      <>
                        {hit.finding.replicationStatus === "contradicted" ? (
                          <span className="pill pill--replication-contradicted">
                            {REPLICATION_LABEL[hit.finding.replicationStatus]}
                          </span>
                        ) : (
                          <span className="finding__meta">{REPLICATION_LABEL[hit.finding.replicationStatus]}</span>
                        )}{" "}
                      </>
                    ) : null}
                    {hit.finding.effect.label} · {hit.finding.sampleDescription}
                  </p>
                ) : null}
                {hit.finding && hit.signature && historySignatures.has(hit.signature) ? (
                  <p>
                    <button
                      type="button"
                      className="evidence-hit__history-button"
                      onClick={() => onOpenHistory(hit.signature!)}
                    >
                      See how this changed over time
                    </button>
                  </p>
                ) : null}
                {hit.rejection ? (
                  <>
                    <p className="muted">Why it was not published: {hit.rejection.reason}</p>
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      aria-controls={contextId}
                      onClick={() => setExpanded(isExpanded ? null : hitKey)}
                    >
                      {isExpanded ? "Hide context" : "Show context"}
                    </button>
                    {isExpanded ? (
                      <RejectionContext
                        id={contextId}
                        rejection={hit.rejection}
                        family={rejected.filter((entry) => entry.outcomeMetricId === hit.rejection!.outcomeMetricId)}
                        registry={pulse.registry}
                      />
                    ) : null}
                    {scanForRejection(hit.rejection, scans) ? (
                      <p>
                        <button
                          type="button"
                          className="evidence-hit__history-button"
                          onClick={() =>
                            onOpenScan(scanForRejection(hit.rejection!, scans)!.scanId, hit.rejection!.reason)
                          }
                        >
                          View the scan that checked this
                        </button>
                      </p>
                    ) : null}
                  </>
                ) : null}
                {hit.hypothesis ? <p className="muted">{hit.hypothesis.status.replace(/-/g, " ")} hypothesis</p> : null}
                {hit.experimentResult ? (
                  <p className={`muted verdict verdict--${hit.experimentResult.verdict}`}>
                    {hit.experimentResult.verdict.replace(/-/g, " ")} experiment
                  </p>
                ) : null}
                {hit.matchedTerms.length > 0 ? (
                  <p className="muted evidence-hit__terms">matched: {hit.matchedTerms.join(", ")}</p>
                ) : null}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

/**
 * The context of a rejected claim: which outcome and exposure it compared,
 * and the rest of the family of questions asked about that outcome in the
 * same scan. A rejection is only meaningful next to its siblings.
 */
function RejectionContext({
  id,
  rejection,
  family,
  registry,
}: {
  id: string;
  rejection: RejectedClaim;
  family: readonly RejectedClaim[];
  registry: MetricRegistry;
}): React.JSX.Element {
  const outcome = registry.get(rejection.outcomeMetricId)?.name ?? rejection.outcomeMetricId;
  const exposure = rejection.exposureMetricId
    ? (registry.get(rejection.exposureMetricId)?.name ?? rejection.exposureMetricId)
    : null;

  return (
    <div className="evidence-hit__context" id={id}>
      <dl className="finding__stats">
        <div>
          <dt>Outcome checked</dt>
          <dd>{outcome}</dd>
        </div>
        {exposure ? (
          <div>
            <dt>Exposure compared</dt>
            <dd>{exposure}</dd>
          </div>
        ) : null}
        <div>
          <dt>Question</dt>
          <dd>{rejection.question}</dd>
        </div>
        <div>
          <dt>Failed because</dt>
          <dd>{rejection.reason}</dd>
        </div>
      </dl>
      <p className="muted">
        One of {family.length} question(s) asked about {outcome} in this scan — none of them were published.
      </p>
      <ul>
        {family.map((sibling) => (
          <li key={sibling.question}>{sibling.question}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Finds the discovery scan that produced a rejected claim. Scans are keyed
 * by outcome, exposure and reason — the question text is not persisted in the
 * scan record — which is unambiguous because the reason carries the p-value.
 */
function scanForRejection(
  rejection: RejectedClaim,
  scans: readonly InsightScanRecord[],
): InsightScanRecord | null {
  return (
    scans.find((scan) =>
      scan.rejected.some(
        (entry) =>
          entry.outcomeMetricId === rejection.outcomeMetricId &&
          (entry.exposureMetricId ?? "") === (rejection.exposureMetricId ?? "") &&
          entry.reason === rejection.reason,
      ),
    ) ?? null
  );
}

/**
 * A discovery scan as a destination: what it analysed, what it published,
 * and every question it asked and declined — the rejection's context is the
 * scan that produced it.
 */
function ScanDetail({
  scan,
  focusRejectionReason,
  highlight,
  currentFindingIds,
  onOpenFinding,
  registry,
}: {
  scan: InsightScanRecord;
  /** The rejection the user came from, marked inside the declined list. */
  focusRejectionReason: string | null;
  /** Transient: flash the card on arrival. */
  highlight: boolean;
  /** Findings still published today — only those can be opened as cards. */
  currentFindingIds: ReadonlySet<string>;
  onOpenFinding: (findingId: string) => void;
  registry: MetricRegistry;
}): React.JSX.Element {
  return (
    <article
      id={`scan-${scan.scanId}`}
      className={`card scan-detail${highlight ? " scan--highlight" : ""}`}
    >
      <header className="history-entry__header">
        <h3>Discovery scan {scan.scanId}</h3>
        <span className="finding__meta">Scan record</span>
      </header>
      <p className="muted">
        {formatDay(scan.at)} · {scan.eventCount} event(s) analysed
      </p>
      <dl className="finding__stats">
        <div>
          <dt>Findings published</dt>
          <dd>{scan.totals.findings}</dd>
        </div>
        <div>
          <dt>Questions checked, declined</dt>
          <dd>{scan.totals.rejected}</dd>
        </div>
        <div>
          <dt>Family size</dt>
          <dd>{scan.totals.familySize}</dd>
        </div>
        <div>
          <dt>Families</dt>
          <dd>{scan.totals.familyCount}</dd>
        </div>
        <div>
          <dt>Expected false discoveries</dt>
          <dd>{scan.totals.expectedFalseDiscoveries.toFixed(1)}</dd>
        </div>
      </dl>
      <h4>Findings published in this scan</h4>
      {scan.findings.length === 0 ? (
        <p className="muted">None — nothing met the evidence bar.</p>
      ) : (
        <ul>
          {scan.findings.map((finding) =>
            currentFindingIds.has(finding.id) ? (
              <li key={finding.id}>
                <button
                  type="button"
                  className="scan-detail__finding-button"
                  onClick={() => onOpenFinding(finding.id)}
                >
                  {finding.title}
                </button>{" "}
                <span className="muted">({finding.effect.label})</span>
              </li>
            ) : (
              <li key={finding.id}>
                {finding.title} <span className="muted">({finding.effect.label})</span>
              </li>
            ),
          )}
        </ul>
      )}
      <h4>Questions checked and declined</h4>
      {scan.rejected.length === 0 ? (
        <p className="muted">None.</p>
      ) : (
        <ul>
          {scan.rejected.map((entry, index) => {
            const focused = focusRejectionReason === entry.reason;
            const outcome = registry.get(entry.outcomeMetricId)?.name ?? entry.outcomeMetricId;
            const exposure = entry.exposureMetricId
              ? (registry.get(entry.exposureMetricId)?.name ?? entry.exposureMetricId)
              : null;
            return (
              <li
                key={`${entry.outcomeMetricId}-${index}`}
                className={focused ? "scan-detail__rejected--focused" : undefined}
              >
                {focused ? (
                  <p>
                    <strong>You came from this rejection</strong>
                  </p>
                ) : null}
                {entry.question ?? `Checked ${outcome}${exposure ? ` against ${exposure}` : ""} and not published.`}
                <span className="muted"> — {entry.reason}</span>
              </li>
            );
          })}
        </ul>
      )}
    </article>
  );
}


