/**
 * What the outcome ledger can answer.
 *
 * Six questions a food planner actually owes its user, each answered from
 * sealed records only, each with an honest minimum-sample floor: below the
 * floor the answer is null rather than a number wearing a costume.
 *
 *  1. Did Forq save money?                → costAccuracy
 *  2. Do pantry-first meals get cooked?   → pantryFirstCookRate
 *  3. Which recommendations waste less?   → wasteByReason
 *  4. Does batch cooking save time?       → batchCookingTime
 *  5. Are cook-time estimates accurate?   → cookingTimeAccuracy
 *  6. What predicts a skipped meal?       → skipPredictors
 */

import type { ForqOutcomeRecord, RecommendationReason } from "./ledger.js";
import { permutationTest } from "../statistics/random.js";

/** Below this many records in a comparison group, no claim is made. */
export const MIN_GROUP = 5;

const mean = (xs: readonly number[]): number => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : Number.NaN);

function round(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

// --- 1. cost -----------------------------------------------------------------

export interface CostAccuracy {
  n: number;
  meanPredicted: number;
  meanActual: number;
  /** Negative when reality came in under prediction — that is money saved. */
  biasPerMeal: number;
  savedTotal: number;
  reading: string;
}

export function costAccuracy(records: readonly ForqOutcomeRecord[]): CostAccuracy | null {
  const pairs = records.filter(
    (r) => r.recommendation.predictedCost !== undefined && r.purchase?.actualCost !== undefined,
  );
  if (pairs.length < MIN_GROUP) return null;
  const predicted = pairs.map((r) => r.recommendation.predictedCost!);
  const actual = pairs.map((r) => r.purchase!.actualCost!);
  const biasPerMeal = mean(actual) - mean(predicted);
  const savedTotal = pairs.reduce((sum, r) => sum + (r.recommendation.predictedCost! - r.purchase!.actualCost!), 0);
  return {
    n: pairs.length,
    meanPredicted: round(mean(predicted)),
    meanActual: round(mean(actual)),
    biasPerMeal: round(biasPerMeal),
    savedTotal: round(savedTotal),
    reading:
      Math.abs(biasPerMeal) < 0.25
        ? `Estimates are honest: ${pairs.length} priced meals landed within ~€0.25 of prediction on average.`
        : biasPerMeal < 0
          ? `Meals came in €${Math.abs(round(biasPerMeal))} cheaper than predicted on average across ${pairs.length} meals.`
          : `Meals ran €${round(biasPerMeal)} over estimate on average across ${pairs.length} meals.`,
  };
}

// --- 2. pantry-first cooking rate --------------------------------------------

export interface PantryFirstCookRate {
  pantryN: number;
  otherN: number;
  pantryCookRate: number;
  otherCookRate: number;
  delta: number;
  reading: string | null;
}

export function pantryFirstCookRate(records: readonly ForqOutcomeRecord[]): PantryFirstCookRate | null {
  const has = (r: ForqOutcomeRecord): boolean =>
    r.recommendation.reasons.includes("pantry-first") || r.recommendation.reasons.includes("uses-expiring-food");
  const pantry = records.filter((r) => has(r));
  const other = records.filter((r) => !has(r));
  if (pantry.length < MIN_GROUP || other.length < MIN_GROUP) return null;
  const rateOf = (group: typeof pantry): number => group.filter((r) => r.execution?.cooked).length / group.length;
  const pantryCookRate = rateOf(pantry);
  const otherCookRate = rateOf(other);
  const delta = pantryCookRate - otherCookRate;
  return {
    pantryN: pantry.length,
    otherN: other.length,
    pantryCookRate: round(pantryCookRate),
    otherCookRate: round(otherCookRate),
    delta: round(delta),
    reading:
      Math.abs(delta) < 0.1
        ? "Pantry-first meals get cooked at about the same rate as everything else."
        : delta > 0
          ? `Pantry-first meals get cooked more often (+${Math.round(delta * 100)} points across ${pantry.length} vs ${other.length} meals).`
          : `Pantry-first meals get cooked LESS often (${Math.round(delta * 100)} points across ${pantry.length} vs ${other.length}) — worth investigating before recommending more of them.`,
  };
}

// --- 3. waste by recommendation reason ---------------------------------------

export interface WasteByReasonRow {
  reason: RecommendationReason;
  meals: number;
  wastedPortions: number;
  wasteGrams: number;
  /** Wasted portions ÷ leftover portions created, for meals carrying this reason. */
  portionWasteRate: number;
}

export function wasteByReason(records: readonly ForqOutcomeRecord[]): WasteByReasonRow[] {
  const rows = new Map<RecommendationReason, { meals: number; wasted: number; grams: number; created: number }>();
  for (const record of records) {
    for (const reason of record.recommendation.reasons) {
      const row = rows.get(reason) ?? { meals: 0, wasted: 0, grams: 0, created: 0 };
      row.meals += 1;
      if (record.leftovers) {
        row.wasted += record.leftovers.portionsWasted;
        row.created += record.leftovers.portionsCreated;
      }
      if (record.waste) row.grams += record.waste.grams;
      rows.set(reason, row);
    }
  }
  return [...rows.entries()]
    .map(([reason, row]) => ({
      reason,
      meals: row.meals,
      wastedPortions: row.wasted,
      wasteGrams: row.grams,
      portionWasteRate: row.created > 0 ? round(row.wasted / row.created) : 0,
    }))
    .filter((row) => row.meals >= MIN_GROUP)
    .sort((a, b) => b.portionWasteRate - a.portionWasteRate || b.meals - a.meals);
}

// --- 4. batch cooking time ----------------------------------------------------

export interface BatchCookingTime {
  batchN: number;
  singleN: number;
  minutesPerServingBatches: number;
  minutesPerServingSingles: number;
  savingPerServing: number;
  reading: string | null;
}

export function batchCookingTime(records: readonly ForqOutcomeRecord[]): BatchCookingTime | null {
  const usable = records.filter((r) => r.execution?.cooked && r.execution.actualCookMinutes !== undefined);
  const batches: number[] = [];
  const singles: number[] = [];
  for (const record of usable) {
    const portions = record.leftovers?.portionsCreated ?? 1;
    const perServing = record.execution!.actualCookMinutes! / Math.max(1, portions);
    (portions >= 2 ? batches : singles).push(perServing);
  }
  if (batches.length < MIN_GROUP || singles.length < MIN_GROUP) return null;
  const batchMean = mean(batches);
  const singleMean = mean(singles);
  const savingPerServing = singleMean - batchMean;
  return {
    batchN: batches.length,
    singleN: singles.length,
    minutesPerServingBatches: round(batchMean),
    minutesPerServingSingles: round(singleMean),
    savingPerServing: round(savingPerServing),
    reading:
      Math.abs(savingPerServing) < 2
        ? "Batch cooking shows no meaningful time saving per serving so far."
        : savingPerServing > 0
          ? `Batch cooking saves ~${round(savingPerServing)} min per serving (${batches.length} batch meals vs ${singles.length} singles).`
          : `Batch meals currently cost ${round(-savingPerServing)} min MORE per serving — check what is being doubled.`,
  };
}

// --- 5. cooking-time estimates -------------------------------------------------

export interface CookingTimeAccuracy {
  n: number;
  mae: number;
  /** Positive when reality runs LONGER than estimated. */
  biasMinutes: number;
  shareWithinQuarter: number;
  reading: string;
}

export function cookingTimeAccuracy(records: readonly ForqOutcomeRecord[]): CookingTimeAccuracy | null {
  const usable = records.filter(
    (r) =>
      r.execution?.cooked &&
      r.execution.actualCookMinutes !== undefined &&
      r.recommendation.predictedTime !== undefined,
  );
  if (usable.length < MIN_GROUP) return null;
  const errors = usable.map((r) => r.execution!.actualCookMinutes! - r.recommendation.predictedTime!);
  const absErrors = errors.map((e) => Math.abs(e));
  const withinQuarterOrFive = absErrors.filter((e) => e <= Math.max(5, 0.25 * mean(usable.map((r) => r.recommendation.predictedTime!)))).length;
  const biasMinutes = mean(errors);
  return {
    n: usable.length,
    mae: round(mean(absErrors), 1),
    biasMinutes: round(biasMinutes, 1),
    shareWithinQuarter: round(withinQuarterOrFive / usable.length),
    reading:
      Math.abs(biasMinutes) < 3
        ? `Cook times are well calibrated across ${usable.length} meals (mean error ${round(mean(absErrors), 1)} min).`
        : biasMinutes > 0
          ? `Recipes take ~${round(biasMinutes, 1)} min LONGER than estimated on average — the estimates flatter.`
          : `Recipes finish ~${round(-biasMinutes, 1)} min faster than estimated on average.`,
  };
}

// --- 6. skip predictors ---------------------------------------------------------

export interface SkipPredictorRow {
  feature: "predictedCost" | "predictedTime" | "daysSincePlanned";
  skippedMean: number;
  cookedMean: number;
  shift: number;
  pValue: number;
}

export interface SkipPredictors {
  skipped: number;
  cooked: number;
  predictors: SkipPredictorRow[];
  reading: string | null;
}

/**
 * Screens numeric features for association with being skipped. This is
 * honest screening, not causal proof: with one person's plans, confounding
 * is the default assumption and the permutation p-values only rank how
 * strongly each feature separates the two groups.
 */
export function skipPredictors(records: readonly ForqOutcomeRecord[], options: { seed?: number | string } = {}): SkipPredictors | null {
  const decided = records.filter((r) => r.execution !== undefined);
  const skipped = decided.filter((r) => r.execution!.skipped);
  const cooked = decided.filter((r) => !r.execution!.skipped);
  if (skipped.length < MIN_GROUP || cooked.length < MIN_GROUP) return null;

  const dayOfWeek = (record: ForqOutcomeRecord): number => {
    const day = new Date(`${record.date}T12:00:00Z`).getUTCDay();
    return day;
  };

  const candidates: SkipPredictorRow[] = [];
  const evaluate = (
    feature: SkipPredictorRow["feature"],
    extract: (r: ForqOutcomeRecord) => number | undefined,
  ): void => {
    const sValues = skipped.map(extract).filter((v): v is number => v !== undefined);
    const cValues = cooked.map(extract).filter((v): v is number => v !== undefined);
    if (sValues.length < MIN_GROUP || cValues.length < MIN_GROUP) return;
    const { pValue } = permutationTest(sValues, cValues, { seed: options.seed ?? "forq-skip-screen", iterations: 2000 });
    candidates.push({
      feature,
      skippedMean: round(mean(sValues)),
      cookedMean: round(mean(cValues)),
      shift: round(mean(sValues) - mean(cValues)),
      pValue: round(pValue, 4),
    });
  };

  evaluate("predictedTime", (r) => r.recommendation.predictedTime);
  evaluate("predictedCost", (r) => r.recommendation.predictedCost);
  evaluate("daysSincePlanned", dayOfWeek);

  // Rank by evidence strength, not by effect size alone.
  candidates.sort((a, b) => a.pValue - b.pValue);
  const top = candidates[0];
  return {
    skipped: skipped.length,
    cooked: cooked.length,
    predictors: candidates,
    reading:
      top && top.pValue < 0.05
        ? `Skipped meals differ most on ${featureLabel(top.feature)} (p≈${top.pValue}); treat as a lead to investigate, not a law.`
        : "No feature separates skipped from cooked meals strongly enough yet.",
  };
}

function featureLabel(feature: SkipPredictorRow["feature"]): string {
  switch (feature) {
    case "predictedTime":
      return "estimated cook time";
    case "predictedCost":
      return "estimated cost";
    case "daysSincePlanned":
      return "day of week";
  }
}

// --- the bundled report ---------------------------------------------------------

export interface ForqOutcomeReport {
  meals: number;
  cooked: number;
  skipped: number;
  costAccuracy: CostAccuracy | null;
  pantryFirstCookRate: PantryFirstCookRate | null;
  wasteByReason: WasteByReasonRow[];
  batchCookingTime: BatchCookingTime | null;
  cookingTimeAccuracy: CookingTimeAccuracy | null;
  skipPredictors: SkipPredictors | null;
}

export function forqOutcomeReport(records: readonly ForqOutcomeRecord[]): ForqOutcomeReport {
  return {
    meals: records.length,
    cooked: records.filter((r) => r.execution?.cooked).length,
    skipped: records.filter((r) => r.execution?.skipped).length,
    costAccuracy: costAccuracy(records),
    pantryFirstCookRate: pantryFirstCookRate(records),
    wasteByReason: wasteByReason(records),
    batchCookingTime: batchCookingTime(records),
    cookingTimeAccuracy: cookingTimeAccuracy(records),
    skipPredictors: skipPredictors(records),
  };
}
