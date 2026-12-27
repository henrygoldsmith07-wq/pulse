/**
 * Ask Pulse — answering.
 *
 * Every answer is assembled from computed values. The AI layer may restate an
 * answer afterwards, under the numeric guard, but it never produces one.
 *
 * "I don't have enough data to answer that" is a first-class answer and is
 * returned far more often than a demo would like. An analytics tool that
 * always has an answer is an analytics tool that is sometimes making one up.
 */

import type { PulseEvent } from "../events/schema.js";
import { addDays } from "../events/time.js";
import type { MetricRegistry } from "../metrics/registry.js";
import { clusterBySitting, dailySeries, groupByAttribute, observationsFor, timeBucket, type MetricObservation } from "../metrics/compute.js";
import { analyseTrend } from "../timeseries/trend.js";
import { summariseStreaks } from "../timeseries/baseline.js";
import { mean, round, summarise } from "../statistics/descriptive.js";
import { kruskalWallis, mannWhitneyU, welchTTest } from "../statistics/comparisons.js";
import type { Finding } from "../discovery/finding.js";
import type { Recommendation } from "../recommendations/rank.js";
import type { Hypothesis } from "../hypotheses/tracker.js";
import { parseQuestion, resolveIntent, REGEX_CONFIDENCE_THRESHOLD, type Intent, type ParsedQuestion } from "./intents.js";
import type { ClassifierClient } from "./classifier.js";
import { sanitiseFreeText } from "../privacy/redaction.js";

export interface AnswerEvidence {
  description: string;
  sampleSize: number;
  metricIds: string[];
}

export interface Answer {
  question: string;
  intent: Intent;
  /** The answer text, deterministically composed. */
  statement: string;
  /** Findings that back the answer, if any. */
  findings: Finding[];
  evidence: AnswerEvidence[];
  caveats: string[];
  /** True when Pulse declined to answer. */
  declined: boolean;
  parse: ParsedQuestion;
  /**
   * How the classifier call went when one was attempted, carried verbatim from
   * the parse so the UI can tell a service failure (timeout/error/malformed)
   * apart from a genuine "unclear question" miss. Undefined when no classifier
   * was consulted.
   */
  classifierOutcome?: ParsedQuestion["classifierOutcome"];
}

export interface AskContext {
  events: readonly PulseEvent[];
  registry: MetricRegistry;
  findings: readonly Finding[];
  recommendations?: readonly Recommendation[];
  hypotheses?: readonly Hypothesis[];
  /** Deterministic "today" for week-based questions. */
  today?: string;
  weeklyBriefHeadline?: string;
  /** Optional classifier.dev client for semantic fallback on unresolved regex parses. */
  classifier?: ClassifierClient;
}

const DECLINE_CAVEAT = "Pulse only answers questions it can support with your own data.";

/** Matches the discovery engine's independence floor — see discovery/candidates. */
const MIN_DISTINCT_DAYS = 14;

/**
 * The deterministic entry point. Never touches the network, so it stays
 * synchronous and is what every offline caller uses.
 */
export function ask(question: string, context: AskContext): Answer {
  return answerFromParse(question, context, parseQuestion(question, context.registry));
}

/**
 * The classifier-aware entry point. Awaits `resolveIntent` so a question the
 * regex rules cannot parse is answered on the FIRST ask rather than the second.
 *
 * With no `classifier` configured this is identical to `ask` and makes no
 * network call — it is safe to call unconditionally, but it is async because
 * the classifier path may need one.
 */
export async function askWithClassifier(question: string, context: AskContext): Promise<Answer> {
  const parse = await resolveIntent(question, context.registry, context.classifier);
  return answerFromParse(question, context, parse);
}

/** Everything after intent resolution: the switch, and nothing classifier-aware. */
function answerFromParse(question: string, context: AskContext, parse: ParsedQuestion): Answer {
  const base: Base = {
    question,
    intent: parse.intent,
    findings: [],
    evidence: [],
    caveats: [],
    declined: false,
    parse,
    ...(parse.classifierOutcome !== undefined ? { classifierOutcome: parse.classifierOutcome } : {}),
  };

  // Each branch builds its own caveats array, so the parse-inference note is
  // merged here, at the single exit, rather than into `base` — putting it in
  // `base` would let every branch that sets `caveats` drop it silently.
  return withInferenceNote(answerSwitch(question, context, parse, base), parse);
}

function answerSwitch(question: string, context: AskContext, parse: ParsedQuestion, base: Base): Answer {
  void question;
  switch (parse.intent) {
    case "best-time":
      return answerBestTime(context, parse, base);
    case "does-x-affect-y":
      return answerRelationship(context, parse, base);
    case "best-method":
      return answerBestMethod(context, parse, base);
    case "predicts-missed":
      return answerMissedSessions(context, parse, base);
    case "precedes-strong-days":
      return answerPrecedingBehaviours(context, parse, base);
    case "what-changed":
      return answerWhatChanged(context, base);
    case "what-to-test":
      return answerWhatToTest(context, base);
    case "metric-summary":
      return answerMetricSummary(context, parse, base);
    default:
      // The regex missed and the classifier did not resolve it. Those are two
      // different facts and the statement must not collapse them: blaming the
      // question when the router timed out is exactly the kind of quiet
      // misattribution the rest of Pulse refuses to make.
      if (base.classifierOutcome === "timeout") {
        return {
          ...base,
          statement:
            "Pulse could not reach its question router in time, so it cannot tell what this question is asking. The text was kept on this device — rephrase it naming a metric (for example \"when do I revise most effectively?\") and ask again.",
          declined: true,
          caveats: [DECLINE_CAVEAT],
        };
      }
      if (base.classifierOutcome === "error" || base.classifierOutcome === "malformed") {
        return {
          ...base,
          statement:
            "Pulse's question router did not return a usable answer, so it cannot tell what this question is asking. Nothing was decided about your data — rephrase naming a metric and ask again.",
          declined: true,
          caveats: [DECLINE_CAVEAT],
        };
      }
      return {
        ...base,
        statement:
          "I could not tell what that question is asking about. Try naming a metric — for example \"when do I revise most effectively?\" or \"does exercise affect study accuracy?\".",
        declined: true,
        caveats: [DECLINE_CAVEAT],
      };
  }
}

type Base = Omit<Answer, "statement">;

/**
 * Makes the parse's confidence legible, which `ParsedQuestion.parseConfidence`
 * documents as a promise the UI never kept.
 *
 * A score at or above `REGEX_CONFIDENCE_THRESHOLD` means a rule matched the
 * question's phrasing clearly. Below it, the route was *inferred* — from the
 * metrics named in the question rather than from anything the user actually
 * asked. Answers reached that way were presented with exactly the same visual
 * confidence as a clean match, so the user had no way to tell "you asked me
 * this" from "I worked out what you probably meant".
 *
 * The note is only added when something was actually inferred, and it records
 * what was inferred rather than a vague "low confidence" disclaimer: the
 * inferences themselves are sound, they are just not the user's words.
 */
function withInferenceNote(answer: Answer, parse: ParsedQuestion): Answer {
  // No classifier path and no fast path is described here: a classifier-routed
  // answer is already flagged `classifierFallback`, and the fallback only ever
  // replaces an `unknown`, which never reaches an analysis anyway.
  const inferred =
    !parse.classifierFallback &&
    answer.intent !== "unknown" &&
    parse.parseConfidence > 0 &&
    parse.parseConfidence < REGEX_CONFIDENCE_THRESHOLD;

  if (!inferred) return answer;

  return {
    ...answer,
    caveats: [
      ...answer.caveats,
      `Pulse worked out this question's meaning from the metrics you named rather than from how you asked it, so the framing here is its interpretation.`,
    ],
  };
}

function decline(base: Base, reason: string): Answer {
  return { ...base, statement: reason, declined: true, caveats: [DECLINE_CAVEAT] };
}

function answerBestTime(context: AskContext, parse: ParsedQuestion, base: Base): Answer {
  const metricId = parse.outcomeMetricId ?? "study.accuracy";
  const definition = context.registry.get(metricId);
  if (!definition) return decline(base, `I do not track a metric matching that question.`);

  const observations = observationsFor(context.events, definition).filter(
    (observation) => observation.attributes.time_estimated !== true,
  );
  if (observations.length < definition.minSampleForInsight) {
    return decline(
      base,
      `I have ${observations.length} sessions with a recorded time for ${definition.name.toLowerCase()}, and I need at least ${definition.minSampleForInsight} before comparing times of day.`,
    );
  }

  // The same independence floor the discovery engine applies: a dozen reviews
  // in one sitting is one sitting, and answering from three days of data would
  // be confident nonsense.
  const distinctDays = new Set(observations.map((observation) => observation.localDate)).size;
  if (distinctDays < MIN_DISTINCT_DAYS) {
    return decline(
      base,
      `Your ${observations.length} timed sessions come from only ${distinctDays} different days. Sessions on the same day are not independent evidence, so I need at least ${MIN_DISTINCT_DAYS} days before comparing times of day.`,
    );
  }

  const buckets = new Map<string, MetricObservation[]>();
  for (const observation of observations) {
    const key = timeBucket(observation.localMinutes);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(observation);
    else buckets.set(key, [observation]);
  }
  const usable = [...buckets.entries()].filter(([, items]) => items.length >= 8);
  if (usable.length < 2) return decline(base, "Your sessions are concentrated in one part of the day, so there is nothing to compare.");

  const ranked = usable
    .map(([key, items]) => {
      const clusters = clusterBySitting(items).values;
      return { key, n: items.length, mean: mean(items.map((o) => o.value)), clusterMean: mean(clusters), clusters };
    })
    .sort((a, b) => (definition.direction === "lower-better" ? a.clusterMean - b.clusterMean : b.clusterMean - a.clusterMean));

  const best = ranked[0]!;
  const rest = observations.filter((observation) => timeBucket(observation.localMinutes) !== best.key).map((o) => o.value);

  // Discovery's time-of-day safeguard, applied here so Ask cannot claim more
  // than the engine would publish for the same question:
  //  1. the winner is chosen from the data, so a selection-free Kruskal-Wallis
  //     omnibus across every part of the day runs first — on sitting-level
  //     cluster means, the same independent unit the contrast uses, so a dozen
  //     reviews in one sitting cannot carry the gate;
  //  2. the contrast runs on sitting-level cluster means, not raw sessions —
  //     a dozen reviews in one sitting are one observation, not twelve;
  //  3. the p-value pays a Bonferroni price for the number of parts of the day
  //     that could have won.
  const omnibus = kruskalWallis(ranked.map((row) => row.clusters));
  const bestObservations = observations.filter((observation) => timeBucket(observation.localMinutes) === best.key);
  const restObservations = observations.filter((observation) => timeBucket(observation.localMinutes) !== best.key);
  const clusteredBest = clusterBySitting(bestObservations).values;
  const clusteredRest = clusterBySitting(restObservations).values;
  const comparison =
    clusteredBest.length >= 15 && clusteredRest.length >= 15
      ? welchTTest(clusteredBest, clusteredRest)
      : mannWhitneyU(clusteredBest, clusteredRest);
  const correctedP = Number.isFinite(comparison.pValue) ? Math.min(1, comparison.pValue * usable.length) : NaN;
  const omnibusPasses = Number.isFinite(omnibus.pValue) && omnibus.pValue <= 0.05;

  const reading = !omnibusPasses
    ? `Across the ${usable.length} parts of the day the groups are not distinguishable overall (omnibus p = ${Number.isFinite(omnibus.pValue) ? round(omnibus.pValue, 3) : "n/a"}), so that peak is within the range chance could produce.`
    : comparison.insufficient
      ? "The difference is not large enough relative to the noise to call it real."
      : `That gap is ${correctedP < 0.05 ? "unlikely to be chance" : "within the range chance could produce"} after correcting for having compared ${usable.length} parts of the day (omnibus p = ${round(omnibus.pValue, 3)}, corrected p = ${round(correctedP, 3)}, ${comparison.effect.label}).`;

  const supporting = context.findings.filter(
    (finding) => finding.tags.includes("time-of-day") && finding.metricIds.includes(metricId),
  );

  const statement = [
    `Your ${definition.name.toLowerCase()} is highest in the ${best.key.replace(/-/g, " ")} (${formatValue(best.mean, definition.format)} across ${best.n} sessions), against ${formatValue(mean(rest), definition.format)} at other times.`,
    reading,
    "This is an observed pattern in when you happened to work, not proof that the time itself is responsible.",
  ].join(" ");

  return {
    ...base,
    statement,
    findings: supporting,
    evidence: [
      {
        description: `${observations.length} timed sessions across ${ranked.length} parts of the day (${clusteredBest.length + clusteredRest.length} independent sitting clusters)`,
        sampleSize: clusteredBest.length + clusteredRest.length,
        metricIds: [metricId],
      },
    ],
    caveats: [
      "Sessions at different times may also differ in what you were working on and how tired you were.",
      "The contrast runs on sitting-level cluster means, and the winning part of the day pays a correction for having been chosen from the results.",
      ...(comparison.insufficient ? [comparison.insufficient] : []),
    ],
  };
}

function answerRelationship(context: AskContext, parse: ParsedQuestion, base: Base): Answer {
  const outcomeId = parse.outcomeMetricId;
  const exposureId = parse.exposureMetricId;
  if (!outcomeId || !exposureId) {
    return decline(base, "I need two things to compare. Try naming both, for example \"does exercise affect study accuracy?\".");
  }

  const matching = context.findings.filter(
    (finding) => finding.metricIds.includes(outcomeId) && finding.metricIds.includes(exposureId),
  );

  if (matching.length === 0) {
    const outcome = context.registry.get(outcomeId);
    const exposure = context.registry.get(exposureId);
    return {
      ...base,
      statement: `I looked at ${exposure?.name.toLowerCase() ?? exposureId} against ${outcome?.name.toLowerCase() ?? outcomeId} and did not find a relationship strong enough to report after accounting for everything else I tested. That is not the same as proving there is no relationship — it may simply be too small or too early to see.`,
      declined: false,
      caveats: [
        "A null result here is weak evidence: with the data available, only a fairly large effect would have been detectable.",
      ],
    };
  }

  const strongest = matching[0]!;
  return {
    ...base,
    statement: `${strongest.statement} ${strongest.causalityNote}`,
    findings: matching,
    evidence: strongest.evidence.map((reference) => ({
      description: reference.description,
      sampleSize: reference.eventCount,
      metricIds: reference.metricIds,
    })),
    caveats: [
      ...strongest.confidence.limitations,
      ...strongest.confounders.filter((c) => c.status === "uncontrolled").map((c) => `${c.name}: ${c.detail}`),
    ],
  };
}

function answerBestMethod(context: AskContext, parse: ParsedQuestion, base: Base): Answer {
  const metricId = parse.outcomeMetricId ?? "study.delayed_recall";
  const definition = context.registry.get(metricId);
  if (!definition) return decline(base, "I do not track a metric matching that question.");

  const observations = observationsFor(context.events, definition);
  const groups = groupByAttribute(observations, "method");
  const usable = [...groups.entries()].filter(([, items]) => items.length >= 10);
  if (usable.length < 2) {
    return decline(base, `I need at least 10 sessions of each method before comparing them; I have ${usable.length} method(s) with enough data.`);
  }

  // The method names come from the user's own data — whatever they typed or
  // imported. They are quoted back here, and this answer can be rephrased by
  // an AI provider, so they are sanitised before they become prose: one line,
  // short, and free of the control characters a newline would need to forge
  // a new instruction.
  const ranked = usable
    .map(([method, items]) => {
      const clusters = clusterBySitting(items).values;
      return {
        method,
        label: sanitiseFreeText(method),
        n: items.length,
        clusterMean: mean(clusters),
        clusters,
      };
    })
    .sort((a, b) => (definition.direction === "lower-better" ? a.clusterMean - b.clusterMean : b.clusterMean - a.clusterMean));

  const best = ranked[0]!;

  // Discovery's attribute-split safeguard, applied here so Ask cannot claim
  // more than the engine would publish for the same question:
  //  1. the winner is chosen from the data, so a selection-free Kruskal-Wallis
  //     omnibus across every method runs first — on sitting-level cluster
  //     means, the same independent unit the contrast uses, so a dozen reviews
  //     in one sitting cannot carry the gate;
  //  2. the contrast runs on sitting-level cluster means, not raw sessions — a
  //     dozen reviews in one sitting are one observation, not twelve;
  //  3. the p-value pays a Bonferroni price for the number of methods that
  //     could have won.
  const omnibus = kruskalWallis(ranked.map((row) => row.clusters));
  const bestObservations = observations.filter((observation) => String(observation.attributes.method) === best.method);
  const restObservations = observations.filter((observation) => String(observation.attributes.method) !== best.method);
  const clusteredBest = clusterBySitting(bestObservations).values;
  const clusteredRest = clusterBySitting(restObservations).values;
  const comparison =
    clusteredBest.length >= 15 && clusteredRest.length >= 15
      ? welchTTest(clusteredBest, clusteredRest)
      : mannWhitneyU(clusteredBest, clusteredRest);
  const correctedP = Number.isFinite(comparison.pValue) ? Math.min(1, comparison.pValue * usable.length) : NaN;
  const omnibusPasses = Number.isFinite(omnibus.pValue) && omnibus.pValue <= 0.05;

  const reading = !omnibusPasses
    ? `Across the ${usable.length} methods the groups are not distinguishable overall (omnibus p = ${Number.isFinite(omnibus.pValue) ? round(omnibus.pValue, 3) : "n/a"}), so that lead is within the range chance could produce.`
    : comparison.insufficient
      ? "The difference is not large enough relative to the noise to call it real."
      : `That gap is ${correctedP < 0.05 ? "unlikely to be chance" : "within the range chance could produce"} after correcting for having compared ${usable.length} methods (omnibus p = ${round(omnibus.pValue, 3)}, corrected p = ${round(correctedP, 3)}, ${comparison.effect.label}).`;

  const statement = [
    `On ${definition.name.toLowerCase()}, ${best.label} comes out ahead at ${formatValue(best.clusterMean, definition.format)} across ${best.clusters.length} sittings (${best.n} sessions), against ${formatValue(mean(clusteredRest), definition.format)} across the other methods (${clusteredRest.length} sittings, ${restObservations.length} sessions).`,
    reading,
    "You chose which method to use each time, so the methods were not applied to comparable material — treat this as a lead to test, not a verdict.",
  ].join(" ");

  return {
    ...base,
    statement,
    findings: context.findings.filter((finding) => finding.tags.includes("attribute-split") && finding.metricIds.includes(metricId)),
    evidence: [
      {
        description: `${observations.length} sessions across ${ranked.length} methods (${clusteredBest.length + clusteredRest.length} independent sitting clusters)`,
        sampleSize: clusteredBest.length + clusteredRest.length,
        metricIds: [metricId],
      },
    ],
    caveats: [
      "You likely picked easier or harder material for different methods, which alone could produce this gap.",
      "The contrast runs on sitting-level cluster means, and the winning method pays a correction for having been chosen from the results.",
      ...(comparison.insufficient ? [comparison.insufficient] : []),
    ],
  };
}

function answerMissedSessions(context: AskContext, parse: ParsedQuestion, base: Base): Answer {
  const metricId = parse.outcomeMetricId ?? "study.session_minutes";
  const definition = context.registry.get(metricId);
  if (!definition) return decline(base, "I do not track a metric matching that question.");

  const series = dailySeries(context.events, definition, { fillGaps: true, zeroFillEmptyDays: true });
  const streaks = summariseStreaks(series);
  if (streaks.totalDays < 21) {
    return decline(base, `I have ${streaks.totalDays} days of history, and I need about three weeks before gaps mean anything.`);
  }

  const missedDates = new Set(series.dates.filter((_, i) => (series.counts[i] ?? 0) === 0));
  if (missedDates.size < 5) {
    return {
      ...base,
      statement: `You have missed only ${missedDates.size} of ${streaks.totalDays} days, which is not enough missed days to find a pattern in. Your longest run is ${streaks.longestStreak} days and your longest gap ${streaks.longestGap}.`,
      evidence: [{ description: `${streaks.activeDays} active days of ${streaks.totalDays}`, sampleSize: streaks.totalDays, metricIds: [metricId] }],
      caveats: [],
    };
  }

  // Which day of week is over-represented among missed days?
  const missedByDow = new Array<number>(7).fill(0);
  const totalByDow = new Array<number>(7).fill(0);
  for (const date of series.dates) {
    const dow = new Date(`${date}T00:00:00Z`).getUTCDay();
    totalByDow[dow] = (totalByDow[dow] ?? 0) + 1;
    if (missedDates.has(date)) missedByDow[dow] = (missedByDow[dow] ?? 0) + 1;
  }
  const rates = missedByDow.map((missed, dow) => ({ dow, rate: (totalByDow[dow] ?? 0) > 0 ? missed / totalByDow[dow]! : 0, total: totalByDow[dow] ?? 0 }));
  const worst = rates.filter((row) => row.total >= 4).sort((a, b) => b.rate - a.rate)[0];
  const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

  return {
    ...base,
    statement: worst
      ? `You missed ${missedDates.size} of ${streaks.totalDays} days. ${dayNames[worst.dow]} is the weakest day, with ${Math.round(worst.rate * 100)}% of them missed across ${worst.total} occurrences. Your consistency overall is ${Math.round(streaks.consistency * 100)}%.`
      : `You missed ${missedDates.size} of ${streaks.totalDays} days, but no single day of the week stands out.`,
    evidence: [{ description: `${missedDates.size} missed days across ${streaks.totalDays}`, sampleSize: streaks.totalDays, metricIds: [metricId] }],
    caveats: ["Day-of-week patterns often reflect a fixed commitment rather than motivation."],
  };
}

function answerPrecedingBehaviours(context: AskContext, parse: ParsedQuestion, base: Base): Answer {
  const metricId = parse.outcomeMetricId ?? "study.accuracy";
  const definition = context.registry.get(metricId);
  if (!definition) return decline(base, "I do not track a metric matching that question.");

  const series = dailySeries(context.events, definition, { fillGaps: false });
  const observed = series.values.filter(Number.isFinite);
  if (observed.length < 25) {
    return decline(base, `I have ${observed.length} days of ${definition.name.toLowerCase()} and need at least 25 to pick out your strongest days.`);
  }

  const threshold = [...observed].sort((a, b) => b - a)[Math.floor(observed.length * 0.2)]!;
  const strongDates = new Set(series.dates.filter((_, i) => (series.values[i] ?? NaN) >= threshold));
  const otherDates = series.dates.filter((date) => !strongDates.has(date));

  // Which sources were active on the calendar day before a strong day, versus
  // the day before any other observed day? Counting events would let one busy
  // day from a chatty source outweigh a source that shows up before every
  // strong day, and "the next observed outcome day" is not "the next day" when
  // the outcome has gaps — so the comparison is day-level and calendar-exact.
  const sourceDates = new Map<string, Set<string>>();
  for (const event of context.events) {
    const source = String(event.source);
    const dates = sourceDates.get(source);
    if (dates) dates.add(event.localDate);
    else sourceDates.set(source, new Set([event.localDate]));
  }

  const strongTotal = strongDates.size;
  const otherTotal = otherDates.length;
  const candidates = [...sourceDates.entries()]
    // The outcome's own source is the outcome being measured, not a behaviour
    // that precedes it.
    .filter(([source]) => source !== String(definition.source))
    .map(([source, dates]) => {
      const strongWith = [...strongDates].filter((date) => dates.has(addDays(date, -1))).length;
      const otherWith = otherDates.filter((date) => dates.has(addDays(date, -1))).length;
      const rateStrong = strongTotal > 0 ? strongWith / strongTotal : NaN;
      const rateOther = otherTotal > 0 ? otherWith / otherTotal : NaN;
      const lift = rateOther > 0 ? rateStrong / rateOther : rateStrong > 0 ? Infinity : NaN;
      return { source, strongWith, otherWith, rateStrong, rateOther, lift, days: strongWith + otherWith };
    })
    .filter((row) => row.days >= 5 && Number.isFinite(row.rateStrong) && Number.isFinite(row.rateOther));
  const leaders = candidates
    .filter((row) => row.lift > 1)
    .sort((a, b) => {
      if (a.lift !== b.lift) return b.lift - a.lift;
      if (a.rateStrong !== b.rateStrong) return b.rateStrong - a.rateStrong;
      return a.source.localeCompare(b.source);
    });

  if (leaders.length === 0) {
    return decline(
      base,
      candidates.length === 0
        ? "I do not have enough activity from other sources on the days before your strongest days."
        : "No source was more common on the day before your strongest days than on other days, so nothing stands out.",
    );
  }

  const top = leaders[0]!;
  const liftText = Number.isFinite(top.lift) ? `, ${top.lift.toFixed(1)}× as often` : "";
  return {
    ...base,
    statement:
      `Your strongest ${definition.name.toLowerCase()} days are the top 20% (at or above ${formatValue(threshold, definition.format)}). ` +
      `Activity from ${top.source} on the preceding calendar day is the most over-represented signal: it appears before ${Math.round(top.rateStrong * 100)}% of your strongest days (${top.strongWith} of ${strongTotal}) against ${Math.round(top.rateOther * 100)}% of other days (${top.otherWith} of ${otherTotal})${liftText}. ` +
      `This is a description of what tends to co-occur, not a mechanism.`,
    evidence: leaders.map((row) => ({
      description: `${row.source}: active the day before ${row.strongWith} of ${strongTotal} strongest days vs ${row.otherWith} of ${otherTotal} other days`,
      sampleSize: strongTotal + otherTotal,
      metricIds: [metricId],
    })),
    caveats: [
      "Days when you do more of everything will show up here regardless of any real effect.",
      "Nothing about this comparison was controlled — it is a starting point for a question, not an answer.",
    ],
  };
}

function answerWhatChanged(context: AskContext, base: Base): Answer {
  if (context.weeklyBriefHeadline) {
    return { ...base, statement: context.weeklyBriefHeadline, evidence: [], caveats: [] };
  }
  return decline(base, "I have not generated a weekly brief yet, so I cannot tell you what changed.");
}

function answerWhatToTest(context: AskContext, base: Base): Answer {
  const testable = (context.recommendations ?? []).filter((recommendation) =>
    recommendation.nextStep.toLowerCase().includes("experiment"),
  );
  if (testable.length === 0) {
    const open = (context.hypotheses ?? []).filter((hypothesis) => hypothesis.status === "proposed");
    if (open.length === 0) {
      return decline(base, "Nothing in your data is yet strong enough to be worth a two-week experiment. Keep logging and I will flag it when something is.");
    }
    return {
      ...base,
      statement: `You have ${open.length} hypothesis(es) waiting to be tested. The first is: ${open[0]!.statement}`,
      caveats: [],
      evidence: [],
    };
  }

  const top = testable[0]!;
  return {
    ...base,
    // The next step is part of the answer: "what should I test next" is a
    // request for an instruction, not for a description.
    statement: `${top.statement} ${top.rationale} ${top.nextStep}`,
    evidence: top.evidence.map((reference) => ({
      description: reference.description,
      sampleSize: reference.eventCount,
      metricIds: reference.metricIds,
    })),
    caveats: top.caveats,
  };
}

function answerMetricSummary(context: AskContext, parse: ParsedQuestion, base: Base): Answer {
  const metricId = parse.outcomeMetricId;
  const definition = metricId ? context.registry.get(metricId) : undefined;
  if (!definition) return decline(base, "I could not tell which metric you meant.");

  const series = dailySeries(context.events, definition, { fillGaps: false });
  const values = series.values.filter(Number.isFinite);
  if (values.length < 5) return decline(base, `I only have ${values.length} days of ${definition.name.toLowerCase()}.`);

  const stats = summarise(values);
  const trend = analyseTrend(series);
  const trendText = trend.insufficient
    ? "There is not enough history to say whether it is trending."
    : trend.direction === "flat"
      ? "It is broadly flat over the period."
      : `It is ${trend.direction} by about ${formatValue(Math.abs(trend.slopePerWeek), definition.format)} per week.`;

  return {
    ...base,
    statement: `Your ${definition.name.toLowerCase()} averages ${formatValue(stats.mean, definition.format)} across ${values.length} days (median ${formatValue(stats.median, definition.format)}, range ${formatValue(stats.min, definition.format)} to ${formatValue(stats.max, definition.format)}). ${trendText}`,
    evidence: [{ description: `${values.length} days of data`, sampleSize: values.length, metricIds: [definition.id] }],
    caveats: trend.insufficient ? [trend.insufficient] : [],
  };
}

function formatValue(value: number, format?: string): string {
  if (!Number.isFinite(value)) return "n/a";
  if (format === "percent") return `${(value * 100).toFixed(1)}%`;
  if (format === "duration-minutes") return `${Math.round(value)} min`;
  return String(round(value, 2));
}
