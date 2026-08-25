/**
 * OpenRouter-backed LanguageModel.
 *
 * A thin shell over the shared OpenAI-compatible engine (openai-compat.ts):
 * this module owns exactly three things â€” the endpoint, the
 * OPENROUTER_API_KEY environment variable, and the closed model allowlist â€”
 * so provider behaviour cannot drift between OpenRouter and NVIDIA.
 *
 * Security posture unchanged:
 *  - The API key comes from OPENROUTER_API_KEY (or is passed explicitly). It
 *    is never a literal default and never logged.
 *  - The allowlist is closed; anything outside it is refused before any
 *    network call, even via OPENROUTER_MODEL.
 *  - No key â†’ `createOpenRouterModel` returns null and callers degrade to
 *    deterministic offline copy. Absence of AI must be silent, not broken.
 *
 * Note: when an NVIDIA_API_KEY is present, the Pulse facade prefers the
 * NVIDIA provider (see nvidia.ts); this one remains for OpenRouter-only
 * names such as Ox Alpha, GLM 5.2 and Dots3-Note Preview that NIM does not
 * host.
 */

import type { LanguageModel } from "./guard.js";
import { createCompatModel, resolveFromAllowlist } from "./openai-compat.js";

const OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";

/**
 * The approved models, display name â†’ OpenRouter slug. Text generation only:
 * the embedding/rerank/TTS/classifier models on the account plan have no
 * role behind the `complete(prompt)` seam and are deliberately absent.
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

/** Default workhorse on this plan. */
export const DEFAULT_OPENROUTER_MODEL: AllowedOpenRouterModel = "GLM 5.2";

export interface OpenRouterOptions {
  /** API key; defaults to the OPENROUTER_API_KEY env var. */
  apiKey?: string;
  /** Allowlist key OR exact allowed slug; defaults to OPENROUTER_MODEL then DEFAULT_OPENROUTER_MODEL. */
  model?: string;
  /** Injectable fetch for tests; defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch;
  /** Per-call timeout; defaults to the shared 60s. */
  timeoutMs?: number;
}

/** Resolves a model selector (friendly name or exact allowed slug) to its slug. */
export function resolveOpenRouterModel(selector: string): string {
  return resolveFromAllowlist("OpenRouter", ALLOWED_OPENROUTER_MODELS, selector);
}

/**
 * Builds the OpenRouter-backed model, or null when no key is available.
 * Null â€” not a throwing, keyless model â€” so call sites read
 * `createOpenRouterModel() ?? undefined` and narrate()'s existing offline
 * fallback takes over unchanged.
 */
export function createOpenRouterModel(options: OpenRouterOptions = {}): LanguageModel | null {
  // Env fallback is SERVER-SIDE ONLY — a browser bundle must never carry a
  // project-wide key. Browser users configure their own key in Settings.
  const apiKey = options.apiKey ?? (typeof window === "undefined" ? readEnv("OPENROUTER_API_KEY") : undefined);
  if (!apiKey) return null;
  const selector = options.model ?? readEnv("OPENROUTER_MODEL") ?? DEFAULT_OPENROUTER_MODEL;
  return createCompatModel(
    { url: OPENROUTER_CHAT_URL, apiKeyEnvVar: "OPENROUTER_API_KEY" },
    { apiKey, modelSlug: resolveOpenRouterModel(selector), ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}), ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) },
  );
}

function readEnv(name: string): string | undefined {
  const value = typeof process !== "undefined" ? process.env?.[name] : undefined;
  return value && value.trim() !== "" ? value.trim() : undefined;
}

