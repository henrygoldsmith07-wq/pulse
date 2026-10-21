/**
 * The experiment layer's own state and its one write path to storage.
 *
 * The facade used to hold six maps for this domain inline — designs, results,
 * pre-registration locks, version ledgers, deviations and the store handle —
 * and restore them itself. That made `Pulse.load()` the place where a second,
 * duplicated restore could hide, and it spread one cohesive responsibility
 * across the widest class in the codebase.
 *
 * Extracting it gives the domain a single owner with two obligations:
 *
 *   1. `restore()` runs the adapter exactly once, even if a caller asks twice.
 *      A restore that ran twice was harmless only by accident — it wrote the
 *      same keys into the same maps. An adapter that re-seals or re-indexes on
 *      load would not be so forgiving, so idempotence is now a guarantee rather
 *      than luck.
 *   2. Every mutation queues a `persist()`, so a pre-registered design cannot
 *      exist in memory without being written to the vault.
 *
 * Deliberately has no engine dependencies: it never reads events, quality
 * grades or the clock itself. `Pulse` supplies those, which is what keeps the
 * restore path testable without building a whole engine.
 */

import type { ExperimentDesign } from "./design.js";
import type { ExperimentResult } from "./analysis.js";
import {
  DeviationLedger,
  VersionLedger,
  lockDesign,
  type DesignLock,
  type DeviationEntry,
} from "./governance.js";

/** What the experiments store persists — designs and verdicts together. */
export interface ExperimentSnapshot {
  designs: ExperimentDesign[];
  results: ExperimentResult[];
  /**
   * Protocol deviations reported against runs. Persisted because the report
   * they feed outlives any single session: `condition-mismatch` is the one
   * deviation no machine can derive, so a report that forgot what the person
   * said would silently reset that count to zero on every reload. Optional so
   * a snapshot written by an earlier version still loads.
   */
  deviations?: DeviationEntry[];
}

/**
 * Persists the experiment layer across reloads. A pre-registered design that
 * vanishes when the browser closes is not a study — it is a memory.
 */
export interface ExperimentStoreAdapter {
  load(): Promise<ExperimentSnapshot | null>;
  save(snapshot: ExperimentSnapshot): Promise<void>;
}

/**
 * Owns pre-registered designs, their verdicts, the governance records that
 * make a run auditable, and the single persistence path for all of it.
 */
export class ExperimentLayer {
  private readonly designs = new Map<string, ExperimentDesign>();
  private readonly results = new Map<string, ExperimentResult>();
  /** Pre-registration locks: the fingerprint frozen when each design was registered. */
  private readonly designLocks = new Map<string, DesignLock>();
  /** Versioned protocols: every stored revision of each experiment design. */
  private readonly designVersions = new Map<string, VersionLedger>();
  /** Protocol deviations recorded against live runs. */
  readonly deviations = new DeviationLedger();

  private restored = false;
  /** Serialised: encryption is async, so overlapping saves could land out of order. */
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly store: ExperimentStoreAdapter | null) {}

  /**
   * Reads persisted designs and verdicts back in. Idempotent: a second call is
   * a no-op, so a caller that restores defensively cannot double-apply.
   *
   * A vault that cannot be opened is reported rather than swallowed. An empty
   * experiment layer that silently looks like "you have never run anything" is
   * worse than a visible error.
   */
  async restore(): Promise<void> {
    if (this.restored) return;
    this.restored = true;
    if (!this.store) return;
    let stored: ExperimentSnapshot | null;
    try {
      stored = await this.store.load();
    } catch (error) {
      console.error("Pulse: failed to restore the experiment layer", error);
      return;
    }
    if (!stored) return;
    for (const design of stored.designs) this.designs.set(design.id, design);
    for (const result of stored.results) this.results.set(result.experimentId, result);
    // Validated inside the ledger, so a malformed or older record is dropped
    // rather than trusted into the severity counts.
    this.deviations.restore(stored.deviations ?? []);
  }

  /** Queues a write of the whole experiment layer. Resolves when it lands. */
  persist(): Promise<void> {
    const snapshot: ExperimentSnapshot = {
      designs: [...this.designs.values()],
      results: [...this.results.values()],
      deviations: this.deviations.snapshot(),
    };
    this.writeQueue = this.writeQueue
      .then(async () => {
        if (!this.store) return;
        await this.store.save(snapshot);
      })
      .catch((error: unknown) => {
        console.error("Pulse: failed to persist the experiment layer", error);
      });
    return this.writeQueue;
  }

  /** Waits for every queued write. Used by `flush()` before the page unloads. */
  async flush(): Promise<void> {
    await this.writeQueue;
  }

  getDesign(id: string): ExperimentDesign | undefined {
    return this.designs.get(id);
  }

  /** Oldest first, so a list reads as the order the studies were started in. */
  listDesigns(): ExperimentDesign[] {
    return [...this.designs.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  getResult(experimentId: string): ExperimentResult | undefined {
    return this.results.get(experimentId);
  }

  /**
   * Verdicts in the order they were produced, oldest first.
   *
   * Ascending like `listDesigns`, and for the same reason: both read as a
   * chronology. The UI indexes these by experiment id rather than consuming the
   * order directly, so this is a contract for callers, not a rendering rule.
   */
  listResults(): ExperimentResult[] {
    return [...this.results.values()].sort((a, b) => a.analysedAt.localeCompare(b.analysedAt));
  }

  /**
   * Records a newly registered design.
   *
   * A stored design is a pre-registration: its analysis-relevant fields are
   * fingerprinted now, the snapshot opens the version ledger, and any later
   * mutation of the stored record is a protocol violation caught at analysis
   * time — never a silent amendment of a running experiment.
   */
  registerDesign(design: ExperimentDesign, registeredAt: string): void {
    this.designs.set(design.id, design);
    this.designLocks.set(design.id, lockDesign(design, registeredAt));
    const ledger = this.designVersions.get(design.id) ?? new VersionLedger();
    ledger.append(design, { at: registeredAt, reason: "designed" });
    this.designVersions.set(design.id, ledger);
    void this.persist();
  }

  /** The fingerprint frozen at registration, or undefined for an unregistered design. */
  lockFor(id: string): DesignLock | undefined {
    return this.designLocks.get(id);
  }

  putResult(result: ExperimentResult): void {
    this.results.set(result.experimentId, result);
    void this.persist();
  }

  /** Every stored revision of one experiment design, oldest first. */
  versionHistory(designId: string): ReturnType<VersionLedger["history"]> {
    return this.designVersions.get(designId)?.history() ?? [];
  }

  recordDeviation(input: {
    designId: string;
    date: string;
    kind: DeviationEntry["kind"];
    reason?: string;
    detail?: string;
  }): DeviationEntry {
    const entry = this.deviations.record(input);
    // Deviations feed the governance note on the next verdict, which may be
    // days later — and may be after a reload. Queue the write with the record.
    void this.persist();
    return entry;
  }

  listDeviations(designId?: string): DeviationEntry[] {
    return this.deviations.list(designId);
  }

  /** The reason a person gave for one missing day, when they have given one. */
  reasonForMissingDay(designId: string, date: string): string | undefined {
    return this.deviations.reasonFor(designId, date);
  }
}
