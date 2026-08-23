/**
 * Shared engine behind every OpenAI-compatible chat-completions provider
 * (OpenRouter, NVIDIA NIM). Providers own three things and nothing else:
 * their endpoint, their API-key environment variable, and their closed
 * model allowlist. Everything else — request shape, timeouts, error
 * surfacing, the no-token-ceiling default — lives here once so the
 * providers cannot drift apart.
 */

import type { LanguageModel } from "./guard.js";

/** Per-call ceiling. Uncapped generation needs headroom; hanging forever is worse than failing. */
export const PROVIDER_TIMEOUT_MS = 60_000;

export interface CompatProviderOptions {
  apiKey?: string;
  /** Allowlisted selector (friendly name or exact slug), already resolved by the caller. */
  modelSlug: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface CompatProviderConfig {
  /** Full chat-completions endpoint, e.g. https://integrate.api.nvidia.com/v1/chat/completions */
  url: string;
  /** Env var holding the key, surfaced in errors so misconfiguration is diagnosable without logging secrets. */
  apiKeyEnvVar: string;
}

/**
 * Builds a LanguageModel over an OpenAI-compatible chat endpoint. No token
 * ceiling unless the caller explicitly passes one, temperature pinned low:
 * Pulse wants careful phrasing, not creativity.
 */
export function createCompatModel(
  config: CompatProviderConfig,
  options: CompatProviderOptions,
): LanguageModel {
  const { apiKey, modelSlug } = options;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? PROVIDER_TIMEOUT_MS;

  return {
    async complete(prompt, callOptions) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(config.url, {
          method: "POST",
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({
            model: modelSlug,
            messages: [{ role: "user", content: prompt }],
            // No token ceiling by default: approved models may finish their
            // thought. Only a caller who asks for a limit gets one.
            ...(callOptions?.maxTokens !== undefined ? { max_tokens: callOptions.maxTokens } : {}),
            temperature: 0.2,
          }),
        });
        if (!response.ok) {
          const body = await response.text().catch(() => "");
          throw new Error(
            `${config.apiKeyEnvVar} provider request failed (${response.status}): ${truncate(body, 200)}`,
          );
        }
        const payload = (await response.json()) as { choices?: { message?: { content?: string } }[] };
        return payload.choices?.[0]?.message?.content ?? "";
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Resolves a selector against a closed allowlist, refusing anything outside it. */
export function resolveFromAllowlist(
  providerName: string,
  allowlist: Record<string, string>,
  selector: string,
): string {
  const direct = allowlist[selector];
  if (direct) return direct;
  const bySlug = Object.values(allowlist).find((slug) => slug === selector);
  if (!bySlug) {
    throw new Error(
      `${providerName} model "${selector}" is not on the approved list. Approved: ${Object.keys(allowlist).join(", ")}.`,
    );
  }
  return bySlug;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}
