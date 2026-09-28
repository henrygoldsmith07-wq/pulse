/**
 * Labelled corpus of unusual paraphrases that the deterministic regex parser
 * currently misses (parseConfidence < REGEX_CONFIDENCE_THRESHOLD) and that
 * classifier.dev should route to a supported Pulse intent.
 *
 * Each entry: { question, expectedIntent }.
 *
 * These are NOT personal data. They are synthetic, de-identified questions that
 * exercise phrasing variety. No event histories, connector payloads, metric
 * values, notes, or health information are included.
 */

import type { Intent } from "../../src/ask/intents.js";

export interface ParaphraseCase {
  question: string;
  expectedIntent: Intent;
}

export const UNUSUAL_PARAPHRASES: readonly ParaphraseCase[] = [
  // best-time — phrasings the regex does not catch directly
  { question: "At what hour am I sharpest with my revision?", expectedIntent: "best-time" },
  { question: "What's the optimal time of day for tackling flashcards?", expectedIntent: "best-time" },
  { question: "Is there a sweet spot in the day for study accuracy?", expectedIntent: "best-time" },
  { question: "When am I most on point with my questions?", expectedIntent: "best-time" },
  { question: "During which part of the day do I score highest?", expectedIntent: "best-time" },
  { question: "At what time of day does my recall peak?", expectedIntent: "best-time" },
  { question: "Which hours see my best performance?", expectedIntent: "best-time" },
  { question: "Morning or evening — when does it work best for me?", expectedIntent: "best-time" },

  // does-x-affect-y — indirect or reordered phrasings
  { question: "Is there a link between my workouts and study marks?", expectedIntent: "does-x-affect-y" },
  { question: "Does the amount of sleep change how accurately I revise?", expectedIntent: "does-x-affect-y" },
  { question: "Would more preparation time help my recall?", expectedIntent: "does-x-affect-y" },
  { question: "Does running before study sessions move the needle on accuracy?", expectedIntent: "does-x-affect-y" },
  { question: "Has my caffeine intake influenced question performance?", expectedIntent: "does-x-affect-y" },
  { question: "I'm curious whether exercise impacts how well I remember things.", expectedIntent: "does-x-affect-y" },
  { question: "My stress seems tied to study outcomes — is that real?", expectedIntent: "does-x-affect-y" },
  { question: "Could my sleep quality be driving changes in recall grade?", expectedIntent: "does-x-affect-y" },

  // best-method — "which approach" phrasings outside the regex
  { question: "What technique gives me the highest retention?", expectedIntent: "best-method" },
  { question: "How should I approach revision to maximise my score?", expectedIntent: "best-method" },
  { question: "Which strategy works best for flashcards?", expectedIntent: "best-method" },
  { question: "Is spaced repetition or cramming more effective for me?", expectedIntent: "best-method" },
  { question: "What's the most effective way to study for accuracy?", expectedIntent: "best-method" },
  { question: "If I want to remember more, what's the right method?", expectedIntent: "best-method" },

  // predicts-missed — "will I skip" style phrasings
  { question: "What tends to precede days I don't study at all?", expectedIntent: "predicts-missed" },
  { question: "Which days do I ghost my own goals?", expectedIntent: "predicts-missed" },
  { question: "Am I more likely to bail on studying after a rough night's sleep?", expectedIntent: "predicts-missed" },
  { question: "What patterns show up before I fall off the wagon?", expectedIntent: "predicts-missed" },
  { question: "When do I most often skip my revision sessions?", expectedIntent: "predicts-missed" },
  { question: "Do busy calendar days correlate with missed study?", expectedIntent: "predicts-missed" },

  // precedes-strong-days — "before my best" phrasings
  { question: "What comes before my top-performing days?", expectedIntent: "precedes-strong-days" },
  { question: "Which habits show up the day before I crush it?", expectedIntent: "precedes-strong-days" },
  { question: "What activity is most common right before a strong day?", expectedIntent: "precedes-strong-days" },
  { question: "Does exercise the day before predict my best study sessions?", expectedIntent: "precedes-strong-days" },
  { question: "What behaviours tend to precede my highest accuracy?", expectedIntent: "precedes-strong-days" },

  // what-changed — weekly / period change phrasings
  { question: "What's different from last week?", expectedIntent: "what-changed" },
  { question: "Has anything shifted in my routine lately?", expectedIntent: "what-changed" },
  { question: "What new patterns have emerged in my data?", expectedIntent: "what-changed" },
  { question: "What changed between this month and last?", expectedIntent: "what-changed" },
  { question: "Tell me what's been different recently.", expectedIntent: "what-changed" },

  // what-to-test — next experiment phrasings
  { question: "What experiment should I run next?", expectedIntent: "what-to-test" },
  { question: "I want to try something new — what's worth testing?", expectedIntent: "what-to-test" },
  { question: "What change should I trial to improve my recall?", expectedIntent: "what-to-test" },
  { question: "If I were to A/B test one thing, what should it be?", expectedIntent: "what-to-test" },
  { question: "What's the highest-leverage thing to experiment with?", expectedIntent: "what-to-test" },

  // metric-summary — indirect metric queries
  { question: "Give me the headline on my study accuracy.", expectedIntent: "metric-summary" },
  { question: "Walk me through my recent performance numbers.", expectedIntent: "metric-summary" },
  { question: "How's my retention looking these days?", expectedIntent: "metric-summary" },
  { question: "What does my average session time look like?", expectedIntent: "metric-summary" },
  { question: "Summarise my accuracy trend.", expectedIntent: "metric-summary" },
  { question: "Show me the state of my exercise habits.", expectedIntent: "metric-summary" },
  { question: "What's the story with my sleep?", expectedIntent: "metric-summary" },
  { question: "Quick rundown of my French recall.", expectedIntent: "metric-summary" },

  // unknown — genuinely unroutable questions (must NOT be classified as a
  // supported intent, even with confidence)
  { question: "What is the airspeed velocity of an unladen swallow?", expectedIntent: "unknown" },
  { question: "How do I build a treehouse?", expectedIntent: "unknown" },
  { question: "What's the weather like in Paris?", expectedIntent: "unknown" },
  { question: "Tell me a joke about a squirrel.", expectedIntent: "unknown" },
  { question: "Who won the World Cup in 1998?", expectedIntent: "unknown" },

  // metric-adjacent but unsupported intent — classifier must not invent
  { question: "What's my favourite colour?", expectedIntent: "unknown" },
  { question: "How old am I?", expectedIntent: "unknown" },
] as const;

/**
 * Questions that the deterministic regex parser *does* handle confidently.
 * Used to measure that the classifier does not regress coverage and that
 * the two systems agree on the easy cases.
 */
export const DETERMINISTIC_HITS: readonly ParaphraseCase[] = [
  { question: "When do I revise most effectively?", expectedIntent: "best-time" },
  { question: "Does exercise affect study accuracy?", expectedIntent: "does-x-affect-y" },
  { question: "Which revision methods produce the best retention?", expectedIntent: "best-method" },
  { question: "What should I test next?", expectedIntent: "what-to-test" },
  { question: "What changed this week?", expectedIntent: "what-changed" },
  { question: "How is my study accuracy?", expectedIntent: "metric-summary" },
  { question: "Which behaviours predict my strongest days?", expectedIntent: "precedes-strong-days" },
  { question: "Does skipping study predict anything?", expectedIntent: "predicts-missed" },
];
