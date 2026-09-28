/**
 * AI mode settings: OFFLINE · BYOK · LOCAL.
 *
 * The deterministic engine is the product; AI is an opt-in phrasing layer on
 * top. This module owns the user's choice and the key, if any:
 *
 *  - offline  : null model. Everything deterministic. The default.
 *  - byok     : the user's OWN key for NVIDIA or OpenRouter, entered in
 *               Settings, encrypted at rest with a device key that never
 *               leaves storage. Requests carry minimal approved facts to the
 *               endpoint the user chose — nothing else, nowhere else.
 *  - local    : an Ollama-compatible server on the user's machine. Nothing
 *               leaves the device at all.
 *
 * A project-wide provider key must never reach a browser bundle. Provider
 * env fallbacks are therefore server/test-side only (see nvidia.ts /
 * openrouter.ts); browsers get keys exclusively through this module's BYOK
 * path, entered at runtime.
 */

import type { LanguageModel } from "./guard.js";
import { createClassifierClient, type ClassifierClient, type ClassifierTelemetry } from "../ask/classifier.js";
import { encryptJson, decryptJson } from "../privacy/encryption.js";
import { createNVIDIAModel } from "./nvidia.js";
import { createOpenRouterModel } from "./openrouter.js";
import { createOllamaModel } from "./ollama.js";

export const AI_SETTINGS_KEY = "pulse.ai.settings";
const AI_DEVICE_KEY = "pulse.ai.devicekey";

export type AiMode = "offline" | "byok" | "local";
export type ByokProvider = "nvidia" | "openrouter";

export interface AiSettings {
  mode: AiMode;
  /** BYOK only. */
  provider?: ByokProvider;
  /** Allowlist name (hosted) or model tag (local). Absent = provider default. */
  model?: string;
  /** BYOK only. Stored encrypted; never logged, never bundled. */
  apiKey?: string;
  /** LOCAL only: Ollama base URL, defaults to localhost:11434. */
  baseUrl?: string;
  /**
   * classifier.dev semantic fallback for Ask Pulse question routing. OFF by
   * default and separate from `mode` on purpose.
   *
   * Turning this on is the only thing that sends a question to a third party.
   * `mode` governs narration; this governs ROUTING, so a user can be in
   * `offline` mode and still have this off, or have narration BYOK while this
   * stays off. It needs its own switch because it is the one egress that is not
   * an AI narration provider.
   */
  classifierFallback?: {
    enabled: boolean;
    /** Endpoint the user consents to. No key is ever bundled. */
    url?: string;
    /** Optional bearer token for the endpoint, stored encrypted like `apiKey`. */
    token?: string;
  };
}

const DEFAULT_SETTINGS: AiSettings = { mode: "offline" };

/** Minimal KV surface so tests (and embedded apps) can redirect storage. */
export interface SimpleStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function storages(store?: SimpleStorage): { settings: SimpleStorage | undefined; deviceKey: SimpleStorage | undefined } {
  // Explicit store wins (tests / embedded); otherwise the browser's own
  // localStorage, which exists exactly where this feature runs.
  const fallback = (): SimpleStorage | undefined => {
    const ls = (globalThis as { localStorage?: SimpleStorage }).localStorage;
    return ls && typeof ls.getItem === "function" ? ls : undefined;
  };
  return { settings: store ?? fallback(), deviceKey: store ?? fallback() };
}

function getDeviceKey(store?: SimpleStorage): string {
  let key = store?.getItem(AI_DEVICE_KEY) ?? globalThis.localStorage?.getItem(AI_DEVICE_KEY) ?? null;
  if (!key) {
    const bytes = new Uint8Array(32);
    globalThis.crypto.getRandomValues(bytes);
    key = btoa(String.fromCharCode(...bytes));
    if (store) store.setItem(AI_DEVICE_KEY, key);
    else globalThis.localStorage?.setItem(AI_DEVICE_KEY, key);
  }
  return key;
}

// --- load / save ----------------------------------------------------------------

export async function saveAiSettings(settings: AiSettings, store?: SimpleStorage): Promise<void> {
  if (settings.mode === "byok" && !settings.apiKey) {
    throw new Error("BYOK needs a provider key — paste your own key in Settings.");
  }
  if (settings.mode === "byok" && !settings.provider) {
    throw new Error("BYOK needs a provider (NVIDIA or OpenRouter).");
  }
  // encryptJson derives per call — correct here: settings are written rarely,
  // and a self-contained blob (salt embedded) can always be decrypted later.
  const targets = storages(store);
  const blob = await encryptJson(settings, getDeviceKey(targets.deviceKey));
  targets.settings?.setItem(AI_SETTINGS_KEY, JSON.stringify(blob));
}

/** Loads settings, or the offline default when none are saved / the blob fails authentication. */
export async function loadAiSettings(store?: SimpleStorage): Promise<AiSettings> {
  const targets = storages(store);
  const raw = targets.settings?.getItem(AI_SETTINGS_KEY) ?? null;
  if (!raw) return { ...DEFAULT_SETTINGS };
  try {
    return {
      ...DEFAULT_SETTINGS,
      ...(await decryptJson<AiSettings>(JSON.parse(raw), getDeviceKey(targets.deviceKey))),
    };
  } catch {
    // Wrong device key (storage moved between profiles) or tampering:
    // degrade to offline rather than guess.
    return { ...DEFAULT_SETTINGS };
  }
}

// --- resolution -----------------------------------------------------------------

/**
 * Turns settings into a live LanguageModel, or null for OFFLINE. Hosted
 * providers receive the key EXPLICITLY here — the only path a browser key
 * may take. `fetchImpl` exists so tests can observe requests without a network.
 */
export function resolveAiModel(
  settings: AiSettings,
  deps: { fetchImpl?: typeof fetch } = {},
): LanguageModel | null {
  switch (settings.mode) {
    case "offline":
      return null;
    case "local":
      return createOllamaModel({
        ...(settings.baseUrl !== undefined ? { baseUrl: settings.baseUrl } : {}),
        ...(settings.model !== undefined ? { model: settings.model } : {}),
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      });
    case "byok": {
      if (!settings.apiKey || !settings.provider) return null;
      if (settings.provider === "nvidia") {
        return createNVIDIAModel({
          apiKey: settings.apiKey,
          ...(settings.model !== undefined ? { model: settings.model } : {}),
          ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
        });
      }
      return createOpenRouterModel({
        apiKey: settings.apiKey,
        ...(settings.model !== undefined ? { model: settings.model } : {}),
        ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
      });
    }
  }
}

/**
 * Turns the classifier consent into a live client, or null.
 *
 * Null is returned unless the user has explicitly enabled it AND supplied an
 * endpoint, so a missing or half-finished setting degrades to the deterministic
 * parser rather than attempting a call. Nothing here reads an env var: a
 * project-wide endpoint must never be baked into a browser bundle.
 */
export function resolveClassifierClient(
  settings: AiSettings,
  deps: { fetchImpl?: typeof fetch; onTelemetry?: (event: ClassifierTelemetry) => void } = {},
): ClassifierClient | null {
  const consent = settings.classifierFallback;
  if (!consent?.enabled || !consent.url?.trim()) return null;
  return createClassifierClient({
    url: consent.url,
    fetchImpl: deps.fetchImpl,
    onTelemetry: deps.onTelemetry,
  });
}

/** Structural slice of Pulse the AI layer needs — keeps this module decoupled. */
export interface PulseLike {
  setAiModel(model: LanguageModel | null): void;
  setClassifier(client: ClassifierClient | null): void;
}

/**
 * Boot-time helper: applies whatever the user configured onto a fresh Pulse.
 * With no saved settings (or mode=offline) this is a no-op that leaves the
 * engine fully deterministic.
 */
export async function applySavedAi(pulse: PulseLike, store?: SimpleStorage): Promise<void> {
  const settings = await loadAiSettings(store);
  pulse.setAiModel(resolveAiModel(settings));
  // Consent is re-read on every boot, and defaults to off, so revoking it by
  // clearing the setting takes effect on the next load with no further wiring.
  pulse.setClassifier(resolveClassifierClient(settings));
}
