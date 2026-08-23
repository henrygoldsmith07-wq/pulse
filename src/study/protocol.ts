/**
 * The longitudinal study protocol â€” pre-registered, machine-readable.
 *
 * Months of real use only become a *study* if what will be measured is
 * written down before the data arrives. This file IS that write-down: three
 * phases, a fixed checkpoint calendar, and the measurement checklist for
 * each phase mapped to the subsystem that owns it. The fingerprint seals the
 * protocol; the runner records it alongside every observation so a checkpoint
 * can always prove which protocol it was collected under.
 *
 * Nothing here analyses. Analysis lives in insights modules; this defines
 * when and what.
 */

import { hash128 } from "../events/hash.js";

export interface StudyPhase {
  /** 1-based phase number. */
  phase: 1 | 2 | 3;
  name: string;
  /** Inclusive day range since study start. */
  fromDay: number;
  toDay: number;
  goal: string;
  /** What must be measurable by the end of the phase, each naming its owning subsystem. */
  measurements: { question: string; source: string }[];
}

export const STUDY_PHASES: readonly StudyPhase[] = [
  {
    phase: 1,
    name: "Plumbing",
    fromDay: 1,
    toDay: 30,
    goal: "Prove the pipes before trusting anything that flows through them.",
    measurements: [
      { question: "connector reliability (failing / degraded / silent)", source: "connectorDashboard({asOf})" },
      { question: "missing events (coverage gaps)", source: "connectorDashboard gaps" },
      { question: "duplicate events", source: "sync reports duplicatesRemoved" },
      { question: "metric stability (data-quality dimensions)", source: "quality({through})" },
      { question: "false-looking insights (rejection trail share)", source: "discover({through}).rejected" },
      { question: "usefulness of recommendations (funnel)", source: "value.funnel()" },
    ],
  },
  {
    phase: 2,
    name: "Signals",
    fromDay: 31,
    toDay: 90,
    goal: "Separate findings that repeat from findings that flatter.",
    measurements: [
      { question: "insight replication rate", source: "replication.list()" },
      { question: "effect stability across windows", source: "discover({through}) replays" },
      { question: "prediction accuracy", source: "predictions.scores()" },
      { question: "confidence calibration", source: "calibration.table()" },
      { question: "recommendation acceptance / outcomes", source: "value.funnel()" },
      { question: "experiment completion", source: "experimentResultsList()" },
    ],
  },
  {
    phase: 3,
    name: "Chains",
    fromDay: 91,
    toDay: 365,
    goal: "Move from A correlates with B to chains that explain why.",
    measurements: [
      { question: "mediating chains vs raw associations", source: "chainAnalysis()" },
      { question: "whether discoveries remain true over time", source: "checkpoint replays vs latest" },
      { question: "long-horizon prediction drift", source: "driftStatus over resolved predictions" },
    ],
  },
];

/** Fixed checkpoint calendar â€” pre-registered so nobody chooses convenient moments later. */
export const STUDY_CHECKPOINTS: readonly number[] = [7, 30, 60, 90, 180, 365];

export function phaseForDay(day: number): StudyPhase {
  const found = STUDY_PHASES.find((p) => day >= p.fromDay && day <= p.toDay);
  // Beyond day 365 the study continues in phase 3's spirit; the protocol says so up front.
  return found ?? STUDY_PHASES[STUDY_PHASES.length - 1]!;
}

/**
 * The default cascade for chain analysis â€” the original Pulse vision,
 * expressed in registry vocabulary:
 * exercise â†’ sleep â†’ morning readiness â†’ study duration â†’ revision accuracy.
 */
export const DEFAULT_CHAIN: readonly string[] = [
  "exercise.volume",
  "sleep.duration",
  "wellbeing.readiness",
  "study.session_minutes",
  "study.accuracy",
];

export interface ProtocolDoc {
  version: 1;
  title: string;
  preregisteredAt: string;
  phases: readonly StudyPhase[];
  checkpoints: readonly number[];
  defaultChain: readonly string[];
}

export const STUDY_PROTOCOL: ProtocolDoc = {
  version: 1,
  title: "Pulse prospective longitudinal self-study",
  preregisteredAt: "2026-08-23T00:00:00Z",
  phases: STUDY_PHASES,
  checkpoints: STUDY_CHECKPOINTS,
  defaultChain: DEFAULT_CHAIN,
};

/** Stable seal over the protocol contents â€” changing the rules changes the fingerprint. */
export function protocolFingerprint(protocol: ProtocolDoc = STUDY_PROTOCOL): string {
  return hash128(
    JSON.stringify({
      version: protocol.version,
      phases: protocol.phases.map((p) => [p.phase, p.fromDay, p.toDay, p.goal, p.measurements.map((m) => m.question)]),
      checkpoints: protocol.checkpoints,
      defaultChain: protocol.defaultChain,
    }),
  );
}

