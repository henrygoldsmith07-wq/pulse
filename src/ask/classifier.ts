/**
 * classifier.dev semantic fallback for Pulse question routing.
 *
 * Architecture:
 *   deterministic/regex parser  ──→  if confident, use existing intent
 *                                     if unresolved, classifier.dev
 *                                       ├─ supported Pulse intent
 *                                       └─ otherwise unknown
 *
 * PRIVACY. Only the bare question text is sent. No event histories, no
 * connector payloads, no private notes, no metric values. The classifier
 * infers *intent*, not answers — it never touches personal data.
 *
 * classifier.dev must not invent unsupported functionality: every returned
 * label is mapped to a fixed, reviewable Pulse intent. Anything the adapter
 * does not recognise degrades to `unknown`, never a guess.
 *
 * Versioned taxonomy: CLASSIFIER_TAXONOMY_VERSION is pinned so a
 * classifier.dev model update that changes intent names cannot silently
 * re-route questions into wrong analyses. A mismatch is logged and the
 * request falls back to `unknown`.
 */

import { type Intent } from "./intents.js";

/**
 * The classifier.dev taxonomy version this adapter understands.
 * Bump only after a deliberate review of classifier.dev's label set.
 */
export const CLASSIFIER_TAXONOMY_VERSION = "pulse-intents-v1" as const;

/**
 * Maximum question-length sent to classifier.dev. Questions longer than
 * this are truncated — intent classification does not need a full essay,
 * and bounding the payload is a privacy measure.
 */
const MAX_QUESTION_LENGTH = 500;

/**
 * Minimum confidence (0..1) the classifier must report before its label
 * is trusted. Below this, the question stays `unknown` so the user sees
 * the deterministic "I did not understand that" decline rather than a
 * speculative answer.
 */
export const CLASSIFIER_CONFIDENCE_THRESHOLD = 0.7 as const;

/**
 * Per-call timeout. classifier.dev is consulted only on the slow path
 * (regex missed), so a few seconds is generous; anything longer blocks
 * the Ask flow and is treated as a non-answer.
 */
export const CLASSIFIER_TIMEOUT_MS = 5000 as const;

/**
 * classifier.dev may return labels it invents. Only these map to a Pulse
 * intent. The `unknown` bucket catches everything else so the model can
 * never route into an unsupported analysis.
 */
export const CLASSIFIER_TO_PULSE_INTENT: Readonly<Record<string, Intent>> = {
  "best-time": "best-time",
  "does-x-affect-y": "does-x-affect-y",
  "best-method": "best-method",
  "predicts-missed": "predicts-missed",
  "precedes-strong-days": "precedes-strong-days",
  "what-changed": "what-changed",
  "what-to-test": "what-to-test",
  "metric-summary": "metric-summary",
  "unknown": "unknown",
};

/** Normalised classifier result consumed by the intent parser. */
export interface ClassifierResult {
  /** The Pulse intent the classifier mapped to, or `unknown`. */
  intent: Intent;
  /** Classifier-reported confidence, 0..1. */
  confidence: number;
  /** The taxonomy version the classifier used in its response metadata. */
  taxonomyVersion: string;
  /** How the call went: "hit" | "miss" | "error" | "timeout" | "malformed". */
  outcome: "hit" | "miss" | "error" | "timeout" | "malformed";
}

/**
 * Telemetry record for a single classifier call. Aggregated by callers for
 * coverage / false-route / latency measurement. Contains no personal text.
 */
export interface ClassifierTelemetry {
  /** Whether the classifier's top label matched the held-out truth. */
  matched: boolean | null;
  /** Latency in milliseconds; undefined on timeout/error before response. */
  latencyMs: number | undefined;
  /** The outcome bucket above. */
  outcome: ClassifierResult["outcome"];
}

/**
 * The transport contract: classifier.dev over HTTPS, returning a small
 * JSON object. Abstracted so tests can inject a fake without touching the
 * network.
 *
 * Request payload (privacy-safe):
 *   { taxonomy: "pulse-intents-v1", question: "When do I revise most effectively?" }
 *
 * Response shape:
 *   { taxonomy: "pulse-intents-v1", intent: "best-time", confidence: 0.92 }
 *
 * Anything else is treated as a malformed response and degrades to unknown.
 */
export interface ClassifierClient {
  classify(params: { taxonomy: string; question: string }): Promise<ClassifierResult>;
  readonly telemetry: (event: ClassifierTelemetry) => void;
  /**
   * Where the question goes, so the UI can name the destination. A question
   * that leaves the device should say which door it left by.
   */
  readonly endpoint?: string;
}

/** Default telemetry sink: no-op. Production attaches a logger. */
export const noopTelemetry = (_event: ClassifierTelemetry): void => {};

/** Internal sentinel thrown when the timeout race wins over fetch. */
class ClassifierTimeoutError extends Error {
  constructor() {
    super("classifier request timed out");
    this.name = "ClassifierTimeoutError";
  }
}

/**
 * True when an error is a timeout, whether it came from our own race sentinel
 * or from the fetch implementation honouring the AbortSignal.
 *
 * `DOMException` is looked up defensively: referencing a missing global inside
 * a catch block would throw a ReferenceError and escape `classify()` instead of
 * degrading to `unknown`, which is the exact opposite of the fail-closed
 * intent. Not every runtime (or test environment) defines it.
 */
function isTimeoutError(error: unknown): boolean {
  if (error instanceof ClassifierTimeoutError) return true;
  const domException = (globalThis as { DOMException?: new (...args: never[]) => Error }).DOMException;
  return typeof domException === "function" && error instanceof domException && error.name === "AbortError";
}

interface ClassifierResponse {
  taxonomy: string;
  intent: string;
  confidence: number;
}

function truncate(text: string): string {
  return text.length > MAX_QUESTION_LENGTH ? text.slice(0, MAX_QUESTION_LENGTH - 1).trim() : text;
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
}

/**
 * Typed adapter around a fetch-like classifier.dev endpoint. Validates the
 * response shape, maps to Pulse intents, enforces the confidence threshold
 * and the taxonomy version, and emits telemetry.
 */
export function createClassifierClient(options: {
  /** classifier.dev classify endpoint. */
  url: string;
  /** Injectable fetch for tests / mocking. */
  fetchImpl?: typeof fetch;
  /** Per-call override of the default timeout. */
  timeoutMs?: number;
  /** Telemetry sink; defaults to no-op. */
  onTelemetry?: (event: ClassifierTelemetry) => void;
}): ClassifierClient {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? CLASSIFIER_TIMEOUT_MS;
  const telemetry = options.onTelemetry ?? noopTelemetry;

  return {
    telemetry,
    endpoint: options.url,
    async classify({ taxonomy, question }) {
      const start = Date.now();
      const trimmed = truncate(question);

      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), timeoutMs);
      let latencyMs: number | undefined;
      let outcome: ClassifierResult["outcome"] = "error";
      // The race below arms a second timer. It is cleared in `finally` too: a
      // fast response would otherwise leave a live 5s handle per call, which
      // keeps Node's event loop alive and wastes a timer in the browser.
      let raceTimer: ReturnType<typeof setTimeout> | undefined;

      try {
        const fetchRace = fetchImpl(options.url, {
          method: "POST",
          signal: controller.signal,
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ taxonomy, question: trimmed }),
        });

        // Enforce timeout independently of whether the fetch implementation
        // honours the abort signal. This guarantees classify() always settles
        // within timeoutMs on the caller's machine.
        const timeoutPromise = new Promise<never>((_, reject) => {
          raceTimer = setTimeout(() => reject(new ClassifierTimeoutError()), timeoutMs);
        });
        const response = (await Promise.race([fetchRace, timeoutPromise])) as Response;

        if (!response.ok) {
          outcome = "error";
          latencyMs = Date.now() - start;
          telemetry({ matched: null, latencyMs, outcome });
          return result("unknown", 0, taxonomy, outcome);
        }

        let payload: unknown;
        try {
          payload = await response.json();
        } catch {
          outcome = "malformed";
          latencyMs = Date.now() - start;
          telemetry({ matched: null, latencyMs, outcome });
          return result("unknown", 0, taxonomy, outcome);
        }

        // --- Malformed response handling ---------------------------------
        if (!isClassifierResponse(payload)) {
          outcome = "malformed";
          latencyMs = Date.now() - start;
          telemetry({ matched: null, latencyMs, outcome });
          return result("unknown", 0, taxonomy, outcome);
        }

        if (payload.taxonomy !== taxonomy) {
          outcome = "malformed";
          latencyMs = Date.now() - start;
          telemetry({ matched: null, latencyMs, outcome });
          return result("unknown", 0, taxonomy, outcome);
        }

        // --- Map + threshold ---------------------------------------------
        const mapped = CLASSIFIER_TO_PULSE_INTENT[payload.intent];
        if (!mapped) {
          // classifier.dev invented a label — never route into an
          // unsupported analysis. An explicit "unknown" is a legitimate miss;
          // anything else is a malformed response from a taxonomy we do not speak.
          outcome = payload.intent === "unknown" ? "miss" : "malformed";
          latencyMs = Date.now() - start;
          telemetry({ matched: null, latencyMs, outcome });
          return result("unknown", 0, taxonomy, outcome);
        }

        const belowThreshold = payload.confidence < CLASSIFIER_CONFIDENCE_THRESHOLD;
        outcome = belowThreshold ? "miss" : "hit";
        latencyMs = Date.now() - start;
        telemetry({
          matched: null,
          latencyMs,
          outcome,
        });
        return result(
          belowThreshold ? "unknown" : mapped,
          belowThreshold ? 0 : payload.confidence,
          taxonomy,
          outcome,
        );
      } catch (error: unknown) {
        // Distinguish a timeout (ours or the fetch's) from other network/parse
        // failures. Both degrade to `unknown`; only the telemetry differs.
        if (isTimeoutError(error)) {
          outcome = "timeout";
        }
        latencyMs = Date.now() - start;
        telemetry({ matched: null, latencyMs, outcome });
        return result("unknown", 0, taxonomy, outcome);
      } finally {
        clearTimeout(abortTimer);
        if (raceTimer !== undefined) clearTimeout(raceTimer);
      }
    },
  };
}

function isClassifierResponse(v: unknown): v is ClassifierResponse {
  return (
    typeof v === "object" &&
    v !== null &&
    "taxonomy" in v &&
    "intent" in v &&
    "confidence" in v &&
    typeof (v as { taxonomy: unknown }).taxonomy === "string" &&
    typeof (v as { intent: unknown }).intent === "string" &&
    isFiniteNumber((v as { confidence: unknown }).confidence)
  );
}

function result(
  intent: Intent,
  confidence: number,
  taxonomyVersion: string,
  outcome: ClassifierResult["outcome"],
): ClassifierResult {
  return { intent, confidence, taxonomyVersion, outcome };
}

/**
 * Simple in-memory cache keyed on the question text. classifier.dev is
 * only hit on the slow path, but identical questions within a session
 * (e.g. re-asking "when do I revise best?") should not repeat the call.
 * TTL keeps the cache warm but not stale.
 */
export const CLASSIFIER_CACHE_TTL_MS = 1000 * 60 * 5; // 5 minutes

export class ClassifierCache {
  private entries = new Map<string, { result: ClassifierResult; expiresAt: number }>();

  get(question: string): ClassifierResult | undefined {
    const hit = this.entries.get(question);
    if (!hit) return undefined;
    if (Date.now() > hit.expiresAt) {
      this.entries.delete(question);
      return undefined;
    }
    return hit.result;
  }

  set(question: string, resultValue: ClassifierResult): void {
    this.entries.set(question, { result: resultValue, expiresAt: Date.now() + CLASSIFIER_CACHE_TTL_MS });
  }

  size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}
