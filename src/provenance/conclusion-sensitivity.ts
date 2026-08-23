/**
 * Conclusion sensitivity — "what would have to be true for this to be wrong?"
 *
 * A finding states a conclusion; a trustworthy tool can also state what it
 * would take to overturn it. This module turns a finding-shaped summary
 * (observed effect with its CI, sample size, post-correction p-value) into
 * the three overturn thresholds a reader can actually reason about:
 *
 *   1. Effect sign flip — how large an effect the SAME data would have had
 *      to observe before it supported the opposite conclusion at α. This is
 *      not "how close is the p-value to 0.05" restated; it is the critical
 *      effect size on the far side, in the units the user saw.
 *
 *   2. Additional null days — how many further days of flat results would
 *      dilute the association below significance. Null days add sample
 *      without signal: with matched variance and zero covariance — exactly
 *      what iid flat days contribute in expectation — a correlation observed
 *      at strength rho over n days moves to rho·n/(n+k) over n+k days, so
 *      the combined statistic follows t²(m) = A·m/(m²−A), solved exactly for
 *      the day count that lands on the α bar. (Naive "statistic decays as
 *      sqrt(n/(n+k))" dilution forgets the growing denominator and
 *      overstates survival by roughly a third at realistic horizons.)
 *
 *   3. Single-confounder strength — the classic r-to-remove: how strongly an
 *      unmeasured third factor would have to correlate with BOTH sides to
 *      explain the association away. Uses the equal-strength omitted-variable
 *      rule against the same retention bar the engine's adjustment checks
 *      apply (`SERIES_RETENTION_THRESHOLD`, matching the 0.67 default of
 *      `safeguards.confounderSensitivity`): if adjusting would leave less
 *      than 67% of the association, the engine calls it explained away, and
 *      this threshold says which confounder correlation would get it there.
 *
 * Everything returned is ordered most-fragile-first and phrased as complete,
 * deterministic sentences suitable verbatim for the UI — the AI layer may
 * restate them, never recompute them.
 */

import { tQuantile } from "../statistics/distributions.js";
import { SERIES_RETENTION_THRESHOLD } from "../discovery/confounders.js";

export interface ConclusionEffectInput {
  /** Observed standardised effect value (Cohen's d, Hedges' g, r, ...). */
  value: number;
  ci?: { low: number; high: number; level?: number };
}

export interface ConclusionSensitivityInput {
  effect: ConclusionEffectInput;
  sampleSize: number;
  /** Post-multiple-testing-correction p-value; preferred over the CI route. */
  adjustedP?: number;
  /**
   * Size of the correction family — recorded in the sentences so the reader
   * knows which bar the claim cleared.
   */
  familySize?: number;
  /** Two-sided significance level the thresholds are computed against. Default 0.05. */
  alpha?: number;
}

export type ConclusionChangeKind = "effect-sign-flip" | "additional-null-days" | "single-confounder";

export interface ConclusionChange {
  change: ConclusionChangeKind;
  /**
   * The threshold on its natural scale: an effect value for the sign flip,
   * a count of days for additional nulls, a correlation for the confounder.
   */
  threshold: number;
  plainSentence: string;
}

/** Fixed tiebreak order for equally fragile thresholds. */
const KIND_ORDER: Record<ConclusionChangeKind, number> = {
  "effect-sign-flip": 0,
  "additional-null-days": 1,
  "single-confounder": 2,
};

const MAX_CONFOUNDER_R = 0.995;

function formatNumber(value: number): string {
  const abs = Math.abs(value);
  const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
  return value.toFixed(digits);
}

/**
 * Computes the overturn thresholds. Returns [] when nothing is estimable —
 * a missing p-value AND a missing CI leaves no measure of how far the result
 * sits from the decision boundary, and inventing one would be worse than
 * saying nothing.
 */
export function conclusionSensitivity(input: ConclusionSensitivityInput): ConclusionChange[] {
  if (input.alpha !== undefined && !(input.alpha > 0 && input.alpha < 1)) {
    throw new Error(`alpha must lie strictly between 0 and 1, received ${String(input.alpha)}`);
  }

  const n = Math.floor(input.sampleSize);
  const observed = input.effect?.value;
  if (!Number.isFinite(n) || n < 3 || !Number.isFinite(observed) || observed === 0) return [];

  const alpha = input.alpha ?? 0.05;
  const df = Math.max(1, n - 2);

  // Observed test statistic. The corrected p-value is authoritative when
  // present; otherwise the CI width implies the se, and the se implies t.
  let tObserved: number | null = null;
  if (input.adjustedP !== undefined && Number.isFinite(input.adjustedP) && input.adjustedP > 0 && input.adjustedP < 1) {
    tObserved = tQuantile(1 - input.adjustedP / 2, df);
  } else if (input.effect.ci && Number.isFinite(input.effect.ci.low) && Number.isFinite(input.effect.ci.high)) {
    const level = input.effect.ci.level ?? 0.95;
    const width = input.effect.ci.high - input.effect.ci.low;
    const criticalForLevel = tQuantile(1 - (1 - level) / 2, df);
    if (width > 0 && criticalForLevel > 0) {
      const se = width / (2 * criticalForLevel);
      tObserved = Math.abs(observed) / se;
    }
  }
  if (tObserved === null || !Number.isFinite(tObserved) || tObserved <= 0) return [];

  const criticalT = tQuantile(1 - alpha / 2, df);
  if (!(criticalT > 0)) return [];

  // Implied scale: the effect moves t-for-t with |effect| / se, so the
  // standard error implied by the reported numbers is |effect| / t.
  const standardError = Math.abs(observed) / tObserved;
  const sign = Math.sign(observed);
  const familyPhrase =
    input.familySize !== undefined && input.familySize > 1
      ? ` after correcting across ${input.familySize} comparisons`
      : "";

  // --- 1. Sign flip -------------------------------------------------------
  // The effect the data WOULD have needed to see to conclude the opposite at
  // alpha: the critical effect size on the far side of zero.
  const flippedEffect = -sign * criticalT * standardError;
  const significant = tObserved >= criticalT;
  const signFlipSentence = significant
    ? `The observed effect (${formatNumber(observed)}) would only need to be ${formatNumber(flippedEffect)} instead for this same data to support the opposite conclusion at the ${(alpha * 100).toFixed(0)}% level${familyPhrase}.`
    : `This result does not clear the ${(alpha * 100).toFixed(0)}% significance bar${familyPhrase}; an effect beyond ±${formatNumber(criticalT * standardError)} would be needed to conclude anything, in either direction.`;

  // --- 2. Additional null days --------------------------------------------
  // Appending k null days (matched variance, zero covariance — what iid flat
  // days contribute in expectation) takes a correlation rho over n days to
  // rho·n/(n+k) over m = n+k, hence t²(m) = A·m/(m²−A) with
  // A = t²·n²/(t²+n) expressed through the observed statistic alone.
  // Solve t(m*) = criticalT exactly; k* = m* − n.
  let nullDays = 0;
  if (significant) {
    const aObserved = (tObserved * tObserved * n * n) / (tObserved * tObserved + n);
    const mStar =
      (aObserved + Math.sqrt(aObserved * aObserved + 4 * criticalT ** 4 * aObserved)) /
      (2 * criticalT * criticalT);
    nullDays = Math.max(1, Math.ceil(mStar - n));
  }
  const nullDaysSentence = significant
    ? `About ${nullDays} further day${nullDays === 1 ? "" : "s"} of flat results would dilute this below the ${(alpha * 100).toFixed(0)}% significance bar${familyPhrase}.`
    : `The result is already inside the noise: no number of further null days needs to arrive for it to fail the ${(alpha * 100).toFixed(0)}% bar${familyPhrase}.`;

  // --- 3. Single-confounder r-to-remove ------------------------------------
  // Equal-strength omitted-variable rule: a third factor correlating at r
  // with both sides moves the observed association from rho to
  // (rho - r^2)/(1 - r^2). Solving for the r that drops it onto the engine's
  // retention floor (67% of raw, the bar stratifiedEffect and
  // confounderSensitivity apply) gives the classic remove-it threshold.
  const rEquivalent = sign * Math.sqrt((tObserved * tObserved) / (tObserved * tObserved + df));
  let confounderR: number | null = null;
  if (rEquivalent > 0) {
    const denominator = 1 - SERIES_RETENTION_THRESHOLD * rEquivalent;
    if (denominator <= 0) {
      confounderR = MAX_CONFOUNDER_R;
    } else {
      const squared = (rEquivalent * (1 - SERIES_RETENTION_THRESHOLD)) / denominator;
      confounderR = Math.min(MAX_CONFOUNDER_R, Math.sqrt(Math.max(0, squared)));
    }
  }
  const confounderSentence =
    rEquivalent <= 0
      ? `No positive single confounder explains this away — the association is already negative, so a spurious explanation would have to pull in the other direction.`
      : `A single unmeasured factor correlated about ${confounderR!.toFixed(2)} with BOTH this behaviour and the outcome would explain the association away (the same 0.67 retention bar the adjustment checks apply${familyPhrase}).`;

  const changes: (ConclusionChange & { fragility: number })[] = [
    {
      change: "effect-sign-flip",
      threshold: flippedEffect,
      plainSentence: signFlipSentence,
      fragility: Math.abs(flippedEffect - observed) / Math.abs(observed),
    },
    { change: "additional-null-days", threshold: nullDays, plainSentence: nullDaysSentence, fragility: nullDays / n },
    {
      change: "single-confounder",
      threshold: confounderR ?? 0,
      plainSentence: confounderSentence,
      // A negative association needs no positive confounder to explain it
      // away, which is the least fragile case a confounder can present.
      fragility: confounderR ?? 0,
    },
  ];

  return changes
    .sort((a, b) => a.fragility - b.fragility || KIND_ORDER[a.change] - KIND_ORDER[b.change])
    .map(({ change, threshold, plainSentence }) => ({ change, threshold, plainSentence }));
}
