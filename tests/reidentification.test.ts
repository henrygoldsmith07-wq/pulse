/**
 * Re-identification control tests.
 *
 * Aggregate exports can leak individuals through small cells and rare
 * quasi-identifier combinations even when no name is present. These tests
 * pin `disclosure.ts`'s two controls at their boundaries:
 *
 *   - a cell of exactly `minCell` publishes, one below is dropped;
 *   - an equivalence class of exactly `k` passes, one below fails;
 *   - both fail closed on empty input, because "no data" must never read
 *     as "safe data".
 *
 * Everything here is synchronous and deterministic — no clock, no crypto,
 * no randomness — so a red line either holds always or the test fails loudly.
 */

import { describe, expect, it } from "vitest";
import { DEFAULT_K, DEFAULT_MIN_CELL, kAnonymityCheck, suppressSmallCells } from "../src/privacy/disclosure.js";

interface CellRow {
  group: string;
  n: number;
}

function cell(group: string, n: number): CellRow {
  return { group, n };
}

// ---------------------------------------------------------------------------
// Small-cell suppression
// ---------------------------------------------------------------------------

describe("suppressSmallCells", () => {
  it("drops cells below the default min-cell and keeps the boundary value", () => {
    const rows = [cell("a", 4), cell("b", 5), cell("c", 11)];
    const result = suppressSmallCells(rows);

    // PINNED boundary: n === 5 publishes, n === 4 does not.
    expect(result.published.map((row) => row.group)).toEqual(["b", "c"]);
    expect(result.suppressed).toBe(1);
    expect(result.rule).toBe(`cells with n < ${DEFAULT_MIN_CELL} are dropped (min-cell=${DEFAULT_MIN_CELL}); complementary suppression not applied`);
  });

  it("honours a custom threshold at its own boundary", () => {
    const rows = [cell("small", 9), cell("edge", 10), cell("big", 12)];
    const result = suppressSmallCells(rows, { minCell: 10 });

    expect(result.published.map((row) => row.n)).toEqual([10, 12]);
    expect(result.suppressed).toBe(1);
    expect(result.rule).toContain("min-cell=10");
  });

  it("rejects nonsensical thresholds instead of silently publishing everything", () => {
    const rows = [cell("a", 100)];
    expect(() => suppressSmallCells(rows, { minCell: 0 })).toThrow(/positive integer/);
    expect(() => suppressSmallCells(rows, { minCell: 1.5 })).toThrow(/positive integer/);
    expect(() => suppressSmallCells(rows, { minCell: -3 })).toThrow(/positive integer/);
  });

  it("suppresses everything when every cell is small, and nothing when input is empty", () => {
    const allSmall = suppressSmallCells([cell("a", 1), cell("b", 2)], {});
    expect(allSmall.published).toEqual([]);
    expect(allSmall.suppressed).toBe(2);
    expect(allSmall.rule).toContain("min-cell=5");

    const empty = suppressSmallCells<CellRow>([], {});
    expect(empty.published).toEqual([]);
    expect(empty.suppressed).toBe(0);
  });

  it("preserves row order and returns copies, never live references", () => {
    const rows = [cell("z", 7), cell("a", 20), cell("m", 6)];
    const result = suppressSmallCells(rows);

    // Order preserved; all three clear the default min-cell.
    expect(result.published.map((row) => row.group)).toEqual(["z", "a", "m"]);
    expect(result.suppressed).toBe(0);
    result.published[0]!.n = 999; // Mutating output must not touch input…
    expect(rows[0]!.n).toBe(7);
    expect(result.published[0]).not.toBe(rows[0]); // …and output rows are distinct objects.
  });
});

// ---------------------------------------------------------------------------
// k-anonymity verdicts
// ---------------------------------------------------------------------------

describe("kAnonymityCheck", () => {
  it("passes when the smallest equivalence class is exactly k", () => {
    const rows = [
      { quasi: ["revise", "2025"] },
      { quasi: ["revise", "2025"] },
      { quasi: ["revise", "2025"] },
      { quasi: ["arise", "2025"], },
      { quasi: ["arise", "2025"], },
      { quasi: ["arise", "2025"], },
      { quasi: ["habit", "2024"] },
      { quasi: ["habit", "2024"] },
      { quasi: ["habit", "2024"] },
    ];
    const verdict = kAnonymityCheck(rows, DEFAULT_K);
    expect(verdict).toEqual({ k: 3, classes: 3, smallestClassSize: 3, passes: true });
  });

  it("fails with the true smallest class size when any class falls below k", () => {
    const rows = [
      ...Array.from({ length: 8 }, () => ({ quasi: ["whoop", "recovery"] })),
      ...Array.from({ length: 2 }, () => ({ quasi: ["oura", "sleep"] })),
    ];
    const verdict = kAnonymityCheck(rows);
    expect(verdict.passes).toBe(false);
    expect(verdict.smallestClassSize).toBe(2);
    expect(verdict.classes).toBe(2);
  });

  it("groups element-wise tuples, not joined strings", () => {
    const rows = [
      { quasi: ["metric", "accuracy"] },
      { quasi: ["metric_accuracy"] },
      { quasi: ["accuracy", "metric"] }, // Order matters: a different tuple, not a duplicate.
    ];
    const verdict = kAnonymityCheck(rows, 3);
    expect(verdict.classes).toBe(3);
    expect(verdict.passes).toBe(false);
  });

  it("fails closed on empty input", () => {
    const verdict = kAnonymityCheck([], 3);
    expect(verdict.classes).toBe(0);
    expect(verdict.smallestClassSize).toBe(0);
    expect(verdict.passes).toBe(false);
  });

  it("rejects nonsensical k values outright", () => {
    expect(() => kAnonymityCheck([{ quasi: ["x"] }], 0)).toThrow(/positive integer/);
    expect(() => kAnonymityCheck([{ quasi: ["x"] }], 2.5)).toThrow(/positive integer/);
  });

  it("supports the export QA pipeline: suppress small cells, then demand k-anonymity on survivors", () => {
    // A cohort table where one group is too small to publish at all.
    const cohorts = [
      { group: "morning", region: "EU", n: 30 },
      { group: "evening", region: "EU", n: 2 },
      { group: "night", region: "US", n: 40 },
    ];
    const suppressed = suppressSmallCells(cohorts);
    expect(suppressed.suppressed).toBe(1);

    // kAnonymityCheck counts RECORDS, not aggregate weights — so the QA
    // gate expands each surviving cell into its n member rows before
    // checking. EU×30 and US×40 both hide in classes well above k=2.
    const individuals = suppressed.published.flatMap((cohort) =>
      Array.from({ length: cohort.n }, () => ({ quasi: [cohort.region] })),
    );
    const verdict = kAnonymityCheck(individuals, 2);
    expect(verdict.passes).toBe(true);
    expect(verdict.smallestClassSize).toBe(30);
  });
});
