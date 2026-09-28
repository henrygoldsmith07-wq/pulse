/**
 * Cross-app timeline: what happened, when, from every connected source.
 *
 * Split out of App.tsx so the shell keeps only the shell. Presentation only -
 * every number here was computed by the engine.
 */

import { useMemo } from "react";
import type { Pulse } from "../../pulse.js";

export function TimelinePanel({ pulse }: { pulse: Pulse }): React.JSX.Element {
  const timeline = useMemo(() => pulse.timeline(), [pulse]);
  const recent = timeline.days.slice(-14).reverse();

  return (
    <section role="tabpanel" id="panel-timeline" aria-labelledby="tab-timeline" tabIndex={-1}>
      <h2>Cross-app timeline</h2>
      <p className="muted">
        {timeline.totalEvents} events from {timeline.sources.length} sources. Showing the last {recent.length} days with
        data.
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
              <td>{day.sources.join(", ") || "â€”"}</td>
              <td>{Math.round(day.activeMinutes)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
