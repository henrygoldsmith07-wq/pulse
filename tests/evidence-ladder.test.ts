/**
 * The evidence ladder.
 *
 * These are the tests that matter most for the product's central promise.
 * Ranking and evidence strength are different questions, and the bug this
 * guards against is one answer being used for both: a correlation with a
 * large effect outscored almost everything and was then presented to the
 * user as an instruction to change how they live.
 */

import { describe, expect, it } from "vitest";
import {
  actionIsPermitted,
  downgradeAction,
  evidenceRung,
  supportsBehaviouralAction,
} from "../src/recommendations/ladder.js";
import { rankRecommendations } from "../src/recommendations/rank.js";
import { buildTodayBrief } from "../src/reports/today.js";
import { MetricRegistry, type MetricDefinition } from "../src/metrics/registry.js";
import type { Finding, NextAction } from "../src/discovery/finding.js";

/** A fixed clock, so a demotion is never mistaken for a timing effect. */
const NOW = (): number => Date.parse("2026-01-02T09:00:00.000Z");
const TODAY = "2026-01-02";

function metric(overrides: Partial<MetricDefinition> = {}): MetricDefinition {
  return {
    id: "focus",
    name: "Focus minutes",
    description: "Minutes of focused work.",
    category: "productivity",
    source: "revise",
    eventTypes: ["focus-session"],
    metricKey: "focusMinutes",
    unit: "minutes",
    aggregation: "mean",
    direction: "higher-better",
    role: "outcome",
    minSampleForInsight: 10,
    ...overrides,
  } as MetricDefinition;
}

/**
 * A real registry, not a stub.
 *
 * A hand-rolled stand-in for a class with behaviour quietly under-tests the
 * code it is standing in for — buildTodayBrief calls `available()` while
 * scoping events, and a stub without it fails in a way that looks like a
 * product bug rather than a test-fixture gap.
 */
function registry(m: MetricDefinition): MetricRegistry {
  return new MetricRegistry().register(m);
}

function finding(overrides: Partial<Finding> = {}): Finding {
  const action: NextAction = {
    kind: "adjust-behaviour",
    summary: "Try a 25 minute focus block tomorrow.",
    rationale: "The association is large and the sample is clean.",
    effortHours: 0.5,
  };
  return {
    id: "finding-1",
    createdAt: "2026-01-01T00:00:00.000Z",
    evidenceClass: "correlation",
    title: "Focus is higher after exercise",
    statement: "Focus was higher on days with exercise.",
    metricIds: ["focus"],
    sources: ["revise"],
    sampleSize: 40,
    sampleDescription: "40 sessions",
    effect: {
      kind: "cliffs-delta",
      value: 0.6,
      ci: [0.2, 0.9],
      magnitude: "large",
      interpretation: "Focus minutes run higher after exercise.",
    },
    confidence: { level: "moderate", score: 0.55, basis: [], limitations: [] },
    confounders: [],
    evidence: [],
    causalityNote: "This is an association, not a cause. Something else may drive both.",
    nextAction: action,
    ...overrides,
  } as Finding;
}

/** Rank a single finding against a fixed clock. */
function ranked(overrides: Partial<Finding> = {}) {
  return rankRecommendations([finding(overrides)], [], {
    registry: registry(metric()),
    now: NOW,
    today: TODAY,
  });
}
describe("evidenceRung", () => {
  it("puts a bare observation at the bottom", () => {
    expect(evidenceRung("observation")).toBe("observation");
  });

  it("separates a fresh association from one that replicated in fresh data", () => {
    expect(evidenceRung("correlation", "new")).toBe("association");
    expect(evidenceRung("correlation", "replicated")).toBe("replicated-association");
  });

  it("treats a failed replication as evidence against, not weak evidence", () => {
    // The point of this: it does not fall back to the rung the claim started
    // on. A claim that has failed to replicate has been contradicted,
    // whatever it looked like the first time.
    expect(evidenceRung("correlation", "failed-to-replicate")).toBe("observation");
    expect(evidenceRung("experiment", "failed-to-replicate")).toBe("observation");
    expect(evidenceRung("correlation", "contradicted")).toBe("observation");
  });

  it("promotes only a controlled experiment to the top rung", () => {
    expect(evidenceRung("experiment", "experimentally-supported")).toBe("experiment");
    expect(evidenceRung("experiment", "new")).toBe("experiment");
    expect(evidenceRung("observation", "experimentally-supported")).toBe("experiment");
  });

  it("defaults an absent replication status to new", () => {
    expect(evidenceRung("correlation")).toBe(evidenceRung("correlation", "new"));
  });
});

describe("supportsBehaviouralAction", () => {
  it("is true only where a causal claim is defensible", () => {
    expect(supportsBehaviouralAction("experiment")).toBe(true);
    expect(supportsBehaviouralAction("correlation", "experimentally-supported")).toBe(true);
  });

  it("is false for every observational and correlational claim, however confident", () => {
    expect(supportsBehaviouralAction("observation")).toBe(false);
    expect(supportsBehaviouralAction("correlation", "new")).toBe(false);
    // Replication strengthens a correlational claim; it does not make it
    // causal. This is the case most worth pinning down, because "it showed
    // up again in fresh data" is exactly the reasoning that sneaks past.
    expect(supportsBehaviouralAction("correlation", "replicated")).toBe(false);
    expect(supportsBehaviouralAction("hypothesis")).toBe(false);
  });
});

describe("actionIsPermitted", () => {
  it("permits looking at anything", () => {
    expect(actionIsPermitted("observation", "new", "observe")).toBe(true);
  });

  it("permits collecting data on an observation, and nothing more", () => {
    expect(actionIsPermitted("observation", "new", "collect-more-data")).toBe(true);
    expect(actionIsPermitted("observation", "new", "run-experiment")).toBe(false);
    expect(actionIsPermitted("observation", "new", "adjust-behaviour")).toBe(false);
  });

  it("does not let a replicated association instruct a behaviour change", () => {
    // Replication earns a stronger recommendation to *test*, which is a
    // recommendation about learning rather than about how to live.
    expect(actionIsPermitted("correlation", "replicated", "run-experiment")).toBe(true);
    expect(actionIsPermitted("correlation", "replicated", "adjust-behaviour")).toBe(false);
  });

  it("permits a behavioural change only after a supported experiment", () => {
    expect(actionIsPermitted("experiment", "experimentally-supported", "adjust-behaviour")).toBe(true);
    expect(actionIsPermitted("experiment", "contradicted", "adjust-behaviour")).toBe(false);
  });
});

describe("downgradeAction", () => {
  it("never invents a behavioural instruction", () => {
    const cases: ReadonlyArray<readonly [Finding["evidenceClass"], Parameters<typeof downgradeAction>[1]]> = [
      ["observation", undefined],
      ["correlation", "new"],
      ["correlation", "replicated"],
      ["correlation", "failed-to-replicate"],
      ["experiment", "contradicted"],
      ["hypothesis", "new"],
    ];
    for (const [cls, status] of cases) {
      expect(downgradeAction(cls, status)).not.toBe("adjust-behaviour");
    }
  });

  it("sends a failed replication back to observation rather than to a test", () => {
    expect(downgradeAction("correlation", "failed-to-replicate")).toBe("observe");
  });

  it("sends a replicated association to an experiment", () => {
    expect(downgradeAction("correlation", "replicated")).toBe("run-experiment");
  });
});
describe("recommendations do not escalate correlational evidence into instructions", () => {
  it("demotes a correlation that arrived carrying an imperative", () => {
    const [recommendation] = ranked();
    expect(recommendation).toBeDefined();

    // The finding's own nextAction was "adjust-behaviour" with an imperative
    // summary. It must not survive into the recommendation the user reads.
    expect(recommendation?.nextStep ?? "").not.toMatch(/Try a 25 minute focus block/);
    expect(recommendation?.rung).toBe("association");
  });

  it("keeps the finding useful: demoted, not discarded", () => {
    const result = ranked();
    // A recommendation to go and find out is a real recommendation, so this
    // is a demotion with a real next step rather than a silent drop.
    expect(result).toHaveLength(1);
    expect(result[0]?.nextStep).toMatch(/experiment designer|Keep logging/);
    expect(result[0]?.causalStatus).toBe("association");
  });

  it("keeps the causal caveat attached after the demotion", () => {
    const [recommendation] = ranked();
    expect(recommendation?.caveats.join(" ")).toMatch(/not a cause/);
  });

  it("lets a supported experiment through as a behavioural instruction", () => {
    const [recommendation] = ranked({
      evidenceClass: "experiment",
      replicationStatus: "experimentally-supported",
    });
    expect(recommendation?.nextStep).toMatch(/Try a 25 minute focus block/);
    expect(recommendation?.rung).toBe("experiment");
  });

  it("does not raise a replicated association to an instruction either", () => {
    const [recommendation] = ranked({ replicationStatus: "replicated" });
    expect(recommendation?.nextStep ?? "").not.toMatch(/Try a 25 minute focus block/);
    expect(recommendation?.rung).toBe("replicated-association");
  });

  it("does not raise a failed replication to an instruction", () => {
    // Demoted to "observe", which the ranker treats as nothing to recommend.
    // The finding itself remains in the evidence views.
    expect(ranked({ replicationStatus: "failed-to-replicate" })).toHaveLength(0);
  });

  it("is deterministic: identical inputs give an identical action", () => {
    const first = ranked();
    const second = ranked();
    expect(first.map((r) => [r.id, r.nextStep])).toEqual(second.map((r) => [r.id, r.nextStep]));
  });
});

describe("Today never headlines a correlational recommendation as the action", () => {
  const reg = registry(metric());

  const briefFor = (overrides: Partial<Finding> = {}) => {
    const [recommendation] = rankRecommendations([finding(overrides)], [], {
      registry: reg,
      now: NOW,
      today: TODAY,
    });
    return buildTodayBrief({
      registry: reg,
      today: TODAY,
      events: [],
      findings: [finding(overrides)],
      recommendations: recommendation ? [recommendation] : [],
      now: NOW,
    });
  };

  it("does not put a correlation on the action surface", () => {
    // This is the defect the ladder exists to fix: the highest-ranking
    // recommendation was presented as *the action*, whatever it was based on.
    expect(briefFor().action).toBeNull();
  });

  it("does not promote a replicated association either", () => {
    expect(briefFor({ replicationStatus: "replicated" }).action).toBeNull();
  });

  it("does put a supported experiment on the action surface", () => {
    const brief = briefFor({
      evidenceClass: "experiment",
      replicationStatus: "experimentally-supported",
    });
    expect(brief.action).not.toBeNull();
  });

  it("still reports the finding, so nothing is hidden from the user", () => {
    // The evidence is still shown; only the imperative framing is gone.
    expect(JSON.stringify(briefFor())).toMatch(/exercise/i);
  });
});
