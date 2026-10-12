/**
 * Ask Pulse: a natural-language question answered deterministically by the engine.
 *
 * The assistant can never originate a number in this view. `pulse.ask` composes
 * its answer from computed statistics, and any model narrative sits under the
 * numeric guard in `src/ai/guard.ts`.
 *
 * When a language model is configured, the answer is offered back to the model
 * for a prose rewrite — but only the guard-verified text is ever shown, and the
 * provenance of the shown text is always visible: "AI rephrased this", "AI draft
 * rejected by the honesty guard — showing the verified engine answer", or "AI is
 * off". The point is not to market AI; it is to make the *limits* of the AI
 * legible, which is what makes trusting the deterministic text possible.
 */

import { useEffect, useRef, useState } from "react";
import type { Pulse } from "../../pulse.js";
import { factsFromFinding, mergeFacts } from "../../ai/facts.js";
import type { NarrativeResult } from "../../ai/guard.js";
import type { Answer } from "../../ask/answer.js";

export const SUGGESTED_QUESTIONS = [
  "When do I revise most effectively?",
  "Does exercise affect study accuracy?",
  "Which method produces the best retention?",
  "What changed this week?",
  "What should I test next?",
];

interface AskPanelProps {
  pulse: Pulse;
  initialQuestion?: string;
}

export function AskPanel({ pulse, initialQuestion = "" }: AskPanelProps): React.JSX.Element {
  const [question, setQuestion] = useState(initialQuestion);
  const [answer, setAnswer] = useState<Answer | null>(null);
  // The optional model narrative result for the current answer. Reset to null on
  // each submit so a prior question's AI outcome can never bleed into a new one.
  const [provenance, setProvenance] = useState<NarrativeResult | null>(null);

  // The classifier path is async, so the answer arrives a tick later. The
  // `pending` flag keeps the button honest instead of leaving the user
  // wondering whether the click registered. Without a consent, `ask` is
  // synchronous and behaves exactly as before.
  const [pending, setPending] = useState(false);

  // The classify/narrate calls are network round trips the user can abandon by
  // changing tab. Without this guard the promises still resolve after unmount
  // and React warns about setting state on a component that is gone.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const submit = (value: string): void => {
    setQuestion(value);
    setProvenance(null); // a new question starts with no AI outcome
    if (!pulse.classifier) {
      const resolved = pulse.ask(value);
      setAnswer(resolved);
      narrateIfEnabled(resolved);
      return;
    }
    setPending(true);
    void pulse
      .askWithClassifier(value)
      .then((resolved) => {
        if (mounted.current) {
          setAnswer(resolved);
          setPending(false);
          // Fire the optional narrative rewrite after the deterministic answer
          // is shown, so the user never sees a loading gap for the numbers.
          narrateIfEnabled(resolved);
        }
      })
      .catch(() => {
        if (mounted.current) setPending(false);
      });
  };

  function narrateIfEnabled(resolved: Answer): void {
    // AI is opt-in. No model configured ⇒ fully deterministic, and we surface
    // that explicitly rather than leaving the user to wonder where prose came from.
    if (!pulse.aiModel) return;
    void pulse
      .narrate(buildNarrativeRequest(resolved, pulse))
      .then((result) => {
        if (mounted.current) setProvenance(result);
      })
      .catch(() => {
        /* narrate is already failure-soft; silence keeps the deterministic answer. */
      });
  }

  // The answer text the card shows. The model may rephrase the deterministic
  // statement, but only if the guard signed off (usedModel === true, no
  // violations). Otherwise the verified engine text is authoritative.
  const shownStatement =
    provenance && provenance.usedModel && provenance.violations.length === 0
      ? provenance.text
      : answer?.statement ?? "";

  // A single, honest label for where the rendered prose came from.
  function provenanceLabel(): React.JSX.Element | null {
    if (!pulse.aiModel) {
      return <p className="muted">Pulse is in deterministic mode. Configure an AI model in Settings to enable prose rewriting.</p>;
    }
    if (!provenance) {
      return <p className="muted">Pulse is rephrasing…</p>;
    }
    if (provenance.usedModel) {
      return (
        <p className="muted">
          Pulse rephrased this. Every number was verified by the honesty guard <code>✓</code>.
        </p>
      );
    }
    // usedModel === false after being attempted: the model output was rejected.
    // Surface the *reason*, not just the offending token — the guard
    // distinguishes "the model invented a number" from "the model claimed
    // causation," and hiding that makes the deterministic fallback untrustworthy
    // (see guard.ts GuardViolation.reason). The token+reason is also on the
    // aria-label so screen-reader users hear the same diagnosis sighted users see.
    const flagged = provenance.violations
      .map((v) => `${v.token}: ${v.reason}`)
      .join(", ");
    return (
      <p className="warn">
        Pulse tried to rephrase this with AI and the honesty guard rejected it <span aria-label={flagged}>({flagged})</span>
        — showing the verified engine answer.
      </p>
    );
  }

  return (
    <section role="tabpanel" id="panel-ask" aria-labelledby="tab-ask" tabIndex={-1}>
      <h2>Ask Pulse</h2>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit(question);
        }}
      >
        <label htmlFor="ask-input">Ask a question about your own data</label>
        <input
          id="ask-input"
          type="text"
          value={question}
          onChange={(event) => setQuestion(event.target.value)}
          placeholder="When do I revise most effectively?"
        />
        <button type="submit" disabled={pending}>
          {pending ? "Asking…" : "Ask"}
        </button>
      </form>

      <ul className="suggestions">
        {SUGGESTED_QUESTIONS.map((suggestion) => (
          <li key={suggestion}>
            <button type="button" onClick={() => submit(suggestion)}>
              {suggestion}
            </button>
          </li>
        ))}
      </ul>

      {answer ? (
        <div className="card" aria-live="polite">
          <h3>{answer.question}</h3>
          <p>{shownStatement}</p>
          {provenanceLabel()}
          {answer.evidence.length > 0 ? (
            <>
              <h4>Based on</h4>
              <ul>
                {answer.evidence.map((evidence) => (
                  <li key={evidence.description}>{evidence.description}</li>
                ))}
              </ul>
            </>
          ) : null}
          {answer.caveats.length > 0 ? (
            <>
              <h4>Caveats</h4>
              <ul>
                {answer.caveats.map((caveat) => (
                  <li key={caveat} className="warn">
                    {caveat}
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/**
 * Builds the request the numeric guard validates against. The deterministic
 * answer is the text being rewritten ("Text to rewrite:"); the whitelisted facts
 * are every number the engine actually computed for this answer, so the model
 * can only echo what it was given.
 *
 * Exported so the fact-whitelist contract it depends on can be pinned without a
 * DOM (the guard itself is covered by ai-and-ask.test.ts). This is the seam
 * AskPanel's provenance hinges on: if the answer's own numbers are not in the
 * whitelist, narrate() would reject a clean model rewrite and fall back to the
 * deterministic text, which would defeat the whole point of the prose layer.
 */
export function buildNarrativeRequest(answer: Answer, _pulse: Pulse) {
  const facts = mergeFacts(
    ...answer.findings.map((finding) => factsFromFinding(finding)),
    // Any number already present in the answer text is engine-computed, so it
    // belongs in the whitelist too — mirrors factsFromFinding's treatment of
    // finding.statement.
    [...answer.statement.matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => ({
      label: "value quoted in the answer",
      value: m[0],
    })),
  );
  return {
    deterministic: answer.statement,
    facts,
    task: "explain" as const,
    context: answer.caveats.length > 0 ? answer.caveats : undefined,
  };
}
