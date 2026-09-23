/**
 * Hypothesis tracking.
 *
 * A hypothesis is what turns "I noticed something" into "I predicted this
 * before I looked". Recording the predicted direction and size *before* the
 * experiment runs is the whole point — it is what stops a result being
 * reinterpreted after the fact to match whatever happened.
 *
 * The status machine is deliberately narrow, and `inconclusive` is a
 * first-class terminal state rather than a failure.
 */

import { hash128 } from "../events/hash.js";
import type { Finding } from "../discovery/finding.js";

export type HypothesisStatus =
  | "proposed"
  | "testing"
  | "supported"
  | "refuted"
  | "inconclusive"
  | "abandoned"
  | "contradicted";

export type PredictedDirection = "increase" | "decrease";

export interface StatusChange {
  from: HypothesisStatus | null;
  to: HypothesisStatus;
  at: string;
  reason: string;
}

export interface HypothesisSnapshot {
  version: 1;
  hypotheses: Hypothesis[];
}

export interface HypothesisAdapter {
  load(): Promise<HypothesisSnapshot | null>;
  save(snapshot: HypothesisSnapshot): Promise<void>;
}

export interface Hypothesis {
  id: string;
  createdAt: string;
  updatedAt: string;
  /** Deterministically worded. The AI layer may restate it, never restate the numbers. */
  statement: string;
  /** Finding that prompted it, when there was one. */
  originFindingId: string | null;
  exposureMetricId: string | null;
  outcomeMetricId: string;
  predictedDirection: PredictedDirection;
  /** Standardised effect predicted, registered up front. */
  predictedEffect: number;
  status: HypothesisStatus;
  history: StatusChange[];
  experimentIds: string[];
  /** Confounders the originating finding could not rule out. */
  knownConfounders: string[];
}

const ALLOWED: Record<HypothesisStatus, HypothesisStatus[]> = {
  proposed: ["testing", "abandoned", "contradicted"],
  testing: ["supported", "refuted", "inconclusive", "abandoned", "contradicted"],
  // A concluded hypothesis can be retested — that is how a personal finding
  // survives contact with a new term, a new job, a new sleep schedule.
  supported: ["testing", "abandoned", "contradicted"],
  refuted: ["testing", "abandoned", "contradicted"],
  inconclusive: ["testing", "abandoned", "contradicted"],
  // A contradicted claim is withdrawn, but a controlled experiment is the one
  // tool that can settle the conflict, so it may still be tested — or dropped.
  contradicted: ["testing", "abandoned", "supported", "refuted", "inconclusive"],
  abandoned: [],
};

export class HypothesisTracker {
  private hypotheses = new Map<string, Hypothesis>();
  private loaded = false;
  private persistQueue: Promise<void> = Promise.resolve();
  private lastPersistError: unknown = null;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly adapter: HypothesisAdapter | null = null,
  ) {}

  async load(): Promise<void> {
    if (this.loaded) return;
    if (this.adapter) {
      const snapshot = await this.adapter.load();
      if (snapshot?.version === 1 && Array.isArray(snapshot.hypotheses)) {
        this.hypotheses = new Map(
          snapshot.hypotheses.map((hypothesis) => [hypothesis.id, copyHypothesis(hypothesis)]),
        );
      }
    }
    this.loaded = true;
  }

  snapshot(): HypothesisSnapshot {
    return { version: 1, hypotheses: this.list() };
  }

  /**
   * Waits for every queued hypothesis write. Mutations remain synchronous for
   * the engine, but persistence is serialized so encryption / storage latency
   * cannot make an older snapshot land after a newer one.
   */
  async flush(): Promise<void> {
    await this.persistQueue;
    if (this.lastPersistError) throw this.lastPersistError;
  }

  private queuePersist(): void {
    if (!this.adapter) return;
    const snapshot = this.snapshot();
    this.persistQueue = this.persistQueue
      .then(async () => {
        await this.adapter!.save(snapshot);
        this.lastPersistError = null;
      })
      .catch((error: unknown) => {
        this.lastPersistError = error;
        console.error("Pulse: failed to persist hypothesis tracker", error);
      });
  }

  /**
   * Builds a hypothesis from a finding. Only findings that actually justify a
   * test are eligible: an effect that dissolved under adjustment produces a
   * null return rather than a hypothesis nobody should spend two weeks on,
   * and a finding whose claim has been seen pointing both ways is withdrawn
   * — there is nothing coherent to predict until the conflict is resolved.
   */
  proposeFromFinding(finding: Finding): Hypothesis | null {
    if (finding.replicationStatus === "contradicted") return null;
    if (finding.nextAction?.kind !== "run-experiment") return null;

    const direction: PredictedDirection = finding.effect.value >= 0 ? "increase" : "decrease";
    const at = new Date(this.now()).toISOString();
    const id = `hyp-${hash128(`${finding.id}:${finding.metricIds.join(",")}`).slice(0, 16)}`;

    const hypothesis: Hypothesis = {
      id,
      createdAt: at,
      updatedAt: at,
      statement: `If I deliberately ${describeIntervention(finding)}, then ${describeOutcome(finding)} will ${direction === "increase" ? "increase" : "decrease"} by about ${Math.abs(finding.effect.value).toFixed(2)} standard deviations.`,
      originFindingId: finding.id,
      exposureMetricId: finding.metricIds[1] ?? null,
      outcomeMetricId: finding.metricIds[0]!,
      predictedDirection: direction,
      predictedEffect: Math.abs(finding.effect.value),
      status: "proposed",
      history: [{ from: null, to: "proposed", at, reason: `Derived from finding "${finding.title}"` }],
      experimentIds: [],
      knownConfounders: finding.confounders.filter((c) => c.status === "uncontrolled").map((c) => c.name),
    };

    const existing = this.hypotheses.get(id);
    if (existing) return copyHypothesis(existing);

    this.hypotheses.set(id, hypothesis);
    this.queuePersist();
    return copyHypothesis(hypothesis);
  }

  add(hypothesis: Hypothesis): Hypothesis {
    const stored = copyHypothesis(hypothesis);
    this.hypotheses.set(stored.id, stored);
    this.queuePersist();
    return copyHypothesis(stored);
  }

  get(id: string): Hypothesis | undefined {
    const hypothesis = this.hypotheses.get(id);
    return hypothesis ? copyHypothesis(hypothesis) : undefined;
  }

  list(status?: HypothesisStatus): Hypothesis[] {
    const all = [...this.hypotheses.values()];
    const filtered = status ? all.filter((h) => h.status === status) : all;
    return filtered
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map(copyHypothesis);
  }

  transition(id: string, to: HypothesisStatus, reason: string): Hypothesis {
    const hypothesis = this.hypotheses.get(id);
    if (!hypothesis) throw new Error(`Unknown hypothesis: ${id}`);
    if (!ALLOWED[hypothesis.status].includes(to)) {
      throw new Error(`Cannot move hypothesis ${id} from ${hypothesis.status} to ${to}`);
    }
    const at = new Date(this.now()).toISOString();
    hypothesis.history.push({ from: hypothesis.status, to, at, reason });
    hypothesis.status = to;
    hypothesis.updatedAt = at;
    this.queuePersist();
    return copyHypothesis(hypothesis);
  }

  linkExperiment(id: string, experimentId: string): Hypothesis {
    const hypothesis = this.hypotheses.get(id);
    if (!hypothesis) throw new Error(`Unknown hypothesis: ${id}`);
    if (!hypothesis.experimentIds.includes(experimentId)) {
      hypothesis.experimentIds.push(experimentId);
      hypothesis.updatedAt = new Date(this.now()).toISOString();
      this.queuePersist();
    }
    return copyHypothesis(hypothesis);
  }

  /** Removes hypotheses whose originating evidence was deleted. */
  pruneByIds(ids: ReadonlySet<string>): number {
    let removed = 0;
    for (const id of ids) {
      if (this.hypotheses.delete(id)) removed += 1;
    }
    if (removed > 0) this.queuePersist();
    return removed;
  }

  size(): number {
    return this.hypotheses.size;
  }
}

function copyHypothesis(hypothesis: Hypothesis): Hypothesis {
  return {
    ...hypothesis,
    history: hypothesis.history.map((entry) => ({ ...entry })),
    experimentIds: [...hypothesis.experimentIds],
    knownConfounders: [...hypothesis.knownConfounders],
  };
}

export function createMemoryHypothesisAdapter(): HypothesisAdapter {
  let snapshot: HypothesisSnapshot | null = null;
  return {
    async load() {
      return snapshot
        ? { version: 1, hypotheses: snapshot.hypotheses.map(copyHypothesis) }
        : null;
    },
    async save(next) {
      snapshot = { version: 1, hypotheses: next.hypotheses.map(copyHypothesis) };
    },
  };
}

function describeIntervention(finding: Finding): string {
  const action = finding.nextAction?.summary ?? "";
  const match = /schedule sessions (.+?) for/.exec(action);
  if (match) return `schedule sessions ${match[1]}`;
  return finding.title.replace(/^.*? is (higher|lower) /, "arrange sessions ");
}

function describeOutcome(finding: Finding): string {
  return finding.title.split(" is ")[0]?.toLowerCase() ?? "the outcome";
}
