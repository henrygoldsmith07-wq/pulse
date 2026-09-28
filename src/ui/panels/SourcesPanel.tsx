/**
 * Sources, privacy and data quality.
 *
 * Split out of App.tsx. Shows each connector's consent state read live from the
 * source app, the health dashboard, and the research export. The research export
 * is de-identified and statistics-first: no raw events and no free text.
 */

import type { Pulse } from "../../pulse.js";
import type { Connector, SourceConsentStatus } from "../../connectors/types.js";

function downloadResearchExport(pulse: Pulse): void {
  const payload = JSON.stringify(pulse.researchExport(), null, 2);
  const url = URL.createObjectURL(new Blob([payload], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `pulse-research-export-${new Date().toISOString().slice(0, 10)}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
}

/**
 * The source app's own Pulse gate, read live from its storage. A revoked flag
 * is shown as "paused at source" so a source the user switched off in its own
 * app is visibly stopped here, not silently quiet. Sources without an app-side
 * gate (Forq, French Practice) say so rather than pretending to be consented.
 */
function AppSideConsent({ connector }: { connector: Connector }): React.JSX.Element {
  const status: SourceConsentStatus | null | undefined = connector.consentStatus?.();
  if (!status) {
    return (
      <p className="muted">
        App-side opt-in: <strong>none</strong> â€” this source shares whenever it has data.
      </p>
    );
  }
  if (status.kind === "server") {
    return (
      <p className="muted">
        App-side opt-in: <strong>gated server-side</strong> â€” {status.message}
      </p>
    );
  }
  if (status.granted) {
    return (
      <p className="muted">
        App-side opt-in: <strong>granted</strong> â€” {status.message}
      </p>
    );
  }
  return (
    <p className="warn">
      App-side opt-in: <strong>paused at source</strong> â€” {status.message}
    </p>
  );
}

export function SourcesPanel({
  pulse,
  quality,
  onChange,
}: {
  pulse: Pulse;
  quality: ReturnType<Pulse["quality"]>;
  onChange: () => void;
}): React.JSX.Element {
  const connectors = pulse.listConnectors();
  const qualityBySource = new Map(quality.map((entry) => [String(entry.source), entry]));
  const dashboard = pulse.connectorDashboard({ windowDays: 30 });

  return (
    <section role="tabpanel" id="panel-sources" aria-labelledby="tab-sources" tabIndex={-1}>
      <section className="connector-dashboard" aria-labelledby="connector-dashboard-title">
        <div className="section-heading">
          <div>
            <p className="eyebrow">Connector health dashboard</p>
            <h2 id="connector-dashboard-title">Are the inputs still telling the truth?</h2>
          </div>
          <span className="status status--controlled">{dashboard.summary.healthy}/{dashboard.summary.connected} healthy</span>
        </div>
        <div className="connector-health-grid">
          {/* Health is about the inputs actually feeding the analysis. Every
              known source is registered, connected or not; the list of ones
              you could add is the "Connected sources" section below. */}
          {dashboard.cards.filter((card) => card.connected).map((card) => (
            <article className="connector-health-card" key={String(card.source)}>
              <div className="section-heading"><strong>{card.name}</strong><span className={`status status--${card.freshness === "fresh" ? "controlled" : card.freshness === "unknown" ? "checked-balanced" : "uncontrolled"}`}>{card.freshness}</span></div>
              <p className="muted">{card.eventCount} events · {card.daysWithData}/{card.coverageDays} days covered</p>
              {card.attention.length ? <details><summary>Recovery guidance ({card.attention.length})</summary><ul>{card.attention.map((item) => <li key={item.message} className={item.severity === "critical" ? "warn" : "muted"}>{item.message}{item.remedy ? ` â€” ${item.remedy}` : ""}</li>)}</ul></details> : <p className="muted">No recovery action needed.</p>}
            </article>
          ))}
        </div>
        {dashboard.blackoutDays.length ? <p className="muted">Shared quiet days are treated as a possible blackout, not five separate connector faults: {dashboard.blackoutDays.length} day(s) in the window.</p> : null}
      </section>

      <section className="card" aria-labelledby="research-export-title">
        <h2 id="research-export-title">Research export</h2>
        <p className="muted">
          A de-identified, statistics-first snapshot for sharing with a researcher or a study: findings with effect
          sizes, confidence intervals and corrected p-values, experiment verdicts, and data coverage. No raw events, no
          free text, no authored beliefs, and no sensitive sources.
        </p>
        <div className="actions">
          <button type="button" onClick={() => downloadResearchExport(pulse)}>
            Download research export
          </button>
        </div>
      </section>

      <h2>Connected sources</h2>
      <p className="muted">
        Pulse processes everything on this device. Each source is connected separately, can be revoked at any time, and
        its data can be deleted on its own.
      </p>

      {connectors.map((connector) => {
        const grant = pulse.consent.get(connector.id);
        const health = qualityBySource.get(String(connector.id));
        return (
          <article key={String(connector.id)} className="card">
            <h3>{connector.name}</h3>
            <p>{connector.description}</p>
            {connector.requiresExplicitPermission ? (
              <p className="warn">This source holds sensitive personal data and must be granted on its own.</p>
            ) : null}

            <h4>What Pulse would read</h4>
            <ul>
              {connector.scopes.map((scope) => (
                <li key={scope.id}>
                  {scope.description}
                  {scope.readsContent ? <span className="warn"> (derived from what you wrote)</span> : null}
                </li>
              ))}
            </ul>

            <p>
              Status: <strong>{grant?.granted ? "connected" : "not connected"}</strong>
              {health ? (
                <>
                  {" "}
                  â€” data quality <strong>{health.grade}</strong> ({health.eventCount} events)
                </>
              ) : null}
            </p>
            <AppSideConsent connector={connector} />

            {health && health.issues.length > 0 ? (
              <ul>
                {health.issues.map((issue) => (
                  <li key={issue.message} className={issue.severity === "info" ? "muted" : "warn"}>
                    {issue.message}
                    {issue.remedy ? <span className="muted"> â€” {issue.remedy}</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}

            <div className="actions">
              {grant?.granted ? (
                <button
                  type="button"
                  onClick={() => {
                    void pulse.forgetSource(connector.id).then(onChange);
                  }}
                >
                  Revoke and delete all {connector.name} data
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    pulse.connect(connector.id);
                    onChange();
                  }}
                >
                  Connect {connector.name}
                </button>
              )}
            </div>
          </article>
        );
      })}
    </section>
  );
}
