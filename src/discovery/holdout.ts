/**
 * Out-of-sample stability checks for an evaluated candidate.
 *
 * Split from engine.ts with the presentation helpers: these are the two
 * cheap, purely functional gates behind a finding's exploratory/confirmatory
 * split, and keeping them beside each other makes the symmetry visible.
 *
 *   checkReplication — does the effect point the same way in both halves of
 *   the period? Catches the most common artefact: an effect that exists only
 *   in one burst of unusual weeks.
 *
 *   checkHoldout — does it hold in the final 20% of days, judged strictly
 *   out of sample? Uses the shared `independentHoldoutPeriods` splitter so
 *   the train/holdout boundary is computed once, the same way everywhere.
 */

import { mean } from "../statistics/descriptive.js";
import { independentHoldoutPeriods } from "../statistics/safeguards.js";
import type { EvaluatedCandidate } from "./candidates.js";

export function checkReplication(result: EvaluatedCandidate): boolean {
  if (result.groupA.length < 16 || result.groupB.length < 16) return false;
  const all = [...result.groupA, ...result.groupB].sort((a, b) => a.localDate.localeCompare(b.localDate));
  const midpoint = all[Math.floor(all.length / 2)]!.localDate;

  const direction = (aValues: number[], bValues: number[]): number =>
    aValues.length >= 4 && bValues.length >= 4 ? Math.sign(mean(aValues) - mean(bValues)) : 0;

  const early = direction(
    result.groupA.filter((o) => o.localDate < midpoint).map((o) => o.value),
    result.groupB.filter((o) => o.localDate < midpoint).map((o) => o.value),
  );
  const late = direction(
    result.groupA.filter((o) => o.localDate >= midpoint).map((o) => o.value),
    result.groupB.filter((o) => o.localDate >= midpoint).map((o) => o.value),
  );
  return early !== 0 && early === late;
}

export function checkHoldout(result: EvaluatedCandidate): { independent: boolean; holdoutReplicates: boolean; reason?: string } {
  if (result.groupA.length < 16 || result.groupB.length < 16) return { independent: false, holdoutReplicates: false, reason: "Not enough days for a holdout split" };
  const allDates = [...new Set([...result.groupA, ...result.groupB].map((o) => o.localDate))].sort();
  const holdoutInfo = independentHoldoutPeriods(allDates, { holdoutFraction: 0.2, holdoutDays: 7 });
  if (!holdoutInfo.independent) return { independent: false, holdoutReplicates: false, reason: holdoutInfo.reason };
  const holdoutSet = new Set(holdoutInfo.holdoutDates);
  const trainSet = new Set(holdoutInfo.trainDates);
  const direction = (aValues: number[], bValues: number[]): number =>
    aValues.length >= 4 && bValues.length >= 4 ? Math.sign(mean(aValues) - mean(bValues)) : 0;
  const train = direction(
    result.groupA.filter((o) => trainSet.has(o.localDate)).map((o) => o.value),
    result.groupB.filter((o) => trainSet.has(o.localDate)).map((o) => o.value),
  );
  const holdout = direction(
    result.groupA.filter((o) => holdoutSet.has(o.localDate)).map((o) => o.value),
    result.groupB.filter((o) => holdoutSet.has(o.localDate)).map((o) => o.value),
  );
  return { independent: true, holdoutReplicates: train !== 0 && train === holdout };
}
