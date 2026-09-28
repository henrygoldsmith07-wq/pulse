/**
 * Ask Pulse: a natural-language question answered deterministically by the engine.
 *
 * The assistant can never originate a number in this view. `pulse.ask` composes
 * its answer from computed statistics, and any model narrative sits under the
 * numeric guard in `src/ai/guard.ts`.
 */

import { useEffect, useRef, useState } from "react";
import type { Pulse } from "../../pulse.js";

export const SUGGESTED_QUESTIONS = [
  "When do I revise most effectively?",
  "Does exercise affect study accuracy?",
  "Which method produces the best retention?",
  "What changed this week?",
  "What should I test next?",
];

export function AskPanel({ pulse, initialQuestion = "" }: { pulse: Pulse; initialQuestion?: string }): React.JSX.Element {
  const [question, setQuestion] = useState(initialQuestion);
  const [answer, setAnswer] = useState<ReturnType<Pulse["ask"]> | null>(null);

  // The classifier path is async, so the answer arrives a tick later. The
  // `pending` flag keeps the button honest instead of leaving the user
  // wondering whether the click registered. Without a consent, `ask` is
  // synchronous and behaves exactly as before.
  const [pending, setPending] = useState(false);

  // The classify call is a network round trip the user can abandon by changing
  // tab. Without this guard the promise still resolves after unmount and React
  // warns about setting state on a component that is gone.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const submit = (value: string): void => {
    setQuestion(value);
    if (!pulse.classifier) {
      setAnswer(pulse.ask(value));
      return;
    }
    setPending(true);
    void pulse
      .askWithClassifier(value)
      .then((resolved) => {
        if (mounted.current) setAnswer(resolved);
      })
      .finally(() => {
        if (mounted.current) setPending(false);
      });
  };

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
          <p>{answer.statement}</p>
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
