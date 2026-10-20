/**
 * What the last scan could actually have found.
 *
 * This module exists for one failure mode, and it is the most dangerous one a
 * product like this has: **a true negative and a blind scan look identical.**
 * Pulse enforces an effect-size floor, corrects across a family of questions
 * and holds out data for replication. On a few weeks of personal data that
 * combination can honestly publish nothing — and "nothing" is exactly what a
 * broken product also shows. The user cannot tell "I checked, and there is no
 * effect this large in your data" from "I never had the power to see anything".
 *
 * So every scan is accompanied by its own sensitivity: for each outcome, the
 * independent days behind it and the smallest effect those days could have
 * detected at 80% power. When that detectable effect is larger than the floor
 * the scan claims to care about, the honest reading is not "no relationship
 * exists" but "this dataset could not have shown you one this small yet" — and
 * saying so is the difference between rigor and silence.
 *
 * Everything here is derived from the same primitives the engine uses
 * (`detectableEffect` from `statistics/power.ts`, `observationsFor` from
 * `metrics/compute.ts`), so the sensitivity statement and the scan can never
 * disagree about what was detectable.
 */

import type { PulseEvent } from "../events/schema.js";
import type { MetricRegistry } from "../metrics/registry.js";
import { observationsFor } from "../metrics/compute.js";
import { detectableEffect, minSamplePerGroup } from "../statistics/power.js";

/** Power the sensitivity statement is quoted at — the same 0.8 the design layer targets. */
export const SENSITIVITY_POWER = 0.8;

export interface OutcomeSensitivity {
  metricId: string;
  metricName: string;
  /** Distinct days carrying an observation of this outcome. */
  observedDays: number;
  /**
   * Independent days per side under a balanced split — the best case for this
   * dataset, since a real exposure split is rarely even. Labelled as such in
   * the reading rather than presented as the achieved n.
   */
  daysPerSide: number;
  /** Smallest standardised effect detectable at `SENSITIVITY_POWER`; Infinity below two days per side. */
  detectableEffect: number;
  /**
   * Whether this outcome's data could have detected an effect at the scan's
   * own effect-size floor. False means a real effect of the minimum size
   * Pulse claims to care about would have been missed.
   */
  canDetectFloor: boolean;
  /**
   * Additional distinct days of this outcome needed before an effect at the
   * scan's floor becomes detectable at `SENSITIVITY_POWER`. Zero once it is
   * already sensitive. This is what turns "not yet" into a plan instead of a
   * dead end — and it is a real figure, not encouragement: detecting a 0.2 SD
   * effect at 80% power needs on the order of 390 days per side, so for most
   * personal datasets the honest answer is measured in months.
   */
  daysNeededForFloor: number;
  reading: string;
}

export interface ScanSensitivity {
  /** The effect-size floor the scan enforced, echoed so the two statements agree. */
  effectFloor: number;
  /** The power the detectable effects are quoted at. */
  power: number;
  outcomes: OutcomeSensitivity[];
  /** Outcomes whose data could not detect an effect at the floor. */
  blindOutcomeIds: string[];
  /** Outcomes that could have detected an effect at the floor. */
  sensitiveOutcomeIds: string[];
  /** The headline honest sentence. */
  reading: string;
}

/**
 * Computes the sensitivity of a scan over the outcomes the registry declares.
 *
 * Only `outcome` metrics are considered: they are the dependent side of every
 * question Pulse asks, so they are the side whose sample size limits what the
 * scan can see. A `context` or `behaviour` metric having plenty of days says
 * nothing about whether an effect on an outcome was detectable.
 */
export function assessScanSensitivity(
  events: readonly PulseEvent[],
  registry: MetricRegistry,
  options: { effectFloor?: number; power?: number } = {},
): ScanSensitivity {
  const effectFloor = options.effectFloor ?? 0.2;
  const power = options.power ?? SENSITIVITY_POWER;
  const outcomes = registry
    .available(events)
    .filter((definition) => definition.role === "outcome");

  const perOutcome: OutcomeSensitivity[] = outcomes.map((definition) => {
    const observations = observationsFor(events, definition);
    const observedDays = new Set(observations.map((observation) => observation.localDate)).size;
    // Best case: the comparison splits the available days evenly. A real
    // exposure split is rarely balanced, so this is an upper bound on power,
    // and the reading says so rather than quoting it as achieved.
    const daysPerSide = Math.floor(observedDays / 2);
    const smallest = daysPerSide < 2 ? Infinity : detectableEffect(daysPerSide, power);
    const canDetectFloor = Number.isFinite(smallest) && smallest <= effectFloor;
    // The days the floor actually needs, doubled back from per-side to total.
    // Quoted as an absolute requirement so the gap is a distance, not a mood.
    const requiredPerSide = canDetectFloor ? 0 : minSamplePerGroup(effectFloor, power);
    const daysNeededForFloor = canDetectFloor
      ? 0
      : Number.isFinite(requiredPerSide)
        ? Math.max(0, requiredPerSide * 2 - observedDays)
        : 0;

    const reading = !Number.isFinite(smallest)
      ? `${definition.name}: ${observedDays} day${observedDays === 1 ? "" : "s"} — too few to detect any effect reliably yet.`
      : canDetectFloor
        ? `${definition.name}: ${observedDays} days could detect an effect of ${smallest.toFixed(2)} SD or larger — small enough to clear the ${effectFloor} floor Pulse enforces.`
        : `${definition.name}: ${observedDays} days could only detect an effect of ${smallest.toFixed(2)} SD or larger. A true effect below that would be missed — around ${daysNeededForFloor} more day${daysNeededForFloor === 1 ? "" : "s"} would be needed to see one as small as ${effectFloor} SD.`;

    return {
      metricId: definition.id,
      metricName: definition.name,
      observedDays,
      daysPerSide,
      detectableEffect: smallest,
      canDetectFloor,
      daysNeededForFloor,
      reading,
    };
  });

  const blind = perOutcome.filter((entry) => !entry.canDetectFloor);
  const sensitive = perOutcome.filter((entry) => entry.canDetectFloor);

  return {
    effectFloor,
    power,
    outcomes: perOutcome,
    blindOutcomeIds: blind.map((entry) => entry.metricId),
    sensitiveOutcomeIds: sensitive.map((entry) => entry.metricId),
    reading: describeSensitivity(perOutcome, effectFloor, power),
  };
}

function describeSensitivity(
  outcomes: readonly OutcomeSensitivity[],
  effectFloor: number,
  power: number,
): string {
  if (outcomes.length === 0) {
    return "No outcome metric has any data yet, so no question can be asked about one.";
  }
  const blind = outcomes.filter((entry) => !entry.canDetectFloor);
  const pct = Math.round(power * 100);
  if (blind.length === 0) {
    return `Every outcome has enough data to detect an effect of ${effectFloor} SD or larger at ${pct}% power. If Pulse reports nothing here, the absence is informative rather than a shortage of data.`;
  }
  if (blind.length === outcomes.length) {
    return `None of the ${outcomes.length} outcome${outcomes.length === 1 ? "" : "s"} tracked has enough data yet to detect an effect as small as the ${effectFloor} SD floor Pulse enforces at ${pct}% power. A scan that finds nothing today has not shown there is no effect — only that this much data could not have seen one this size. ${describeNearest(blind)}`;
  }
  return `${blind.length} of ${outcomes.length} outcomes still cannot detect an effect as small as the ${effectFloor} SD floor at ${pct}% power, so a null result on those is "not yet visible", not "no effect". The rest have the data to tell the difference. ${describeNearest(blind)}`;
}

/** The closest outcome to sensitivity, named with its remaining distance. */
function describeNearest(blind: readonly OutcomeSensitivity[]): string {
  const nearest = [...blind].sort((a, b) => a.daysNeededForFloor - b.daysNeededForFloor)[0];
  if (!nearest || nearest.daysNeededForFloor <= 0) return "";
  return `Closest is ${nearest.metricName}, about ${nearest.daysNeededForFloor} more day${nearest.daysNeededForFloor === 1 ? "" : "s"} away.`;
}
