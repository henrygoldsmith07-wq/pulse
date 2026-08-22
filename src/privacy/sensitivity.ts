/**
 * Per-field sensitivity classification.
 *
 * Exports and AI prompts need a single answer to "may this field leave the
 * device at this strictness?" — answered per *field*, not per source,
 * because one reflective source can carry both a mood score (a number, fine)
 * and a mood narrative (free text, never fine).
 *
 * The model is an ordered tier ladder:
 *
 *   public < internal < sensitive < special
 *
 *   - `public`    — aggregate/derived summaries; safe anywhere.
 *   - `internal`  — metrics, timestamps, timezones, device facts; fine for
 *                   analytics, coarse for sharing.
 *   - `sensitive` — contact identifiers, raw location; stays on device by
 *                   default.
 *   - `special`   — free text: journal entries and mood narratives; the
 *                   category users would be most harmed by leaking.
 *
 * Two rules are enforced structurally rather than by convention:
 *
 *  1. Fail-closed defaults: a field the table does not recognise classifies
 *     as `sensitive`, so an unnoticed connector field errs toward protection
 *     rather than exposure.
 *  2. Overrides only ever *raise* certainty about intent — callers pass them
 *     explicitly per field (or per `source.field`), and they replace the
 *     default outright so a connector cannot quietly re-classify itself.
 */

export const SENSITIVITY_TIERS = ["public", "internal", "sensitive", "special"] as const;

export type SensitivityTier = (typeof SENSITIVITY_TIERS)[number];

/** Rank of each tier on the ladder above; higher means more protective. */
export function tierRank(tier: SensitivityTier): number {
  return SENSITIVITY_TIERS.indexOf(tier);
}

/**
 * Sources whose whole point is free text. Fields that look like prose from
 * these sources are `special`; the same field names from a numeric source
 * stay on the default ladder.
 */
const PROSE_SOURCES: ReadonlySet<string> = new Set(["reflect", "rapport", "forq"]);

/** Field names that carry free text when they come from a prose source. */
const PROSE_FIELD_RE = /(notes?$|entry$|journal|narrative|diary|^text$|^content$|^body$)/i;

/** Mood narratives are special from any source — feelings written down are the canonical leak regret. */
const MOOD_PROSE_RE = /mood[_-]?(note|narrative|journal|entry|text)|feelings?/i;

/** Contact identifiers: enough to find a person off-device. */
const CONTACT_FIELD_RE = /(email|phone|account_?id|user_?id|username|handle|^contact)/i;

/** Raw location: coordinates or named places, not coarsened regions. */
const LOCATION_FIELD_RE = /(location|coordinates?|^lat$|^lon$|latitude|longitude|^gps|geo_?pos|address)/i;

/** Aggregates and derived summaries: counts over groups, safe to publish. */
const AGGREGATE_FIELD_RE = /^(aggregate[d]?|summary|derived|rollup)[._-]|(_count|_total|_summary)$|^total[A-Z]/i;

/** Structural analytics fields: numbers, instants, zones and hardware facts. */
const INTERNAL_FIELD_RE = (
  /(^type$|metric|^count$|timestamp|occurred_?at|^at$|created_?at|updated_?at|timezone|^tz$|^utc|device|model|^os$|os_version|app_version|duration|minutes|seconds|^date$|day_of_week|local_date|local_minutes|hour|score|value|accuracy|mood$|stress$|energy$|sleep|steps|calories|heart_rate|hrv|weight)/i
);

/** Per-field classification overrides. Keyed by `"source.field"` for precision, or bare `"field"` to apply everywhere. */
export type SensitivityOverrides = Readonly<Record<string, SensitivityTier>>;

/**
 * Classifies one `(source, field)` pair against the documented default
 * table, with caller overrides taking precedence. Evaluation order is the
 * privacy order: prose first, identifiers/location next, then aggregates,
 * then structural analytics, with unknown names falling through to
 * `sensitive`.
 */
export function classifyField(source: string, field: string, overrides?: SensitivityOverrides): SensitivityTier {
  if (overrides) {
    const precise = overrides[`${source}.${field}`];
    if (precise) return precise;
    const bare = overrides[field];
    if (bare) return bare;
  }
  if ((PROSE_FIELD_RE.test(field) && PROSE_SOURCES.has(source)) || MOOD_PROSE_RE.test(field)) {
    return "special";
  }
  if (CONTACT_FIELD_RE.test(field) || LOCATION_FIELD_RE.test(field)) {
    return "sensitive";
  }
  if (AGGREGATE_FIELD_RE.test(field)) {
    return "public";
  }
  if (INTERNAL_FIELD_RE.test(field)) {
    return "internal";
  }
  return "sensitive";
}

export interface SensitivityCeilingOptions {
  /**
   * The most sensitive tier allowed through. Fields ranking ABOVE the
   * ceiling are omitted from the returned copy. There is no default: every
   * call must state how much it is willing to carry.
   */
  ceiling: SensitivityTier;
  overrides?: SensitivityOverrides;
}

/**
 * Returns a shallow-redacted COPY of `record`, omitting any field whose
 * tier ranks above the ceiling.
 *
 * The input is never mutated — redaction that edits its input in place
 * leaks through every alias captured beforehand. Unknown fields classify as
 * `sensitive` (fail-closed), so an `internal`-ceiling call silently drops
 * anything the classifier does not recognise; callers who genuinely need a
 * new field past a low ceiling must name an override deliberately.
 */
export function applySensitivity(
  record: Record<string, unknown>,
  options: SensitivityCeilingOptions,
): Record<string, unknown> {
  const { ceiling, overrides } = options;
  const limit = tierRank(ceiling);
  const source = typeof record.source === "string" ? record.source : "";
  const out: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(record)) {
    if (tierRank(classifyField(source, field, overrides)) > limit) continue;
    out[field] = value;
  }
  return out;
}

export interface SensitivityReportRow {
  source: string;
  /** Count of classified scalar fields per tier, all four tiers always present. */
  counts: Record<SensitivityTier, number>;
  total: number;
}

/**
 * Summarises events as per-source × tier counts for the settings screen.
 *
 * Classification runs over each event's top-level *scalar* fields only:
 * composite payloads (`metrics`, `attributes`, `provenance`) are containers
 * whose leaves are already governed elsewhere, and infrastructure keys
 * (`id`, `dedupeKey`) are excluded explicitly since they identify records,
 * not personal content. All four tiers are zero-initialised so UI math
 * never has to guard against missing keys.
 */
export function sensitivityReport(
  events: readonly Record<string, unknown>[],
  overrides?: SensitivityOverrides,
): SensitivityReportRow[] {
  const EXCLUDED = new Set(["id", "dedupeKey", "source"]);
  const rows = new Map<string, SensitivityReportRow>();

  for (const event of events) {
    const source = typeof event.source === "string" ? event.source : "unknown";
    const row =
      rows.get(source) ??
      { source, counts: { public: 0, internal: 0, sensitive: 0, special: 0 }, total: 0 };
    for (const [field, value] of Object.entries(event)) {
      if (EXCLUDED.has(field)) continue;
      if (value !== null && typeof value === "object") continue;
      row.counts[classifyField(source, field, overrides)] += 1;
      row.total += 1;
    }
    rows.set(source, row);
  }

  return [...rows.values()].sort((a, b) => a.source.localeCompare(b.source));
}
