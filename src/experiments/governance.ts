/**
 * Experiment governance.
 *
 * A design is only as good as its protocol surviving contact with the person
 * running it. The failure modes are quiet — a schedule edited after data started
 * arriving, conditions followed on the wrong days, an assignment sequence that
 * drifted out of balance, a washout too short to decay — and each function here
 * makes one such failure loud. Pure or locally stateful throughout, operating on
 * the design records from `design.ts`, so wiring into Pulse needs no new persistence.
 */

import { stableHash, stableStringify } from "../events/hash.js";
import { daysBetween } from "../events/time.js";
import { slope } from "../statistics/descriptive.js";
import type { Rng } from "../statistics/random.js";
import { DEFAULT_ADHERENCE_FLOOR } from "./design.js";
import type { Assignment, ExperimentDesign } from "./design.js";

// --- A. Pre-registration locking + versioned protocols ---------------------

/** JSON round-trip deep copy — design records are plain data, so this is faithful. */
function deepCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Canonical outcomes list for hashing: the registered array when present (P1
 * #12), else a synthetic primary over the target metric — `analysis.ts`'s own
 * fallback, so legacy records hash like modernised twins.
 */
function normalisedOutcomes(design: ExperimentDesign): unknown[] {
  if (design.outcomes && design.outcomes.length > 0) {
    return design.outcomes.map(({ metricId, predictedDirection, predictedEffect, role }) => ({ metricId, predictedDirection, predictedEffect, role }));
  }
  return [{ metricId: design.targetMetricId, predictedDirection: null, predictedEffect: null, role: "primary" }];
}

function conditionFields(condition: { label: string; instruction: string; behaviour?: string }): Record<string, unknown> {
  // Behaviour slots hash as null when absent, so declaring one always moves the hash.
  return { label: condition.label, instruction: condition.instruction, behaviour: condition.behaviour ?? null };
}

/**
 * Every analysis-relevant field, in fixed order — the order is load-bearing:
 * `assertUnchanged` walks it front-to-back to name the FIRST divergent field.
 * Presentation-only fields (`title`, `createdAt`, hypothesis prose) are absent:
 * rewording them cannot change a result, and freezing them would force version
 * bumps on typo fixes.
 */
function fingerprintFields(design: ExperimentDesign): Record<string, unknown> {
  return {
    seed: design.seed, type: design.type, blockDays: design.blockDays,
    washoutDays: design.washoutDays ?? 0, baselineDays: design.baselineDays ?? 0,
    outcomeLagDays: design.outcomeLagDays ?? 0, assumedSessionsPerWeek: design.assumedSessionsPerWeek ?? 4,
    minSamplePerCondition: design.minSamplePerCondition, durationDays: design.durationDays,
    conditionA: conditionFields(design.conditionA),
    conditionB: conditionFields(design.conditionB),
    outcomes: normalisedOutcomes(design),
    successCriteria: design.successCriteria,
    stopping: design.stopping ?? {},
  };
}

/** Stable FNV-1a digest over key-sorted canonical JSON via events/hash.ts. Guards against drift, not adversaries. */
export function designFingerprint(design: ExperimentDesign): string {
  return stableHash(fingerprintFields(design));
}

export interface DesignLock {
  locked: true;
  /** Fingerprint of the whole protocol at lock time. */
  fingerprint: string;
  /** ISO instant or local date the lock was taken; recorded, never derived. */
  lockedAt: string;
  /** Per-field canonical form at lock time — lets assertUnchanged name the first divergence. */
  fields: Readonly<Record<string, string>>;
}

/** Thrown when a live design no longer matches its pre-registered protocol. */
export class ProtocolViolationError extends Error {
  readonly field: string;
  readonly expected: string;
  readonly actual: string;

  constructor(field: string, expected: string, actual: string) {
    super(`Protocol violation: "${field}" changed after the design was locked (locked as ${expected}, now ${actual}). Re-lock deliberately or revert — editing a running experiment is rationalisation, not analysis.`);
    this.name = "ProtocolViolationError";
    this.field = field;
    this.expected = expected;
    this.actual = actual;
  }
}

/** Truncates canonical field values in error messages so they stay readable. */
const preview = (canonical: string): string => (canonical.length <= 48 ? canonical : `${canonical.slice(0, 45)}...`);

/** Locks a design's pre-registered protocol. Pure: returns the lock, mutates nothing. */
export function lockDesign(design: ExperimentDesign, at: string): DesignLock {
  const fields: Record<string, string> = {};
  for (const [field, value] of Object.entries(fingerprintFields(design))) fields[field] = stableStringify(value);
  return { locked: true, fingerprint: designFingerprint(design), lockedAt: at, fields };
}

/**
 * Asserts a design still matches its lock, throwing `ProtocolViolationError`
 * naming the FIRST divergent field in registration order.
 */
export function assertUnchanged(design: ExperimentDesign, lock: DesignLock): void {
  const current = fingerprintFields(design);
  for (const [field, expected] of Object.entries(lock.fields)) {
    const actual = stableStringify(current[field]);
    if (actual !== expected) throw new ProtocolViolationError(field, preview(expected), preview(actual));
  }
  if (designFingerprint(design) !== lock.fingerprint) {
    // Fields all matched but the aggregate differs: tampered lock or collision.
    throw new ProtocolViolationError("fingerprint", preview(lock.fingerprint), preview(designFingerprint(design)));
  }
}

export interface DesignSnapshot {
  /** 1-based position in the ledger's history. */
  version: number;
  fingerprint: string;
  at: string;
  reason: string;
  design: ExperimentDesign;
}

/**
 * Versioned protocol ledger. Appending an unchanged design is refused (returns
 * null): re-recording an unchanged protocol is noise, not history. Snapshots are
 * deep-copied in and out, so neither side can corrupt the other's view.
 */
export class VersionLedger {
  private snapshots: DesignSnapshot[] = [];

  append(design: ExperimentDesign, event: { at: string; reason?: string }): DesignSnapshot | null {
    const fingerprint = designFingerprint(design);
    const last = this.snapshots[this.snapshots.length - 1];
    if (last && last.fingerprint === fingerprint) return null;
    this.snapshots.push({
      version: this.snapshots.length + 1, fingerprint, at: event.at,
      reason: event.reason ?? "", design: deepCopy(design),
    });
    return deepCopy(this.snapshots[this.snapshots.length - 1]!);
  }

  history(): DesignSnapshot[] {
    return this.snapshots.map(deepCopy);
  }

  latest(): DesignSnapshot | null {
    const last = this.snapshots[this.snapshots.length - 1];
    return last ? deepCopy(last) : null;
  }

  size(): number {
    return this.snapshots.length;
  }
}

// --- B. Protocol deviations -------------------------------------------------

/** The four ways a personal run commonly departs from its protocol. */
export type DeviationKind = "missed-assigned" | "session-outside-window" | "null-condition-session" | "condition-mismatch";

/**
 * A reason a person gave for a day with no measurement, that is not a protocol
 * departure.
 *
 * "The device was off" and "the connector did not deliver" are facts about the
 * pipeline, not about the protocol — the engine derives those from the data,
 * and `stopping.ts` scores them on the data-quality dimension. The person's
 * answer still has to be kept: it is the difference between a day that is
 * missing and a day the person has explained, and an answer that disappears on
 * the next reload is an answer that was never taken.
 *
 * It lives in the same ledger under a kind that is never counted, so a broken
 * connector can never be mistaken for a broken protocol.
 */
export type NonDeviationKind = "reported-missing-day";

/** What a ledger entry can be: a protocol departure, or an explanation that is not one. */
export type LedgerKind = DeviationKind | NonDeviationKind;

/** True for the four kinds that count against a run's discipline. */
export function isDeviationKind(kind: LedgerKind): kind is DeviationKind {
  return (DEVIATION_SEVERITY_ORDER as readonly string[]).includes(kind);
}

/** True for any kind the ledger accepts. */
export function isLedgerKind(kind: unknown): kind is LedgerKind {
  return kind === "reported-missing-day" || isDeviationKind(kind as LedgerKind);
}

export interface DeviationEntry {
  designId: string;
  date: string;
  kind: LedgerKind;
  detail: string;
  /** Monotonic sequence number so same-day entries keep insertion order. */
  seq: number;
  /**
   * The reason the person chose, when this entry came from a reported missing
   * day. It is what lets the panel show the answer again instead of asking a
   * second time — and it is the reason a reported entry is unique per day.
   */
  reason?: string;
}

export interface DeviationReport {
  designId: string;
  total: number;
  counts: Record<DeviationKind, number>;
  worstKind: DeviationKind | null;
  flag: "clean" | "notable" | "compromised";
  assignedDays: number;
  reading: string;
}

/**
 * Severity order, most damaging first: a condition mismatch poisons the contrast
 * itself; a null-condition session contaminates washout/baseline; missed days
 * shrink the dose received; out-of-window sessions are excluded anyway.
 */
export const DEVIATION_SEVERITY_ORDER: readonly DeviationKind[] = [
  "condition-mismatch",
  "null-condition-session",
  "missed-assigned",
  "session-outside-window",
];

/** Flag thresholds, documented as a heuristic: in a ~28-day run zero breaks is the
 * norm worth naming, one or two stay inside tolerance (flagged clean but counted),
 * three or more form a pattern, six or more mean the contrast is in doubt. */
export const DEVIATION_FLAG_NOTABLE = 3;
export const DEVIATION_FLAG_COMPROMISED = 6;

/** Deviation ledger keyed per design; `record` validates kinds at the boundary so a mistyped kind fails loudly rather than silently deflating severity counts. */
export class DeviationLedger {
  private entries: DeviationEntry[] = [];
  private nextSeq = 1;

  record(entry: { designId: string; date: string; kind: LedgerKind; reason?: string; detail?: string }): DeviationEntry {
    if (!entry.designId) throw new Error("A deviation must name its design.");
    if (!entry.date) throw new Error("A deviation must carry the date it happened.");
    if (!isLedgerKind(entry.kind)) throw new Error(`Unknown deviation kind: ${String(entry.kind)}. Expected one of ${[...DEVIATION_SEVERITY_ORDER, "reported-missing-day"].join(", ")}.`);
    const detail = entry.detail ?? "";
    // A reported reason is one fact about one day, so a changed answer replaces
    // the old one. Appending instead would count the same day twice in the
    // severity report — and that count is what a verdict is read against.
    // Entries recorded without a reason are left alone: a day can genuinely
    // carry two different departures at once.
    if (entry.reason !== undefined) {
      const existing = this.entries.findIndex(
        (candidate) =>
          candidate.designId === entry.designId && candidate.date === entry.date && candidate.reason !== undefined,
      );
      if (existing >= 0) {
        const replaced: DeviationEntry = { ...entry, detail, seq: this.entries[existing]!.seq };
        this.entries[existing] = replaced;
        return { ...replaced };
      }
    }
    const stored: DeviationEntry = { ...entry, detail, seq: this.nextSeq++ };
    this.entries.push(stored);
    return { ...stored };
  }

  /** All entries (optionally one design's), oldest first, as copies. */
  list(designId?: string): DeviationEntry[] {
    return this.entries
      .filter((entry) => !designId || entry.designId === designId)
      .map((entry) => ({ ...entry }))
      .sort((a, b) => a.date.localeCompare(b.date) || a.seq - b.seq);
  }

  /** Per-kind counts for one design, all four kinds always present. */
  countByKind(designId: string): Record<DeviationKind, number> {
    const counts = Object.fromEntries(DEVIATION_SEVERITY_ORDER.map((kind) => [kind, 0])) as Record<DeviationKind, number>;
    for (const entry of this.entries) {
      if (entry.designId === designId && isDeviationKind(entry.kind)) counts[entry.kind] += 1;
    }
    return counts;
  }

  /** The reason a person gave for one day, when they have given one. */
  reasonFor(designId: string, date: string): string | undefined {
    return this.entries.find(
      (entry) => entry.designId === designId && entry.date === date && entry.reason !== undefined,
    )?.reason;
  }

  /**
   * Replaces the ledger's contents from persisted state, preserving the stored
   * sequence so a restored ledger orders same-day entries exactly as it did
   * before the reload. Entries are validated on the way in rather than trusted:
   * a stored record may have been written by an older version of this code, and
   * an unknown kind would otherwise deflate every severity count in silence.
   */
  restore(entries: readonly DeviationEntry[]): void {
    const restored: DeviationEntry[] = [];
    let maxSeq = 0;
    for (const entry of entries) {
      if (!entry.designId || !entry.date) continue;
      if (!isLedgerKind(entry.kind)) continue;
      const seq = Number.isFinite(entry.seq) ? entry.seq : restored.length + 1;
      maxSeq = Math.max(maxSeq, seq);
      restored.push({ ...entry, detail: entry.detail ?? "", seq });
    }
    this.entries = restored;
    this.nextSeq = maxSeq + 1;
  }

  /** Every entry as plain data, for persistence. */
  snapshot(): DeviationEntry[] {
    return this.entries.map((entry) => ({ ...entry }));
  }
}

/**
 * Input for deriving the deviations a machine can see for itself. Everything a
 * human has to volunteer (a condition mismatch, "I did the wrong thing") is
 * absent by construction — those are only ever `DeviationLedger` entries.
 */
export interface DerivationInput {
  designId: string;
  /** Every date the design assigns a condition, in the analysed window. */
  assignedDates: readonly string[];
  /** Assignment dates that received at least one session. */
  observedDates: readonly string[];
  /** Assignment dates for sessions recorded outside the analysed window. */
  outOfWindowDates: readonly string[];
  /** Dates the design assigns no condition at all — baseline and washout. */
  nullConditionDates: readonly string[];
  /**
   * The day the analysis is being taken. An assigned day still in the future
   * has not been missed yet, so it is never counted as one.
   */
  asOf: string;
}

/**
 * Derives the deviations that are provable from the schedule and the sessions
 * alone, with no user input.
 *
 * This exists because the deviation report otherwise reads a ledger that only
 * a human writes to, and a run nobody complained about therefore reported
 * "ran clean" — a claim about discipline that was really a claim about the
 * absence of complaints. Three of the four kinds are observable: an assigned
 * day with no session is `missed-assigned`, a session whose assignment day
 * falls outside the window is `session-outside-window`, and a session landing
 * on a baseline or washout day is `null-condition-session`.
 *
 * `condition-mismatch` is deliberately NOT derived. The metric observations do
 * not carry which condition the person actually followed, so inferring a
 * mismatch would be inventing the very evidence this report is supposed to
 * weigh. It stays a human-reported entry.
 */
export function deriveDeviations(input: DerivationInput): DeviationEntry[] {
  const observed = new Set(input.observedDates);
  const nullDays = new Set(input.nullConditionDates);
  // Everything a machine can prove is a protocol departure, so the derived
  // entries carry the counted kinds only.
  const entries: (Omit<DeviationEntry, "seq" | "kind"> & { kind: DeviationKind })[] = [];

  // Only days that have actually happened can have been missed. Comparing
  // against a future end date would invent failures for days not yet lived.
  for (const date of [...new Set(input.assignedDates)].sort()) {
    if (date > input.asOf) continue;
    if (!observed.has(date)) {
      entries.push({ designId: input.designId, date, kind: "missed-assigned", detail: "No session recorded on an assigned day." });
    }
  }

  for (const date of [...new Set(input.outOfWindowDates)].sort()) {
    entries.push({ designId: input.designId, date, kind: "session-outside-window", detail: "Session recorded outside the analysed window." });
  }

  for (const date of [...new Set(input.observedDates)].sort()) {
    if (nullDays.has(date)) {
      entries.push({ designId: input.designId, date, kind: "null-condition-session", detail: "Session recorded on a baseline or washout day, which assigns no condition." });
    }
  }

  return entries
    .sort((a, b) => a.date.localeCompare(b.date) || DEVIATION_SEVERITY_ORDER.indexOf(a.kind) - DEVIATION_SEVERITY_ORDER.indexOf(b.kind))
    .map((entry, index) => ({ ...entry, seq: index + 1 }));
}

/**
 * Combines what a person reported with what the data proves, keeping one entry
 * per (date, kind). The reported entry wins a collision because it carries the
 * human's own detail — a duplicate machine line would inflate the severity
 * count without adding anything.
 */
export function mergeDeviationEntries(
  recorded: readonly DeviationEntry[],
  derived: readonly DeviationEntry[],
): DeviationEntry[] {
  const seen = new Set(recorded.map((entry) => `${entry.designId}|${entry.date}|${entry.kind}`));
  const merged = [...recorded];
  for (const entry of derived) {
    const key = `${entry.designId}|${entry.date}|${entry.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged;
}

/** Summarises one design's deviations against its schedule; the reading is the honest sentence a UI shows verbatim. Absolute counts rather than rates: over a run of a few weeks "three bad days" means roughly the same thing everywhere, while a rate threshold would quietly excuse a lot on a long run. */
export function deviationReport(
  entries: readonly DeviationEntry[],
  design: Pick<ExperimentDesign, "id" | "title">,
  schedule: readonly Assignment[],
): DeviationReport {
  const counts = Object.fromEntries(DEVIATION_SEVERITY_ORDER.map((kind) => [kind, 0])) as Record<DeviationKind, number>;
  for (const entry of entries) {
    if (entry.designId === design.id && isDeviationKind(entry.kind)) counts[entry.kind] += 1;
  }
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const worstKind = DEVIATION_SEVERITY_ORDER.find((kind) => counts[kind] > 0) ?? null;
  const assignedDays = schedule.filter((assignment) => assignment.condition !== null).length;
  const flag: DeviationReport["flag"] =
    total >= DEVIATION_FLAG_COMPROMISED ? "compromised" : total >= DEVIATION_FLAG_NOTABLE ? "notable" : "clean";

  const reading =
    total === 0
      ? `"${design.title}" ran clean: no protocol deviations across ${assignedDays} assigned days. Missed days, out-of-window sessions and sessions on no-condition days are checked from the schedule itself; a condition followed on the wrong day is only counted if it was reported.`
      : flag === "compromised"
        ? `"${design.title}" logged ${total} deviations across ${assignedDays} assigned days, worst kind ${worstKind} — treat the contrast as compromised until these are explained.`
        : `"${design.title}" logged ${total} deviation${total === 1 ? "" : "s"} across ${assignedDays} assigned days, worst kind ${worstKind} — readable, but read them before trusting the effect size.`;
  return { designId: design.id, total, counts, worstKind, flag, assignedDays, reading };}

// --- C. Randomisation quality -----------------------------------------------

export interface RandomisationCheck {
  total: number;
  countA: number;
  countB: number;
  /** |observed share − expected share| of days; 0 is a perfect split. */
  imbalanceRatio: number;
  longestRun: number;
  alternationRate: number;
  expectedAlternationRate: number;
  verdict: "sound" | "acceptable" | "suspect";
  notes: string[];
}

/**
 * Audits an A/B schedule's randomisation quality. Thresholds, justified against
 * how Pulse generates assignments: a shuffled balanced pool gives imbalance
 * exactly 0, so up to 5% tolerates alternation-constrained generators, and beyond
 * 15% the run has effectively become a before/after comparison wearing an A/B
 * name. Longest-run limits follow the fair-coin expectation (~log2 n): 6 is the
 * sound cutoff with slack; 10+ single-condition days reintroduces exactly the
 * weekly time trend blocks exist to remove. Near-perfect alternation is noted,
 * not penalised — predictable arms break blinding.
 */
export const RANDOMISATION_MIN_DAYS = 8;

export function validateRandomisation(
  assignments: readonly Pick<Assignment, "condition">[],
  options: { expectedBalance?: number } = {},
): RandomisationCheck {
  const expectedBalance = options.expectedBalance ?? 0.5;
  if (expectedBalance <= 0 || expectedBalance >= 1) throw new Error(`expectedBalance must lie strictly between 0 and 1, got ${expectedBalance}.`);
  const conditions = assignments.filter((assignment) => assignment.condition !== null).map((a) => a.condition!);
  if (conditions.length < RANDOMISATION_MIN_DAYS) throw new Error(`Randomisation checks need at least ${RANDOMISATION_MIN_DAYS} assigned A/B days, got ${conditions.length}.`);

  const total = conditions.length;
  const countA = conditions.filter((condition) => condition === "A").length;
  const countB = total - countA;
  const imbalanceRatio = Math.abs(countA / total - expectedBalance);

  let longestRun = 1;
  let run = 1;
  let switches = 0;
  for (let i = 1; i < total; i += 1) {
    if (conditions[i] === conditions[i - 1]) run += 1;
    else {
      switches += 1;
      longestRun = Math.max(longestRun, run);
      run = 1;
    }
  }
  longestRun = Math.max(longestRun, run);

  const alternationRate = switches / (total - 1);
  // Under a uniformly random permutation of the observed counts the chance any
  // adjacent pair differs is 2·nA·nB/(n·(n−1)) — conditioning on the achieved
  // split isolates sequence quality from balance quality.
  const expectedAlternationRate = (2 * countA * countB) / (total * (total - 1));

  const notes: string[] = [];
  if (imbalanceRatio > 0.05) notes.push(`Counts ran ${countA} vs ${countB} against the expected ${(expectedBalance * 100).toFixed(0)}% split.`);
  if (longestRun > 10) {
    notes.push(`Longest single-condition stretch was ${longestRun} days — long enough for a time trend to pose as a condition effect.`);
  } else if (longestRun > 6) notes.push(`Longest single-condition stretch was ${longestRun} days.`);
  if (alternationRate > 0.9 && expectedAlternationRate < 0.85) {
    notes.push("Assignments alternate almost perfectly — statistically sound, but easy to predict.");
  }

  const verdict: RandomisationCheck["verdict"] =
    imbalanceRatio > 0.15 || longestRun > 10 ? "suspect" : imbalanceRatio <= 0.05 && longestRun <= 6 ? "sound" : "acceptable";
  return { total, countA, countB, imbalanceRatio, longestRun, alternationRate, expectedAlternationRate, verdict, notes };
}

/** Permuted-block randomisation for A/B designs: blocks drawn from `blockSizes` (each even — half A, half B, shuffled within the block), so cumulative exposure stays within half a block of perfect balance wherever the run stops. Block sizes cycle through fresh shuffles so the size pattern is not guessable. Deterministic given a seeded rng from `createRng`. */
export function blockedRandomisation(totalDays: number, blockSizes: readonly number[], rng: Rng): Array<"A" | "B"> {
  if (!Number.isInteger(totalDays) || totalDays < 2) throw new Error(`blockedRandomisation needs an integer total of at least 2 days, got ${totalDays}.`);
  if (blockSizes.length === 0) throw new Error("blockSizes must not be empty.");
  for (const size of blockSizes) {
    if (!Number.isInteger(size) || size < 2 || size % 2 !== 0) throw new Error(`Every block size must be an even integer >= 2, got ${size}.`);
  }

  const sequence: Array<"A" | "B"> = [];
  let remaining = totalDays;
  let sizes: number[] = [];
  while (remaining > 0) {
    if (sizes.length === 0) sizes = rng.shuffle([...blockSizes]);
    const preferred = sizes.shift()!;
    const fitting = preferred <= remaining ? preferred : [...blockSizes].sort((a, b) => b - a).find((size) => size <= remaining);
    const size = Math.min(fitting ?? remaining, remaining);
    const half = Math.floor(size / 2);
    // Partial tail block gets a floor/ceil split, extra day's arm decided by coin flip.
    const extraGoesToA = size % 2 === 0 ? false : rng.next() < 0.5;
    sequence.push(...(rng.shuffle([...Array<string>(half + (extraGoesToA ? 1 : 0)).fill("A"), ...Array<string>(size - half - (extraGoesToA ? 1 : 0)).fill("B")]) as Array<"A" | "B">));
    remaining -= size;
    if (fitting === undefined) sizes = []; // tail consumed off-cycle; reshuffle next round
  }
  return sequence;
}

// --- D. Carry-over and contamination -----------------------------------------

export interface BlockOutcome {
  blockLabel: string;
  mean: number;
  /** Mean of the outcome measured during the washout following this block. */
  washoutMean?: number;
}

export interface CarryoverCheck {
  suspected: boolean;
  detail: string;
}

/** Carry-over threshold: a washout still holding >=25% of the gap between the surrounding block means suggests the previous condition had not decayed. Below a quarter, personal-data noise makes the distinction meaningless. Heuristic — no power calculation behind a quarter. */
export const CARRYOVER_SHARE_THRESHOLD = 0.25;

/**
 * Detects hangover between crossover blocks: for each pair of consecutive blocks
 * with a washout measurement after the first, how much of the block-to-block
 * separation the washout level retained — share = (washoutMean − nextMean) /
 * (prevMean − nextMean). Near 1 says no decay, near 0 says clean; only shares up
 * to 1 count, because a washout beyond the previous block's own mean is rebound,
 * not this condition decaying. Tied pairs are unattributable and skipped; with no
 * washout measurements at all the result says checking is impossible rather than
 * pretending everything is fine.
 */
export function detectCarryover(blockOutcomes: readonly BlockOutcome[]): CarryoverCheck {
  if (blockOutcomes.length < 2) return { suspected: false, detail: "Carry-over needs at least two blocks to compare." };
  const flagged: string[] = [];
  let examinable = 0;
  for (let i = 0; i + 1 < blockOutcomes.length; i += 1) {
    const prev = blockOutcomes[i]!;
    const next = blockOutcomes[i + 1]!;
    if (prev.washoutMean === undefined || !Number.isFinite(prev.washoutMean)) continue;
    if (!Number.isFinite(prev.mean) || !Number.isFinite(next.mean)) continue;
    const separation = prev.mean - next.mean;
    if (Math.abs(separation) < 1e-12) continue;
    examinable += 1;
    const retainedShare = (prev.washoutMean - next.mean) / separation;
    if (retainedShare >= CARRYOVER_SHARE_THRESHOLD && retainedShare <= 1) flagged.push(`The washout after "${prev.blockLabel}" kept ${Math.round(retainedShare * 100)}% of the gap to "${next.blockLabel}" — the previous condition had not fully decayed.`);
  }
  if (examinable === 0) return { suspected: false, detail: "No washout measurements were provided, so carry-over cannot be checked." };
  if (flagged.length === 0) return { suspected: false, detail: "Every washout sat closer to the next block than the previous one — no carry-over suspected." };
  return { suspected: true, detail: flagged.join(" ") };
}

export interface ContaminationCheck {
  contaminatedDates: string[];
  /** Contaminated dates as a share of recorded session days. */
  share: number;
  verdict: string;
}

/**
 * Detects sessions that blur the two conditions: a day recording BOTH conditions'
 * labels, or any session carrying a condition label on a day the design assigns
 * none (washout/baseline). Label matching is exact against `conditionA.label` /
 * `conditionB.label` — nothing inferred from free text, matching calendar.ts.
 */
export function detectContamination(
  sessions: readonly { date: string; conditionLabelsSeen: readonly string[] }[],
  design: Pick<ExperimentDesign, "conditionA" | "conditionB" | "assignments">,
): ContaminationCheck {
  const labelA = design.conditionA.label.trim();
  const labelB = design.conditionB.label.trim();
  const nullConditionDates = new Set(design.assignments.filter((a) => a.condition === null).map((a) => a.date));

  const contaminatedDates = new Set<string>();
  for (const session of sessions) {
    const seen = new Set(session.conditionLabelsSeen.map((label) => label.trim()));
    if ((seen.has(labelA) && seen.has(labelB)) || (nullConditionDates.has(session.date) && (seen.has(labelA) || seen.has(labelB)))) {
      contaminatedDates.add(session.date);
    }
  }

  const dates = [...contaminatedDates].sort();
  const share = sessions.length > 0 ? dates.length / sessions.length : 0;
  const verdict =
    dates.length === 0
      ? "No session mixed the two conditions' behaviours, and no condition activity landed on a no-condition day."
      : `${dates.length} of ${sessions.length} recorded session days show behaviour from both conditions (or from either on a no-condition day) — those days cannot tell the conditions apart.`;
  return { contaminatedDates: dates, share, verdict };
}

// --- E. Adherence trajectories -----------------------------------------------

export interface AdherenceTrajectoryPoint {
  date: string;
  followed: boolean;
}

export interface AdherenceTrajectory {
  weeklyRate: number[];
  /** Least-squares slope of the weekly rates; NaN with fewer than two weeks. */
  slopePerWeek: number;
  observedRate: number;
  /** Projection to the planned end via stopping.ts's optimistic convention (every remaining day captured); equals observedRate when no horizon is given. */
  projectedFinal: number;
  reading: string;
}

/** Weekly trajectory plus projection; weeks with no assigned days are skipped rather than scored as 0 — an empty week is missing structure, not failed adherence. */
export function adherenceTrajectory(
  assignedDays: readonly AdherenceTrajectoryPoint[],
  options: { adherenceFloor?: number; horizonDays?: number } = {},
): AdherenceTrajectory {
  if (assignedDays.length === 0) throw new Error("adherenceTrajectory needs at least one assigned day.");
  const floor = options.adherenceFloor ?? DEFAULT_ADHERENCE_FLOOR;
  const horizon = options.horizonDays;
  if (horizon !== undefined && horizon < assignedDays.length) throw new Error(`horizonDays (${horizon}) cannot be below the ${assignedDays.length} days already recorded.`);

  const sorted = [...assignedDays].sort((a, b) => a.date.localeCompare(b.date));
  const start = sorted[0]!.date;
  const buckets = new Map<number, { total: number; followed: number }>();
  let followedTotal = 0;
  for (const day of sorted) {
    const week = Math.floor(daysBetween(start, day.date) / 7);
    const bucket = buckets.get(week) ?? { total: 0, followed: 0 };
    bucket.total += 1;
    if (day.followed) {
      bucket.followed += 1;
      followedTotal += 1;
    }
    buckets.set(week, bucket);  }

  const weeks = [...buckets.keys()].sort((a, b) => a - b);
  const weeklyRate = weeks.map((week) => buckets.get(week)!.followed / buckets.get(week)!.total);
  const slopePerWeek = slope(weeks, weeklyRate);
  const observedRate = followedTotal / sorted.length;
  const remaining = horizon !== undefined ? horizon - sorted.length : 0;
  const projectedFinal = horizon !== undefined ? (followedTotal + remaining) / horizon : observedRate;

  const pct = (value: number): string => `${(value * 100).toFixed(0)}%`;
  const trendWord =
    !Number.isFinite(slopePerWeek) ? "flat" : slopePerWeek > 0.01 ? "rising" : slopePerWeek < -0.01 ? "falling" : "roughly flat";
  const trendDetail = Number.isFinite(slopePerWeek) ? ` (${slopePerWeek >= 0 ? "+" : ""}${slopePerWeek.toFixed(2)} per week)` : "";
  const reading =
    horizon === undefined
      ? `Adherence so far is ${pct(observedRate)} with a ${trendWord} weekly trend${trendDetail}; give a planned length to project whether it reaches the ${pct(floor)} floor.`
      : projectedFinal >= floor
        ? `Adherence so far is ${pct(observedRate)}, trending ${trendWord}. Even holding there, the run is projected to finish at ${pct(projectedFinal)} — above the ${pct(floor)} floor, so the shortfall looks recoverable.`
        : `Adherence so far is ${pct(observedRate)}, trending ${trendWord}. Even capturing every remaining assigned day lands the run at ${pct(projectedFinal)} — unlikely to reach the ${pct(floor)} floor.`;
  return { weeklyRate, slopePerWeek, observedRate, projectedFinal, reading };
}
