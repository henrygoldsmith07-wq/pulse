/**
 * Arise's IndexedDB reader.
 *
 * The bug these pin: Arise demoted `localStorage['arise.store.v1']` to a
 * pointer once it moved its store to IndexedDB, so a reader that only looked at
 * localStorage saw the app's Pulse opt-in and no data. The source reported
 * itself connected and healthy while delivering nothing, forever. That is the
 * failure mode this suite exists to prevent — a source that looks fine and is
 * empty is worse than one that says it is broken.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ariseIdbStateToStore,
  readAriseIndexedDbState,
  type IndexedDbFactoryLike,
} from "../src/connectors/arise-idb.js";
import { createAriseSameOriginConnector, selectAriseRecords } from "../src/connectors/arise.js";
import { createAsyncSameOriginReader, type StorageLike } from "../src/connectors/same-origin.js";
import type { Connector, HealthReport, SourceConsentStatus } from "../src/connectors/types.js";

/** Run the connector's health probe, which is optional on the interface. */
async function healthOf(connector: Connector): Promise<HealthReport> {
  const check = connector.healthCheck;
  if (!check) throw new Error("expected the Arise connector to expose a health probe");
  return check.call(connector);
}

/** The app-side opt-in as the Sources view reads it. */
function appSideOptIn(connector: Connector): SourceConsentStatus | null {
  return connector.consentStatus?.() ?? null;
}

/** A storage stub holding one parsed value — enough to be a consent probe. */
function storageWith(value: unknown): StorageLike {
  return { getItem: () => JSON.stringify(value) };
}

/** The pointer Arise leaves in localStorage after it migrates to IndexedDB. */
const ARISE_POINTER = {
  __ariseIdb: true,
  version: 9,
  preferences: { units: "kg", pulseEnabled: true },
};

/**
 * The smallest IndexedDB surface Pulse uses, faked over plain objects.
 *
 * Requests resolve on the microtask queue, the way IDB does, and the
 * transaction completes on a macrotask after them — so the reader's
 * "collect the rows, then wait for the transaction" ordering is exercised
 * rather than bypassed.
 */
function fakeIndexedDb(
  rows: Record<string, unknown[]>,
  options: { openError?: boolean; missingStores?: boolean } = {},
): IndexedDbFactoryLike {
  const names = options.missingStores ? [] : Object.keys(rows);
  return {
    open(_name: string, _version?: number) {
      const request = {
        result: null as unknown,
        error: options.openError ? new Error("blocked") : null,
        onerror: null as ((event: unknown) => void) | null,
        onblocked: null as ((event: unknown) => void) | null,
        onsuccess: null as ((event: unknown) => void) | null,
      };

      if (options.openError) {
        queueMicrotask(() => request.onerror?.(undefined));
        return request as unknown as IDBOpenDBRequest;
      }

      request.result = {
        objectStoreNames: names,
        close: () => {},
        transaction(_stores: string[]) {
          const transaction = {
            objectStore(storeName: string) {
              return {
                getAll: () => {
                  const request_ = {
                    result: rows[storeName] ?? [],
                    onerror: null as ((event: unknown) => void) | null,
                    onsuccess: null as ((event: unknown) => void) | null,
                  };
                  queueMicrotask(() => request_.onsuccess?.(undefined));
                  return request_;
                },
              };
            },
            oncomplete: null as ((event: unknown) => void) | null,
            onerror: null as ((event: unknown) => void) | null,
            onabort: null as ((event: unknown) => void) | null,
            error: null as unknown,
          };
          setTimeout(() => transaction.oncomplete?.(undefined), 0);
          return transaction;
        },
      };

      queueMicrotask(() => request.onsuccess?.(undefined));
      return request as unknown as IDBOpenDBRequest;
    },
  };
}

/** The rows as Arise's `decompose` writes them. */
function ariseRows() {
  return {
    sessions: [
      {
        id: "s1",
        dateISO: "2026-01-05",
        blocks: [{ exerciseId: "squat", muscle: "legs", sets: [{ reps: 5, weightKg: 100 }] }],
        savedAt: "2026-01-05T18:30:00.000Z",
        programId: "p1",
        location: "gym",
        durationMin: 60,
      },
      {
        id: "s2",
        dateISO: "2026-01-07",
        blocks: [{ exerciseId: "bench", muscle: "chest", sets: [{ reps: 8, weightKg: 60 }] }],
        // No savedAt: the time must be assumed, not invented from a write time.
      },
    ],
    archive: [
      {
        id: "s0",
        dateISO: "2025-06-01",
        blocks: [{ exerciseId: "row", muscle: "back", sets: [{ reps: 10, weightKg: 40 }] }],
      },
    ],
    readiness: [
      {
        id: "log",
        log: [
          { dateISO: "2026-01-05", score: 72, sleep: 8, soreness: 3, motivation: 7, at: "2026-01-05T08:00:00.000Z" },
          { dateISO: "2026-01-07", score: 65 },
        ],
      },
    ],
    profile: [
      {
        id: "profile",
        version: 9,
        preferences: { units: "kg", pulseEnabled: true },
      },
    ],
  };
}

/** The rows Arise's `decompose` writes into its database. */
function ariseDbRows(rows: ReturnType<typeof ariseRows> = ariseRows()) {
  return {
    sessions: [...rows.sessions, ...rows.archive],
    readinessLog: rows.readiness[0]!.log,
    preferences: rows.profile[0]!.preferences,
  };
}

/**
 * Those rows recomposed through the mapping the connector uses — so these
 * tests exercise the real path end to end rather than a hand-built store that
 * could drift from what Arise actually persists.
 */
const idbState = (rows: ReturnType<typeof ariseRows> = ariseRows()) => ariseIdbStateToStore(ariseDbRows(rows));

describe("recomposing Arise's IndexedDB rows into its store shape", () => {
  it("puts sessions, readiness and preferences where the connector looks for them", () => {
    const store = ariseIdbStateToStore(ariseDbRows());

    expect(store.history).toHaveLength(3); // live + archived
    expect(store.readinessLog).toHaveLength(2);
    expect(store.preferences).toEqual({ units: "kg", pulseEnabled: true });

    // And the connector's own select finds them, so the two agree.
    const records = selectAriseRecords(store);
    expect(records).toHaveLength(5);
  });

  it("dedups a session id that appears in both the live and archive stores", () => {
    const rows = ariseRows();
    const store = ariseIdbStateToStore({
      sessions: [rows.sessions[0]!, rows.sessions[0]!],
      readinessLog: [],
    });
    expect(store.history).toHaveLength(1);
  });

  it("drops a session with no id, which could not be re-synced safely", () => {
    const rows = ariseRows();
    const store = ariseIdbStateToStore({
      sessions: [{ dateISO: "2026-01-05", blocks: [] }, rows.sessions[0]!],
      readinessLog: [],
    });
    expect(store.history).toHaveLength(1);
    expect((store.history[0] as { id: string }).id).toBe("s1");
  });

  it("tolerates a database holding nothing Pulse understands", () => {
    const store = ariseIdbStateToStore({ sessions: [], readinessLog: [] });
    expect(store.history).toEqual([]);
    expect(store.readinessLog).toEqual([]);
    expect(store.preferences).toBeUndefined();
  });

  it("omits preferences rather than inventing a consent answer", () => {
    const store = ariseIdbStateToStore({ sessions: [], readinessLog: [] });
    expect("preferences" in store).toBe(false);
    // Consent must be found, never assumed: an absent flag is withheld.
    expect(selectAriseRecords(store).length).toBe(0);
  });
});

describe("reading Arise's database", () => {
  it("returns the sessions, readiness log and profile preferences", async () => {
    const state = await readAriseIndexedDbState(fakeIndexedDb(ariseRows()));

    expect(state).not.toBeNull();
    expect(state!.sessions).toHaveLength(3); // live + archived
    expect(state!.readinessLog).toHaveLength(2);
    expect(state!.preferences).toEqual({ units: "kg", pulseEnabled: true });
  });

  it("reads the archive store, which holds the year-plus history Pulse backfills", async () => {
    // Arise moves sessions older than a year out of `sessions` and into
    // `archive`, keeping the two disjoint by id. Reading only `sessions` would
    // silently drop the oldest training — the part Pulse wants most.
    const state = await readAriseIndexedDbState(fakeIndexedDb(ariseRows()));
    const dates = state!.sessions.map((row) => (row as { dateISO: string }).dateISO);

    expect(dates).toContain("2025-06-01");
  });

  it("resolves a session that appears in both stores to the live row", async () => {
    const rows = ariseRows();
    // Same id in both stores; the live row carries the completion time.
    rows.archive[0]!.id = rows.sessions[0]!.id;

    const state = await readAriseIndexedDbState(fakeIndexedDb(rows));
    const store = ariseIdbStateToStore(state!);

    // Counted once, not twice: a session in both stores is one session.
    expect(store.history).toHaveLength(2);
    const kept = store.history.filter((row) => (row as { id: string }).id === rows.sessions[0]!.id);
    expect(kept).toHaveLength(1);
    expect((kept[0] as { savedAt?: string }).savedAt).toBe("2026-01-05T18:30:00.000Z");
  });

  it("still reads when the database predates the archive store", async () => {
    const rows = ariseRows();
    delete (rows as Record<string, unknown>).archive;

    const state = await readAriseIndexedDbState(fakeIndexedDb(rows));

    expect(state!.sessions).toHaveLength(2);
  });

  it("returns null when the environment has no IndexedDB at all", async () => {
    expect(await readAriseIndexedDbState(null)).toBeNull();
  });

  it("returns null when the database cannot be opened", async () => {
    const rows = ariseRows();
    expect(await readAriseIndexedDbState(fakeIndexedDb(rows, { openError: true }))).toBeNull();
  });

  it("returns null when the expected object stores are absent", async () => {
    const rows = ariseRows();
    expect(await readAriseIndexedDbState(fakeIndexedDb(rows, { missingStores: true }))).toBeNull();
  });

  it("defaults to the ambient indexedDB, which is absent under Node", async () => {
    // The default parameter is evaluated at call time; under Node there is no
    // indexedDB, so this must degrade to null rather than throw.
    expect(await readAriseIndexedDbState()).toBeNull();
  });
});

describe("the Arise connector against Arise's real storage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("reports healthy with the real record count when the database has the data", async () => {
    vi.stubGlobal("indexedDB", fakeIndexedDb(ariseRows()));
    // localStorage holds only the pointer — the consent flag, no data.
    vi.stubGlobal("localStorage", storageWith(ARISE_POINTER));

    const health = await healthOf(createAriseSameOriginConnector({}));

    expect(health.status).toBe("healthy");
    // Three sessions (one archived) plus two readiness check-ins.
    expect(health.message).toContain("5 records readable");
    expect(health.latestSourceEventAt).toBe("2026-01-07T18:00:00.000Z");
  });

  it("still reports the app-side opt-in from the pointer's mirrored preferences", () => {
    vi.stubGlobal("indexedDB", fakeIndexedDb(ariseRows()));
    vi.stubGlobal("localStorage", storageWith(ARISE_POINTER));

    const status = appSideOptIn(createAriseSameOriginConnector({}));

    expect(status?.granted).toBe(true);
    expect(status?.message).toContain("Opted in");
  });

  it("reads nothing while the app's own opt-in is off, wherever the data lives", async () => {
    // Consent is found in the recomposed state, which is Arise's own source of
    // truth — the localStorage pointer is only a mirror of it.
    const rows = ariseRows();
    rows.profile[0]!.preferences = { units: "kg", pulseEnabled: false };

    vi.stubGlobal("indexedDB", fakeIndexedDb(rows));
    vi.stubGlobal("localStorage", storageWith({ preferences: { pulseEnabled: false } }));

    const health = await healthOf(createAriseSameOriginConnector({}));

    expect(health.status).toBe("failing");
    expect(health.message).toContain("turn Pulse on in the source app");
  });

  it("falls back to the legacy localStorage store when there is no database", async () => {
    const legacy = {
      preferences: { pulseEnabled: true },
      history: [
        { id: "s1", dateISO: "2026-01-05", blocks: [{ exerciseId: "squat", sets: [{ reps: 5, weightKg: 100 }] }] },
      ],
      readinessLog: [{ dateISO: "2026-01-05", score: 70 }],
    };
    vi.stubGlobal("indexedDB", null);
    vi.stubGlobal("localStorage", storageWith(legacy));

    const health = await healthOf(createAriseSameOriginConnector({}));

    expect(health.status).toBe("healthy");
    expect(health.message).toContain("2 records readable");
  });

  it("says plainly that nothing is stored when neither source has data", async () => {
    vi.stubGlobal("indexedDB", null);
    vi.stubGlobal("localStorage", storageWith(null));

    const health = await healthOf(createAriseSameOriginConnector({}));

    expect(health.status).toBe("failing");
    expect(health.message).toContain("Nothing stored under arise.store.v1");
  });

  it("orders oldest first so `since` paging is a simple scan", async () => {
    vi.stubGlobal("indexedDB", fakeIndexedDb(ariseRows()));
    vi.stubGlobal("localStorage", storageWith(ARISE_POINTER));

    const records = await collectViaReader(async () => idbState(ariseRows()), ARISE_POINTER);
    const dates = records.map((r) => (r as { dateISO: string }).dateISO);

    expect(dates).toEqual([...dates].sort());
    expect(dates[0]).toBe("2025-06-01"); // the archived session is the oldest
  });

  it("walks every record in order and terminates, across pages", async () => {
    vi.stubGlobal("indexedDB", fakeIndexedDb(ariseRows()));
    vi.stubGlobal("localStorage", storageWith(ARISE_POINTER));

    const reader = createAsyncSameOriginReader(
      ariseReaderOptions(async () => idbState(ariseRows()), ARISE_POINTER),
    );

    // The `since` bound is inclusive on purpose — an event sharing a timestamp
    // with the last one seen must not be dropped — so a page can legitimately
    // repeat its first record. What must hold is that the walk terminates,
    // never goes backwards, and reaches every record.
    const seen: string[] = [];
    let since: string | null = null;
    for (let guard = 0; guard < 20; guard += 1) {
      const page = await reader.read(since, 2);
      for (const record of page.records) seen.push(timestampOf(record));
      if (!page.hasMore) break;
      since = timestampOf(page.records[page.records.length - 1]);
    }

    expect(seen).toEqual([...seen].sort());
    // All five records, including the archived session, are reachable.
    expect(new Set(seen).size).toBe(5);
    expect(seen).toContain("2026-01-05T18:30:00.000Z");
  });
});

/**
 * The connector's real timestamp rule: readiness at 08, a session with no
 * recorded completion time at 18. A simplified rule that used one hour for
 * both would collide two records onto one instant and hide a paging bug.
 */
function timestampOf(record: unknown): string {
  const r = record as { kind: string; dateISO: string; completedAt?: string; at?: string };
  if (r.completedAt ?? r.at) return (r.completedAt ?? r.at)!;
  return `${r.dateISO}T${r.kind === "readiness" ? "08" : "18"}:00:00.000Z`;
}

/** The reader options `createAriseSameOriginConnector` passes. */
function ariseReaderOptions(loadState: () => Promise<unknown>, store: unknown) {
  return {
    key: "arise.store.v1",
    label: "Arise",
    select: (state: unknown) => selectAriseRecords(state) as unknown as Record<string, unknown>[],
    consent: (state: unknown) =>
      (state as { preferences?: { pulseEnabled?: boolean } } | null)?.preferences?.pulseEnabled === true,
    storage: storageWith(store),
    loadState,
    timestampOf,
  };
}

function collectViaReader(
  loadState: () => Promise<unknown>,
  store: unknown,
): Promise<readonly unknown[]> {
  return createAsyncSameOriginReader(ariseReaderOptions(loadState, store))
    .read(null, 1000)
    .then((page) => page.records);
}
