/**
 * Sources, privacy and data quality.
 *
 * Split out of App.tsx. Shows each connector's consent state read live from the
 * source app, the health dashboard, and the research export. The research export
 * is de-identified and statistics-first: no raw events and no free text.
 */

import { useEffect, useState } from "react";
import type { Pulse } from "../../pulse.js";
import type { Connector, SourceConsentStatus } from "../../connectors/types.js";
import { auditActionLabel, type ChainVerification } from "../../privacy/audit.js";

/**
 * Downloads the research export and records that it happened.
 *
 * The recording is part of the download, not a separate button: an audit
 * trail that logs exports only when someone remembers to is not a trail.
 * The entry is written before the file is handed over, so an export that
 * reached the user is always an export the trail knows about.
 */
async function downloadResearchExport(pulse: Pulse): Promise<void> {
  const payload = pulse.researchExport();
  await pulse.recordExportCreated({ format: "research", count: payload.coverage.eventCount });
  const url = URL.createObjectURL(new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));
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
        App-side opt-in: <strong>none</strong> — this source shares whenever it has data.
      </p>
    );
  }
  if (status.kind === "server") {
    return (
      <p className="muted">
        App-side opt-in: <strong>gated server-side</strong> — {status.message}
      </p>
    );
  }
  if (status.granted) {
    return (
      <p className="muted">
        App-side opt-in: <strong>granted</strong> — {status.message}
      </p>
    );
  }
  return (
    <p className="warn">
      App-side opt-in: <strong>paused at source</strong> — {status.message}
    </p>
  );
}

/**
 * The privacy audit trail, shown where the sources it describes are listed.
 *
 * The engine had a hash-chained audit format and nothing wrote to it, so
 * "what did Pulse do with my data?" had no answer the user could reach. Now
 * every connection, revocation, deletion, export and sync lands here, and
 * the chain is verified on render: each entry carries the hash of the one
 * before it, so a line that was altered or removed breaks the chain and is
 * reported as broken instead of quietly vanishing.
 */
function AuditTrail({ pulse, revision }: { pulse: Pulse; revision: number }): React.JSX.Element {
  const [chain, setChain] = useState<ChainVerification | null>(null);
  const [entries, setEntries] = useState<ReturnType<Pulse["audit"]["list"]>>([]);

  useEffect(() => {
    let live = true;
    // The trail is written through a queue, so a read taken the instant a
    // button was pressed would miss the entry that button produced. Flush
    // first, then read.
    void (async () => {
      await pulse.flushAudit();
      const list = pulse.audit.list();
      const verification = await pulse.audit.verifyChain();
      if (!live) return;
      setEntries([...list].reverse());
      setChain(verification);
    })();
    return () => {
      live = false;
    };
  }, [pulse, revision]);

  return (
    <section className="card" aria-labelledby="audit-trail-title">
      <h2 id="audit-trail-title">Privacy audit trail</h2>
      <p className="muted">
        Every source you connect, revoke or delete, every export you create and every sync is recorded here. Each entry
        carries the hash of the one before it, so an entry that is altered or removed breaks the chain and is reported
        rather than quietly disappearing.
      </p>
      {chain ? (
        <p className={chain.valid ? "muted" : "warn"} role="status">
          {chain.valid
            ? `Chain verified — ${chain.length} ${chain.length === 1 ? "entry" : "entries"}, none altered.`
            : `Chain broken at entry ${chain.brokenAt ?? "?"}. An entry was altered or removed.`}
        </p>
      ) : null}
      {entries.length === 0 ? (
        <p className="empty">Nothing has been recorded yet.</p>
      ) : (
        <ol className="audit-trail">
          {entries.map((entry) => (
            <li key={entry.seq}>
              <span className="audit-trail__action">{auditActionLabel(entry.action)}</span>
              <span className="muted">
                {" "}
                {entry.subjectId ?? "the whole ledger"} · {new Date(entry.at).toLocaleString()}
              </span>
              {typeof entry.meta?.count === "number" ? <span className="muted"> · {entry.meta.count} events</span> : null}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export function SourcesPanel({
  pulse,
  quality,
  revision,
  onChange,
}: {
  pulse: Pulse;
  quality: ReturnType<Pulse["quality"]>;
  revision: number;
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
              <div className="section-heading"><strong>{card.name}</strong><span className={`status status--${card.freshness === "fresh" ? "controlled" : card.freshness === "unknown" ? "unknown" : "uncontrolled"}`}>{card.freshness}</span></div>
              <p className="muted">{card.eventCount} events · {card.daysWithData}/{card.coverageDays} days covered</p>
              {card.attention.length ? <details><summary>Recovery guidance ({card.attention.length})</summary><ul>{card.attention.map((item) => <li key={item.message} className={item.severity === "critical" ? "warn" : "muted"}>{item.message}{item.remedy ? ` — ${item.remedy}` : ""}</li>)}</ul></details> : <p className="muted">No recovery action needed.</p>}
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
          <button type="button" onClick={() => { void downloadResearchExport(pulse); }}>
            Download research export
          </button>
        </div>
      </section>

      <AuditTrail pulse={pulse} revision={revision} />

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
                  — data quality <strong>{health.grade}</strong> ({health.eventCount} events)
                </>
              ) : null}
            </p>
            <AppSideConsent connector={connector} />

            {health && health.issues.length > 0 ? (
              <ul>
                {health.issues.map((issue) => (
                  <li key={issue.message} className={issue.severity === "info" ? "muted" : "warn"}>
                    {issue.message}
                    {issue.remedy ? <span className="muted"> — {issue.remedy}</span> : null}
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
