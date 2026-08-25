/**
 * Pulse Event Protocol — V1.
 *
 * The wire contract sibling apps publish so Pulse can ingest their data
 * WITHOUT bespoke connectors. An app writes one export envelope (to its own
 * storage, an endpoint, or a file); Pulse validates it and ingests.
 *
 *   ┌─────────┐  exports PulseEventExportV1   ┌───────┐
 *   │  Forq   │ ────────────────────────────▶ │ Pulse │
 *   └─────────┘ ◀── schema + fixtures (CI)  └───────┘
 *
 * Cross-repo contract, two gates:
 *   • Sibling CI: validate your export against
 *     schema/pulse-event-v1.schema.json and the fixtures in
 *     fixtures/pulse-event-v1/ before merging.
 *   • Pulse CI: ingest every published fixture through the real pipeline
 *     (tests/protocol-contract.test.ts) so a six-month-old export still
 *     loads against today's engine.
 *
 * Design rules:
 *  - V1 is a PROJECTION of what Pulse ingests, not a mirror of its internal
 *    event: no dedupe keys, ids or local-date derivations. Those are
 *    ingest-time concerns and stay internal by design.
 *  - Validation mirrors src/events/schema.ts exactly (type grammar,
 *    categories, sensitivity, length caps). A meta-test pins schema file and
 *    validator together so they cannot drift apart.
 *  - `id` must be stable within the source: re-exporting the same fact with
 *    the same id is how "sync twice, store once" survives across apps.
 */

import type { RawEventInput } from "../events/normalise.js";
import { EVENT_CATEGORIES, MAX_TYPE_LENGTH } from "../events/schema.js";
import type { AttributeValue, EventCategory, Sensitivity } from "../events/schema.js";

export const EVENT_PROTOCOL = "pulse.event" as const;
export const EXPORT_PROTOCOL = "pulse.export" as const;
export const EVENT_PROTOCOL_VERSION = 1 as const;
export const EXPORT_VERSION = 1 as const;

export type ProtocolSensitivity = Sensitivity;

/** One fact, published by a sibling app. */
export interface PulseEventV1 {
  protocol: typeof EVENT_PROTOCOL;
  schemaVersion: typeof EVENT_PROTOCOL_VERSION;
  /** Publishing app's source id, e.g. "forq". Must match the envelope's app for first-party exports. */
  source: string;
  /** Publishing build's semver — provenance travels with every record. */
  sourceVersion: string;
  /** Stable within the source; re-exports reuse it. */
  id: string;
  /** Namespaced type, e.g. "forq.meal". Grammar mirrors internal TYPE_RE. */
  eventType: string;
  category: EventCategory;
  /** UTC instant. */
  occurredAt: string;
  timezone?: string;
  durationMs?: number;
  subject?: string;
  metrics?: Record<string, number>;
  attributes?: Record<string, AttributeValue>;
  notes?: string;
  sensitivity?: Sensitivity;
}

export interface PulseEventExportV1 {
  protocol: typeof EXPORT_PROTOCOL;
  exportVersion: typeof EXPORT_VERSION;
  app: string;
  appVersion: string;
  generatedAt: string;
  events: PulseEventV1[];
}

// --- validation ---------------------------------------------------------------

const TYPE_RE = /^[a-z][a-z0-9]*\.[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const IMPORT_TYPE_RE = /^import\.[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?:[._][a-z0-9]+)*$/;
const MAX_SOURCE_LENGTH = 64;

export function validatePulseEventV1(record: unknown): string[] {
  const issues: string[] = [];
  const r = record as Partial<PulseEventV1> | null;
  if (typeof r !== "object" || r === null) return ["event must be an object"];
  if (r.protocol !== EVENT_PROTOCOL) issues.push(`protocol must be "${EVENT_PROTOCOL}"`);
  if (r.schemaVersion !== EVENT_PROTOCOL_VERSION) issues.push(`schemaVersion must be ${EVENT_PROTOCOL_VERSION}`);
  if (typeof r.source !== "string" || r.source.length < 2 || r.source.length > MAX_SOURCE_LENGTH) {
    issues.push("source must be a string of 2..64 characters");
  }
  if (typeof r.sourceVersion !== "string" || r.sourceVersion.length < 1 || r.sourceVersion.length > 32) {
    issues.push("sourceVersion must be a non-empty string of at most 32 characters");
  }
  if (typeof r.id !== "string" || r.id.length < 1 || r.id.length > 128) {
    issues.push("id must be a stable string of 1..128 characters");
  }
  const type = r.eventType;
  if (typeof type !== "string") {
    issues.push("eventType must be a namespaced lowercase string like \"forq.meal\"");
  } else {
    const ok = type.startsWith("import.") ? IMPORT_TYPE_RE.test(type) : TYPE_RE.test(type);
    if (!ok) issues.push(`eventType "${type}" does not match the protocol grammar (e.g. "forq.meal")`);
    else if (type.length > MAX_TYPE_LENGTH) issues.push(`eventType may be at most ${MAX_TYPE_LENGTH} characters`);
  }
  if (!EVENT_CATEGORIES.includes(r.category as EventCategory)) {
    issues.push(`category must be one of ${EVENT_CATEGORIES.join(", ")}`);
  }
  if (typeof r.occurredAt !== "string" || Number.isNaN(Date.parse(r.occurredAt))) {
    issues.push("occurredAt must be an ISO-8601 instant");
  }
  if (r.timezone !== undefined && (typeof r.timezone !== "string" || r.timezone.length === 0 || r.timezone.length > 64)) {
    issues.push("timezone must be a non-empty string of at most 64 characters");
  }
  if (r.durationMs !== undefined && (typeof r.durationMs !== "number" || !Number.isFinite(r.durationMs) || r.durationMs < 0)) {
    issues.push("durationMs must be a finite number >= 0");
  }
  if (r.subject !== undefined && (typeof r.subject !== "string" || r.subject.length > 128)) {
    issues.push("subject must be a string of at most 128 characters");
  }
  if (r.metrics !== undefined) {
    if (typeof r.metrics !== "object" || r.metrics === null) issues.push("metrics must be an object");
    else {
      for (const [key, value] of Object.entries(r.metrics)) {
        if (typeof value !== "number" || !Number.isFinite(value)) issues.push(`metric "${key}" must be a finite number`);
      }
    }
  }
  if (r.attributes !== undefined) {
    if (typeof r.attributes !== "object" || r.attributes === null) issues.push("attributes must be an object");
    else {
      for (const [key, value] of Object.entries(r.attributes)) {
        if (key.length > 64) issues.push(`attribute key "${key}" exceeds 64 characters`);
        const t = typeof value;
        if (t !== "string" && t !== "number" && t !== "boolean") issues.push(`attribute "${key}" must be a string, number or boolean`);
        else if (t === "string" && (value as string).length > 256) issues.push(`attribute "${key}" exceeds 256 characters`);
      }
    }
  }
  if (r.notes !== undefined && (typeof r.notes !== "string" || r.notes.length > 2000)) {
    issues.push("notes must be a string of at most 2000 characters");
  }
  if (r.sensitivity !== undefined && r.sensitivity !== "normal" && r.sensitivity !== "sensitive") {
    issues.push('sensitivity must be "normal" or "sensitive"');
  }
  return issues;
}

export function validateExport(exportValue: unknown): { issues: string[]; eventIssues: Map<number, string[]> } {
  const e = exportValue as Partial<PulseEventExportV1> | null;
  const issues: string[] = [];
  const eventIssues = new Map<number, string[]>();
  if (typeof e !== "object" || e === null) return { issues: ["export must be an object"], eventIssues };
  if (e.protocol !== EXPORT_PROTOCOL) issues.push(`protocol must be "${EXPORT_PROTOCOL}"`);
  if (e.exportVersion !== EXPORT_VERSION) issues.push(`exportVersion must be ${EXPORT_VERSION}`);
  if (typeof e.app !== "string" || e.app.length < 2) issues.push("app must be a string of at least 2 characters");
  if (typeof e.appVersion !== "string" || e.appVersion.length === 0) issues.push("appVersion must be a non-empty string");
  if (typeof e.generatedAt !== "string" || Number.isNaN(Date.parse(e.generatedAt))) issues.push("generatedAt must be an ISO instant");
  if (!Array.isArray(e.events)) {
    issues.push("events must be an array");
  } else {
    e.events.forEach((record, index) => {
      const found = validatePulseEventV1(record);
      if (found.length) eventIssues.set(index, found);
    });
  }
  return { issues, eventIssues };
}

// --- builders (for sibling apps and fixtures) -----------------------------------

export function buildPulseEventV1(input: Omit<PulseEventV1, "protocol" | "schemaVersion">): PulseEventV1 {
  return { protocol: EVENT_PROTOCOL, schemaVersion: EVENT_PROTOCOL_VERSION, ...input };
}

export function buildExport(
  app: string,
  appVersion: string,
  events: Array<Omit<PulseEventV1, "protocol" | "schemaVersion">>,
  options: { generatedAt?: string } = {},
): PulseEventExportV1 {
  return {
    protocol: EXPORT_PROTOCOL,
    exportVersion: EXPORT_VERSION,
    app,
    appVersion,
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    events: events.map(buildPulseEventV1),
  };
}

// --- ingestion bridge -----------------------------------------------------------

/**
 * Projects a protocol record onto Pulse's internal input shape. Ingest-time
 * derivations (dedupe key, local date, id hash) remain internal by design —
 * the protocol carries identity (`source` + `id`), not implementation.
 */
export function toRawEventInput(record: PulseEventV1): RawEventInput {
  return {
    source: record.source,
    sourceEventId: record.id,
    type: record.eventType,
    category: record.category,
    occurredAt: record.occurredAt,
    ...(record.timezone !== undefined ? { timezone: record.timezone } : {}),
    ...(record.durationMs !== undefined ? { durationMs: record.durationMs } : {}),
    ...(record.subject !== undefined ? { subject: record.subject } : {}),
    metrics: record.metrics ?? {},
    ...(record.attributes !== undefined ? { attributes: record.attributes } : {}),
    ...(record.notes !== undefined ? { notes: record.notes } : {}),
    ...(record.sensitivity !== undefined ? { sensitivity: record.sensitivity as Sensitivity } : {}),
  };
}
