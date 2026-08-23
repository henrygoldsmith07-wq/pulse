/**
 * Selective-deletion predicate tests.
 *
 * Pins the exact-match semantics across all five selection dimensions, the
 * inclusive date window, composition modes and their zero-filter
 * identities, the confirmation-UI summary, and — the property that makes a
 * deletion preview trustworthy — that nothing here ever mutates its input,
 * even when that input is deep-frozen.
 *
 * Fixtures are built through normaliseEvent with a pinned clock so the
 * events carry realistic provenance, local dates and underscored types.
 */

import { describe, expect, it } from "vitest";
import { normaliseEvent, type NormaliseContext } from "../src/events/normalise.js";
import type { EventCategory, PulseEvent } from "../src/events/schema.js";
import {
  composeSelect,
  selectEvents,
  summariseSelection,
  type SelectionFilter,
} from "../src/events/select.js";

const ctx: NormaliseContext = {
  connectorId: "select-test",
  connectorVersion: "0.0.1",
  syncId: "sync-select",
  ingestMode: "live",
  timezone: "UTC",
  now: () => Date.parse("2025-08-01T00:00:00Z"),
};

interface FixtureSpec {
  source: string;
  type: string;
  category: string;
  day: string;
  hour?: number;
  metrics?: Record<string, number>;
}

const FIXTURE_SPECS: FixtureSpec[] = [
  { source: "revise", type: "revise.review", category: "study", day: "2025-06-01", metrics: { accuracy: 0.8 } },
  { source: "revise", type: "revise.attempt", category: "study", day: "2025-06-05", metrics: { accuracy: 0.6, response_ms: 4200 } },
  { source: "arise", type: "arise.workout", category: "exercise", day: "2025-06-05", hour: 8, metrics: { total_volume_kg: 5200 } },
  { source: "reflect", type: "reflect.entry", category: "reflection", day: "2025-06-10", hour: 21, metrics: { mood: 7 } },
  { source: "chrono", type: "chrono.day_shape", category: "schedule", day: "2025-06-12", metrics: { scheduled_minutes: 240 } },
];

function buildFixtures(): PulseEvent[] {
  return FIXTURE_SPECS.map((spec, index) =>
    normaliseEvent(
      {
        source: spec.source,
        sourceEventId: `sel-${index}`,
        type: spec.type,
        category: spec.category as EventCategory,
        occurredAt: `${spec.day}T${String(spec.hour ?? 12).padStart(2, "0")}:00:00Z`,
        metrics: spec.metrics ?? { value: index },
      },
      ctx,
    ),
  );
}

/** Recursively freezes an object tree; any mutation attempt throws in strict mode. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    for (const key of Object.getOwnPropertyNames(value as object)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
    Object.freeze(value);
  }
  return value;
}

describe("single-dimension exact-match selection", () => {
  it("filters by source exactly; unknown sources match nothing", () => {
    const events = buildFixtures();
    const revise = selectEvents(events, { sources: ["revise"] });
    expect(revise.matching).toHaveLength(2);
    expect(revise.matching.every((event) => event.source === "revise")).toBe(true);

    const typo = selectEvents(events, { sources: ["revsie"] });
    expect(typo.matching).toEqual([]); // fail-closed silence: no throw, no fuzzy rescue
    expect(typo.kept).toHaveLength(events.length);
  });

  it("filters by category exactly; unknown categories match nothing", () => {
    const events = buildFixtures();
    expect(selectEvents(events, { categories: ["study"] }).matching).toHaveLength(2);
    expect(selectEvents(events, { categories: ["exercises"] }).matching).toEqual([]);
  });

  it("filters by type exactly, underscored forms included", () => {
    const events = buildFixtures();
    const shaped = selectEvents(events, { types: ["chrono.day_shape", "reflect.entry"] });
    expect(shaped.matching.map((event) => event.type)).toEqual(["reflect.entry", "chrono.day_shape"]);
    // Exactness: no substring or prefix matching.
    expect(selectEvents(events, { types: ["chrono.day"] }).matching).toEqual([]);
  });

  it("matches metric keys exactly with any-of semantics inside the dimension", () => {
    const events = buildFixtures();
    const carrying = selectEvents(events, { metricKeys: ["accuracy", "mood"] });
    expect(carrying.matching).toHaveLength(3);
    // A substring of a real key is NOT a match.
    expect(selectEvents(events, { metricKeys: ["accura"] }).matching).toEqual([]);
  });

  it("treats the date window as inclusive on BOTH ends", () => {
    const events = buildFixtures();
    const week = selectEvents(events, { dateFrom: "2025-06-01T00:00:00Z", dateTo: "2025-06-05T23:59:59Z" });
    expect(week.matching.map((event) => event.occurredAt.slice(0, 10))).toEqual(["2025-06-01", "2025-06-05", "2025-06-05"]);
    // Boundary instants themselves are inside the window.
    expect(selectEvents(events, { dateFrom: "2025-06-05T08:00:00Z", dateTo: "2025-06-05T08:00:00Z" }).matching).toHaveLength(1);
  });

  it("ANDs dimensions within one filter and keeps the complement in order", () => {
    const events = buildFixtures();
    const both: SelectionFilter = { sources: ["revise"], metricKeys: ["response_ms"] };
    const result = selectEvents(events, both);
    expect(result.matching.map((event) => event.type)).toEqual(["revise.attempt"]);

    // The complement is everything else, in input order.
    expect(result.kept).toHaveLength(4);
    expect(result.kept.some((event) => event.type === "revise.attempt")).toBe(false);
  });

  it("accepts a bare predicate as the selection", () => {
    const events = buildFixtures();
    const reflections = selectEvents(events, (event: PulseEvent): boolean => event.source === "reflect");
    expect(reflections.matching.map((event) => event.id)).toEqual([events[3]!.id]);
  });
});

describe("composition", () => {
  it("intersects under mode 'all'", async () => {
    const events = buildFixtures();
    const studies = selectEvents(events, { categories: ["study"] }).matching;
    const june = selectEvents(studies, { dateTo: "2025-06-04T23:59:59Z" }).matching;

    const composed = selectEvents(
      events,
      composeSelect({ categories: ["study"] }, { dateTo: "2025-06-04T23:59:59Z" }, "all"),
    );
    expect(composed.matching.map((event) => event.id)).toEqual(june.map((event) => event.id));
    expect(composed.matching).toHaveLength(1);
  });

  it("unions under mode 'any' while each filter stays conjunctive inside", () => {
    const events = buildFixtures();
    const composed = selectEvents(
      events,
      composeSelect({ sources: ["reflect"] }, { types: ["arise.workout"] }, "any"),
    );
    expect(composed.matching.map((event) => event.type).sort()).toEqual(["arise.workout", "reflect.entry"]);
  });

  it("documents precedence: within-filter AND binds tighter than cross-filter OR", () => {
    const events = buildFixtures();
    // A: study AND accuracy-carried → only the review (attempt also carries accuracy… both do).
    // Construct a case where OR-of-single-dims would differ from OR-of-conjunctive-filters:
    const composed = selectEvents(
      events,
      composeSelect({ sources: ["revise"], types: ["revise.review"] }, { sources: ["chrono"] }, "any"),
    );
    expect(composed.matching.map((event) => event.type).sort()).toEqual(["chrono.day_shape", "revise.review"]);
    // If within-filter dimensions were ORed, revise.attempt would leak in.
    expect(composed.matching.some((event) => event.type === "revise.attempt")).toBe(false);
  });

  it("applies set-algebra identities to zero filters — 'any' fails closed", () => {
    const events = buildFixtures();
    expect(selectEvents(events, composeSelect("all")).matching).toHaveLength(events.length);
    expect(selectEvents(events, composeSelect("any")).matching).toEqual([]);
  });

  it("rejects an unknown mode instead of guessing", () => {
    expect(() => composeSelect({}, "some" as never)).toThrow(/mode must be/);
  });
});

describe("selection summary", () => {
  it("counts by source and category and reports the true date range", () => {
    const events = buildFixtures();
    const { matching } = selectEvents(events, { sources: ["revise", "reflect"] });
    const summary = summariseSelection(matching);

    expect(summary.count).toBe(3);
    expect(summary.bySource).toEqual({ revise: 2, reflect: 1 });
    expect(summary.byCategory).toEqual({ study: 2, reflection: 1 });
    expect(summary.dateRange.from).toBe("2025-06-01T12:00:00.000Z");
    expect(summary.dateRange.to).toBe("2025-06-10T21:00:00.000Z");
  });

  it("summarises an empty selection honestly", () => {
    const events = buildFixtures();
    const summary = summariseSelection(selectEvents(events, { sources: ["nowhere"] }).matching);
    expect(summary).toEqual({ count: 0, bySource: {}, byCategory: {}, dateRange: { from: null, to: null } });
  });
});

describe("zero-mutation guarantee", () => {
  it("works against a deep-frozen input array without throwing and leaves it byte-identical", () => {
    const events = deepFreeze(buildFixtures());
    const before = JSON.stringify(events);

    const result = selectEvents(events, {
      sources: ["revise"],
      dateFrom: "2025-06-03T00:00:00Z",
      metricKeys: ["accuracy"],
      types: ["revise.attempt"],
      categories: ["study"],
    });
    const summary = summariseSelection(result.matching);
    const composed = selectEvents(events, composeSelect({ sources: ["chrono"] }, { categories: ["schedule"] }, "all"));

    expect(result.matching).toHaveLength(1);
    expect(summary.count).toBe(1);
    expect(composed.matching).toHaveLength(1);
    expect(JSON.stringify(events)).toBe(before); // frozen tree untouched
  });
});
