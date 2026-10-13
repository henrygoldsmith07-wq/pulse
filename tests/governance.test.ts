/**
 * Experiment governance.
 *
 * Pins the pre-registration machinery: an analysis-relevant fingerprint ignoring
 * presentation, locks naming the first field edited after the fact, a version
 * ledger refusing no-op snapshots, and the deviation/randomisation/carry-over/
 * contamination/adherence checks with documented thresholds. Deterministic.
 */

import { describe, expect, it } from "vitest";
import { buildAssignments, type ExperimentDesign } from "../src/experiments/design.js";
import {
  CARRYOVER_SHARE_THRESHOLD,
  DEVIATION_FLAG_COMPROMISED,
  DEVIATION_FLAG_NOTABLE,
  DeviationLedger,
  ProtocolViolationError,
  VersionLedger,
  adherenceTrajectory,
  assertUnchanged,
  blockedRandomisation,
  deriveDeviations,
  designFingerprint,
  deviationReport,
  detectCarryover,
  detectContamination,
  lockDesign,
  mergeDeviationEntries,
  validateRandomisation,
} from "../src/experiments/governance.js";
import { createRng } from "../src/statistics/random.js";

const START = "2025-07-01";

/** Hand-built A/B design over July 2025 — the standard governance fixture. */
function baseDesign(overrides: Partial<ExperimentDesign> = {}): ExperimentDesign {
  const durationDays = overrides.durationDays ?? 28;
  return {
    id: "exp-gov",
    hypothesisId: "hyp-gov",
    createdAt: "2025-06-30T00:00:00.000Z",
    type: "ab",
    title: "Governance run",
    hypothesis: "Accuracy is higher with practice.",
    conditionA: { id: "A", label: "Intervention", instruction: "Do the behaviour", behaviour: "morning" },
    conditionB: { id: "B", label: "Control", instruction: "Do not do the behaviour", behaviour: "morning" },
    targetMetricId: "study.accuracy",
    minSamplePerCondition: 10,
    durationDays,
    blockDays: 1, washoutDays: 0, baselineDays: 0, outcomeLagDays: 0,
    assumedSessionsPerWeek: 4,
    stopping: {},
    outcomes: [{ metricId: "study.accuracy", predictedDirection: "increase", predictedEffect: 0.45, role: "primary" }],
    startDate: START,
    endDate: "2025-07-28",
    assignments: buildAssignments("ab", START, durationDays, 1, "gov-seed"),
    likelyConfounders: [],
    analysisMethod: "Two-sample comparison",
    successCriteria: "CI excludes zero",
    seed: "gov-seed",
    invalidations: [],
    ...overrides,
  };
}

/** Hand-built condition sequence, e.g. "AAB" — for sequence checks. */
function seq(pattern: string): Array<{ condition: "A" | "B" }> {
  return [...pattern].map((condition) => ({ condition: condition as "A" | "B" }));
}

describe("designFingerprint", () => {
  it("is stable across calls and ignores presentation-only fields", () => {
    const design = baseDesign();
    expect(designFingerprint(design)).toBe(designFingerprint(baseDesign()));
    const reworded = { ...design, title: "New title", createdAt: "2020-01-01T00:00:00.000Z", hypothesis: "Reworded." };
    expect(designFingerprint(reworded)).toBe(designFingerprint(design));
  });

  it("changes when any analysis-relevant field changes", () => {
    const baseline = baseDesign();
    const mutations: Partial<ExperimentDesign>[] = [
      { seed: "other-seed" },
      { type: "crossover" },
      { blockDays: 7 },
      { washoutDays: 2 },
      { baselineDays: 3 },
      { outcomeLagDays: 1 },
      { assumedSessionsPerWeek: 5 },
      { minSamplePerCondition: 12 },
      { durationDays: 21 },
      { conditionA: { id: "A", label: "Intervention", instruction: "Do the behaviour", behaviour: "evening" } },
      { conditionB: { id: "B", label: "Control", instruction: "Changed", behaviour: "morning" } },
      {
        outcomes: [
          { metricId: "study.accuracy", predictedDirection: "increase", predictedEffect: 0.45, role: "primary" },
          { metricId: "wellbeing.sleep", predictedDirection: "increase", predictedEffect: 0.3, role: "secondary" },
        ],
      },
      { successCriteria: "Different criteria" },
      { stopping: { futility: { conditionalPowerFloor: 0.2, minSampleFraction: 0.5 } } },
    ];
    for (const mutation of mutations) {
      expect(designFingerprint({ ...baseline, ...mutation })).not.toBe(designFingerprint(baseline));
    }
  });

  it("digests a legacy record without optional fields instead of exploding", () => {
    const legacy = baseDesign();
    delete (legacy as Partial<ExperimentDesign>).washoutDays;
    delete (legacy as Partial<ExperimentDesign>).stopping;
    delete (legacy as Partial<ExperimentDesign>).outcomes;
    // Defaults (washout/lag/baseline = 0, stopping {}, synthetic primary) make it comparable to a modernised twin.
    expect(designFingerprint(legacy)).not.toBe("");
  });
});

describe("locking", () => {
  it("locks with fingerprint and timestamp, mutates nothing, passes unchanged designs", () => {
    const design = baseDesign();
    const before = JSON.stringify(design);
    const lock = lockDesign(design, "2025-07-01T08:00:00Z");
    expect(lock.locked).toBe(true);
    expect(lock.fingerprint).toBe(designFingerprint(design));
    expect(lock.lockedAt).toBe("2025-07-01T08:00:00Z");
    expect(JSON.stringify(design)).toBe(before);
    expect(() => assertUnchanged(baseDesign(), lock)).not.toThrow();
    expect(() => assertUnchanged({ ...baseDesign(), title: "Retitled" }, lock)).not.toThrow();
  });

  it("throws naming the FIRST divergent pre-registered field", () => {
    const lock = lockDesign(baseDesign(), "2025-07-01");
    try {
      assertUnchanged({ ...baseDesign(), seed: "tampered", successCriteria: "also changed" }, lock);
      expect.unreachable("assertUnchanged should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(ProtocolViolationError);
      const violation = error as ProtocolViolationError;
      expect(violation.field).toBe("seed");
      expect(violation.message).toMatch(/Protocol violation/);
      expect(violation.message).toMatch(/seed/);
      expect(violation.expected).toContain("gov-seed");
      expect(violation.actual).toContain("tampered");
    }
    // And names the field when only one quiet change slips through:
    expect(() => assertUnchanged(baseDesign({ washoutDays: 2 }), lock)).toThrow(/washoutDays/);
  });
});

describe("VersionLedger", () => {
  it("starts empty, snapshots v1 with reason, and deep-copies both ways", () => {
    const ledger = new VersionLedger();
    expect(ledger.latest()).toBeNull();
    expect(ledger.size()).toBe(0);
    const snapshot = ledger.append(baseDesign(), { at: "2025-07-01", reason: "run start" });
    expect(snapshot!.version).toBe(1);
    expect(snapshot!.reason).toBe("run start");
    expect(snapshot!.fingerprint).toBe(designFingerprint(baseDesign()));
    snapshot!.design.title = "Mutated after append";
    expect(ledger.latest()!.design.title).toBe("Governance run");
  });

  it("refuses a snapshot identical to the last one — the no-op guard", () => {
    const ledger = new VersionLedger();
    ledger.append(baseDesign(), { at: "2025-07-01", reason: "start" });
    expect(ledger.append(baseDesign(), { at: "2025-07-02", reason: "re-save" })).toBeNull();
    expect(ledger.size()).toBe(1);
    expect(ledger.history().length).toBe(1);
  });

  it("versions a real change, keeps order, and returns caller-proof copies", () => {
    const ledger = new VersionLedger();
    ledger.append(baseDesign({ washoutDays: 0 }), { at: "2025-07-01", reason: "start" });
    ledger.append(baseDesign({ washoutDays: 2 }), { at: "2025-07-05", reason: "carry-over worry" });
    const versions = ledger.history();
    expect(versions.map((snapshot) => snapshot.version)).toEqual([1, 2]);
    expect(versions[1]!.reason).toMatch(/carry-over/);
    versions[0]!.design.seed = "vandalised";
    expect(ledger.latest()!.design.seed).toBe("gov-seed");
  });
});

describe("DeviationLedger", () => {
  it("records, lists oldest-first per design, filters, copies, and counts by kind", () => {
    const ledger = new DeviationLedger();
    ledger.record({ designId: "exp-a", date: "2025-07-03", kind: "missed-assigned", detail: "forgot" });
    ledger.record({ designId: "exp-a", date: "2025-07-01", kind: "condition-mismatch" });
    ledger.record({ designId: "exp-b", date: "2025-07-02", kind: "session-outside-window" });
    const listed = ledger.list("exp-a");
    expect(listed.map((entry) => entry.date)).toEqual(["2025-07-01", "2025-07-03"]);
    expect(listed[0]!.kind).toBe("condition-mismatch");
    listed[0]!.detail = "mutated";
    expect(ledger.list("exp-a")[0]!.detail).not.toBe("mutated");
    // All four kinds always present, zeros included; other designs excluded.
    expect(ledger.countByKind("exp-a")).toEqual({
      "missed-assigned": 1,
      "session-outside-window": 0,
      "null-condition-session": 0,
      "condition-mismatch": 1,
    });
  });

  it("refuses unknown kinds and incomplete entries at the boundary", () => {
    const ledger = new DeviationLedger();
    expect(() => ledger.record({ designId: "exp-a", date: "2025-07-01", kind: "made-up" as never })).toThrow(/Unknown deviation kind/);
    expect(() => ledger.record({ designId: "", date: "2025-07-01", kind: "missed-assigned" })).toThrow(/name its design/);
    expect(() => ledger.record({ designId: "exp-a", date: "", kind: "missed-assigned" })).toThrow(/date/);
  });
});

describe("deviationReport", () => {
  const schedule = buildAssignments("crossover", START, 28, 7, "report-seed", 2);

  it("calls a clean run clean, counts assigned days only, isolates designs", () => {
    const ledger = new DeviationLedger();
    ledger.record({ designId: "exp-other", date: "2025-07-02", kind: "condition-mismatch" });
    const report = deviationReport(ledger.list(), baseDesign(), schedule);
    expect(report.total).toBe(0);
    expect(report.flag).toBe("clean");
    expect(report.worstKind).toBeNull();
    expect(report.reading).toMatch(/ran clean/);
    expect(report.reading).toMatch(/no protocol deviations/);
    expect(report.assignedDays).toBe(schedule.filter((assignment) => assignment.condition !== null).length);
    expect(report.assignedDays).toBeLessThan(schedule.length);
  });

  it("flags notable at three deviations, names the worst kind by severity", () => {
    const ledger = new DeviationLedger();
    for (const kind of ["session-outside-window", "missed-assigned", "missed-assigned"] as const) {
      ledger.record({ designId: "exp-gov", date: "2025-07-02", kind });
    }
    const report = deviationReport(ledger.list(), baseDesign(), schedule);
    expect(report.total).toBe(DEVIATION_FLAG_NOTABLE);
    expect(report.flag).toBe("notable");
    expect(report.worstKind).toBe("missed-assigned");
    expect(report.reading).toMatch(/logged 3 deviations/);
    expect(report.reading).toMatch(/worst kind missed-assigned/);
  });

  it("ranks condition-mismatch above missed-assigned regardless of counts", () => {
    const ledger = new DeviationLedger();
    ledger.record({ designId: "exp-gov", date: "2025-07-02", kind: "missed-assigned" });
    ledger.record({ designId: "exp-gov", date: "2025-07-03", kind: "condition-mismatch" });
    expect(deviationReport(ledger.list(), baseDesign(), schedule).worstKind).toBe("condition-mismatch");
  });

  it("flags compromised at six; keeps one or two inside tolerance but counted", () => {
    const six = new DeviationLedger();
    for (let day = 1; day <= DEVIATION_FLAG_COMPROMISED; day += 1) {
      six.record({ designId: "exp-gov", date: `2025-07-0${day}`, kind: "missed-assigned" });
    }
    const report = deviationReport(six.list(), baseDesign(), schedule);
    expect(report.flag).toBe("compromised");
    expect(report.reading).toMatch(/treat the contrast as compromised/);

    const band = new DeviationLedger();
    band.record({ designId: "exp-gov", date: "2025-07-02", kind: "missed-assigned" });
    const tolerated = deviationReport(band.list(), baseDesign(), schedule);
    expect(tolerated.flag).toBe("clean");
    expect(tolerated.reading).toMatch(/logged 1 deviation/);
    expect(tolerated.reading).toMatch(/read them before trusting the effect size/);
  });
});

describe("deriveDeviations", () => {
  it("derives a missed assigned day from the schedule, with no human input", () => {
    // The whole point: a run nobody complained about must not read as a run
    // with nothing to report.
    const derived = deriveDeviations({
      designId: "exp-gov",
      assignedDates: ["2025-07-01", "2025-07-02", "2025-07-03"],
      observedDates: ["2025-07-01", "2025-07-03"],
      outOfWindowDates: [],
      nullConditionDates: [],
      asOf: "2025-07-03",
    });
    expect(derived).toHaveLength(1);
    expect(derived[0]!.kind).toBe("missed-assigned");
    expect(derived[0]!.date).toBe("2025-07-02");
    expect(derived[0]!.designId).toBe("exp-gov");
  });

  it("never invents a missed day for an assigned day still in the future", () => {
    // A run in progress has assigned days ahead of it. Counting those as
    // missed would manufacture failure out of a calendar.
    const derived = deriveDeviations({
      designId: "exp-gov",
      assignedDates: ["2025-07-01", "2025-07-02", "2025-07-03"],
      observedDates: ["2025-07-01"],
      outOfWindowDates: [],
      nullConditionDates: [],
      asOf: "2025-07-01",
    });
    expect(derived).toHaveLength(0);
  });

  it("derives out-of-window sessions and sessions on a no-condition day", () => {
    const derived = deriveDeviations({
      designId: "exp-gov",
      assignedDates: ["2025-07-01"],
      observedDates: ["2025-07-01", "2025-07-05"],
      outOfWindowDates: ["2025-06-30"],
      nullConditionDates: ["2025-07-05"],
      asOf: "2025-07-06",
    });
    expect(derived.map((entry) => entry.kind).sort()).toEqual(["null-condition-session", "session-outside-window"]);
  });

  it("never derives condition-mismatch, which no metric observation can see", () => {
    // Inferring it would be inventing the evidence the report exists to weigh.
    const derived = deriveDeviations({
      designId: "exp-gov",
      assignedDates: ["2025-07-01", "2025-07-02"],
      observedDates: ["2025-07-01", "2025-07-02"],
      outOfWindowDates: [],
      nullConditionDates: [],
      asOf: "2025-07-02",
    });
    expect(derived).toHaveLength(0);
    expect(derived.some((entry) => entry.kind === "condition-mismatch")).toBe(false);
  });

  it("is deterministic and orders same-day entries by severity", () => {
    const input = {
      designId: "exp-gov",
      assignedDates: ["2025-07-01"],
      observedDates: ["2025-07-01"],
      outOfWindowDates: ["2025-07-01"],
      nullConditionDates: ["2025-07-01"],
      asOf: "2025-07-02",
    };
    const first = deriveDeviations(input);
    const second = deriveDeviations(input);
    expect(first).toEqual(second);
    // condition-mismatch is not derivable, so null-condition outranks outside-window.
    expect(first.map((entry) => entry.kind)).toEqual(["null-condition-session", "session-outside-window"]);
    expect(first.map((entry) => entry.seq)).toEqual([1, 2]);
  });
});

describe("mergeDeviationEntries", () => {
  it("keeps the reported entry when the machine derives the same day and kind", () => {
    // The human's detail is strictly more informative, and a duplicate would
    // inflate the severity count without adding evidence.
    const reported = [
      { designId: "exp-gov", date: "2025-07-02", kind: "missed-assigned" as const, detail: "I was travelling", seq: 1 },
    ];
    const derived = [
      { designId: "exp-gov", date: "2025-07-02", kind: "missed-assigned" as const, detail: "No session recorded on an assigned day.", seq: 1 },
    ];
    const merged = mergeDeviationEntries(reported, derived);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.detail).toBe("I was travelling");
  });

  it("adds derived entries the person did not report, and keeps both otherwise", () => {
    const reported = [
      { designId: "exp-gov", date: "2025-07-02", kind: "condition-mismatch" as const, detail: "wrong arm", seq: 1 },
    ];
    const derived = [
      { designId: "exp-gov", date: "2025-07-02", kind: "missed-assigned" as const, detail: "derived", seq: 1 },
    ];
    const merged = mergeDeviationEntries(reported, derived);
    expect(merged).toHaveLength(2);
    expect(merged.map((entry) => entry.kind).sort()).toEqual(["condition-mismatch", "missed-assigned"]);
  });
});

describe("validateRandomisation", () => {
  it("calls a shuffled balanced pool sound and derives the alternation expectation", () => {
    const assignments = buildAssignments("ab", START, 28, 1, "balanced-seed").filter(
      (assignment) => assignment.condition !== null,
    );
    const check = validateRandomisation(assignments);
    expect(check.countA).toBe(14);
    expect(check.countB).toBe(14);
    expect(check.imbalanceRatio).toBe(0);
    expect(check.verdict).toBe("sound");
    const n = check.total;
    expect(check.expectedAlternationRate).toBeCloseTo((2 * check.countA * check.countB) / (n * (n - 1)), 10);

    // Near-perfect alternation is noted, not penalised: perfectly balanced, runs of 1 — but predictable.
    const alternating = validateRandomisation(seq("AB".repeat(8)));
    expect(alternating.alternationRate).toBe(1);
    expect(alternating.verdict).toBe("sound");
    expect(alternating.notes.join(" ")).toMatch(/predict/);
  });

  it("spans the verdicts: sound runs, acceptable drift, suspect decay", () => {
    const longRun = validateRandomisation(seq(`${"A".repeat(12)}${"B".repeat(4)}`), { expectedBalance: 0.75 });
    expect(longRun.longestRun).toBe(12);
    expect(longRun.verdict).toBe("suspect");
    expect(longRun.notes.join(" ")).toMatch(/time trend/);

    // 14 vs 10 of 24 days -> ~8.3% off the 50% expectation: past sound (5%), inside acceptable (15%).
    const chars = "AB".repeat(12).split("");
    chars[1] = "A";
    chars[3] = "A";
    const acceptable = validateRandomisation(chars.map((condition) => ({ condition: condition as "A" | "B" })));
    expect(acceptable.countA).toBe(14);
    expect(acceptable.imbalanceRatio).toBeCloseTo(14 / 24 - 0.5, 10);
    expect(acceptable.verdict).toBe("acceptable");
    expect(acceptable.notes.join(" ")).toMatch(/14 vs 10/);

    const suspect = validateRandomisation(seq(`${"A".repeat(18)}${"B".repeat(6)}`));
    expect(suspect.verdict).toBe("suspect");
    expect(suspect.notes.join(" ")).toMatch(/18 vs 6/);
  });

  it("honours a non-even expected split", () => {
    const check = validateRandomisation(seq(`A${"B".repeat(3)}`.repeat(4)), { expectedBalance: 0.25 });
    expect(check.countA).toBe(4);
    expect(check.countB).toBe(12);
    expect(check.imbalanceRatio).toBe(0);
    expect(check.verdict).toBe("sound");
  });

  it("refuses thin schedules and out-of-range expected balances", () => {
    expect(() => validateRandomisation(seq("ABAB"))).toThrow(/at least 8/);
    expect(() => validateRandomisation(seq("AB".repeat(8)), { expectedBalance: 0 })).toThrow(/strictly between/);
    expect(() => validateRandomisation(seq("AB".repeat(8)), { expectedBalance: 1 })).toThrow(/strictly between/);
  });
});

describe("blockedRandomisation", () => {
  it("produces exactly balanced sequences, deterministically for a seed", () => {
    for (const seed of ["block-a", "block-b", "block-c"]) {
      const sequence = blockedRandomisation(24, [4, 6], createRng(seed));
      expect(sequence.length).toBe(24);
      expect(sequence.filter((condition) => condition === "A").length).toBe(12);
    }
    expect(blockedRandomisation(20, [4], createRng("same-seed"))).toEqual(blockedRandomisation(20, [4], createRng("same-seed")));
  });

  it("never lets cumulative imbalance exceed half the largest block, tails included", () => {
    const sequence = blockedRandomisation(60, [4, 6], createRng("prefix-check"));
    let drift = 0;
    let worst = 0;
    for (const condition of sequence) {
      drift += condition === "A" ? 1 : -1;
      worst = Math.max(worst, Math.abs(drift));
    }
    expect(worst).toBeLessThanOrEqual(3);

    const odd = blockedRandomisation(15, [4], createRng("tail"));
    expect(odd.length).toBe(15);
    expect(Math.abs(odd.filter((condition) => condition === "A").length - 7)).toBeLessThanOrEqual(1);
  });

  it("refuses invalid block sizes and lengths", () => {
    expect(() => blockedRandomisation(10, [], createRng("x"))).toThrow(/must not be empty/);
    expect(() => blockedRandomisation(10, [3], createRng("x"))).toThrow(/even integer/);
    expect(() => blockedRandomisation(10, [0], createRng("x"))).toThrow(/even integer/);
    expect(() => blockedRandomisation(1, [4], createRng("x"))).toThrow(/at least 2 days/);
  });
});

describe("detectCarryover", () => {
  it("flags a retained gap and stays quiet once decayed past the threshold", () => {
    expect(CARRYOVER_SHARE_THRESHOLD).toBe(0.25);
    const flagged = detectCarryover([
      { blockLabel: "Block 1", mean: 0.70, washoutMean: 0.65 }, // retains 67% of the 0.15 gap
      { blockLabel: "Block 2", mean: 0.55 },
    ]);
    expect(flagged.suspected).toBe(true);
    expect(flagged.detail).toMatch(/kept \d+%/);
    expect(flagged.detail).toMatch(/not fully decayed/);

    // separation 0.15; residual 0.02 -> ~13% retained, below the threshold.
    const decayed = detectCarryover([
      { blockLabel: "Block 1", mean: 0.70, washoutMean: 0.57 },
      { blockLabel: "Block 2", mean: 0.55 },
    ]);
    expect(decayed.suspected).toBe(false);
    expect(decayed.detail).toMatch(/no carry-over suspected/);
  });

  it("handles the honest edges: no data, tied blocks, single block, multiple flags", () => {
    expect(detectCarryover([{ blockLabel: "Only", mean: 1 }]).detail).toMatch(/at least two blocks/);

    const noData = detectCarryover([
      { blockLabel: "Block 1", mean: 0.7 },
      { blockLabel: "Block 2", mean: 0.55 },
    ]);
    expect(noData.suspected).toBe(false);
    expect(noData.detail).toMatch(/cannot be checked/);

    // A tie contributes nothing; a washout ABOVE the previous block (>100% share) is rebound, not decay.
    const tied = detectCarryover([
      { blockLabel: "B1", mean: 0.6, washoutMean: 0.9 },
      { blockLabel: "B2", mean: 0.6, washoutMean: 0.52 },
      { blockLabel: "B3", mean: 0.5 },
    ]);
    expect(tied.suspected).toBe(false);
    expect(tied.detail).toMatch(/no carry-over suspected/);

    const both = detectCarryover([
      { blockLabel: "B1", mean: 0.8, washoutMean: 0.75 },
      { blockLabel: "B2", mean: 0.6, washoutMean: 0.55 },
      { blockLabel: "B3", mean: 0.4 },
    ]);
    expect(both.suspected).toBe(true);
    expect(both.detail.match(/kept \d+%/g)?.length).toBe(2);
  });
});

describe("detectContamination", () => {
  const crossover = baseDesign({
    type: "crossover",
    blockDays: 7,
    assignments: buildAssignments("crossover", START, 28, 7, "contam-seed", 2),
  });
  const washoutDate = crossover.assignments.find((assignment) => assignment.condition === null)!.date;

  it("flags mixed-label days, and condition activity on a no-condition day", () => {
    const result = detectContamination(
      [
        { date: "2025-07-01", conditionLabelsSeen: ["Intervention"] },
        { date: "2025-07-02", conditionLabelsSeen: ["Intervention", "Control"] },
      ],
      crossover,
    );
    expect(result.contaminatedDates).toEqual(["2025-07-02"]);
    expect(result.share).toBeCloseTo(0.5, 10);
    expect(result.verdict).toMatch(/cannot tell the conditions apart/);

    const onWashout = detectContamination([{ date: washoutDate, conditionLabelsSeen: ["Control"] }], crossover);
    expect(onWashout.contaminatedDates).toEqual([washoutDate]);
    expect(onWashout.share).toBe(1);
  });

  it("calls a clean log clean and matches labels exactly, not fuzzily", () => {
    const clean = detectContamination(
      [{ date: "2025-07-01", conditionLabelsSeen: [] }, { date: "2025-07-02", conditionLabelsSeen: ["Intervention"] }],
      crossover,
    );
    expect(clean.contaminatedDates).toEqual([]);
    expect(clean.share).toBe(0);
    expect(clean.verdict).toMatch(/^No session mixed/);

    const fuzzy = detectContamination(
      [{ date: "2025-07-01", conditionLabelsSeen: ["intervention extra", "control-ish"] }],
      crossover,
    );
    expect(fuzzy.contaminatedDates).toEqual([]);
  });
});

describe("adherenceTrajectory", () => {
  const july = (day: number): string => `2025-07-${String(day).padStart(2, "0")}`;

  it("summarises weekly rates and a flat trend for perfect adherence", () => {
    const days = Array.from({ length: 14 }, (_, index) => ({ date: july(index + 1), followed: true }));
    const trajectory = adherenceTrajectory(days, { horizonDays: 28 });
    expect(trajectory.weeklyRate).toEqual([1, 1]);
    expect(trajectory.observedRate).toBe(1);
    expect(trajectory.slopePerWeek).toBeCloseTo(0, 10);
    expect(trajectory.projectedFinal).toBe(1);
    expect(trajectory.reading).toMatch(/100%/);
    expect(trajectory.reading).toMatch(/recoverable/);
  });

  it("projects optimistically using the stopping-rule convention", () => {
    // 7 of 14 elapsed days followed; capturing all 14 remaining lands at 21/28.
    const days = Array.from({ length: 14 }, (_, index) => ({ date: july(index + 1), followed: index < 7 }));
    const trajectory = adherenceTrajectory(days, { horizonDays: 28 });
    expect(trajectory.projectedFinal).toBeCloseTo(21 / 28, 10);
    expect(trajectory.reading).toMatch(/recoverable/);
    expect(trajectory.slopePerWeek).toBeLessThan(0);

    const openEnded = adherenceTrajectory(Array.from({ length: 10 }, (_, index) => ({ date: july(index + 1), followed: index < 5 })));
    expect(openEnded.projectedFinal).toBe(0.5);
    expect(openEnded.reading).toMatch(/planned length/);
  });

  it("says plainly when even perfect recovery cannot reach the floor", () => {
    const days = Array.from({ length: 21 }, (_, index) => ({ date: july(index + 1), followed: index < 2 }));
    const trajectory = adherenceTrajectory(days, { horizonDays: 28 });
    expect(trajectory.projectedFinal).toBeCloseTo(9 / 28, 10);
    expect(trajectory.projectedFinal).toBeLessThan(0.4);
    expect(trajectory.reading).toMatch(/unlikely to reach the 40% floor/);
    expect(trajectory.reading).toMatch(/falling/);
  });

  it("skips empty weeks, and reports no slope inside a single week", () => {
    const spanning = adherenceTrajectory([
      { date: july(1), followed: true },
      { date: july(15), followed: false }, // week 1 had no assigned days at all
    ]);
    expect(spanning.weeklyRate).toEqual([1, 0]);
    expect(spanning.observedRate).toBe(0.5);

    const sameWeek = adherenceTrajectory([
      { date: july(1), followed: true },
      { date: july(3), followed: false },
    ]);
    expect(sameWeek.weeklyRate).toEqual([0.5]);
    expect(Number.isNaN(sameWeek.slopePerWeek)).toBe(true);
  });

  it("refuses empty input and impossible horizons", () => {
    expect(() => adherenceTrajectory([])).toThrow(/at least one assigned day/);
    expect(() => adherenceTrajectory([{ date: july(1), followed: true }], { horizonDays: 0 })).toThrow(/horizonDays/);
  });
});
