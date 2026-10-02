/**
 * The evidence ladder: what each kind of finding is allowed to ask of you.
 *
 * This exists because "rank high" and "act now" were the same thing. A
 * correlation with a large effect and a clean sample outscores most
 * everything else in the ranker, so Today presented it as the action and the
 * next step was an imperative. A correlation is not a cause, and the whole
 * product promise is that Pulse never pretends otherwise.
 *
 * So the ladder is stated once, here, and every surface that turns a finding
 * into an action consults it:
 *
 *   observation              -> look, and collect more
 *   association              -> investigate, or design an experiment
 *   replicated association   -> design an experiment, more insistently
 *   controlled experiment    -> change the behaviour
 *
 * Only the last rung may issue an instruction. Everything below it may ask
 * for data or for a test, which is not a weaker product: "go and find out
 * whether this is real" is the honest next step when it is not known.
 */

import type { EvidenceClass } from "../statistics/confidence.js";
import type { NextActionKind, ReplicationStatus } from "../discovery/finding.js";

/** The rung a claim has reached, weakest first. */
export type EvidenceRung =
  | "observation"
  | "association"
  | "replicated-association"
  | "experiment";

/** How strongly a rung entitles the product to speak. */
export type ActionStrength = "collect" | "investigate" | "experiment" | "behave";

/**
 * Places a claim on the ladder.
 *
 * Replication is what separates a fresh association from one that has shown up
 * again in fresh data, so it is read before the class. A failed replication
 * drops the claim back to an observation whatever it was before: evidence that
 * has been contradicted is not weak evidence, it is evidence against.
 *
 * Only the experimentally-supported status promotes a claim to the top rung,
 * because only a controlled experiment assigns the outcome.
 */
export function evidenceRung(
  evidenceClass: EvidenceClass,
  replicationStatus?: ReplicationStatus,
): EvidenceRung {
  const status = replicationStatus ?? "new";
  if (status === "failed-to-replicate" || status === "contradicted") return "observation";
  if (status === "experimentally-supported") return "experiment";
  if (evidenceClass === "experiment") return "experiment";
  if (status === "replicated") return "replicated-association";
  if (evidenceClass === "correlation") return "association";
  return "observation";
}

/**
 * The most a claim on this rung may ask the user to do.
 *
 * "behave" is reserved for the rung where a causal claim is defensible. Note
 * what is *not* restricted: an observational finding may still produce an
 * excellent recommendation to go and collect data, and a replicated
 * association may still produce a strong recommendation to run an experiment.
 * The ladder narrows instructions, not opportunity.
 */
export function maxActionStrength(rung: EvidenceRung): ActionStrength {
  switch (rung) {
    case "experiment":
      return "behave";
    case "replicated-association":
      return "experiment";
    case "association":
      return "investigate";
    default:
      return "collect";
  }
}

/** True only when the evidence can support telling the user to change something. */
export function supportsBehaviouralAction(
  evidenceClass: EvidenceClass,
  replicationStatus?: ReplicationStatus,
): boolean {
  return maxActionStrength(evidenceRung(evidenceClass, replicationStatus)) === "behave";
}

/**
 * Orders action kinds by how much they commit the user to.
 *
 * Used to decide whether a proposed action is within what the evidence
 * allows: a claim may keep an action at or below its own ceiling, never above.
 */
export function actionRank(kind: NextActionKind): number {
  switch (kind) {
    case "observe":
      return 0;
    case "collect-more-data":
      return 1;
    case "run-experiment":
      return 2;
    case "adjust-behaviour":
      return 3;
    default:
      return 0;
  }
}

const CEILING: Record<ActionStrength, number> = {
  collect: actionRank("collect-more-data"),
  investigate: actionRank("collect-more-data"),
  experiment: actionRank("run-experiment"),
  behave: actionRank("adjust-behaviour"),
};

/**
 * Whether an action is permitted by the evidence behind it.
 *
 * This is the single gate. A recommendation whose next step exceeds the
 * ceiling is not shown as an instruction, and the caller falls back to the
 * action the evidence does support rather than dropping the finding — it is
 * still worth reporting.
 */
export function actionIsPermitted(
  evidenceClass: EvidenceClass,
  replicationStatus: ReplicationStatus | undefined,
  kind: NextActionKind,
): boolean {
  if (kind === "observe") return true;
  const ceiling = CEILING[maxActionStrength(evidenceRung(evidenceClass, replicationStatus))];
  return actionRank(kind) <= ceiling;
}

/**
 * The action to show instead, when the proposed one outruns the evidence.
 *
 * Deliberately never invents a behavioural instruction: there is no
 * observational reading of a finding that licenses telling someone how to
 * live. Every alternative is something a person can reasonably agree to.
 */
export function downgradeAction(
  evidenceClass: EvidenceClass,
  replicationStatus: ReplicationStatus | undefined,
): Exclude<NextActionKind, "adjust-behaviour"> {
  switch (maxActionStrength(evidenceRung(evidenceClass, replicationStatus))) {
    case "experiment":
      return "run-experiment";
    case "investigate":
      return "collect-more-data";
    default:
      return "observe";
  }
}
