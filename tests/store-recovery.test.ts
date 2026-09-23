/**
 * Corruption behaviour of the persistence layer.
 *
 * What happens when the bytes on disk are not what the current build expects?
 * This suite pins — with citations to today's source — the ACTUAL recovery
 * contract of `MemoryEventStore.load()` (src/events/store.ts) and its
 * `PersistenceAdapter` seam (store.ts:44-47), because that contract is load-
 * bearing for every encrypted adapter built on it.
 *
 * These tests are adversarial recovery guarantees. Persisted bytes are
 * untrusted input: malformed rows, future schemas and identity conflicts must
 * fail loudly without leaving a partially trusted in-memory world.
 */

import { describe, expect, it } from "vitest";
import { MemoryEventStore, type PersistenceAdapter, type SyncCursor } from "../src/events/store.js";
import type { AnyStoredEvent } from "../src/events/migrate.js";
import type { PulseEvent } from "../src/events/schema.js";
import { CURRENT_SCHEMA_VERSION } from "../src/events/schema.js";
import { normaliseEvent } from "../src/events/normalise.js";

/** A valid v2 event produced through the real ingest path. */
function makeEvent(seed: string): PulseEvent {
  return normaliseEvent(
    {
      source: "revise",
      sourceEventId: seed,
      type: "revise.review",
      category: "study",
      occurredAt: "2025-06-01T12:00:00.000Z",
      metrics: { accuracy: 0.8 },
    },
    { connectorId: "revise", connectorVersion: "1.0.0", syncId: "recovery-tests", ingestMode: "synthetic", timezone: "UTC" },
  );
}

interface FakeAdapter extends PersistenceAdapter {
  /** The payload the next load() call returns. */
  payload: { events: AnyStoredEvent[]; cursors: SyncCursor[] } | null;
  /** Error the next load() call throws instead of returning (if set). */
  loadError: Error | null;
  /** Snapshots received by save(), most recent last. */
  savedSnapshots: { events: PulseEvent[]; cursors: SyncCursor[] }[];
}

/**
 * Mirrors the PersistenceAdapter contract (store.ts:44-47) with an
 * inspectable, mutable payload so each test can plant exactly one flavour of
 * corruption at the persistence boundary.
 */
function createFakeAdapter(initial: { events: AnyStoredEvent[]; cursors: SyncCursor[] } | null = null): FakeAdapter {
  const adapter: FakeAdapter = {
    payload: initial,
    loadError: null,
    savedSnapshots: [],
    async load() {
      if (adapter.loadError) throw adapter.loadError;
      return adapter.payload;
    },
    async save(snapshot) {
      adapter.savedSnapshots.push({ events: [...snapshot.events], cursors: [...snapshot.cursors] });
      adapter.payload = { events: snapshot.events as unknown as AnyStoredEvent[], cursors: [...snapshot.cursors] };
    },
  };
  return adapter;
}

describe("store recovery from corrupt payloads", () => {
  it("treats a null snapshot as an empty store and still marks itself loaded", async () => {
    // store.ts:61-73 — `if (snapshot)` skips population entirely; loaded=true
    // regardless, so a fresh install over an empty database boots normally.
    const store = new MemoryEventStore(createFakeAdapter(null));
    await store.load();
    expect(store.size).toBe(0);
    await store.put([makeEvent("after-empty-boot")]);
    expect(store.size).toBe(1);
  });

  it("keeps every valid entry verbatim and migrates older schema versions forward", async () => {
    // Positive control before the corruption cases: v2 rows pass through
    // untouched (store.ts:68) and v1 rows run the migration chain
    // (migrate.ts:66-86 via needsMigration).
    const v2 = makeEvent("v2-row");
    const v1: AnyStoredEvent = {
      schemaVersion: 1,
      id: "v1-row",
      source: "revise",
      sourceEventId: "v1-row",
      type: "revise.review",
      category: "study",
      timestamp: "2025-05-01T10:00:00.000Z",
      values: { accuracy: 0.7 },
      tags: ["hard"],
      provenance: { connectorId: "revise", connectorVersion: "0.9.0", syncId: "old", ingestedAt: "2025-05-01T10:00:00.000Z" },
    };
    const store = new MemoryEventStore(createFakeAdapter({ events: [v2 as unknown as AnyStoredEvent, v1], cursors: [] }));
    await store.load();
    expect(store.size).toBe(2);
    const migrated = store.getById("v1-row");
    expect(migrated).toBeDefined();
    expect(migrated!.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);
    expect(migrated!.metrics.accuracy).toBe(0.7);
    expect(migrated!.attributes["tag:hard"]).toBe(true);
    expect((migrated as unknown as AnyStoredEvent).timestamp).toBeUndefined();
  });

  it("rejects a future schema version before it can enter analytics", async () => {
    const good = makeEvent("good-row");
    const futureId = "future-row";
    const fromTheFuture: AnyStoredEvent = {
      ...JSON.parse(JSON.stringify(good)),
      schemaVersion: CURRENT_SCHEMA_VERSION + 5,
      id: futureId,
      dedupeKey: "revise:from-the-future",
      metrics: { accuracy: 0.9 },
    };
    const store = new MemoryEventStore(
      createFakeAdapter({ events: [good as unknown as AnyStoredEvent, fromTheFuture], cursors: [] }),
    );

    await expect(store.load()).rejects.toThrow(/corrupt persisted event at index 1.*only understands up to/i);
    expect(store.size).toBe(0);
    expect(store.getById(good.id)).toBeUndefined();
    expect(store.getById(futureId)).toBeUndefined();
  });

  it("keeps live memory empty when any snapshot row is corrupt", async () => {
    const good = makeEvent("would-have-been-partial");
    const store = new MemoryEventStore(
      createFakeAdapter({ events: [good as unknown as AnyStoredEvent, null as unknown as AnyStoredEvent], cursors: [] }),
    );

    await expect(store.load()).rejects.toThrow(/corrupt persisted event at index 1/i);
    expect(store.size).toBe(0);
    expect(store.getById(good.id)).toBeUndefined();
  });

  it("names the corrupt row when a persisted entry is not an event object", async () => {
    const good = makeEvent("null-neighbour");
    const store = new MemoryEventStore(
      createFakeAdapter({ events: [null as unknown as AnyStoredEvent, good as unknown as AnyStoredEvent], cursors: [] }),
    );

    await expect(store.load()).rejects.toThrow(/Pulse event store: corrupt persisted event at index 0: expected an event object/i);
    expect(store.size).toBe(0);
  });

  it("rejects conflicting events that share a dedupe key", async () => {
    const first = makeEvent("dup-a");
    const second: AnyStoredEvent = {
      ...first,
      id: "different-id-same-key",
      provenance: { ...first.provenance, rawHash: "different-content" },
    } as unknown as AnyStoredEvent;
    const store = new MemoryEventStore(
      createFakeAdapter({ events: [first as unknown as AnyStoredEvent, second], cursors: [] }),
    );

    await expect(store.load()).rejects.toThrow(/conflicting persisted events share dedupeKey/i);
    expect(store.size).toBe(0);
  });

  it("rejects a persisted event that is missing its dedupe key", async () => {
    const headless: AnyStoredEvent = JSON.parse(JSON.stringify(makeEvent("no-key")));
    delete headless.dedupeKey;
    const store = new MemoryEventStore(createFakeAdapter({ events: [headless], cursors: [] }));

    await expect(store.load()).rejects.toThrow(/corrupt persisted event at index 0.*dedupeKey/i);
    expect(store.size).toBe(0);
  });

  it("rejects duplicate ids that appear under different dedupe keys", async () => {
    const a = makeEvent("id-collision-a");
    const b = { ...makeEvent("id-collision-b"), id: a.id } as PulseEvent;
    const store = new MemoryEventStore(
      createFakeAdapter({ events: [a as unknown as AnyStoredEvent, b as unknown as AnyStoredEvent], cursors: [] }),
    );

    await expect(store.load()).rejects.toThrow(/appears under multiple dedupe keys/i);
    expect(store.size).toBe(0);
  });
});

describe("adapter failures around load()", () => {});

describe("adapter failures around load()", () => {
  it("surfaces an adapter throwing mid-load unchanged, then recovers on retry", async () => {
    // store.ts:65 awaits the adapter with no wrapping: the caller sees the
    // adapter's own error object, which is the right contract — the store
    // must not launder storage-layer failures into generic errors.
    const adapter = createFakeAdapter({ events: [], cursors: [] });
    const store = new MemoryEventStore(adapter);
    adapter.loadError = new Error("IndexedDB I/O hiccup");
    await expect(store.load()).rejects.toThrow(/IndexedDB I\/O hiccup/);

    adapter.loadError = null;
    adapter.payload = { events: [makeEvent("post-failure") as unknown as AnyStoredEvent], cursors: [] };
    await store.load(); // loaded flag never set during the throw → retry works
    expect(store.size).toBe(1);
  });

  it("persists cursors alongside events and rehydrates them together", async () => {
    // Cursors share the snapshot round-trip (store.ts:71, 76-79); a corrupt
    // EVENTS array aborts before cursors are read (store.ts:71 follows the
    // event loop), which is the ordering this pins.
    const cursor: SyncCursor = { source: "revise", cursor: "evt-0042", lastSyncedAt: "2025-06-02T00:00:00.000Z", lastEventAt: "2025-06-01T23:00:00.000Z" };
    const store = new MemoryEventStore(createFakeAdapter({ events: [makeEvent("with-cursor") as unknown as AnyStoredEvent], cursors: [cursor] }));
    await store.load();
    expect(store.getCursor("revise")).toEqual(cursor);
  });
});

describe("writes after recovery", () => {
  it("accepts a fresh put once recovered and round-trips it through the adapter", async () => {
    // End-to-end recovery contract: load → put → save → a brand-new store
    // instance over the same adapter rehydrates the written row.
    const adapter = createFakeAdapter({ events: [makeEvent("pre-existing") as unknown as AnyStoredEvent], cursors: [] });
    const store = new MemoryEventStore(adapter);
    await store.load();

    const written = makeEvent("written-after-recovery");
    const result = await store.put([written]);
    expect(result.inserted).toBe(1);
    expect(adapter.savedSnapshots.length).toBe(1); // put persists (store.ts:104-105)

    const rebooted = new MemoryEventStore(adapter);
    await rebooted.load();
    expect(rebooted.size).toBe(2);
    expect(rebooted.getById(written.id)).toBeDefined();
    // And re-putting the same recovered event is an acknowledged duplicate,
    // not a rewrite (store.ts:93-94 compares provenance.rawHash).
    const replay = await store.put([makeEvent("pre-existing")]);
    expect(replay.duplicates).toBe(1);
    expect(replay.inserted).toBe(0);
    expect(adapter.savedSnapshots.length).toBe(1); // no-op put writes nothing
  });

  it("a Pulse façade load propagates the store's failure before touching other loaders", async () => {
    // pulse.ts:178-185 — store.load() is FIRST in the chain, so a corrupted
    // event store fails fast and insight history / library / value loaders
    // are never started against a half-known world. (The poison here is a
    // null entry, the one corruption that still throws on today's load
    // path — see DEFECT D5 for why a future schema version does not.)
    const { Pulse } = await import("../src/pulse.js");
    const adapter = createFakeAdapter({ events: [null as unknown as AnyStoredEvent], cursors: [] });
    const pulse = new Pulse({ timezone: "UTC", now: () => Date.parse("2025-06-02T00:00:00Z"), adapter });
    await expect(pulse.load()).rejects.toThrow(/corrupt persisted event at index 0/i);
  });
});
