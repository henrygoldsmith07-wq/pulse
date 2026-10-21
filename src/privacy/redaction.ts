/**
 * Redaction for telemetry and for anything leaving the device.
 *
 * The rule: telemetry may carry *shapes and counts*, never content. That means
 * no subjects, no attribute values, no notes, no ids that could be joined back
 * to a source record. Enforced by a whitelist rather than a blacklist, because
 * a blacklist silently fails the moment a connector adds a field.
 */

import type { PulseEvent } from "../events/schema.js";

export interface RedactedEvent {
  source: string;
  type: string;
  category: string;
  /** Truncated to the hour — enough for cadence, not enough to identify a session. */
  hourBucket: string;
  metricKeys: string[];
  attributeKeys: string[];
  hasNotes: boolean;
  sensitivity: string;
}

export function redactEvent(event: PulseEvent): RedactedEvent {
  return {
    source: String(event.source),
    type: event.type,
    category: event.category,
    hourBucket: `${event.localDate}T${String(Math.floor(event.localMinutes / 60)).padStart(2, "0")}`,
    metricKeys: Object.keys(event.metrics).sort(),
    attributeKeys: Object.keys(event.attributes).sort(),
    hasNotes: event.notes !== undefined && event.notes.length > 0,
    sensitivity: event.sensitivity,
  };
}

export interface TelemetrySummary {
  eventCount: number
  sources: { source: string; count: number }[];
  types: { type: string; count: number }[];
  sensitiveCount: number;
  dateRange: { from: string; to: string } | null;
}

/** Aggregate telemetry: counts only, and only when there is enough to hide in. */
export function summariseForTelemetry(events: readonly PulseEvent[], minCohort = 5): TelemetrySummary {
  const bySource = new Map<string, number>();
  const byType = new Map<string, number>();
  let sensitiveCount = 0;

  for (const event of events) {
    bySource.set(String(event.source), (bySource.get(String(event.source)) ?? 0) + 1);
    byType.set(event.type, (byType.get(event.type) ?? 0) + 1);
    if (event.sensitivity === "sensitive") sensitiveCount += 1;
  }

  const dates = events.map((event) => event.localDate).sort();

  return {
    eventCount: events.length,
    // Small buckets are dropped rather than reported: a count of one is a fact
    // about a single session.
    sources: [...bySource.entries()].filter(([, count]) => count >= minCohort).map(([source, count]) => ({ source, count })),
    types: [...byType.entries()].filter(([, count]) => count >= minCohort).map(([type, count]) => ({ type, count })),
    sensitiveCount,
    dateRange: dates.length ? { from: dates[0]!, to: dates[dates.length - 1]! } : null,
  };
}

const SENSITIVE_HINTS = [
  /\bnotes?\b/i,
  /\bcontent\b/i,
  /\btranscript\b/i,
  /\bentry\b/i,
  /\bmessage\b/i,
  /\btext\b/i,
];

/**
 * Fails loudly when a payload about to leave the device contains a field that
 * looks like free text. Used in tests and before any network call.
 */
export function assertNoRawContent(payload: unknown, path = "$"): void {
  if (payload === null || payload === undefined) return;
  if (typeof payload === "string") {
    // A long free-form string at any depth is treated as content.
    if (payload.length > 280) throw new Error(`Redaction violation: long free text at ${path}`);
    return;
  }
  if (Array.isArray(payload)) {
    payload.forEach((item, index) => assertNoRawContent(item, `${path}[${index}]`));
    return;
  }
  if (typeof payload === "object") {
    for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
      if (typeof value === "string" && SENSITIVE_HINTS.some((pattern) => pattern.test(key))) {
        throw new Error(`Redaction violation: field "${key}" at ${path} may contain personal content`);
      }
      assertNoRawContent(value, `${path}.${key}`);
    }
  }
}

/**
 * Prepares events for an AI prompt: sensitive sources removed unless allowed,
 * notes stripped in all cases.
 *
 * Notes are stripped even for permitted sources because the AI layer's job is
 * to describe numbers, and free text in the prompt is both a privacy risk and
 * an invitation to invent.
 */
export function prepareForAi(
  events: readonly PulseEvent[],
  allowedSources: readonly string[],
): PulseEvent[] {
  const allowed = new Set(allowedSources.map(String));
  return events
    .filter((event) => allowed.has(String(event.source)))
    .map((event) => {
      const { notes: _notes, ...rest } = event;
      return rest as PulseEvent;
    });
}

/**
 * The longest a free-text value may be once it becomes part of a sentence.
 *
 * Attribute values arrive from whatever the user imported — a CSV cell, a
 * note, a label they typed. Those values are quoted back in findings and in
 * answers, and a finding can be rephrased by an AI provider. So a value must
 * be short, single-line, and free of control characters before it is allowed
 * to become prose: long enough to be meaningful, not long enough to carry a
 * paragraph of someone else's instructions into a prompt.
 */
export const MAX_FREE_TEXT_LENGTH = 60;

/**
 * Short, common words that are never treated as private values.
 *
 * Without this, a one-word attribute value like "the" or "yes" would be
 * masked everywhere it appeared and the text would become nonsense. The list
 * is deliberately small and everyday: anything longer is masked, because the
 * cost of masking a real value is lower than the cost of leaking one.
 */
const NOT_PRIVATE = new Set([
  "again", "against", "and", "any", "are", "but", "can", "day", "did", "for", "from", "get", "had", "has", "her",
  "him", "his", "how", "its", "let", "may", "new", "not", "now", "off", "old", "one", "our", "out", "put", "say",
  "she", "the", "them", "then", "they", "this", "too", "two", "use", "was", "way", "were", "who", "why", "yes",
  "yet", "you", "all", "few", "own", "per", "via", "won", "with", "more", "most", "some", "such", "than", "that",
  "well", "over", "also", "even", "back", "each", "here", "just", "like", "long", "make", "many", "much", "need",
  "only", "same", "seem", "take", "time", "very", "your", "yours", "does", "done", "down", "both", "came",
  "come", "going", "went", "know", "said", "says", "see", "seen", "show", "shows", "want", "well",
]);

/**
 * Masks the user's own free-text values in text that is about to leave the
 * device.
 *
 * The engine quotes attribute values back at the user ("method = spaced
 * repetition"), and those values came from the user's own files. A third
 * party has no business seeing them, so every value the user's events carry
 * is replaced before the text is handed to a provider.
 *
 * Three rules make this safe to run on engine prose:
 *
 *  1. Values are matched on **word boundaries**. A user's value of "again"
 *     must not be found inside the word "against" — matching on raw
 *     substrings mangles the sentence and, worse, makes the masking
 *     unpredictable.
 *  2. Each distinct value becomes a stable placeholder ("option one"),
 *     assigned in the order the values appear. The sentence still reads as
 *     English, so the model can rewrite it, and no user text leaves. The
 *     placeholders are words, not digits, so the numeric guard is unaffected.
 *  3. Numbers are untouched. They are the engine's own, the guard checks
 *     them against them, and masking a number would break the one contract
 *     the narration layer actually has.
 */
export function maskAttributeValues(text: string, values: Iterable<string>): string {
  const unique = [...new Set([...values].map(normaliseForMatch).filter((value) => value.length >= 3))]
    .filter((value) => !NOT_PRIVATE.has(value.toLowerCase()));
  if (unique.length === 0) return text;

  // Longest first: a value that contains another must be masked whole, not
  // leave its tail behind.
  const ordered = [...unique].sort((a, b) => b.length - a.length);
  const placeholder = new Map<string, string>();
  let masked = text;
  for (const value of ordered) {
    if (placeholder.has(value)) continue;
    const label = `option ${ORDINALS[placeholder.size] ?? String(placeholder.size + 1)}`;
    placeholder.set(value, label);
    masked = masked.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(value)}(?![\\p{L}\\p{N}_])`, "gu"), label);
  }
  return masked;
}

/** Ordinals as words, so a placeholder never looks like a number to the guard. */
const ORDINALS = [
  "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten",
  "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty",
];

/** Collapses whitespace so a value with a line break in it still matches. */
function normaliseForMatch(value: string): string {
  return value
    // Control characters are matched on purpose: the value being matched may
    // contain one, and it must not become a way to dodge the match.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Makes an imported value safe to quote in a sentence or send to a model.
 *
 * Three things happen, and all three matter:
 *
 *  1. Control characters and newlines are removed. A value carrying a newline
 *     could otherwise break out of the sentence it was interpolated into and
 *     forge a new line of the prompt — a newline is the cheapest injection
 *     primitive there is.
 *  2. Whitespace is collapsed, so the value cannot stretch a sentence.
 *  3. The value is capped, so a cell containing a whole document cannot
 *     become the bulk of a prompt.
 */
export function sanitiseFreeText(value: unknown, maxLength: number = MAX_FREE_TEXT_LENGTH): string {
  if (value === null || value === undefined) return "";
  const raw = typeof value === "string" ? value : String(value);
  const cleaned = raw
    // Strip C0/C1 control characters, keeping ordinary whitespace for now.
    // Matching them is the point: a value must not be able to smuggle one.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, " ")
    // Every kind of line break becomes a space: no value may open a new line.
    .replace(/[\r\n\u2028\u2029]+/g, " ")
    // Collapse runs of whitespace.
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLength) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLength - 1)).trimEnd()}…`;
}
