/**
 * UI and accessibility tests.
 *
 * The UI's contract is narrow but strict: it must render every field of the
 * evidence spec, it must never render a causal claim for an observational
 * finding, and it must be operable without a mouse or a working colour sense.
 * Accessibility here is checked with axe against the real rendered output, not
 * asserted by convention.
 */

import { beforeAll, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import axe from "axe-core";
import { App } from "../src/ui/App.js";
import { CausalMapPanel } from "../src/ui/CausalMapPanel.js";
import { ErrorBoundary } from "../src/ui/ErrorBoundary.js";
import { FindingCard } from "../src/ui/FindingCard.js";
import { afterPaint, renderBootFailure } from "../src/ui/boot.js";
import { createHabitSameOriginConnector } from "../src/connectors/habit.js";
import { createRapportSameOriginConnector } from "../src/connectors/rapport.js";
import { createSyntheticPulse } from "../src/synthetic/harness.js";
import { addDays } from "../src/events/time.js";
import type { Pulse } from "../src/pulse.js";
import type { Finding } from "../src/discovery/finding.js";
import type { Hypothesis } from "../src/hypotheses/tracker.js";
import { buildKnowledgeGraph, type KnowledgeGraph } from "../src/knowledge/graph.js";
import { isDeviationKind } from "../src/experiments/governance.js";
import { DEFAULT_METRICS } from "../src/metrics/catalogue.js";

const finding: Finding = {
  id: "f1",
  createdAt: "2025-06-30T00:00:00Z",
  evidenceClass: "correlation",
  title: "Question accuracy is higher within 4h of training",
  statement: "Across 42 revision sessions, sessions within four hours of exercise had 8.7% higher question accuracy.",
  metricIds: ["study.accuracy", "exercise.volume"],
  sources: ["revise", "arise"],
  sampleSize: 42,
  sampleDescription: "18 within window vs 24 outside",
  effect: { kind: "hedges_g", value: 0.45, magnitude: "small", label: "+0.45 SD", ci: { low: 0.12, high: 0.78, level: 0.95 } },
  test: { name: "welch_t", statistic: 2.4, pValue: 0.019, adjustedP: 0.041, familySize: 98, correctionMethod: "benjamini_hochberg" },
  confidence: {
    level: "moderate",
    score: 0.62,
    reasons: ["Based on 42 observations", "Survives multiple-testing correction (adjusted p = 0.041)"],
    limitations: ["Found while scanning 98 comparisons"],
  },
  confounders: [
    { id: "time-of-day", name: "Time of day", description: "Sessions happened at different clock times.", status: "controlled", detail: "Median 16:20 vs 16:05, p = 0.62" },
    { id: "secular-trend", name: "Improvement over time", description: "One group sits later in the period.", status: "uncontrolled", detail: "Mean day 70 vs 87, p = 0.001" },
  ],
  causalityNote: "This is an association, not a cause. Something else may drive both.",
  nextAction: {
    kind: "run-experiment",
    summary: "Run a crossover experiment to test whether training before study changes the outcome",
    rationale: "The behaviour is under your control.",
    effortHours: 2,
  },
  evidence: [
    { kind: "events", description: "42 revision sessions paired with training", metricIds: ["study.accuracy"], sources: ["revise", "arise"], eventCount: 620, dateRange: { from: "2025-01-06", to: "2025-06-29" } },
  ],
  tags: ["exposure-window", "study"],
};

async function expectNoAxeViolations(container: HTMLElement): Promise<void> {
  const results = await axe.run(container, {
    rules: {
      // Landmark/region rules need a full document; these tests render fragments.
      region: { enabled: false },
    },
  });
  const messages = results.violations.map((violation) => `${violation.id}: ${violation.help}`);
  if (messages.length > 0) {
    for (const violation of results.violations) {
      console.log("AXE_DETAIL", violation.id, violation.nodes.map((node) => node.html.slice(0, 200)));
    }
  }
  expect(messages).toEqual([]);
}

describe("FindingCard renders the whole evidence contract", () => {
  it("shows what was found, the sample, the effect and the confidence", () => {
    render(<FindingCard finding={finding} />);
    expect(screen.getByText(finding.title)).toBeTruthy();
    expect(screen.getByText(finding.statement)).toBeTruthy();
    expect(screen.getByText("18 within window vs 24 outside")).toBeTruthy();
    expect(screen.getByText(/\+0\.45 SD/)).toBeTruthy();
    expect(screen.getByText(/Confidence: Moderate/)).toBeTruthy();
  });

  it("shows the interval and the corrected p-value with the size of the search", () => {
    render(<FindingCard finding={finding} />);
    expect(screen.getByText(/0\.12 to 0\.78 \(95%\)/)).toBeTruthy();
    expect(screen.getByText(/adjusted 0\.041 across 98 comparisons/)).toBeTruthy();
  });

  it("always shows the causality note", () => {
    render(<FindingCard finding={finding} />);
    const note = screen.getByRole("note");
    expect(note.textContent).toMatch(/not a cause/);
  });

  it("shows the counterfactual stress test when one was computed", () => {
    render(
      <FindingCard
        finding={{
          ...finding,
          counterfactual: {
            verdict: "fragile",
            removalsToFlipDirection: 1,
            removalsToBreakSignificance: Number.POSITIVE_INFINITY,
            fragileToSingleSitting: true,
            influentialSittings: [{ localDate: "2025-06-02", side: "A", value: 0.93 }],
            statement: "This finding hinges on a single sitting, and it is load-bearing: remove the most influential sitting and the effect reverses direction. Treat the claim as provisional.",
          },
        }}
      />,
    );
    expect(screen.getByText(/How fragile is this\?/)).toBeTruthy();
    expect(screen.getByText(/hinges on a single sitting/)).toBeTruthy();
  });

  it("says nothing about fragility when no counterfactual analysis was possible", () => {
    render(<FindingCard finding={finding} />);
    expect(screen.queryByText(/How fragile is this\?/)).toBeNull();
  });

  it("labels the evidence class so a correlation is never mistaken for a result", () => {
    render(<FindingCard finding={finding} />);
    expect(screen.getByText("Correlation")).toBeTruthy();
  });

  it("shows confounders and flags the ones that were not ruled out", () => {
    render(<FindingCard finding={finding} />);
    expect(screen.getByText(/1 not ruled out/)).toBeTruthy();
    expect(screen.getByText("Time of day")).toBeTruthy();
    expect(screen.getByText("uncontrolled")).toBeTruthy();
    expect(screen.getByText(/Mean day 70 vs 87/)).toBeTruthy();
  });

  it("says so explicitly when no confounder checks were possible", () => {
    render(<FindingCard finding={{ ...finding, confounders: [] }} />);
    expect(screen.getByText(/No confounder checks were possible/)).toBeTruthy();
  });

  it("shows which data supports the claim, with its date range and sources", () => {
    render(<FindingCard finding={finding} />);
    expect(screen.getByText(/42 revision sessions paired with training/)).toBeTruthy();
    expect(screen.getByText(/2025-01-06 to 2025-06-29/)).toBeTruthy();
    expect(screen.getByText(/from revise, arise/)).toBeTruthy();
  });

  it("shows the recommended next step, and says plainly when there is none", () => {
    const { unmount } = render(<FindingCard finding={finding} />);
    expect(screen.getByText(/Run a crossover experiment/)).toBeTruthy();
    unmount();

    render(<FindingCard finding={{ ...finding, nextAction: null }} />);
    expect(screen.getByText(/No action is justified by this evidence yet/)).toBeTruthy();
  });

  it("shows the reasoning behind the confidence grade, including its limitations", () => {
    render(<FindingCard finding={finding} />);
    expect(screen.getByText(/Based on 42 observations/)).toBeTruthy();
    expect(screen.getByText(/Found while scanning 98 comparisons/)).toBeTruthy();
  });

  it("reports feedback without mutating the finding", () => {
    const received: string[] = [];
    render(<FindingCard finding={finding} onFeedback={(id, verdict) => received.push(`${id}:${verdict}`)} />);
    fireEvent.click(screen.getByRole("button", { name: "Not useful" }));
    expect(received).toEqual(["f1:not-useful"]);
    expect(screen.getByText(finding.statement)).toBeTruthy();
  });

  it("has no accessibility violations", async () => {
    const { container } = render(<FindingCard finding={finding} onFeedback={() => {}} onDesignExperiment={() => {}} />);
    await expectNoAxeViolations(container);
  });

  it("never conveys status by colour alone", () => {
    render(<FindingCard finding={finding} />);
    // Each colour-coded state also carries a readable text label.
    expect(screen.getByText("controlled")).toBeTruthy();
    expect(screen.getByText("uncontrolled")).toBeTruthy();
    expect(screen.getByText(/Confidence: Moderate/)).toBeTruthy();
  });
});

describe("the personal causal map", () => {
  it("invents nothing — an empty record says so instead of showing relationships that were never found", () => {
    render(<CausalMapPanel />);

    expect(screen.getByRole("heading", { name: "See what might move what." })).toBeTruthy();
    // The legend is the vocabulary for what the map can show.
    for (const label of ["Observed", "Repeated", "Experiment-supported", "Contradicted", "Unknown"]) {
      expect(screen.getAllByText(label).length).toBeGreaterThan(0);
    }

    // The map used to open with five invented relationships so the demo had
    // something to look at. None of them may appear, and none of the
    // invented sample sizes with them.
    for (const invented of ["Concentration", "Cycling", "Late phone use", "Revision completion", "Test performance"]) {
      expect(screen.queryByText(invented)).toBeNull();
    }
    expect(screen.queryByText(/42 paired days/)).toBeNull();
    expect(screen.queryByText(/6-week window/)).toBeNull();

    // And the emptiness is explained rather than left blank.
    expect(screen.getByText(/will not test a pair of metrics until each has around 14 distinct days/)).toBeTruthy();
    cleanup();
  });

  it("builds every row from the engine's graph and keeps the finding's caveat visible", () => {
    const graph = buildGraphFor([finding]);
    render(<CausalMapPanel graph={graph} findings={[finding]} />);

    // The edge exists because the engine's graph put it there, and it cites
    // the finding that justifies it.
    expect(screen.getByRole("button", { name: /Training volume to Question accuracy/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Training volume to Question accuracy/ }));

    expect(screen.getByText(/^Correlation\./)).toBeTruthy();
    expect(screen.getByText(finding.sampleDescription)).toBeTruthy();
    expect(screen.getByText(new RegExp(finding.causalityNote))).toBeTruthy();
    // The sources are the real ones, not a generic label.
    expect(screen.getByText("revise, arise")).toBeTruthy();
    cleanup();
  });

  it("designs a real experiment rather than claiming one was drafted", () => {
    const graph = buildGraphFor([finding]);
    const onDesignExperiment = vi.fn(() => ({ ok: true as const, message: "Experiment designed: 14 days." }));
    render(<CausalMapPanel graph={graph} findings={[finding]} onDesignExperiment={onDesignExperiment} />);

    fireEvent.click(screen.getByRole("button", { name: /Training volume to Question accuracy/ }));
    const button = screen.getByRole("button", { name: "Design an experiment to test this" });
    fireEvent.click(button);

    // The engine was actually asked, with the finding behind the edge.
    expect(onDesignExperiment).toHaveBeenCalledWith({ kind: "finding", findingId: "f1" });
    expect(screen.getByRole("status").textContent).toMatch(/Experiment designed: 14 days\./);
    cleanup();
  });

  it("reports a refusal instead of swallowing it", () => {
    const graph = buildGraphFor([finding]);
    const onDesignExperiment = vi.fn(() => ({ ok: false as const, message: "An experiment for this already overlaps a live run." }));
    render(<CausalMapPanel graph={graph} findings={[finding]} onDesignExperiment={onDesignExperiment} />);

    fireEvent.click(screen.getByRole("button", { name: /Training volume to Question accuracy/ }));
    fireEvent.click(screen.getByRole("button", { name: "Design an experiment to test this" }));

    expect(screen.getByRole("status").textContent).toMatch(/already overlaps a live run/);
    cleanup();
  });
});

/**
 * The engine's own graph, built the way the product builds it, over the real
 * metric catalogue. A test that hand-rolled its own edges would prove nothing
 * about the map, so this uses `buildKnowledgeGraph` and lets the graph's own
 * rules apply.
 */
function buildGraphFor(findings: readonly Finding[]): KnowledgeGraph {
  const definitions = DEFAULT_METRICS.filter(
    (definition) => definition.id === "study.accuracy" || definition.id === "exercise.volume",
  );
  return buildKnowledgeGraph({ definitions, findings });
}

describe("the app shell", () => {
  let pulse: Pulse;

  beforeAll(async () => {
    const harness = await createSyntheticPulse({ days: 180, seed: "discovery-suite" });
    pulse = harness.pulse;
    pulse.discover();
  });

  it("leads with Today — one answer, what changed, and a next step", () => {
    render(<App pulse={pulse} />);
    expect(screen.getByRole("heading", { name: /Good (morning|afternoon|evening)/ })).toBeTruthy();
    // The answer-first hierarchy: one main answer with its evidence class,
    // then the ladder-governed next step and the on-demand explanation.
    expect(screen.getByText("What changed")).toBeTruthy();
    expect(screen.getByText("Recommended next step")).toBeTruthy();
    expect(screen.getByText("Why Pulse thinks this")).toBeTruthy();
    // The main answer carries its evidence class as text, never colour alone.
    const evidenceChip = document.querySelector(".today__evidence-class .evidence-chip");
    expect(evidenceChip).not.toBeNull();
    expect(evidenceChip!.textContent).toMatch(/Association|Observation|Replicated|experiment|No claim/i);
    cleanup();
  });

  it("keeps the full findings brief under Discover > Findings & brief", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));
    expect(screen.getByRole("heading", { name: "What Pulse believes" })).toBeTruthy();
    expect(screen.getByText(/survived correction across \d+ comparisons/)).toBeTruthy();
    cleanup();
  });

  it("surfaces the trust controls and routes the universal Ask entry", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));
    for (const heading of [
      "Confidence change history",
      "Contradictory evidence",
      "Automatic replication tracking",
      "Full measurement lineage",
      "Reliability profiles",
      "Research measurement loop",
      "Pulse's report card on itself",
      "What this data could have shown",
    ]) {
      expect(screen.getByRole("heading", { name: heading })).toBeTruthy();
    }

    // The self-assessment surface must render the honest default rather than
    // an empty section: with too little evidence every subsystem is ungraded,
    // and that "not yet earned" state has to be visible, not implied.
    expect(screen.getAllByText(/Not enough evidence|Strong|Moderate/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Not yet earned|Earned/).length).toBeGreaterThan(0);

    // A null result and a blind scan must not look the same. This surface has
    // to state what the data could detect, not only that nothing was found.
    expect(screen.getAllByText(/Detectable effect|Not yet/).length).toBeGreaterThan(0);

    fireEvent.change(screen.getByLabelText("Ask Pulse"), { target: { value: "What changed this week?" } });
    fireEvent.click(screen.getByRole("button", { name: "Open Ask Pulse" }));
    expect(screen.getByRole("tab", { name: "Ask Pulse" }).getAttribute("aria-selected")).toBe("true");
    expect((screen.getByLabelText(/Ask a question about your own data/) as HTMLInputElement).value).toBe("What changed this week?");
    cleanup();
  });

  it("records the recommendation response and later outcome from Today", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));
    const recommendation = pulse.recommendations()[0];
    expect(recommendation).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Try this" }));
    expect(pulse.value.valueOf(recommendation!.id)?.latestResponse).toBe("try-this");
    expect(pulse.value.valueOf(recommendation!.id)?.stage).toBe("accepted");

    const recommendationCard = screen.getByText("Recommendation follow-up", { selector: "p" }).closest("article");
    expect(recommendationCard).toBeTruthy();
    fireEvent.click(within(recommendationCard!).getByRole("button", { name: "It helped" }));
    // V2: user-reported outcome stays subjective. It must not populate the
    // measured outcome channel or the measured-value funnel.
    const value = pulse.value.valueOf(recommendation!.id)!;
    expect(value.stage).toBe("accepted");
    expect(value.outcome).toBeNull();
    expect(value.outcomeHistory).toHaveLength(0);
    expect(value.responseHistory.at(-1)?.note).toMatch(/user-reported|helped/i);
    cleanup();
  });

  it("shows the instruction, the evidence and the limits on the recommendation it asks about", () => {
    // The card is where Pulse asks for a change in behaviour, so it is the one
    // surface that must not withhold the reasons the suggestion might be
    // wrong. The engine has always computed all three; the card showed none.
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));

    const card = screen.getByText("Recommendation follow-up", { selector: "p" }).closest("article");
    expect(card).toBeTruthy();
    // What to actually do.
    expect(within(card!).getByText(/What to do:/)).toBeTruthy();
    // The evidence that supports it.
    expect(within(card!).getByText(/What supports it:/)).toBeTruthy();
    // The limits, and the reason the limits exist at all.
    expect(within(card!).getByText(/Keep in mind:/)).toBeTruthy();
    cleanup();
  });

  it("shows the engine's working for a recommendation when it is asked for", () => {
    // `pulse.explainRecommendation` had no caller in the UI. The working is
    // the arithmetic that put the recommendation on the list — the one thing
    // that makes a recommendation arguable rather than an instruction.
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));

    const card = screen.getByText("Recommendation follow-up", { selector: "p" }).closest("article");
    expect(card).toBeTruthy();
    expect(within(card!).queryByText("Expected outcome")).toBeNull();

    fireEvent.click(within(card!).getByText("Why am I seeing this?"));
    // The engine's own steps, verbatim: the score arithmetic, the source, the
    // confidence and the underlying insight.
    expect(within(card!).getByText("Expected outcome")).toBeTruthy();
    expect(within(card!).getByText("Source kind")).toBeTruthy();
    expect(within(card!).getByText(/score 0\./)).toBeTruthy();
    cleanup();
  });

  it("asks whether the person followed through, and keeps the answer", () => {
    // "I did it" and "it helped" are different facts, and the engine keeps
    // them apart: the first feeds the feasibility channel (how practical this
    // action is for this person), the second feeds the outcome channel. The
    // feasibility channel had no way in, so the engine could never learn that
    // it kept asking for something the person never did.
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));

    const card = screen.getByText("Recommendation follow-up", { selector: "p" }).closest("article");
    expect(card).toBeTruthy();
    expect(within(card!).getByText("Did you actually do it?")).toBeTruthy();

    fireEvent.click(within(card!).getByRole("button", { name: "No, I didn't" }));
    const recommendation = pulse.recommendations()[0]!;
    const value = pulse.value.valueOf(recommendation.id)!;
    expect(value.adherenceHistory).toHaveLength(1);
    expect(value.adherenceHistory[0]?.followed).toBe(false);
    // The count is shown, so the number that changes the ranking is one the
    // person can check.
    expect(within(card!).getByText(/followed through 0 times out of 1/)).toBeTruthy();
    cleanup();
  });

  it("discloses the size of the search and the expected false discoveries", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));
    expect(screen.getByText(/Expect roughly [\d.]+ of them to be false/)).toBeTruthy();
    cleanup();
  });

  it("shows the insight history with each insight's journey across scans", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));
    expect(screen.getByRole("heading", { name: "Insight history" })).toBeTruthy();
    expect(screen.getByText(/tracked across \d+ scan\(s\)/)).toBeTruthy();
    expect(screen.getAllByText("appeared").length).toBeGreaterThan(0);
    cleanup();
  });

  it("exposes primary tabs with correct roles, plus contextual secondary tabs", () => {
    render(<App pulse={pulse} />);
    // Today is active by default; only the four primary tabs are present.
    const primary = screen.getAllByRole("tab");
    expect(primary.length).toBe(4);
    expect(screen.getByRole("tab", { name: /Today/ }).getAttribute("aria-selected")).toBe("true");

    // The evidence graph is an archival tool: it lives under Library.
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Evidence" }));
    expect(screen.getByRole("tab", { name: "Evidence" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("heading", { name: "Personal evidence graph" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "See what might move what." })).toBeTruthy();

    // Source management moved under Library too, and stays reachable.
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Sources & privacy" }));
    expect(screen.getByRole("tab", { name: "Sources & privacy" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("heading", { name: "Sources, privacy and data quality" })).toBeTruthy();

    // Test is the experiment journey; the hypothesis library is its launchpad.
    fireEvent.click(screen.getByRole("tab", { name: /^Test/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Hypothesis library" }));
    expect(screen.getByRole("tab", { name: "Hypothesis library" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("heading", { name: "Personal causal hypothesis library" })).toBeTruthy();
    cleanup();
  });

  it("surfaces a pre-registered stop decision on the calendar", async () => {
    const { pulse } = await createSyntheticPulse({ days: 180, seed: "ui-stopping" });
    pulse.discover();
    const hypothesis = pulse.proposeHypotheses()[0]!;
    // An adherence floor real data cannot meet, on a run that has started and
    // not finished: the rule must fire and the reason must reach the screen.
    pulse.designExperiment(hypothesis.id, {
      startDate: addDays(pulse.calendar().today, -20),
      sessionsPerWeek: 4,
      stopping: { adherence: { minAdherence: 0.99 } },
    });

    // Whatever the rules decide, the calendar and the module must agree — the
    // defect this guards is the facade never evaluating them at all.
    const entry = pulse.calendar().entries[0]!;
    expect(entry.stopping).not.toBeNull();
    expect(entry.stopping!.rule).toBe("adherence");

    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Test/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Experiments" }));
    expect(screen.getByText(/Stopped early by a pre-registered rule/)).toBeTruthy();
    expect(screen.getByText(/adherence/i)).toBeTruthy();
    cleanup();
  });

  it("persists a reported missing-day reason instead of discarding it", async () => {
    const { pulse } = await createSyntheticPulse({ days: 200, seed: "ui-missing-day" });
    pulse.discover();
    const hypothesis = pulse.proposeHypotheses()[0]!;
    // A run with assigned days that have no measurement, so the panel offers
    // a reason for them.
    const design = pulse.designExperiment(hypothesis.id, {
      startDate: addDays(pulse.calendar().today, -30),
      sessionsPerWeek: 7,
      minSamplePerCondition: 20,
    });

    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));

    const reasonSelects = screen.queryAllByLabelText(/Reason for missing data on/);
    if (reasonSelects.length === 0) {
      // No invalid day in this synthetic window: nothing to report on.
      cleanup();
      return;
    }

    // The defect this guards: the dropdown wrote to local state and nothing
    // else, so the answer vanished and the ledger stayed empty forever.
    expect(pulse.listDeviations(design.id)).toHaveLength(0);
    fireEvent.change(reasonSelects[0]!, { target: { value: "forgot" } });

    const recorded = pulse.listDeviations(design.id);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.kind).toBe("missed-assigned");
    expect(recorded[0]!.detail).toMatch(/measurement was missed/i);
    cleanup();
  });

  it("never records a device or connector failure as the user's protocol breach", async () => {
    const { pulse } = await createSyntheticPulse({ days: 200, seed: "replication" });
    pulse.discover();
    const hypothesis = pulse.proposeHypotheses()[0]!;
    const design = pulse.designExperiment(hypothesis.id, {
      startDate: addDays(pulse.calendar().today, -30),
      sessionsPerWeek: 7,
      minSamplePerCondition: 20,
    });

    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));

    const reasonSelects = screen.queryAllByLabelText(/Reason for missing data on/);
    if (reasonSelects.length === 0) {
      cleanup();
      return;
    }

    // The person did what the design asked; the pipeline lost the reading.
    fireEvent.change(reasonSelects[0]!, { target: { value: "connector-gap" } });
    // The answer is kept — an answer that disappears on the next reload was
    // never taken — but it is stored under a kind that is never counted, so
    // the run's discipline is not charged for a broken connector.
    const recorded = pulse.listDeviations(design.id);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.kind).toBe("reported-missing-day");
    expect(recorded.filter((entry) => isDeviationKind(entry.kind))).toHaveLength(0);
    cleanup();
  });

  it("shows the reason a person already gave, instead of asking again", async () => {
    const { pulse } = await createSyntheticPulse({ days: 200, seed: "ui-missing-day" });
    pulse.discover();
    const hypothesis = pulse.proposeHypotheses()[0]!;
    pulse.designExperiment(hypothesis.id, {
      startDate: addDays(pulse.calendar().today, -30),
      sessionsPerWeek: 7,
      minSamplePerCondition: 20,
    });

    const renderPanel = (): void => {
      render(<App pulse={pulse} />);
      fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
      fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));
    };

    renderPanel();
    const first = screen.queryAllByLabelText(/Reason for missing data on/);
    if (first.length === 0) {
      cleanup();
      return;
    }
    const day = (first[0]!.getAttribute("aria-label") ?? "").replace("Reason for missing data on ", "");
    fireEvent.change(first[0]!, { target: { value: "travel" } });
    cleanup();

    // The panel is torn down and built again — the same thing a tab switch or
    // a reload does. The answer has to come back, because the answer being
    // gone is what made the question look unanswered.
    renderPanel();
    const again = screen.queryAllByLabelText(/Reason for missing data on/);
    const sameDay = again.find((select) => select.getAttribute("aria-label") === `Reason for missing data on ${day}`);
    expect(sameDay).toBeTruthy();
    expect((sameDay as HTMLSelectElement).value).toBe("travel");

    // And the person can see that their report was recorded, and what it did.
    const log = screen.getByLabelText(/^Reasons you reported for/);
    expect(within(log).getByText("Travel / unusual day")).toBeTruthy();
    expect(within(log).getByText(/counted as a deviation/)).toBeTruthy();
    cleanup();
  });

  it("shows the full provenance chain when a finding asks why it is being shown", async () => {
    const { pulse } = await createSyntheticPulse({ days: 200, seed: "replication" });
    pulse.discover();
    const findings = pulse.findings();
    if (findings.length === 0) {
      cleanup();
      return;
    }
    const finding = findings[0]!;

    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));

    const card = screen
      .getAllByRole("article")
      .find((entry) => entry.classList.contains("finding") && entry.textContent?.includes(finding.title))!;
    expect(card).toBeDefined();

    // The defect this guards: `explainFinding` had no caller in the UI, so the
    // "Why am I seeing this?" disclosure rendered only its summary and the
    // chain it promised never appeared.
    const summary = within(card).getByText("Why am I seeing this?");
    fireEvent.click(summary);

    // The chain resolves to the connector version that actually read the data.
    const expected = pulse.explainFinding(finding.id)!;
    expect(expected.steps.length).toBeGreaterThan(0);
    expect(within(card).getByText("Algorithm / version")).toBeTruthy();
    expect(within(card).getByText(expected.steps.find((step) => step.label === "Connector")!.detail)).toBeTruthy();
    cleanup();
  });

  it("shows where the doubt lives when a finding explains its confidence", async () => {
    const { pulse } = await createSyntheticPulse({ days: 200, seed: "replication" });
    pulse.discover();
    // A relationship needs two metrics to decompose; a method-split finding has
    // nothing to break down.
    const finding = pulse.findings().find((candidate) => candidate.metricIds.length >= 2);
    if (!finding) {
      cleanup();
      return;
    }

    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));

    const card = screen
      .getAllByRole("article")
      .find((entry) => entry.classList.contains("finding") && entry.textContent?.includes(finding.title))!;
    expect(card).toBeDefined();

    // The defect this guards: `relationshipConfidence` had no caller in the UI,
    // so this disclosure listed reasons and never showed which layer was weak.
    const summary = within(card).getByText("How this confidence was reached");
    fireEvent.click(summary);

    // Every layer the engine scores is rendered, named by its owning subsystem.
    const expected = pulse.relationshipConfidence({
      outcomeMetricId: finding.metricIds[0]!,
      exposureMetricId: finding.metricIds[1]!,
    });
    expect(expected.layers.length).toBeGreaterThan(0);
    expect(within(card).getByText("Statistical relationship")).toBeTruthy();
    expect(within(card).getByText("Metric coverage")).toBeTruthy();
    // An unassessable layer must say so rather than render as a zero.
    expect(within(card).getAllByText(/Not assessable|[0-9]+%/).length).toBeGreaterThan(0);
    cleanup();
  });

  it("warns about overlapping experiments on the calendar", async () => {
    // The seed matters here: the claim is about two experiments on *different*
    // metrics sharing days, so the fixture must propose hypotheses about at
    // least two different outcome metrics. The seed this test used to carry
    // ("discovery-suite") now proposes only one — the corrections that made a
    // lag scan pay for the lags it examined (#51) removed the second
    // marginal finding, and the test was never repaired with them. The seed
    // below is the one the neighbouring experiment test already uses, and it
    // proposes hypotheses about two different outcomes.
    const { pulse } = await createSyntheticPulse({ days: 180, seed: "ui" });
    pulse.discover();
    pulse.proposeHypotheses();
    // Different metrics may share days (the warning tier covers any overlap);
    // a same-metric overlap is refused outright, so pick distinct outcomes.
    const byMetric = new Map<string, Hypothesis>();
    for (const hypothesis of pulse.hypotheses.list()) {
      if (!byMetric.has(hypothesis.outcomeMetricId)) byMetric.set(hypothesis.outcomeMetricId, hypothesis);
    }
    const hypotheses = [...byMetric.values()];
    expect(hypotheses.length).toBeGreaterThanOrEqual(2);

    const today = pulse.calendar().today;
    pulse.designExperiment(hypotheses[0]!.id, { startDate: today });
    pulse.designExperiment(hypotheses[1]!.id, { startDate: today });

    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Test/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Experiments" }));
    expect(screen.getByText(/Scheduling conflict/)).toBeTruthy();
    expect(screen.getByText(/more than one experiment assigned/)).toBeTruthy();
    cleanup();
  });

  it("refuses to start a same-metric experiment that overlaps a live run", async () => {
    const { pulse } = await createSyntheticPulse({ days: 180, seed: "ui" });
    const discovery = pulse.discover();
    const hypothesis = pulse.proposeHypotheses()[0]!;
    const origin = discovery.findings.find((entry) => entry.id === hypothesis.originFindingId)!;
    expect(origin).toBeDefined();
    pulse.designExperiment(hypothesis.id, { startDate: pulse.calendar().today, sessionsPerWeek: 4 });

    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));
        // The card that produced the live run still offers to design it again;
    // asking again must explain the refusal instead of silently failing.
    // The focus card and the history entry also carry the title; it is the
    // finding card that offers to design the experiment.
    const card = screen
      .getAllByRole("article")
      .find((entry) => entry.classList.contains("finding") && entry.textContent?.includes(origin.title))!;
    expect(card).toBeDefined();
    fireEvent.click(within(card).getByRole("button", { name: "Design this experiment" }));

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toMatch(/Experiment not started/);
    expect(alert.textContent).toMatch(/same metric/);
    expect(alert.textContent).toContain("study.accuracy");
    expect(pulse.listDesigns().length).toBe(1);
    cleanup();
  });

  it("shows derived intervention periods on the calendar and the design card", async () => {
    const { pulse } = await createSyntheticPulse({ days: 180, seed: "ui" });
    pulse.discover();
    const hypothesis = pulse.proposeHypotheses()[0]!;
    pulse.designExperiment(hypothesis.id, { startDate: pulse.calendar().today, sessionsPerWeek: 4 });

    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Test/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Experiments" }));

    // The design card lists the derived periods (which condition starts is
    // seed-dependent, so accept either label).
    expect(screen.getByText("Periods")).toBeTruthy();
    expect(screen.getAllByText(/Period 1: (Intervention A|Control B)/).length).toBeGreaterThan(0);
    // Today's assignment shows its position within the current period, both in
    // the today row and the schedule.
    expect(screen.getAllByText(/· Day \d+\/\d+/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Day 1\/\d+/).length).toBeGreaterThan(0);
    cleanup();
  });

  it("shows each insight's journey across discovery scans in the History tab", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "History" }));

    expect(screen.getByRole("heading", { name: "How the insights have changed" })).toBeTruthy();
    expect(screen.getByText(/discovery scan\(s\) recorded/)).toBeTruthy();
    // Every recorded insight appears at least once, marked with its journey.
    expect(screen.getAllByText("Appeared").length).toBeGreaterThan(0);
    cleanup();
  });

  it("shows an honest empty state in History before any finding survives", async () => {
    const { pulse: empty } = await createSyntheticPulse({ days: 5, seed: "ui-history-empty" });
    render(<App pulse={empty} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(screen.getByText(/Nothing to show yet/)).toBeTruthy();
    cleanup();
  });

  it("has no accessibility violations on the history view", async () => {
    const { container } = render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    await expectNoAxeViolations(container);
    cleanup();
  });


  it("shows per-source consent, what would be read, and a revoke control", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Sources & privacy" }));
    expect(screen.getByText(/processes everything on this device/)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Reflect" })).toBeTruthy();
    expect(screen.getByText(/must be granted on its own/)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /Revoke and delete all/ }).length).toBeGreaterThan(0);
    cleanup();
  });

  it("surfaces each source's app-side opt-in, marking revoked sources as paused at source", async () => {
    const harness = await createSyntheticPulse({ days: 60, seed: "consent-overview" });
    const fresh = harness.pulse;
    const storage: Record<string, string> = {
      "habit-tracker-state-v1": JSON.stringify({ day: "2026-08-17", mirroredAt: "2026-08-17T12:00:00.000Z", habits: [], checkins: [] }),
      "habit-tracker-pulse-opt-in": "1",
      "rapport.pulse-history.v2": JSON.stringify({
        format: "le-studio.source-history",
        schemaVersion: 2,
        source: "rapport",
        connectorVersion: "2.0.0",
        generatedAt: "2026-08-17T12:00:00.000Z",
        records: [],
        cursor: null,
      }),
      "rapport-pulse-opt-in": "0",
    };
    const getItem = (key: string) => storage[key] ?? null;
    fresh.registerConnector(createHabitSameOriginConnector({ storage: { getItem } }));
    fresh.registerConnector(createRapportSameOriginConnector({ storage: { getItem } }));
    fresh.connect("habit");
    fresh.connect("rapport");

    render(<App pulse={fresh} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Sources & privacy" }));

    const cardOf = (name: string) => screen.getByRole("heading", { name }).closest("article")!;
    const paragraphWith = (card: HTMLElement, needle: string) =>
      within(card).getByText((_, node) => {
        if (!node || node.tagName !== "P") return false;
        return (node.textContent ?? "").replace(/\s+/g, " ").trim().includes(needle);
      });
    expect(paragraphWith(cardOf("Habit"), "App-side opt-in: granted")).toBeTruthy();
    expect(paragraphWith(cardOf("Rapport"), "App-side opt-in: paused at source")).toBeTruthy();
    // Sources without an app-side gate say so honestly.
    expect(paragraphWith(cardOf("Forq"), "App-side opt-in: none")).toBeTruthy();
    cleanup();
  });

  it("creates a collection and saves an active insight to it", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));
    fireEvent.change(screen.getByLabelText("New collection"), { target: { value: "Study focus" } });
    fireEvent.click(screen.getByRole("button", { name: /^Create$/ }));
    expect(screen.getByRole("heading", { name: "Study focus" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^Save$/ }));
    expect(screen.getByText("1 insight")).toBeTruthy();

    const created = pulse.insightCollections.list().find((collection) => collection.title === "Study focus");
    if (created) pulse.deleteInsightCollection(created.id);
    cleanup();
  });

  it("offers a de-identified research export from the sources view", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Sources & privacy" }));
    expect(screen.getByRole("heading", { name: "Research export" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Download research export" })).toBeTruthy();
    expect(screen.getByText(/no free text/)).toBeTruthy();
    cleanup();
  });

  it("shows the privacy audit trail, and says when there is nothing in it", async () => {
    // The trail used to be a format with no writer, so the question it exists
    // to answer — what did Pulse do with my data? — had no answer the user
    // could reach. It is now written on the shipped paths and shown here.
    const { pulse: fresh } = await createSyntheticPulse({ days: 20, seed: "ui-audit" });
    fresh.connect("revise");
    await fresh.flushAudit();

    render(<App pulse={fresh} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Sources & privacy" }));

    expect(screen.getByRole("heading", { name: "Privacy audit trail" })).toBeTruthy();
    const trail = screen.getByRole("heading", { name: "Privacy audit trail" }).closest("section")!;
    // The trail is written through a queue and read after the queue settles,
    // so the entries arrive a tick after the view does.
    await waitFor(() => expect(within(trail).getAllByText(/Consent granted/).length).toBeGreaterThan(0));
    expect(trail.textContent).toMatch(/revise/);
    // The chain is verified, and the verification is shown rather than
    // assumed.
    await waitFor(() => expect(within(trail).getByText(/Chain verified/)).toBeTruthy());
    cleanup();
  });

  it("answers a suggested question in the Ask panel", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Test/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Ask Pulse" }));
    fireEvent.click(screen.getByRole("button", { name: "When do I revise most effectively?" }));
    const answer = screen.getByText(/highest in the|I have \d+ sessions|come from only/);
    expect(answer).toBeTruthy();
    cleanup();
  });

  it("shows a real empty state rather than a fabricated one", async () => {
    const { pulse: empty } = await createSyntheticPulse({ days: 5, seed: "ui-empty" });
    empty.discover();
    render(<App pulse={empty} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));
    expect(screen.getByText(/Pulse would rather show you nothing/)).toBeTruthy();
    cleanup();
  });

  it("lets a user apply a versioned experiment template to a hypothesis", async () => {
    const { pulse: templatedPulse } = await createSyntheticPulse({ days: 30, seed: "ui-experiment-template" });
    const hypothesis = templatedPulse.hypotheses.proposeFromFinding(finding);
    expect(hypothesis).not.toBeNull();

    render(<App pulse={templatedPulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Test/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Experiments" }));

    expect(screen.getByRole("heading", { name: "Experiment templates" })).toBeTruthy();
    expect(screen.getByLabelText("Hypothesis")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Template"), { target: { value: "balanced-daily-ab-v1" } });
    fireEvent.click(screen.getByRole("button", { name: "Create experiment from template" }));

    expect(screen.getByRole("heading", { name: /A\/B test:/ })).toBeTruthy();
    expect(screen.getByText("balanced-daily-ab-v1 · v1")).toBeTruthy();
    cleanup();
  });

  it("renders the timeline as a table with a caption and row headers", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Timeline" }));
    const table = screen.getByRole("table");
    expect(within(table).getAllByRole("columnheader").length).toBe(4);
    expect(within(table).getAllByRole("rowheader").length).toBeGreaterThan(0);
    cleanup();
  });

  it("has no accessibility violations on the Today view", async () => {
    // The app leads with Today, so the default render is that view. The test
    // used to claim to cover "the insights view" while actually checking this
    // one; the insights view has its own check below.
    const { container } = render(<App pulse={pulse} />);
    expect(screen.getByRole("tab", { name: /^Today/ })).toBeTruthy();
    await expectNoAxeViolations(container);
    cleanup();
  });

  it("has no accessibility violations on the Findings & brief view", async () => {
    const { container } = render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));
    expect(document.getElementById("panel-insights")).toBeTruthy();
    await expectNoAxeViolations(container);
    cleanup();
  });

  it("has no accessibility violations on the Timeline view", async () => {
    const { container } = render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Timeline" }));
    await expectNoAxeViolations(container);
    cleanup();
  });

  it("has no accessibility violations on the Experiments view", async () => {
    const { container } = render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Test/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Experiments" }));
    await expectNoAxeViolations(container);
    cleanup();
  });

  it("has no accessibility violations on the Hypothesis library view", async () => {
    const { container } = render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Test/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Hypothesis library" }));
    await expectNoAxeViolations(container);
    cleanup();
  });

  it("has no accessibility violations on the sources view", async () => {
    const { container } = render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Sources & privacy" }));
    await expectNoAxeViolations(container);
    cleanup();
  });

  it("has no accessibility violations on the Ask view, including its labelled input", async () => {
    const { container } = render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Test/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Ask Pulse" }));
    expect(screen.getByLabelText(/Ask a question about your own data/)).toBeTruthy();
    await expectNoAxeViolations(container);
    cleanup();
  });

  it("has no accessibility violations on the statistical inspector", async () => {
    const { container } = render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Inspector" }));
    await expectNoAxeViolations(container);
    cleanup();
  });

  it("keeps the inspector's lag table inside a horizontal scroll container", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Inspector" }));
    const table = screen.getByRole("table", { name: /Multiple-testing-adjusted forward lag results/ });
    expect(table.parentElement?.className).toContain("inspector__table-scroll");
    cleanup();
  });

  it("shows the dependence-widened p-value in the inspector", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Inspector" }));
    expect(screen.getByRole("columnheader", { name: "Dependence-widened p" })).toBeTruthy();
    expect(screen.getAllByText("Dependence-widened p").length).toBeGreaterThanOrEqual(2);
    cleanup();
  });

  it("never shows a causal claim for an observational finding", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));
    const body = document.body.textContent ?? "";
    // Any use of "causes" must belong to a disclaimer, not to a claim.
    const claims = body.match(/\b(causes|caused|proves)\b/gi) ?? [];
    expect(claims).toEqual([]);
    expect(body).toMatch(/not a cause|does not establish|association/i);
    cleanup();
  });

  it("searches findings, experiments, hypotheses and the rejection trail from the Evidence tab", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Evidence search" }));
    expect(screen.getByRole("heading", { name: "Evidence search" })).toBeTruthy();
    expect(screen.getByLabelText(/Search the evidence/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText(/Search the evidence/), { target: { value: "accuracy" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    // Published findings surface first.
    expect(screen.getByText("Question accuracy is higher within 4h of training effort")).toBeTruthy();
    // The rejection trail is searchable too: questions the scan asked and declined.
    expect(screen.getAllByText("Checked, not published").length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Why it was not published/).length).toBeGreaterThan(0);
    cleanup();
  });

  it("shows an honest empty state when the evidence search matches nothing", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Evidence search" }));
    fireEvent.change(screen.getByLabelText(/Search the evidence/), { target: { value: "zzzz-no-match" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(screen.getByText(/Nothing in the evidence matches/)).toBeTruthy();
    cleanup();
  });

  it("has no accessibility violations on the Evidence view", async () => {
    const { container } = render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Evidence" }));
    await expectNoAxeViolations(container);
    cleanup();
  });

  it("has no accessibility violations on the Evidence search view, including an expanded rejection context", async () => {
    const { container } = render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Evidence search" }));
    expect(screen.getByLabelText(/Search the evidence/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Search the evidence/), { target: { value: "accuracy" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Show context" })[0]!);
    await expectNoAxeViolations(container);
    cleanup();
  });

  it("returns from a deep link to the exact query that started it", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Evidence search" }));
    fireEvent.change(screen.getByLabelText(/Search the evidence/), { target: { value: "accuracy" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    // Jump to a destination, then come back.
    const findingHit = pulse.search("accuracy").find((hit) => hit.finding)!;
    fireEvent.click(screen.getByRole("button", { name: findingHit.title }));

    const back = screen.getByRole("button", { name: /Back to search/ });
    expect(back.textContent).toContain("accuracy");
    fireEvent.click(back);

    expect(screen.getByRole("tab", { name: "Evidence search" }).getAttribute("aria-selected")).toBe("true");
    expect((screen.getByLabelText(/Search the evidence/) as HTMLInputElement).value).toBe("accuracy");
    // The results are live again, not a fresh empty state.
    expect(screen.getByText("Question accuracy is higher within 4h of training effort")).toBeTruthy();
    cleanup();
  });

  it("offers no back-to-search affordance before any search", () => {
    render(<App pulse={pulse} />);
    expect(screen.queryByRole("button", { name: /Back to search/ })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(screen.queryByRole("button", { name: /Back to search/ })).toBeNull();
    cleanup();
  });

  it("returns from a scan drill-in to the scan via the back-to-scan pill", async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const { container } = render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Evidence search" }));
    fireEvent.change(screen.getByLabelText(/Search the evidence/), { target: { value: "accuracy" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    fireEvent.click(screen.getAllByRole("button", { name: "View the scan that checked this" })[0]!);

    // Drill into a finding from the scan card: the scan stays reachable, so
    // the way back is offered on the landing tab.
    const scanFinding = pulse.insightHistory.listScans()[0]!.findings[0]!;
    fireEvent.click(screen.getByRole("button", { name: scanFinding.title }));
    expect(screen.getByRole("tab", { name: "Findings & brief" }).getAttribute("aria-selected")).toBe("true");
    await expectNoAxeViolations(container);

    // The pill names the scan and returns to it: card open again, flashed.
    const back = screen.getByRole("button", { name: /Back to scan/ });
    expect(back.textContent).toContain("scan-");
    fireEvent.click(back);

    expect(screen.getByRole("tab", { name: "History" }).getAttribute("aria-selected")).toBe("true");
    const card = document.querySelector(".scan-detail");
    expect(card).not.toBeNull();
    expect(card!.className).toContain("scan--highlight");
    expect(scrollIntoView).toHaveBeenCalled();
    cleanup();
  });

  it("offers no back-to-scan affordance before a scan is opened", () => {
    render(<App pulse={pulse} />);
    expect(screen.queryByRole("button", { name: /Back to scan/ })).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(screen.queryByRole("button", { name: /Back to scan/ })).toBeNull();
    cleanup();
  });

  it("jumps from a finding hit to its full card on the Insights tab", () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Evidence search" }));
    fireEvent.change(screen.getByLabelText(/Search the evidence/), { target: { value: "accuracy" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    const findingHit = pulse.search("accuracy").find((hit) => hit.finding)!;
    expect(findingHit.finding).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: findingHit.title }));

    // Back on Insights, with the matching card scrolled to and highlighted.
    expect(screen.getByRole("tab", { name: "Findings & brief" }).getAttribute("aria-selected")).toBe("true");
    const card = document.getElementById(`finding-${findingHit.finding!.id}`);
    expect(card).not.toBeNull();
    expect(card!.className).toContain("finding--highlight");
    expect(scrollIntoView).toHaveBeenCalled();
    cleanup();
  });

  it("jumps from a finding hit to its journey in the History tab", () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Evidence search" }));
    fireEvent.change(screen.getByLabelText(/Search the evidence/), { target: { value: "accuracy" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    const findingHit = pulse.search("accuracy").find((hit) => hit.finding)!;
    expect(findingHit.signature).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "See how this changed over time" })[0]!);

    // Now on History, with that insight's journey entry scrolled to and highlighted.
    expect(screen.getByRole("tab", { name: "History" }).getAttribute("aria-selected")).toBe("true");
    const entry = document.getElementById(`history-${findingHit.signature}`);
    expect(entry).not.toBeNull();
    expect(entry!.className).toContain("history-entry--highlight");
    expect(scrollIntoView).toHaveBeenCalled();
    cleanup();
  });

  it("jumps from a rejection hit to the scan that produced it, with totals and findings", () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Evidence search" }));
    fireEvent.change(screen.getByLabelText(/Search the evidence/), { target: { value: "accuracy" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    const rejectionHit = pulse.search("accuracy").find((hit) => hit.rejection)!;
    expect(rejectionHit.rejection).toBeDefined();
    fireEvent.click(screen.getAllByRole("button", { name: "View the scan that checked this" })[0]!);

    // Now on History with the scan rendered: totals, published findings,
    // the declined questions, and the rejection the user came from marked.
    expect(screen.getByRole("tab", { name: "History" }).getAttribute("aria-selected")).toBe("true");
    const card = document.querySelector(".scan-detail");
    expect(card).not.toBeNull();
    expect(card!.className).toContain("scan--highlight");
    expect(screen.getByText(/Findings published in this scan/)).toBeTruthy();
    expect(screen.getByText(/Questions checked and declined/)).toBeTruthy();
    expect(screen.getByText("You came from this rejection")).toBeTruthy();
    expect(card!.textContent).toContain(rejectionHit.rejection!.reason);
    expect(scrollIntoView).toHaveBeenCalled();
    cleanup();
  });

  it("keeps the scan card open on History after the arrival flash fades", () => {
    vi.useFakeTimers();
    try {
      render(<App pulse={pulse} />);
      fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Evidence search" }));
      fireEvent.change(screen.getByLabelText(/Search the evidence/), { target: { value: "accuracy" } });
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      fireEvent.click(screen.getAllByRole("button", { name: "View the scan that checked this" })[0]!);

      const arrived = document.querySelector(".scan-detail");
      expect(arrived).not.toBeNull();
      expect(arrived!.className).toContain("scan--highlight");

      // Let the flash timer elapse: the card stays open, the flash is gone.
      act(() => {
        vi.advanceTimersByTime(2500);
      });
      const after = document.querySelector(".scan-detail");
      expect(after).not.toBeNull();
      expect(after!.className).not.toContain("scan--highlight");
      expect(screen.getByText(/Findings published in this scan/)).toBeTruthy();
    } finally {
      vi.useRealTimers();
      cleanup();
    }
  });

  it("opens a finding's card from inside the scan view, making the scan a hub", () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Evidence search" }));
    fireEvent.change(screen.getByLabelText(/Search the evidence/), { target: { value: "accuracy" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    fireEvent.click(screen.getAllByRole("button", { name: "View the scan that checked this" })[0]!);

    const scanFinding = pulse.insightHistory.listScans()[0]!.findings[0]!;
    fireEvent.click(screen.getByRole("button", { name: scanFinding.title }));

    // The scan card's finding row jumped to the full card on Insights.
    expect(screen.getByRole("tab", { name: "Findings & brief" }).getAttribute("aria-selected")).toBe("true");
    const card = document.getElementById(`finding-${scanFinding.id}`);
    expect(card).not.toBeNull();
    expect(card!.className).toContain("finding--highlight");
    expect(scrollIntoView).toHaveBeenCalled();
    cleanup();
  });

  it("opens a finding's card from its History episode, completing the hub", () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;

    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "History" }));

    // Each episode carries the finding as it was computed at that scan.
    const entry = pulse.insightHistory.history()[0]!;
    const episodeFinding = entry.episodes.find((episode) => episode.finding)!.finding!;
    const detail = `${episodeFinding.effect.label} — ${episodeFinding.sampleDescription}`;
    fireEvent.click(screen.getByRole("button", { name: detail }));

    expect(screen.getByRole("tab", { name: "Findings & brief" }).getAttribute("aria-selected")).toBe("true");
    const card = document.getElementById(`finding-${episodeFinding.id}`);
    expect(card).not.toBeNull();
    expect(card!.className).toContain("finding--highlight");
    expect(scrollIntoView).toHaveBeenCalled();
    cleanup();
  });

  it("has no accessibility violations on the History view with episode links", async () => {
    const { container } = render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "History" }));
    expect(screen.getAllByRole("button", { name: /SD —/ }).length).toBeGreaterThan(0);
    await expectNoAxeViolations(container);
    cleanup();
  });

  it("has no accessibility violations on the scan view", async () => {
    const { container } = render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Evidence search" }));
    fireEvent.change(screen.getByLabelText(/Search the evidence/), { target: { value: "accuracy" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    fireEvent.click(screen.getAllByRole("button", { name: "View the scan that checked this" })[0]!);
    expect(screen.getByText(/Findings published in this scan/)).toBeTruthy();
    await expectNoAxeViolations(container);
    cleanup();
  });

  it("expands a rejection hit to show the family of questions it sat in", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Evidence search" }));
    fireEvent.change(screen.getByLabelText(/Search the evidence/), { target: { value: "accuracy" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    fireEvent.click(screen.getAllByRole("button", { name: "Show context" })[0]!);

    expect(screen.getByText("Outcome checked")).toBeTruthy();
    expect(screen.getByText(/One of \d+ question\(s\) asked about/)).toBeTruthy();
    expect(screen.getByText(/none of them were published/)).toBeTruthy();
    // The context names the whole family, not just this one question.
    expect(screen.getByText(/Failed because/)).toBeTruthy();
    cleanup();
  });
});

describe("ledger contradictions render side by side", () => {
  let pulse: Pulse;
  let targetTitle: string;
  let targetEffectLabel: string;
  let flippedId: string;

  beforeAll(async () => {
    const harness = await createSyntheticPulse({ days: 180, seed: "ui-contradiction-sides" });
    pulse = harness.pulse;
    const first = pulse.discover();
    const target = first.findings.find((finding) => finding.nextAction?.kind === "run-experiment")!;
    targetTitle = target.title;
    targetEffectLabel = target.effect.label;
    flippedId = `${target.id}-flipped`;
    // A later sighting claims the same relationship the other way; the ledger
    // records it even before any scan has produced it as a live finding.
    pulse.contradictions.annotate([
      {
        ...target,
        id: flippedId,
        createdAt: "2025-07-08T00:00:00Z",
        effect: { ...target.effect, value: -target.effect.value },
      },
    ]);
    // The belief is promoted before the conflict lands, so the next scan
    // withdraws it — the state the weekly brief must call out.
    pulse.promoteFindingToLibrary(target);
  });

  it("shows every ledger contradiction as two provenance-bearing sides", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Evidence" }));

    expect(screen.getByRole("heading", { name: "Contradictions to resolve" })).toBeTruthy();

    // Each direction is a labelled side of the same relationship.
    const positive = screen
      .getByRole("heading", { name: /Observed positive/ })
      .closest(".contradiction__side") as HTMLElement;
    const negative = screen
      .getByRole("heading", { name: /Observed negative/ })
      .closest(".contradiction__side") as HTMLElement;

    // The side backed by a live finding shows its provenance.
    expect(within(positive).getByText(targetTitle)).toBeTruthy();
    expect(within(positive).getByText(targetEffectLabel)).toBeTruthy();
    expect(within(positive).getByText(/revise/)).toBeTruthy();

    // The opposing sighting is shown even when its finding is not in the
    // current scan, carrying what the record itself holds.
    expect(within(negative).getByText(flippedId)).toBeTruthy();
    expect(within(negative).getByText(/2025-07-08/)).toBeTruthy();
    expect(within(negative).getByText(/not in the current findings/)).toBeTruthy();

    cleanup();
  });

  it("shows the affected claim as contested above its own card", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Evidence" }));
    expect(screen.getAllByText("Contested").length).toBeGreaterThanOrEqual(1);
    cleanup();
  });

  it("has no accessibility violations on the evidence view with a contradiction", async () => {
    const { container } = render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: /^Library/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Evidence" }));
    await expectNoAxeViolations(container);
    cleanup();
  });

  it("calls out the withdrawn belief on the insights view", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));
    expect(screen.getByRole("heading", { name: "Withdrawn beliefs" })).toBeTruthy();
    expect(screen.getAllByText(/pointing both ways/).length).toBeGreaterThanOrEqual(1);
    cleanup();
  });

  it("links a withdrawn belief to its side-by-side contradiction record", () => {
    render(<App pulse={pulse} />);
    fireEvent.click(screen.getByRole("tab", { name: /^Discover/ }));
    fireEvent.click(screen.getByRole("tab", { name: "Findings & brief" }));
    fireEvent.click(screen.getByRole("button", { name: "View the contradictory evidence" }));

    expect(screen.getByRole("tab", { name: "Evidence" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("heading", { name: "Contradictions to resolve" })).toBeTruthy();
    // The specific record is reachable by anchor, ready for the scroll target.
    const record = pulse.contradictions.list()[0]!;
    expect(document.getElementById(`contradiction-${record.id}`)).toBeTruthy();
    cleanup();
  });
});

describe("the deployed page survives a slow or failing boot", () => {
  it("ships a fallback inside #root so the page is never blank before React mounts", () => {
    // jsdom serves modules over http, so import.meta.url is not a file URL;
    // vitest runs with the app directory as cwd.
    const html = readFileSync(path.join(process.cwd(), "index.html"), "utf8");
    const root = html.match(/<div id="root">([\s\S]*?)<\/div>\s*<\/div>/);
    expect(root, "index.html must keep a fallback inside #root").not.toBeNull();
    expect(root?.[1]).toMatch(/role="status"/);
    expect(root?.[1]).toMatch(/Pulse/);
    // Boot markup is worthless if it needs the bundle to paint.
    expect(root?.[1]).not.toMatch(/<script/);
  });

  it("states a failed boot on the page instead of leaving the fallback up", () => {
    const container = document.createElement("div");
    container.innerHTML = '<div class="boot" role="status"><p>Generating a synthetic person</p></div>';

    renderBootFailure(container, new Error("connector registry is empty"));

    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(container.textContent).toContain("Pulse could not start");
    expect(container.textContent).toContain("connector registry is empty");
    expect(container.textContent).not.toContain("Generating a synthetic person");
    // Nothing left the browser, and the reader should be told so.
    expect(container.textContent).toMatch(/nothing was sent anywhere/);
  });

  it("reports a non-Error rejection as text rather than rendering it as markup", () => {
    const container = document.createElement("div");

    renderBootFailure(container, '<img src=x onerror="alert(1)">');

    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain('<img src=x onerror="alert(1)">');
  });

  it("yields to a paint before the caller does its expensive work", async () => {
    const order: string[] = [];
    const frames = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      order.push("frame");
      callback(0);
      return 0;
    });

    const waited = afterPaint().then(() => order.push("resumed"));
    order.push("sync");
    await waited;

    expect(order).toEqual(["frame", "sync", "resumed"]);
    frames.mockRestore();
  });
});

describe("a part of Pulse that throws does not take the app down", () => {
  it("shows what failed, says the data is untouched, and offers a retry", () => {
    // React logs the caught error itself; the boundary is what is under test.
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const Boom = () => {
      throw new Error("the scan engine gave up");
    };

    render(
      <ErrorBoundary label="The Timeline">
        <Boom />
      </ErrorBoundary>,
    );

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("The Timeline");
    expect(alert.textContent).toContain("the scan engine gave up");
    // The honest part: nothing was lost and nothing was sent.
    expect(alert.textContent).toMatch(/untouched/);
    expect(alert.textContent).toMatch(/nothing was sent anywhere/);
    expect(screen.getByRole("button", { name: /try again/i })).toBeTruthy();

    consoleError.mockRestore();
  });

  it("draws its children when nothing has gone wrong", () => {
    render(
      <ErrorBoundary label="The Timeline">
        <p>the timeline</p>
      </ErrorBoundary>,
    );
    expect(screen.getByText("the timeline")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});


