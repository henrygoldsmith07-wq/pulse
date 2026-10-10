/**
 * A lag scan tests several lags and then reports the strongest one.
 *
 * That maximum is a best-of-k statistic: the largest of several noisy draws
 * clears a fixed bar far more often than any single draw does, so the winner's
 * raw p-value claims evidence the scan never had — and the more lags scanned,
 * the more it claims. The inspector already tells the user how many lags were
 * examined ("N lag(s) tested"); this is what makes that number mean something.
 *
 * `crossCorrelate` has always returned `lagsTested`, documented as feeding the
 * multiple-testing family size. Nothing read it except that display string.
 */

import { describe, it, expect } from "vitest";
import { crossCorrelate, lagScanAdjustedPValue } from "../src/timeseries/lag.js";
import type { DailySeries } from "../src/metrics/compute.js";

function series(values: number[]): DailySeries {
  return {
    metricId: "test.metric",
    aggregation: "mean",
    dates: values.map((_, i) => new Date(Date.UTC(2025, 0, 1) + i * 86_400_000).toISOString().slice(0, 10)),
    values,
    counts: values.map(() => 1),
  };
}

describe("paying for the lags a scan examined", () => {
  it("charges the winner's p-value for every lag tested", () => {
    expect(lagScanAdjustedPValue(0.02, 3)).toBeCloseTo(0.06, 10);
    // The cap holds: a correction can never produce an impossible p-value.
    expect(lagScanAdjustedPValue(0.4, 3)).toBe(1);
  });

  it("leaves a single-lag scan and unusable inputs alone", () => {
    expect(lagScanAdjustedPValue(0.03, 1)).toBe(0.03);
    expect(lagScanAdjustedPValue(0.03, 0)).toBe(0.03);
    expect(lagScanAdjustedPValue(0.03, NaN)).toBe(0.03);
    expect(lagScanAdjustedPValue(NaN, 3)).toBeNaN();
  });

  it("bills a real scan: the default maxLagDays of 2 tests three lags", () => {
    const driver = series(Array.from({ length: 60 }, (_, i) => Math.sin(i / 3)));
    const follower = series(Array.from({ length: 60 }, (_, i) => Math.sin((i - 2) / 3)));
    const scan = crossCorrelate(driver, follower, { maxLagDays: 2, minPairs: 10 });

    // Lags 0, 1 and 2 all clear the sample floor, so all three were looks.
    expect(scan.lagsTested).toBe(3);
    const raw = scan.best!.correlation.pValue;
    expect(lagScanAdjustedPValue(raw, scan.lagsTested)).toBeCloseTo(Math.min(1, raw * 3), 10);
    // And a genuinely aligned pair still survives being charged for the looks.
    expect(lagScanAdjustedPValue(raw, scan.lagsTested)).toBeLessThan(0.05);
  });
});
