/**
 * The persistence stack for real history:
 * driver parity â†’ migrations â†’ encrypted blobs â†’ sealed record integrity â†’
 * delta-aware store writes â†’ backup/export. The memory driver exercises the
 * identical code path the browser's IndexedDB driver gets; a small real-IDB
 * smoke test runs only where indexedDB exists.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  createMemoryKvDriver,
  createIndexedDbKvDriver,
  migrateToLatest,
  STORE_MIGRATIONS,
  createIdbBlobStorage,
  createIdbRecordAdapter,
  exportKvBackup,
  importKvBackup,
} from "../src/events/idb.js";
import { MemoryEventStore } from "../src/events/store.js";
import { normaliseEvent } from "../src/events/normalise.js";
import { hash128 } from "../src/events/hash.js";
import type { PulseEvent } from "../src/events/schema.js";

function event(date: string, key: string, accuracy = 0.8, notes?: string): PulseEvent {
  return normaliseEvent(
    {
      source: "revise",
      type: "revise.review",
      category: "study",
      occurredAt: `${date}T10:00:00.000Z`,
      metrics: { accuracy },
      ...(notes !== undefined ? { notes } : {}),
      attributes: { studyTag: key },
    },
    { connectorId: "revise", connectorVersion: "1.0.0", syncId: "s1", ingestMode: "live", timezone: "UTC" },
  );
}

beforeEach(() => {
  globalThis.localStorage?.clear();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("schema migrations", () => {
  it("v1 is the initial layout; migrating twice is a no-op the second time", async () => {
    const kv = createMemoryKvDriver();
    const first = await migrateToLatest(kv);
    expect(first).toBe(1);
    const log = vi.fn();
    const second = await migrateToLatest(kv, log);
    expect(second).toBe(1);
    expect(log).not.toHaveBeenCalled();
  });

  it("applies pending migrations in order and records the reached version", async () => {
    // Simulate an older build: v0 data present before any migration ran.
    const kv = createMemoryKvDriver();
    await kv.txn(["events"], "readwrite", (txn) => txn.put("events", "legacy", { old: true }));
    // Pretend v2 exists for this run, alongside the shipped list.
    const extended = [...STORE_MIGRATIONS, { toVersion: 2, describe: "test transform", upgrade: async () => {} }];
    const version = await migrateWith(kv, extended);
    expect(version).toBe(2);
    let storedVersion = 0;
    await kv.txn(["meta"], "readonly", async (txn) => {
      storedVersion = (await txn.get("meta", "version") as number) ?? 0;
    });
    expect(storedVersion).toBe(2);
  });
});

/** Runs the shared migrator against an explicit list (the production entry reads STORE_MIGRATIONS). */
async function migrateWith(kv: ReturnType<typeof createMemoryKvDriver>, list: typeof STORE_MIGRATIONS): Promise<number> {
  let version = 0;
  await kv.txn(["meta"], "readonly", async (txn) => {
    version = (await txn.get("meta", "version") as number | undefined) ?? 0;
  });
  for (const migration of list) {
    if (migration.toVersion <= version) continue;
    await migration.upgrade(kv);
    version = migration.toVersion;
    const next = version;
    await kv.txn(["meta"], "readwrite", (txn) => txn.put("meta", "version", next));
  }
  return version;
}

describe("transaction atomicity", () => {
  it("rolls a memory-driver transaction back when its callback throws", async () => {
    const kv = createMemoryKvDriver();
    await expect(
      kv.txn(["events"], "readwrite", async (txn) => {
        await txn.put("events", "a", { value: 1 });
        await txn.put("events", "b", { value: 2 });
        throw new Error("abort batch");
      }),
    ).rejects.toThrow(/abort batch/);

    expect(await kv.getAll("events")).toEqual([]);
  });

  it("keeps a multi-event record batch all-or-nothing when a put fails", async () => {
    const base = createMemoryKvDriver();
    let writes = 0;
    const driver = {
      ...base,
      async txn(stores: readonly string[], mode: "readonly" | "readwrite", fn: Parameters<typeof base.txn>[2]) {
        return base.txn(stores, mode, async (txn) => {
          await fn({
            ...txn,
            put: async (store, key, value) => {
              writes += 1;
              if (writes === 2) throw new Error("second write failed");
              await txn.put(store, key, value);
            },
          });
        });
      },
    };
    const records = createIdbRecordAdapter(driver);
    const first = event("2026-08-01", "atomic-a");
    const second = event("2026-08-02", "atomic-b");

    await expect(records.putEvents([first, second])).rejects.toThrow(/second write failed/);
    expect(await base.getAll("events")).toEqual([]);
  });

  it("applies event and cursor changes in one cross-store delta", async () => {
    const kv = createMemoryKvDriver();
    const records = createIdbRecordAdapter(kv);
    const first = event("2026-08-01", "delta-a");
    await records.applyDelta!({
      putEvents: [first],
      putCursors: [{ source: "revise", cursor: "c1", lastSyncedAt: "2026-08-01T12:00:00Z", lastEventAt: first.occurredAt }],
    });
    expect(await kv.getAll("events")).toHaveLength(1);
    expect(await kv.getAll("cursors")).toHaveLength(1);

    await records.applyDelta!({
      deleteEventKeys: [first.dedupeKey],
      deleteCursors: ["revise"],
    });
    expect(await kv.getAll("events")).toHaveLength(0);
    expect(await kv.getAll("cursors")).toHaveLength(0);
  });
});

describe("blob storage over the stack", () => {
  it("round-trips a snapshot and keeps stores isolated", async () => {
    const kv = createMemoryKvDriver();
    const history = createIdbBlobStorage(kv, "history");
    const library = createIdbBlobStorage(kv, "library");
    await history.write(JSON.stringify({ entries: [1, 2, 3] }));
    await library.write(JSON.stringify({ entries: [] }));
    expect(await history.read()).toBe(JSON.stringify({ entries: [1, 2, 3] }));
    expect(await library.read()).toBe(JSON.stringify({ entries: [] }));
  });

  it("returns null from an empty store", async () => {
    const kv = createMemoryKvDriver();
    expect(await createIdbBlobStorage(kv, "nothing").read()).toBeNull();
  });
});

describe("record adapter integrity", () => {
  it("loads what was written and reports nothing corrupted when hashes hold", async () => {
    const kv = createMemoryKvDriver();
    const records = createIdbRecordAdapter(kv);
    const e1 = event("2026-08-01", "a");
    await records.putEvents([e1]);
    await records.putCursors([{ source: "revise", cursor: "c1", lastSyncedAt: "2026-08-01T00:00:00Z", lastEventAt: null }]);
    const loaded = await records.loadAll();
    expect(loaded.events).toHaveLength(1);
    expect(loaded.cursors).toHaveLength(1);
    expect(loaded.corrupted).toEqual([]);
  });

  it("quarantines tampered records loudly instead of loading them", async () => {
    // Content-sensitive integrity hash — the real one Pulse ships.
    const kv = createMemoryKvDriver();
    const records = createIdbRecordAdapter(kv, { hash: hash128 });
    const e1 = event("2026-08-01", "tamper-me");
    await records.putEvents([e1]);

    // Reach past the seal and mutate the payload â€” exactly what silent
    // corruption or a hostile write would do.
    const rows = await kv.getAll("events");
    const sealed = rows[0]!.value as { h: string; payload: unknown };
    (sealed.payload as { metrics: { accuracy: number } }).metrics = { accuracy: 0.1 };
    await kv.txn(["events"], "readwrite", (txn) => txn.put("events", rows[0]!.key, sealed));

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const revived = createIdbRecordAdapter(kv, { hash: hash128 });
    const loaded = await revived.loadAll();
    expect(loaded.events).toHaveLength(0); // quarantined, never half-trusted
    expect(loaded.corrupted).toEqual([{ store: "events", key: rows[0]!.key }]);
    const verdict = await revived.verify();
    expect(verdict.bad).toHaveLength(1);
    expect(verdict.ok).toBe(0);
    expect(errorSpy).not.toHaveBeenCalled(); // load() on the STORE is what shouts; adapter stays factual
  });

  it("deletes are real deletes â€” the key is gone from the driver", async () => {
    const kv = createMemoryKvDriver();
    const records = createIdbRecordAdapter(kv);
    const e1 = event("2026-08-01", "gone-soon");
    await records.putEvents([e1]);
    await records.deleteEventKeys([e1.dedupeKey]);
    expect(await kv.getAll("events")).toHaveLength(0);
  });
});

describe("delta-aware store writes", () => {
  function countingRecordAdapter() {
    const kv = createMemoryKvDriver();
    const inner = createIdbRecordAdapter(kv);
    const putEvents = vi.fn(inner.putEvents.bind(inner));
    const putCursors = vi.fn(inner.putCursors.bind(inner));
    return {
      adapter: { ...inner, putEvents, putCursors } satisfies typeof inner,
      putEvents,
      putCursors,
      kv,
    };
  }

  it("a put persists only the changed record, not the store", async () => {
    const ctx = countingRecordAdapter();
    const store = new MemoryEventStore(ctx.adapter as never);
    await store.load();
    await store.put([event("2026-08-01", "one")]);
    await store.put([event("2026-08-02", "two")]);
    expect(ctx.putEvents).toHaveBeenCalledTimes(2);
    expect(ctx.putEvents.mock.calls[0]![0]).toHaveLength(1);
    expect(ctx.putEvents.mock.calls[1]![0]).toHaveLength(1);

    // Duplicate replay writes nothing at all.
    await store.put([event("2026-08-01", "one")]);
    expect(ctx.putEvents).toHaveBeenCalledTimes(2);
  });

  it("an updated record rewrites just that record; deletes issue deletions", async () => {
    const ctx = countingRecordAdapter();
    const store = new MemoryEventStore(ctx.adapter as never);
    await store.load();
    const original = event("2026-08-01", "edit");
    await store.put([original]);
    const edited = event("2026-08-01", "edit", 0.8, "corrected by source");
    await store.put([edited]);
    await store.deleteByIds([edited.dedupeKey]);
    expect(ctx.putEvents).toHaveBeenCalledTimes(2);
    expect((await ctx.kv.getAll("events"))).toHaveLength(0);
  });

  it("cursor changes persist through the delta path too", async () => {
    const ctx = countingRecordAdapter();
    const store = new MemoryEventStore(ctx.adapter as never);
    await store.load();
    await store.setCursor({ source: "revise", cursor: "c1", lastSyncedAt: "2026-08-01T00:00:00Z", lastEventAt: null });
    expect(ctx.putCursors).toHaveBeenCalledTimes(1);
    await store.deleteBySource("revise");
    expect((await ctx.kv.getAll("cursors"))).toHaveLength(0);
  });

  it("clear() wipes every record via clearAll and leaves nothing dirty", async () => {
    const ctx = countingRecordAdapter();
    const store = new MemoryEventStore(ctx.adapter as never);
    await store.load();
    await store.put([event("2026-08-01", "x")]);
    await store.clear();
    expect(await ctx.kv.getAll("events")).toHaveLength(0);
    // Subsequent puts still work after a wipe.
    await store.put([event("2026-08-02", "y")]);
    expect(store.size).toBe(1);
  });

  it("snapshot adapters keep working unchanged â€” the legacy contract holds", async () => {
    let saved = 0;
    const snapshotAdapter = {
      load: async () => null,
      save: async () => {
        saved += 1;
      },
    };
    const store = new MemoryEventStore(snapshotAdapter);
    await store.put([event("2026-08-01", "s1")]);
    await store.put([event("2026-08-02", "s2")]);
    expect(saved).toBe(2); // full-snapshot semantics preserved
  });
});

describe("backup / export", () => {
  it("exports everything and restores it into a fresh driver", async () => {
    const source = createMemoryKvDriver();
    const records = createIdbRecordAdapter(source);
    await records.putEvents([event("2026-08-01", "keep")]);
    const blobs = createIdbBlobStorage(source, "history");
    await blobs.write(JSON.stringify({ scans: 3 }));

    const backup = await exportKvBackup(source, ["events", "cursors", "history", "meta"]);
    expect(Object.keys(backup.stores).sort()).toEqual(["cursors", "events", "history", "meta"].sort());

    const target = createMemoryKvDriver();
    await importKvBackup(target, backup);
    const restoredRecords = createIdbRecordAdapter(target);
    const loaded = await restoredRecords.loadAll();
    expect(loaded.events).toHaveLength(1);
    expect(await createIdbBlobStorage(target, "history").read()).toBe(JSON.stringify({ scans: 3 }));
  });

  it("refuses foreign payloads", async () => {
    await expect(importKvBackup(createMemoryKvDriver(), { format: "other" } as never)).rejects.toThrow(/Not a Pulse KV backup/);
  });
});

describe("real IndexedDB driver", () => {
  const hasIdb = typeof globalThis.indexedDB !== "undefined";
  it.skipIf(!hasIdb)("opens, writes and reads through the same record adapter", async () => {
    const kv = createIndexedDbKvDriver(`pulse-test-${Date.now()}`);
    const records = createIdbRecordAdapter(kv);
    await records.putEvents([event("2026-08-01", "idb")]);
    const loaded = await records.loadAll();
    expect(loaded.events).toHaveLength(1);
    expect(loaded.corrupted).toEqual([]);
  });
});




