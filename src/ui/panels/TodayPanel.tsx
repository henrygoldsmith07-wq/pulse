/**
 * The Today surface — the answer-first home.
 *
 * One question drives the layout: what changed, what matters, is there
 * anything to do, and can the answer be believed. The composition logic lives
 * in `reports/answer.ts` (pure and tested); this file is presentation and
 * progressive disclosure around it.
 *
 * The hierarchy is deliberate and short:
 *
 *   1. the main answer — one sentence, large, with its evidence class visible
 *   2. what changed — at most three items
 *   3. what deserves attention — ranked, never a metric dump
 *   4. the recommended next step — governed by the evidence ladder
 *   5. why Pulse thinks this — a details drawer carrying the statistics
 *
 * The first layer is readable in under twenty seconds. Everything else is
 * available on demand, which is where sample sizes, corrected p-values,
 * confounders and limitations live. Nothing here is encoded by colour alone:
 * every evidence state carries its label in text.
 */

import React from "react";
import type { Pulse } from "../../pulse.js";
import type { Finding } from "../../discovery/finding.js";
import type { Recommendation } from "../../recommendations/rank.js";
import type { RecommendationResponse } from "../../recommendations/value.js";
import type { TodayBrief } from "../../reports/today.js";
import { composeTodayAnswer, type TodayAnswer } from "../../reports/answer.js";

const EVIDENCE_LABEL: Record<TodayAnswer["mainEvidenceClass"], string> = {
  observation: "Observation",
  association: "Association — not a cause",
  "replicated-association": "Replicated association — ready to test",
  experiment: "Supported by your experiment",
  none: "No claim today",
};

const STRENGTH_LABEL: Record<NonNullable<TodayAnswer["nextStep"]>["strength"], string> = {
  collect: "Collect data",
  investigate: "Investigate",
  experiment: "Run an experiment",
  behave: "Act on this",
};

export interface TodayPanelProps {
  pulse: Pulse;
  brief: TodayBrief;
  findings: readonly Finding[];
  recommendations: readonly Recommendation[];
  onRecommendationResponse: (id: string, response: RecommendationResponse) => void;
  onRecommendationOutcome: (id: string, helped: boolean) => void;
  /** Open the finding's evidence in Discover. */
  onOpenFinding: (findingId: string) => void;
  /** Start the experiment flow from a finding. */
  onTestThis: (findingId: string) => void;
  onOpenAsk: (question: string) => void;
}

export function TodayPanel({
  brief,
  findings,
  recommendations,
  onRecommendationResponse,
  onRecommendationOutcome,
  onOpenFinding,
  onTestThis,
  onOpenAsk,
}: TodayPanelProps): React.JSX.Element {
  const answer = composeTodayAnswer({ brief, findings, recommendations });
  const primary = findings[0] ?? null;
  const actionable = brief.action ?? recommendations[0] ?? null;
  const topChange = brief.whatChanged[0] ?? null;
  const heroNumber =
    topChange && Number.isFinite(topChange.change.relativeChange)
      ? `${topChange.change.relativeChange >= 0 ? "+" : "−"}${Math.abs(Math.round(topChange.change.relativeChange * 100))}%`
      : null;
  const hour = new Date().getHours();
  const greeting = hour < 12 ? "Good morning" : hour < 18 ? "Good afternoon" : "Good evening";

  return (
    <section className="today" aria-labelledby="today-heading">
      <header className="today__header">
        <h2 id="today-heading">{greeting}</h2>
      </header>

      {answer.dataCaveat ? (
        <p role="status" className="today__caveat">
          {answer.dataCaveat}
        </p>
      ) : null}

      <section className="today__section" aria-labelledby="answer-heading">
        <h3 id="answer-heading" className="visually-hidden">
          Today's answer
        </h3>
        <p className="today__answer">{answer.mainAnswer}</p>
        <p className="today__evidence-class">
          <span className={`evidence-chip evidence-chip--${answer.mainEvidenceClass}`}>
            {EVIDENCE_LABEL[answer.mainEvidenceClass]}
          </span>
        </p>
        {topChange && heroNumber ? (
          <p className="today__hero-stat">
            <span className="today__hero-number">{heroNumber}</span>
            <span className="today__hero-label">{topChange.definition.name} against your typical week</span>
          </p>
        ) : null}
      </section>

      {answer.whatChanged.length > 0 ? (
        <section className="today__section" aria-labelledby="changed-heading">
          <h3 id="changed-heading">What changed</h3>
          <ul className="today__list">
            {answer.whatChanged.map((entry) => (
              <li key={entry.title} className="today__item">
                <strong>{entry.title}</strong>
                <span className="muted"> — {entry.detail}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {answer.attention.length > 0 ? (
        <section className="today__section" aria-labelledby="attention-heading">
          <h3 id="attention-heading">What deserves attention</h3>
          <ul className="today__list">
            {answer.attention.map((item) => (
              <li key={item.id} className="today__item">
                <strong>{item.title}</strong>
                <p className="muted">{item.statement}</p>
                <p>
                  <span className={`evidence-chip evidence-chip--level-${item.evidenceLevel}`}>
                    {item.evidenceLevel === "not-a-claim" ? "Not a claim" : `${item.evidenceLevel} confidence`}
                  </span>
                  {item.caveat ? <span className="muted"> {item.caveat}</span> : null}
                </p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="today__section" aria-labelledby="next-heading">
        <h3 id="next-heading">Recommended next step</h3>
        {answer.nextStep ? (
          <article className="card">
            <p>
              <span className="evidence-chip evidence-chip--strength">
                {STRENGTH_LABEL[answer.nextStep.strength]}
              </span>
            </p>
            <h4>{answer.nextStep.headline}</h4>
            <p>{answer.nextStep.detail}</p>
            <div className="actions">
              {answer.nextStep.strength === "experiment" && primary ? (
                <button type="button" onClick={() => onTestThis(primary.id)}>
                  Test this
                </button>
              ) : null}
              {primary ? (
                <button type="button" onClick={() => onOpenFinding(primary.id)}>
                  See the evidence
                </button>
              ) : null}
              <button type="button" onClick={() => onOpenAsk("What data is missing?")}>
                What am I missing?
              </button>
            </div>
            {actionable ? (
              <div className="today__recommendation">
                <p className="muted">{actionable.nextStep}</p>
                <div className="actions">
                  <button type="button" onClick={() => onRecommendationResponse(actionable.id, "try-this")}>
                    Try it
                  </button>
                  <button type="button" onClick={() => onRecommendationResponse(actionable.id, "not-today")}>
                    Not today
                  </button>
                  <button type="button" onClick={() => onRecommendationOutcome(actionable.id, true)}>
                    It helped
                  </button>
                  <button type="button" onClick={() => onRecommendationOutcome(actionable.id, false)}>
                    It didn't help
                  </button>
                </div>
              </div>
            ) : null}
          </article>
        ) : (
          <p className="empty">
            Nothing here is supported well enough to recommend. That is Pulse doing its job, not failing at it.
          </p>
        )}
      </section>

      {answer.why.length > 0 ? (
        <details className="today__why">
          <summary>Why Pulse thinks this</summary>
          <dl className="today__why-list">
            {answer.why.map((layer) => (
              <div key={`${layer.label}:${layer.value}`}>
                <dt>{layer.label}</dt>
                <dd>{layer.value}</dd>
              </div>
            ))}
          </dl>
          <p className="muted">
            Correlation is never presented as cause here. Only evidence from a controlled experiment can justify a
            behavioural recommendation.
          </p>
        </details>
      ) : null}
    </section>
  );
}
