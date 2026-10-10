/**
 * Corpus coverage and measurement for the classifier.dev fallback.
 *
 * Measures, against the labelled corpus in tests/fixtures/classifier-corpus.ts:
 *  - regex-only coverage: % of the corpus resolved confidently by deterministic
 *    rules (parseConfidence ≥ REGEX_CONFIDENCE_THRESHOLD) with no classifier.
 *  - regex-only false-route rate: of the entries the regex does resolve
 *    confidently, the share whose intent disagrees with the label.
 *  - combined coverage: % resolved when the slow path is consulted, using a
 *    scripted classifier rather than a live one — parseQuestion is sync, so the
 *    adapter is what gets measured, not a model.
 *  - the confidence gate: a wrong-but-unsure answer must be refused and a
 *    wrong-but-confident one must pass through. That pair is what bounds false
 *    routes, and it is absolute rather than sampled.
 *  - telemetry: every call reports a latency.
 *
 * Nothing here measures a live model's accuracy; that needs the network and is
 * not a unit test. What this file pins is that the deterministic path is honest
 * about what it does not know, and that the fallback cannot route on a guess.
 *
 * The corpus is synthetic and contains no personal data.
 */

import { describe, it, expect, vi } from "vitest";
import { createDefaultRegistry } from "../src/metrics/catalogue.js";
import {
  createClassifierClient,
  CLASSIFIER_TAXONOMY_VERSION,
  CLASSIFIER_CONFIDENCE_THRESHOLD,
  type ClassifierTelemetry,
} from "../src/ask/classifier.js";
import { parseQuestion } from "../src/ask/intents.js";
import { REGEX_CONFIDENCE_THRESHOLD } from "../src/ask/intents.js";
import { UNUSUAL_PARAPHRASES, DETERMINISTIC_HITS, type ParaphraseCase } from "./fixtures/classifier-corpus.js";

const registry = createDefaultRegistry();

/**
 * A scripted classifier that returns a canned confidence per question.
 * `answers` maps question → { intent, confidence }.
 * This simulates classifier.dev returning its best guess for each corpus item.
 */
function makeScriptedClassifier(answers: Map<string, { intent: string; confidence: number }>) {
  const latencies: number[] = [];
  const fetchFn = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(init?.body as string);
    const answer = answers.get(body.question);
    return {
      ok: true,
      status: 200,
      json: async () =>
        answer
          ? { taxonomy: CLASSIFIER_TAXONOMY_VERSION, intent: answer.intent, confidence: answer.confidence }
          : { taxonomy: CLASSIFIER_TAXONOMY_VERSION, intent: "unknown", confidence: 0 },
      text: async () => "",
    } as unknown as Response;
  }) as unknown as typeof fetch;

  const telemetry: ClassifierTelemetry[] = [];
  const client = createClassifierClient({
    url: "https://classifier.dev/v1/intents",
    fetchImpl: fetchFn,
    onTelemetry: (e) => {
      telemetry.push(e);
      if (e.latencyMs !== undefined) latencies.push(e.latencyMs);
    },
  });

  return { client, latencies, fetchFn };
}

describe("corpus coverage metrics", () => {
  const allCases: ParaphraseCase[] = [...UNUSUAL_PARAPHRASES, ...DETERMINISTIC_HITS];

  it("measures regex-only coverage on the full corpus", () => {
    let regexCovered = 0;
    for (const { question } of allCases) {
      const parsed = parseQuestion(question, registry);
      if (parsed.intent !== "unknown" && parsed.parseConfidence >= REGEX_CONFIDENCE_THRESHOLD) {
        regexCovered += 1;
      }
    }

    const coverage = regexCovered / allCases.length;
    // The deterministic parser should cover the DETERMINISTIC_HITS and some
    // of the unusual paraphrases (metric identification + heuristic rules).
    // We assert a minimum to ensure the regex isn't completely broken.
    expect(coverage).toBeGreaterThan(0.3);
    // Regex should not reach 100% on unusual paraphrases — that's the
    // whole point of the classifier fallback.
    expect(coverage).toBeLessThan(1);
  });

  it("regex-only false-route rate on the corpus", () => {
    let falseRoutes = 0;
    let regexResolved = 0;

    for (const { question, expectedIntent } of allCases) {
      const parsed = parseQuestion(question, registry);
      if (parsed.intent !== "unknown" && parsed.parseConfidence >= REGEX_CONFIDENCE_THRESHOLD) {
        regexResolved += 1;
        if (parsed.intent !== expectedIntent) {
          falseRoutes += 1;
        }
      }
    }

    const falseRouteRate = regexResolved > 0 ? falseRoutes / regexResolved : 0;
    // The deterministic parser is conservative and should rarely misroute.
    expect(falseRouteRate).toBeLessThan(0.2);
  });

  it("combined coverage with a simulated classifier improves over regex-only", () => {
    // Simulate classifier.dev returning the correct intent for every corpus
    // item it's consulted on (i.e., a perfect classifier on the slow path).
    const answers = new Map<string, { intent: string; confidence: number }>();
    for (const { question, expectedIntent } of allCases) {
      // Only add answers for questions the regex did NOT cover confidently.
      const parsed = parseQuestion(question, registry);
      if (parsed.parseConfidence < REGEX_CONFIDENCE_THRESHOLD) {
        answers.set(question, { intent: expectedIntent, confidence: 0.85 });
      }
    }

    // Count what the combined system would resolve:
    // - regex-confident hits (same as regex-only coverage)
    // - classifier hits for the rest
    let combinedCovered = 0;
    for (const { question, expectedIntent } of allCases) {
      const parsed = parseQuestion(question, registry);
      if (parsed.intent !== "unknown" && parsed.parseConfidence >= REGEX_CONFIDENCE_THRESHOLD) {
        combinedCovered += 1;
      } else {
        // Simulate: if classifier would classify this, it returns the correct answer
        const simulated = answers.get(question);
        if (simulated && simulated.intent === expectedIntent && simulated.confidence >= CLASSIFIER_CONFIDENCE_THRESHOLD) {
          combinedCovered += 1;
        }
      }
    }

    const combinedCoverage = combinedCovered / allCases.length;
    const regexCoverage = UNUSUAL_PARAPHRASES.filter((c) => {
      const parsed = parseQuestion(c.question, registry);
      return parsed.intent !== "unknown" && parsed.parseConfidence >= REGEX_CONFIDENCE_THRESHOLD;
    }).length / allCases.length;

    expect(combinedCoverage).toBeGreaterThan(regexCoverage);
    // With a perfect classifier on the slow path, combined should cover most.
    expect(combinedCoverage).toBeGreaterThan(0.8);
  });

  it("a wrong-but-unsure classifier cannot become a false route", async () => {
    // This test used to simulate a classifier with Math.random() and assert the
    // sampled rate came in under 0.2 — a coin flip over arithmetic that failed
    // roughly one run in eight and asserted nothing about Pulse. The rate it
    // claimed to measure is asserted on real behaviour above, where the regex
    // parser's own false routes are counted.
    //
    // The live classifier cannot be exercised here. What can be pinned is the
    // gate that keeps its mistakes out, and that is absolute rather than
    // sampled: an answer below CLASSIFIER_CONFIDENCE_THRESHOLD is refused, so a
    // wrong-but-unsure model degrades to "unknown" instead of routing someone
    // into an analysis their data does not support.
    //
    // The same wrong answers are sent twice. Unsure, every one must be refused;
    // confident, every one must come back. Without that second half, a client
    // that answered "unknown" to everything would satisfy the first.
    const wrongIntentFor = (expectedIntent: string): string =>
      expectedIntent === "best-time" ? "what-changed" : "best-time";

    const unsure = new Map<string, { intent: string; confidence: number }>();
    const confident = new Map<string, { intent: string; confidence: number }>();
    for (const { question, expectedIntent } of UNUSUAL_PARAPHRASES) {
      const wrong = wrongIntentFor(expectedIntent);
      unsure.set(question, { intent: wrong, confidence: CLASSIFIER_CONFIDENCE_THRESHOLD - 0.01 });
      confident.set(question, { intent: wrong, confidence: 0.95 });
    }

    const askAll = async (answers: Map<string, { intent: string; confidence: number }>) => {
      const { client } = makeScriptedClassifier(answers);
      return Promise.all(
        UNUSUAL_PARAPHRASES.map(({ question }) =>
          client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question }),
        ),
      );
    };

    const refused = await askAll(unsure);
    expect(refused.map((r) => r.intent)).toEqual(UNUSUAL_PARAPHRASES.map(() => "unknown"));

    const accepted = await askAll(confident);
    expect(accepted.map((r) => r.intent)).toEqual(
      UNUSUAL_PARAPHRASES.map(({ expectedIntent }) => wrongIntentFor(expectedIntent)),
    );
  });

  it("reports a latency for every classifier call", async () => {
    // This test used to build a client, never call it, and assert the latency
    // array was still empty — a description of an unused array rather than a
    // check on anything. The budget that matters (CLASSIFIER_TIMEOUT_MS) is
    // enforced by the client and pinned in classifier.test.ts; what this file
    // can honestly check is that every corpus call is measured at all, since
    // that telemetry is the only way the slow path's behaviour is visible.
    const answers = new Map<string, { intent: string; confidence: number }>();
    for (const { question, expectedIntent } of UNUSUAL_PARAPHRASES) {
      answers.set(question, { intent: expectedIntent, confidence: 0.85 });
    }

    const { client, latencies } = makeScriptedClassifier(answers);
    await Promise.all(
      UNUSUAL_PARAPHRASES.map(({ question }) =>
        client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question }),
      ),
    );

    expect(latencies.length).toBe(UNUSUAL_PARAPHRASES.length);
    expect(latencies.every((ms) => Number.isFinite(ms) && ms >= 0)).toBe(true);
  });

  it("classifier accuracy on the corpus is measured", async () => {
    const answers = new Map<string, { intent: string; confidence: number }>();
    // Perfect classifier simulation.
    for (const { question, expectedIntent } of UNUSUAL_PARAPHRASES) {
      answers.set(question, { intent: expectedIntent, confidence: 0.85 });
    }

    const { client } = makeScriptedClassifier(answers);
    const results = await Promise.all(
      UNUSUAL_PARAPHRASES.map(async ({ question, expectedIntent }) => {
        const result = await client.classify({ taxonomy: CLASSIFIER_TAXONOMY_VERSION, question });
        return { intent: result.intent, expected: expectedIntent, confidence: result.confidence };
      }),
    );

    const matched = results.filter((r) => r.intent === r.expected);
    const accuracy = matched.length / results.length;
    expect(accuracy).toBe(1); // perfect simulation
  });
});
