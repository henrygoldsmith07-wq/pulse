/**
 * Event storage.
 *
 * The store is the only stateful part of the ingest path; everything
 * downstream is a pure function over an array of events. It owns three
 * responsibilities and no more: de-duplication, per-source deletion (a privacy
 * requirement, not a convenience), and sync cursors.
 */

import type { PulseEvent, SourceId } from "./schema.js";
import { migrateEvent, needsMigration, type AnyStoredEvent } from "./migrate.js";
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

/**
 * One event mutation, recorded so incremental analysis can tell exactly what
 * moved since a given revision without re-reading the store.
 */
export interface StoreChange {
  revision: number;
  kind: "upsert" | "delete";
  dedupeKey: string;
  /** The event as it stands after an upsert, or stood before a delete. */
  event: PulseEvent;
  /**
   * For an upsert over an existing row, the row it replaced. Metric membership
   * can differ between the two (a value dropped out of range, a key vanished),
   * so incremental maintenance must see both sides to know which derived
   * aggregates are affected.
   */
  previous?: PulseEvent;
}

/**
 * Changes covering revisions (since, latest], or `overflow` when the log had
 * to be compacted before the caller looked. `overflow` means "you cannot know
 * what changed" — the only safe response is a full rebuild.
 */
export interface StoreChangeSpan {
  sinceRevision: number;
  latestRevision: number;
  changes: StoreChange[];
  overflow: boolean;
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
  /**
   * Monotonic content revision, bumped by every mutation that actually changes
   * stored events (inserts, updates, deletes). This is the anchor for the
   * "last successfully analysed boundary": incremental analysis records the
   * revision it analysed and can tell exactly whether anything moved since,
   * without re-reading the store to find out.
   */
  private revisionCounter = 0;
  /** Bounded mutation log feeding incremental analysis. Compactable; see `changesSince`. */
  private changeLog: StoreChange[] = [];
  private changeLogOverflowedAt: number | null = null;
  private static readonly CHANGE_LOG_LIMIT = 20_000;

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
      for (const stored of snapshot.events) {
        const event = needsMigration(stored) ? migrateEvent(stored) : (stored as unknown as PulseEvent);
        this.byDedupeKey.set(event.dedupeKey, event);
      }
      for (const cursor of snapshot.cursors) this.cursors.set(cursor.source, cursor);
    }
    if (corrupted.length > 0) {
      // Quarantine is loud, never silent: integrity failures are stated with
      // their keys so a human can decide between backup restore and removal.
      console.error(
        `Pulse: ${corrupted.length} persisted record(s) failed the integrity check and were skipped: ` +
          corrupted.map((c) => `${c.store}/${c.key}`).join(", "),
      );
    }
    // A restored store is one continuous state, not a continuation of some
    // earlier session's revision counter, so it carries no incremental history
    // to replay: analysis rebuilt against it starts from a full scan.
    this.changeLog = [];
    this.changeLogOverflowedAt = null;
    this.revisionCounter += 1;
    this.loaded = true;
  }

  /**
   * Appends one mutation to the bounded change log. When the log compacts,
   * the oldest surviving revision is recorded so a reader asking for an
   * older span gets `overflow` and falls back to a full rebuild instead of
   * silently missing changes.
   */
  private recordChange(change: StoreChange): void {
    this.changeLog.push(change);
    if (this.changeLog.length > MemoryEventStore.CHANGE_LOG_LIMIT) {
      const dropped = this.changeLog.splice(0, this.changeLog.length - MemoryEventStore.CHANGE_LOG_LIMIT);
      this.changeLogOverflowedAt = dropped[0]?.revision ?? this.revisionCounter;
    }
  }

  /**
   * Every mutation strictly after `sinceRevision`, in order. Returns
   * `overflow: true` when the log compacted past the caller's boundary, which
   * means the delta is unknowable and the caller must rebuild in full.
   */
  changesSince(sinceRevision: number): StoreChangeSpan {
    const latestRevision = this.revisionCounter;
    const oldestAvailable = this.changeLog[0]?.revision ?? latestRevision + 1;
    const overflow =
      sinceRevision < latestRevision &&
      (this.changeLogOverflowedAt !== null ? sinceRevision < this.changeLogOverflowedAt : sinceRevision < oldestAvailable - 1);
    return {
      sinceRevision,
      latestRevision,
      changes: overflow ? [] : this.changeLog.filter((change) => change.revision > sinceRevision),
      overflow,
    };
  }

  private async persist(): Promise<void> {
    if (!this.adapter) return;
    if (!this.recordAdapter) {
      await (this.adapter as PersistenceAdapter).save({ events: this.all(), cursors: [...this.cursors.values()] });
      return;
    }
    // Delta path: write exactly what changed since the last successful
    // flush. Deletes go first so a key that was removed and re-added inside
    // one window cannot resurrect stale bytes.
    const deletes = [...this.deletedEventKeys];
    const cursorDeletes = [...this.deletedCursors];
    if (deletes.length) await this.recordAdapter.deleteEventKeys(deletes);
    for (const source of cursorDeletes) await this.recordAdapter.deleteCursor(source);
    const events = [...this.dirtyEvents]
      .map((key) => this.byDedupeKey.get(key))
      .filter((event): event is PulseEvent => Boolean(event));
    if (events.length) await this.recordAdapter.putEvents(events);
    const cursors = [...this.dirtyCursors]
      .map((source) => this.cursors.get(source))
      .filter((cursor): cursor is SyncCursor => Boolean(cursor));
    if (cursors.length) await this.recordAdapter.putCursors(cursors);
    this.dirtyEvents.clear();
    this.deletedEventKeys.clear();
    this.dirtyCursors.clear();
    this.deletedCursors.clear();
  }

  /**
   * Idempotent insert. Re-ingesting the same record is a no-op; re-ingesting a
   * *changed* record (upstream edit) replaces it and reports an update, which
   * the quality scorer uses to flag unstable sources.
   */
  async put(events: readonly PulseEvent[]): Promise<PutResult> {
    const result: PutResult = { inserted: 0, duplicates: 0, updated: 0, ids: [] };
    const changedKeys = new Set<string>();
    const replaced = new Map<string, PulseEvent>();
    for (const event of events) {
      const existing = this.byDedupeKey.get(event.dedupeKey);
      if (!existing) {
        this.byDedupeKey.set(event.dedupeKey, event);
        result.inserted += 1;
        changedKeys.add(event.dedupeKey);
      } else if (existing.provenance.rawHash === event.provenance.rawHash) {
        result.duplicates += 1;
      } else {
        this.byDedupeKey.set(event.dedupeKey, event);
        result.updated += 1;
        changedKeys.add(event.dedupeKey);
        replaced.set(event.dedupeKey, existing);
      }
      result.ids.push(event.id);
    }
    // A put that changed nothing writes nothing. Replaying a deterministic
    // backfill over already-persisted data would otherwise re-encrypt the
    // entire store on every reload, for no gain.
    if (changedKeys.size === 0) return result;
    this.revisionCounter += 1;
    for (const key of changedKeys) {
      const event = this.byDedupeKey.get(key);
      if (event) {
        const previous = replaced.get(key);
        this.recordChange({
          revision: this.revisionCounter,
          kind: "upsert",
          dedupeKey: key,
          event,
          ...(previous ? { previous } : {}),
        });
      }
      // A re-added key is an upsert again, not a pending delete.
      if (this.recordAdapter) {
        this.dirtyEvents.add(key);
        this.deletedEventKeys.delete(key);
      }
    }
    await this.persist();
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
    let removed = 0;
    for (const [key, event] of this.byDedupeKey) {
      if (event.source === source) {
        this.byDedupeKey.delete(key);
        this.dirtyEvents.delete(key);
        if (this.recordAdapter) this.deletedEventKeys.add(key);
        removed += 1;
        this.recordChange({ revision: this.revisionCounter + 1, kind: "delete", dedupeKey: key, event });
      }
    }
    this.cursors.delete(source);
    this.dirtyCursors.delete(source);
    if (this.recordAdapter) this.deletedCursors.add(source);
    if (removed > 0) this.revisionCounter += 1;
    await this.persist();
    return removed;
  }

  async deleteRange(source: SourceId, fromISO: string, toISO: string): Promise<number> {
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
        this.recordChange({ revision: this.revisionCounter + 1, kind: "delete", dedupeKey: key, event });
      }
    }
    if (removed > 0) this.revisionCounter += 1;
    await this.persist();
    return removed;
  }

  /**
   * Privacy primitive: erase exactly the events selected upstream
   * (`selectEvents`), by dedupe key. Selection itself never lives here — the
   * facade composes filters and shows a summary first, so a typo in a filter
   * deletes nothing instead of deleting the wrong everything.
   */
  async deleteByIds(dedupeKeys: readonly string[]): Promise<number> {
    let removed = 0;
    for (const key of dedupeKeys) {
      const event = this.byDedupeKey.get(key);
      if (this.byDedupeKey.delete(key)) {
        this.dirtyEvents.delete(key);
        if (this.recordAdapter) this.deletedEventKeys.add(key);
        removed += 1;
        if (event) this.recordChange({ revision: this.revisionCounter + 1, kind: "delete", dedupeKey: key, event });
      }
    }
    if (removed > 0) this.revisionCounter += 1;
    await this.persist();
    return removed;
  }

  async clear(): Promise<void> {
    if (this.recordAdapter) await this.recordAdapter.clearAll();
    this.dirtyEvents.clear();
    this.deletedEventKeys.clear();
    this.dirtyCursors.clear();
    this.deletedCursors.clear();
    this.byDedupeKey.clear();
    this.cursors.clear();
    // Everything is gone, so the log carries no useful delta: a reader past
    // this boundary must rebuild rather than replay.
    this.changeLog = [];
    this.changeLogOverflowedAt = this.revisionCounter + 1;
    this.revisionCounter += 1;
    await this.persist();
  }

  getCursor(source: SourceId): SyncCursor | null {
    return this.cursors.get(source) ?? null;
  }

  async setCursor(cursor: SyncCursor): Promise<void> {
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
    await this.persist();
  }

  listCursors(): SyncCursor[] {
    return [...this.cursors.values()];
  }

  get size(): number {
    return this.byDedupeKey.size;
  }

  /**
   * The store's content revision: monotonic, bumped by every mutation that
   * actually changes stored events. Two reads of this value bracketing an
   * analysis run tell the caller whether the data changed underneath it, so
   * a cached analysis can be reused or must be invalidated without re-reading
   * and re-hashing the whole store.
   */
  get revision(): number {
    return this.revisionCounter;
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
