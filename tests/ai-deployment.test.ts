/**
 * AI deployment architecture: three modes (OFFLINE / BYOK / LOCAL), the
 * server-only env fallback boundary, encrypted at-rest settings, and the
 * facade's runtime reconfiguration path.
 *
 * The browser rule under test: a build NEVER self-configures from project
 * secrets. Keys enter only through the BYOK path at runtime.
 */

import { describe, it, expect, afterEach } from "vitest";
import { Pulse } from "../src/pulse.js";
import { createOpenRouterModel } from "../src/ai/openrouter.js";
import { createNVIDIAModel } from "../src/ai/nvidia.js";
import { createOllamaModel, DEFAULT_OLLAMA_BASE_URL } from "../src/ai/ollama.js";
import {
  loadAiSettings,
  resolveAiModel,
  saveAiSettings,
  applySavedAi,
  AI_SETTINGS_KEY,
  type AiSettings,
} from "../src/ai/settings.js";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function fetchStub() {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return jsonResponse(200, { choices: [{ message: { content: "ok" } }] });
  }) as typeof fetch;
  return { impl, calls };
}

// Minimal localStorage so the settings module can be exercised in Node.
function installLocalStorage(): void {
  const map = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    removeItem: (key: string) => void map.delete(key),
    clear: () => map.clear(),
  };
}

function memoryStore() {
  const map = new Map<string, string>();
  return {
    store: {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
    },
    raw: (key: string) => map.get(key) ?? null,
    wipeDeviceKey: () => {
      map.delete("pulse.ai.devicekey");
      return undefined as never;
    },
    size: () => map.size,
  };
}
beforeEach(installLocalStorage);
afterEach(() => {
  delete (globalThis as { localStorage?: unknown }).localStorage;
  delete process.env.OPENROUTER_API_KEY;
  delete process.env.NVIDIA_API_KEY;
});

describe("the browser secret boundary", () => {
  it("a browser context ignores project env keys entirely", async () => {
    // Simulate the browser: window exists, so provider env fallbacks are off.
    (globalThis as { window?: unknown }).window = {};
    try {
      process.env.OPENROUTER_API_KEY = "project-secret-do-not-ship";
      process.env.NVIDIA_API_KEY = "nvapi-project-secret";
      expect(createOpenRouterModel({})).toBeNull();
      expect(createNVIDIAModel({})).toBeNull();
    } finally {
      delete (globalThis as { window?: unknown }).window;
    }
  });

  it("the facade constructor never auto-configures, even with keys present", async () => {
    process.env.OPENROUTER_API_KEY = "present";
    process.env.NVIDIA_API_KEY = "present-too";
    const pulse = new Pulse({ timezone: "UTC" });
    expect(pulse.aiModel).toBeNull();
    const result = await pulse.narrate({ deterministic: "Steady.", task: "explain", facts: [{ label: "x", value: "1" }] });
    expect(result.usedModel).toBe(false);
    expect(result.text).toBe("Steady.");
  });

  it("explicit injection still wins over the offline default", async () => {
    const { impl, calls } = fetchStub();
    const model = createNVIDIAModel({ apiKey: "user-key", fetchImpl: impl });
    const pulse = new Pulse({ timezone: "UTC", aiModel: model });
    await pulse.narrate({ deterministic: "d", task: "summarise", facts: [] });
    expect(calls[0]!.url).toContain("integrate.api.nvidia.com");
  });
});

describe("mode resolution", () => {
  it("OFFLINE resolves to null â€” fully deterministic", () => {
    expect(resolveAiModel({ mode: "offline" })).toBeNull();
  });

  it("BYOK NVIDIA sends the user key to the NVIDIA endpoint", async () => {
    const { impl, calls } = fetchStub();
    const model = resolveAiModel(
      { mode: "byok", provider: "nvidia", apiKey: "nvapi-user", model: "Gemma 4 31B" },
      { fetchImpl: impl },
    )!;
    await model.complete("facts only");
    expect(calls[0]!.url).toBe("https://integrate.api.nvidia.com/v1/chat/completions");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer nvapi-user");
    expect(JSON.parse(String(calls[0]!.init.body)).model).toBe("google/gemma-4-31b-it");
  });

  it("BYOK OpenRouter sends the user key to the OpenRouter endpoint", async () => {
    const { impl, calls } = fetchStub();
    const model = resolveAiModel(
      { mode: "byok", provider: "openrouter", apiKey: "sk-or-user" },
      { fetchImpl: impl },
    )!;
    await model.complete("facts only");
    expect(calls[0]!.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe("Bearer sk-or-user");
  });

  it("LOCAL hits the Ollama chat endpoint with no auth header and stream disabled", async () => {
    const { impl, calls } = fetchStub();
    const model = createOllamaModel({ baseUrl: DEFAULT_OLLAMA_BASE_URL, model: "llama3.1:8b", fetchImpl: impl });
    await model.complete("facts stay home");
    expect(calls[0]!.url).toBe(`${DEFAULT_OLLAMA_BASE_URL}/api/chat`);
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBeUndefined();
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.model).toBe("llama3.1:8b");
    expect(body.stream).toBe(false);
  });
});

describe("encrypted at-rest settings", () => {
  afterEach(() => {
    delete (globalThis as { window?: unknown }).window;
  });

  it("round-trips settings without ever storing raw key material", async () => {
    const { store, raw } = memoryStore();
    await saveAiSettings({ mode: "byok", provider: "nvidia", apiKey: "nvapi-my-private-key", model: "Inkling" }, store);
    const loaded = await loadAiSettings(store);
    expect(loaded.mode).toBe("byok");
    expect(loaded.apiKey).toBe("nvapi-my-private-key");

    expect(raw(AI_SETTINGS_KEY)).not.toContain("nvapi-my-private-key");
    expect(raw(AI_SETTINGS_KEY)).not.toContain('"mode":"byok"'); // ciphertext, not cleartext JSON
  });

  it("degrades to OFFLINE when the device key cannot decrypt the blob", async () => {
    const mem = memoryStore();
    await saveAiSettings({ mode: "byok", provider: "openrouter", apiKey: "k" }, mem.store);
    // A fresh device key (storage wiped) must not decrypt the old blob.
    mem.wipeDeviceKey();
    const loaded = await loadAiSettings(mem.store);
    expect(loaded.mode).toBe("offline");
  });

  it("refuses BYOK saves that lack a key or provider", async () => {
    const { store } = memoryStore();
    await expect(saveAiSettings({ mode: "byok", provider: "nvidia" }, store)).rejects.toThrow(/needs a provider key/);
    await expect(saveAiSettings({ mode: "byok", apiKey: "k" }, store)).rejects.toThrow(/needs a provider/);
  });

  it("applySavedApplies wires saved settings into a live facade", async () => {
    const { store } = memoryStore();
    await saveAiSettings({ mode: "local", model: "llama3.1:8b" }, store);
    const pulse = new Pulse({ timezone: "UTC" });
    await applySavedAi(pulse, store);
    expect(pulse.aiModel).not.toBeNull();

    await saveAiSettings({ mode: "offline" }, store);
    await applySavedAi(pulse, store);
    expect(pulse.aiModel).toBeNull();
  });

  it("settings survive a full save/load cycle with every field intact", async () => {
    const { store } = memoryStore();
    const original: AiSettings = {
      mode: "local",
      model: "qwen2.5:14b",
      baseUrl: "http://127.0.0.1:11434",
    };
    await saveAiSettings(original, store);
    const loaded = await loadAiSettings(store);
    expect(loaded).toEqual(original);
  });
});




