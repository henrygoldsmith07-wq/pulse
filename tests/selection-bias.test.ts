/**
 * Discovery must not select a winner and then pretend it did not.
 *
 * ## The failure this prevents
 *
 * `evaluateTimeOfDay` and `evaluateAttributeSplit` both used to do the same
 * thing: take the group with the highest mean, then run one comparison of that
 * group against everything else and report its p-value.
 *
 * That p-value is not valid. The winner was chosen by looking at the data, so
 * the "best" group is the maximum over several noisy means — it is high partly
 * *because* the noise was high. Testing it on the same data and quoting the
 * p-value treats a choice made after the fact as though it had been declared in
 * advance, which is the textbook way to publish a finding built from nothing.
 *
 * With five time buckets, a pure-noise dataset produces a large apparent
 * "best" group every single time.
 *
 * ## The structure now
 *
 * 1. An omnibus Kruskal-Wallis asks whether the groups differ *at all*,
 *    without referring to any winner. Its p-value is selection-free.
 * 2. The winner is identified only after that gate passes.
 * 3. The contrast's p-value is multiplied by the number of groups searched
 *    (Bonferroni over the search), and that corrected value is what the family
 *    correction and the evidence ladder see.
 *
 * `evaluateDayOfWeek` is untouched on purpose: weekend and weekday are fixed
 * by the calendar before any data exists, so there is no search to pay for.
 */

import { describe, expect, it } from "vitest";
import { kruskalWallis } from "../src/statistics/comparisons.js";

/** Deterministic pseudo-random generator so these tests never flake. */
function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

const normalish = (rand: () => number, meanValue: number, sd: number): number => {
  const u = Math.max(1e-9, rand());
  const v = rand();
  const z = Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  return meanValue + z * sd;
};

describe("kruskalWallis", () => {
  it("finds a real difference between clearly separated groups", () => {
    const rand = lcg(7);
    const low = Array.from({ length: 40 }, () => normalish(rand, 20, 3));
    const high = Array.from({ length: 40 }, () => normalish(rand, 40, 3));
    const result = kruskalWallis([low, high]);
    expect(result.insufficient).toBeUndefined();
    expect(result.pValue).toBeLessThan(0.001);
    expect(result.df).toBe(1);
  });

  it("finds nothing when the groups are drawn from the same distribution", () => {
    const rand = lcg(11);
    const groups = [0, 1, 2].map(() => Array.from({ length: 40 }, () => normalish(rand, 30, 6)));
    const result = kruskalWallis(groups);
    expect(result.pValue).toBeGreaterThan(0.05);
  });

  it("handles more than two groups", () => {
    const rand = lcg(23);
    const groups = [10, 30, 50].map((level) => Array.from({ length: 30 }, () => normalish(rand, level, 4)));
    expect(kruskalWallis(groups).pValue).toBeLessThan(0.001);
  });

  it("refuses to test a single group", () => {
    const result = kruskalWallis([Array.from({ length: 20 }, (_, i) => i)]);
    expect(result.insufficient).toMatch(/at least two/);
    expect(Number.isNaN(result.pValue)).toBe(true);
  });

  it("refuses when any group is too thin to rank reliably", () => {
    const result = kruskalWallis([[1, 2, 3, 4, 5], [6]]);
    expect(result.insufficient).toMatch(/fewer than 3/);
    expect(Number.isNaN(result.pValue)).toBe(true);
  });

  it("applies the tie correction rather than overstating significance", () => {
    // A metric with many identical days (minutes studied, step counts) is all
    // ties. Without correction H is inflated and a null result looks real.
    const tied = [Array.from({ length: 30 }, () => 5), Array.from({ length: 30 }, () => 5)];
    expect(kruskalWallis(tied).pValue).toBeGreaterThan(0.05);
  });

  it("does not report a winning group — that is the whole point", () => {
    // Reporting the largest group mean here would smuggle post-selection
    // thinking back in through the back door.
    const result = kruskalWallis([[1, 2, 3, 4, 5, 6], [20, 21, 22, 23, 24, 25]]);
    expect(result.meanB).toBeNaN();
    expect(result.difference).toBeNaN();
    expect(result.effect.value).toBeNaN();
  });
});