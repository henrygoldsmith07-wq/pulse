/**
 * The study runner â€” turns daily real use into prospective data.
 *
 * Every day the app runs, `runDay` may freeze one pre-registered checkpoint:
 * a point-in-time observation built from as-of replays (connector health at
 * the cutoff, quality at the cutoff, discovery at the cutoff) so longitudinal
 * comparisons compare what Pulse believed THEN, never a final-state rewrite.
 *
 * The ledger is append-only: once frozen, a checkpoint cannot be revised.
 * Study start is recorded on the first run and is equally immutable.
 */

import type { Pulse } from "../pulse.js";
import {
  STUDY_CHECKPOINTS,
  phaseForDay,
  protocolFingerprint,
  DEFAULT_CHAIN,
  type StudyPhase,
} from "./protocol.js";

export interface StudyStatus {
  enrolled: boolean;
  startedAt?: string;
  phase: StudyPhase;
  day: number;
  /** Calendar days that already have frozen observations. */
  checkpointsFrozen: number[];
  /** Calendar days that have come due (frozen or not — should equal frozen given immutability). */
  checkpointsDue: readonly number[];
  nextCheckpoint: number | null;
  /** True when the running protocol's seal no longer matches the enrolled one. */
  protocolChanged: boolean;
  chain: ChainReport;
}

export interface CheckpointObservation {
  /** Day since study start. */
  day: number;
  at: string;
  protocolFingerprint: string;
  connectors: { connected: number; failing: number; silent: number };
  ingest: { events: number; sourcesWithQualityBelow: number };
  insights: { findings: number; rejected: number; replicated: number; contradicted: number; familySize: number };
  predictions: { resolved: number; mae: number | null };
  recommendations: { recommended: number; accepted: number; followed: number; measured: number; helped: number } | null;
  experiments: { designed: number; completed: number; supported: number };
}

export interface CheckpointSnapshot {
  version: 1;
  startedAt: string | null;
  fingerprint: string;
  checkpoints: CheckpointObservation[];
}

export interface StudyAdapter {
  load(): Promise<CheckpointSnapshot | null>;
  save(snapshot: CheckpointSnapshot): Promise<void>;
}

const DAY_MS = 86_400_000;

export class StudyRunner {
  private snapshot: CheckpointSnapshot | null = null;
  private loaded = false;

  constructor(private readonly adapter?: StudyAdapter) {}

  async load(): Promise<void> {
    if (this.loaded || !this.adapter) return;
    this.loaded = true;
    const stored = await this.adapter.load();
    if (stored && stored.fingerprint === protocolFingerprint()) this.snapshot = stored;
    // A fingerprint mismatch means the protocol changed after data collection
    // started. Old observations are kept on disk but the runner starts a new
    // series rather than mixing protocols â€” and says so via status().
  }

  private async commit(): Promise<void> {
    if (!this.adapter || !this.snapshot) return;
    await this.adapter.save(JSON.parse(JSON.stringify(this.snapshot)) as CheckpointSnapshot);
  }

  get startedAt(): string | null {
    return this.snapshot?.startedAt ?? null;
  }

  list(): CheckpointObservation[] {
    return (this.snapshot?.checkpoints ?? []).map((c) => ({ ...c }));
  }

  /**
   * One study day. Safe to call every tick: work happens only when a
   * pre-registered checkpoint has come due and is not yet frozen.
   */
  async runDay(pulse: Pulse, options: { now?: () => number } = {}): Promise<CheckpointObservation | null> {
    const now = options.now ?? Date.now;
    const at = new Date(now()).toISOString();

    if (!this.snapshot) {
      this.snapshot = { version: 1, startedAt: at, fingerprint: protocolFingerprint(), checkpoints: [] };
      await this.commit();
      return null; // Day 0: enrolment only.
    }

    const day = Math.floor((now() - Date.parse(this.snapshot.startedAt!)) / DAY_MS);
    const due = STUDY_CHECKPOINTS.find(
      (checkpointDay) => day >= checkpointDay && !this.snapshot!.checkpoints.some((c) => c.day === checkpointDay),
    );
    if (!due) return null;

    // As-of cutoff: end of the day that just completed, so replays see only
    // data that existed when the checkpoint came due.
    const cutoffDate = new Date(now() - DAY_MS).toISOString().slice(0, 10);
    const observation = await this.observe(pulse, due, at, cutoffDate);
    this.snapshot.checkpoints.push(observation);
    await this.commit();
    return observation;
  }

  private async observe(pulse: Pulse, day: number, at: string, cutoffDate: string): Promise<CheckpointObservation> {
    const dashboard = pulse.connectorDashboard({ asOf: cutoffDate });
    const cards = dashboard.cards.filter((card) => card.connected);
    const qualities = pulse.quality({ through: cutoffDate });

    const report = pulse.discover({ through: cutoffDate });
    const replicationStatuses = pulse.replication.list().map((entry) => entry.status);
    const funnel = pulse.value?.funnel?.() ?? null;

    const results = pulse.experimentResultsList();
    const predictionScores = pulse.predictions.scores();

    return {
      day,
      at,
      protocolFingerprint: protocolFingerprint(),
      connectors: {
        connected: cards.length,
        failing: cards.filter((c) => c.status === "failing").length,
        silent: cards.filter((c) => c.freshness === "silent").length,
      },
      ingest: {
        events: pulse.store.size,
        sourcesWithQualityBelow: qualities.filter((q) => q.score < 0.6).length,
      },
      insights: {
        findings: report.findings.length,
        rejected: report.rejected.length,
        replicated: replicationStatuses.filter((s) => String(s).includes("replicated")).length,
        contradicted: pulse.contradictions.list().length,
        familySize: report.familySize,
      },
      predictions: {
        resolved: predictionScores?.n ?? 0,
        mae: predictionScores?.mae ?? null,
      },
      recommendations: funnel
        ? {
            recommended: funnel.recommended,
            accepted: funnel.accepted,
            followed: funnel.followed,
            measured: funnel.measured,
            helped: funnel.helped,
          }
        : null,
      experiments: {
        designed: pulse.listDesigns().length,
        completed: results.length,
        supported: results.filter((r) => r.verdict === "supported").length,
      },
    };
  }

  /**
   * Where the study stands right now: phase, days elapsed, which
   * checkpoints exist, and whether any protocol change orphaned history.
   */
  status(pulse: Pulse): StudyStatus {
    const startedAt = this.startedAt;
    if (!startedAt) {
      return { enrolled: false, phase: phaseForDay(1), day: 0, checkpointsDue: STUDY_CHECKPOINTS.slice(0, 2), checkpointsFrozen: [], nextCheckpoint: STUDY_CHECKPOINTS[0]!, protocolChanged: false, chain: chainAnalysis(pulse) };
    }
    const day = Math.floor((Date.now() - Date.parse(startedAt)) / DAY_MS);
    const frozenDays = new Set(this.list().map((c) => c.day));
    return {
      enrolled: true,
      startedAt,
      phase: phaseForDay(day),
      day,
      checkpointsFrozen: [...frozenDays].sort((a, b) => a - b),
      checkpointsDue: STUDY_CHECKPOINTS.filter((d) => d <= day),
      nextCheckpoint: STUDY_CHECKPOINTS.find((d) => d > day) ?? null,
      protocolChanged: this.snapshot?.fingerprint !== protocolFingerprint(),
      chain: chainAnalysis(pulse),
    };
  }
}

// --- Phase 3: chains, not just correlations -----------------------------------

export interface ChainLink {
  from: string;
  to: string;
  /** Signed strength in standardised-ish units: finding effect or experiment verdict. */
  strength: number;
  basis: "finding" | "experiment";
  detail: string;
}

export interface ChainReport {
  chain: readonly string[];
  links: ChainLink[];
  missingLinks: [string, string][];
  indirectStrength: number | null;
  directStrength: number | null;
  reading: string;
}

function signedEffect(findingLike: { metricIds: readonly string[]; effect: { value: number }; confidence: { score: number }; tags?: readonly string[] }, a: string, b: string): ChainLink | null {
  const ids = findingLike.metricIds ?? [];
  const both = ids.includes(a) && ids.includes(b);
  if (!both) return null;
  // Orientation follows the requested chain direction; the engine reports
  // exposureâ†’outcome effects, so flip sign when the finding ran the other way.
  const forward = ids[0] === a || ids.indexOf(a) < ids.indexOf(b);
  const magnitude = Math.abs(findingLike.effect.value) * Math.max(0.2, findingLike.confidence.score);
  const strength = (findingLike.effect.value >= 0 ? magnitude : -magnitude) * (forward ? 1 : -1);
  return { from: a, to: b, strength, basis: "finding", detail: `effect ${findingLike.effect.value.toFixed(2)} @ confidence ${findingLike.confidence.score.toFixed(2)}` };
}

/**
 * Screens for the cascade: per-hop evidence from current findings, an
 * indirect path strength (product of hop strengths), and the direct
 * firstâ†”last association where one exists. Screening, not mediation proof â€”
 * the reading says exactly that.
 */
export function chainAnalysis(
  findingsSource: Pulse | { findings(): { metricIds: readonly string[]; effect: { value: number }; confidence: { score: number } }[] },
  chain: readonly string[] = DEFAULT_CHAIN,
): ChainReport {
  const findings = findingsSource.findings() as Parameters<typeof signedEffect>[0][];
  const links: ChainLink[] = [];
  const missingLinks: [string, string][] = [];

  let indirect: number | null = null;
  for (let i = 0; i + 1 < chain.length; i += 1) {
    const a = chain[i]!;
    const b = chain[i + 1]!;
    const candidates = findings.map((f) => signedEffect(f, a, b)).filter((l): l is ChainLink => l !== null);
    if (candidates.length === 0) {
      missingLinks.push([a, b]);
      indirect = null; // A broken hop breaks the path.
      continue;
    }
    // Strongest absolute link carries the hop.
    const best = candidates.reduce((acc, cur) => (Math.abs(cur.strength) > Math.abs(acc.strength) ? cur : acc));
    links.push(best);
    indirect = indirect === null ? best.strength : indirect * Math.abs(best.strength) * Math.sign(best.strength || 1);
  }

  let direct: number | null = null;
  if (chain.length >= 2) {
    const first = chain[0]!;
    const last = chain[chain.length - 1]!;
    const directCandidates = findings.map((f) => signedEffect(f, first, last)).filter((l): l is ChainLink => l !== null);
    if (directCandidates.length > 0) {
      direct = directCandidates.reduce((acc, cur) => (Math.abs(cur.strength) > Math.abs(acc.strength) ? cur : acc)).strength;
    }
  }

  let reading: string;
  if (missingLinks.length > 0) {
    reading = `Chain incomplete: no observed link yet for ${missingLinks.map(([a, b]) => `${a} â†’ ${b}`).join(", ")}. Keep collecting.`;
  } else if (direct === null) {
    reading = "Full chain observed with no direct firstâ†”last association â€” consistent with the cascade carrying the effect.";
  } else if (indirect !== null && Math.abs(direct) > 0 && Math.abs(indirect) >= Math.abs(direct)) {
    reading = "The chain's indirect path is at least as strong as the raw firstâ†”last link â€” consistent with mediation, pending an experiment.";
  } else {
    reading = "A direct association dominates the chain â€” the cascade may not explain it.";
  }

  return { chain, links, missingLinks, indirectStrength: indirect, directStrength: direct, reading };
}

