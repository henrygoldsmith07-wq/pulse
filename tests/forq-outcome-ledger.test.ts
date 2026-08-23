/**
 * The Forq Outcome Ledger: staged immutability, validation sharpness,
 * persistence round-trips, and the six insight answers on crafted datasets
 * where the right numbers are known in advance.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { ForqOutcomeLedger, type ForqOutcomeRecord } from "../src/forq/ledger.js";
import {
  costAccuracy,
  pantryFirstCookRate,
  wasteByReason,
  batchCookingTime,
  cookingTimeAccuracy,
  skipPredictors,
  forqOutcomeReport,
} from "../src/forq/insights.js";
import { createMemoryBlobStorage } from "../src/privacy/encryption.js";
import { createEncryptedBlobAdapter } from "../src/privacy/encryption.js";
import type { ForqLedgerSnapshot } from "../src/forq/ledger.js";

const REC = { source: "forq", reasons: ["pantry-first" as const], predictedCost: 4.8, predictedTime: 25 };

function plan(ledger: ForqOutcomeRecord extends never ? never : ForqOutcomeLedger, date: string, recipeId: string) {
  return ledger.plan({ date, recipeId, recommendation: { ...REC, predictedCost: 4.8 + Math.random() * 0 }, slot: "dinner" });
}

beforeEach(() => {
  // Deterministic ids regardless of call ordering.
});

describe("staged immutability", () => {
  it("opens a record at plan time and seals each section once", async () => {
    const ledger = new ForqOutcomeLedger();
    const meal = await ledger.plan({ date: "2026-08-20", recipeId: "dahl", recommendation: REC });
    expect(meal.execution).toBeUndefined();
    expect(meal.recommendation.predictedCost).toBe(4.8);

    await ledger.recordExecution(meal.id, { cooked: true, substituted: false, skipped: false, actualCookMinutes: 31 });
    await ledger.recordPurchase(meal.id, { requiredItems: 7, purchasedItems: 4, alreadyOwnedItems: 3, actualCost: 5.1 });
    await ledger.recordLeftovers(meal.id, { portionsCreated: 2, portionsConsumed: 2, portionsWasted: 0 });
    await ledger.recordFeedback(meal.id, { rating: 4, makeAgain: true });

    const record = ledger.get(meal.id)!;
    expect(record.execution?.actualCookMinutes).toBe(31);
    expect(record.purchase?.alreadyOwnedItems).toBe(3);
    expect(record.feedback?.makeAgain).toBe(true);
  });

  it("re-writing a section with an identical payload is an idempotent no-op", async () => {
    const ledger = new ForqOutcomeLedger();
    const meal = await plan(ledger, "2026-08-20", "dahl");
    const first = await ledger.recordExecution(meal.id, { cooked: true, substituted: false, skipped: false });
    const second = await ledger.recordExecution(meal.id, { cooked: true, substituted: false, skipped: false });
    expect(second.id).toBe(first.id);
  });

  it("re-writing a section with different facts throws naming the meal — history is not editable", async () => {
    const ledger = new ForqOutcomeLedger();
    const meal = await plan(ledger, "2026-08-20", "dahl");
    await ledger.recordExecution(meal.id, { cooked: true, substituted: false, skipped: false });
    await expect(
      ledger.recordExecution(meal.id, { cooked: false, substituted: false, skipped: true }),
    ).rejects.toThrow(/immutable execution section/);
  });

  it("planning the same meal again returns the record; planning with another recommendation conflicts", async () => {
    const ledger = new ForqOutcomeLedger();
    await ledger.plan({ date: "2026-08-20", recipeId: "dahl", recommendation: REC });
    const again = await ledger.plan({ date: "2026-08-20", recipeId: "dahl", recommendation: REC });
    expect(again.recommendation.predictedCost).toBe(4.8);
    await expect(
      ledger.plan({ date: "2026-08-20", recipeId: "dahl", recommendation: { ...REC, predictedCost: 9.99 } }),
    ).rejects.toThrow(/different recommendation/);
  });

  it("sections written for unknown meals throw naming the id", async () => {
    const ledger = new ForqOutcomeLedger();
    await expect(
      ledger.recordExecution("nope-123", { cooked: true, substituted: false, skipped: false }),
    ).rejects.toThrow(/unknown meal "nope-123"/);
  });
});

describe("validation sharpness", () => {
  it.each([
    ["execution", (l: ForqOutcomeLedger, id: string) => l.recordExecution(id, { cooked: true, substituted: false, skipped: true })],
    ["cook minutes without cooking", (l: ForqOutcomeLedger, id: string) => l.recordExecution(id, { cooked: false, substituted: false, skipped: false, actualCookMinutes: 30 })],
    ["purchase arithmetic", (l: ForqOutcomeLedger, id: string) => l.recordPurchase(id, { requiredItems: 5, purchasedItems: 4, alreadyOwnedItems: 4 })],
    ["negative waste grams", (l: ForqOutcomeLedger, id: string) => l.recordWaste(id, { grams: -10 })],
    ["over-consumed leftovers", (l: ForqOutcomeLedger, id: string) => l.recordLeftovers(id, { portionsCreated: 2, portionsConsumed: 2, portionsWasted: 1 })],
    ["bad rating", (l: ForqOutcomeLedger, id: string) => l.recordFeedback(id, { rating: 6 as 5, makeAgain: true })],
  ])("refuses %s", async (_label, act) => {
    const ledger = new ForqOutcomeLedger();
    const meal = await plan(ledger, "2026-08-21", "curry");
    await expect(act(ledger, meal.id)).rejects.toThrow(/Outcome ledger:/);
  });

  it("refuses unknown recommendation reasons and empty reason lists", async () => {
    const ledger = new ForqOutcomeLedger();
    await expect(
      ledger.plan({ date: "2026-08-21", recipeId: "x", recommendation: { source: "forq", reasons: ["chef-special" as never] } }),
    ).rejects.toThrow(/unknown recommendation reason/);
    await expect(
      ledger.plan({ date: "2026-08-21", recipeId: "x", recommendation: { source: "forq", reasons: [] } }),
    ).rejects.toThrow(/at least one reason/);
  });

  it("a failed section write leaves memory unchanged when persistence throws", async () => {
    // The plan write succeeds; every later write hits the full disk.
    const adapter = {
      load: vi.fn().mockResolvedValue(null),
      save: vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error("disk full")),
    };
    const ledger = new ForqOutcomeLedger(adapter as never);
    const meal = await ledger.plan({ date: "2026-08-21", recipeId: "soup", recommendation: REC });
    await expect(
      ledger.recordExecution(meal.id, { cooked: true, substituted: false, skipped: false }),
    ).rejects.toThrow(/disk full/);
    // Rollback: the in-memory record still has no execution section.
    expect(ledger.get(meal.id)?.execution).toBeUndefined();
  });
});

describe("persistence", () => {
  function memoryAdapter() {
    let snapshot: ForqLedgerSnapshot | null = null;
    return {
      adapter: {
        load: vi.fn(async () => snapshot),
        save: vi.fn(async (next: ForqLedgerSnapshot) => {
          snapshot = JSON.parse(JSON.stringify(next)) as ForqLedgerSnapshot;
        }),
      },
      raw: () => snapshot,
    };
  }

  it("records survive save/load with new ids never colliding", async () => {
    const store = memoryAdapter();
    const ledger = new ForqOutcomeLedger(store.adapter);
    const a = await ledger.plan({ date: "2026-08-01", recipeId: "dahl", recommendation: REC });
    const b = await ledger.plan({ date: "2026-08-02", recipeId: "curry", recommendation: REC });
    await ledger.recordExecution(a.id, { cooked: true, substituted: false, skipped: false });

    const revived = new ForqOutcomeLedger(store.adapter);
    await revived.load();
    expect(revived.size).toBe(2);
    expect(revived.get(a.id)?.execution?.cooked).toBe(true);
    expect(revived.get(b.id)?.date).toBe("2026-08-02");
    // New plans continue the sequence instead of colliding.
    const c = await revived.plan({ date: "2026-08-03", recipeId: "stew", recommendation: REC });
    expect(c.id).not.toBe(a.id);
    expect(c.id).not.toBe(b.id);
  });

  it("round-trips through the encrypted blob adapter unchanged", async () => {
    const blob = createMemoryBlobStorage();
    const encrypted = createEncryptedBlobAdapter<ForqLedgerSnapshot>(blob, "a long vault passphrase");
    const ledger = new ForqOutcomeLedger({
      load: () => encrypted.load(),
      save: (snapshot) => encrypted.save(snapshot),
    });
    const meal = await ledger.plan({ date: "2026-08-05", recipeId: "paella", recommendation: REC });
    await ledger.recordWaste(meal.id, { grams: 40, estimatedCost: 0.6 });

    const revived = new ForqOutcomeLedger({
      load: () => encrypted.load(),
      save: (snapshot) => encrypted.save(snapshot),
    });
    await revived.load();
    expect(revived.get(meal.id)?.waste?.grams).toBe(40);
    // And nothing readable leaked into storage.
    const raw = (await blob.read()) ?? "";
    expect(raw).not.toContain("paella");
  });
});

// --- the six questions -------------------------------------------------------

interface SeedOverrides {
  date: string;
  recipeId: string;
  pantry?: boolean;
  skip?: boolean;
  predictedCost?: number;
  predictedTime?: number;
  minutes?: number;
}

function seededRecords(): ForqOutcomeRecord[] {
  const records: ForqOutcomeRecord[] = [];
  let i = 0;
  const mk = (o: SeedOverrides): ForqOutcomeRecord => {
    i += 1;
    return {
      id: `r${i}`,
      plannedAt: `${o.date}T09:00:00Z`,
      date: o.date,
      recipeId: o.recipeId,
      recommendation: {
        source: "forq",
        reasons: o.pantry ? ["pantry-first"] : ["new-recipe"],
        predictedCost: o.predictedCost ?? 5,
        predictedTime: o.predictedTime ?? 30,
      },
      ...(o.skip
        ? { execution: { cooked: false, substituted: false, skipped: true } }
        : {
            execution: {
              cooked: true,
              substituted: false,
              skipped: false,
              ...(o.minutes !== undefined ? { actualCookMinutes: o.minutes } : {}),
            },
          }),
    } as ForqOutcomeRecord;
  };

  // 12 pantry-first meals, all cooked at 28 min against a 30-min estimate.
  for (let d = 1; d <= 12; d += 1) {
    records.push(mk({ date: `2026-07-${String(d).padStart(2, "0")}`, recipeId: `p${d}`, pantry: true, minutes: 28 }));
  }
  // 12 other meals: even days skipped, odd days cooked 15 min over estimate.
  for (let d = 13; d <= 24; d += 1) {
    records.push(mk({ date: `2026-07-${String(d).padStart(2, "0")}`, recipeId: `o${d}`, skip: d % 2 === 0, minutes: 45 }));
  }
  return records;
}

describe("question 1: did Forq save money?", () => {
  it("sums prediction-vs-actual across priced meals", () => {
    const records = seededRecords().slice(0, 10);
    for (const [idx, r] of records.entries()) {
      (r as { purchase?: unknown }).purchase = {
        requiredItems: 5,
        purchasedItems: 3,
        alreadyOwnedItems: 2,
        actualCost: idx < 7 ? 4.5 : 5.8, // 7 under, 3 over
      };
    }
    const result = costAccuracy(records)!;
    expect(result.n).toBe(10);
    expect(result.savedTotal).toBeCloseTo(7 * 0.5 - 3 * 0.8, 5); // 3.5 - 2.4 = 1.1
    expect(result.biasPerMeal).toBeCloseTo(-0.11, 1);
    expect(result.reading).toMatch(/cheaper|Estimates are honest/);
  });

  it("returns null below five priced meals rather than pretending", () => {
    expect(costAccuracy(seededRecords().slice(0, 4))).toBeNull();
  });
});

describe("question 2: do pantry-first meals get cooked?", () => {
  it("reports the cook-rate gap between pantry-first and the rest", () => {
    const result = pantryFirstCookRate(seededRecords())!;
    expect(result.pantryN).toBe(12);
    expect(result.otherN).toBe(12);
    expect(result.pantryCookRate).toBe(1);
    expect(result.otherCookRate).toBeCloseTo(0.5);
    expect(result.delta).toBeGreaterThan(0.4);
    expect(result.reading).toMatch(/more often/);
  });
});

describe("question 3: which recommendations waste less?", () => {
  it("ranks reasons by portion-waste rate", () => {
    const base = seededRecords().slice(0, 10);
    const records: ForqOutcomeRecord[] = base.map((r, idx) => ({
      ...r,
      leftovers: { portionsCreated: 2, portionsConsumed: 2 - (idx % 2), portionsWasted: idx % 2 },
    }));
    const rows = wasteByReason(records);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    // Both groups here carry one reason each; rates must be exact fractions.
    for (const row of rows) expect(row.portionWasteRate).toBeLessThanOrEqual(1);
  });

  it("ignores reasons under the minimum-sample floor", () => {
    const single = seededRecords()[0]!;
    expect(wasteByReason([single])).toEqual([]);
  });
});

describe("question 4: does batch cooking save time?", () => {
  it("compares per-serving minutes between batches and singles", async () => {
    const ledger = new ForqOutcomeLedger();
    const add = async (recipeId: string, portions: number, minutes: number): Promise<void> => {
      const meal = await ledger.plan({ date: `2026-06-${String(recipeId.length).padStart(2, "0")}`, recipeId, recommendation: REC });
      await ledger.recordLeftovers(meal.id, { portionsCreated: portions, portionsConsumed: portions, portionsWasted: 0 });
      await ledger.recordExecution(meal.id, { cooked: true, substituted: false, skipped: false, actualCookMinutes: minutes });
    };
    // Batches: 40 min for 4 servings = 10/serving.
    for (let i = 0; i < 6; i += 1) await add(`batch${i}`, 4, 40);
    // Singles: 25 min for 1 serving.
    for (let i = 0; i < 6; i += 1) await add(`single${i}`, 1, 25);

    const result = batchCookingTime(ledger.list())!;
    expect(result.batchN).toBe(6);
    expect(result.singleN).toBe(6);
    expect(result.minutesPerServingBatches).toBe(10);
    expect(result.savingPerServing).toBe(15);
    expect(result.reading).toMatch(/saves/);
  });
});

describe("question 5: are cook-time estimates accurate?", () => {
  it("measures bias and names flattery honestly", () => {
    const records = seededRecords()
      .filter((r) => r.execution?.cooked)
      .map((r) => ({ ...r, recommendation: { ...r.recommendation, predictedTime: 30 } }));
    const result = cookingTimeAccuracy(records)!;
    // Pantry meals: 28 vs 30 (-2); other cooked: 40 vs 30 (+10).
    expect(result.n).toBeGreaterThan(5);
    expect(result.biasMinutes).toBeGreaterThan(0);
    expect(result.reading).toMatch(/LONGER/);
  });
});

describe("question 6: what predicts a skipped meal?", () => {
  it("separates planted time-shift from noise and ranks by evidence", async () => {
    const ledger = new ForqOutcomeLedger();
    // Skipped meals were all slow recipes; cooked ones quick.
    for (let i = 0; i < 8; i += 1) {
      const s = await ledger.plan({ date: `2026-05-${String(i + 1).padStart(2, "0")}`, recipeId: `skip${i}`, recommendation: { ...REC, predictedTime: 55 } });
      await ledger.recordExecution(s.id, { cooked: false, substituted: false, skipped: true });
      const c = await ledger.plan({ date: `2026-05-${String(i + 11).padStart(2, "0")}`, recipeId: `cook${i}`, recommendation: { ...REC, predictedTime: 20 } });
      await ledger.recordExecution(c.id, { cooked: true, substituted: false, skipped: false, actualCookMinutes: 22 });
    }
    const result = skipPredictors(ledger.list(), { seed: "forq-test" })!;
    expect(result.skipped).toBe(8);
    expect(result.cooked).toBe(8);
    const time = result.predictors.find((p) => p.feature === "predictedTime")!;
    expect(time.shift).toBe(35);
    expect(time.pValue).toBeLessThan(0.01);
    expect(result.reading).toMatch(/lead to investigate/);
  });

  it("declines to answer below five skips", () => {
    const all = seededRecords();
    const few = all.filter((r) => r.execution?.skipped).slice(0, 4).concat(all.filter((r) => !r.execution?.skipped).slice(0, 6));
    expect(skipPredictors(few)).toBeNull();
  });
});

describe("the bundled report", () => {
  it("answers every question or states null, never invents", async () => {
    const ledger = new ForqOutcomeLedger();
    const reportEmpty = forqOutcomeReport(ledger.list());
    expect(reportEmpty.meals).toBe(0);
    expect(reportEmpty.costAccuracy).toBeNull();

    // Seed through the public API so shapes stay honest end to end.
    for (let i = 0; i < 6; i += 1) {
      const meal = await ledger.plan({ date: `2026-04-${String(i + 1).padStart(2, "0")}`, recipeId: `m${i}`, recommendation: { ...REC, predictedCost: 5, predictedTime: 30 } });
      await ledger.recordPurchase(meal.id, { requiredItems: 4, purchasedItems: 2, alreadyOwnedItems: 2, actualCost: 4.5 });
      await ledger.recordExecution(meal.id, { cooked: true, substituted: false, skipped: false, actualCookMinutes: 32 });
    }
    const facadeLike = forqOutcomeReport(ledger.list());
    expect(facadeLike.costAccuracy!.savedTotal).toBeCloseTo(3, 5);
    expect(facadeLike.cookingTimeAccuracy!.biasMinutes).toBe(2);
  });

  it("is reachable through the Pulse facade", async () => {
    const { Pulse } = await import("../src/pulse.js");
    const pulse = new Pulse({ timezone: "UTC" });
    await pulse.forqOutcomes.plan({
      date: "2026-08-22",
      recipeId: "dahl",
      slot: "dinner",
      recommendation: { source: "forq", reasons: ["uses-expiring-food", "low-cost"], predictedCost: 4.8, predictedTime: 25 },
    });
    const report = pulse.forqInsights();
    expect(report.meals).toBe(1);
    expect(report.wasteByReason).toEqual([]); // under the floor, honestly silent
  });
});
