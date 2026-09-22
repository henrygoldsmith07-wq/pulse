/**
 * The persistence stack for years of real history.
 *
 *   driver (IndexedDB | localStorage | memory)
 *     â†’ transactional key/value stores
 *       â†’ encrypted records/blobs
 *         â†’ versioned schema migrations
 *           â†’ integrity check (hash per record)
 *             â†’ backup/export
 *
 * Why not one big blob: the legacy path re-encrypted the ENTIRE event store
 * on every write. At demo scale that is invisible; at years-of-history scale
 * every inserted workout would rewrite every sleep record ever synced. Here
 * each event and cursor is its own record, written transactionally, so a
 * put costs what the put changed â€” nothing more.
 *
 * The driver abstraction keeps tests honest: memory, localStorage and real
 * IndexedDB run through the identical stack above them, so a test that
 * passes on the memory driver exercises the same migrations, integrity and
 * delta logic the browser gets.
 */

import { hash128 } from "./hash.js";
import type { PulseEvent, SourceId } from "./schema.js";
import type { AnyStoredEvent } from "./migrate.js";
import type { SyncCursor } from "./store.js";
import type { BlobStorage } from "../privacy/encryption.js";

// --- Layer 1: the driver ------------------------------------------------------

export interface KvTxn {
  get(store: string, key: string): Promise<unknown>;
  put(store: string, key: string, value: unknown): Promise<void>;
  delete(store: string, key: string): Promise<void>;
}

export interface KvDriver {
  /** Runs fn atomically where the backend allows it; memory/localStorage are best-effort. */
  txn(stores: readonly string[], mode: "readonly" | "readwrite", fn: (txn: KvTxn) => Promise<void>): Promise<void>;
  getAll(store: string): Promise<{ key: string; value: unknown }[]>;
  deleteStore?(store: string): Promise<void>;
}

const META = "meta";

export function createMemoryKvDriver(): KvDriver & { stores: Map<string, Map<string, unknown>> } {
  const stores = new Map<string, Map<string, unknown>>();
  const store = (name: string): Map<string, unknown> => {
    const existing = stores.get(name);
    if (existing) return existing;
    const created = new Map<string, unknown>();
    stores.set(name, created);
    return created;
  };
  return {
    stores,
    async txn(names, mode, fn) {
      if (mode === "readonly") {
        await fn({
          get: async (s, k) => store(s).get(k),
          put: async () => {
            throw new Error("Cannot write inside a readonly memory transaction");
          },
          delete: async () => {
            throw new Error("Cannot delete inside a readonly memory transaction");
          },
        });
        return;
      }

      // Stage writes on cloned stores and publish them only if the whole
      // callback succeeds. This makes the test driver model IndexedDB's
      // all-or-nothing semantics instead of hiding partial-write bugs.
      const staged = new Map<string, Map<string, unknown>>();
      const stagedStore = (name: string): Map<string, unknown> => {
        const existing = staged.get(name);
        if (existing) return existing;
        const copy = new Map(store(name));
        staged.set(name, copy);
        return copy;
      };
      for (const name of names) stagedStore(name);

      await fn({
        get: async (s, k) => stagedStore(s).get(k),
        put: async (s, k, v) => void stagedStore(s).set(k, v),
        delete: async (s, k) => void stagedStore(s).delete(k),
      });
      for (const [name, contents] of staged) stores.set(name, contents);
    },
    async getAll(s) {
      return [...store(s).entries()].map(([key, value]) => ({ key, value }));
    },
    async deleteStore(s) {
      stores.delete(s);
    },
  };
}

/**
 * IndexedDB driver over a narrow primitive set. Object stores are created on
 * open via the version bump; everything above this layer never learns which
 * backend is underneath.
 */
function indexedDbKv(dbName: string): KvDriver {
  const STORES = [META, "blobs", "events", "cursors"];
  const VERSION = 1;
  let opening: Promise<IDBDatabase> | null = null;

  function open(): Promise<IDBDatabase> {
    if (!globalThis.indexedDB) throw new Error("IndexedDB unavailable in this environment");
    opening ??= new Promise((resolve, reject) => {
      const request = globalThis.indexedDB.open(dbName, VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        for (const name of STORES) if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("IndexedDB open failed"));
    });
    return opening;
  }

  return {
    async txn(stores, mode, fn) {
      const db = await open();
      const raw = db.transaction([...stores], mode);
      const done = new Promise<void>((resolve, reject) => {
        raw.oncomplete = () => resolve();
        raw.onerror = () => reject(raw.error ?? new Error("IndexedDB transaction failed"));
        raw.onabort = () => reject(raw.error ?? new Error("IndexedDB transaction aborted"));
      });
      const cache = new Map<string, IDBObjectStore>();
      const os = (name: string): IDBObjectStore => {
        const existing = cache.get(name);
        if (existing) return existing;
        const created = raw.objectStore(name);
        cache.set(name, created);
        return created;
      };
      try {
        await fn({
          get: (s, k) => new Promise((resolve, reject) => {
            const req = os(s).get(k);
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          }),
          put: (s, k, v) => new Promise((resolve, reject) => {
            const req = os(s).put(v, k);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
          }),
          delete: (s, k) => new Promise((resolve, reject) => {
            const req = os(s).delete(k);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
          }),
        });
        await done;
      } catch (error) {
        // A thrown callback must abort the browser transaction; otherwise
        // earlier successful requests may auto-commit after this function has
        // already reported failure.
        try {
          raw.abort();
        } catch {
          // It may already have aborted because an IDB request failed.
        }
        await done.catch(() => undefined);
        throw error;
      }
    },
    async getAll(s) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const raw = db.transaction([s], "readonly");
        const req = raw.objectStore(s).getAllKeys();
        const body = new Promise<{ key: string; value: unknown }[]>((resolve2, reject2) => {
          req.onsuccess = () => {
            const keys = req.result as IDBValidKey[];
            const out: { key: string; value: unknown }[] = [];
            if (keys.length === 0) return resolve2(out);
            let pending = keys.length;
            for (const key of keys) {
              const getReq = raw.objectStore(s).get(key);
              getReq.onsuccess = () => {
                out.push({ key: String(key), value: getReq.result });
                pending -= 1;
                if (pending === 0) resolve2(out);
              };
              getReq.onerror = () => reject2(getReq.error);
            }
          };
          req.onerror = () => reject2(req.error);
        });
        void body.then(resolve, reject);
      });
    },
    async deleteStore() {
      throw new Error("deleteStore is not supported on IndexedDB without a version bump");
    },
  };
}

/** localStorage fallback: same stack, per-key JSON entries under one namespace. */
function localStorageKv(namespace: string): KvDriver {
  const full = (store: string, key: string): string => `${namespace}.${store}.${key}`;
  return {
    async txn(_stores, mode, fn) {
      const storage = globalThis.localStorage;
      if (!storage) {
        await fn({
          get: async () => undefined,
          put: async () => undefined,
          delete: async () => undefined,
        });
        return;
      }
      if (mode === "readonly") {
        await fn({
          get: async (s, k) => {
            const raw = storage.getItem(full(s, k));
            return raw === null ? undefined : JSON.parse(raw);
          },
          put: async () => {
            throw new Error("Cannot write inside a readonly localStorage transaction");
          },
          delete: async () => {
            throw new Error("Cannot delete inside a readonly localStorage transaction");
          },
        });
        return;
      }

      type Staged = { store: string; key: string; value: string | null };
      const staged = new Map<string, Staged>();
      const readRaw = (s: string, k: string): string | null => {
        const key = full(s, k);
        const pending = staged.get(key);
        return pending ? pending.value : storage.getItem(key);
      };
      await fn({
        get: async (s, k) => {
          const raw = readRaw(s, k);
          return raw === null ? undefined : JSON.parse(raw);
        },
        put: async (s, k, v) => {
          staged.set(full(s, k), { store: s, key: k, value: JSON.stringify(v) });
        },
        delete: async (s, k) => {
          staged.set(full(s, k), { store: s, key: k, value: null });
        },
      });

      // localStorage has no native transaction. Apply the staged batch only
      // after callback success and restore prior bytes if quota/security errors
      // interrupt the commit.
      const originals = new Map<string, string | null>();
      const applied: string[] = [];
      try {
        for (const [storageKey, change] of staged) {
          originals.set(storageKey, storage.getItem(storageKey));
          if (change.value === null) storage.removeItem(storageKey);
          else storage.setItem(storageKey, change.value);
          applied.push(storageKey);
        }
      } catch (error) {
        for (const storageKey of applied.reverse()) {
          const original = originals.get(storageKey) ?? null;
          if (original === null) storage.removeItem(storageKey);
          else storage.setItem(storageKey, original);
        }
        throw error;
      }
    },
    async getAll(s) {
      const prefix = `${namespace}.${s}.`;
      const out: { key: string; value: unknown }[] = [];
      const storage = globalThis.localStorage;
      if (!storage) return out;
      for (let i = 0; i < storage.length; i += 1) {
        const storageKey = storage.key(i);
        if (!storageKey || !storageKey.startsWith(prefix)) continue;
        out.push({ key: storageKey.slice(prefix.length), value: JSON.parse(storage.getItem(storageKey) ?? "null") });
      }
      return out;
    },
  };
}

/** Picks the strongest driver this environment offers. Injectable for tests. */
export function createBrowserKvDriver(
  dbName: string,
  options: { driver?: "auto" | "memory" | "indexeddb" | "localstorage" } = {},
): KvDriver {
  const choice = options.driver ?? "auto";
  if (choice === "memory") return createMemoryKvDriver();
  if (choice === "indexeddb") return createIndexedDbKvDriver(dbName);
  if (choice === "localstorage") return localStorageKv(dbName);
  if (typeof globalThis.indexedDB !== "undefined") return createIndexedDbKvDriver(dbName);
  if (typeof globalThis.localStorage !== "undefined") return localStorageKv(dbName);
  return createMemoryKvDriver();
}

/** Explicit IndexedDB driver, for environments that have one and want it named. */
export function createIndexedDbKvDriver(dbName: string): KvDriver {
  return indexedDbKv(dbName);
}

// --- Layer 2: versioned schema migrations -------------------------------------

export interface StoreMigration {
  toVersion: number;
  describe: string;
  upgrade(kv: KvDriver): Promise<void>;
}

/**
 * v1 is the empty layout â€” stores exist from driver open, nothing to do.
 * Future migrations append here in order; `migrateToLatest` applies every
 * pending step exactly once and records the reached version in meta.
 */
export const STORE_MIGRATIONS: readonly StoreMigration[] = [{ toVersion: 1, describe: "initial layout", upgrade: async () => {} }];

async function readVersion(kv: KvDriver): Promise<number> {
  let version = 0;
  await kv.txn([META], "readonly", async (txn) => {
    version = (await txn.get(META, "version") as number | undefined) ?? 0;
  });
  return version;
}

export async function migrateToLatest(kv: KvDriver, log?: (message: string) => void): Promise<number> {
  let version = await readVersion(kv);
  for (const migration of STORE_MIGRATIONS) {
    if (migration.toVersion <= version) continue;
    await migration.upgrade(kv);
    version = migration.toVersion;
    const next = version;
    await kv.txn([META], "readwrite", (txn) => txn.put(META, "version", next));
    log?.(`persistence schema â†’ v${next}: ${migration.describe}`);
  }
  return version;
}

// --- Layer 3: encrypted blobs (snapshot-style stores) --------------------------

export interface IdbBlobStorageOptions {
  codec?: { encode(value: unknown): Promise<string>; decode<T>(payload: string): Promise<T> };
}

/** BlobStorage over one KV store â€” drop-in for createEncryptedBlobAdapter. */
export function createIdbBlobStorage(driver: KvDriver, storeName: string, options: IdbBlobStorageOptions = {}): BlobStorage {
  const codec = options.codec;
  return {
    async read() {
      let raw: string | null = null;
      await driver.txn([storeName], "readonly", async (txn) => {
        const value = await txn.get(storeName, "current");
        raw = typeof value === "string" ? value : null;
      });
      if (raw === null || !codec) return raw;
      try {
        return await codec.decode(raw) as unknown as string;
      } catch {
        return raw; // Decoding failures surface downstream as tamper/wrong-key.
      }
    },
    async write(value) {
      const payload = codec ? await codec.encode(value) : value;
      await driver.txn([storeName], "readwrite", (txn) => txn.put(storeName, "current", payload));
    },
  };
}

// --- Layer 4: integrity-checked records (the event store) ----------------------

interface SealedRecord<T> {
  /** Payload hash â€” integrity, not security; the cipher provides secrecy. */
  h: string;
  payload: T;
}

export interface RecordStoreDelta {
  putEvents?: readonly PulseEvent[];
  putCursors?: readonly SyncCursor[];
  deleteEventKeys?: readonly string[];
  deleteCursors?: readonly SourceId[];
}

export interface RecordStoreAdapter {
  loadAll(): Promise<{
    events: AnyStoredEvent[];
    cursors: SyncCursor[];
    /** Records whose stored hash no longer matched â€” quarantined, never loaded silently. */
    corrupted: { store: string; key: string }[];
  }>;
  putEvents(events: readonly PulseEvent[]): Promise<void>;
  putCursors(cursors: readonly SyncCursor[]): Promise<void>;
  deleteEventKeys(keys: readonly string[]): Promise<void>;
  deleteCursor(source: SourceId): Promise<void>;
  clearAll(): Promise<void>;
  /**
   * Optional atomic cross-store delta. The IndexedDB/local/memory production
   * adapter implements this so event + cursor changes commit as one unit.
   */
  applyDelta?(delta: RecordStoreDelta): Promise<void>;
  verify(): Promise<{ ok: number; bad: { store: string; key: string }[] }>;
}

export interface RecordAdapterOptions {
  cipher?: { encode(value: unknown): Promise<string>; decode<T>(payload: string): Promise<T> };
  /** Injected for integrity tests; defaults to the shared hash128. */
  hash?: (input: string) => string;
}

function seal<T>(value: T, hash: (input: string) => string): SealedRecord<T> {
  const payloadJson = JSON.stringify(value);
  return { h: hash(payloadJson), payload: JSON.parse(payloadJson) as T };
}

function unseal<T>(sealed: unknown, hash: (input: string) => string): T | null {
  const candidate = sealed as SealedRecord<T> | undefined;
  if (!candidate || typeof candidate.h !== "string" || !("payload" in candidate)) return null;
  const recomputed = hash(JSON.stringify(candidate.payload));
  return recomputed === candidate.h ? candidate.payload : null;
}

export function createIdbRecordAdapter(driver: KvDriver, options: RecordAdapterOptions = {}): RecordStoreAdapter {
  const hash = options.hash ?? ((input: string) => hash128(input));
  const EVENTS = "events";
  const CURSORS = "cursors";

  async function encodedSealed(value: unknown): Promise<unknown> {
    return options.cipher ? options.cipher.encode(seal(value, hash)) : seal(value, hash);
  }

  async function readSealed<T>(raw: unknown): Promise<T | null> {
    let payload = raw;
    if (options.cipher && typeof payload === "string") {
      try {
        payload = await options.cipher.decode(payload);
      } catch {
        return null;
      }
    }
    return unseal<T>(payload, hash);
  }

  async function applyDelta(delta: RecordStoreDelta): Promise<void> {
    const preparedEvents = await Promise.all(
      (delta.putEvents ?? []).map(async (event) => ({
        key: event.dedupeKey,
        payload: await encodedSealed(event),
      })),
    );
    const preparedCursors = await Promise.all(
      (delta.putCursors ?? []).map(async (cursor) => ({
        key: String(cursor.source),
        payload: await encodedSealed(cursor),
      })),
    );
    const eventDeletes = [...(delta.deleteEventKeys ?? [])];
    const cursorDeletes = [...(delta.deleteCursors ?? [])];
    if (
      preparedEvents.length === 0 &&
      preparedCursors.length === 0 &&
      eventDeletes.length === 0 &&
      cursorDeletes.length === 0
    ) {
      return;
    }

    await driver.txn([EVENTS, CURSORS], "readwrite", async (txn) => {
      // Deletes first: if the same key is deleted and re-added in one logical
      // delta, the upsert below is the final authoritative state.
      for (const key of eventDeletes) await txn.delete(EVENTS, key);
      for (const source of cursorDeletes) await txn.delete(CURSORS, String(source));
      for (const item of preparedEvents) await txn.put(EVENTS, item.key, item.payload);
      for (const item of preparedCursors) await txn.put(CURSORS, item.key, item.payload);
    });
  }

  return {
    async loadAll() {
      const corrupted: { store: string; key: string }[] = [];
      const events: AnyStoredEvent[] = [];
      const cursors: SyncCursor[] = [];
      for (const row of await driver.getAll(EVENTS)) {
        const payload = await readSealed<AnyStoredEvent>(row.value);
        if (payload === null) corrupted.push({ store: EVENTS, key: row.key });
        else events.push(payload);
      }
      for (const row of await driver.getAll(CURSORS)) {
        const payload = await readSealed<SyncCursor>(row.value);
        if (payload === null) corrupted.push({ store: CURSORS, key: row.key });
        else cursors.push(payload);
      }
      return { events, cursors, corrupted };
    },

    async putEvents(events) {
      await applyDelta({ putEvents: events });
    },

    async putCursors(cursors) {
      await applyDelta({ putCursors: cursors });
    },

    async deleteEventKeys(keys) {
      await applyDelta({ deleteEventKeys: keys });
    },

    async deleteCursor(source) {
      await applyDelta({ deleteCursors: [source] });
    },

    applyDelta,

    async clearAll() {
      const eventKeys = (await driver.getAll(EVENTS)).map((row) => row.key);
      const cursorKeys = (await driver.getAll(CURSORS)).map((row) => row.key);
      await driver.txn([EVENTS, CURSORS], "readwrite", async (txn) => {
        for (const key of eventKeys) await txn.delete(EVENTS, key);
        for (const key of cursorKeys) await txn.delete(CURSORS, key);
      });
    },

    async verify() {
      const bad: { store: string; key: string }[] = [];
      let ok = 0;
      for (const [store, rows] of [["events", await driver.getAll(EVENTS)], ["cursors", await driver.getAll(CURSORS)]] as const) {
        for (const row of rows) {
          const payload = await readSealed(row.value);
          if (payload === null) bad.push({ store, key: row.key });
          else ok += 1;
        }
      }
      return { ok, bad };
    },
  };
}

// --- Layer 5: backup / export ---------------------------------------------------

export interface KvBackup {
  format: "pulse-kv-backup";
  version: number;
  exportedAt: string;
  stores: Record<string, { key: string; value: unknown }[]>;
}

/** Dumps every store the driver knows about. Values stay ENCRYPTED when a cipher is in use. */
export async function exportKvBackup(driver: KvDriver, stores: readonly string[]): Promise<KvBackup> {
  const version = await readVersion(driver);
  const out: Record<string, { key: string; value: unknown }[]> = {};
  for (const store of stores) out[store] = await driver.getAll(store);
  return { format: "pulse-kv-backup", version, exportedAt: new Date().toISOString(), stores: out };
}

export async function importKvBackup(driver: KvDriver, backup: KvBackup): Promise<void> {
  if (backup.format !== "pulse-kv-backup") throw new Error("Not a Pulse KV backup");
  for (const [store, rows] of Object.entries(backup.stores)) {
    for (const row of rows) {
      await driver.txn([store], "readwrite", (txn) => txn.put(store, row.key, row.value));
    }
  }
  await driver.txn([META], "readwrite", (txn) => txn.put(META, "version", backup.version));
}






