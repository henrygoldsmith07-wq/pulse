/**
 * The Today answer composer.
 *
 * Today used to summarise analytics: a greeting, whatever finding ranked
 * first, and a list of metric statements. That answers "what did the engine
 * compute", which is not the question a person opens the app with. The
 * question is "what changed, what matters, is there anything I should do, and
 * can I believe it".
 *
 * So the surface is composed here as four ordered layers:
 *
 *   1. mainAnswer        one sentence, the thing worth knowing today
 *   2. whatChanged       at most a few real changes, never a metric dump
 *   3. attention         ranked by usefulness, evidence and relevance
 *   4. nextStep          the evidence-ladder-correct action
 *
 * with a "why" object holding the detail the first layer refuses to carry:
 * sample size, effect, confidence, replication, confounders, data quality,
 * limitations. The simple answer stays simple and the evidence is available
 * on demand — progressive disclosure, not less information.
 *
 * Deterministic by construction. Every sentence here is assembled from
 * numbers the engine already computed; nothing is generated, inferred or
 * embellished, and an association is never phrased as a cause.
 */

import type { Finding } from "../discovery/finding.js";
import type { Recommendation } from "../recommendations/rank.js";
import type { TodayBrief, TodayMatter } from "./today.js";
import { evidenceRung, maxActionStrength, type ActionStrength, type EvidenceRung } from "../recommendations/ladder.js";

/** One layer of the "why Pulse thinks this" drawer. */
export interface WhyLayer {
  label: string;
  value: string;
}

export interface TodayAnswer {
  /** The one sentence. Never causal for non-experimental evidence. */
  mainAnswer: string;
  /** Evidence class behind the main answer, so the reader can gauge it at a glance. */
  mainEvidenceClass: "observation" | "association" | "replicated-association" | "experiment" | "none";
  whatChanged: { title: string; detail: string }[];
  attention: TodayMatter[];
  nextStep: {
    strength: ActionStrength;
    rung: EvidenceRung;
    headline: string;
    detail: string;
  } | null;
  why: WhyLayer[];
  /** Stated plainly when the data cannot support a claim today. */
  dataCaveat: string | null;
}

const MAX_CHANGED = 3;
const MAX_ATTENTION = 4;

/**
 * Composes the answer. The ordering rules, stated once:
 *
 *  - A confident, actionable recommendation outranks everything: it is the
 *    only thing that can ask the user to *do* something.
 *  - Otherwise the strongest finding leads, described as what it is — an
 *    association, not an explanation.
 *  - Otherwise, "nothing changed enough to justify action", which is a real
 *    answer and the honest one most days. Pulse being willing to say "there
 *    is not enough evidence yet" is a feature.
 */
export function composeTodayAnswer(input: {
  brief: TodayBrief;
  findings: readonly Finding[];
  recommendations: readonly Recommendation[];
}): TodayAnswer {
  const { brief, findings, recommendations } = input;
  const actionable = brief.action ?? recommendations.find((rec) => rec.evidenceClass === "experiment") ?? null;
  const primary = findings[0] ?? null;

  let mainAnswer: string;
  let mainEvidenceClass: TodayAnswer["mainEvidenceClass"];

  if (actionable && actionable.evidenceClass === "experiment") {
    mainAnswer = `${actionable.statement}`;
    mainEvidenceClass = "experiment";
  } else if (primary) {
    const rung = evidenceRung(primary.evidenceClass, primary.replicationStatus);
    mainAnswer = primaryAnswerSentence(primary, rung);
    mainEvidenceClass =
      rung === "experiment"
        ? "experiment"
        : rung === "replicated-association"
          ? "replicated-association"
          : rung === "association"
            ? "association"
            : "observation";
  } else {
    mainAnswer = "Nothing important changed enough to justify action today.";
    mainEvidenceClass = "none";
  }

  const whatChanged = brief.whatChanged.slice(0, MAX_CHANGED).map((entry) => ({
    title: entry.definition.name,
    detail: entry.statement,
  }));
  if (whatChanged.length === 0) {
    for (const anomaly of brief.unusual.slice(0, MAX_CHANGED)) {
      whatChanged.push({
        title: anomaly.metricId,
        detail: `Unusual recent reading, ${anomaly.direction} its personal baseline.`,
      });
    }
  }

  const attention = brief.matters.slice(0, MAX_ATTENTION);

  const nextStep = buildNextStep(primary, actionable);

  const why = buildWhy(primary, actionable, brief);

  return {
    mainAnswer,
    mainEvidenceClass,
    whatChanged,
    attention,
    nextStep,
    why,
    dataCaveat: brief.dataState.status === "ready" ? null : brief.dataState.message,
  };
}

/**
 * The main answer when a finding leads. The wording follows the evidence
 * ladder: a fresh association is "Pulse found an association", a replicated
 * one is ready to test, and only experimental evidence may recommend a
 * behaviour. No causal verb ever describes a correlation here — that rule is
 * the product.
 */
function primaryAnswerSentence(finding: Finding, rung: EvidenceRung): string {
  if (rung === "experiment") {
    return `${finding.statement} This is supported by a controlled experiment you ran.`;
  }
  if (rung === "replicated-association") {
    return `${finding.statement} It has now been seen more than once, and it is ready to test.`;
  }
  return `${finding.statement} This is an association, not an explanation — it is ready to investigate.`;
}

function buildNextStep(
  finding: Finding | null,
  recommendation: Recommendation | null,
): TodayAnswer["nextStep"] {
  if (!finding && !recommendation) {
    return {
      strength: "collect",
      rung: "observation",
      headline: "Keep collecting data",
      detail: "Nothing yet clears the bar Pulse holds claims to. More history is what changes that.",
    };
  }

  const rung: EvidenceRung = finding
    ? evidenceRung(finding.evidenceClass, finding.replicationStatus)
    : "observation";
  const strength = maxActionStrength(rung);

  switch (strength) {
    case "behave":
      return {
        strength,
        rung,
        headline: "This one is supported well enough to act on",
        detail:
          recommendation?.nextStep ??
          "A controlled experiment supported this, so a behavioural change is justified by the evidence.",
      };
    case "experiment":
      return {
        strength,
        rung,
        headline: "Test this",
        detail:
          "The association has held up across more than one look at the data. The next step that would actually tell you whether it is real is a controlled experiment — Pulse can design one from this finding.",
      };
    case "investigate":
      return {
        strength,
        rung,
        headline: "Investigate this",
        detail:
          finding?.nextAction?.rationale ??
          "This is an observed association. Look at what else differs around it before treating it as a cause.",
      };
    default:
      return {
        strength,
        rung,
        headline: "Keep watching",
        detail: finding?.nextAction?.rationale ?? "There is not enough data yet to test this reliably.",
      };
  }
}

/**
 * The expandable explanation. Ordered the way doubt actually accumulates:
 * how much data, how big the effect, how much of it survives correction,
 * whether it has been seen again, what could be standing in for it, how good
 * the underlying data is, and what the claim cannot tell you.
 */
function buildWhy(
  finding: Finding | null,
  recommendation: Recommendation | null,
  brief: TodayBrief,
): WhyLayer[] {
  const layers: WhyLayer[] = [];

  if (finding) {
    layers.push({ label: "Sample", value: `${finding.sampleSize} — ${finding.sampleDescription}` });
    layers.push({ label: "Effect size", value: finding.effect.label });
    if (finding.test) {
      layers.push({
        label: "Statistical strength",
        value: `adjusted p = ${(finding.test.adjustedP ?? finding.test.pValue).toFixed(4)} after correcting across ${finding.test.familySize} related questions`,
      });
    }
    layers.push({ label: "Confidence", value: `${finding.confidence.level} — ${finding.confidence.reasons[0] ?? "graded by the evidence ladder"}` });
    if (finding.replicationStatus) {
      layers.push({ label: "Replication", value: describeReplication(finding.replicationStatus) });
    }
    const uncontrolled = finding.confounders.filter((confounder) => confounder.status === "uncontrolled");
    layers.push({
      label: "Confounders",
      value:
        uncontrolled.length > 0
          ? `${uncontrolled.length} could not be ruled out: ${uncontrolled.map((c) => c.name.toLowerCase()).join(", ")}`
          : `${finding.confounders.length} considered; none stood up as an alternative explanation`,
    });
    for (const limitation of finding.confidence.limitations.slice(0, 3)) {
      layers.push({ label: "Limitation", value: limitation });
    }
    layers.push({ label: "What this is not", value: finding.causalityNote });
  }

  if (recommendation) {
    layers.push({ label: "Why this action", value: recommendation.rationale });
    for (const caveat of recommendation.caveats.slice(0, 2)) {
      layers.push({ label: "Caveat", value: caveat });
    }
  }

  layers.push({
    label: "Data quality",
    value: brief.evidence.basis[0] ?? brief.dataState.message,
  });

  return layers;
}

function describeReplication(status: string): string {
  switch (status) {
    case "replicated":
      return "seen again in fresh data";
    case "contradicted":
      return "also seen pointing the other way — treat both sides as suspect";
    case "failed-to-replicate":
      return "did not reproduce in a controlled test";
    case "experimentally-supported":
      return "supported by a controlled experiment";
    default:
      return "first observed, not yet seen again";
  }
}
