/**
 * The experiment layer, and the restore-once contract behind Pulse.load().
 *
 * Pulse.load() used to restore the experiment store twice: once in the
 * generic adapter sweep and again further down with the rest of the
 * subsystems. Both calls wrote the same keys into the same maps, so nothing
 * looked wrong — which is precisely why it survived. A restore that ran twice
 * was harmless only by accident, because these maps are idempotent under
 * replay. An adapter that re-seals or re-indexes on load would not be so
 * forgiving.
 *
 * These tests pin the guarantee that replaced the accident.
 */

import { describe, expect, it, vi } from "vitest";
import { ExperimentLayer, type ExperimentStoreAdapter } from "../src/experiments/layer.js";

/** An empty store, for the tests that care about call counts rather than content. */
function snapshot(): { designs: never[]; results: never[] } {
  return { designs: [], results: [] } as { designs: never[]; results: never[] };
}

describe("ExperimentLayer.restore", () => {
  it("reads the store exactly once, however many times it is asked", async () => {
    const store: ExperimentStoreAdapter = {
      load: vi.fn(async () => snapshot()),
      save: vi.fn(async () => {}),
    };
    const layer = new ExperimentLayer(store);

    await layer.restore();
    await layer.restore();
    await layer.restore();

    // This is the regression: three calls, one read.
    expect(store.load).toHaveBeenCalledTimes(1);
  });

  it("restores designs and verdicts on the first call", async () => {
    const design = { id: "d1", createdAt: "2026-01-01T00:00:00.000Z" };
    const result = { experimentId: "d1", analysedAt: "2026-01-05T00:00:00.000Z" };
    const store: ExperimentStoreAdapter = {
      load: vi.fn(async () => ({
        designs: [design],
        results: [result],
      }) as never),
      save: vi.fn(async () => {}),
    };
    const layer = new ExperimentLayer(store);
    await layer.restore();

    expect(layer.getDesign("d1")).toEqual(design);
    expect(layer.listResults()).toHaveLength(1);
  });

  it("does not re-read after a failed load, so a retry cannot half-apply", async () => {
    const store: ExperimentStoreAdapter = {
      load: vi.fn(async () => {
        throw new Error("vault locked");
      }),
      save: vi.fn(async () => {}),
    };
    const layer = new ExperimentLayer(store);
    // Captured by assignment rather than vi.spyOn: vitest installs its own
    // console interception around the test body, and a spy installed against
    // the already-intercepted console silently records nothing. That made this
    // test assert the spy was broken rather than that the error was reported.
    const reported: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => {
      reported.push(args);
    };
    try {
      await layer.restore();
      await layer.restore();
    } finally {
      console.error = original;
    }

    // Reported, not swallowed — and not retried into a different outcome.
    expect(store.load).toHaveBeenCalledTimes(1);
    expect(reported).toHaveLength(1);
    expect(String(reported[0]?.[0])).toMatch(/restore/i);
  });

  it("is a no-op when there is no store at all", async () => {
    const layer = new ExperimentLayer(null);
    await expect(layer.restore()).resolves.toBeUndefined();
    expect(layer.listDesigns()).toEqual([]);
  });

  it("keeps working after restore: a design written afterwards persists", async () => {
    const save = vi.fn(async () => {});
    const store: ExperimentStoreAdapter = {
      load: vi.fn(async () => ({ designs: [], results: [] }) as never),
      save,
    };
    const layer = new ExperimentLayer(store);
    await layer.restore();
    layer.putResult({ experimentId: "d9", analysedAt: "2026-02-01T00:00:00.000Z" } as never);
    await layer.flush();

    expect(save).toHaveBeenCalledTimes(1);
  });

  it("serialises concurrent writes rather than interleaving them", async () => {
    const order: string[] = [];
    const store: ExperimentStoreAdapter = {
      load: vi.fn(async () => ({ designs: [], results: [] }) as never),
      save: vi.fn(async () => {
        order.push("save-start");
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push("save-end");
      }),
    };
    const layer = new ExperimentLayer(store);
    await layer.restore();

    layer.putResult({ experimentId: "a", analysedAt: "2026-01-01T00:00:00.000Z" } as never);
    layer.putResult({ experimentId: "b", analysedAt: "2026-01-02T00:00:00.000Z" } as never);
    layer.putResult({ experimentId: "c", analysedAt: "2026-01-03T00:00:00.000Z" } as never);
    await layer.flush();

    // No interleaving: each save starts only after the previous one ended.
    expect(order).toEqual([
      "save-start", "save-end", "save-start", "save-end", "save-start", "save-end",
    ]);
  });

  it("keeps the queue alive after a failed write", async () => {
    const save = vi.fn(async () => {
      throw new Error("disk full");
    });
    const store: ExperimentStoreAdapter = {
      load: vi.fn(async () => ({ designs: [], results: [] }) as never),
      save,
    };
    const layer = new ExperimentLayer(store);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      layer.putResult({ experimentId: "x", analysedAt: "2026-01-01T00:00:00.000Z" } as never);
      await layer.flush();
      // A rejected write must not poison the queue for everything after it.
      layer.putResult({ experimentId: "y", analysedAt: "2026-01-02T00:00:00.000Z" } as never);
      await layer.flush();
    } finally {
      spy.mockRestore();
    }

    expect(save).toHaveBeenCalledTimes(2);
  });

  it("lists results in chronological order, oldest first", () => {
    // Pinned deliberately. Both list methods are ascending, and the asymmetry
    // with listDesigns is intentional: a design is a record of when a study
    // *started*, so oldest-first reads as the order they were begun in.
    const layer = new ExperimentLayer(null);
    layer.putResult({ experimentId: "old", analysedAt: "2026-01-01T00:00:00.000Z" } as never);
    layer.putResult({ experimentId: "new", analysedAt: "2026-03-01T00:00:00.000Z" } as never);
    layer.putResult({ experimentId: "mid", analysedAt: "2026-02-01T00:00:00.000Z" } as never);
    expect(layer.listResults().map((r) => r.experimentId)).toEqual(["old", "mid", "new"]);
  });

  it("returns results in a stable order regardless of insertion order", () => {
    const forwards = new ExperimentLayer(null);
    for (const [id, analysedAt] of [
      ["a", "2026-01-01T00:00:00.000Z"],
      ["b", "2026-02-01T00:00:00.000Z"],
      ["c", "2026-03-01T00:00:00.000Z"],
    ] as const) {
      forwards.putResult({ experimentId: id, analysedAt } as never);
    }
    const backwards = new ExperimentLayer(null);
    for (const [id, analysedAt] of [
      ["c", "2026-03-01T00:00:00.000Z"],
      ["b", "2026-02-01T00:00:00.000Z"],
      ["a", "2026-01-01T00:00:00.000Z"],
    ] as const) {
      backwards.putResult({ experimentId: id, analysedAt } as never);
    }
    // Replay must not depend on how the results happened to arrive: the same
    // set of verdicts always renders in the same order.
    expect(forwards.listResults().map((r) => r.experimentId)).toEqual(
      backwards.listResults().map((r) => r.experimentId),
    );
  });
});
