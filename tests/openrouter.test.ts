/**
 * OpenRouter provider contract: allowlist enforcement, key handling, HTTP
 * shape, and the narrate() integration. All network behaviour is exercised
 * through an injected fetch — no test touches the real API, and no test ever
 * needs the real key.
 */

import { describe, it, expect, afterEach } from "vitest";
import {
  createOpenRouterModel,
  resolveOpenRouterModel,
  ALLOWED_OPENROUTER_MODELS,
  DEFAULT_OPENROUTER_MODEL,
} from "../src/ai/openrouter.js";
import { narrate } from "../src/ai/guard.js";
import { Pulse } from "../src/pulse.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** Captures the outgoing request and replays a canned response. */
function fetchStub(response: () => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return response();
  }) as typeof fetch;
  return { impl, calls };
}

describe("OpenRouter model resolution", () => {
  it("maps every friendly name to its slug", () => {
    expect(resolveOpenRouterModel("GLM 5.2")).toBe("z-ai/glm-5.2:free");
    expect(resolveOpenRouterModel("Ox Alpha")).toBe("stealth/ox-alpha");
    expect(resolveOpenRouterModel("Nemotron 3 Ultra")).toBe("nvidia/nemotron-3-ultra-550b-a55b:free");
  });

  it("accepts raw allowed slugs", () => {
    for (const slug of Object.values(ALLOWED_OPENROUTER_MODELS)) {
      expect(resolveOpenRouterModel(slug)).toBe(slug);
    }
  });

  it("refuses models outside the allowlist — even plausible typos of them", () => {
    expect(() => resolveOpenRouterModel("gpt-4o")).toThrow(/not on the approved list/);
    expect(() => resolveOpenRouterModel("glm-5.2")).toThrow(/not on the approved list/);
    expect(() => resolveOpenRouterModel("claude-sonnet-4")).toThrow(/not on the approved list/);
  });

  it("keeps embedding/rerank/TTS-class models out of the chat allowlist entirely", () => {
    const slugs = Object.values(ALLOWED_OPENROUTER_MODELS).join("|");
    expect(slugs).not.toMatch(/embed|rerank|tts|lyria|safety/i);
  });
});

describe("createOpenRouterModel", () => {
  afterEach(() => {
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_MODEL;
  });

  it("returns null without any key, so callers fall back offline", () => {
    // Other suites may transiently set this in a shared worker; this
    // assertion owns its precondition rather than inheriting theirs.
    delete process.env.OPENROUTER_API_KEY;
    expect(createOpenRouterModel({})).toBeNull();
  });

  it("sends the guarded request shape to the chat endpoint with the default model", async () => {
    const { impl, calls } = fetchStub(() =>
      jsonResponse(200, { choices: [{ message: { content: "Rewritten copy." } }] }),
    );
    const model = createOpenRouterModel({ apiKey: "test-key", fetchImpl: impl });
    const text = await model!.complete("Say something careful.");
    expect(text).toBe("Rewritten copy.");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-key");
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.model).toBe(ALLOWED_OPENROUTER_MODELS[DEFAULT_OPENROUTER_MODEL]);
    expect(body.messages[0].content).toBe("Say something careful.");
    // No token ceiling unless the caller asks for one: free models run unbounded.
    expect(body.max_tokens).toBeUndefined();
  });

  it("forwards an explicit max_tokens when the caller requests one", async () => {
    const { impl, calls } = fetchStub(() => jsonResponse(200, { choices: [{ message: { content: "ok" } }] }));
    const model = createOpenRouterModel({ apiKey: "k", fetchImpl: impl });
    await model!.complete("x", { maxTokens: 128 });
    expect(JSON.parse(String(calls[0]!.init.body)).max_tokens).toBe(128);
  });

  it("honours the OPENROUTER_API_KEY env var without it appearing in the model config", async () => {
    process.env.OPENROUTER_API_KEY = "env-key";
    const { impl, calls } = fetchStub(() => jsonResponse(200, { choices: [{ message: { content: "ok" } }] }));
    const model = createOpenRouterModel({ fetchImpl: impl });
    await model!.complete("x");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer env-key");
  });

  it("honours OPENROUTER_MODEL by friendly name, still allowlisted", async () => {
    process.env.OPENROUTER_API_KEY = "k";
    process.env.OPENROUTER_MODEL = "Nemotron Nano 9B V2";
    const { impl, calls } = fetchStub(() => jsonResponse(200, { choices: [{ message: { content: "ok" } }] }));
    const model = createOpenRouterModel({ fetchImpl: impl });
    await model!.complete("x");
    expect(JSON.parse(String(calls[0]!.init.body)).model).toBe("nvidia/nemotron-nano-9b-v2:free");
  });

  it("refuses a disallowed model before any network call", () => {
    expect(() => createOpenRouterModel({ apiKey: "k", model: "openai/gpt-4o" })).toThrow(
      /not on the approved list/,
    );
  });

  it("surfaces non-200 responses as errors naming the status", async () => {
    const { impl } = fetchStub(() => jsonResponse(429, { error: { message: "rate limited" } }));
    const model = createOpenRouterModel({ apiKey: "k", fetchImpl: impl });
    await expect(model!.complete("x")).rejects.toThrow(/\(429\)/);
  });

  it("propagates transport failures so narrate() can fall back", async () => {
    const impl = (async () => {
      throw new TypeError("network down");
    }) as typeof fetch;
    const model = createOpenRouterModel({ apiKey: "k", fetchImpl: impl });
    await expect(model!.complete("x")).rejects.toThrow("network down");
  });

  it("aborts a hung call at the timeout", async () => {
    const impl = ((_url: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        // Never resolves on its own.
      })) as typeof fetch;
    const model = createOpenRouterModel({ apiKey: "k", fetchImpl: impl, timeoutMs: 25 });
    await expect(model!.complete("x")).rejects.toThrow();
  }, 5_000);

  it("returns empty string when the provider replies with no content", async () => {
    const { impl } = fetchStub(() => jsonResponse(200, { choices: [] }));
    const model = createOpenRouterModel({ apiKey: "k", fetchImpl: impl });
    expect(await model!.complete("x")).toBe("");
  });
});

describe("narrate() over the OpenRouter seam", () => {
  it("uses the model's copy when every number is permitted", async () => {
    const { impl } = fetchStub(() =>
      jsonResponse(200, {
        choices: [{ message: { content: "Your recall rose by 0.08 this fortnight." } }],
      }),
    );
    const model = createOpenRouterModel({ apiKey: "k", fetchImpl: impl })!;
    const result = await narrate(
      {
        deterministic: "Recall rose by 0.08.",
        task: "explain",
        facts: [
          { label: "recall change", value: "0.08" },
          { label: "fortnight length", value: "14" },
        ],
      },
      model,
    );
    expect(result.usedModel).toBe(true);
    expect(result.text).toMatch(/rose by 0\.08/);
  });

  it("falls back to deterministic copy when the provider errors — silence, not breakage", async () => {
    const impl = (async () => {
      throw new TypeError("offline");
    }) as typeof fetch;
    const model = createOpenRouterModel({ apiKey: "k", fetchImpl: impl })!;
    const result = await narrate(
      {
        deterministic: "Recall rose.",
        task: "explain",
        facts: [{ label: "rise", value: "1" }],
      },
      model,
    );
    expect(result.usedModel).toBe(false);
    expect(result.text).toBe("Recall rose.");
  });

  it("falls back when the model invents a number the engine never computed", async () => {
    const { impl } = fetchStub(() =>
      jsonResponse(200, { choices: [{ message: { content: "Accuracy hit 97% on good days." } }] }),
    );
    const model = createOpenRouterModel({ apiKey: "k", fetchImpl: impl })!;
    const result = await narrate(
      {
        deterministic: "Accuracy improved.",
        task: "explain",
        facts: [{ label: "accuracy", value: "0.62" }],
      },
      model,
    );
    expect(result.usedModel).toBe(false);
    expect(result.violations.length).toBeGreaterThan(0);
  });
});

describe("the Pulse facade narrate() seam", () => {
  afterEach(() => {
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENROUTER_MODEL;
  });

  const request = {
    deterministic: "Effect is small.",
    task: "explain" as const,
    facts: [{ label: "effect", value: "0.2" }],
  };

  it("routes through an explicitly injected model", async () => {
    const { impl } = fetchStub(() =>
      jsonResponse(200, { choices: [{ message: { content: "The effect measures a modest 0.2." } }] }),
    );
    const model = createOpenRouterModel({ apiKey: "k", fetchImpl: impl })!;
    const pulse = new Pulse({ timezone: "UTC", aiModel: model });
    const result = await pulse.narrate(request);
    expect(result.usedModel).toBe(true);
    expect(result.text).toMatch(/0\.2/);
  });

  it("auto-configures nothing and stays deterministic without an env key", async () => {
    delete process.env.OPENROUTER_API_KEY;
    const pulse = new Pulse({ timezone: "UTC" });
    expect(pulse.aiModel).toBeNull();
    const result = await pulse.narrate(request);
    expect(result.usedModel).toBe(false);
    expect(result.text).toBe("Effect is small.");
  });

  it("an explicit null forces offline even when a key exists — no data leaves the device", () => {
    process.env.OPENROUTER_API_KEY = "present-but-ignored";
    const pulse = new Pulse({ timezone: "UTC", aiModel: null });
    expect(pulse.aiModel).toBeNull();
  });

  it("the constructor never self-configures — AI is opt-in via Settings or explicit injection", () => {
    // Even with a project key in the environment, the facade stays
    // deterministic until the user opts in (BYOK / LOCAL / explicit model).
    process.env.OPENROUTER_API_KEY = "env-key";
    const pulse = new Pulse({ timezone: "UTC" });
    expect(pulse.aiModel).toBeNull();
  });
});
