/**
 * Real-user mode: the engine wired to this device's actual data.
 *
 * Everything here is the honest path the demo only imitates: an encrypted
 * vault namespace (so demo and real data can never mix), the real sibling-app
 * connectors, a first import with visible progress, incremental syncs on an
 * interval, and analysis over whatever actually arrived.
 *
 * The same-origin connectors read the sibling apps' own storage on this
 * origin — Revise, Arise, Forq, French, Habit, Rapport, Reflect. Nothing is
 * fetched from a network except Revise's own history endpoint; wearable and
 * health-platform sources need credentials and connect through the settings
 * surface later.
 */

import { Pulse } from "../pulse.js";
import type { AnyPersistenceAdapter } from "../events/store.js";
import {
  createEncryptedBlobAdapter,
  createRecordCipher,
  createVaultSalt,
  decodeSalt,
  encodeSalt,
} from "../privacy/encryption.js";
import {
  createBrowserKvDriver,
  createIdbBlobStorage,
  createIdbRecordAdapter,
  migrateToLatest,
  readMetaValue,
  writeMetaValue,
  type KvDriver,
} from "../events/idb.js";
import type { InsightHistorySnapshot } from "../history/insight-history.js";
import type { CausalLibrarySnapshot } from "../hypotheses/library.js";
import type { RecommendationValueSnapshot } from "../recommendations/value.js";
import type { FeedbackSnapshot } from "../recommendations/feedback.js";
import type { CheckpointSnapshot } from "../study/runner.js";
import type { PredictionLedgerSnapshot } from "../predictions/tracker.js";
import type { CalibrationSnapshot } from "../history/calibration.js";
import type { ForqLedgerSnapshot } from "../forq/ledger.js";
import type { InsightCollectionsSnapshot } from "../history/insight-collections.js";
import type { ExperimentResult } from "../experiments/analysis.js";
import type { ExperimentDesign } from "../experiments/design.js";
import type { ExperimentStoreAdapter } from "../pulse.js";
import type { ConsentSnapshot } from "../privacy/consent.js";
import type { AuditAdapter, AuditEntry } from "../privacy/audit.js";

/** What the experiments store persists — designs and verdicts together. */
export interface ExperimentPersistenceSnapshot {
  designs: ExperimentDesign[];
  results: ExperimentResult[];
}
import { createEncryptedAiSettingsStore, type AiSettingsStore } from "../ai/settings.js";
import type { Connector } from "../connectors/types.js";
import {
  createReviseCloudConnector,
  createAriseSameOriginConnector,
  createForqSameOriginConnector,
  createFrenchSameOriginConnector,
  createHabitSameOriginConnector,
  createRapportSameOriginConnector,
  createReflectSameOriginConnector,
} from "../connectors/index.js";

/**
 * The real vault lives under its own localStorage namespace. The demo keeps
 * its legacy keys untouched, so exploring the demo can never write synthetic
 * rows into a real person's evidence base.
 */
/** Legacy note: real mode now lives in IndexedDB under the `pulse-real-vault` database. */
export const REAL_STORAGE_KEYS = {
  events: "pulse.real.events",
  history: "pulse.real.insight-history",
  library: "pulse.real.causal-library",
  value: "pulse.real.recommendation-value",
  feedback: "pulse.real.feedback",
} as const;

interface SnapshotAdapterOf<T> {
  load(): Promise<T | null>;
  save(snapshot: T): Promise<void>;
}

export interface VaultAdapters {
  events: RecordStoreAdapterLike;
  /** Which sources are connected — without this nothing stays connected across a reload. */
  consent: SnapshotAdapterOf<ConsentSnapshot>;
  history: SnapshotAdapterOf<InsightHistorySnapshot>;
  library: SnapshotAdapterOf<CausalLibrarySnapshot>;
  value: SnapshotAdapterOf<RecommendationValueSnapshot>;
  feedback: SnapshotAdapterOf<FeedbackSnapshot>;
  /**
   * The AI mode settings, including a provider API key if the user pasted
   * one. Inside the vault, so they are encrypted with the passphrase — which
   * is the only secret the user holds and Pulse never keeps.
   */
  ai: AiSettingsStore;
  /** Longitudinal study checkpoints — must survive reloads or the study dies. */
  studyCheckpoints: SnapshotAdapterOf<CheckpointSnapshot>;
  predictions: SnapshotAdapterOf<PredictionLedgerSnapshot>;
  calibration: SnapshotAdapterOf<CalibrationSnapshot>;
  forqOutcomes: SnapshotAdapterOf<ForqLedgerSnapshot>;
  insightCollections: SnapshotAdapterOf<InsightCollectionsSnapshot>;
  experiments: ExperimentStoreAdapter;
  /**
   * The privacy audit trail. It is a separate store from the rest because it
   * must outlive the things it records: if a deletion is what the trail is
   * evidence of, the trail cannot live inside the data that was deleted.
   */
  audit: AuditAdapter;
}

/** Structural stand-in so the facade's union type is honoured without importing the full interface. */
type RecordStoreAdapterLike = AnyPersistenceAdapter & { putEvents: unknown };

/** Meta key holding the vault's KDF salt, beside the schema version. */
const VAULT_SALT_KEY = "vault-salt";

/**
 * The vault's KDF salt: minted on the first open, reused on every one after.
 *
 * Deriving the record key from a fresh salt each session made a reload
 * unreadable — records from the previous session failed authentication and the
 * store quarantined them as corrupt. The salt is not a secret; it sits in the
 * clear beside the ciphertext it belongs to. The only property that matters is
 * that it never changes.
 *
 * Two tabs opening at once can both mint one. That is survivable by design: the
 * losing tab's records stay readable through the per-record salt fallback, and
 * the next write uses whatever is in meta. A race may cost one write; it must
 * never cost a vault.
 */
async function vaultSalt(kv: KvDriver): Promise<Uint8Array> {
  const stored = await readMetaValue<string>(kv, VAULT_SALT_KEY);
  if (typeof stored === "string" && stored.length > 0) return decodeSalt(stored);
  const salt = createVaultSalt();
  await writeMetaValue(kv, VAULT_SALT_KEY, encodeSalt(salt));
  return salt;
}

/**
 * Builds the real vault's persistence stack:
 *
 *   driver (IndexedDB → localStorage → memory, strongest available)
 *     → schema migrations to latest
 *       → events as per-record AES-GCM sealed rows (key derived once)
 *         → snapshots (history/library/value/feedback) as encrypted blobs
 *
 * The driver is injectable so tests run the identical path on memory.
 */
export async function buildVaultAdapters(
  passphrase: string,
  options: { driver?: KvDriver } = {},
): Promise<VaultAdapters> {
  const kv = options.driver ?? createBrowserKvDriver("pulse-real-vault");
  await migrateToLatest(kv);
  const cipher = await createRecordCipher(passphrase, await vaultSalt(kv));
  const codec = {
    encode: (value: unknown) => cipher.encrypt(value),
    decode: <T>(payload: string) => cipher.decrypt<T>(payload),
  };
  const snapshotAdapter = <T>(storeName: string): SnapshotAdapterOf<T> =>
    createEncryptedBlobAdapter(createIdbBlobStorage(kv, storeName), passphrase);
  // The audit trail is written through the same encrypted blob store, under
  // its own key so it survives a source deletion.
  const auditSnapshot = snapshotAdapter<AuditEntry[]>("audit-trail");
  const auditAdapter: AuditAdapter = {
    load: () => auditSnapshot.load(),
    replaceAll: (entries) => auditSnapshot.save([...entries]),
  };
  return {
    events: createIdbRecordAdapter(kv, { cipher: codec }) as unknown as RecordStoreAdapterLike,
    history: snapshotAdapter<InsightHistorySnapshot>("history"),
    library: snapshotAdapter<CausalLibrarySnapshot>("library"),
    value: snapshotAdapter<RecommendationValueSnapshot>("value"),
    feedback: snapshotAdapter<FeedbackSnapshot>("feedback"),
    consent: snapshotAdapter<ConsentSnapshot>("consent"),
    studyCheckpoints: snapshotAdapter<CheckpointSnapshot>("study-checkpoints"),
    predictions: snapshotAdapter<PredictionLedgerSnapshot>("predictions"),
    calibration: snapshotAdapter<CalibrationSnapshot>("calibration"),
    forqOutcomes: snapshotAdapter<ForqLedgerSnapshot>("forq-outcomes"),
    insightCollections: snapshotAdapter<InsightCollectionsSnapshot>("insight-collections"),
    experiments: snapshotAdapter<ExperimentPersistenceSnapshot>("experiments"),
    audit: auditAdapter,
    ai: createEncryptedAiSettingsStore(createIdbBlobStorage(kv, "ai-settings"), passphrase),
  };
}

/** A source offered at first-run, with how to build its real connector. */
export interface RealSource {
  id: string;
  label: string;
  /** What it is, in one line for the picker. */
  description: string;
  /** Sensitive sources stay unchecked until explicitly asked for. */
  sensitive?: boolean;
  build: () => Connector;
}

/** The sources a real installation can connect right now, no credentials needed. */
export function availableSources(): RealSource[] {
  return [
    {
      id: "revise",
      label: "Revise",
      description: "Study sessions, accuracy and confidence from Revise.",
      build: () => createReviseCloudConnector(),
    },
    {
      id: "arise",
      label: "Arise",
      description: "Training sessions and readiness from Arise.",
      build: () => createAriseSameOriginConnector(),
    },
    {
      id: "forq",
      label: "Forq",
      description: "Meals and day plans from Forq.",
      build: () => createForqSameOriginConnector(),
    },
    {
      id: "le-studio-french",
      label: "Le Studio French",
      description: "Speaking practice and reviews from Le Studio.",
      build: () => createFrenchSameOriginConnector(),
    },
    {
      id: "habit",
      label: "Habit",
      description: "Daily check-ins from Habit.",
      build: () => createHabitSameOriginConnector(),
    },
    {
      id: "rapport",
      label: "Rapport",
      description: "Drills and challenges from Rapport.",
      build: () => createRapportSameOriginConnector(),
    },
    {
      id: "reflect",
      label: "Reflect",
      description: "Journal entries — mood, energy, stress. Free text never leaves this device.",
      sensitive: true,
      build: () => createReflectSameOriginConnector(),
    },
  ];
}

/** Builds the real engine against the vault's encrypted adapters. */
export async function createRealPulse(
  passphrase: string,
  options: { driver?: KvDriver } = {},
): Promise<Pulse> {
  const adapters = await buildVaultAdapters(passphrase, options);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const pulse = new Pulse({
    timezone,
    adapter: adapters.events,
    historyAdapter: adapters.history,
    libraryAdapter: adapters.library,
    recommendationAdapter: adapters.value,
    feedbackAdapter: adapters.feedback,
    consentAdapter: adapters.consent,
    studyAdapter: adapters.studyCheckpoints,
    predictionAdapter: adapters.predictions,
    calibrationAdapter: adapters.calibration,
    forqAdapter: adapters.forqOutcomes,
    collectionsAdapter: adapters.insightCollections,
    experimentsAdapter: adapters.experiments,
    auditAdapter: adapters.audit,
    // AI mode is the user's explicit Settings choice (OFFLINE / BYOK / LOCAL);
    // nothing auto-configures from project secrets in a browser build.
  });
  // Every source this build knows how to read is registered up front.
  // Registration is not consent: nothing is fetched until a grant exists, and
  // the grants are what `load()` restores below. Registering only the sources
  // picked at first run is what used to break returning users — their
  // connected apps had no connector to sync through, so collection stopped
  // silently, and a source skipped at first run could never be added later.
  for (const source of availableSources()) {
    try {
      pulse.registerConnector(source.build());
    } catch {
      // A source whose constructor cannot run in this environment simply is
      // not offered; one bad connector must not stop the app from opening.
    }
  }

  await pulse.load();

  // Apply the user's OFFLINE / BYOK / LOCAL choice before anything renders.
  // Apply the user's OFFLINE / BYOK / LOCAL choice before anything renders. The
  // settings live inside the vault, so they are encrypted with the passphrase.
  await pulse.applyAiSettings();

  return pulse;
}

/** How far back the first import reaches. One year is enough to find seasons; more is noise. */
const DEFAULT_IMPORT_DAYS = 365;

function startDateFor(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

export interface ImportProgress {
  id: string;
  state: "connecting" | "done" | "failed";
  detail?: string;
}

/**
 * Connects and backfills the chosen sources, reporting per-source progress.
 * A failing source is recorded and skipped — one broken app must not stop
 * the others, and the failure is stated rather than swallowed.
 */
export async function importSources(
  pulse: Pulse,
  ids: readonly string[],
  options: { days?: number; timezone?: string; onProgress?: (progress: ImportProgress) => void } = {},
): Promise<{ connected: string[]; failed: { id: string; error: string }[] }> {
  const catalog = new Map(availableSources().map((source) => [source.id, source]));
  const start = startDateFor(options.days ?? DEFAULT_IMPORT_DAYS);
  const connected: string[] = [];
  const failed: { id: string; error: string }[] = [];

  for (const id of ids) {
    const source = catalog.get(id);
    if (!source) {
      failed.push({ id, error: "Unknown source" });
      continue;
    }
    options.onProgress?.({ id, state: "connecting" });
    try {
      // Registration is idempotent; `createRealPulse` has usually done it
      // already, but `importSources` is also called with an engine built
      // elsewhere (tests, the gate's injected engine).
      pulse.registerConnector(source.build());
      pulse.connect(id);
      await pulse.backfill(id, start);
      connected.push(id);
      options.onProgress?.({ id, state: "done" });
    } catch (error) {
      failed.push({ id, error: error instanceof Error ? error.message : String(error) });
      options.onProgress?.({ id, state: "failed", detail: failed[failed.length - 1]!.error });
    }
  }
  return { connected, failed };
}

export interface SyncOutcome {
  synced: string[];
  failed: { id: string; error: string }[];
}

/** Incremental sync across everything already connected. Errors are per-source. */
export async function syncAll(pulse: Pulse): Promise<SyncOutcome> {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const synced: string[] = [];
  const failed: { id: string; error: string }[] = [];
  for (const connector of pulse.listConnectors()) {
    if (!pulse.consent.isGranted(connector.id)) continue;
    try {
      await pulse.sync(connector.id, { timezone });
      synced.push(connector.id);
    } catch (error) {
      failed.push({ id: connector.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { synced, failed };
}

/**
 * Continuous sync + incremental analysis. The first tick runs immediately
 * (startup should refresh even if the interval has not elapsed), later ticks
 * fire on the interval and whenever the tab becomes visible again. Returns a
 * stop function — the caller owns the lifecycle.
 */
export function startAutoSync(pulse: Pulse, options: { intervalMs?: number } = {}): () => void {
  const intervalMs = options.intervalMs ?? 5 * 60_000;

  let running = false;
  const tick = async (): Promise<void> => {
    if (running) return;
    running = true;
    try {
      await syncAll(pulse);
      // Incremental analysis. `pulse.discover()` records the event/version
      // boundary it analysed and reuses only candidate evaluations whose
      // inputs a fingerprint proves unchanged; family correction, finding
      // composition and the rejection trail run fresh every time. A tiny sync
      // that adds a day's events re-runs the statistics for the candidates
      // those events touch and reuses the rest, while the output stays
      // byte-identical to a full re-scan — the property
      // tests/incremental-equivalence.test.ts pins down.
      //
      // Every tick scans, even with nothing new: an unchanged scan reuses
      // every candidate evaluation and costs almost nothing, and skipping it
      // here would mean a consent or quality change with no event behind it
      // never reaches the findings the UI is showing.
      pulse.discover();
      // And the pre-registered study observes: on calendar days with a due
      // checkpoint this freezes an as-of observation; otherwise it is a
      // cheap no-op.
      await pulse.study.runDay(pulse);
    } finally {
      running = false;
    }
  };

  void tick();
  const timer = setInterval(() => void tick(), intervalMs);
  const onVisible = (): void => {
    if (document.visibilityState === "visible") void tick();
  };
  document.addEventListener("visibilitychange", onVisible);

  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onVisible);
  };
}



