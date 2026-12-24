import { observationsFor } from "../metrics/compute.js";
import type { MetricRegistry } from "../metrics/registry.js";
import { assignmentDateForOutcome, type Assignment, type ExperimentDesign } from "./design.js";
import type { PulseEvent } from "../events/schema.js";

export const MISSING_DATA_REASONS = [
  { id: "device-off", label: "Device was off", detail: "No measurement because the recording device was unavailable." },
  { id: "travel", label: "Travel / unusual day", detail: "The day was outside the normal routine." },
  { id: "forgot", label: "Forgot to measure", detail: "The assigned condition ran, but the measurement was missed." },
  { id: "illness", label: "Illness / recovery", detail: "The day was not comparable because health changed the routine." },
  { id: "connector-gap", label: "Connector gap", detail: "The source did not deliver a measurement to Pulse." },
  { id: "other", label: "Other", detail: "A different reason was recorded by the user." },
] as const;

export type MissingDataReason = (typeof MISSING_DATA_REASONS)[number]["id"];

/**
 * Which missing-data reasons mean the protocol was not followed, and which are
 * the pipeline's fault.
 *
 * The distinction is load-bearing, because conflating the two makes the
 * governance report useless in both directions. `travel` and `illness` are days
 * the person reports as not comparable to the rest — the routine changed, so
 * the contrast does not mean what it was designed to mean. `forgot` is the
 * person not carrying out the assignment.
 *
 * `device-off` and `connector-gap` are deliberately excluded: the person did
 * what the design asked and the measurement was lost anyway. That is a
 * data-quality failure, and `stopping.ts` already scores it on its own
 * dimension — blaming adherence for it would penalise the user for a broken
 * pipeline. `other` is excluded because a label that says nothing supports no
 * inference, and inferring anyway is exactly the dishonesty this guards.
 */
const DEVIATION_REASONS: Readonly<Record<string, "missed-assigned">> = {
  travel: "missed-assigned",
  illness: "missed-assigned",
  forgot: "missed-assigned",
};

/** The deviation kind a reported reason implies, or null when it implies none. */
export function deviationKindForReason(reason: MissingDataReason): "missed-assigned" | null {
  return DEVIATION_REASONS[reason] ?? null;
}

/**
 * The ledger kind a reported reason is stored under.
 *
 * Every reason is stored, because the answer the person gave is a fact about
 * their day and an answer that vanishes on the next reload was never taken.
 * A reason that implies no protocol departure is stored under the kind that
 * is never counted, so the severity report cannot mistake a broken connector
 * for a broken protocol.
 */
export function deviationLedgerKindForReason(reason: MissingDataReason): "missed-assigned" | "reported-missing-day" {
  return deviationKindForReason(reason) ?? "reported-missing-day";
}

/** The label the panel shows for a reported reason. */
export function missingDataReasonLabel(reason: string): string {
  return MISSING_DATA_REASONS.find((entry) => entry.id === reason)?.label ?? reason;
}

/** The plain-language detail stored on the ledger entry, so the export explains itself. */
export function deviationDetailForReason(reason: MissingDataReason): string {
  return MISSING_DATA_REASONS.find((entry) => entry.id === reason)?.detail ?? "A reason was recorded by the user.";
}

export interface InvalidExperimentDay {
  date: string;
  condition: "A" | "B";
  reason: "missing-measurement";
  defaultClassification: MissingDataReason;
}

/**
 * Finds assigned days — days that carry a condition — whose target measure
 * never arrived in the run window.
 *
 * Baseline and washout days assign no condition, so they cannot be failed:
 * the analysis excludes them from adherence and the comparison, and the
 * deviation report counts only condition days as assigned. Flagging them here
 * would inflate the invalid-day count and, because the panel shows the first
 * two, push real missed assigned days out of view.
 */
export function detectInvalidExperimentDays(
  design: ExperimentDesign,
  events: readonly PulseEvent[],
  registry: MetricRegistry,
): InvalidExperimentDay[] {
  const observations = observationsFor(events, registry.require(design.targetMetricId));
  // An outcome dated X reflects the assignment of X - lag (P1 #11), the same
  // pairing the analysis and stopping rules use. Comparing the landing date
  // to the assignment date would shift every missing day by the lag: a
  // next-morning outcome would leave its assignment day looking unmeasured
  // while the day it landed on looked measured.
  const measuredDates = new Set(
    observations
      .map((observation) => assignmentDateForOutcome(design, observation.localDate))
      .filter((date) => date >= design.startDate && date <= design.endDate),
  );

  return design.assignments
    .filter(
      (assignment): assignment is Assignment & { condition: "A" | "B" } =>
        assignment.condition !== null && !measuredDates.has(assignment.date),
    )
    .map((assignment) => ({
      date: assignment.date,
      condition: assignment.condition,
      reason: "missing-measurement" as const,
      defaultClassification: "connector-gap" as const,
    }));
}
