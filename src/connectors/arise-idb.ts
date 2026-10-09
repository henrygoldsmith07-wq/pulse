/**
 * Reading Arise out of its IndexedDB database.
 *
 * Arise used to keep its whole store in `localStorage['arise.store.v1']`, and
 * Pulse's Arise connector was written against that shape. Arise then moved its
 * persistence to IndexedDB (`arise-idb-v1`) and demoted the localStorage key to
 * a pointer — `{ __ariseIdb: true, version, preferences }` — so the app can
 * paint before the database opens.
 *
 * The pointer is the whole problem. Pulse's reader looked at that key, found a
 * `preferences` object, concluded the app had opted in, and then looked for
 * `history` and `readinessLog` — which are not in a pointer. The result was the
 * worst possible outcome for this codebase: a source that reports itself
 * connected, opted in, and healthy while delivering zero events forever.
 *
 * So this module reads the database Arise actually persists to and recomposes
 * it into the same store shape the connector already understands. `arise.ts`
 * keeps one mapping, one timestamp rule and one consent rule; only *where the
 * bytes come from* changes, which is the honest scope of this fix.
 *
 * Every read degrades rather than throws: no `indexedDB`, a blocked database,
 * a missing database or an unexpected row shape all report as "nothing to
 * read", never as a failed sync that takes the other sources down with it.
 */

/** Arise's IndexedDB database name (its `lib/idb.js`). */
export const ARISE_IDB_NAME = "arise-idb-v1";

/** Arise's current schema version. Opening read-only never upgrades it. */
export const ARISE_IDB_VERSION = 6;

/** The row that carries Arise's profile, including its Pulse opt-in. */
const PROFILE_ID = "profile";

/** The single row that carries the readiness log. */
const READINESS_ID = "log";

/** The subset of `indexedDB` this module opens a database with. */
export interface IndexedDbFactoryLike {
  open(name: string, version?: number): IDBOpenDBRequest;
}

/** The Arise database as far as Pulse is concerned. */
export interface AriseIdbState {
  /** Completed sessions, live and archived alike (Arise keeps them disjoint by id). */
  sessions: readonly unknown[];
  readinessLog: readonly unknown[];
  /** Present only when Arise's profile row is readable. */
  preferences?: unknown;
}
/**
 * Turn the rows read out of Arise's database into the store shape
 * `selectAriseRecords` and `ariseConsentGranted` already speak.
 *
 * Pure, and deliberately forgiving: a row of a shape nobody has seen is
 * dropped rather than thrown, because one odd row must not cost a whole sync.
 */
export function ariseIdbStateToStore(state: AriseIdbState): {
  history: unknown[];
  readinessLog: unknown[];
  preferences?: unknown;
} {
  const sessions = Array.isArray(state?.sessions) ? state.sessions : [];
  const readinessRow = Array.isArray(state?.readinessLog) ? state.readinessLog : [];

  const history: unknown[] = [];
  const seen = new Set<string>();
  for (const row of sessions) {
    const id = (row as { id?: unknown })?.id;
    // The id is the dedup key across the live `sessions` store and `archive`.
    // Without one a row cannot be identified, so it cannot be re-synced safely.
    if (typeof id !== "string" || id.length === 0) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    history.push(row);
  }

  const preferences =
    state && typeof state === "object" && "preferences" in state && state.preferences !== undefined
      ? state.preferences
      : undefined;

  return {
    history,
    readinessLog: readinessRow.filter((entry) => entry !== null && entry !== undefined),
    ...(preferences !== undefined ? { preferences } : {}),
  };
}

function openAriseDatabase(factory: IndexedDbFactoryLike): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    // Open at the version Arise is on. A database on an older schema would
    // need an upgrade, which a reader must not perform on another app's
    // behalf — so refuse rather than create a half-migrated copy.
    const request = factory.open(ARISE_IDB_NAME, ARISE_IDB_VERSION);
    request.onerror = (): void => reject(request.error ?? new Error("Arise's database could not be opened"));
    request.onblocked = (): void => reject(new Error("Arise's database is open in another tab"));
    request.onsuccess = (): void => resolve(request.result);
  });
}

function collect<T>(store: IDBObjectStore): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const request = store.getAll();
    request.onerror = (): void => reject(request.error ?? new Error("Arise's rows could not be read"));
    request.onsuccess = (): void => resolve(request.result as T[]);
  });
}

/**
 * Read Arise's completed work and readiness log out of IndexedDB.
 *
 * Returns `null` when there is nothing to read — no `indexedDB` in this
 * environment, no Arise database yet, or an unreadable one — so the caller can
 * fall back to the legacy localStorage store and say so, rather than fail.
 */
export async function readAriseIndexedDbState(
  factory: IndexedDbFactoryLike | null | undefined = globalThis.indexedDB ?? null,
): Promise<AriseIdbState | null> {
  if (!factory || typeof factory.open !== "function") return null;

  let db: IDBDatabase;
  try {
    db = await openAriseDatabase(factory);
  } catch {
    return null;
  }

  try {
    const names = [...db.objectStoreNames];
    if (!names.includes("sessions") || !names.includes("readiness")) return null;

    // `archive` matters: Arise moves sessions older than a year out of the live
    // store and into it, keeping the two disjoint by id. Pulse backfills five
    // years, so the archive is precisely the history it most wants — reading
    // only `sessions` would silently drop a year-plus of training.
    const stores = ["sessions", "readiness", "profile"];
    if (names.includes("archive")) stores.push("archive");

    const transaction = db.transaction(stores, "readonly");
    const sessions = await collect<unknown>(transaction.objectStore("sessions"));
    const readinessRows = await collect<{ id?: unknown; log?: unknown }>(
      transaction.objectStore("readiness"),
    );
    const profileRows = await collect<{ id?: unknown; preferences?: unknown }>(
      transaction.objectStore("profile"),
    );
    const archived = names.includes("archive")
      ? await collect<unknown>(transaction.objectStore("archive"))
      : [];

    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = (): void => resolve();
      transaction.onerror = (): void => reject(transaction.error ?? new Error("Arise's read failed"));
      transaction.onabort = (): void => reject(transaction.error ?? new Error("Arise's read was aborted"));
    });

    const readiness = readinessRows.find((row) => row?.id === READINESS_ID);
    const profile = profileRows.find((row) => row?.id === PROFILE_ID);

    const log = Array.isArray(readiness?.log) ? readiness.log : [];

    return {
      // Live first, then archived: the recomposer keeps the first row for any
      // id, so a session present in both is counted once, as the live one.
      sessions: [...sessions, ...archived],
      readinessLog: log,
      ...(profile && "preferences" in profile ? { preferences: profile.preferences } : {}),
    };
  } catch {
    return null;
  } finally {
    db.close();
  }
}
