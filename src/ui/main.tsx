/**
 * Browser entry point — two boot modes behind one gate.
 *
 * REAL: create/unlock this device's encrypted vault, connect sibling apps,
 * import history, sync continuously and analyse real data. The passphrase
 * unlocks AES-GCM adapters for every persisted store; nothing readable ever
 * touches localStorage.
 *
 * DEMO (`?mode=demo`, or one click from the gate): boots the synthetic
 * benchmark user so the app is explorable with no accounts, no network and
 * no real personal data. The demo keeps its own storage namespace and its
 * fixed demo passphrase; a real vault can never be polluted by it.
 *
 * The order below is deliberate: the fallback that ships in index.html must
 * be on screen before heavy work takes the main thread, and any failure must
 * reach the page rather than only the console. See `boot.ts`.
 */

// The stylesheet has to be imported by a module Vite actually walks, or it
// is never bundled and never reaches the page. index.html carries no <link>,
// and nothing else imported it, so styles.css (and the two files it
// @imports) shipped as dead code and the app rendered unstyled.
import "./styles.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { afterPaint, renderBootFailure } from "./boot.js";
import { PulseGate } from "./VaultGate.js";
import { resolveBootMode, vaultExists } from "./vault.js";
import { startAutoSync } from "./realMode.js";
import { createEncryptedAiSettingsStore } from "../ai/settings.js";
import type { Pulse } from "../pulse.js";
import { addDays, localDayEnd } from "../events/time.js";
import {
  createEncryptedAdapter,
  createEncryptedBlobAdapter,
  createLocalStorageBlobStorage,
} from "../privacy/encryption.js";
import type { InsightHistorySnapshot } from "../history/insight-history.js";
import type { CausalLibrarySnapshot } from "../hypotheses/library.js";
import type { RecommendationValueSnapshot } from "../recommendations/value.js";
import type { FeedbackSnapshot } from "../recommendations/feedback.js";

function rootElement(): Element {
  const container = document.getElementById("root");
  if (!container) throw new Error("Missing #root element");
  return container;
}

let renderedRoot: ReturnType<typeof createRoot> | null = null;

/** Renders the analysis UI once; later calls (StrictMode replays) reuse the root. */
function renderRealApp(container: Element, pulse: Pulse): void {
  // Continuous sync + incremental analysis belong to the real mode's
  // lifecycle; stopping is moot because the page owns us.
  startAutoSync(pulse);
  renderedRoot ??= createRoot(container);
  renderedRoot.render(
    <StrictMode>
      <ErrorBoundary label="Pulse">
        <App pulse={pulse} mode="real" />
      </ErrorBoundary>
    </StrictMode>,
  );
}

async function boot(): Promise<void> {
  const container = rootElement();
  await afterPaint();

  const mode = resolveBootMode(new URLSearchParams(globalThis.location?.search ?? ""), vaultExists());

  if (mode === "demo") {
    await bootDemoInto(container);
    return;
  }

  renderedRoot ??= createRoot(container);
  renderedRoot.render(
    <StrictMode>
      <PulseGate
        initialMode={mode}
        onDemo={() => {
          void bootDemoInto(container);
        }}
        onReal={(pulse) => renderRealApp(container, pulse)}
      />
    </StrictMode>,
  );
}

/**
 * The synthetic benchmark user: identical wiring to real mode except which
 * reader each connector is given. Kept byte-for-byte behaviourally stable —
 * it is the demo contract, not scaffolding to refactor in passing.
 */
async function bootDemoInto(container: Element): Promise<void> {
  const { createSyntheticPulse } = await import("../synthetic/harness.js");

  const eventsAdapter = createEncryptedAdapter(
    createLocalStorageBlobStorage("pulse.events"),
    "pulse-demo-synthetic-only",
  );
  const historyAdapter = createEncryptedBlobAdapter<InsightHistorySnapshot>(
    createLocalStorageBlobStorage("pulse.insight-history"),
    "pulse-demo-synthetic-only",
  );
  const libraryAdapter = createEncryptedBlobAdapter<CausalLibrarySnapshot>(
    createLocalStorageBlobStorage("pulse.causal-library"),
    "pulse-demo-synthetic-only",
  );
  const recommendationAdapter = createEncryptedBlobAdapter<RecommendationValueSnapshot>(
    createLocalStorageBlobStorage("pulse.recommendation-value"),
    "pulse-demo-synthetic-only",
  );
  const feedbackAdapter = createEncryptedBlobAdapter<FeedbackSnapshot>(
    createLocalStorageBlobStorage("pulse.feedback"),
    "pulse-demo-synthetic-only",
  );
  // The demo keeps its own AI settings, under its own name. The real vault's
  // settings live inside the real vault now, so the demo can neither read
  // them nor overwrite them.
  const aiSettingsStore = createEncryptedAiSettingsStore(
    createLocalStorageBlobStorage("pulse.demo.ai.settings"),
    "pulse-demo-synthetic-only",
  );
  const { pulse, user } = await createSyntheticPulse({
    days: 180,
    adapter: eventsAdapter,
    historyAdapter,
    libraryAdapter,
    recommendationAdapter,
    feedbackAdapter,
    includeHabit: true,
    habitAccuracyBoost: 0.16,
    aiSettingsStore,
  });

  await pulse.load();
  await pulse.applyAiSettings();

  const timezone = user.timezone;
  const throughDay = (dayIndex: number): string =>
    new Date(localDayEnd(addDays(user.startDate, dayIndex), timezone)).toISOString();
  pulse.discover({ through: throughDay(59) });
  pulse.discover({ through: throughDay(119) });
  pulse.discover();

  for (const finding of pulse.findings().slice(0, 3)) {
    pulse.promoteFindingToLibrary(finding);
  }

  seedDemoClaims(pulse);

  renderedRoot ??= createRoot(container);
  renderedRoot.render(
    <StrictMode>
      <ErrorBoundary label="Pulse">
        <App pulse={pulse} mode="demo" />
      </ErrorBoundary>
    </StrictMode>,
  );
}

void boot().catch((error: unknown) => {
  console.error("Pulse failed to start", error);
  const container = document.getElementById("root");
  if (container) renderBootFailure(container, error);
});

/**
 * Demo-only authored beliefs, seeded against the benchmark user's findings.
 *
 * They show two honest states the derived graph cannot: a belief that
 * overreaches its evidence (causal wording backed only by a correlation) and a
 * belief with no evidence at all. Both are authored rather than computed, and
 * the UI labels them as such.
 */
function seedDemoClaims(pulse: Pulse): void {
  const findings = pulse.findings();
  const training = findings.find(
    (finding) => finding.tags.includes("exposure-window") && finding.sources.includes("arise"),
  );

  if (training) {
    pulse.recordClaim({
      statement: "Training sharpens my study accuracy.",
      supportBy: [training.id],
      tags: ["authored"],
    });
    // The same belief stated causally: the engine must refuse to endorse it,
    // because a correlation is not an experiment.
    pulse.recordClaim({
      statement: "Training leads to more accurate study sessions.",
      supportBy: [training.id],
      tags: ["authored"],
    });
  }
  pulse.recordClaim({
    statement: "I retain vocabulary better at weekends.",
    tags: ["authored"],
  });
}
