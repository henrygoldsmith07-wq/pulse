/**
 * OpenRouter-backed LanguageModel.
 *
 * Every AI feature in Pulse runs through the tiny LanguageModel seam and is
 * numerically guarded afterwards (see guard.ts): the model may phrase, never
 * invent. This module is the one place that knows about HTTP, keys and model
 * selection, so the rest of the engine stays provider-free and fully
 * functional offline.
 *
 * Security posture:
 *  - The API key is read from the OPENROUTER_API_KEY environment variable
 *    (or passed explicitly by the embedding app). It is NEVER accepted as a
 *    literal default here and NEVER logged.
 *  - The model allowlist below is closed. A model outside it is refused even
 *    if someone sets OPENROUTER_MODEL to it — an allowlist enforced only at
 *    the settings screen is a suggestion, not a control.
 *  - With no key configured, `createOpenRouterModel` returns null and callers
 *    keep the deterministic offline copy. Absence of AI must degrade to
 *    silence, never to breakage.
 */

import type { LanguageModel } from "./guard.js";

const OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";
/**
 * Hard ceiling per call. Uncapped generation needs more headroom than a
 * capped one: a long narrative rewrite must not be murdered at 20s just
 * because it was allowed to breathe. Still bounded — hanging forever is
 * worse than failing — but generous enough never to be the bottleneck.
 */
const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * The approved models, by their display name → OpenRouter slug. Text
 * generation only: the embedding/rerank/TTS/classifier models on the account
 * plan have no role behind the `complete(prompt)` seam and are deliberately
 * absent, so a mistyped name cannot silently route prose to a reranker.
 */
export const ALLOWED_OPENROUTER_MODELS = {
  "Ox Alpha": "stealth/ox-alpha",
  "Dots3-Note Preview": "dots-studio/dots-3-note-preview:free",
  "LFM2.5-2.6B": "liquid/lfm-2.5-2.6b:free",
  "North Mini Code": "cohere/north-mini-code:free",
  "GLM 5.2": "z-ai/glm-5.2:free",
  "Gemma 4 26B A4B": "google/gemma-4-26b-a4b-it:free",
  "Gemma 4 31B": "google/gemma-4-31b-it:free",
  "Nemotron 3.5 Lightning": "nvidia/nemotron-3.5-lightning:free",
  "Nemotron 3 Nano Omni": "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free",
  "Nemotron 3 Nano": "nvidia/nemotron-3-nano-30b-a3b:free",
  "Nemotron 3 Super": "nvidia/nemotron-3-super-120b-a12b:free",
  "Nemotron 3 Ultra": "nvidia/nemotron-3-ultra-550b-a55b:free",
  "Nemotron Nano 9B V2": "nvidia/nemotron-nano-9b-v2:free",
  "Nemotron Nano 12B VL": "nvidia/nemotron-nano-12b-v2-vl:free",
  Inkling: "thinkingmachines/inkling:free",
  "Inkling Small": "thinkingmachines/inkling-small:free",
  "Laguna S 2.1": "poolside/laguna-s-2.1:free",
  "Laguna XS 2.1": "poolside/laguna-xs-2.1:free",
} as const;

export type AllowedOpenRouterModel = keyof typeof ALLOWED_OPENROUTER_MODELS;

/** Default workhorse: strong general quality on the free tier. */
export const DEFAULT_OPENROUTER_MODEL: AllowedOpenRouterModel = "GLM 5.2";

export interface OpenRouterOptions {
  /** API key; defaults to the OPENROUTER_API_KEY env var. */
  apiKey?: string;
  /** Allowlist key OR raw allowed slug; defaults to OPENROUTER_MODEL then DEFAULT_OPENROUTER_MODEL. */
  model?: string;
  /** Injectable fetch for tests; defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch;
  /** Per-call timeout; defaults to 20s. */
  timeoutMs?: number;
}

/** Resolves a model selector (friendly name or exact allowed slug) to its slug. */
export function resolveOpenRouterModel(selector: string): string {
  const direct = (ALLOWED_OPENROUTER_MODELS as Record<string, string>)[selector];
  if (direct) return direct;
  const bySlug = Object.values(ALLOWED_OPENROUTER_MODELS).find((slug) => slug === selector);
  if (!bySlug) {
    throw new Error(
      `OpenRouter model "${selector}" is not on the approved list. Approved: ${Object.keys(
        ALLOWED_OPENROUTER_MODELS,
      ).join(", ")}.`,
    );
  }
  return bySlug;
}

/**
 * Builds the OpenRouter-backed model, or null when no key is available.
 * Null — not a throwing, keyless model — so the call site reads
 * `createOpenRouterModel() ?? undefined` and narrate()'s existing offline
 * fallback takes over unchanged.
 */
export function createOpenRouterModel(options: OpenRouterOptions = {}): LanguageModel | null {
  const apiKey = options.apiKey ?? readEnv("OPENROUTER_API_KEY");
  if (!apiKey) return null;
  const selector = options.model ?? readEnv("OPENROUTER_MODEL") ?? DEFAULT_OPENROUTER_MODEL;
  const model = resolveOpenRouterModel(selector);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    async complete(prompt, callOptions) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(OPENROUTER_CHAT_URL, {
          method: "POST",
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            // OpenRouter attribution headers; optional but good citizenship.
            "X-Title": "Pulse personal evidence engine",
          },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: prompt }],
            // No token ceiling by default: every approved free-tier model may
            // finish its thought. Only a caller who asks for a limit gets one.
            ...(callOptions?.maxTokens !== undefined ? { max_tokens: callOptions.maxTokens } : {}),
            temperature: 0.2,
          }),
        });
        if (!response.ok) {
          const body = await response.text().catch(() => "");
          throw new Error(`OpenRouter request failed (${response.status}): ${truncate(body, 200)}`);
        }
        const payload = (await response.json()) as {
          choices?: { message?: { content?: string } }[];
        };
        return payload.choices?.[0]?.message?.content ?? "";
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

function readEnv(name: string): string | undefined {
  const value = typeof process !== "undefined" ? process.env?.[name] : undefined;
  return value && value.trim() !== "" ? value.trim() : undefined;
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…`;
}
