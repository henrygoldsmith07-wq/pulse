/**
 * Event-type grammar regression pack (fix D4).
 *
 * Pins the widened TYPE_RE against two directions at once:
 *
 *  1. Every event type any connector, generator or catalogue entry actually
 *     emits round-trips through `normaliseEvent` without throwing. Before the
 *     fix the underscore-bearing forms (`forq.plan_day`, `chrono.*`,
 *     `calendar.day_shape`) were rejected at ingest and sync silently counted
 *     them as rejected records.
 *  2. Hostile shapes — uppercase, whitespace, leading/trailing/doubled
 *     separators, empty strings, over-long values, emoji — still fail, both
 *     as validation issues and as thrown errors from `normaliseEvent`.
 *
 * All timestamps are pinned; nothing here reads the wall clock.
 */

import { describe, expect, it } from "vitest";
import { MAX_TYPE_LENGTH, validateEvent, type PulseEvent } from "../src/events/schema.js";
import { normaliseEvent, type NormaliseContext, type RawEventInput } from "../src/events/normalise.js";
import { DEFAULT_METRICS } from "../src/metrics/catalogue.js";

const FIXED_NOW = Date.parse("2025-08-01T00:00:00Z");

const ctx: NormaliseContext = {
  connectorId: "schema-types-test",
  connectorVersion: "0.0.1",
  syncId: "sync-schema-types",
  ingestMode: "live",
  timezone: "UTC",
  now: () => FIXED_NOW,
};

/**
 * The complete emitted-type inventory: connector × every literal it can emit,
 * collected from `type:` sites across src/connectors plus the dynamic
 * `${vendor}.score` forms and tabular's user-named import types.
 */
const EMITTED_TYPES: Array<{ emitter: string; type: string }> = [
  { emitter: "revise", type: "revise.review" },
  { emitter: "revise", type: "revise.attempt" },
  { emitter: "revise", type: "revise.session" },
  { emitter: "arise", type: "arise.workout" },
  { emitter: "arise", type: "arise.readiness" },
  { emitter: "le-studio-french", type: "french.speaking" },
  { emitter: "le-studio-french", type: "french.review" },
  { emitter: "forq", type: "forq.meal" },
  { emitter: "forq", type: "forq.plan_day" },
  { emitter: "chrono", type: "chrono.calendar_event" },
  { emitter: "chrono", type: "chrono.day_shape" },
  { emitter: "google/outlook-calendar", type: "calendar.event" },
  { emitter: "google/outlook-calendar", type: "calendar.day_shape" },
  { emitter: "habit", type: "habit.checkin" },
  { emitter: "reflect", type: "reflect.entry" },
  { emitter: "rapport", type: "rapport.drill" },
  { emitter: "rapport", type: "rapport.challenge" },
  { emitter: "wearable", type: "wearable.daily" },
  { emitter: "wearables/health", type: "health.sleep" },
  { emitter: "wearables/health", type: "health.workout" },
  { emitter: "wearables/health", type: "health.body" },
  { emitter: "wearables/health", type: "health.vitals" },
  { emitter: "wearables/health", type: "health.activity" },
  { emitter: "garmin", type: "garmin.score" },
  { emitter: "fitbit", type: "fitbit.score" },
  { emitter: "whoop", type: "whoop.score" },
  { emitter: "oura", type: "oura.score" },
  // User-named file imports: hyphenated suffixes are part of the emitted
  // family because IMPORT_TYPE_RE (tabular.ts) admits them.
  { emitter: "file-import", type: "import.sleep-diary" },
];

function rawInput(type: string): RawEventInput {
  return {
    source: "revise",
    sourceEventId: `sev-${type}`,
    type,
    category: "study",
    occurredAt: "2025-06-10T15:00:00Z",
    metrics: { accuracy: 0.5 },
  };
}

function validEventOfType(type: string): PulseEvent {
  return normaliseEvent(rawInput(type), ctx);
}

describe("every emitted connector type survives ingest (D4)", () => {
  it("round-trips the full inventory through normaliseEvent without throwing", () => {
    expect(EMITTED_TYPES.length).toBeGreaterThanOrEqual(28);
    for (const { emitter, type } of EMITTED_TYPES) {
      const event = normaliseEvent(rawInput(type), ctx);
      expect(event.type, `${emitter} emits ${type}`).toBe(type);
      expect(validateEvent(event).valid, `${type} validates`).toBe(true);
    }
  });

  it("accepts the previously-rejected underscore family specifically", () => {
    for (const type of ["forq.plan_day", "chrono.calendar_event", "chrono.day_shape", "calendar.day_shape"]) {
      expect(() => normaliseEvent(rawInput(type), ctx), type).not.toThrow();
    }
  });

  it("accepts every event type the metric catalogue declares", () => {
    const declared = new Set(DEFAULT_METRICS.flatMap((metric) => metric.eventTypes));
    const accepted = new Set(EMITTED_TYPES.map((entry) => entry.type));
    expect(declared.size).toBeGreaterThanOrEqual(20);
    for (const type of declared) {
      expect(accepted.has(type), `${type} is declared by the catalogue but missing from the accepted inventory`).toBe(true);
      expect(() => normaliseEvent(rawInput(type), ctx), type).not.toThrow();
    }
  });
});

describe("hostile event types are rejected", () => {
  const HOSTILE: Array<{ label: string; type: string }> = [
    { label: "empty string", type: "" },
    { label: "bare word without namespace dot", type: "attempt" },
    { label: "all uppercase", type: "FORQ.PLAN_DAY" },
    { label: "mixed case", type: "Forq.Plan_Day" },
    { label: "space inside", type: "forq.plan day" },
    { label: "leading space", type: " forq.plan_day" },
    { label: "trailing space", type: "forq.plan_day " },
    { label: "leading dot separator", type: ".forq.meal" },
    { label: "leading underscore", type: "_forq.meal" },
    { label: "trailing dot separator", type: "forq.meal." },
    { label: "trailing underscore", type: "forq.meal_" },
    { label: "doubled dot", type: "forq..meal" },
    { label: "separator followed by separator", type: "forq._plan" },
    { label: "doubled underscore", type: "forq.plan__day" },
    { label: "leading hyphen", type: "-revise.review" },
    { label: "emoji suffix", type: "fuzz.reading.\u{1F3CB}" },
    { label: "digit-leading segment", type: "fuzz.2reading" },
    { label: "over-long value", type: `revise.${"r".repeat(MAX_TYPE_LENGTH)}` },
  ];

  it.each(HOSTILE)("flags $label through both validators", ({ type }) => {
    const event = { ...validEventOfType("revise.review"), type };
    const result = validateEvent(event);
    expect(result.valid, JSON.stringify(type)).toBe(false);
    expect(result.issues.some((issue) => issue.path === "type"), JSON.stringify(type)).toBe(true);
    expect(() => normaliseEvent(rawInput(type), ctx), JSON.stringify(type)).toThrow(/Invalid Pulse event/);
  });

  it("enforces the length cap exactly at MAX_TYPE_LENGTH", () => {
    expect(MAX_TYPE_LENGTH).toBe(64);
    const atCap = `revise.${"r".repeat(MAX_TYPE_LENGTH - "revise.".length)}`;
    expect(atCap.length).toBe(MAX_TYPE_LENGTH);
    expect(validateEvent({ ...validEventOfType("revise.review"), type: atCap }).valid).toBe(true);

    const overCap = `${atCap}r`;
    expect(overCap.length).toBe(MAX_TYPE_LENGTH + 1);
    expect(validateEvent({ ...validEventOfType("revise.review"), type: overCap }).valid).toBe(false);
  });
});
