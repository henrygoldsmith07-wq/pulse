/**
 * Generic connector for any sibling app publishing the shared
 * Pulse Event Protocol (V1).
 *
 * One factory replaces every bespoke same-origin mapper as apps migrate:
 * the app writes its export envelope to a storage key of its choosing, this
 * connector validates each record and feeds the standard ingest pipeline.
 * Records that fail validation are REJECTED WITH REASONS at the ingest
 * boundary — a malformed app update degrades loudly here instead of
 * silently breaking analysis six months later.
 *
 * Cross-repo contract gates:
 *   • App CI validates its export against schema/pulse-event-v1.schema.json.
 *   • Pulse CI ingests fixtures/pulse-event-v1/*.json end to end.
 */

import type { Connector, SourceReader } from "./types.js";
import { defineReaderConnector } from "./sdk.js";
import {
  validatePulseEventV1,
  toRawEventInput,
  EVENT_PROTOCOL,
  EXPORT_PROTOCOL,
  EXPORT_VERSION,
  type PulseEventV1,
} from "../protocol/v1.js";
import type { RawEventInput } from "../events/normalise.js";

export interface ProtocolStorageLike {
  getItem(key: string): string | null;
}

export interface ProtocolConnectorOptions {
  /** The sibling app's source id — must match what its events declare. */
  app: string;
  /** Storage key holding the JSON export envelope. */
  storageKey: string;
  /** Injectable storage (defaults to window.localStorage). */
  storage?: ProtocolStorageLike;
  cadence?: "daily" | "weekly" | "irregular";
  description?: string;
}

interface EnvelopeRecord {
  protocol?: string;
  exportVersion?: number;
  app?: string;
  events?: unknown[];
}

/** Reads the export envelope and hands each record to the ingest path. */
function createProtocolReader(storage: ProtocolStorageLike, storageKey: string, expectedApp: string): SourceReader<unknown> {
  return {
    async read() {
      const raw = storage.getItem(storageKey);
      if (!raw) return { records: [], hasMore: false };
      let envelope: EnvelopeRecord;
      try {
        envelope = JSON.parse(raw) as EnvelopeRecord;
      } catch {
        // Corrupt envelope: surface as a single poisoned row so health shows it.
        return { records: [{ __poisoned: `Protocol export at "${storageKey}" is not valid JSON` }], hasMore: false };
      }
      if (envelope.protocol !== EXPORT_PROTOCOL || envelope.exportVersion !== EXPORT_VERSION) {
        return { records: [], hasMore: false };
      }
      if (envelope.app !== expectedApp) {
        return {
          records: [{ __poisoned: `Protocol export app "${String(envelope.app)}" does not match connector app "${expectedApp}"` }],
          hasMore: false,
        };
      }
      return { records: Array.isArray(envelope.events) ? envelope.events : [], hasMore: false };
    },
  };
}

/**
 * Builds a connector over a protocol export. Every record is validated at
 * map time; invalid ones become ingest rejections carrying their issues.
 */
export function createProtocolSourceConnector(options: ProtocolConnectorOptions): Connector {
  const storage = options.storage ?? globalThis.localStorage;
  return defineReaderConnector<unknown>({
    id: options.app,
    name: options.app,
    version: "1.0.0",
    category: "wellbeing",
    description: options.description ?? `Pulse Event Protocol export from ${options.app}.`,
    ...(options.cadence !== undefined ? { cadence: options.cadence } : {}),
    scopes: [
      {
        id: "pulse-export",
        description: "Reads this app's published Pulse Event Protocol export.",
        readsContent: false,
      },
    ],
    emits: [],
    reader: createProtocolReader(storage ?? { getItem: () => null }, options.storageKey, options.app),
    map: (record: unknown): RawEventInput[] => {
      // Poison marker from a corrupt envelope becomes one explicit rejection.
      if (typeof record === "object" && record !== null && "__poisoned" in record) {
        const reason = (record as { __poisoned: unknown }).__poisoned;
        throw new Error(typeof reason === "string" ? reason : `Protocol export at "${options.storageKey}" is not valid JSON`);
      }
      const issues = validatePulseEventV1(record);
      if (issues.length > 0) throw new Error(`Protocol validation failed: ${issues.join("; ")}`);
      const v1 = record as PulseEventV1;
      if (v1.source !== options.app) {
        throw new Error(`Protocol record source "${v1.source}" does not match connector app "${options.app}"`);
      }
      void EVENT_PROTOCOL;
      return [toRawEventInput(v1)];
    },
    timestampOf: (record: unknown): string => {
      const occurredAt = (record as Partial<PulseEventV1>).occurredAt;
      return typeof occurredAt === "string" ? occurredAt : new Date().toISOString();
    },
  });
}
