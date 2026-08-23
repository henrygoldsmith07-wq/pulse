/**
 * Deterministic phrasing and next-action gates.
 *
 * Split out of engine.ts so the pipeline file stays readable, but this is
 * still half of the evidence contract's user-facing edge: every sentence a
 * user reads about numbers is assembled here from computed values, and every
 * recommended action passes the direction and confounder gates below. The AI
 * layer may later restate a finding, but it is given these numbers and these
 * sentences as raw material — never licence to produce new ones.
 */

import type { MetricDefinition } from "../metrics/registry.js";
import type { EvaluatedCandidate } from "./candidates.js";
import type { NextAction } from "./finding.js";

export interface Phrasing {
  title: string;
  statement: string;
  sampleDescription: string;
}

export function phrase(result: EvaluatedCandidate, outcomeName: string, driverName?: string): Phrasing {
  if (result.candidate.kind === "lagged-correlation" && result.correlation) {
    const lag = result.lagDays ?? 0;
    const when = lag === 0 ? "on the same day" : `${lag} day${lag === 1 ? "" : "s"} later`;
    const direction = result.correlation.r > 0 ? "higher" : "lower";
    return {
      title: `${driverName} tracks with ${outcomeName.toLowerCase()} ${when}`,
      statement: `Across ${result.sampleSize} days, days with more ${driverName?.toLowerCase()} were associated with ${direction} ${outcomeName.toLowerCase()} ${when} (${result.correlation.effect.label}).`,
      sampleDescription: `${result.sampleSize} days with data for both`,
    };
  }

  const comparison = result.comparison;
  const higher = (comparison?.difference ?? 0) > 0;
  const observations = result.observationCount ?? result.sampleSize;
  // Counts quoted to the user are independent sittings, matching the n the
  // statistics were computed on. Quoting raw item counts next to a p-value
  // computed on sittings would overstate the evidence.
  const countA = result.clusterCountA ?? result.groupA.length;
  const countB = result.clusterCountB ?? result.groupB.length;
  const relative = Number.isFinite(result.relativeDifference)
    ? `${Math.abs(result.relativeDifference * 100).toFixed(1)}% ${higher ? "higher" : "lower"}`
    : `${higher ? "higher" : "lower"}`;

  const groupPhrase = result.groupALabel || "one group";
  const versusPhrase = result.groupBLabel || "the rest";

  return {
    title: `${outcomeName} is ${higher ? "higher" : "lower"} ${groupPhrase}`,
    statement: `Across ${result.sampleSize} separate sittings (${observations} recorded items), ${outcomeName.toLowerCase()} ${groupPhrase} was ${relative} than ${versusPhrase} (${comparison?.effect.label ?? "effect not estimable"}, ${countA} vs ${countB} sittings).`,
    sampleDescription: `${countA} sittings ${groupPhrase} vs ${countB} ${versusPhrase}`,
  };
}

export function proposeNextAction(
  result: EvaluatedCandidate,
  confidenceLevel: string,
  adjustmentSurvived: boolean,
  outcome: MetricDefinition,
): NextAction | null {
  // Direction gate. `groupA` is the higher-scoring side by construction, so on
  // a lower-is-better metric (calibration error, stress) it is the side to
  // *avoid*. Without this check the engine cheerfully recommends doing more of
  // whatever makes things worse.
  const groupAIsBetter =
    outcome.direction === "higher-better" ? true : outcome.direction === "lower-better" ? false : null;

  if (groupAIsBetter === false) {
    return {
      kind: "observe",
      summary: `Treat ${result.groupALabel} as the condition to avoid for ${outcome.name.toLowerCase()}`,
      rationale: `${outcome.name} is better when lower, and it is higher ${result.groupALabel}. Acting on this means doing less of it, not more — worth confirming before you change anything.`,
      effortHours: 0,
    };
  }

  // Confounder gate. An effect that vanishes under adjustment — or that could
  // never be adjusted because the exposed sessions sit in too few strata — is
  // not worth a fortnight of the user's life; more data will not fix a
  // confound. This gate fires off `adjustmentSurvived`, which composeFinding
  // now sets from the confounder's post-adjustment status.
  if (!adjustmentSurvived) {
    return {
      kind: "observe",
      summary: "Keep watching this one rather than acting on it",
      rationale: "The difference largely disappears once time of day is held constant, so it may not be a real effect of the behaviour itself.",
      effortHours: 0,
    };
  }

  if (confidenceLevel === "very-low") {
    return {
      kind: "collect-more-data",
      summary: "Collect more sessions before drawing a conclusion",
      rationale: `The pattern is suggestive but the evidence is thin at ${result.sampleSize} observations.`,
      effortHours: 0,
    };
  }

  if (result.candidate.kind === "exposure-window" && result.candidate.exposureMetricId) {
    return {
      kind: "run-experiment",
      summary: `Run a crossover experiment to test whether ${result.groupALabel} genuinely changes the outcome`,
      rationale: "The association is strong enough and the behaviour is something you control, which is exactly when an experiment is worth the effort.",
      effortHours: 2,
      experimentDesignId: `crossover:${result.candidate.id}`,
    };
  }

  if (groupAIsBetter === null) {
    return {
      kind: "observe",
      summary: "Watch this pattern as more data arrives",
      rationale: `${outcome.name} has no inherently better direction, so there is nothing here to optimise towards.`,
      effortHours: 0,
    };
  }

  if (result.candidate.kind === "time-of-day" || result.candidate.kind === "attribute-split") {
    return {
      kind: "run-experiment",
      summary: `Deliberately schedule sessions ${result.groupALabel} for two weeks and measure the difference`,
      rationale: "You choose when and how you study, so this can be tested directly rather than only observed.",
      effortHours: 1,
      experimentDesignId: `before-after:${result.candidate.id}`,
    };
  }

  return {
    kind: "observe",
    summary: "Watch this pattern as more data arrives",
    rationale: "Not something you directly control, so there is no clean experiment to run.",
    effortHours: 0,
  };
}
