/**
 * LOCAL-model provider (Ollama-compatible).
 *
 * Talks to an Ollama server's native chat endpoint on the user's machine —
 * by default http://localhost:11434 — so prompt payloads (which are always
 * minimal approved facts, never raw events) stay on-device.
 *
 * There is deliberately NO allowlist here: local model catalogs change
 * hourly and the user controls the server. The model name is whatever they
 * configured. The privacy boundary is the baseUrl they chose, not a vendor
 * list we maintain.
 */

import type { LanguageModel } from "./guard.js";

export const DEFAULT_OLLAMA_BASE_URL = "http://localhost:11434";
export const DEFAULT_OLLAMA_MODEL = "llama3.1:8b";

export interface OllamaOptions {
  /** Base URL of the Ollama server. Defaults to localhost:11434. */
  baseUrl?: string;
  /** Model tag, e.g. "llama3.1:8b". */
  model?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function createOllamaModel(options: OllamaOptions = {}): LanguageModel {
  const baseUrl = (options.baseUrl ?? DEFAULT_OLLAMA_BASE_URL).replace(/\/+$/, "");
  const model = options.model ?? DEFAULT_OLLAMA_MODEL;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? 60_000;

  return {
    async complete(prompt, callOptions) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(`${baseUrl}/api/chat`, {
          method: "POST",
          signal: controller.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: prompt }],
            stream: false,
            ...(callOptions?.maxTokens !== undefined ? { max_tokens: callOptions.maxTokens } : {}),
            temperature: 0.2,
          }),
        });
        if (!response.ok) {
          const body = await response.text().catch(() => "");
          throw new Error(`Ollama request failed (${response.status}): ${body.slice(0, 200)}`);
        }
        const payload = (await response.json()) as { message?: { content?: string } };
        return payload.message?.content ?? "";
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
