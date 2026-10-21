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
import type { PulseEvent } from "../../events/schema.js";
import { factsFromFinding, mergeFacts } from "../../ai/facts.js";
import { maskAttributeValues } from "../../privacy/redaction.js";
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
      // "Deterministic mode" is only true when nothing left the device. The
      // intent classifier is a separate service: if one is configured, the
      // question was sent to it even though no prose model is.
      if (pulse.classifier) {
        return (
          <p className="muted">
            Pulse is not rewriting this answer, but your question was sent to the intent classifier you configured in
            Settings to work out what you meant. The answer itself is computed on this device.
          </p>
        );
      }
      return <p className="muted">Pulse is in deterministic mode. Configure an AI model in Settings to enable prose rewriting.</p>;
    }
    if (!provenance) {
      return <p className="muted">Pulse is rephrasing…</p>;
    }
    if (provenance.usedModel) {
      return (
        <p className="muted">
          Pulse rephrased this. Every number in it was checked against the engine&apos;s own figures.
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
          {answer.classifierOutcome ? <ClassifierDisclosure answer={answer} endpoint={pulse.classifier?.endpoint} /> : null}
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
 * What happened to this question at the classifier.
 *
 * The classifier is a separate service from the prose model, and it is
 * consulted first: a question the regex parser cannot place is sent there to
 * be resolved. That means a question can leave the device even when Pulse is
 * "in deterministic mode", so the panel says which happened, to where, and
 * what came back — instead of leaving the user to assume nothing left.
 */
const CLASSIFIER_OUTCOME_TEXT: Record<string, string> = {
  hit: "The classifier understood the question and it was answered from your data.",
  miss: "The classifier did not recognise the question, so Pulse answered it with its own rules instead.",
  error: "The classifier call failed, so Pulse answered the question with its own rules instead.",
  timeout: "The classifier did not answer in time, so Pulse answered the question with its own rules instead.",
  malformed: "The classifier replied in a shape Pulse does not trust, so Pulse answered the question with its own rules instead.",
};

function ClassifierDisclosure({ answer, endpoint }: { answer: Answer; endpoint?: string }): React.JSX.Element {
  const outcome = answer.classifierOutcome;
  if (!outcome) return <></>;
  return (
    <p className="muted">
      Your question was sent to the intent classifier{endpoint ? ` at ${endpoint}` : ""} to work out what you meant.{" "}
      {CLASSIFIER_OUTCOME_TEXT[outcome] ?? "Pulse answered the question with its own rules."}
    </p>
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
export function buildNarrativeRequest(answer: Answer, pulse: Pulse) {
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
  // The text a provider receives must not carry the user's own free-text
  // values. The engine quotes attribute values back ("method = spaced
  // repetition"), and those came from the user's files, so every value the
  // events carry is masked out of the prompt. Numbers are the engine's own
  // and are left alone — the guard checks the model's numbers against them.
  const privateValues = collectPrivateValues(pulse.events());
  return {
    deterministic: maskAttributeValues(answer.statement, privateValues),
    facts,
    task: "explain" as const,
    context:
      answer.caveats.length > 0
        ? answer.caveats.map((caveat) => maskAttributeValues(caveat, privateValues))
        : undefined,
  };
}

/**
 * Every free-text value the user's own events carry.
 *
 * Attribute values and notes are the two places a user's own words can end up
 * in a sentence, so both are treated as private. Numbers and booleans are
 * not: they are measurements, and they carry no free text.
 */
function collectPrivateValues(events: readonly PulseEvent[]): string[] {
  const values: string[] = [];
  for (const event of events) {
    for (const value of Object.values(event.attributes ?? {})) {
      if (typeof value === "string" && value.trim().length > 0) values.push(value);
    }
    if (typeof event.notes === "string" && event.notes.trim().length > 0) values.push(event.notes);
  }
  return values;
}
