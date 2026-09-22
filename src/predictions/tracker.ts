/**
 * Prediction outcome ledger.
 *
 * `model.ts` decides whether a model may be *shown*; this ledger answers the
 * question that gate cannot: once a forecast was issued to the user, what
 * actually happened? Recording every prediction verbatim and attaching the
 * observed value when its target date arrives turns "the model looked good in
 * validation" into "here is how wrong it has been, on average, for you".
 *
 * Three honesty rules shape the API:
 *
 *  1. Scores are computed over RESOLVED entries only. An unresolved forecast
 *     has no error yet, and folding it in as a zero would flatter or damn the
 *     model for data that does not exist.
 *  2. Below {@link MIN_RESOLVED_FOR_SCORES} resolved entries the report
 *     carries nulls rather than numbers. Four outcomes cannot support an MAE
 *     claim; showing one would be theatre.
 *  3. A failed resolve never mutates anything. Persistence is write-through:
 *     the adapter is updated before memory commits, so a rejected outcome —
 *     unknown id, conflicting re-resolve, failed save — leaves both the
 *     in-memory list and the stored snapshot exactly as they were.
 */

import { hash128 } from "../events/hash.js";

/** One issued prediction, carried verbatim until its outcome arrives. */
export interface PredictionRecord {
  /** Stable, content-derived id (`pred-<16 hex>`), deterministic per issue order. */
  id: string;
  targetMetricId: string;
  predictedValue: number;
  /** Local calendar date (YYYY-MM-DD) the prediction is for. */
  targetDate: string;
  /** How far ahead the forecast was made, in days. */
  horizonDays: number;
  /** ISO-8601 instant the prediction was issued. */
  issuedAt: string;
  /** Which model produced it, so scores can be split by model generation. */
  modelTag: string;
  /** The observed value, attached by {@link PredictionOutcomeLedger.resolve}; null while pending. */
  outcome: ResolvedOutcome | null;
}

export interface ResolvedOutcome {
  observedValue: number;
  /** ISO-8601 instant the outcome was attached. */
  resolvedAt: string;
  /**
   * The interval the model quoted around this prediction, when it quoted one.
   * Bounds are absolute values (not offsets from the prediction) so coverage
   * can be checked without knowing the model again.
   */
  interval?: { low: number; high: number } | null;
}

export interface RecordPredictionInput {
  targetMetricId: string;
  predictedValue: number;
  targetDate: string;
  horizonDays: number;
  /** Optional; defaults to the wall clock at record time. */
  issuedAt?: string;
  /** Optional label of the issuing model; defaults to `"unknown"`. */
  modelTag?: string;
}

export interface ResolveOutcomeInput {
  observedValue: number;
  resolvedAt?: string;
  interval?: { low: number; high: number } | null;
}

export interface PredictionLedgerSnapshot {
  version: 1;
  records: PredictionRecord[];
}

/**
 * Pluggable persistence, mirroring `InsightHistoryAdapter`: load returns null
 * when nothing is stored, save replaces everything. The ledger is small
 * (one row per issued forecast), so replace-all stays simpler and safer than
 * incremental writes.
 */
export interface PredictionLedgerAdapter {
  load(): Promise<PredictionLedgerSnapshot | null>;
  save(snapshot: PredictionLedgerSnapshot): Promise<void>;
}

export interface LedgerScoreReport {
  /** How many RESOLVED entries the score is computed over (after filters). */
  n: number;
  /** Number of target metrics represented in the resolved sample. */
  metricCount: number;
  /** Mean |predicted − observed|; null below {@link MIN_RESOLVED_FOR_SCORES}. */
  mae: number | null;
  /** Mean (predicted − observed); positive = systematically high. Null below the minimum. */
  bias: number | null;
  /**
   * Share of resolved entries whose observed value fell inside the interval
   * quoted at resolve time; null when fewer than the minimum carry intervals,
   * so a single lucky hit can never be shown as "100% coverage".
   */
  withinIntervalShare: number | null;
}

/**
 * Fewer resolved forecasts than this and every score is an honest null.
 * Matches the smallest `minSampleForInsight` in the metric catalogue's
 * spirit: a number built from four points is noise wearing a label.
 */
export const MIN_RESOLVED_FOR_SCORES = 5;

const LOCAL_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function requireLocalDate(value: unknown, name: string): string {
  if (typeof value !== "string" || !LOCAL_DATE_RE.test(value)) {
    throw new Error(`Prediction ledger: ${name} must be YYYY-MM-DD (received "${String(value)}")`);
  }
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year!, month! - 1, day!));
  if (parsed.toISOString().slice(0, 10) !== value) {
    throw new Error(`Prediction ledger: ${name} must be a real calendar date (received "${value}")`);
  }
  return value;
}

function requireInstant(value: unknown, name: string): string {
  const text = requireNonEmpty(value, name);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(text) || !Number.isFinite(Date.parse(text))) {
    throw new Error(`Prediction ledger: ${name} must be a parseable ISO-8601 instant`);
  }
  return text;
}

function cloneOutcome(outcome: ResolvedOutcome | null): ResolvedOutcome | null {
  if (!outcome) return null;
  return {
    ...outcome,
    ...(outcome.interval ? { interval: { ...outcome.interval } } : {}),
  };
}

function cloneRecord(record: PredictionRecord): PredictionRecord {
  return { ...record, outcome: cloneOutcome(record.outcome) };
}

function requireFinite(value: number, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`Prediction ledger: ${name} must be a finite number (received ${String(value)})`);
  }
  return value;
}

function requireNonEmpty(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Prediction ledger: ${name} must be a non-empty string`);
  }
  return value;
}

/** Structural equality — a re-resolve carries a *new* interval object, so identity would lie. */
function sameOutcome(a: ResolvedOutcome, b: ResolvedOutcome): boolean {
  const aInterval = a.interval ?? null;
  const bInterval = b.interval ?? null;
  if ((aInterval === null) !== (bInterval === null)) return false;
  return (
    a.observedValue === b.observedValue &&
    a.resolvedAt === b.resolvedAt &&
    (aInterval === null || (aInterval.low === bInterval!.low && aInterval.high === bInterval!.high))
  );
}

/** In-memory adapter, used by tests — mirrors `createMemoryInsightHistoryAdapter`. */
export function createMemoryPredictionLedgerAdapter(): PredictionLedgerAdapter {
  let snapshot: PredictionLedgerSnapshot | null = null;
  return {
    async load() {
      return snapshot ? { version: 1, records: snapshot.records.map(cloneRecord) } : null;
    },
    async save(next) {
      snapshot = { version: 1, records: next.records.map(cloneRecord) };
    },
  };
}

export class PredictionOutcomeLedger {
  private records: PredictionRecord[] = [];
  private loaded = false;
  private readonly adapter: PredictionLedgerAdapter | null;

  constructor(adapter?: PredictionLedgerAdapter) {
    this.adapter = adapter ?? null;
  }

  /** Pulls persisted records into memory once; safe to call repeatedly. */
  async load(): Promise<void> {
    if (this.loaded || !this.adapter) return;
    const stored = await this.adapter.load();
    if (stored && stored.version === 1 && Array.isArray(stored.records)) {
      this.records = stored.records.map(cloneRecord);
    }
    this.loaded = true;
  }

  private async ensureLoaded(): Promise<void> {
    await this.load();
  }

  /** Snapshot with defensive copies, so callers cannot mutate live state. */
  private snapshotWith(records: PredictionRecord[]): PredictionLedgerSnapshot {
    return { version: 1, records: records.map(cloneRecord) };
  }

  /**
   * Issues a prediction. Write-through like the audit log: the adapter is
   * updated before memory commits, so a failed save leaves both consistent
   * and the caller sees the error instead of a silently unpersisted record.
   */
  async record(input: RecordPredictionInput): Promise<PredictionRecord> {
    await this.ensureLoaded();
    const targetMetricId = requireNonEmpty(input.targetMetricId, "targetMetricId");
    const predictedValue = requireFinite(input.predictedValue, "predictedValue");
    const targetDate = requireLocalDate(input.targetDate, "targetDate");
    if (!Number.isInteger(input.horizonDays) || input.horizonDays < 1) {
      throw new Error(`Prediction ledger: horizonDays must be a positive integer (received ${String(input.horizonDays)})`);
    }
    const issuedAt = input.issuedAt === undefined ? new Date().toISOString() : requireInstant(input.issuedAt, "issuedAt");
    const modelTag = input.modelTag === undefined ? "unknown" : requireNonEmpty(input.modelTag, "modelTag");

    // Sequence-numbered content hash: deterministic, and distinct even when
    // two identical forecasts are issued back-to-back.
    const seq = this.records.length + 1;
    const id = `pred-${hash128(`${seq}:${targetMetricId}:${input.targetDate}:${predictedValue}:${issuedAt}:${modelTag}`).slice(0, 16)}`;
    const candidate: PredictionRecord = {
      id,
      targetMetricId,
      predictedValue,
      targetDate,
      horizonDays: input.horizonDays,
      issuedAt,
      modelTag,
      outcome: null,
    };

    if (this.adapter) await this.adapter.save(this.snapshotWith([...this.records, candidate]));
    this.records.push(candidate);
    return cloneRecord(candidate);
  }

  /**
   * Attaches the observed outcome to a prediction.
   *
   * Idempotent-guarded: resolving again with the identical payload returns
   * the existing record untouched; a *conflicting* payload throws naming the
   * id — silently overwriting an outcome would rewrite history, and history
   * is the only thing this ledger exists to keep. Unknown ids throw before
   * any mutation; persistence failures leave memory unchanged because the
   * adapter write happens first.
   */
  async resolve(id: string, outcome: ResolveOutcomeInput): Promise<PredictionRecord> {
    await this.ensureLoaded();
    const observedValue = requireFinite(outcome.observedValue, "observedValue");
    const resolvedAt =
      outcome.resolvedAt === undefined ? new Date().toISOString() : requireInstant(outcome.resolvedAt, "resolvedAt");

    const index = this.records.findIndex((record) => record.id === id);
    if (index < 0) {
      throw new Error(`Prediction ledger: unknown prediction id "${id}" (ledger holds ${this.records.length} record(s))`);
    }
    const existing = this.records[index]!;
    let interval: { low: number; high: number } | null = null;
    if (outcome.interval != null) {
      const low = requireFinite(outcome.interval.low, "interval.low");
      const high = requireFinite(outcome.interval.high, "interval.high");
      if (low > high) {
        throw new Error(`Prediction ledger: interval.low (${low}) must be <= interval.high (${high})`);
      }
      interval = { low, high };
    }
    if (Date.parse(resolvedAt) < Date.parse(existing.issuedAt)) {
      throw new Error(
        `Prediction ledger: resolvedAt ${resolvedAt} cannot be before issuedAt ${existing.issuedAt}`,
      );
    }
    const nextOutcome: ResolvedOutcome =
      interval === null ? { observedValue, resolvedAt } : { observedValue, resolvedAt, interval };
    if (existing.outcome) {
      if (sameOutcome(existing.outcome, nextOutcome)) return cloneRecord(existing);
      throw new Error(
        `Prediction ledger: prediction "${id}" was already resolved at ${existing.outcome.resolvedAt} with observed ${existing.outcome.observedValue}; refusing the conflicting outcome`,
      );
    }

    const updated: PredictionRecord = { ...existing, outcome: nextOutcome };
    const nextRecords = [...this.records];
    nextRecords[index] = updated;
    if (this.adapter) await this.adapter.save(this.snapshotWith(nextRecords));
    this.records = nextRecords;
    return cloneRecord(updated);
  }

  /**
   * Defensive copies of every record, oldest first. `resolvedOnly` narrows to
   * entries whose outcome has arrived; `targetMetricId` narrows to one metric.
   */
  list(filter: { targetMetricId?: string; resolvedOnly?: boolean } = {}): PredictionRecord[] {
    const matching = this.records.filter(
      (record) =>
        (!filter.targetMetricId || record.targetMetricId === filter.targetMetricId) &&
        (!filter.resolvedOnly || record.outcome !== null),
    );
    return matching.map(cloneRecord);
  }

  size(): number {
    return this.records.length;
  }

  /**
   * Accuracy of the predictions that have met reality. Over RESOLVED entries
   * only, with honest nulls below {@link MIN_RESOLVED_FOR_SCORES}; `since`
   * (an ISO instant) restricts to outcomes resolved after that moment, so a
   * UI can ask "how has the model done lately?" without re-fitting anything.
   */
  scores(opts: { since?: string; targetMetricId?: string } = {}): LedgerScoreReport {
    const sinceMs = opts.since === undefined ? null : Date.parse(requireInstant(opts.since, "since"));
    const resolved = this.records.filter((record) => {
      if (!record.outcome) return false;
      if (opts.targetMetricId && record.targetMetricId !== opts.targetMetricId) return false;
      if (sinceMs === null) return true;
      const at = Date.parse(record.outcome.resolvedAt);
      return !Number.isNaN(at) && at >= sinceMs;
    });

    const n = resolved.length;
    const metricCount = new Set(resolved.map((record) => record.targetMetricId)).size;
    if (n < MIN_RESOLVED_FOR_SCORES) {
      return { n, metricCount, mae: null, bias: null, withinIntervalShare: null };
    }

    // Absolute error only has a coherent unit within one target metric. A
    // global ledger may contain percentages, minutes, kilograms and counts;
    // averaging those together would produce a precise-looking nonsense unit.
    let mae: number | null = null;
    let bias: number | null = null;
    if (metricCount <= 1) {
      let absoluteError = 0;
      let signedError = 0;
      for (const record of resolved) {
        const error = record.predictedValue - record.outcome!.observedValue;
        absoluteError += Math.abs(error);
        signedError += error;
      }
      mae = absoluteError / n;
      bias = signedError / n;
    }

    const withInterval = resolved.filter((record) => record.outcome!.interval !== undefined && record.outcome!.interval !== null);
    let withinIntervalShare: number | null = null;
    if (withInterval.length >= MIN_RESOLVED_FOR_SCORES) {
      const covered = withInterval.filter(
        (record) => record.outcome!.observedValue >= record.outcome!.interval!.low && record.outcome!.observedValue <= record.outcome!.interval!.high,
      ).length;
      withinIntervalShare = covered / withInterval.length;
    }

    return { n, metricCount, mae, bias, withinIntervalShare };
  }
}
