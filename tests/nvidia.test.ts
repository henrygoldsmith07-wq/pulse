/**
 * NVIDIA NIM provider contract: allowlist enforcement against the account's
 * verified catalogue, key handling, request shape, and facade preference
 * order (NVIDIA beats OpenRouter when both keys exist). All network
 * behaviour runs through an injected fetch — no test touches the real API.
 */

import { describe, it, expect, afterEach } from "vitest";
import {
  createNVIDIAModel,
  resolveNVIDIAModel,
  ALLOWED_NVIDIA_MODELS,
  DEFAULT_NVIDIA_MODEL,
} from "../src/ai/nvidia.js";
import { Pulse } from "../src/pulse.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function fetchStub(response: () => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return response();
  }) as typeof fetch;
  return { impl, calls };
}

describe("NVIDIA model resolution", () => {
  it("maps every friendly name to its NIM slug", () => {
    expect(resolveNVIDIAModel("Nemotron 3 Ultra")).toBe("nvidia/nemotron-3-ultra-550b-a55b");
    expect(resolveNVIDIAModel("Gemma 4 31B")).toBe("google/gemma-4-31b-it");
    expect(resolveNVIDIAModel("Laguna XS 2.1")).toBe("poolside/laguna-xs-2.1");
  });

  it("accepts raw allowed slugs", () => {
    for (const slug of Object.values(ALLOWED_NVIDIA_MODELS)) {
      expect(resolveNVIDIAModel(slug)).toBe(slug);
    }
  });

  it("refuses names NVIDIA does not host instead of silently substituting", () => {
    // These live on the OpenRouter plan only; a silent cousin-model swap
    // would corrupt exactly the comparisons the evidence engine exists to make.
    expect(() => resolveNVIDIAModel("Ox Alpha")).toThrow(/not on the approved list/);
    expect(() => resolveNVIDIAModel("GLM 5.2")).toThrow(/not on the approved list/);
    expect(() => resolveNVIDIAModel("Dots3-Note Preview")).toThrow(/not on the approved list/);
  });

  it("refuses models outside the allowlist entirely", () => {
    expect(() => resolveNVIDIAModel("openai/gpt-oss-120b")).toThrow(/not on the approved list/);
    expect(() => resolveNVIDIAModel("meta/llama-3.3-70b-instruct")).toThrow(/not on the approved list/);
  });

  it("keeps embed/rerank/translate/safety-classifier models out of the chat seam", () => {
    const slugs = Object.values(ALLOWED_NVIDIA_MODELS).join("|");
    expect(slugs).not.toMatch(/embed|rerank|retriever|translate|safety|guard|reward|parse/i);
  });
});

describe("createNVIDIAModel", () => {
  afterEach(() => {
    delete process.env.NVIDIA_API_KEY;
    delete process.env.NVIDIA_MODEL;
  });

  it("returns null without any key, so callers fall back offline", () => {
    expect(createNVIDIAModel({})).toBeNull();
  });

  it("sends the guarded request shape to the NIM endpoint with the default model", async () => {
    const { impl, calls } = fetchStub(() =>
      jsonResponse(200, { choices: [{ message: { content: "Rewritten copy." } }] }),
    );
    const model = createNVIDIAModel({ apiKey: "nvapi-test", fetchImpl: impl });
    const text = await model!.complete("Say something careful.");
    expect(text).toBe("Rewritten copy.");
    expect(calls[0]!.url).toBe("https://integrate.api.nvidia.com/v1/chat/completions");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer nvapi-test");
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.model).toBe(ALLOWED_NVIDIA_MODELS[DEFAULT_NVIDIA_MODEL]);
    expect(body.messages[0].content).toBe("Say something careful.");
    // No token ceiling unless the caller asks for one.
    expect(body.max_tokens).toBeUndefined();
  });

  it("honours explicit max_tokens and the NVIDIA_MODEL env var", async () => {
    process.env.NVIDIA_API_KEY = "k";
    process.env.NVIDIA_MODEL = "Inkling";
    const { impl, calls } = fetchStub(() => jsonResponse(200, { choices: [{ message: { content: "ok" } }] }));
    const model = createNVIDIAModel({ fetchImpl: impl });
    await model!.complete("x", { maxTokens: 64 });
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.model).toBe(ALLOWED_NVIDIA_MODELS.Inkling);
    expect(body.max_tokens).toBe(64);
  });

  it("refuses a disallowed model before any network call", () => {
    expect(() => createNVIDIAModel({ apiKey: "k", model: "nvidia/nemotron-4-340b-instruct" })).toThrow(
      /not on the approved list/,
    );
  });

  it("surfaces non-200 responses as errors naming the status", async () => {
    const { impl } = fetchStub(() => jsonResponse(401, { detail: "invalid key" }));
    const model = createNVIDIAModel({ apiKey: "bad", fetchImpl: impl });
    await expect(model!.complete("x")).rejects.toThrow(/\(401\)/);
  });

  it("propagates transport failures so narrate() can fall back", async () => {
    const impl = (async () => {
      throw new TypeError("network down");
    }) as typeof fetch;
    const model = createNVIDIAModel({ apiKey: "k", fetchImpl: impl });
    await expect(model!.complete("x")).rejects.toThrow("network down");
  });
});

describe("provider preference on the Pulse facade", () => {
  afterEach(() => {
    delete process.env.NVIDIA_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
  });

  it("provider preference now lives in user settings, not the constructor", () => {
    process.env.NVIDIA_API_KEY = "nv-key";
    process.env.OPENROUTER_API_KEY = "or-key";
    // The facade stays deterministic by default; the Settings UI's
    // resolveAiModel() decides which provider — with the user's own key.
    const pulse = new Pulse({ timezone: "UTC" });
    expect(pulse.aiModel).toBeNull();
  });

  it("uses an explicitly injected model over any environment configuration", () => {
    process.env.NVIDIA_API_KEY = "nv-key";
    const sentinel = createNVIDIAModel({ apiKey: "explicit", fetchImpl: fetchStub(() => jsonResponse(200, { choices: [] })).impl });
    const pulse = new Pulse({ timezone: "UTC", aiModel: sentinel! });
    expect(pulse.aiModel).toBe(sentinel);
  });
});
