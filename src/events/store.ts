/**
 * Event storage.
 *
 * The store is the only stateful part of the ingest path; everything
 * downstream is a pure function over an array of events. It owns three
 * responsibilities and no more: de-duplication, per-source deletion (a privacy
 * requirement, not a convenience), and sync cursors.
 */

import { assertValidEvent, type PulseEvent, type SourceId } from "./schema.js";
import { migrateEvent, type AnyStoredEvent } from "./migrate.js";
import { toInstant } from "./time.js";
import type { RecordStoreAdapter } from "./idb.js";

export interface EventQuery {
  sources?: readonly SourceId[];
  types?: readonly string[];
  categories?: readonly string[];
  /** Inclusive lower bound on occurredAt. */
  from?: string | number | Date;
  /** Exclusive upper bound on occurredAt. */
  to?: string | number | Date;
  subjects?: readonly string[];
  /** Sensitive events are excluded unless explicitly requested. */
  includeSensitive?: boolean;
}

export interface PutResult {
  inserted: number;
  duplicates: number;
  /** Same dedupe key, different content — the later ingest wins. */
  updated: number;
  ids: string[];
}

export interface SyncCursor {
  source: SourceId;
  /** Opaque to the store; connectors decide what it means. */
  cursor: string | null;
  lastSyncedAt: string;
  lastEventAt: string | null;
}

/** Pluggable persistence. Kept tiny so an encrypted adapter is trivial to write. */
export interface PersistenceAdapter {
  load(): Promise<{ events: AnyStoredEvent[]; cursors: SyncCursor[] } | null>;
  save(snapshot: { events: PulseEvent[]; cursors: SyncCursor[] }): Promise<void>;
}

/** Snapshot-style or record-style; the store adapts its write strategy to whichever it is given. */
export type AnyPersistenceAdapter = PersistenceAdapter | RecordStoreAdapter;

function isRecordAdapter(adapter: AnyPersistenceAdapter): adapter is RecordStoreAdapter {
  return "putEvents" in adapter;
}

export class MemoryEventStore {
  private byDedupeKey = new Map<string, PulseEvent>();
  private cursors = new Map<SourceId, SyncCursor>();
  private readonly adapter: AnyPersistenceAdapter | null;
  private readonly recordAdapter: RecordStoreAdapter | null;
  private loaded = false;
  /** Keys changed since the last successful flush — a delta persist writes only these. */
  private dirtyEvents = new Set<string>();
  private deletedEventKeys = new Set<string>();
  private dirtyCursors = new Set<SourceId>();
  private deletedCursors = new Set<SourceId>();

  constructor(adapter?: AnyPersistenceAdapter) {
    this.adapter = adapter ?? null;
    this.recordAdapter = adapter && isRecordAdapter(adapter) ? adapter : null;
  }

  /** Rehydrates from the adapter, migrating anything written by an older build. */
  async load(): Promise<void> {
    if (this.loaded || !this.adapter) {
      this.loaded = true;
      return;
    }
    let corrupted: { store: string; key: string }[] = [];
    let snapshot: { events: AnyStoredEvent[]; cursors: SyncCursor[] } | null;
    const record = this.recordAdapter;
    if (record) {
      const all = await record.loadAll();
      snapshot = { events: all.events, cursors: all.cursors };
      corrupted = all.corrupted;
    } else {
      snapshot = await (this.adapter as PersistenceAdapter).load();
    }
    if (snapshot) {
      // Stage the entire snapshot before touching live state. Persisted bytes
      // are untrusted input: one corrupt row must never leave a half-loaded
      // store that downstream analytics can mistake for complete history.
      const stagedEvents = new Map<string, PulseEvent>();
      const dedupeKeyById = new Map<string, string>();
      for (let index = 0; index < snapshot.events.length; index += 1) {
        const stored = snapshot.events[index];
        let event: PulseEvent;
        try {
          if (typeof stored !== "object" || stored === null || Array.isArray(stored)) {
            throw new Error("expected an event object");
          }
          // migrateEvent is deliberately called for every row, including
          // current-schema rows: it is the boundary that rejects a future
          // schema version instead of casting it into trusted state.
          event = assertValidEvent(migrateEvent(stored));
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          throw new Error(`Pulse event store: corrupt persisted event at index ${index}: ${detail}`);
        }

        const existing = stagedEvents.get(event.dedupeKey);
        if (existing) {
          const identical =
            existing.id === event.id &&
            existing.provenance.rawHash === event.provenance.rawHash;
          if (!identical) {
            throw new Error(
              `Pulse event store: conflicting persisted events share dedupeKey "${event.dedupeKey}" (ids "${existing.id}" and "${event.id}")`,
            );
          }
          continue;
        }

        const priorKey = dedupeKeyById.get(event.id);
        if (priorKey && priorKey !== event.dedupeKey) {
          throw new Error(
            `Pulse event store: persisted event id "${event.id}" appears under multiple dedupe keys ("${priorKey}" and "${event.dedupeKey}")`,
          );
        }
        stagedEvents.set(event.dedupeKey, event);
        dedupeKeyById.set(event.id, event.dedupeKey);
      }

      const stagedCursors = new Map<SourceId, SyncCursor>();
      for (let index = 0; index < snapshot.cursors.length; index += 1) {
        const cursor = snapshot.cursors[index];
        if (
          !cursor ||
          typeof cursor.source !== "string" ||
          cursor.source.length === 0 ||
          (cursor.cursor !== null && typeof cursor.cursor !== "string") ||
          typeof cursor.lastSyncedAt !== "string" ||
          !Number.isFinite(Date.parse(cursor.lastSyncedAt)) ||
          (cursor.lastEventAt !== null &&
            (typeof cursor.lastEventAt !== "string" || !Number.isFinite(Date.parse(cursor.lastEventAt))))
        ) {
          throw new Error(`Pulse event store: corrupt persisted cursor at index ${index}`);
        }
        const prior = stagedCursors.get(cursor.source);
        if (prior && JSON.stringify(prior) !== JSON.stringify(cursor)) {
          throw new Error(`Pulse event store: conflicting persisted cursors for source "${cursor.source}"`);
        }
        stagedCursors.set(cursor.source, { ...cursor });
      }

      this.byDedupeKey = stagedEvents;
      this.cursors = stagedCursors;
    }
    if (corrupted.length > 0) {
      // Quarantine is loud, never silent: integrity failures are stated with
      // their keys so a human can decide between backup restore and removal.
      console.error(
        `Pulse: ${corrupted.length} persisted record(s) failed the integrity check and were skipped: ` +
          corrupted.map((c) => `${c.store}/${c.key}`).join(", "),
      );
    }
    this.loaded = true;
  }

  private async persist(): Promise<void> {
    if (!this.adapter) return;
    if (!this.recordAdapter) {
      await (this.adapter as PersistenceAdapter).save({ events: this.all(), cursors: [...this.cursors.values()] });
      return;
    }

    const deletes = [...this.deletedEventKeys];
    const cursorDeletes = [...this.deletedCursors];
    const events = [...this.dirtyEvents]
      .map((key) => this.byDedupeKey.get(key))
      .filter((event): event is PulseEvent => Boolean(event));
    const cursors = [...this.dirtyCursors]
      .map((source) => this.cursors.get(source))
      .filter((cursor): cursor is SyncCursor => Boolean(cursor));

    if (this.recordAdapter.applyDelta) {
      await this.recordAdapter.applyDelta({
        deleteEventKeys: deletes,
        deleteCursors: cursorDeletes,
        putEvents: events,
        putCursors: cursors,
      });
    } else {
      // Compatibility path for third-party record adapters predating the
      // cross-store transaction hook.
      if (deletes.length) await this.recordAdapter.deleteEventKeys(deletes);
      for (const source of cursorDeletes) await this.recordAdapter.deleteCursor(source);
      if (events.length) await this.recordAdapter.putEvents(events);
      if (cursors.length) await this.recordAdapter.putCursors(cursors);
    }

    this.dirtyEvents.clear();
    this.deletedEventKeys.clear();
    this.dirtyCursors.clear();
    this.deletedCursors.clear();
  }

  private captureMutableState(): {
    events: Map<string, PulseEvent>;
    cursors: Map<SourceId, SyncCursor>;
    dirtyEvents: Set<string>;
    deletedEventKeys: Set<string>;
    dirtyCursors: Set<SourceId>;
    deletedCursors: Set<SourceId>;
  } {
    return {
      events: new Map(this.byDedupeKey),
      cursors: new Map([...this.cursors].map(([source, cursor]) => [source, { ...cursor }])),
      dirtyEvents: new Set(this.dirtyEvents),
      deletedEventKeys: new Set(this.deletedEventKeys),
      dirtyCursors: new Set(this.dirtyCursors),
      deletedCursors: new Set(this.deletedCursors),
    };
  }

  private restoreMutableState(state: ReturnType<MemoryEventStore["captureMutableState"]>): void {
    this.byDedupeKey = state.events;
    this.cursors = state.cursors;
    this.dirtyEvents = state.dirtyEvents;
    this.deletedEventKeys = state.deletedEventKeys;
    this.dirtyCursors = state.dirtyCursors;
    this.deletedCursors = state.deletedCursors;
  }

  private async persistWithRollback(state: ReturnType<MemoryEventStore["captureMutableState"]>): Promise<void> {
    try {
      await this.persist();
    } catch (error) {
      this.restoreMutableState(state);
      throw error;
    }
  }

  /**
   * Idempotent insert. Re-ingesting the same record is a no-op; re-ingesting a
   * *changed* record (upstream edit) replaces it and reports an update, which
   * the quality scorer uses to flag unstable sources.
   */
  async put(events: readonly PulseEvent[]): Promise<PutResult> {
    const before = this.captureMutableState();
    const result: PutResult = { inserted: 0, duplicates: 0, updated: 0, ids: [] };
    for (const event of events) {
      const existing = this.byDedupeKey.get(event.dedupeKey);
      if (!existing) {
        this.byDedupeKey.set(event.dedupeKey, event);
        result.inserted += 1;
      } else if (existing.provenance.rawHash === event.provenance.rawHash) {
        result.duplicates += 1;
      } else {
        this.byDedupeKey.set(event.dedupeKey, event);
        result.updated += 1;
      }
      result.ids.push(event.id);
    }
    // A put that changed nothing writes nothing. Replaying a deterministic
    // backfill over already-persisted data would otherwise re-encrypt the
    // entire store on every reload, for no gain.
    if (result.inserted === 0 && result.updated === 0) return result;
    for (const event of events) {
      // A re-added key is an upsert again, not a pending delete.
      if (this.recordAdapter) {
        this.dirtyEvents.add(event.dedupeKey);
        this.deletedEventKeys.delete(event.dedupeKey);
      }
    }
    await this.persistWithRollback(before);
    return result;
  }

  /** Chronological snapshot of everything held. */
  all(): PulseEvent[] {
    return [...this.byDedupeKey.values()].sort(compareByTime);
  }

  query(q: EventQuery = {}): PulseEvent[] {
    return filterEvents(this.all(), q);
  }

  count(q: EventQuery = {}): number {
    return this.query(q).length;
  }

  getById(id: string): PulseEvent | undefined {
    for (const event of this.byDedupeKey.values()) if (event.id === id) return event;
    return undefined;
  }

  /** Privacy primitive: erase everything a single source ever contributed. */
  async deleteBySource(source: SourceId): Promise<number> {
    const before = this.captureMutableState();
    let removed = 0;
    for (const [key, event] of this.byDedupeKey) {
      if (event.source === source) {
        this.byDedupeKey.delete(key);
        this.dirtyEvents.delete(key);
        if (this.recordAdapter) this.deletedEventKeys.add(key);
        removed += 1;
      }
    }
    this.cursors.delete(source);
    this.dirtyCursors.delete(source);
    if (this.recordAdapter) this.deletedCursors.add(source);
    await this.persistWithRollback(before);
    return removed;
  }

  async deleteRange(source: SourceId, fromISO: string, toISO: string): Promise<number> {
    const before = this.captureMutableState();
    const from = toInstant(fromISO);
    const to = toInstant(toISO);
    let removed = 0;
    for (const [key, event] of this.byDedupeKey) {
      const at = toInstant(event.occurredAt);
      if (event.source === source && at >= from && at < to) {
        this.byDedupeKey.delete(key);
        this.dirtyEvents.delete(key);
        if (this.recordAdapter) this.deletedEventKeys.add(key);
        removed += 1;
      }
    }
    await this.persistWithRollback(before);
    return removed;
  }

  /**
   * Privacy primitive: erase exactly the events selected upstream
   * (`selectEvents`), by dedupe key. Selection itself never lives here — the
   * facade composes filters and shows a summary first, so a typo in a filter
   * deletes nothing instead of deleting the wrong everything.
   */
  async deleteByIds(dedupeKeys: readonly string[]): Promise<number> {
    const before = this.captureMutableState();
    let removed = 0;
    for (const key of dedupeKeys) {
      if (this.byDedupeKey.delete(key)) {
        this.dirtyEvents.delete(key);
        if (this.recordAdapter) this.deletedEventKeys.add(key);
        removed += 1;
      }
    }
    await this.persistWithRollback(before);
    return removed;
  }

  async clear(): Promise<void> {
    // Persist the empty durable state first. Live memory changes only after
    // that succeeds, so a storage error cannot make the running app look
    // empty while a reload resurrects the old history.
    if (this.recordAdapter) {
      await this.recordAdapter.clearAll();
    } else if (this.adapter) {
      await (this.adapter as PersistenceAdapter).save({ events: [], cursors: [] });
    }
    this.dirtyEvents.clear();
    this.deletedEventKeys.clear();
    this.dirtyCursors.clear();
    this.deletedCursors.clear();
    this.byDedupeKey.clear();
    this.cursors.clear();
  }

  getCursor(source: SourceId): SyncCursor | null {
    return this.cursors.get(source) ?? null;
  }

  async setCursor(cursor: SyncCursor): Promise<void> {
    const before = this.captureMutableState();
    const existing = this.cursors.get(cursor.source);
    if (
      existing &&
      existing.cursor === cursor.cursor &&
      existing.lastEventAt === cursor.lastEventAt &&
      existing.lastSyncedAt === cursor.lastSyncedAt
    ) {
      return;
    }
    this.cursors.set(cursor.source, cursor);
    if (this.recordAdapter) {
      this.dirtyCursors.add(cursor.source);
      this.deletedCursors.delete(cursor.source);
    }
    await this.persistWithRollback(before);
  }

  listCursors(): SyncCursor[] {
    return [...this.cursors.values()];
  }

  get size(): number {
    return this.byDedupeKey.size;
  }
}

export function compareByTime(a: PulseEvent, b: PulseEvent): number {
  const delta = toInstant(a.occurredAt) - toInstant(b.occurredAt);
  // Tie-break on id so ordering is total and reproducible across runs.
  return delta !== 0 ? delta : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Pure filter, exported so analytics can slice an in-memory array the same way. */
export function filterEvents(events: readonly PulseEvent[], q: EventQuery = {}): PulseEvent[] {
  const from = q.from === undefined ? -Infinity : toInstant(q.from);
  const to = q.to === undefined ? Infinity : toInstant(q.to);
  const sources = q.sources ? new Set(q.sources) : null;
  const types = q.types ? new Set(q.types) : null;
  const categories = q.categories ? new Set(q.categories) : null;
  const subjects = q.subjects ? new Set(q.subjects) : null;

  return events.filter((event) => {
    if (!q.includeSensitive && event.sensitivity === "sensitive") return false;
    if (sources && !sources.has(event.source)) return false;
    if (types && !types.has(event.type)) return false;
    if (categories && !categories.has(event.category)) return false;
    if (subjects && (!event.subject || !subjects.has(event.subject))) return false;
    const at = toInstant(event.occurredAt);
    return at >= from && at < to;
  });
}

/** In-memory adapter, used by tests and by the synthetic benchmark harness. */
export function createMemoryAdapter(): PersistenceAdapter {
  let snapshot: { events: PulseEvent[]; cursors: SyncCursor[] } | null = null;
  return {
    async load() {
      return snapshot ? { events: snapshot.events as unknown as AnyStoredEvent[], cursors: snapshot.cursors } : null;
    },
    async save(next) {
      snapshot = { events: [...next.events], cursors: [...next.cursors] };
    },
  };
}
