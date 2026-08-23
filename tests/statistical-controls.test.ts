/**
 * Statistical-controls pack.
 *
 * Covers the four controls that keep discovery honest under dependence and
 * keeps the system's own promises checkable:
 *
 *   - Benjamini-Yekutieli: BH made valid for positively dependent families;
 *     BY must never discover MORE than BH on the same family, and strictly
 *     fewer exactly when the dependence is strong enough to matter.
 *   - The engine's `fdrMethod` wiring: same data, "by" findings are a subset
 *     of "bh" findings, and every finding names its correction honestly.
 *   - ESS p-value widening: strong lag-1 autocorrelation widens candidate
 *     p-values before the family correction (reported in essWidenedCandidates);
 *     white-noise series are left untouched.
 *   - Calibration ledger: table maths, monotonicity violations with minimum-n
 *     guards, overall score, adapter round-trip.
 *   - Conclusion sensitivity: each overturn threshold is verified against
 *     brute-force recomputation using the real correlation machinery on
 *     synthetic series, not against the module's own algebra.
 */

import { describe, expect, it } from "vitest";
import type { PulseEvent } from "../src/events/schema.js";
import { normaliseEvent, type NormaliseContext } from "../src/events/normalise.js";
import { createDefaultRegistry } from "../src/metrics/catalogue.js";
import { discoverRelationships, type DiscoveryOptions, type DiscoveryReport } from "../src/discovery/engine.js";
import { benjaminiHochberg, benjaminiYekutieli } from "../src/statistics/multiple.js";
import { partialCorrelation, pearson, residualise } from "../src/statistics/correlation.js";
import { mean, stdDev } from "../src/statistics/descriptive.js";
import { createRng, normalDeviate } from "../src/statistics/random.js";
import {
  CalibrationLedger,
  CONFIDENCE_GRADES,
  createMemoryCalibrationAdapter,
} from "../src/history/calibration.js";
import { conclusionSensitivity } from "../src/provenance/conclusion-sensitivity.js";
import { addDays } from "../src/events/time.js";
import { autocorrelatedNulls, simpsonsParadox } from "../src/synthetic/adversarial.js";

const registry = createDefaultRegistry();
const NOW = () => Date.parse("2025-06-01T00:00:00Z");

function discover(events: readonly PulseEvent[], options: Partial<DiscoveryOptions> = {}): DiscoveryReport {
  return discoverRelationships(events, { registry, now: NOW, ...options });
}

// ---------------------------------------------------------------------------
// Benjamini-Yekutieli vs Benjamini-Hochberg
// ---------------------------------------------------------------------------

describe("benjaminiYekutieli", () => {
  it("keeps the BH result shape and never adjusts a p downward relative to it", () => {
    const palette = [0.001, 0.004, 0.01, 0.02, 0.03, 0.04] as const;
    const items = Array.from({ length: 24 }, (_, i) => ({ id: i, p: palette[i % 6]! }));
    const bh = benjaminiHochberg(items, (item) => item.p, 0.05);
    const by = benjaminiYekutieli(items, (item) => item.p, 0.05);

    expect(by.summary.method).toBe("benjamini_yekutieli");
    expect(by.summary.familySize).toBe(bh.summary.familySize);
    expect(by.results.map((r) => r.item.id)).toEqual(bh.results.map((r) => r.item.id));
    expect(by.results.map((r) => r.rank)).toEqual(bh.results.map((r) => r.rank));
    for (let i = 0; i < by.results.length; i += 1) {
      expect(by.results[i]!.adjustedP).toBeGreaterThanOrEqual(bh.results[i]!.adjustedP!);
    }
    // Adjusted p-values stay monotone in RANK within each procedure (results
    // themselves are returned in original item order).
    const byByRank = [...by.results].sort((a, b) => a.rank - b.rank);
    const bhByRank = [...bh.results].sort((a, b) => a.rank - b.rank);
    for (let i = 1; i < byByRank.length; i += 1) {
      expect(byByRank[i]!.adjustedP).toBeGreaterThanOrEqual(byByRank[i - 1]!.adjustedP!);
      expect(bhByRank[i]!.adjustedP).toBeGreaterThanOrEqual(bhByRank[i - 1]!.adjustedP!);
    }
  });

  it("discovers strictly fewer than BH on an extreme positively dependent family", () => {
    // Comonotone p-values are the worst case of positive dependence: every
    // test leans on the same latent factor. One planted signal, a wall of
    // p = 0.049 just under the line.
    const items = [
      { id: "planted", p: 0.0005 },
      ...Array.from({ length: 39 }, (_, i) => ({ id: `marginal-${i}`, p: 0.049 })),
    ];
    const level = 0.05;
    const bh = benjaminiHochberg(items, (item) => item.p, level);
    const by = benjaminiYekutieli(items, (item) => item.p, level);

    const bhIds = bh.results.filter((r) => r.significant).map((r) => r.item.id);
    const byIds = by.results.filter((r) => r.significant).map((r) => r.item.id);
    expect(bhIds.length).toBe(40); // BH waves the whole family through at 0.049 < 0.05·40/40... via step-up
    expect(byIds.length).toBe(0); // BY refuses all of them: c(40) ≈ 4.28 kills every threshold
    expect([...byIds].every((id) => bhIds.includes(id))).toBe(true);
  });

  it("still finds a clear signal planted inside a dependent family", () => {
    const items = [
      ...Array.from({ length: 3 }, (_, i) => ({ id: `signal-${i}`, p: 1e-6 })),
      ...Array.from({ length: 30 }, (_, i) => ({ id: `null-${i}`, p: 0.049 })),
    ];
    const by = benjaminiYekutieli(items, (item) => item.p, 0.05);
    const surviving = by.results.filter((r) => r.significant).map((r) => r.item.id);
    expect(surviving).toEqual(["signal-0", "signal-1", "signal-2"]);
  });
});

describe("engine fdrMethod wiring", () => {
  it("defaults to benjamini_hochberg and reports the method used", () => {
    const report = discover(simpsonsParadox().events);
    expect(report.fdrMethod).toBe("bh");
    for (const finding of report.findings) {
      expect(finding.test?.correctionMethod).toBe("benjamini_hochberg");
    }
  });

  it("produces a subset of the BH findings under 'by', labelled benjamini_yekutieli", () => {
    const events = autocorrelatedNulls("adv-ar-null-1").events;
    const bh = discover(events);
    const by = discover(events, { fdrMethod: "by" });

    expect(bh.fdrMethod).toBe("bh");
    expect(by.fdrMethod).toBe("by");
    for (const finding of by.findings) {
      expect(finding.test?.correctionMethod).toBe("benjamini_yekutieli");
    }
    for (const finding of bh.findings) {
      expect(finding.test?.correctionMethod).toBe("benjamini_hochberg");
    }

    const byIds = new Set(by.findings.map((finding) => finding.id));
    const bhIds = new Set(bh.findings.map((finding) => finding.id));
    for (const id of byIds) expect(bhIds.has(id), `BY finding ${id} missing from BH run`).toBe(true);
    expect(byIds.size).toBeLessThanOrEqual(bhIds.size);
  });
});

// ---------------------------------------------------------------------------
// D3: serial-dependence widening of candidate p-values
// ---------------------------------------------------------------------------

const SYNTH_CTX: NormaliseContext = {
  connectorId: "statistical-controls-test",
  connectorVersion: "0.1.0",
  syncId: "sync-controls",
  ingestMode: "synthetic",
  timezone: "UTC",
  now: () => NOW(),
};

function instantAt(dateISO: string, minutes: number): string {
  return new Date(Date.parse(`${dateISO}T00:00:00Z`) + minutes * 60_000).toISOString();
}

function accuracyEvent(syncId: string, date: string, index: number, value: number): PulseEvent {
  return normaliseEvent(
    {
      source: "revise",
      sourceEventId: `${syncId}-attempt-${index}`,
      type: "revise.attempt",
      category: "study",
      occurredAt: instantAt(date, 600),
      metrics: { accuracy: Math.min(0.95, Math.max(0.05, value)) },
      attributes: {},
    },
    SYNTH_CTX,
  );
}

function speakingEvent(syncId: string, date: string, index: number, value: number): PulseEvent {
  return normaliseEvent(
    {
      source: "le-studio-french",
      sourceEventId: `${syncId}-speaking-${index}`,
      type: "french.speaking",
      category: "language",
      occurredAt: instantAt(date, 1140),
      metrics: { duration_minutes: Math.min(45, Math.max(3, Math.round(value))) },
      attributes: {},
    },
    SYNTH_CTX,
  );
}

/** Independent daily noise for two metrics: no signal, no serial structure. */
function whiteNoisePairEvents(seed: string, days = 70): PulseEvent[] {
  const rngA = createRng(`${seed}:a`);
  const rngB = createRng(`${seed}:b`);
  const start = "2025-03-03";
  const events: PulseEvent[] = [];
  for (let dayIndex = 0; dayIndex < days; dayIndex += 1) {
    const date = addDays(start, dayIndex);
    events.push(accuracyEvent(seed, date, dayIndex, 0.55 + normalDeviate(rngA, 0, 0.08)));
    events.push(speakingEvent(seed, date, days + dayIndex, 18 + normalDeviate(rngB, 0, 4)));
  }
  return events;
}

describe("ESS widening of candidate p-values (autocorrelated nulls)", () => {
  it("widens nothing when the outcome series is white noise", () => {
    const report = discover(whiteNoisePairEvents("controls-white-noise"));
    expect(report.essWidenedCandidates).toBe(0);
  });

  it("widens candidates when lag-1 autocorrelation is high and annotates leaks", () => {
    const report = discover(autocorrelatedNulls("adv-ar-null-2").events);
    // phi = 0.8 AR(1): every lagged-correlation candidate rides a smooth series.
    expect(report.essWidenedCandidates).toBeGreaterThan(0);
    for (const finding of report.findings) {
      if (!finding.tags.includes("lagged-correlation")) continue;
      expect(finding.confidence.limitations.join(" ")).toMatch(/autocorrelation|serial correlation|effective sample/i);
    }
  });
});

// ---------------------------------------------------------------------------
// Confidence-grade calibration ledger
// ---------------------------------------------------------------------------

type SeedRow = readonly [spec: string, resolvedAs: "held" | "reversed" | "unclear"];

function seedLedger(rows: readonly SeedRow[]): CalibrationLedger {
  const ledger = new CalibrationLedger();
  rows.forEach(([gradeAndClaim, resolvedAs], index) => {
    const colon = gradeAndClaim.indexOf(":");
    ledger.record({
      grade: gradeAndClaim.slice(0, colon) as (typeof CONFIDENCE_GRADES)[number],
      claimId: gradeAndClaim.slice(colon + 1),
      resolvedAs,
      at: new Date(Date.parse("2025-07-01T00:00:00Z") + index * 3_600_000).toISOString(),
    });
  });
  return ledger;
}

describe("calibration ledger", () => {
  it("builds the reliability table per grade", () => {
    const ledger = seedLedger([
      ["low:c1", "held"],
      ["low:c2", "held"],
      ["low:c3", "reversed"],
      ["moderate:m1", "held"],
      ["moderate:m2", "held"],
      ["moderate:m3", "reversed"],
      ["high:h1", "held"],
      ["high:h2", "held"],
      ["high:h3", "held"],
      ["high:h4", "unclear"],
      ["very-low:v1", "reversed"],
    ]);
    const table = ledger.table();
    expect(table.map((row) => row.grade)).toEqual([...CONFIDENCE_GRADES]);

    const veryLow = table[0]!;
    expect([veryLow.issued, veryLow.held, veryLow.reversed, veryLow.unclear]).toEqual([1, 0, 1, 0]);
    expect(Number.isNaN(table[0]!.holdRate)).toBe(false);

    const low = table[1]!;
    expect([low.issued, low.held, low.reversed, low.unclear]).toEqual([3, 2, 1, 0]);
    expect(low.holdRate).toBeCloseTo(2 / 3, 12);

    const high = table[3]!;
    expect(high.issued).toBe(4);
    expect(high.unclear).toBe(1);
    expect(high.holdRate).toBeCloseTo(3 / 4, 12);
  });

  it("flags a higher grade holding less often as a monotonicity violation", () => {
    const ledger = seedLedger([
      ...Array.from({ length: 5 }, (_, i) => [`low:l${i}`, "held"] as const),
      ...Array.from({ length: 5 }, (_, i) => [`high:h${i}`, i === 0 ? "held" : "reversed"] as const),
    ]);
    const violations = ledger.violations({ minimumPerGrade: 5 });
    expect(violations).toHaveLength(1);
    expect(violations[0]!.weakerGrade).toBe("low");
    expect(violations[0]!.strongerGrade).toBe("high");
    expect(violations[0]!.weakerHoldRate).toBeGreaterThan(violations[0]!.strongerHoldRate);
    expect(ledger.score({ minimumPerGrade: 5 })).toBe(0);
    expect(ledger.report({ minimumPerGrade: 5 }).reading).toMatch(/MONOTONICITY VIOLATION/i);
  });

  it("scores a well-ordered ladder at 1 with no violations", () => {
    const ledger = seedLedger([
      ...Array.from({ length: 5 }, (_, i) => [`low:l${i}`, i % 2 ? "held" : "reversed"] as const),
      ...Array.from({ length: 6 }, (_, i) => [`moderate:m${i}`, i % 2 ? "held" : "unclear"] as const),
      ...Array.from({ length: 5 }, (_, i) => [`high:h${i}`, "held"] as const),
    ]);
    expect(ledger.violations()).toEqual([]);
    expect(ledger.score()).toBe(1);
  });

  it("respects the minimum-n guard: thin grades are never compared", () => {
    const ledger = seedLedger([
      ...Array.from({ length: 4 }, (_, i) => [`low:l${i}`, "held"] as const),
      ...Array.from({ length: 5 }, (_, i) => [`high:h${i}`, "reversed"] as const),
    ]);
    // low has only 4 resolutions — below the guard — so no comparison fires.
    expect(ledger.violations()).toEqual([]);
    expect(ledger.score()).toBeNull();
  });

  it("resolves each claim once; later duplicates cannot rewrite history", () => {
    const ledger = new CalibrationLedger();
    ledger.record({ grade: "moderate", claimId: "claim-1", resolvedAs: "held", at: "2025-07-01T00:00:00Z" });
    ledger.record({ grade: "moderate", claimId: "claim-1", resolvedAs: "reversed", at: "2025-07-02T00:00:00Z" });
    expect(ledger.size()).toBe(1);
    expect(ledger.listRecords()[0]!.resolvedAs).toBe("held");
  });

  it("rejects malformed records at the boundary", () => {
    const ledger = new CalibrationLedger();
    expect(() =>
      ledger.record({ grade: "certain" as never, claimId: "x", resolvedAs: "held", at: "2025-07-01T00:00:00Z" }),
    ).toThrow(/grade/i);
    expect(() =>
      ledger.record({ grade: "high", claimId: "x", resolvedAs: "maybe" as never, at: "2025-07-01T00:00:00Z" }),
    ).toThrow(/resolution/i);
    expect(() => ledger.record({ grade: "high", claimId: "  ", resolvedAs: "held", at: "2025-07-01T00:00:00Z" })).toThrow(/claimId/i);
    expect(() => ledger.record({ grade: "high", claimId: "x", resolvedAs: "held", at: "not-a-date" })).toThrow(/timestamp/i);
  });

  it("round-trips through an adapter and stays idempotent after reload", async () => {
    const adapter = createMemoryCalibrationAdapter();
    const writer = new CalibrationLedger(adapter);
    writer.record({ grade: "low", claimId: "c1", resolvedAs: "held", at: "2025-07-01T00:00:00Z" });
    writer.record({ grade: "moderate", claimId: "m1", resolvedAs: "held", at: "2025-07-01T01:00:00Z" });
    writer.record({ grade: "high", claimId: "h1", resolvedAs: "reversed", at: "2025-07-01T02:00:00Z" });
    await writer.persist();

    const reader = new CalibrationLedger(adapter);
    await reader.load();
    expect(reader.size()).toBe(3);
    expect(reader.table().find((row) => row.grade === "high")?.reversed).toBe(1);

    // A replayed sync re-recording everything changes nothing.
    reader.record({ grade: "low", claimId: "c1", resolvedAs: "held", at: "2025-07-01T00:00:00Z" });
    expect(reader.size()).toBe(3);
  });

  it("defends its record list against caller mutation", () => {
    const ledger = seedLedger([["low:c1", "held"]]);
    const records = ledger.listRecords();
    records.pop();
    expect(ledger.size()).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Conclusion sensitivity — thresholds vs brute-force recomputation
// ---------------------------------------------------------------------------

/**
 * Builds two mean-centred, unit-variance vectors whose SAMPLE Pearson r is
 * exactly `rho` (up to float dust), plus a vector orthogonal to both. The
 * orthogonaliser is OLS residualisation — the real machinery, not a mock —
 * and draws its OWN random stream: residualising the vector already used to
 * build `y` would leave near-zero dust that, rescaled to unit variance,
 * correlates arbitrarily with everything.
 */
function exactCorrelationTriple(n: number, rho: number, seed: string) {
  const rng = createRng(seed);
  const rawX = Array.from({ length: n }, () => normalDeviate(rng, 0, 1));
  const rawG = Array.from({ length: n }, () => normalDeviate(rng, 0, 1));
  const rawO = Array.from({ length: n }, () => normalDeviate(rng, 0, 1));

  const centreScale = (values: readonly number[]): number[] => {
    const m = mean(values);
    const s = stdDev(values);
    return values.map((value) => (value - m) / s);
  };
  const xn = centreScale(rawX);
  const en1 = centreScale(residualise(rawG, [xn]));
  const yn = xn.map((xValue, i) => rho * xValue + Math.sqrt(Math.max(0, 1 - rho * rho)) * en1[i]!);
  const en2 = centreScale(residualise(rawO, [xn, yn]));

  return { x: xn, y: yn, ortho: en2 };
}

/**
 * A confounder correlated exactly q with BOTH sides. With x ⊥ y ⊥ o (unit
 * variance each) and c = w·x + w·y + γ·o, unit variance forces
 * γ² = 1 − 2w²(1+ρ) where w = q/(1+ρ) — the PSD bound of the target
 * correlation matrix, reached exactly at q = sqrt((1+ρ)/2).
 */
function symmetricConfounder(
  x: readonly number[],
  y: readonly number[],
  ortho: readonly number[],
  q: number,
): number[] {
  const rho = pearson(x, y).r;
  const weight = q / (1 + rho);
  const gamma = Math.sqrt(Math.max(0, 1 - 2 * weight * weight * (1 + rho)));
  return x.map((xValue, i) => weight * xValue + weight * y[i]! + gamma * ortho[i]!);
}

describe("conclusion sensitivity", () => {
  const N = 140;
  const RHO = 0.45;

  function baseInput() {
    const { x, y } = exactCorrelationTriple(N, RHO, "controls-signflip");
    const result = pearson(x, y);
    expect(result.r).toBeCloseTo(RHO, 10); // construction sanity
    return {
      effect: { value: result.r, ci: result.ci },
      sampleSize: N,
      adjustedP: result.pValue,
      alpha: 0.05,
    };
  }

  it("returns ordered, sentence-bearing changes most-fragile-first", () => {
    const input = baseInput();
    const changes = conclusionSensitivity(input);
    expect(changes.length).toBe(3);
    const kinds = changes.map((change) => change.change);
    expect(new Set(kinds)).toEqual(new Set(["effect-sign-flip", "additional-null-days", "single-confounder"]));
    for (const change of changes) {
      expect(Number.isFinite(change.threshold)).toBe(true);
      expect(change.plainSentence.length).toBeGreaterThan(20);
      expect(change.plainSentence.endsWith(".")).toBe(true);
    }
  });

  it("sign-flip threshold brackets alpha under brute-force recomputation", () => {
    const input = baseInput();
    const changes = conclusionSensitivity(input);
    const signFlip = changes.find((change) => change.change === "effect-sign-flip")!;
    const magnitude = Math.abs(signFlip.threshold);

    // Sweep |r| around the predicted flip point on freshly constructed
    // series; find where the two-sided p actually crosses alpha.
    let crossing = NaN;
    for (let probe = magnitude - 0.06; probe <= magnitude + 0.06 + 1e-12; probe += 0.01) {
      if (probe <= 0) continue;
      const { x, y } = exactCorrelationTriple(N, probe, `controls-probe-${probe.toFixed(2)}`);
      if (pearson(x, y).pValue <= 0.05) {
        crossing = probe;
        break;
      }
    }
    expect(Number.isFinite(crossing)).toBe(true);
    // The module uses the first-order proportional model (constant se at the
    // observed point); the true se(r) shrinks away from zero, so the honest
    // tolerance is documented slack, not float equality.
    expect(crossing).toBeGreaterThanOrEqual(magnitude * 0.7);
    expect(crossing).toBeLessThanOrEqual(magnitude * 1.35);
  });

  it("single-confounder threshold matches brute-force retention crossing", () => {
    const input = baseInput();
    const changes = conclusionSensitivity(input);
    const confounder = changes.find((change) => change.change === "single-confounder")!;
    const predictedQ = confounder.threshold;
    expect(predictedQ).toBeGreaterThan(0.3);
    expect(predictedQ).toBeLessThan(0.99);

    const { x, y, ortho } = exactCorrelationTriple(N, RHO, "controls-confounder");
    const rawR = pearson(x, y).r;

    // Retention of the association after partialling out a symmetric
    // confounder of strength q; find where it crosses the 0.67 bar. The
    // sweep stays inside the PSD-feasible range q < sqrt((1+ρ)/2).
    const feasibleMax = Math.sqrt((1 + RHO) / 2) - 0.01;
    let crossing = NaN;
    let previousRetained = true;
    for (let q = 0.05; q <= Math.min(0.95, feasibleMax); q += 0.01) {
      const c = symmetricConfounder(x, y, ortho, q);
      const adjusted = partialCorrelation(x, y, [c]);
      const retained = Math.abs(adjusted.r) / Math.abs(rawR);
      const stillRetained = adjusted.r >= 0 && retained >= 0.67;
      if (previousRetained && !stillRetained && Number.isNaN(crossing)) crossing = q;
      previousRetained = stillRetained;
    }
    expect(Number.isFinite(crossing)).toBe(true);
    // The partial-correlation identity makes this crossing land essentially
    // exactly on the closed-form prediction; allow grid resolution only.
    expect(Math.abs(crossing - predictedQ)).toBeLessThanOrEqual(0.02);
  });

  it("additional-null-days threshold dilutes below alpha under recomputation", () => {
    const nBase = 80;
    const { x, y } = exactCorrelationTriple(nBase, 0.55, "controls-nulldays-base");
    const baseResult = pearson(x, y);
    const input = {
      effect: { value: baseResult.r, ci: baseResult.ci },
      sampleSize: nBase,
      adjustedP: baseResult.pValue,
      alpha: 0.05,
    };
    const changes = conclusionSensitivity(input);
    const nullDays = changes.find((change) => change.change === "additional-null-days")!;
    const kPredicted = nullDays.threshold;
    expect(kPredicted).toBeGreaterThan(10);

    // Brute force with DETERMINISTIC null days: each block of four appends
    // (+1,+1),(-1,-1),(+1,-1),(-1,+1) — zero sums, zero cross-sum, +4 to
    // both sums of squares. Combined with the exactly-centred base series
    // this forces the combined Pearson r to equal rho·n/(n+k) EXACTLY, so
    // the recomputed p traces the module's combined-series law with no
    // sampling noise at all. (Random iid null days would also work in
    // expectation but E[p] >= p(E[t]) by Jensen, biasing any empirical
    // crossing early.)
    const withNullDays = (k: number): number => {
      const xs = [...x];
      const ys = [...y];
      const blocks = Math.floor(k / 4);
      for (let block = 0; block < blocks; block += 1) {
        xs.push(1, -1, 1, -1);
        ys.push(1, -1, -1, 1);
      }
      return pearson(xs, ys).pValue;
    };

    let crossing = NaN;
    for (let k = 8; k <= Math.ceil(kPredicted * 1.5); k += 4) {
      if (withNullDays(k) > 0.05) {
        crossing = k;
        break;
      }
    }
    expect(Number.isFinite(crossing)).toBe(true);
    // Two documented approximations sit inside this slack: the module's ceil()
    // rounding (≤1 day), and its closed form holding the critical value at
    // df = n−2 while the recomputation's df grows to n+k−2 — larger df means
    // more testing power, so flat days genuinely bite slightly EARLIER than
    // the constant-df prediction (~3% here). For a sentence that reads
    // "about N further days", ±5% is the honest precision claim.
    const slack = Math.max(12, Math.ceil(kPredicted * 0.05));
    expect(Math.abs(crossing - kPredicted)).toBeLessThanOrEqual(slack);
  });

  it("says nothing rather than inventing numbers when nothing is estimable", () => {
    expect(conclusionSensitivity({ effect: { value: 0.4 }, sampleSize: 50 })).toEqual([]);
    expect(conclusionSensitivity({ effect: { value: NaN, ci: { low: -1, high: 1 } }, sampleSize: 50 })).toEqual([]);
    expect(conclusionSensitivity({ effect: { value: 0.4 }, sampleSize: 2, adjustedP: 0.01 })).toEqual([]);
  });

  it("reports an already-insignificant finding honestly", () => {
    const weak = conclusionSensitivity({
      effect: { value: 0.05 },
      sampleSize: 40,
      adjustedP: 0.6,
      alpha: 0.05,
    });
    const signFlip = weak.find((change) => change.change === "effect-sign-flip")!;
    expect(signFlip.plainSentence).toMatch(/does not clear|inside the noise/i);
    const nullDays = weak.find((change) => change.change === "additional-null-days")!;
    expect(nullDays.threshold).toBe(0);
  });
});
