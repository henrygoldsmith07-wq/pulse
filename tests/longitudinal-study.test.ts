/**
 * The longitudinal study: protocol pre-registration, checkpoint freezing via
 * as-of replays, immutability of the observation ledger, and the Phase-3
 * chain screening. Runs against the synthetic harness so every number is
 * real engine output.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { createSyntheticPulse } from "../src/synthetic/harness.js";
import { StudyRunner, chainAnalysis } from "../src/study/runner.js";
import {
  STUDY_PROTOCOL,
  STUDY_CHECKPOINTS,
  protocolFingerprint,
  phaseForDay,
} from "../src/study/protocol.js";
import type { StudyAdapter } from "../src/study/runner.js";

function memoryStudyAdapter(): StudyAdapter & { snapshots: unknown[] } {
  let stored: Parameters<StudyAdapter["save"]>[0] | null = null;
  return {
    snapshots: [],
    async load() {
      return stored;
    },
    async save(next) {
      stored = JSON.parse(JSON.stringify(next)) as typeof next;
      this.snapshots.push(JSON.parse(JSON.stringify(next)));
    },
  };
}

beforeEach(() => {
  globalThis.localStorage?.clear();
});

describe("the pre-registered protocol", () => {
  it("is stable â€” the fingerprint is a seal, not a suggestion", () => {
    expect(protocolFingerprint()).toBe(protocolFingerprint());
    expect(protocolFingerprint().length).toBeGreaterThan(8);
  });

  it("changes when a measurement rule changes", async () => {
    const before = protocolFingerprint();
    const mutated = JSON.parse(JSON.stringify(STUDY_PROTOCOL)) as typeof STUDY_PROTOCOL;
    (mutated.checkpoints as number[]).push(45);
    expect(protocolFingerprint(mutated)).not.toBe(before);
  });

  it("has ordered phases and an ascending checkpoint calendar", () => {
    for (let i = 1; i < STUDY_PROTOCOL.phases.length; i += 1) {
      expect(STUDY_PROTOCOL.phases[i]!.fromDay).toBeGreaterThan(STUDY_PROTOCOL.phases[i - 1]!.toDay);
    }
    const sorted = [...STUDY_CHECKPOINTS].sort((a, b) => a - b);
    expect(sorted).toEqual(STUDY_CHECKPOINTS);
  });

  it("places day 30 in phase 1, day 90 in phase 3's start region correctly", () => {
    expect(phaseForDay(30).phase).toBe(1);
    expect(phaseForDay(31).phase).toBe(2);
    expect(phaseForDay(91).phase).toBe(3);
  });
});

describe("checkpoint freezing over the synthetic user", () => {
  it("enrols on first run without observing, then freezes due checkpoints exactly once", async () => {
    const harness = await createSyntheticPulse({ days: 180, seed: "study-runner" });
    const adapter = memoryStudyAdapter();
    const runner = new StudyRunner(adapter);

    const startMs = Date.parse("2026-08-01T09:00:00Z");
    // Day 0: enrolment only.
    const enrolled = await runner.runDay(harness.pulse, { now: () => startMs });
    expect(enrolled).toBeNull();
    expect(runner.startedAt).toBe(new Date(startMs).toISOString());

    // Day 7: the first pre-registered checkpoint comes due and freezes.
    const seventh = await runner.runDay(harness.pulse, { now: () => startMs + 8 * 86_400_000 });
    expect(seventh?.day).toBe(7);
    expect(seventh?.protocolFingerprint).toBe(protocolFingerprint());
    expect(typeof seventh!.insights.findings).toBe("number");

    // Same clock again: already frozen, no duplicate.
    const repeat = await runner.runDay(harness.pulse, { now: () => startMs + 8 * 86_400_000 });
    expect(repeat).toBeNull();

    // Advance past day 30: the next calendar checkpoint freezes.
    const thirtieth = await runner.runDay(harness.pulse, { now: () => startMs + 31 * 86_400_000 });
    expect(thirtieth?.day).toBe(30);

    // The ledger is append-only across reloads through its adapter.
    const revived = new StudyRunner(adapter);
    await revived.load();
    expect(revived.list().map((c) => c.day)).toEqual([7, 30]);
    expect(revived.startedAt).toBe(new Date(startMs).toISOString());
  });

  it("freezes what Pulse believed at the cutoff, not final-state numbers", async () => {
    const harness = await createSyntheticPulse({ days: 180, seed: "study-asof" });
    const runner = new StudyRunner(memoryStudyAdapter());
    const startMs = Date.parse("2026-06-01T09:00:00Z");
    await runner.runDay(harness.pulse, { now: () => startMs });

    // The harness generated 180 days ending near its own pinned clock; pick
    // a cutoff inside the data so the replay has something to see.
    await runner.runDay(harness.pulse, { now: () => startMs + 8 * 86_400_000 });
    await runner.runDay(harness.pulse, { now: () => startMs + 31 * 86_400_000 });
    const checkpointNow = startMs + 61 * 86_400_000;
    const frozen = await runner.runDay(harness.pulse, { now: () => checkpointNow });
    expect(frozen?.day).toBe(60);

    const cutoffDate = new Date(checkpointNow - 86_400_000).toISOString().slice(0, 10);
    const replay = harness.pulse.discover({ through: cutoffDate });
    // Determinism contract: the frozen count equals the same as-of replay.
    expect(frozen!.insights.findings).toBe(replay.findings.length);
    expect(frozen!.insights.rejected).toBe(replay.rejected.length);
  });
});

describe("Phase-3 chain screening", () => {
  const CHAIN = ["exercise.volume", "sleep.duration", "wellbeing.readiness", "study.accuracy"];

  function fakePulse(findings: { metricIds: string[]; effect: { value: number }; confidence: { score: number } }[]) {
    return { findings: () => findings };
  }

  it("reports missing links honestly when evidence has not arrived yet", () => {
    const report = chainAnalysis(fakePulse([]), CHAIN);
    expect(report.missingLinks).toHaveLength(CHAIN.length - 1);
    expect(report.reading).toMatch(/Chain incomplete|Keep collecting/);
  });

  it("multiplies hop strengths into an indirect path and compares with the direct link", () => {
    const f = (a: string, b: string, value: number): { metricIds: string[]; effect: { value: number }; confidence: { score: number } } => ({
      metricIds: [a, b],
      effect: { value },
      confidence: { score: 0.8 },
    });
    const findings = [
      f("exercise.volume", "sleep.duration", 0.5),
      f("sleep.duration", "wellbeing.readiness", 0.4),
      f("wellbeing.readiness", "study.accuracy", 0.5),
      f("exercise.volume", "study.accuracy", 0.05), // much weaker direct link
    ];
    const report = chainAnalysis(fakePulse(findings), CHAIN);
    expect(report.links).toHaveLength(3);
    expect(report.indirectStrength).not.toBeNull();
    expect(Math.abs(report.indirectStrength!)).toBeGreaterThan(Math.abs(report.directStrength ?? 0));
    expect(report.reading).toMatch(/consistent with mediation/i);
  });

  it("flags when a raw direct association dominates the cascade", () => {
    const f = (a: string, b: string, value: number) => ({
      metricIds: [a, b],
      effect: { value },
      confidence: { score: 1 },
    });
    const report = chainAnalysis(
      fakePulse([
        f("exercise.volume", "sleep.duration", 0.1),
        f("sleep.duration", "wellbeing.readiness", 0.1),
        f("wellbeing.readiness", "study.accuracy", 0.1),
        f("exercise.volume", "study.accuracy", 0.9),
      ]),
      CHAIN,
    );
    expect(report.reading).toMatch(/direct association dominates/);
  });

  it("is reachable through the Pulse facade", async () => {
    const harness = await createSyntheticPulse({ days: 120, seed: "study-facade" });
    harness.pulse.discover();
    const status = harness.pulse.studyStatus();
    expect(status.enrolled).toBe(false);
    expect(status.chain.chain.length).toBeGreaterThanOrEqual(2);
    expect(typeof harness.pulse.studyFingerprint()).toBe("string");
    expect(harness.pulse.studyProtocol().title).toMatch(/longitudinal/i);
  });
});


