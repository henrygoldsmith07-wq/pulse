/**
 * The AI settings section — OFFLINE / BYOK / LOCAL, in that order of
 * prominence, because the deterministic engine is the product and AI is an
 * opt-in layer on top.
 *
 * BYOK keys are entered at runtime and encrypted at rest with a device key.
 * They are never bundled into a build, never sent anywhere except the
 * endpoint the user chose, and only ever carry minimal approved facts (see
 * guard.ts). LOCAL sends those same facts to the user's own Ollama server,
 * so nothing leaves the device at all.
 */

import { useEffect, useState } from "react";
import type { Pulse } from "../pulse.js";
import {
  resolveAiModel,
  resolveClassifierClient,
  type AiMode,
  type AiSettings,
  type ByokProvider,
} from "../ai/settings.js";
import { ALLOWED_NVIDIA_MODELS } from "../ai/nvidia.js";
import { ALLOWED_OPENROUTER_MODELS } from "../ai/openrouter.js";

const NVIDIA_NAMES = Object.keys(ALLOWED_NVIDIA_MODELS);
const OPENROUTER_NAMES = Object.keys(ALLOWED_OPENROUTER_MODELS);

export function AiSettingsSection({ pulse }: { pulse: Pulse }): React.JSX.Element {
  const [mode, setMode] = useState<AiMode>("offline");
  const [provider, setProvider] = useState<ByokProvider>("nvidia");
  const [model, setModel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadedKey, setLoadedKey] = useState("");
  const [classifierEnabled, setClassifierEnabled] = useState(false);
  const [classifierUrl, setClassifierUrl] = useState("");
  // Two separate states, mirroring `loadedKey`/`apiKey` above. Using one state
  // for both meant the "•••••••• (stored)" placeholder was itself truthy in
  // submit(), so saving an untouched token form wrote that placeholder string
  // into the encrypted record and destroyed the real token. The display value
  // never belongs in the value that gets saved.
  const [classifierToken, setClassifierToken] = useState("");
  const [loadedClassifierToken, setLoadedClassifierToken] = useState("");

  useEffect(() => {
    void pulse.aiSettings().then((saved: AiSettings) => {
      setMode(saved.mode);
      if (saved.provider) setProvider(saved.provider);
      if (saved.model) setModel(saved.model);
      if (saved.baseUrl) setBaseUrl(saved.baseUrl);
      if (saved.apiKey) setLoadedKey("•••••••• (stored)");
      if (saved.classifierFallback?.enabled) setClassifierEnabled(true);
      if (saved.classifierFallback?.url) setClassifierUrl(saved.classifierFallback.url);
      if (saved.classifierFallback?.token) setLoadedClassifierToken("•••••••• (stored)");
    });
  }, [pulse]);

  async function submit(): Promise<void> {
    setError(null);
    try {
      const settings: AiSettings =
        mode === "byok"
          ? { mode, provider, model: model || undefined, apiKey: apiKey || undefined }
          : mode === "local"
            ? { mode, model: model || undefined, baseUrl: baseUrl || undefined }
            : { mode };
      // Keep an already-stored key when the field was left on the placeholder.
      if (mode === "byok" && !apiKey && loadedKey) {
        const existing = await pulse.aiSettings();
        settings.apiKey = existing.apiKey;
        if (!settings.model && existing.model) settings.model = existing.model;
      }
      // Carried across deliberately: `settings` above is rebuilt from the mode
      // fields only, so without this every save would silently revoke a
      // classifier consent the user had already given.
      const previous = await pulse.aiSettings();
      if (previous.classifierFallback) settings.classifierFallback = previous.classifierFallback;
      if (classifierEnabled) {
        // An empty input means "keep whatever is already stored", exactly as
        // the BYOK key does above. The placeholder is NOT a value.
        const token = classifierToken.trim() || previous.classifierFallback?.token;
        settings.classifierFallback = {
          enabled: true,
          url: classifierUrl.trim() || previous.classifierFallback?.url,
          ...(token ? { token } : {}),
        };
      } else {
        delete settings.classifierFallback;
      }
      if (settings.classifierFallback?.enabled && !settings.classifierFallback.url) {
        throw new Error("The question classifier needs an endpoint before it can be enabled.");
      }
      await pulse.saveAiSettings(settings);
      pulse.setAiModel(resolveAiModel(settings));
      // Saving re-installs (or removes) the Ask classifier from the same record.
      pulse.setClassifier(resolveClassifierClient(settings));
      setStatus(statusLine(settings.mode));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <section className="settings__section ai-settings" aria-labelledby="settings-ai-heading">
      <h2 id="settings-ai-heading">AI narratives</h2>
      <p className="muted">
        The evidence engine is deterministic and needs no AI. If you enable it, AI only rephrases what the engine
        already computed — it can never add or change a number, and every failure falls back to plain deterministic
        text.
      </p>

      <fieldset className="ai-settings__modes">
        <legend>Mode</legend>
        <label className="ai-settings__mode">
          <input type="radio" name="ai-mode" checked={mode === "offline"} onChange={() => setMode("offline")} />
          <span>
            <strong>Offline</strong> — no AI. Everything stays deterministic and on this device.
          </span>
        </label>
        <label className="ai-settings__mode">
          <input type="radio" name="ai-mode" checked={mode === "local"} onChange={() => setMode("local")} />
          <span>
            <strong>Local model</strong> — your own Ollama server. Minimal fact payloads stay on this machine.
          </span>
        </label>
        <label className="ai-settings__mode">
          <input type="radio" name="ai-mode" checked={mode === "byok"} onChange={() => setMode("byok")} />
          <span>
            <strong>Bring your own key</strong> — your key, stored inside your vault, encrypted with the passphrase that
            unlocks it. Requests send minimal approved facts to the provider you choose; raw events and free text never
            leave.
          </span>
        </label>
      </fieldset>

      {mode === "byok" ? (
        <div className="ai-settings__byok">
          <label htmlFor="ai-provider">Provider</label>
          <select
            id="ai-provider"
            value={provider}
            onChange={(event) => setProvider(event.target.value as ByokProvider)}
          >
            <option value="nvidia">NVIDIA NIM</option>
            <option value="openrouter">OpenRouter</option>
          </select>
          <label htmlFor="ai-model">Model</label>
          <select id="ai-model" value={model} onChange={(event) => setModel(event.target.value)}>
            <option value="">Provider default</option>
            {(provider === "nvidia" ? NVIDIA_NAMES : OPENROUTER_NAMES).map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
          <label htmlFor="ai-key">{loadedKey ? "Replace stored key" : "Your API key"}</label>
          <input
            id="ai-key"
            type="password"
            autoComplete="off"
            placeholder={loadedKey || "Paste your own key"}
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
          />
        </div>
      ) : null}

      {mode === "local" ? (
        <div className="ai-settings__local">
          <label htmlFor="ai-base-url">Ollama base URL</label>
          <input
            id="ai-base-url"
            type="url"
            placeholder="http://localhost:11434"
            value={baseUrl}
            onChange={(event) => setBaseUrl(event.target.value)}
          />
          <label htmlFor="ai-local-model">Model tag</label>
          <input
            id="ai-local-model"
            type="text"
            placeholder="llama3.1:8b"
            value={model}
            onChange={(event) => setModel(event.target.value)}
          />
        </div>
      ) : null}

      {/*
        A SEPARATE switch from the mode radios above, and deliberately so.
        Those govern narration; this governs question ROUTING. It is the only
        part of Pulse that sends something you typed to a third party, so it
        gets its own explicit consent, its own endpoint, and its own off state
        that is independent of whether narration is offline, local or BYOK.
      */}
      <fieldset className="ai-settings__classifier">
        <legend>Question routing (sends text off this device)</legend>
        <label className="ai-settings__mode">
          <input
            type="checkbox"
            checked={classifierEnabled}
            onChange={(event) => setClassifierEnabled(event.target.checked)}
          />
          <span>
            <strong>Semantic question fallback</strong> — when Pulse cannot parse a question with its own rules, it
            sends the question text (truncated, and nothing else — no events, no metrics, no notes) to the endpoint
            below to pick one of the question types Pulse already knows how to answer. Off by default. The answer
            itself is still computed on this device from your own data.
          </span>
        </label>
        {classifierEnabled ? (
          <div className="ai-settings__byok">
            <label htmlFor="classifier-url">Classifier endpoint</label>
            <input
              id="classifier-url"
              type="url"
              placeholder="https://your-classifier.example/v1/intents"
              value={classifierUrl}
              onChange={(event) => setClassifierUrl(event.target.value)}
            />
            <label htmlFor="classifier-token">{loadedClassifierToken ? "Replace stored token" : "Token (optional)"}</label>
            <input
              id="classifier-token"
              type="password"
              autoComplete="off"
              placeholder={loadedClassifierToken || "Only if your endpoint needs one"}
              value={classifierToken}
              onChange={(event) => setClassifierToken(event.target.value)}
            />
          </div>
        ) : null}
      </fieldset>

      {error ? (
        <p className="gate__error" role="alert">
          {error}
        </p>
      ) : null}

      <button type="button" className="ai-settings__save" onClick={() => void submit()}>
        Save AI setting
      </button>
      {status ? (
        <p className="ai-settings__status" role="status">
          {status}
        </p>
      ) : null}
    </section>
  );
}

function statusLine(mode: AiMode): string {
  switch (mode) {
    case "offline":
      return "AI is off. Every narrative is deterministic engine output.";
    case "local":
      return "Local model active. Fact payloads stay on this machine.";
    case "byok":
      return "BYOK active. Only minimal approved facts are sent to your chosen provider.";
  }
}
