/**
 * Prediction timing contract.
 *
 * ## What was wrong
 *
 * `buildFeatureTable` gave every driver two features: the driver's previous-day
 * value, and the driver's **same-day** value taken from a daily series. The
 * target, meanwhile, was also a same-day daily aggregate.
 *
 * So a row for day D used "all of driver on day D" to predict "all of target on
 * day D". A workout logged at 20:00 and study that finished at 22:00 put the
 * workout on the *predictor* side of a comparison whose *outcome* the workout
 * might not have preceded. That is not forecasting; it is a correlation
 * computed with part of the answer already in hand.
 *
 * The old comment claimed same-day drivers were "known before the outcome (a
 * workout that morning)". Nothing in the code checked it. The assumption was
 * carried by the metric's name, which is precisely the kind of trust a
 * statistical engine must not place in prose.
 *
 * It also corrupted the headline numbers. Walk-forward validation stops future
 * *rows* entering training, but those rows still carried same-day information
 * about their own outcome, so the out-of-sample MAE and R-squared were scored
 * against leaky features and flattered every model that had a driver metric.
 *
 * ## What these tests pin
 *
 * The boundary is now structural: same-day driver values are aggregated from
 * observations filtered by local time against an explicit `forecastHour`, not
 * read from a pre-aggregated daily total that has already lost the timing.
 */

import { describe, expect, it } from "vitest";
import {
  buildFeatureTable,
  describeForecastContract,
  resolveForecastMinutes,
  trainAndValidate,
} from "../src/predictions/model.js";
import { createSyntheticPulse } from "../src/synthetic/harness.js";

const TARGET = "study.accuracy";
const DRIVER = "exercise.volume";

describe("the forecast cutoff resolves and rejects", () => {
  it("defaults to local midnight, when nothing from the target day is known", () => {
    expect(resolveForecastMinutes(undefined)).toBe(0);
    expect(describeForecastContract(undefined).sameDayEligible).toBe(false);
  });

  it("converts a whole local hour to minutes", () => {
    expect(resolveForecastMinutes(0)).toBe(0);
    expect(resolveForecastMinutes(8)).toBe(480);
    expect(resolveForecastMinutes(23)).toBe(1380);
  });

  it("rejects an impossible cutoff instead of coercing it", () => {
    expect(() => resolveForecastMinutes(-1)).toThrow(/between 0 and 23/);
    expect(() => resolveForecastMinutes(24)).toThrow(/between 0 and 23/);
    expect(() => resolveForecastMinutes(7.5)).toThrow(/between 0 and 23/);
    expect(() => resolveForecastMinutes(NaN)).toThrow(/between 0 and 23/);
  });

  it("states the boundary in the user's language", () => {
    expect(describeForecastContract(0).reading).toMatch(/midnight/i);
    expect(describeForecastContract(9).reading).toMatch(/09:00/);
  });
});

describe("same-day driver features cannot see past the cutoff", () => {
  it("builds a table whose rows record the cutoff they were built under", async () => {
    const { pulse } = await createSyntheticPulse({ days: 120, seed: "prediction-timing" });
    const rows = buildFeatureTable(pulse.events(), {
      registry: pulse.registry,
      targetMetricId: TARGET,
      driverMetricIds: [DRIVER],
    });
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.forecastMinutes).toBe(0);
  });

  it("leaves same-day drivers empty at the default cutoff", async () => {
    const { pulse } = await createSyntheticPulse({ days: 120, seed: "prediction-timing" });
    const rows = buildFeatureTable(pulse.events(), {
      registry: pulse.registry,
      targetMetricId: TARGET,
      driverMetricIds: [DRIVER],
    });
    const todayIndex = rows[0]!.featureNames.indexOf(DRIVER + "_today");
    expect(todayIndex).toBeGreaterThanOrEqual(0);
    for (const row of rows) expect(row.features[todayIndex]).toBe(0);
  });

  it("keeps previous-day drivers, which are complete and therefore safe", async () => {
    const { pulse } = await createSyntheticPulse({ days: 120, seed: "prediction-timing" });
    const rows = buildFeatureTable(pulse.events(), {
      registry: pulse.registry,
      targetMetricId: TARGET,
      driverMetricIds: [DRIVER],
    });
    const yesterdayIndex = rows[0]!.featureNames.indexOf(DRIVER + "_yesterday");
    expect(yesterdayIndex).toBeGreaterThanOrEqual(0);
    expect(rows.some((row) => row.features[yesterdayIndex] !== 0)).toBe(true);
  });

  it("lets a later cutoff admit same-day events", async () => {
    const { pulse } = await createSyntheticPulse({ days: 120, seed: "prediction-timing" });
    const rows = buildFeatureTable(pulse.events(), {
      registry: pulse.registry,
      targetMetricId: TARGET,
      driverMetricIds: [DRIVER],
      forecastHour: 23,
    });
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row.forecastMinutes).toBe(23 * 60);
    const todayIndex = rows[0]!.featureNames.indexOf(DRIVER + "_today");
    expect(rows.some((row) => row.features[todayIndex] !== 0)).toBe(true);
  });

  it("only ever widens the same-day column as the cutoff moves later", async () => {
    const { pulse } = await createSyntheticPulse({ days: 120, seed: "prediction-timing" });
    const column = (forecastHour: number): number[] => {
      const rows = buildFeatureTable(pulse.events(), {
        registry: pulse.registry,
        targetMetricId: TARGET,
        driverMetricIds: [DRIVER],
        forecastHour,
      });
      const j = rows[0]!.featureNames.indexOf(DRIVER + "_today");
      return rows.map((row) => row.features[j]!);
    };
    const eligible = (values: readonly number[]): number => values.filter((value) => value !== 0).length;
    expect(eligible(column(22))).toBeGreaterThanOrEqual(eligible(column(6)));
  });
});

describe("models carry their timing contract", () => {
  it("records the contract on a trained model", async () => {
    const { pulse } = await createSyntheticPulse({ days: 200, seed: "prediction-timing" });
    const model = trainAndValidate(pulse.events(), { registry: pulse.registry, targetMetricId: TARGET });
    expect(model.contract).toBeDefined();
    expect(model.contract!.forecastHour).toBe(0);
    expect(model.contract!.sameDayEligible).toBe(false);
  });

  it("records the contract even on a model too small to validate", async () => {
    const { pulse } = await createSyntheticPulse({ days: 30, seed: "prediction-timing" });
    const model = trainAndValidate(pulse.events(), { registry: pulse.registry, targetMetricId: TARGET });
    expect(model.publishable).toBe(false);
    expect(model.contract).toBeDefined();
    expect(model.contract!.forecastHour).toBe(0);
  });

  it("refuses to train on an impossible cutoff", async () => {
    const { pulse } = await createSyntheticPulse({ days: 60, seed: "prediction-timing" });
    expect(() =>
      trainAndValidate(pulse.events(), {
        registry: pulse.registry,
        targetMetricId: TARGET,
        forecastHour: 99,
      }),
    ).toThrow(/between 0 and 23/);
  });
});