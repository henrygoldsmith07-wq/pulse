import { useMemo, useState } from "react";
import type { Finding } from "../discovery/finding.js";
import type { EvidenceClass } from "../statistics/confidence.js";
import type { MetricRegistry } from "../metrics/registry.js";
import type { GraphEdge, GraphNode, KnowledgeGraph } from "../knowledge/graph.js";
import type { Hypothesis, HypothesisStatus } from "../hypotheses/tracker.js";
import type { ExperimentResult } from "../experiments/analysis.js";

/**
 * The personal causal map.
 *
 * Every edge on this screen comes out of the engine's own knowledge graph,
 * and that graph refuses to hold an edge that does not cite the evidence
 * behind it ("an edge without provenance cannot be added"). So a row here is
 * either a relationship the engine actually tested, or a question the person
 * has under test — and the row says which finding found it.
 *
 * The map used to open with five invented relationships so the demo had
 * something to look at. They were merged into the same list as real ones,
 * counted in the same total and given the same evidence labels, so a person
 * with their own data saw invented sample sizes ("42 paired days") presented
 * as findings. Nothing here is invented now: a thin map is the truth about a
 * thin record, and the empty state says so.
 *
 * Two kinds of row, and the map keeps them distinct:
 *   - a **relationship**: two metrics the engine tested, with the finding
 *     behind it, its confidence, its sample and the sources it came from;
 *   - a **question**: a hypothesis under test, and what the test concluded.
 */

export type MapEvidenceStatus = "Observed" | "Repeated" | "Experiment-supported" | "Contradicted" | "Unknown";
type MapFilter = "all" | "strongest" | "testing";

/** What a row is: something the engine found, or a question it has not answered. */
export type MapRowKind = "relationship" | "question";

/** What the user is asking to be tested. */
export type ExperimentTarget =
  | { kind: "finding"; findingId: string }
  | { kind: "hypothesis"; hypothesisId: string };

/** What actually happened when the user asked for a test. */
export type ExperimentOutcome = { ok: true; message: string } | { ok: false; message: string };

export interface CausalMapRelationship {
  id: string;
  kind: MapRowKind;
  from: string;
  fromDetail: string;
  to: string;
  toDetail: string;
  evidence: string;
  status: MapEvidenceStatus;
  detail: string;
  sample: string;
  source: string;
  actionable?: boolean;
  /** Confidence behind the row, 0..1. Absent for questions. */
  score?: number;
  /** What to design when the user asks to test this row. */
  target?: ExperimentTarget;
}

const STATUS_LEGEND: MapEvidenceStatus[] = [
  "Observed",
  "Repeated",
  "Experiment-supported",
  "Contradicted",
  "Unknown",
];

const EVIDENCE_CLASS_LABEL: Record<EvidenceClass, string> = {
  observation: "Observation",
  correlation: "Correlation",
  hypothesis: "Hypothesis",
  experiment: "Experiment result",
};

const QUESTION_EVIDENCE: Record<HypothesisStatus, string> = {
  proposed: "not tested yet",
  testing: "test running",
  supported: "test supported it",
  refuted: "test refuted it",
  inconclusive: "test inconclusive",
  contradicted: "contradicted",
  abandoned: "abandoned",
};

/** The confidence level at or above which a relationship counts as "strongest". */
const STRONGEST_SCORE = 0.55;

export interface CausalMapPanelProps {
  /** The engine's own graph. Every edge cites the evidence that justifies it. */
  graph?: KnowledgeGraph;
  /** Findings the graph's edges cite — the prose behind each row. */
  findings?: readonly Finding[];
  /** Tracked hypotheses: the open questions a relationship can become. */
  hypotheses?: readonly Hypothesis[];
  /** Finished experiments, so a tested question can say what it concluded. */
  results?: readonly ExperimentResult[];
  registry?: MetricRegistry;
  /** Design an experiment for a row. Returns what actually happened. */
  onDesignExperiment?: (target: ExperimentTarget) => ExperimentOutcome;
}

export function CausalMapPanel({
  graph,
  findings = [],
  hypotheses = [],
  results = [],
  registry,
  onDesignExperiment,
}: CausalMapPanelProps): React.JSX.Element {
  const [filter, setFilter] = useState<MapFilter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [experimentOutcome, setExperimentOutcome] = useState<ExperimentOutcome | null>(null);

  const relationships = useMemo(
    () => buildRows({ graph, findings, hypotheses, results, registry }),
    [graph, findings, hypotheses, results, registry],
  );
  const visibleRelationships = relationships.filter((relationship) => {
    if (filter === "testing") {
      return relationship.kind === "question" ? relationship.actionable === true : relationship.status === "Unknown";
    }
    if (filter === "strongest") {
      if (relationship.score !== undefined) return relationship.score >= STRONGEST_SCORE;
      return relationship.status === "Experiment-supported" || relationship.status === "Repeated";
    }
    return true;
  });
  const selected = relationships.find((relationship) => relationship.id === selectedId) ?? null;
  const relationshipCount = relationships.filter((relationship) => relationship.kind === "relationship").length;
  const questionCount = relationships.filter(
    (relationship) => relationship.kind === "question" && relationship.actionable === true,
  ).length;

  const startExperiment = (target: ExperimentTarget): void => {
    setExperimentOutcome(null);
    if (!onDesignExperiment) return;
    setExperimentOutcome(onDesignExperiment(target));
  };

  return (
    <section className="causal-map" aria-labelledby="causal-map-title">
      <div className="causal-map__intro">
        <div>
          <p className="causal-map__eyebrow">Personal causal map</p>
          <h3 id="causal-map-title">See what might move what.</h3>
          <p className="causal-map__lede">
            Pulse keeps relationships visible, labels how much to trust them, and turns unknowns into small experiments.
          </p>
        </div>
        <div className="causal-map__summary" role="group" aria-label="Causal map summary">
          <div>
            <strong>{relationshipCount}</strong>
            <span>relationships</span>
          </div>
          <div>
            <strong>{questionCount}</strong>
            <span>to test</span>
          </div>
        </div>
      </div>

      <div className="causal-map__toolbar">
        <div className="causal-map__filters" role="group" aria-label="Filter causal relationships">
          <FilterButton active={filter === "all"} onClick={() => setFilter("all")}>
            All
          </FilterButton>
          <FilterButton active={filter === "strongest"} onClick={() => setFilter("strongest")}>
            Strongest
          </FilterButton>
          <FilterButton active={filter === "testing"} onClick={() => setFilter("testing")}>
            Needs testing
          </FilterButton>
        </div>
        <p className="causal-map__hint">
          <span className="causal-map__hint-dot" aria-hidden="true" />
          Select an edge to inspect the evidence
        </p>
      </div>

      <div className="causal-map__legend" aria-label="Evidence status legend">
        <span className="causal-map__legend-label">Evidence status</span>
        {STATUS_LEGEND.map((status) => (
          <span key={status} className={`causal-status causal-status--${statusClass(status)}`}>
            <span className="causal-status__dot" aria-hidden="true" />
            {status}
          </span>
        ))}
      </div>

      <div className="causal-map__canvas" role="region" aria-label="Relationship map">
        <div className="causal-map__canvas-heading" aria-hidden="true">
          <span>Input</span>
          <span>Relationship</span>
          <span>Outcome</span>
        </div>
        {visibleRelationships.length === 0 ? (
          <p className="causal-map__empty">
            {relationships.length === 0
              ? "Nothing here yet. Pulse will not test a pair of metrics until each has around 14 distinct days of its own, so this map fills in as your record does."
              : "No relationships match this view yet."}
          </p>
        ) : (
          <ul className="causal-map__relationships">
            {visibleRelationships.map((relationship) => {
              const selectedEdge = relationship.id === selectedId;
              return (
                <li key={relationship.id} className={`causal-map__row${selectedEdge ? " causal-map__row--selected" : ""}`}>
                  <div className="causal-node causal-node--input">
                    <span className="causal-node__kind">Input</span>
                    <strong>{relationship.from}</strong>
                    <span>{relationship.fromDetail}</span>
                  </div>
                  <button
                    type="button"
                    className={`causal-edge causal-edge--${statusClass(relationship.status)}`}
                    aria-label={`${relationship.from} to ${relationship.to}: ${relationship.evidence}; ${relationship.status}`}
                    aria-pressed={selectedEdge}
                    onClick={() => {
                      setSelectedId(relationship.id);
                      setExperimentOutcome(null);
                    }}
                  >
                    <span className="causal-edge__line" aria-hidden="true">
                      <span className="causal-edge__arrow">→</span>
                    </span>
                    <span className="causal-edge__evidence">{relationship.evidence}</span>
                    <span className={`causal-status causal-status--${statusClass(relationship.status)}`}>
                      {relationship.status}
                    </span>
                  </button>
                  <div className="causal-node causal-node--outcome">
                    <span className="causal-node__kind">Outcome</span>
                    <strong>{relationship.to}</strong>
                    <span>{relationship.toDetail}</span>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {selected ? (
        <section className="causal-map__detail" aria-labelledby="causal-map-detail-title" aria-live="polite">
          <div className="causal-map__detail-header">
            <div>
              <p className="causal-map__eyebrow">Selected relationship</p>
              <h4 id="causal-map-detail-title">
                {selected.from} <span aria-hidden="true">→</span> {selected.to}
              </h4>
            </div>
            <button type="button" className="causal-map__close" onClick={() => setSelectedId(null)} aria-label="Close relationship details">
              ×
            </button>
          </div>
          <div className="causal-map__detail-meta">
            <span className={`causal-status causal-status--${statusClass(selected.status)}`}>{selected.status}</span>
            <span className="causal-map__detail-evidence">{selected.evidence}</span>
            <span className="causal-map__detail-source">{selected.source}</span>
          </div>
          <p>{selected.detail}</p>
          <p className="causal-map__detail-sample">{selected.sample}</p>
          {selected.actionable && selected.target && onDesignExperiment ? (
            <div className="causal-map__experiment">
              <div>
                <strong>Still uncertain?</strong>
                <span>Make the next step concrete with a short, personal test.</span>
              </div>
              <button type="button" onClick={() => startExperiment(selected.target!)}>
                Design an experiment to test this
              </button>
            </div>
          ) : null}
          {experimentOutcome ? (
            <p
              className={experimentOutcome.ok ? "causal-map__experiment-confirmation" : "warn"}
              role="status"
            >
              {experimentOutcome.message}
            </p>
          ) : null}
        </section>
      ) : (
        <p className="causal-map__footer-note">
          A relationship is a question to keep testing, not a verdict. The full evidence ledger below shows the working.
          {relationshipCount > 0
            ? ` ${relationshipCount} relationship${relationshipCount === 1 ? "" : "s"} found in your own data so far.`
            : ""}
        </p>
      )}
    </section>
  );
}

function FilterButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }): React.JSX.Element {
  return (
    <button type="button" className={`causal-map__filter${active ? " causal-map__filter--active" : ""}`} aria-pressed={active} onClick={onClick}>
      {children}
    </button>
  );
}

/**
 * Rows, in order of what they are.
 *
 * The graph is the primary source: an edge between two metrics there is a
 * relationship the engine tested, and it cites the findings that justify it.
 * Findings whose metrics are not in the catalogue yet cannot be placed in the
 * graph, so they are added directly — the evidence exists and must not
 * silently vanish. Tracked hypotheses come last: they are questions, not
 * findings, and the map must not present them as results.
 */
function buildRows(input: {
  graph?: KnowledgeGraph;
  findings: readonly Finding[];
  hypotheses: readonly Hypothesis[];
  results: readonly ExperimentResult[];
  registry?: MetricRegistry;
}): CausalMapRelationship[] {
  const { graph, findings, hypotheses, results, registry } = input;
  const findingsById = new Map(findings.map((finding) => [finding.id, finding]));
  const rows: CausalMapRelationship[] = [];
  const covered = new Set<string>();

  for (const edge of graph?.listEdges() ?? []) {
    if (edge.kind !== "associated-with" && edge.kind !== "tested-by") continue;
    const from = graph?.getNode(edge.from);
    const to = graph?.getNode(edge.to);
    // `tested-by` also joins an experiment to its hypothesis; only a pair of
    // metrics is a relationship on this map.
    if (!from || !to || from.kind !== "metric" || to.kind !== "metric") continue;
    covered.add(`${edge.from}->${edge.to}`);

    const justifying = edge.justifiedBy
      .map((id) => findingsById.get(id))
      .filter((finding): finding is Finding => finding !== undefined);
    const finding = representativeFinding(justifying);
    rows.push(
      finding
        ? relationshipRow(finding, from, to, registry)
        : graphRowWithoutFinding(edge, from, to),
    );
  }

  for (const finding of findings) {
    const outcomeId = finding.metricIds[0];
    const exposureId = finding.metricIds[1];
    if (!outcomeId || !exposureId) continue;
    if (covered.has(`metric:${exposureId}->metric:${outcomeId}`)) continue;
    rows.push(relationshipRow(finding, undefined, undefined, registry));
  }

  for (const hypothesis of hypotheses) {
    if (hypothesis.status === "abandoned") continue;
    rows.push(questionRow(hypothesis, registry, results));
  }

  return rows;
}

/**
 * When several findings justify the same relationship, the one that speaks
 * for it is the one that has not been contradicted, and after that the one
 * with the most confidence behind it.
 */
function representativeFinding(findings: readonly Finding[]): Finding | undefined {
  if (findings.length === 0) return undefined;
  return [...findings].sort((a, b) => {
    const contradicted = (finding: Finding): number =>
      finding.replicationStatus === "contradicted" || finding.contradictionNote ? 1 : 0;
    return contradicted(a) - contradicted(b) || b.confidence.score - a.confidence.score;
  })[0];
}

function relationshipRow(
  finding: Finding,
  from: GraphNode | undefined,
  to: GraphNode | undefined,
  registry: MetricRegistry | undefined,
): CausalMapRelationship {
  const outcomeId = finding.metricIds[0];
  const exposureId = finding.metricIds[1];
  const fromName = from?.label ?? metricName(exposureId, registry);
  const toName = to?.label ?? metricName(outcomeId, registry);
  return {
    id: `finding-${finding.id}`,
    kind: "relationship",
    from: fromName,
    fromDetail: metricDetail(from, exposureId, registry),
    to: toName,
    toDetail: metricDetail(to, outcomeId, registry),
    evidence: evidenceFromFinding(finding),
    status: statusFromFinding(finding),
    detail: `${EVIDENCE_CLASS_LABEL[finding.evidenceClass]}. ${finding.statement} ${finding.causalityNote}`,
    sample: finding.sampleDescription,
    source: finding.sources.length > 0 ? finding.sources.join(", ") : "Current evidence ledger",
    actionable:
      finding.nextAction?.kind === "run-experiment" ||
      finding.confidence.level === "low" ||
      finding.confidence.level === "very-low",
    score: finding.confidence.score,
    target: { kind: "finding", findingId: finding.id },
  };
}

/** A relationship the graph holds whose finding is not in the current scan. */
function graphRowWithoutFinding(
  edge: GraphEdge,
  from: GraphNode,
  to: GraphNode,
): CausalMapRelationship {
  return {
    id: `edge-${edge.id}`,
    kind: "relationship",
    from: from.label,
    fromDetail: metricDetail(from, undefined, undefined),
    to: to.label,
    toDetail: metricDetail(to, undefined, undefined),
    evidence: "evidence not in the current scan",
    status: "Unknown",
    detail: `${edge.label}. The finding behind this relationship is not in the current scan, so nothing about it is shown beyond the edge itself.`,
    sample: "Not in the current scan",
    source: "Personal knowledge graph",
  };
}

function questionRow(
  hypothesis: Hypothesis,
  registry: MetricRegistry | undefined,
  results: readonly ExperimentResult[],
): CausalMapRelationship {
  const result = results.find((candidate) => candidate.hypothesisId === hypothesis.id);
  const confounders =
    hypothesis.knownConfounders.length > 0
      ? ` Not yet ruled out: ${hypothesis.knownConfounders.join(", ")}.`
      : "";
  return {
    id: `hypothesis-${hypothesis.id}`,
    kind: "question",
    from: metricName(hypothesis.exposureMetricId, registry),
    fromDetail: "what you would change",
    to: metricName(hypothesis.outcomeMetricId, registry),
    toDetail: "what you expect to move",
    evidence: QUESTION_EVIDENCE[hypothesis.status],
    status: statusFromHypothesis(hypothesis),
    detail: `${hypothesis.statement}.${confounders}`,
    sample: result
      ? result.summary
      : `Registered ${hypothesis.createdAt.slice(0, 10)} · predicted effect ${hypothesis.predictedEffect}`,
    source: result ? "Experiment result" : "Your hypothesis library",
    actionable: hypothesis.status === "proposed",
    target: { kind: "hypothesis", hypothesisId: hypothesis.id },
  };
}

function metricName(metricId: string | undefined | null, registry: MetricRegistry | undefined): string {
  if (!metricId) return "Unknown input";
  return registry?.get(metricId)?.name ?? metricId;
}

function metricDetail(
  node: GraphNode | undefined,
  metricId: string | undefined,
  registry: MetricRegistry | undefined,
): string {
  const category = typeof node?.attributes.category === "string" ? node.attributes.category : undefined;
  const unit = typeof node?.attributes.unit === "string" ? node.attributes.unit : undefined;
  const parts = [category, unit].filter((part): part is string => typeof part === "string" && part.length > 0);
  if (parts.length > 0) return parts.join(" · ");
  const definition = metricId ? registry?.get(metricId) : undefined;
  return definition ? String(definition.category) : "measured";
}

function statusFromFinding(finding: Finding): MapEvidenceStatus {
  if (finding.replicationStatus === "contradicted" || finding.contradictionNote) return "Contradicted";
  if (finding.replicationStatus === "experimentally-supported" || finding.evidenceClass === "experiment") {
    return "Experiment-supported";
  }
  if (finding.replicationStatus === "replicated") return "Repeated";
  if (finding.confidence.level === "low" || finding.confidence.level === "very-low") return "Unknown";
  return "Observed";
}

function statusFromHypothesis(hypothesis: Hypothesis): MapEvidenceStatus {
  switch (hypothesis.status) {
    case "supported":
      return "Experiment-supported";
    case "refuted":
    case "contradicted":
      return "Contradicted";
    default:
      return "Unknown";
  }
}

function evidenceFromFinding(finding: Finding): string {
  if (finding.confidence.level === "high") return "strong evidence";
  if (finding.confidence.level === "moderate") return "moderate evidence";
  if (finding.confidence.level === "low" || finding.confidence.level === "very-low") return "uncertain";
  return "early signal";
}

function statusClass(status: MapEvidenceStatus): string {
  return status.toLowerCase().replace(/[^a-z]+/g, "-");
}
