/**
 * First-run onboarding — the welcome that teaches by showing.
 *
 * A new user should understand Pulse in one sentence, connect or import
 * something, see how much history exists, and land on a real first result —
 * never an empty dashboard. So this flow answers, in order:
 *
 *   1. what Pulse does (one sentence, no jargon)
 *   2. how to get data in (connect a source or import a file)
 *   3. what coverage exists now
 *   4. how much of it is enough, and for what
 *   5. what the first useful next step is
 *
 * The evidence model is taught by the copy rather than by documentation: the
 * progress sentences name the same 14-day floor the discovery engine enforces,
 * so the user learns the real rule and sees Pulse obey it.
 */

import React from "react";
import type { ReadinessReport, MetricReadiness, SourceReadiness } from "../../reports/readiness.js";

export interface OnboardingPanelProps {
  readiness: ReadinessReport;
  /** Open the import flow. */
  onImport: () => void;
  /** Open source management to connect something. */
  onConnect: () => void;
  /** Run discovery and go to the first result. */
  onAnalyse: () => void;
  /** Skip onboarding and enter the product. */
  onContinue: () => void;
}

const STATUS_LABEL: Record<SourceReadiness["status"], string> = {
  "no-data": "No data yet",
  collecting: "Collecting",
  useful: "Useful",
  rich: "Rich history",
};

/**
 * The first question is about the person, not the product: each answer names
 * the part of Pulse that would answer it, so the first screen already shows
 * what the app will do for them.
 */
const GOALS: { id: string; label: string; payoff: string }[] = [
  {
    id: "focus",
    label: "I can't focus when I study",
    payoff: "Pulse tests whether sleep, exercise and time of day actually move your recall accuracy — and shows how big the effect is.",
  },
  {
    id: "energy",
    label: "My energy crashes",
    payoff: "Pulse compares your energy on high-step, short-sleep and late-study days, and only reports a difference once the sample can support it.",
  },
  {
    id: "habits",
    label: "I can't keep habits going",
    payoff: "Pulse tracks habit completion against the days around it, including the days you log nothing at all.",
  },
  {
    id: "unsure",
    label: "I just want to see what's there",
    payoff: "Pulse looks for every relationship in your data, corrects for how many it tested, and lists the ones that survive.",
  },
];

export function OnboardingPanel({
  readiness,
  onImport,
  onConnect,
  onAnalyse,
  onContinue,
}: OnboardingPanelProps): React.JSX.Element {
  const readyMetrics = readiness.metrics.filter((metric) => metric.ready);
  const collectingMetrics = readiness.metrics.filter((metric) => !metric.ready).slice(0, 4);
  const [goal, setGoal] = React.useState<string | null>(null);
  const chosenGoal = GOALS.find((entry) => entry.id === goal) ?? null;

  return (
    <section className="onboarding" aria-labelledby="onboarding-heading">
      <h2 id="onboarding-heading">Welcome to Pulse</h2>
      <p className="onboarding__lede">{readiness.whatPulseDoes}</p>

      <section className="onboarding__section" aria-labelledby="onboarding-goal-heading">
        <h3 id="onboarding-goal-heading">What's holding you back?</h3>
        <div className="onboarding__goals" role="group" aria-label="What's holding you back?">
          {GOALS.map((entry) => (
            <button
              type="button"
              key={entry.id}
              aria-pressed={goal === entry.id}
              className={
                goal === entry.id ? "onboarding__goal-choice onboarding__goal-choice--active" : "onboarding__goal-choice"
              }
              onClick={() => setGoal(entry.id)}
            >
              {entry.label}
            </button>
          ))}
        </div>
        {chosenGoal ? <p className="onboarding__payoff">{chosenGoal.payoff}</p> : null}
      </section>

      {readiness.isEmpty ? (
        <section className="onboarding__section" aria-labelledby="onboarding-data-heading">
          <h3 id="onboarding-data-heading">Bring in your data</h3>
          <p>
            Pulse works entirely on this device. Nothing is uploaded, and nothing is analysed until it is here.
          </p>
          <div className="actions">
            <button type="button" onClick={onImport}>
              Import a CSV or JSON file
            </button>
            <button type="button" onClick={onConnect}>
              Connect a source
            </button>
          </div>
        </section>
      ) : null}

      <section className="onboarding__section" aria-labelledby="onboarding-coverage-heading">
        <h3 id="onboarding-coverage-heading">Your coverage</h3>
        <p>{readiness.progressMessage}</p>
        {readiness.earliestDate && readiness.latestDate ? (
          <p className="muted">
            {readiness.earliestDate} to {readiness.latestDate} · {readiness.totalEvents} events
          </p>
        ) : null}

        <ul className="onboarding__sources">
          {readiness.sources.map((source) => (
            <li key={source.source}>
              <strong>{source.source}</strong>{" "}
              <span className={`onboarding__status onboarding__status--${source.status}`}>
                {STATUS_LABEL[source.status]}
              </span>
              <p className="muted">{source.message}</p>
            </li>
          ))}
        </ul>
      </section>

      {readyMetrics.length > 0 ? (
        <section className="onboarding__section" aria-labelledby="onboarding-ready-heading">
          <h3 id="onboarding-ready-heading">Ready to analyse</h3>
          <p className="muted">
            These have enough distinct days behind them for Pulse to ask real questions:
          </p>
          <ul>
            {readyMetrics.slice(0, 6).map((metric) => (
              <li key={metric.metricId}>{metric.message}</li>
            ))}
          </ul>
        </section>
      ) : null}

      {collectingMetrics.length > 0 ? (
        <section className="onboarding__section" aria-labelledby="onboarding-collecting-heading">
          <h3 id="onboarding-collecting-heading">Still collecting</h3>
          <p className="muted">
            Pulse needs around {14} distinct days of data before it will test a relationship — fewer than that
            and the statistics are guesswork, so it says so instead.
          </p>
          <ul>
            {collectingMetrics.map((metric) => (
              <li key={metric.metricId}>{metric.message}</li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="onboarding__section" aria-labelledby="onboarding-next-heading">
        <h3 id="onboarding-next-heading">What to do next</h3>
        <p>{readiness.nextStep}</p>
        <div className="actions">
          {readiness.canAnalyse ? (
            <button type="button" onClick={onAnalyse}>
              See what Pulse found
            </button>
          ) : (
            <button type="button" onClick={onImport}>
              Import a CSV or JSON file
            </button>
          )}
          <button type="button" onClick={onContinue}>
            {readiness.canAnalyse ? "Go to Today" : "Continue"}
          </button>
        </div>
      </section>
    </section>
  );
}

export type { MetricReadiness, SourceReadiness, ReadinessReport };
