/**
 * Property-based statistics tests.
 *
 * Example-based tests check that functions get the *known* answers right;
 * these loops check that they cannot get *unknown* answers wrong. Each
 * property below is an invariant that must hold for every admissible input,
 * sampled here over ~200 seeded random cases per property (shrinking omitted:
 * a failure reproduces deterministically from the fixed seed listed in the
 * case). Everything draws from `createRng`/`normalDeviate` so the suite has
 * zero wall-clock dependence — the same seed walks the same cases forever.
 *
 * Properties, by module:
 *   descriptive   translation/scale equivariance, sd >= 0, median in range
 *   quantile      monotone in q, bounded by the sample
 *   correlation   |r| <= 1, sign flip under negation, affine invariance
 *   multiple      BH adjusted p monotone, in [0,1], FDR held on null families
 *   power         power monotone in n and effect; detectable effect decreasing
 *   distributions CDFs in [0,1] and non-decreasing; ppf(cdf(x)) round-trips
 *   random        bootstrap deterministic and self-covering; permutation test
 *                 symmetric under group relabeling
 *   robustness    effective sample size in [1,n], ordered by persistence
 */

import { describe, expect, it } from "vitest";
import { max, mean, median, min, quantile, stdDev } from "../src/statistics/descriptive.js";
import { mannKendall } from "../src/timeseries/trend.js";
import { pearson, spearman } from "../src/statistics/correlation.js";
import { benjaminiHochberg } from "../src/statistics/multiple.js";
import { detectableEffect, twoSampleTPower } from "../src/statistics/power.js";
import { chiSquareCdf, normalCdf, normalQuantile, tCdf, tQuantile } from "../src/statistics/distributions.js";
import { bootstrapCi, createRng, normalDeviate, permutationTest, type Rng } from "../src/statistics/random.js";
import { effectiveSampleSize } from "../src/statistics/robustness.js";

/** Cases per property. Small enough to keep the suite fast, large enough
 *  that an off-by-one or a wrong-tail bug cannot hide. */
const CASES = 200;

const SEEDS = {
  location: "props-location",
  quantile: "props-quantile",
  correlation: "props-correlation",
  bh: "props-bh",
  power: "props-power",
  distributions: "props-distributions",
  bootstrap: "props-bootstrap",
  ess: "props-ess",
  permutation: "props-permutation",
} as const;

function forEachCase(seed: string, draw: (rng: Rng, index: number) => void, cases = CASES): void {
  const rng = createRng(seed);
  for (let index = 0; index < cases; index += 1) draw(rng, index);
}

/** Random finite series with continuous values (no ties) and real spread. */
function randomSeries(rng: Rng, n: number, mu = 0, sd = 1): number[] {
  const values = Array.from({ length: n }, () => normalDeviate(rng, mu, sd));
  if (stdDev(values) > 0 && Number.isFinite(mean(values))) return values;
  return randomSeries(rng, n, mu, sd);
}

describe("property: location and spread (descriptive.ts)", () => {
  it("mean and median are translation equivariant", () => {
    forEachCase(SEEDS.location, (rng) => {
      const xs = randomSeries(rng, 5 + rng.int(40));
      const shift = normalDeviate(rng, 0, 50);
      expect(mean(xs.map((x) => x + shift))).toBeCloseTo(mean(xs) + shift, 9);
      expect(median(xs.map((x) => x + shift))).toBeCloseTo(median(xs) + shift, 9);
    });
  });

  it("mean and standard deviation are scale equivariant, sd never negative", () => {
    forEachCase(SEEDS.location, (rng) => {
      const xs = randomSeries(rng, 5 + rng.int(40));
      const c = Math.exp(normalDeviate(rng, 0, 2)); // log-uniform positive scale
      const scaled = xs.map((x) => c * x);
      expect(mean(scaled)).toBeCloseTo(c * mean(xs), 8);
      expect(stdDev(scaled)).toBeCloseTo(c * stdDev(xs), 8);
      // A negative scale mirrors the data; spread must survive |c|.
      const mirrored = xs.map((x) => -c * x);
      expect(stdDev(mirrored)).toBeCloseTo(c * stdDev(xs), 8);
      expect(stdDev(xs)).toBeGreaterThanOrEqual(0);
    });
  });

  it("median lies within [min, max]", () => {
    forEachCase(SEEDS.location, (rng) => {
      const xs = randomSeries(rng, 3 + rng.int(60));
      expect(median(xs)).toBeGreaterThanOrEqual(min(xs));
      expect(median(xs)).toBeLessThanOrEqual(max(xs));
    });
  });
});

describe("property: quantiles (descriptive.ts)", () => {
  it("quantile is non-decreasing in q", () => {
    forEachCase(SEEDS.quantile, (rng) => {
      const xs = randomSeries(rng, 4 + rng.int(50));
      let previous = quantile(xs, 0);
      for (let step = 1; step <= 10; step += 1) {
        const value = quantile(xs, step / 10);
        expect(value).toBeGreaterThanOrEqual(previous - 1e-12);
        previous = value;
      }
    });
  });

  it("every quantile lies within the sample range", () => {
    forEachCase(SEEDS.quantile, (rng) => {
      const xs = randomSeries(rng, 2 + rng.int(60));
      const q = rng.next();
      const value = quantile(xs, q);
      expect(value).toBeGreaterThanOrEqual(min(xs));
      expect(value).toBeLessThanOrEqual(max(xs));
    });
  });
});

describe("property: association measures (correlation.ts, trend.ts)", () => {
  it("pearson and spearman stay within [-1, 1]", () => {
    forEachCase(SEEDS.correlation, (rng) => {
      const x = randomSeries(rng, 5 + rng.int(50));
      const y = randomSeries(rng, x.length);
      expect(Math.abs(pearson(x, y).r)).toBeLessThanOrEqual(1 + 1e-9);
      expect(Math.abs(spearman(x, y).r)).toBeLessThanOrEqual(1 + 1e-9);
    });
  });

  it("negating either variable flips the sign of the association", () => {
    forEachCase(SEEDS.correlation, (rng) => {
      const x = randomSeries(rng, 6 + rng.int(40));
      const y = randomSeries(rng, x.length);
      const baseP = pearson(x, y).r;
      expect(pearson(x, y.map((v) => -v)).r).toBeCloseTo(-baseP, 10);
      const baseS = spearman(x, y).r;
      expect(spearman(x.map((v) => -v), y).r).toBeCloseTo(-baseS, 10);
      // Mann-Kendall tau on the series itself behaves identically.
      const tau = mannKendall(y).tau;
      expect(mannKendall(y.map((v) => -v)).tau).toBeCloseTo(-tau, 10);
    });
  });

  it("correlations are invariant under positive affine transforms of either variable", () => {
    forEachCase(SEEDS.correlation, (rng) => {
      const x = randomSeries(rng, 6 + rng.int(40));
      const y = randomSeries(rng, x.length);
      const a = Math.exp(normalDeviate(rng, 0, 1));
      const b = normalDeviate(rng, 0, 20);
      const c = Math.exp(normalDeviate(rng, 0, 1));
      const d = normalDeviate(rng, 0, 20);
      const expectedP = pearson(x, y).r;
      expect(pearson(x.map((v) => a * v + b), y.map((v) => c * v + d)).r).toBeCloseTo(expectedP, 9);
      const expectedS = spearman(x, y).r;
      expect(spearman(x.map((v) => a * v + b), y.map((v) => c * v + d)).r).toBeCloseTo(expectedS, 9);
    });
  });
});

describe("property: Benjamini-Hochberg (multiple.ts)", () => {
  it("adjusted p-values are in [0, 1], at least their raw p, and monotone in rank", () => {
    forEachCase(SEEDS.bh, (rng) => {
      const ps = Array.from({ length: 5 + rng.int(40) }, () => rng.next());
      const result = benjaminiHochberg(ps, (p) => p);
      const sorted = [...result.results].sort((a, b) => a.pValue - b.pValue);
      let previous = -1;
      for (const entry of sorted) {
        expect(entry.adjustedP).toBeGreaterThanOrEqual(0);
        expect(entry.adjustedP).toBeLessThanOrEqual(1);
        expect(entry.adjustedP).toBeGreaterThanOrEqual(entry.pValue - 1e-12);
        expect(entry.adjustedP).toBeGreaterThanOrEqual(previous - 1e-12);
        previous = entry.adjustedP;
      }
    });
  });

  it("on planted-null families across 50 seeds the discovered fraction stays near the FDR level", () => {
    // Under the complete null, E[discoveries / familySize] <= alpha for BH.
    // Uniform p-values are exactly the null; averaging over 50 independent
    // seeded families of m = 80 keeps sampling noise well under tolerance.
    const seeds = Array.from({ length: 50 }, (_, i) => `${SEEDS.bh}-null-${i}`);
    let totalDiscoveries = 0;
    let totalTests = 0;
    for (const seed of seeds) {
      const rng = createRng(seed);
      const ps = Array.from({ length: 80 }, () => rng.next());
      const result = benjaminiHochberg(ps, (p) => p, 0.05);
      totalDiscoveries += result.summary.discoveries;
      totalTests += 80;
    }
    const fraction = totalDiscoveries / totalTests;
    expect(fraction).toBeLessThanOrEqual(0.05 + 0.02);
  });
});

describe("property: power arithmetic (power.ts)", () => {
  it("power is non-decreasing in sample size", () => {
    forEachCase(SEEDS.power, (rng) => {
      const d = 0.1 + rng.next() * 1.1;
      const n = 2 + rng.int(150);
      expect(twoSampleTPower(d, n + 1)).toBeGreaterThanOrEqual(twoSampleTPower(d, n) - 1e-12);
    });
  });

  it("power is non-decreasing in effect size", () => {
    forEachCase(SEEDS.power, (rng) => {
      const dLow = 0.05 + rng.next();
      const dHigh = dLow + 0.05 + rng.next() * 0.5;
      const n = 3 + rng.int(120);
      expect(twoSampleTPower(dHigh, n)).toBeGreaterThanOrEqual(twoSampleTPower(dLow, n) - 1e-12);
    });
  });

  it("detectable effect shrinks as samples grow", () => {
    forEachCase(SEEDS.power, (rng) => {
      const n = 3 + rng.int(90);
      expect(detectableEffect(n + 10)).toBeLessThan(detectableEffect(n));
    });
  });
});

describe("property: distribution functions (distributions.ts)", () => {
  it("CDFs live in [0, 1] and are non-decreasing", () => {
    forEachCase(SEEDS.distributions, (rng) => {
      const dfT = 2 + rng.int(48);
      const tA = normalDeviate(rng, 0, 6);
      const tB = tA + Math.abs(normalDeviate(rng, 0, 3)) + 0.01;
      for (const cdf of [(t: number) => tCdf(t, dfT), normalCdf]) {
        const low = cdf(tA);
        const high = cdf(tB);
        expect(low).toBeGreaterThanOrEqual(0);
        expect(high).toBeLessThanOrEqual(1);
        expect(high).toBeGreaterThanOrEqual(low);
      }
      const dfX = 1 + rng.int(12);
      const xA = rng.next() * 30;
      const xB = xA + rng.next() * 20;
      expect(chiSquareCdf(xB, dfX)).toBeGreaterThanOrEqual(chiSquareCdf(xA, dfX));
      expect(chiSquareCdf(xA, dfX)).toBeGreaterThanOrEqual(0);
      expect(chiSquareCdf(xB, dfX)).toBeLessThanOrEqual(1);
    });
  });

  it("normal ppf inverts the cdf", () => {
    forEachCase(SEEDS.distributions, (rng) => {
      const z = normalDeviate(rng, 0, 1.4); // keeps us inside the accurate core
      const inverted = normalQuantile(normalCdf(z));
      expect(inverted).toBeCloseTo(z, 5);
    });
  });

  it("t quantile inverts the t cdf across degrees of freedom", () => {
    forEachCase(SEEDS.distributions, (rng) => {
      const df = 2 + rng.int(58);
      const t = normalDeviate(rng, 0, 8); // |t| rarely beyond ~25
      const p = tCdf(t, df);
      if (p <= 1e-12 || p >= 1 - 1e-12) return; // bisection domain guard
      expect(tQuantile(p, df)).toBeCloseTo(t, 4);
    });
  });
});

describe("property: bootstrap (random.ts)", () => {
  it("is byte-deterministic for a fixed seed", () => {
    forEachCase(SEEDS.bootstrap, (rng, index) => {
      const values = randomSeries(rng, 30 + rng.int(60));
      const options = { iterations: 200, seed: `${SEEDS.bootstrap}-${index}` };
      const first = bootstrapCi(values, mean, options);
      const second = bootstrapCi(values, mean, options);
      expect(second.low).toBe(first.low);
      expect(second.high).toBe(first.high);
      expect(second.estimate).toBe(first.estimate);
    }, 40);
  });

  it("contains the point estimate on at least 95% of wide samples", () => {
    let contained = 0;
    const cases = 150;
    forEachCase(`${SEEDS.bootstrap}-contain`, (rng) => {
      const values = randomSeries(rng, 80, normalDeviate(rng, 0, 5), Math.exp(normalDeviate(rng, 0, 1)));
      const ci = bootstrapCi(values, mean, { iterations: 250, seed: rng.next() * 2 ** 31 });
      if (ci.low <= ci.estimate && ci.estimate <= ci.high) contained += 1;
    }, cases);
    expect(contained / cases).toBeGreaterThanOrEqual(0.95);
  });
});

describe("property: effective sample size (robustness.ts)", () => {
  function ar1(seed: string, phi: number, n: number): number[] {
    const rng = createRng(seed);
    let value = 0;
    const step = Math.sqrt(1 - phi * phi);
    const out: number[] = [];
    for (let i = 0; i < n + 100; i += 1) {
      value = phi * value + normalDeviate(rng, 0, step);
      out.push(value);
    }
    return out.slice(100); // discard burn-in so the process is stationary
  }

  it("stays within [1, n] for every series shape", () => {
    forEachCase(SEEDS.ess, (rng) => {
      const series = randomSeries(rng, 8 + rng.int(80), 0, 1);
      const report = effectiveSampleSize(series);
      expect(report.ess).toBeGreaterThanOrEqual(1);
      expect(report.ess).toBeLessThanOrEqual(series.length);
    });
  });

  it("white noise keeps nearly all of its sample; AR(1) phi=0.7 loses most of it", () => {
    const white = effectiveSampleSize(randomSeries(createRng(`${SEEDS.ess}-white`), 300));
    const persistent = effectiveSampleSize(ar1(`${SEEDS.ess}-ar07`, 0.7, 400));
    expect(white.ess).toBeGreaterThan(0.75 * white.n);
    expect(persistent.ess).toBeLessThan(white.ess);
    expect(persistent.ess).toBeLessThan(0.5 * persistent.n);
  });
});

describe("property: permutation test symmetry (random.ts)", () => {
  it("relabeling the groups leaves the verdict unchanged", () => {
    forEachCase(SEEDS.permutation, (rng, index) => {
      const a = randomSeries(rng, 3 + rng.int(15), normalDeviate(rng, 0, 3));
      const b = randomSeries(rng, 3 + rng.int(15), normalDeviate(rng, 0, 3));
      const iterations = 800;
      const options = { iterations, seed: `${SEEDS.permutation}-${index}` };
      const forward = permutationTest(a, b, options);
      const swapped = permutationTest(b, a, options);
      // Swapping labels negates the observed difference.
      expect(swapped.observed).toBeCloseTo(-forward.observed, 9);
      // The two runs share a seed but pool in opposite orders, so the seeded
      // shuffles land on different arrangements: the p-values are two
      // Monte Carlo estimates of the SAME exchangeability null and must agree
      // within combined sampling error, not bit-exactly.
      const mcTolerance = 6 * Math.sqrt((forward.pValue * (1 - forward.pValue)) / iterations) + 4 / iterations;
      expect(Math.abs(swapped.pValue - forward.pValue)).toBeLessThanOrEqual(mcTolerance);
    });
  });

  it("never returns a p-value outside (0, 1]", () => {
    forEachCase(SEEDS.permutation, (rng, index) => {
      const a = randomSeries(rng, 4 + rng.int(12));
      const b = randomSeries(rng, 4 + rng.int(12));
      const result = permutationTest(a, b, { iterations: 200, seed: `${SEEDS.permutation}-range-${index}` });
      expect(result.pValue).toBeGreaterThan(0);
      expect(result.pValue).toBeLessThanOrEqual(1);
    });
  });
});
