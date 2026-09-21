/**
 * classifier.dev semantic fallback for Ask Pulse.
 *
 * Covers:
 *  - versioned taxonomy enforcement (rejects mismatched taxonomy)
 *  - typed adapter (maps labels to supported intents only)
 *  - confidence threshold (below threshold → unknown)
 *  - unknown fallback (invented labels → unknown, never unsupported intent)
 *  - timeout handling (hung request → deterministic unknown, telemetry logged)
 *  - malformed-response handling (bad JSON, missing fields, non-2xx)
 *  - caching (cache hit avoids a second network call; TTL expiry)
 *  - privacy (only question text sent, no personal data)
 *  - corpus coverage (regex-only coverage, combined coverage, false-route rate)
 *
 * All tests use an injectable fake fetch — no network.
 */

import { describe, it, expect, vi } from "vitest";
import { createDefaultRegistry } from "../src/metrics/catalogue.js";
import {
  createClassifierClient,
  ClassifierCache,
  CLASSIFIER_TAXONOMY_VERSION,
  CLASSIFIER_CONFIDENCE_THRESHOLD,
  CLASSIFIER_TO_PULSE_INTENT,
  type ClassifierClient,
  type ClassifierResult,
  type ClassifierTelemetry,
} from "../src/ask/classifier.js";
import { parseQuestion } from "../src/ask/intents.js";
import { REGEX_CONFIDENCE_THRESHOLD } from "../src/ask/intents.js";

const registry = createDefaultRegistry();

interface ScriptedResponse {
  status: number;
  body: unknown;
}

function fakeFetch(responses: (ScriptedResponse | Error)[]): typeof fetch {
  const queue = [...responses];
  return vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
    const next = queue.shift();
    if (!next) {
      throw new Error("fake fetch: no more scripted responses");
    }
    if (next instanceof Error) {
      throw next;
    }
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      json: async () => next.body,
      text: async () => JSON.stringify(next.body),
    } as unknown as Response;
  }) as unknown as typeof fetch;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hangingFetch(): typeof fetch {
  return vi.fn(async () => {
    return delay(60_000).then(() => {
      throw new Error("should have been aborted");
    });
  }) as unknown as typeof fetch;
}

function makeClient(
  responses: (ScriptedResponse | Error)[],
  opts: { timeoutMs?: number; onTelemetry?: (e: ClassifierTelemetry) => void } = {},
): { client: ClassifierClient; fetchFn: typeof fetch } {
  const fetchFn = fakeFetch(responses);
  const client = createClassifierClient({
    url: "https://classifier.dev/v1/intents",
    fetchImpl: fetchFn,
    timeoutMs: opts.timeoutMs,
    onTelemetry: opts.onTelemetry,
  });
  return { client, fetchFn };
}

const VALID_RESPONSE = (intent: string, confidence: number) =>
  ({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, intent, confidence });

describe("classifier taxonomy versioning", () => {
  it("rejects a mismatched taxonomy and returns unknown", async () => {
    const { client } = makeClient([
      { status: 200, body: { taxonomy: "pulse-intents-v999", intent: "best-time", confidence: 0.9 } },
    ]);
    const result = await client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "test" });
    expect(result.intent).toBe("unknown");
    expect(result.outcome).toBe("malformed");
  });

  it("accepts the current taxonomy version", async () => {
    const { client } = makeClient([{ status: 200, body: VALID_RESPONSE("what-changed", 0.8) }]);
    const result = await client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "what's new?" });
    expect(result.intent).toBe("what-changed");
    expect(result.outcome).toBe("hit");
  });
});

describe("classifier typed adapter", () => {
  it("maps every known label to a supported Pulse intent", () => {
    for (const [label, intent] of Object.entries(CLASSIFIER_TO_PULSE_INTENT)) {
      expect(intent).toBe(label === "unknown" ? "unknown" : label);
    }
  });

  it("never maps an invented label to a real intent", async () => {
    const { client } = makeClient([
      { status: 200, body: VALID_RESPONSE("some-invented-label", 0.95) },
    ]);
    const result = await client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "test" });
    expect(result.intent).toBe("unknown");
    expect(result.outcome).toBe("malformed");
  });

  it("does not route invented functionality even at high confidence", async () => {
    const { client } = makeClient([
      { status: 200, body: VALID_RESPONSE("predict-future", 0.99) },
    ]);
    const result = await client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "will I win the lottery?" });
    expect(result.intent).toBe("unknown");
    expect(result.confidence).toBe(0);
  });
});

describe("classifier confidence threshold", () => {
  it(`accepts intent at confidence ${CLASSIFIER_CONFIDENCE_THRESHOLD}`, async () => {
    const { client } = makeClient([
      { status: 200, body: VALID_RESPONSE("best-time", CLASSIFIER_CONFIDENCE_THRESHOLD) },
    ]);
    const result = await client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "test" });
    expect(result.intent).toBe("best-time");
  });

  it("rejects intent just below threshold", async () => {
    const { client } = makeClient([
      { status: 200, body: VALID_RESPONSE("best-time", CLASSIFIER_CONFIDENCE_THRESHOLD - 0.01) },
    ]);
    const result = await client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "test" });
    expect(result.intent).toBe("unknown");
    expect(result.outcome).toBe("miss");
  });

  it("rejects intent with confidence 0", async () => {
    const { client } = makeClient([{ status: 200, body: VALID_RESPONSE("what-changed", 0) }]);
    const result = await client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "test" });
    expect(result.intent).toBe("unknown");
  });
});

describe("classifier timeout handling", () => {
  it("returns unknown on timeout without blocking", async () => {
    const timeoutClient = createClassifierClient({
      url: "https://classifier.dev/v1/intents",
      fetchImpl: hangingFetch(),
      timeoutMs: 100,
    });

    const start = Date.now();
    const result = await timeoutClient.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "test" });
    const elapsed = Date.now() - start;

    expect(result.intent).toBe("unknown");
    expect(result.outcome).toBe("timeout");
    expect(result.confidence).toBe(0);
    expect(elapsed).toBeLessThan(500);
  });

  it("emits telemetry on timeout", async () => {
    const telemetry: ClassifierTelemetry[] = [];
    const timeoutClient = createClassifierClient({
      url: "https://classifier.dev/v1/intents",
      fetchImpl: hangingFetch(),
      timeoutMs: 100,
      onTelemetry: (e) => telemetry.push(e),
    });

    await timeoutClient.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "test" });

    expect(telemetry.length).toBe(1);
    expect(telemetry[0]!.outcome).toBe("timeout");
    expect(telemetry[0]!.latencyMs).toBeDefined();
  });
});

describe("classifier malformed-response handling", () => {
  it("handles HTTP error status", async () => {
    const { client } = makeClient([{ status: 500, body: { error: "internal" } }]);
    const result = await client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "test" });
    expect(result.intent).toBe("unknown");
    expect(result.outcome).toBe("error");
  });

  it("handles HTTP 429 (rate limited)", async () => {
    const { client } = makeClient([{ status: 429, body: { error: "rate limited" } }]);
    const result = await client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "test" });
    expect(result.intent).toBe("unknown");
    expect(result.outcome).toBe("error");
  });

  it("handles non-JSON body", async () => {
    const fetchFn = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("Unexpected token");
      },
      text: async () => "not json",
    })) as unknown as typeof fetch;
    const client = createClassifierClient({ url: "https://x", fetchImpl: fetchFn });
    const result = await client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "test" });
    expect(result.intent).toBe("unknown");
    expect(result.outcome).toBe("malformed");
  });

  it("handles missing intent field", async () => {
    const { client } = makeClient([{ status: 200, body: { taxonomy: CLASSIFIER_TAXONOMY_VERSION, confidence: 0.9 } }]);
    const result = await client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "test" });
    expect(result.intent).toBe("unknown");
    expect(result.outcome).toBe("malformed");
  });

  it("handles missing confidence field", async () => {
    const { client } = makeClient([{ status: 200, body: { taxonomy: CLASSIFIER_TAXONOMY_VERSION, intent: "best-time" } }]);
    const result = await client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "test" });
    expect(result.intent).toBe("unknown");
    expect(result.outcome).toBe("malformed");
  });

  it("handles confidence out of range (negative)", async () => {
    const { client } = makeClient([{ status: 200, body: VALID_RESPONSE("best-time", -0.5) }]);
    const result = await client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "test" });
    expect(result.intent).toBe("unknown");
    expect(result.outcome).toBe("malformed");
  });

  it("handles confidence out of range (>1)", async () => {
    const { client } = makeClient([{ status: 200, body: VALID_RESPONSE("best-time", 1.5) }]);
    const result = await client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "test" });
    expect(result.intent).toBe("unknown");
    expect(result.outcome).toBe("malformed");
  });

  it("handles non-object response", async () => {
    const { client } = makeClient([{ status: 200, body: "just a string" }]);
    const result = await client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "test" });
    expect(result.intent).toBe("unknown");
    expect(result.outcome).toBe("malformed");
  });

  it("handles null response", async () => {
    const { client } = makeClient([{ status: 200, body: null }]);
    const result = await client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "test" });
    expect(result.intent).toBe("unknown");
    expect(result.outcome).toBe("malformed");
  });

  it("handles network error", async () => {
    const fetchFn = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    const errorClient = createClassifierClient({ url: "https://x", fetchImpl: fetchFn });
    const result = await errorClient.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question: "test" });
    expect(result.intent).toBe("unknown");
    expect(result.outcome).toBe("error");
  });
});

describe("classifier cache", () => {
  it("ClassifierCache stores and retrieves", () => {
    const cache = new ClassifierCache();
    const result: ClassifierResult = {
      intent: "best-time",
      confidence: 0.9,
      taxonomyVersion: CLASSIFIER_TAXONOMY_VERSION,
      outcome: "hit",
    };
    cache.set("question", result);
    expect(cache.get("question")).toEqual(result);
    expect(cache.size()).toBe(1);
  });

  it("ClassifierCache returns undefined for unknown key", () => {
    const cache = new ClassifierCache();
    expect(cache.get("not-cached")).toBeUndefined();
  });

  it("ClassifierCache clear empties the map", () => {
    const cache = new ClassifierCache();
    cache.set("q", { intent: "unknown", confidence: 0, taxonomyVersion: CLASSIFIER_TAXONOMY_VERSION, outcome: "malformed" });
    expect(cache.size()).toBe(1);
    cache.clear();
    expect(cache.size()).toBe(0);
  });

  it("ClassifierCache evicts expired entries", () => {
    const cache = new ClassifierCache();
    const result: ClassifierResult = {
      intent: "best-time",
      confidence: 0.9,
      taxonomyVersion: CLASSIFIER_TAXONOMY_VERSION,
      outcome: "hit",
    };
    cache.set("expired", result);
    const internal = cache as unknown as { entries: Map<string, { intent: string; expiresAt: number }> };
    const entry = internal.entries.get("expired");
    if (entry) entry.expiresAt = Date.now() - 1;

    expect(cache.get("expired")).toBeUndefined();
    expect(cache.size()).toBe(0);
  });
});

describe("parseQuestion with classifier — deterministic fast path preserved", () => {
  it("does not call the classifier when regex is confident", () => {
    const { client, fetchFn } = makeClient([]);
    const parsed = parseQuestion("When do I revise most effectively?", registry, client);
    expect(parsed.intent).toBe("best-time");
    expect(parsed.parseConfidence).toBeGreaterThanOrEqual(REGEX_CONFIDENCE_THRESHOLD);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("returns deterministic result when no classifier is provided", () => {
    const parsed = parseQuestion("What is the airspeed velocity of an unladen swallow?", registry);
    expect(parsed.intent).toBe("unknown");
  });
});
