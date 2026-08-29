/**
 * Consent registry.
 *
 * Nothing syncs without a grant here, and a grant is per-source and
 * per-scope. Two rules are enforced structurally rather than by convention:
 *
 *  1. A connector marked `requiresExplicitPermission` (Reflect) can never be
 *     enabled by a bulk "connect all" action — `grantAll` skips it.
 *  2. Revoking is not a flag flip. It returns the work still owed (delete the
 *     data) so the caller cannot forget the second half.
 *
 * Grants persist through an optional adapter. They have to: a connection the
 * user made last week is worthless if opening the app tomorrow finds nothing
 * connected and quietly collects nothing.
 */

import type { SourceId } from "../events/schema.js";
import type { Connector } from "../connectors/types.js";

export interface ConsentGrant {
  source: SourceId;
  granted: boolean;
  /** True only when the user granted this source individually. */
  explicit: boolean;
  /** Scope ids the user agreed to; a connector may request more later. */
  scopes: string[];
  grantedAt: string | null;
  revokedAt: string | null;
  /** When false, this source's events are never included in AI prompts. */
  allowAiProcessing: boolean;
  /** When false, the source's events are excluded from full exports. */
  includeInExport: boolean;
}

export interface RevocationOutcome {
  source: SourceId;
  revokedAt: string;
  /** The caller must now delete this source's stored events. */
  dataDeletionRequired: boolean;
}

export interface ConsentSnapshot {
  grants: ConsentGrant[];
  version: 1;
}

/**
 * Persistence seam for the registry.
 *
 * Without one, every reload starts with nothing connected: the sources the
 * user granted are forgotten, the sync sweep finds no granted connector and
 * the evidence base silently stops growing. Consent is the one piece of state
 * that decides whether anything is collected at all, so it has to survive a
 * reload like every other ledger.
 */
export interface ConsentAdapter {
  load(): Promise<ConsentSnapshot | null>;
  save(snapshot: ConsentSnapshot): Promise<void>;
}

export class ConsentRegistry {
  private grants = new Map<SourceId, ConsentGrant>();
  private readonly adapter: ConsentAdapter | null;
  private persistQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly now: () => number = Date.now,
    adapter?: ConsentAdapter | null,
  ) {
    this.adapter = adapter ?? null;
  }

  /** Restores previously granted sources. A missing or malformed snapshot leaves the registry empty. */
  async load(): Promise<void> {
    if (!this.adapter) return;
    const snapshot = await this.adapter.load();
    if (!snapshot || !Array.isArray(snapshot.grants)) return;
    for (const grant of snapshot.grants) {
      if (!grant || typeof grant.source !== "string") continue;
      this.grants.set(grant.source, { ...grant, scopes: [...(grant.scopes ?? [])] });
    }
  }

  async persist(): Promise<void> {
    if (!this.adapter) return;
    await this.adapter.save(this.toSnapshot());
  }

  /**
   * Writes go through a queue because grant/revoke are synchronous for the UI
   * while the browser adapter encrypts asynchronously; two overlapping writes
   * would otherwise race and the loser's grant would vanish.
   */
  private schedulePersist(): void {
    if (!this.adapter) return;
    this.persistQueue = this.persistQueue
      .then(() => this.persist())
      .catch((error: unknown) => {
        console.error("Pulse: failed to persist consent", error);
      });
  }

  get(source: SourceId): ConsentGrant | null {
    return this.grants.get(source) ?? null;
  }

  list(): ConsentGrant[] {
    return [...this.grants.values()].sort((a, b) => String(a.source).localeCompare(String(b.source)));
  }

  isGranted(source: SourceId, scope?: string): boolean {
    const grant = this.grants.get(source);
    if (!grant || !grant.granted) return false;
    return scope ? grant.scopes.includes(scope) : true;
  }

  /**
   * Grants a single source. `scopes` defaults to everything the connector
   * declares — the caller is expected to have shown those descriptions.
   */
  grant(
    connector: Connector,
    options: { scopes?: string[]; allowAiProcessing?: boolean; includeInExport?: boolean } = {},
  ): ConsentGrant {
    const declared = connector.scopes.map((s) => s.id);
    const requested = options.scopes ?? declared;
    const unknown = requested.filter((s) => !declared.includes(s));
    if (unknown.length) {
      throw new Error(`${connector.id} does not declare scope(s): ${unknown.join(", ")}`);
    }

    const grant: ConsentGrant = {
      source: connector.id,
      granted: true,
      explicit: true,
      scopes: requested,
      grantedAt: new Date(this.now()).toISOString(),
      revokedAt: null,
      // Sensitive connectors default to *not* feeding the AI layer. The user
      // can turn it on, but never by omission.
      allowAiProcessing:
        options.allowAiProcessing ?? !(connector.requiresExplicitPermission || connector.defaultSensitivity === "sensitive"),
      includeInExport: options.includeInExport ?? true,
    };
    this.grants.set(connector.id, grant);
    this.schedulePersist();
    return grant;
  }

  /**
   * Bulk connect. Deliberately refuses connectors that require their own
   * permission and reports them so the UI can prompt separately.
   */
  grantAll(connectors: readonly Connector[]): { granted: SourceId[]; skipped: SourceId[] } {
    const granted: SourceId[] = [];
    const skipped: SourceId[] = [];
    for (const connector of connectors) {
      if (connector.requiresExplicitPermission) {
        skipped.push(connector.id);
        continue;
      }
      this.grant(connector);
      const existing = this.grants.get(connector.id);
      if (existing) existing.explicit = false;
      granted.push(connector.id);
    }
    if (granted.length) this.schedulePersist();
    return { granted, skipped };
  }

  revoke(source: SourceId): RevocationOutcome {
    const grant = this.grants.get(source);
    const revokedAt = new Date(this.now()).toISOString();
    if (grant) {
      grant.granted = false;
      grant.explicit = false;
      grant.scopes = [];
      grant.revokedAt = revokedAt;
      grant.allowAiProcessing = false;
    } else {
      this.grants.set(source, {
        source,
        granted: false,
        explicit: false,
        scopes: [],
        grantedAt: null,
        revokedAt,
        allowAiProcessing: false,
        includeInExport: false,
      });
    }
    this.schedulePersist();
    return { source, revokedAt, dataDeletionRequired: true };
  }

  /** Sources whose events may be sent to a language model. */
  aiEligibleSources(): SourceId[] {
    return this.list()
      .filter((g) => g.granted && g.allowAiProcessing)
      .map((g) => g.source);
  }

  exportableSources(): SourceId[] {
    return this.list()
      .filter((g) => g.granted && g.includeInExport)
      .map((g) => g.source);
  }

  toSnapshot(): ConsentSnapshot {
    return { grants: this.list(), version: 1 };
  }

  static fromSnapshot(snapshot: ConsentSnapshot, now: () => number = Date.now): ConsentRegistry {
    const registry = new ConsentRegistry(now);
    for (const grant of snapshot.grants) registry.grants.set(grant.source, { ...grant });
    return registry;
  }
}

/** In-memory adapter — the process-lifetime stand-in used by tests and the demo. */
export function createMemoryConsentAdapter(): ConsentAdapter {
  let snapshot: ConsentSnapshot | null = null;
  return {
    async load(): Promise<ConsentSnapshot | null> {
      return snapshot ? { version: 1, grants: snapshot.grants.map((grant) => ({ ...grant })) } : null;
    },
    async save(next: ConsentSnapshot): Promise<void> {
      snapshot = { version: 1, grants: next.grants.map((grant) => ({ ...grant })) };
    },
  };
}
