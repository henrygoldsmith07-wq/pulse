/**
 * The Forq Outcome Ledger â€” one immutable record per planned meal.
 *
 * The loop it closes: PLAN â†’ RECOMMEND â†’ SHOP â†’ PURCHASE â†’ COOK/SKIP/
 * SUBSTITUTE â†’ EAT â†’ LEFTOVERS â†’ USE/WASTE â†’ MEASURE â†’ LEARN â†’ next
 * RECOMMENDATION. A record is created the moment a meal is planned, and its
 * sections fill in as reality reports back over the following days.
 *
 * Immutability contract, deliberately identical in spirit to the prediction
 * outcome ledger: a section may be written exactly once. Writing it again
 * with an identical payload is an idempotent no-op; writing it with anything
 * different throws naming the id â€” because silently overwriting what
 * actually happened would rewrite history, and history is the only thing
 * this ledger exists to keep.
 *
 * Sections are independent: a meal that was skipped never gets purchase or
 * execution data, and that absence is itself the outcome. Nothing is
 * inferred or back-filled here â€” inference belongs to the insights layer,
 * which must see gaps as gaps.
 */

import { hash128 } from "../events/hash.js";

/** Why the recommender put this meal forward. Closed set, validated at the boundary. */
export type RecommendationReason =
  | "uses-expiring-food"
  | "pantry-first"
  | "low-cost"
  | "preferred-recipe"
  | "batch-cook"
  | "planned-leftover"
  | "quick-win"
  | "new-recipe";

export const RECOMMENDATION_REASONS: readonly RecommendationReason[] = [
  "uses-expiring-food",
  "pantry-first",
  "low-cost",
  "preferred-recipe",
  "batch-cook",
  "planned-leftover",
  "quick-win",
  "new-recipe",
];

export interface RecommendationSection {
  /** Who put it forward â€” "forq" today, room for other planners tomorrow. */
  source: string;
  reasons: readonly RecommendationReason[];
  predictedCost?: number;
  predictedTime?: number;
}

export interface ExecutionSection {
  cooked: boolean;
  substituted: boolean;
  skipped: boolean;
  actualCookMinutes?: number;
}

export interface PurchaseSection {
  requiredItems: number;
  purchasedItems: number;
  alreadyOwnedItems: number;
  actualCost?: number;
}

export interface LeftoversSection {
  portionsCreated: number;
  portionsConsumed: number;
  portionsWasted: number;
}

export interface WasteSection {
  grams: number;
  estimatedCost?: number;
}

export interface FeedbackSection {
  rating: 1 | 2 | 3 | 4 | 5;
  makeAgain: boolean;
}

export interface ForqOutcomeRecord {
  id: string;
  plannedAt: string;
  /** The local date the meal was planned for. */
  date: string;
  recipeId: string;
  slot?: "breakfast" | "lunch" | "dinner" | "snack";
  recommendation: RecommendationSection;
  execution?: ExecutionSection;
  purchase?: PurchaseSection;
  leftovers?: LeftoversSection;
  waste?: WasteSection;
  feedback?: FeedbackSection;
}

// --- write payloads (each section's immutable once-set input) ----------------

export type PlanInput = Pick<ForqOutcomeRecord, "date" | "recipeId"> & {
  plannedAt?: string;
  id?: string;
  slot?: ForqOutcomeRecord["slot"];
} & { recommendation: RecommendationSection };

export function requireFinite(value: number | undefined, label: string, opts: { min?: number } = {}): number {
  if (value === undefined || !Number.isFinite(value)) throw new Error(`Outcome ledger: ${label} must be a finite number`);
  if (opts.min !== undefined && value < opts.min) throw new Error(`Outcome ledger: ${label} must be >= ${opts.min}`);
  return value;
}

function validateRecommendation(recommendation: RecommendationSection): void {
  if (!recommendation.source || typeof recommendation.source !== "string") {
    throw new Error("Outcome ledger: recommendation.source is required");
  }
  if (!Array.isArray(recommendation.reasons) || recommendation.reasons.length === 0) {
    throw new Error("Outcome ledger: every recommendation names at least one reason");
  }
  for (const reason of recommendation.reasons) {
    if (!RECOMMENDATION_REASONS.includes(reason)) {
      throw new Error(
        `Outcome ledger: unknown recommendation reason "${String(reason)}". Expected one of ${RECOMMENDATION_REASONS.join(", ")}.`,
      );
    }
  }
  if (recommendation.predictedCost !== undefined) requireFinite(recommendation.predictedCost, "predictedCost", { min: 0 });
  if (recommendation.predictedTime !== undefined) requireFinite(recommendation.predictedTime, "predictedTime", { min: 0 });
}

/** Same payload â‡’ same section; any difference is a conflict worth throwing about. */
function sameSection<T>(a: T | undefined, b: T): boolean {
  return a === undefined ? false : JSON.stringify(a) === JSON.stringify(b);
}

export interface ForqLedgerSnapshot {
  version: 1;
  records: ForqOutcomeRecord[];
}

export interface ForqOutcomeAdapter {
  load(): Promise<ForqLedgerSnapshot | null>;
  save(snapshot: ForqLedgerSnapshot): Promise<void>;
}

export class ForqOutcomeLedger {
  private records: ForqOutcomeRecord[] = [];
  private byId = new Map<string, ForqOutcomeRecord>();
  private seq = 1;

  constructor(private readonly adapter?: ForqOutcomeAdapter) {}

  async load(): Promise<void> {
    if (!this.adapter) return;
    const snapshot = await this.adapter.load();
    if (!snapshot) return;
    this.records = snapshot.records.map((record) => ({ ...record }));
    this.byId = new Map(this.records.map((record) => [record.id, record]));
    // Seq continues past any persisted id so new plans can never collide.
    const maxSeq = Math.max(0, ...this.records.map((r) => Number.parseInt(r.id.split("-")[0] ?? "0", 10) || 0));
    this.seq = maxSeq + 1;
  }

  private async commit(): Promise<void> {
    if (!this.adapter) return;
    await this.adapter.save({ version: 1, records: this.records.map((record) => ({ ...record })) });
  }

  private visible(record: ForqOutcomeRecord): ForqOutcomeRecord {
    return JSON.parse(JSON.stringify(record)) as ForqOutcomeRecord;
  }

  /**
   * Opens the outcome record for a planned meal. Planning the same meal for
   * the same date and slot again returns the existing record untouched;
   * planning it with a *different* recommendation is a conflict, because the
   * recommendation is the claim the rest of the loop will grade.
   */
  async plan(input: PlanInput): Promise<ForqOutcomeRecord> {
    await this.ensureLoaded();
    validateRecommendation(input.recommendation);
    if (!input.date) throw new Error("Outcome ledger: date is required");
    if (!input.recipeId) throw new Error("Outcome ledger: recipeId is required");
    const existing = this.findByIdOrKey(input.id, input);
    if (existing) {
      const same = sameSection(existing.recommendation, input.recommendation);
      if (!same) {
        throw new Error(`Outcome ledger: meal "${existing.id}" was already planned with a different recommendation`);
      }
      return this.visible(existing);
    }
    const id = input.id ?? this.nextId(input);
    const record: ForqOutcomeRecord = {
      id,
      plannedAt: input.plannedAt ?? new Date().toISOString(),
      date: input.date,
      recipeId: input.recipeId,
      ...(input.slot !== undefined ? { slot: input.slot } : {}),
      recommendation: structuredCopy(input.recommendation),
    };
    this.records.push(record);
    this.byId.set(id, record);
    await this.commit();
    return this.visible(record);
  }

  recordExecution(id: string, section: ExecutionSection): Promise<ForqOutcomeRecord> {
    return this.setSection(id, "execution", section, (record, value) => {
      if (value.skipped && value.cooked) {
        throw new Error(`Outcome ledger: meal "${record.id}" cannot be both cooked and skipped`);
      }
      if (value.actualCookMinutes !== undefined && !value.cooked) {
        throw new Error(`Outcome ledger: meal "${record.id}" has cook minutes but was not cooked`);
      }
      if (value.actualCookMinutes !== undefined) requireFinite(value.actualCookMinutes, "actualCookMinutes", { min: 0 });
    });
  }

  recordPurchase(id: string, section: PurchaseSection): Promise<ForqOutcomeRecord> {
    return this.setSection(id, "purchase", section, (_record, value) => {
      requireFinite(value.requiredItems, "requiredItems", { min: 0 });
      requireFinite(value.purchasedItems, "purchasedItems", { min: 0 });
      requireFinite(value.alreadyOwnedItems, "alreadyOwnedItems", { min: 0 });
      if (value.purchasedItems + value.alreadyOwnedItems !== value.requiredItems) {
        throw new Error(
          `Outcome ledger: purchased (${value.purchasedItems}) + already owned (${value.alreadyOwnedItems}) must equal required (${value.requiredItems})`,
        );
      }
      if (value.actualCost !== undefined) requireFinite(value.actualCost, "actualCost", { min: 0 });
    });
  }

  recordLeftovers(id: string, section: LeftoversSection): Promise<ForqOutcomeRecord> {
    return this.setSection(id, "leftovers", section, (_record, value) => {
      requireFinite(value.portionsCreated, "portionsCreated", { min: 0 });
      requireFinite(value.portionsConsumed, "portionsConsumed", { min: 0 });
      requireFinite(value.portionsWasted, "portionsWasted", { min: 0 });
      if (value.portionsConsumed + value.portionsWasted > value.portionsCreated) {
        throw new Error(
          `Outcome ledger: consumed (${value.portionsConsumed}) + wasted (${value.portionsWasted}) cannot exceed created (${value.portionsCreated})`,
        );
      }
    });
  }

  recordWaste(id: string, section: WasteSection): Promise<ForqOutcomeRecord> {
    return this.setSection(id, "waste", section, (_record, value) => {
      requireFinite(value.grams, "grams", { min: 0 });
      if (value.estimatedCost !== undefined) requireFinite(value.estimatedCost, "estimatedCost", { min: 0 });
    });
  }

  recordFeedback(id: string, section: FeedbackSection): Promise<ForqOutcomeRecord> {
    return this.setSection(id, "feedback", section, (_record, value) => {
      if (![1, 2, 3, 4, 5].includes(value.rating)) {
        throw new Error(`Outcome ledger: rating must be 1..5, got ${String(value.rating)}`);
      }
      if (typeof value.makeAgain !== "boolean") {
        throw new Error("Outcome ledger: makeAgain must be a boolean");
      }
    });
  }

  private async setSection<K extends keyof ForqOutcomeRecord>(
    id: string,
    key: K,
    value: NonNullable<ForqOutcomeRecord[K]>,
    extraChecks?: (record: ForqOutcomeRecord, value: NonNullable<ForqOutcomeRecord[K]>) => void,
  ): Promise<ForqOutcomeRecord> {
    await this.ensureLoaded();
    const record = this.byId.get(id);
    if (!record) {
      throw new Error(`Outcome ledger: unknown meal "${id}" (ledger holds ${this.records.length} record(s))`);
    }
    extraChecks?.(record, value);
    const current = record[key];
    if (current !== undefined) {
      if (sameSection(current, value)) return this.visible(record);
      throw new Error(`Outcome ledger: meal "${id}" already has an immutable ${String(key)} section; refusing the rewrite`);
    }
    (record as unknown as Record<string, unknown>)[key as string] = structuredCopy(value);
    try {
      await this.commit();
    } catch (error) {
      delete (record as unknown as Record<string, unknown>)[key as string];
      throw error;
    }
    return this.visible(record);
  }

  get(id: string): ForqOutcomeRecord | null {
    const record = this.byId.get(id);
    return record ? this.visible(record) : null;
  }

  list(filter: { recipeId?: string; from?: string; to?: string } = {}): ForqOutcomeRecord[] {
    return this.records
      .filter((r) => {
        if (filter.recipeId && r.recipeId !== filter.recipeId) return false;
        if (filter.from && r.date < filter.from) return false;
        if (filter.to && r.date > filter.to) return false;
        return true;
      })
      .map((r) => this.visible(r))
      .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  }

  get size(): number {
    return this.records.length;
  }

  private ensureLoaded(): Promise<void> {
    // load() is idempotent at the store level; ledger keeps its own guard.
    if (this.loadedOnce || !this.adapter) return Promise.resolve();
    this.loadedOnce = true;
    return this.load();
  }
  private loadedOnce = false;

  private nextId(input: PlanInput): string {
    const key = `${input.date}|${input.recipeId}|${input.slot ?? ""}`;
    return `${String(this.seq).padStart(5, "0")}-${hash128(key)}`;
  }

  private findByIdOrKey(id: string | undefined, input: PlanInput): ForqOutcomeRecord | undefined {
    if (id) return this.byId.get(id);
    const key = `${input.date}|${input.recipeId}|${input.slot ?? ""}`;
    return this.records.find((r) => r.id.endsWith(hash128(key)) && r.date === input.date && r.recipeId === input.recipeId);
  }
}

function structuredCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

