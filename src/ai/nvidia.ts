/**
 * NVIDIA NIM-backed LanguageModel (https://build.nvidia.com).
 *
 * OpenAI-compatible chat completions over integrate.api.nvidia.com. The
 * allowlist below mirrors the account's live catalogue â€” every slug here was
 * verified against GET /v1/models with a working key, so a name can never
 * route to a model the account cannot serve.
 *
 * Names from the approved plan that NVIDIA does not host (Ox Alpha, Dots3,
 * LFM, North Mini Code, GLM 5.2, Inkling Small, Laguna S) are deliberately
 * absent: resolving them throws rather than silently substituting a cousin
 * model, because an unannounced substitution would corrupt exactly the kind
 * of comparisons the evidence engine exists to make.
 *
 * Embedding/rerank/translation/safety-classifier models are excluded from
 * this seam by design: `complete(prompt)` is prose generation only.
 */

import type { LanguageModel } from "./guard.js";
import { createCompatModel, resolveFromAllowlist } from "./openai-compat.js";

const NVIDIA_CHAT_URL = "https://integrate.api.nvidia.com/v1/chat/completions";

/** The approved chat models on the NVIDIA plan, display name â†’ NIM slug. */
export const ALLOWED_NVIDIA_MODELS = {
  "Gemma 4 31B": "google/gemma-4-31b-it",
  "Gemma 4 26B A4B": "google/diffusiongemma-26b-a4b-it",
  "Nemotron 3 Ultra": "nvidia/nemotron-3-ultra-550b-a55b",
  "Nemotron 3 Super": "nvidia/nemotron-3-super-120b-a12b",
  "Nemotron 3 Nano": "nvidia/nemotron-3-nano-30b-a3b",
  "Nemotron 3 Nano Omni": "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
  "Nemotron 3.5 Lightning": "nvidia/nemotron-3.5-lightning-30b-a3b",
  "Nemotron Nano 9B V2": "nvidia/nvidia-nemotron-nano-9b-v2",
  "Nemotron Nano 12B VL": "nvidia/nemotron-nano-12b-v2-vl",
  Inkling: "thinkingmachines/inkling",
  "Laguna XS 2.1": "poolside/laguna-xs-2.1",
} as const;

export type AllowedNVIDIAModel = keyof typeof ALLOWED_NVIDIA_MODELS;

/**
 * Default workhorse: Nemotron 3 Ultra â€” fastest live responder on this plan
 * (seconds, versus Gemma 4 31B exceeding 60s under load). Caveat, verified
 * live: the Nemotron line is reasoning-style and may prepend visible
 * deliberation to content. The numeric guard still governs every number;
 * callers wanting cleaner prose can pin NVIDIA_MODEL=Gemma 4 31B or
 * Nemotron 3 Super and accept their latency profiles.
 */
export const DEFAULT_NVIDIA_MODEL: AllowedNVIDIAModel = "Nemotron 3 Ultra";

export interface NVIDIAOptions {
  /** API key; defaults to the NVIDIA_API_KEY env var. */
  apiKey?: string;
  /** Allowlist key OR exact allowed slug; defaults to NVIDIA_MODEL then DEFAULT_NVIDIA_MODEL. */
  model?: string;
  /** Injectable fetch for tests; defaults to globalThis.fetch. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function resolveNVIDIAModel(selector: string): string {
  return resolveFromAllowlist("NVIDIA", ALLOWED_NVIDIA_MODELS, selector);
}

/**
 * Builds the NVIDIA-backed model, or null when no key is available so
 * callers keep their deterministic offline behaviour unchanged.
 */
export function createNVIDIAModel(options: NVIDIAOptions = {}): LanguageModel | null {
  // Env fallback is SERVER-SIDE ONLY. In a browser build there are no
  // project secrets: keys enter exclusively through the BYOK settings UI.
  const apiKey = options.apiKey ?? (typeof window === "undefined" ? readEnv("NVIDIA_API_KEY") : undefined);
  if (!apiKey) return null;
  const selector = options.model ?? readEnv("NVIDIA_MODEL") ?? DEFAULT_NVIDIA_MODEL;
  return createCompatModel(
    { url: NVIDIA_CHAT_URL, apiKeyEnvVar: "NVIDIA_API_KEY" },
    { apiKey, modelSlug: resolveNVIDIAModel(selector), ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}), ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}) },
  );
}

function readEnv(name: string): string | undefined {
  const value = typeof process !== "undefined" ? process.env?.[name] : undefined;
  return value && value.trim() !== "" ? value.trim() : undefined;
}

