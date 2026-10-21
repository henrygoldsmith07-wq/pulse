/**
 * Cross-app timeline: what happened, when, from every connected source.
 *
 * Split out of App.tsx so the shell keeps only the shell. Presentation only -
 * every number here was computed by the engine.
 */

import { useMemo } from "react";
import type { Pulse } from "../../pulse.js";

export function TimelinePanel({ pulse, revision }: { pulse: Pulse; revision: number }): React.JSX.Element {
  // `revision` is how this view learns the engine changed, as elsewhere: the
  // timeline is computed from stored events, so without it the table kept
  // showing the state from the moment the panel was first drawn.
  /* eslint-disable react-hooks/exhaustive-deps */
  const timeline = useMemo(() => pulse.timeline(), [pulse, revision]);
  /* eslint-enable react-hooks/exhaustive-deps */
  const recent = timeline.days.slice(-14).reverse();

  return (
    <section role="tabpanel" id="panel-timeline" aria-labelledby="tab-timeline" tabIndex={-1}>
      <h2>Cross-app timeline</h2>
      {timeline.totalEvents === 0 ? (
        <p className="empty">
          Nothing has arrived yet. Connect a source or import a history file and every day it covers will be listed
          here.
        </p>
      ) : (
        <>
          <p className="muted">
            {timeline.totalEvents} events from {timeline.sources.length} sources. Showing the last {recent.length} days
            with data.
          </p>
          <table>
            <caption className="visually-hidden">Recent daily activity across all connected sources</caption>
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Events</th>
                <th scope="col">Sources</th>
                <th scope="col">Active minutes</th>
              </tr>
            </thead>
            <tbody>
              {recent.map((day) => (
                <tr key={day.date}>
                  <th scope="row">{day.date}</th>
                  <td>{day.totalEvents}</td>
                  <td>{day.sources.join(", ") || "—"}</td>
                  <td>{Math.round(day.activeMinutes)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}
