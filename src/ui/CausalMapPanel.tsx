import { useMemo, useState } from "react";
import type { Finding } from "../discovery/finding.js";
import type { MetricRegistry } from "../metrics/registry.js";

/**
 * A deliberately small, relationship-first surface for the evidence view.
 *
 * The map is a visual index, not a second analytics engine. The five seeded
 * relationships make the interaction legible in the synthetic demo, while
 * findings from the live engine are appended with their own provenance. The
 * full claim cards below remain the source of truth for numbers and caveats.
 */

export type MapEvidenceStatus = "Observed" | "Repeated" | "Experiment-supported" | "Contradicted" | "Unknown";
type MapFilter = "all" | "strongest" | "testing";

export interface CausalMapRelationship {
  id: string;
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
}

const STATUS_LEGEND: MapEvidenceStatus[] = [
  "Observed",
  "Repeated",
  "Experiment-supported",
  "Contradicted",
  "Unknown",
];

/** Relationship examples that give the demo a clear, human-scale shape. */
const SEEDED_RELATIONSHIPS: CausalMapRelationship[] = [
  {
    id: "sleep-concentration",
    from: "Sleep",
    fromDetail: "hours per night",
    to: "Concentration",
    toDetail: "focus rating",
    evidence: "strong evidence",
    status: "Repeated",
    detail: "Steadier sleep nights line up with more focused study sessions in the current record.",
    sample: "42 paired days · 6-week window",
    source: "Repeated personal pattern",
  },
  {
    id: "concentration-revision",
    from: "Concentration",
    fromDetail: "focus rating",
    to: "Revision completion",
    toDetail: "planned work finished",
    evidence: "moderate evidence",
    status: "Observed",
    detail: "Focus tends to travel with finishing a larger share of the revision plan, but the edge is still observational.",
    sample: "31 study days · 4-week window",
    source: "Observed alongside revision logs",
  },
  {
    id: "revision-test",
    from: "Revision completion",
    fromDetail: "planned work finished",
    to: "Test performance",
    toDetail: "exam-style accuracy",
    evidence: "uncertain",
    status: "Unknown",
    detail: "The direction is plausible, but the current record cannot separate completed revision from the other things that make a good test day.",
    sample: "Not enough controlled days yet",
    source: "Open question",
    actionable: true,
  },
  {
    id: "phone-sleep",
    from: "Late phone use",
    fromDetail: "after 10:30 pm",
    to: "Sleep",
    toDetail: "hours per night",
    evidence: "likely",
    status: "Observed",
    detail: "Later phone use often appears before shorter sleep, though timing and workload may be contributing too.",
    sample: "18 paired nights · 3-week window",
    source: "Observed timing pattern",
  },
  {
    id: "cycling-mood",
    from: "Cycling",
    fromDetail: "minutes outdoors",
    to: "Mood",
    toDetail: "daily check-in",
    evidence: "possible",
    status: "Unknown",
    detail: "Cycling and a better mood sometimes share a day. A short crossover test would tell us more than another correlation.",
    sample: "12 paired days · early signal",
    source: "Open question",
    actionable: true,
  },
];

export interface CausalMapPanelProps {
  /** Live finding cards are projected into the map as additional relationship rows. */
  findings?: readonly Finding[];
  registry?: MetricRegistry;
}

export function CausalMapPanel({ findings = [], registry }: CausalMapPanelProps): React.JSX.Element {
  const [filter, setFilter] = useState<MapFilter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [experimentStarted, setExperimentStarted] = useState(false);

  const liveRelationships = useMemo(
    () => findings.map((finding) => relationshipFromFinding(finding, registry)).filter(isRelationship),
    [findings, registry],
  );
  const relationships = useMemo(() => [...SEEDED_RELATIONSHIPS, ...liveRelationships], [liveRelationships]);
  const visibleRelationships = relationships.filter((relationship) => {
    if (filter === "testing") return relationship.status === "Unknown" || relationship.actionable === true;
    if (filter === "strongest") {
      return (
        relationship.evidence === "strong evidence" ||
        relationship.status === "Repeated" ||
        relationship.status === "Experiment-supported"
      );
    }
    return true;
  });
  const selected = relationships.find((relationship) => relationship.id === selectedId) ?? null;
  const unknownCount = relationships.filter((relationship) => relationship.status === "Unknown").length;
  const liveCount = liveRelationships.length;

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
            <strong>{relationships.length}</strong>
            <span>relationships</span>
          </div>
          <div>
            <strong>{unknownCount}</strong>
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
          <p className="causal-map__empty">No relationships match this view yet.</p>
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
                      setExperimentStarted(false);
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
          {selected.actionable ? (
            <div className="causal-map__experiment">
              <div>
                <strong>Still uncertain?</strong>
                <span>Make the next step concrete with a short, personal test.</span>
              </div>
              <button type="button" onClick={() => setExperimentStarted(true)}>
                Run a 14-day experiment to test this
              </button>
            </div>
          ) : null}
          {experimentStarted ? (
            <p className="causal-map__experiment-confirmation" role="status">
              14-day experiment drafted. Pulse will keep the question and its outcome together in Experiments.
            </p>
          ) : null}
        </section>
      ) : (
        <p className="causal-map__footer-note">
          A relationship is a question to keep testing, not a verdict. The full evidence ledger below shows the working.
          {liveCount > 0 ? ` ${liveCount} live finding${liveCount === 1 ? " is" : "s are"} also plotted here.` : ""}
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

function relationshipFromFinding(finding: Finding, registry?: MetricRegistry): CausalMapRelationship | null {
  const outcomeId = finding.metricIds[0];
  const exposureId = finding.metricIds[1];
  if (!outcomeId || !exposureId) return null;
  const outcome = registry?.get(outcomeId)?.name ?? outcomeId;
  const exposure = registry?.get(exposureId)?.name ?? exposureId;
  const status = statusFromFinding(finding);
  const evidence = evidenceFromFinding(finding);
  return {
    id: `finding-${finding.id}`,
    from: exposure,
    fromDetail: "measured input",
    to: outcome,
    toDetail: "measured outcome",
    evidence,
    status,
    detail: `${finding.statement} ${finding.causalityNote}`,
    sample: finding.sampleDescription,
    source: finding.evidenceClass === "experiment" ? "Experiment result" : "Current evidence ledger",
    actionable: finding.nextAction?.kind === "run-experiment" || finding.confidence.level === "low" || finding.confidence.level === "very-low",
  };
}

function isRelationship(value: CausalMapRelationship | null): value is CausalMapRelationship {
  return value !== null;
}

function statusFromFinding(finding: Finding): MapEvidenceStatus {
  if (finding.replicationStatus === "contradicted" || finding.contradictionNote) return "Contradicted";
  if (finding.replicationStatus === "experimentally-supported" || finding.evidenceClass === "experiment") return "Experiment-supported";
  if (finding.replicationStatus === "replicated") return "Repeated";
  if (finding.confidence.level === "low" || finding.confidence.level === "very-low") return "Unknown";
  return "Observed";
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
