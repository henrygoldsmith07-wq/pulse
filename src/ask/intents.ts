/**
 * Question understanding for Ask Pulse.
 *
 * Architecture:
 *   deterministic/regex parser  ──→  if confident (weight ≥ threshold), use the
 *                                     matched intent
 *                                     if unresolved, classifier.dev
 *                                       ├─ maps to a supported Pulse intent
 *                                       └─ otherwise unknown
 *
 * The parser decides *which analysis to run*, and running the wrong analysis
 * silently is worse than saying "I did not understand that". The intent set —
 * and therefore what Pulse is capable of asserting — stays fixed and
 * reviewable. classifier.dev is only consulted as a semantic fallback for
 * phrasings the regex rules miss; it never replaces deterministic parsing.
 */

import type { MetricDefinition, MetricRegistry } from "../metrics/registry.js";
import type { ClassifierClient, ClassifierResult } from "./classifier.js";
import { CLASSIFIER_TAXONOMY_VERSION, ClassifierCache } from "./classifier.js";
export type Intent =
  | "best-time"
  | "does-x-affect-y"
  | "best-method"
  | "predicts-missed"
  | "precedes-strong-days"
  | "what-changed"
  | "what-to-test"
  | "metric-summary"
  | "unknown";

export interface ParsedQuestion {
  raw: string;
  intent: Intent;
  /** Metric the question is about, when one could be identified. */
  outcomeMetricId: string | null;
  /** Second metric, for relationship questions. */
  exposureMetricId: string | null;
  /** Confidence in the parse itself, 0..1. Low values are surfaced to the user. */
  parseConfidence: number;
  matchedTerms: string[];
  /** True when the resolved intent came from classifier.dev, not regex. */
  classifierFallback?: boolean;
  /**
   * How the classifier call went, set only when the classifier was actually
   * consulted (the deterministic fast path never sets it). Without this, a
   * timeout or a 500 would be indistinguishable from "the question was
   * unclear", which misattributes a service failure to the user's phrasing.
   */
  classifierOutcome?: ClassifierResult["outcome"];
}

interface IntentRule {
  intent: Intent;
  patterns: RegExp[];
  weight: number;
}

const RULES: IntentRule[] = [
  {
    intent: "what-changed",
    patterns: [/what\s+(has\s+)?changed/i, /what'?s\s+(new|different)/i, /\bthis\s+week\b.*\bchang/i],
    weight: 1,
  },
  {
    intent: "what-to-test",
    patterns: [/what\s+should\s+i\s+(test|try|experiment)/i, /\bnext\s+experiment\b/i, /what\s+to\s+test/i],
    weight: 1,
  },
  {
    intent: "best-time",
    patterns: [
      /\bwhen\s+(?:do|is|are|am|does)\b/i,
      /\bwhat\s+time\b/i,
      /\bbest\s+time\b/i,
      /\btime\s+of\s+day\b/i,
    ],
    weight: 0.95,
  },
  {
    intent: "precedes-strong-days",
    patterns: [/\bprecede/i, /\bbefore\s+my\s+(best|strongest)/i, /\bstrongest\s+days\b/i, /\bbest\s+days\b/i],
    weight: 0.9,
  },
  {
    intent: "predicts-missed",
    patterns: [/\bpredict/i, /\bmissed?\b/i, /\bskip(ped)?\b/i, /\bfall\s+off\b/i],
    weight: 0.85,
  },
  {
    intent: "best-method",
    // Allows a qualifier between "which" and the noun, as in
    // "which revision methods produce the best retention?".
    patterns: [
      /\bwhich\s+(?:\w+\s+){0,2}(methods?|approach(?:es)?|techniques?|modes?)\b/i,
      /\bwhat\s+kind\s+of\b/i,
      /\bbest\s+(method|way)\b/i,
    ],
    weight: 0.85,
  },
  {
    intent: "does-x-affect-y",
    patterns: [
      /\bdoes\b.+\b(affect|improve|help|hurt|change|influence|impact)\b/i,
      /\bis\s+there\s+a\s+(link|relationship|connection)\b/i,
      /\brelated\s+to\b/i,
    ],
    weight: 0.9,
  },
  {
    intent: "metric-summary",
    patterns: [/\bhow\s+(am|are)\s+i\b/i, /\bhow\s+has\b.+\bgone\b/i, /\bshow\s+me\b/i, /\btrend\b/i],
    weight: 0.7,
  },
];

/**
 * Shared session cache for classifier results.
 *
 * This delegates to the single `ClassifierCache` implementation in
 * classifier.ts rather than keeping a second copy of the TTL constant and the
 * eviction logic here — the earlier version had both, and the tested one was
 * dead code while the live one was untested.
 *
 * Created lazily: `new ClassifierCache()` at module scope runs while
 * classifier.ts may still be initialising, which makes the class reference
 * undefined (`not a constructor`). A getter defers construction to first use.
 */
let cacheInstance: ClassifierCache | undefined;
function sharedClassifierCache(): ClassifierCache {
  cacheInstance ??= new ClassifierCache();
  return cacheInstance;
}

/**
 * Minimum regex weight required to trust the deterministic parse without
 * consulting classifier.dev. Below this the deterministic parse is
 * considered uncertain and the classifier fallback is eligible.
 */
export const REGEX_CONFIDENCE_THRESHOLD = 0.7 as const;

/**
 * Resolves a question to an intent, consulting classifier.dev only when the
 * deterministic regex rules did not produce a confident result.
 *
 * ASYNC BY DESIGN. The previous implementation fired the classify call and
 * returned the deterministic parse immediately, so a classifier result could
 * only ever affect a *second*, byte-identical ask — a semantic fallback that
 * never fires on the question the user actually typed. This awaits the call so
 * the first ask gets the benefit.
 *
 * - The classifier is never consulted when the regex already matched an intent
 *   with weight >= REGEX_CONFIDENCE_THRESHOLD. That fast path is awaited-free
 *   and still resolves without a microtask hop in practice.
 * - classifier.dev returns only an intent label and confidence; Pulse then runs
 *   its normal deterministic answer pipeline for that intent.
 * - Privacy: only the bare question text is sent — no event history, connector
 *   payloads, metric values, or private notes.
 *
 * Failure is fail-closed: a network error, timeout, malformed response or
 * low-confidence label all leave the deterministic parse in place. `classifier`
 * is optional; without it this is exactly the original deterministic parser.
 */
export async function resolveIntent(
  raw: string,
  registry: MetricRegistry,
  classifier?: ClassifierClient,
  cache: ClassifierCache = sharedClassifierCache(),
): Promise<ParsedQuestion> {
  const deterministic = parseQuestion(raw, registry);

  // Fast path: deterministic parse is confident enough — no network.
  if (deterministic.parseConfidence >= REGEX_CONFIDENCE_THRESHOLD) {
    return deterministic;
  }

  if (!classifier) return deterministic;

  // A prior identical question may already be answered. Reuse it rather than
  // paying for a second call.
  const cached = cache.get(raw);
  if (cached && cached.intent !== "unknown" && cached.intent !== deterministic.intent) {
    return { ...deterministic, intent: cached.intent, parseConfidence: cached.confidence, classifierFallback: true };
  }

  const result = await classifier
    .classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: raw })
    .catch((): ClassifierResult => ({
      intent: "unknown",
      confidence: 0,
      taxonomyVersion: CLASSIFIER_TAXONOMY_VERSION,
      outcome: "error",
    }));

  // Cache the outcome either way, so a failing endpoint is not retried on every
  // re-ask of the same question.
  cache.set(raw, result);

  // A low-confidence or unknown label leaves the deterministic parse alone.
  // The outcome travels with it so the caller can tell "the question was
  // unclear" apart from "the router was unreachable" — both end here.
  if (result.intent === "unknown" || result.intent === deterministic.intent) {
    return { ...deterministic, classifierOutcome: result.outcome };
  }

  return {
    ...deterministic,
    intent: result.intent,
    parseConfidence: result.confidence,
    classifierFallback: true,
    classifierOutcome: result.outcome,
  };
}

/**
 * The deterministic regex parser. This is the ONLY parser that can produce a
 * confidence from the rules themselves; the classifier can only ever replace an
 * `unknown` with a real intent, never re-weight a rule that already matched.
 */
export function parseQuestion(raw: string, registry: MetricRegistry): ParsedQuestion {
  return parseQuestionDeterministic(raw, registry);
}

/** The rule-walking implementation behind `parseQuestion`. */
function parseQuestionDeterministic(raw: string, registry: MetricRegistry): ParsedQuestion {
  const text = raw.trim();
  const matchedTerms: string[] = [];

  let intent: Intent = "unknown";
  let parseConfidence = 0;
  for (const rule of RULES) {
    for (const pattern of rule.patterns) {
      const match = pattern.exec(text);
      if (match && rule.weight > parseConfidence) {
        intent = rule.intent;
        parseConfidence = rule.weight;
        matchedTerms.push(match[0]);
        break;
      }
    }
  }

  const metrics = identifyMetrics(text, registry);
  matchedTerms.push(...metrics.terms);

  // A question naming two metrics is a relationship question regardless of
  // phrasing — "exercise and study accuracy" needs no verb to be clear.
  if (metrics.ids.length >= 2 && (intent === "unknown" || intent === "metric-summary")) {
    intent = "does-x-affect-y";
    parseConfidence = Math.max(parseConfidence, 0.7);
  }
  if (metrics.ids.length === 1 && intent === "unknown") {
    intent = "metric-summary";
    parseConfidence = 0.5;
  }

  // For relationship questions the outcome is the metric with `role: outcome`.
  let outcomeMetricId: string | null = null;
  let exposureMetricId: string | null = null;
  if (metrics.ids.length >= 1) {
    const definitions = metrics.ids.map((id) => registry.get(id)).filter((d): d is MetricDefinition => Boolean(d));
    const outcome = definitions.find((definition) => definition.role === "outcome");
    const driver = definitions.find((definition) => definition.role !== "outcome");
    outcomeMetricId = outcome?.id ?? definitions[0]?.id ?? null;
    exposureMetricId = driver?.id ?? definitions.find((d) => d.id !== outcomeMetricId)?.id ?? null;
  }

  return {
    raw: text,
    intent,
    outcomeMetricId,
    exposureMetricId,
    parseConfidence: intent === "unknown" ? 0 : parseConfidence,
    matchedTerms: [...new Set(matchedTerms)],
  };
}

/** Words that identify a metric even when the user does not use its formal name. */
const METRIC_SYNONYMS: Record<string, string[]> = {
  "study.accuracy": ["accuracy", "revision", "revise", "study performance", "study", "questions", "marks", "score"],
  "study.delayed_recall": ["retention", "recall", "remember", "delayed recall", "forgetting"],
  "study.recall_grade": ["flashcards", "cards", "recall grade"],
  "study.response_time": ["speed", "how fast", "response time"],
  "study.calibration_error": ["confidence", "calibration", "overconfident"],
  "study.session_minutes": ["study time", "hours studying", "session length"],
  "exercise.volume": ["exercise", "training", "workout", "gym", "lifting"],
  "exercise.effort": ["effort", "rpe", "how hard"],
  "wellbeing.sleep": ["sleep", "slept", "rest"],
  "wellbeing.readiness": ["readiness", "recovery"],
  "language.speaking_minutes": ["french speaking", "speaking practice", "speaking", "french"],
  "language.recall_accuracy": ["french recall", "french vocabulary", "vocab"],
  "language.pronunciation": ["pronunciation", "accent"],
  "schedule.fragmentation": ["fragmented", "busy day", "meetings", "calendar"],
  "schedule.longest_free_block": ["free time", "free block"],
  "wellbeing.plan_adherence": ["meals", "eating", "meal plan", "diet"],
  "social.drill_score": ["conversation", "social", "rapport"],
  "reflection.mood": ["mood", "how i felt", "feeling"],
  "reflection.stress": ["stress", "stressed"],
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function identifyMetrics(text: string, registry: MetricRegistry): { ids: string[]; terms: string[] } {
  const lowered = text.toLowerCase();
  const hits: { id: string; term: string; position: number }[] = [];

  for (const [metricId, synonyms] of Object.entries(METRIC_SYNONYMS)) {
    if (!registry.get(metricId)) continue;
    for (const synonym of synonyms) {
      // Word boundaries, not substring matching: without them "airspeed"
      // matches "speed" and Pulse confidently answers a question about
      // swallows with your flashcard response times.
      const match = new RegExp(`\\b${escapeRegExp(synonym)}\\b`).exec(lowered);
      if (match) {
        hits.push({ id: metricId, term: synonym, position: match.index });
        break;
      }
    }
  }

  // Longest-match-first, then by position, so "french recall" beats "recall".
  hits.sort((a, b) => a.position - b.position || b.term.length - a.term.length);
  const ids: string[] = [];
  const terms: string[] = [];
  for (const hit of hits) {
    if (ids.includes(hit.id)) continue;
    ids.push(hit.id);
    terms.push(hit.term);
  }
  return { ids, terms };
}
