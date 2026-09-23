/**
 * Confidence-grade calibration ledger.
 *
 * Every finding Pulse publishes carries a confidence grade, and grades are
 * promises: "moderate" claims must hold up more often than "low" ones, and
 * "low" more often than "very-low". Nothing else in the system checks that
 * promise. This ledger does: whenever a graded claim resolves — because a
 * later scan reversed it, an experiment confirmed it, or the evidence simply
 * ended unclear — the resolution is recorded against the grade it was issued
 * at, and the ledger maintains the reliability table per grade.
 *
 * From that table it derives the two things honesty requires:
 *   - monotonicity violations: a higher grade holding LESS often than a
 *     lower one means the grading is upside-down somewhere, which the UI has
 *     no business hiding behind a pooled average;
 *   - one overall calibration score: how consistently the grade ladder
 *     orders reality, comparable pairwise across grades with enough
 *     resolutions to compare.
 *
 * Durable by design: records are written through an optional adapter so the
 * ledger survives restarts, exactly like insight history and the event
 * store. Without an adapter it still works — it just lives for the lifetime
 * of the process.
 */

import { hash128 } from "../events/hash.js";

/** The grade ladder, weakest first. Order IS semantics here. */
export type ConfidenceGrade = "very-low" | "low" | "moderate" | "high";

export const CONFIDENCE_GRADES: readonly ConfidenceGrade[] = ["very-low", "low", "moderate", "high"];

/** How a claim ultimately resolved once enough evidence accumulated. */
export type ClaimResolution = "held" | "reversed" | "unclear";

export const CLAIM_RESOLUTIONS: readonly ClaimResolution[] = ["held", "reversed", "unclear"];

export interface CalibrationRecordInput {
  grade: ConfidenceGrade;
  claimId: string;
  resolvedAs: ClaimResolution;
  /** When the resolution was observed (ISO timestamp). */
  at: string;
}

export interface CalibrationRecord extends CalibrationRecordInput {
  id: string;
}

export interface CalibrationSnapshot {
  version: 1;
  records: CalibrationRecord[];
}

/** Pluggable persistence, mirroring the insight-history adapter contract. */
export interface CalibrationAdapter {
  load(): Promise<CalibrationSnapshot | null>;
  save(snapshot: CalibrationSnapshot): Promise<void>;
}

/** Reliability of one grade: of the claims issued at it, how did they resolve? */
export interface GradeReliability {
  grade: ConfidenceGrade;
  issued: number;
  held: number;
  reversed: number;
  unclear: number;
  /** held / issued; NaN while nothing was issued at this grade. */
  holdRate: number;
}

/**
 * One inversion of the grade ladder: `strongerGrade` was promised to hold at
 * least as often as `weakerGrade`, and held less often. Both grades had at
 * least the minimum-n guard of resolutions before the comparison was made.
 */
export interface CalibrationViolation {
  weakerGrade: ConfidenceGrade;
  strongerGrade: ConfidenceGrade;
  weakerHoldRate: number;
  strongerHoldRate: number;
}

export interface CalibrationReport {
  /** Per-grade reliability, weakest grade first. */
  table: GradeReliability[];
  violations: CalibrationViolation[];
  /**
   * Overall calibration score in [0, 1]: the fraction of comparable grade
   * pairs whose hold rates order correctly (higher grade ≥ lower grade).
   * Null when no pair clears the minimum-n guard — an unorderable ladder
   * says nothing, and pretending otherwise would be the dishonest kind of
   * precision.
   */
  score: number | null;
  reading: string;
}

export interface CalibrationAnalysisOptions {
  /**
   * Minimum resolutions a grade needs before it enters comparisons. Small
   * cells flip hold rates wildly; ordering claims built on them would flag
   * violations that are pure noise. Default 5.
   */
  minimumPerGrade?: number;
}

const SNAPSHOT_VERSION = 1 as const;
/** Tolerance for calling two hold rates different (guards float dust only). */
const RATE_EPSILON = 1e-9;

function gradeRank(grade: ConfidenceGrade): number {
  const index = CONFIDENCE_GRADES.indexOf(grade);
  if (index < 0) throw new Error(`Unknown confidence grade: ${String(grade)}`);
  return index;
}

function validateRecord(input: CalibrationRecordInput): void {
  if (!CONFIDENCE_GRADES.includes(input.grade)) {
    throw new Error(`Unknown confidence grade: ${String(input.grade)}`);
  }
  if (!CLAIM_RESOLUTIONS.includes(input.resolvedAs)) {
    throw new Error(`Unknown claim resolution: ${String(input.resolvedAs)}`);
  }
  if (typeof input.claimId !== "string" || input.claimId.trim() === "") {
    throw new Error("claimId must be a non-empty string");
  }
  if (typeof input.at !== "string" || !Number.isFinite(Date.parse(input.at))) {
    throw new Error(`at must be a parseable timestamp, received: ${String(input.at)}`);
  }
}

export class CalibrationLedger {
  private records: CalibrationRecord[] = [];
  private readonly resolvedClaimIds: Set<string>;
  private readonly adapter: CalibrationAdapter | null;

  constructor(adapter?: CalibrationAdapter) {
    this.adapter = adapter ?? null;
    this.resolvedClaimIds = new Set(this.records.map((record) => record.claimId));
  }

  async load(): Promise<void> {
    if (!this.adapter) return;
    const snapshot = await this.adapter.load();
    if (snapshot && snapshot.version === SNAPSHOT_VERSION && Array.isArray(snapshot.records)) {
      this.records = [...snapshot.records];
      // A restored record counts as resolved, so a reload that replays the
      // whole boot cannot double-count a claim's resolution.
      this.resolvedClaimIds.clear();
      for (const record of this.records) this.resolvedClaimIds.add(record.claimId);
    }
  }

  async persist(): Promise<void> {
    if (!this.adapter) return;
    await this.adapter.save(this.snapshot());
  }

  /**
   * Records a claim's resolution. A claim resolves ONCE: if `claimId` was
   * already resolved, the later call is ignored — the first observation of
   * an outcome is the outcome, and letting a replayed sync overwrite it
   * would let whichever process ran last decide the truth.
   */
  record(input: CalibrationRecordInput): void {
    validateRecord(input);
    if (this.resolvedClaimIds.has(input.claimId)) return;

    const record: CalibrationRecord = {
      ...input,
      id: `cal-${hash128(`${input.claimId}:${input.grade}:${input.resolvedAs}:${input.at}`).slice(0, 12)}`,
    };
    this.records.push(record);
    this.resolvedClaimIds.add(record.claimId);
  }

  /** Defensive copy of every recorded resolution, oldest first. */
  listRecords(): CalibrationRecord[] {
    return this.records.map((record) => ({ ...record }));
  }

  /**
   * Privacy primitive: remove resolutions for claims whose supporting evidence
   * was deleted, then rebuild the de-duplication index from what remains.
   */
  pruneByClaimIds(claimIds: ReadonlySet<string>): number {
    const before = this.records.length;
    this.records = this.records.filter((record) => !claimIds.has(record.claimId));
    this.resolvedClaimIds.clear();
    for (const record of this.records) this.resolvedClaimIds.add(record.claimId);
    return before - this.records.length;
  }

  size(): number {
    return this.records.length;
  }

  snapshot(): CalibrationSnapshot {
    return { version: SNAPSHOT_VERSION, records: this.listRecords() };
  }

  /** Per-grade reliability table, weakest grade first. */
  table(): GradeReliability[] {
    return CONFIDENCE_GRADES.map((grade) => {
      const rows = this.records.filter((record) => record.grade === grade);
      const held = rows.filter((row) => row.resolvedAs === "held").length;
      const reversed = rows.filter((row) => row.resolvedAs === "reversed").length;
      const unclear = rows.filter((row) => row.resolvedAs === "unclear").length;
      return {
        grade,
        issued: rows.length,
        held,
        reversed,
        unclear,
        holdRate: rows.length > 0 ? held / rows.length : NaN,
      };
    });
  }

  /**
   * Monotonicity violations across every pair of grades that each clear the
   * minimum-n guard. All pairs, not just adjacent ones: a dip mid-ladder
   * shows up either way, but "high < very-low" is a different failure than
   * "high < moderate" and the reader deserves to see which.
   */
  violations(options: CalibrationAnalysisOptions = {}): CalibrationViolation[] {
    const minimumPerGrade = Math.max(1, options.minimumPerGrade ?? 5);
    const table = this.table();
    const violations: CalibrationViolation[] = [];
    for (let weaker = 0; weaker < table.length; weaker += 1) {
      for (let stronger = weaker + 1; stronger < table.length; stronger += 1) {
        const weakRow = table[weaker]!;
        const strongRow = table[stronger]!;
        if (weakRow.issued < minimumPerGrade || strongRow.issued < minimumPerGrade) continue;
        if (strongRow.holdRate < weakRow.holdRate - RATE_EPSILON) {
          violations.push({
            weakerGrade: weakRow.grade,
            strongerGrade: strongRow.grade,
            weakerHoldRate: weakRow.holdRate,
            strongerHoldRate: strongRow.holdRate,
          });
        }
      }
    }
    return violations.sort(
      (a, b) =>
        gradeRank(b.weakerGrade) + gradeRank(b.strongerGrade) -
        (gradeRank(a.weakerGrade) + gradeRank(a.strongerGrade)),
    );
  }

  /**
   * Overall calibration score: pairwise ordering concordance of hold rates
   * across grades clearing the minimum-n guard. 1 means every comparable
   * pair orders correctly, 0 means the ladder is fully inverted, null means
   * no pair was comparable yet.
   */
  score(options: CalibrationAnalysisOptions = {}): number | null {
    const minimumPerGrade = Math.max(1, options.minimumPerGrade ?? 5);
    const table = this.table();
    let comparable = 0;
    let correct = 0;
    for (let weaker = 0; weaker < table.length; weaker += 1) {
      for (let stronger = weaker + 1; stronger < table.length; stronger += 1) {
        const weakRow = table[weaker]!;
        const strongRow = table[stronger]!;
        if (weakRow.issued < minimumPerGrade || strongRow.issued < minimumPerGrade) continue;
        comparable += 1;
        if (strongRow.holdRate >= weakRow.holdRate - RATE_EPSILON) correct += 1;
      }
    }
    return comparable === 0 ? null : correct / comparable;
  }

  /** Table, violations, score and a plain-language reading in one call. */
  report(options: CalibrationAnalysisOptions = {}): CalibrationReport {
    const table = this.table();
    const violations = this.violations(options);
    const score = this.score(options);
    const resolved = this.records.length;

    const parts: string[] = [
      `${resolved} resolved claim${resolved === 1 ? "" : "s"} across ${table.filter((row) => row.issued > 0).length} of ${table.length} grades.`,
    ];
    for (const row of table) {
      if (row.issued === 0) continue;
      parts.push(`${row.grade}: ${row.held}/${row.issued} held (${(row.holdRate * 100).toFixed(0)}%), ${row.reversed} reversed, ${row.unclear} unclear.`);
    }
    if (score === null) parts.push("Not enough resolved claims to order the grade ladder yet.");
    else parts.push(`Grade-ladder ordering score ${(score * 100).toFixed(0)}%.`);
    if (violations.length > 0) {
      parts.push(
        `MONOTONICITY VIOLATION${violations.length === 1 ? "" : "S"}: ${violations
          .map((v) => `${v.strongerGrade} (${(v.strongerHoldRate * 100).toFixed(0)}%) holds less often than ${v.weakerGrade} (${(v.weakerHoldRate * 100).toFixed(0)}%)`)
          .join("; ")}.`,
      );
    }
    return { table, violations, score, reading: parts.join(" ") };
  }
}

/** In-memory adapter, used by tests — mirrors the insight-history memory adapter. */
export function createMemoryCalibrationAdapter(): CalibrationAdapter {
  let snapshot: CalibrationSnapshot | null = null;
  return {
    async load() {
      return snapshot;
    },
    async save(next) {
      snapshot = next;
    },
  };
}
