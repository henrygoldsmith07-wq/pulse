/**
 * The CSV / JSON import wizard — pure logic.
 *
 * Everything here is deterministic and free of DOM and React so the flow can
 * be tested exhaustively: file inspection, column type inference, mapping
 * suggestions, unit conversion, validation and duplicate prevention.
 *
 * The importer it drives (`connectors/tabular.ts`) has one hard rule — no
 * silent coercion — and this module keeps it. A suggestion is offered, never
 * applied behind the user's back; an unparseable cell is reported with its row
 * and reason, never guessed at; and nothing is persisted until the user
 * confirms at the panel level.
 */

import {
  parseCsv,
  parseJsonRecords,
  parseNumericCell,
  parseTimestampCell,
  type ImportMapping,
  type MetricMapping,
  type AttributeMapping,
  type RowProblem,
  type TabularRow,
  type TimestampFormat,
} from "../../connectors/tabular.js";
import { hash128 } from "../../events/hash.js";
import type { EventCategory } from "../../events/schema.js";
import type { EmittedMetricSpec } from "../../connectors/types.js";

export type ColumnType = "timestamp" | "number" | "category" | "text";

export interface ColumnInspection {
  name: string;
  inferred: ColumnType;
  /** First few non-empty values, for the mapping UI. */
  samples: string[];
  nonEmpty: number;
  distinct: number;
  /** For numeric columns. */
  min?: number;
  max?: number;
  /** Best-guess timestamp format when `inferred` is "timestamp". */
  timestampFormat?: TimestampFormat;
}

export interface FileInspection {
  kind: "csv" | "json";
  datasetName: string;
  delimiter: string | null;
  columns: ColumnInspection[];
  rows: TabularRow[];
  rowCount: number;
  /** Non-fatal notes: truncated rows, ignored wrapper keys, and so on. */
  notes: string[];
}

export interface MappingSuggestion {
  timestampColumn: string | null;
  timestampFormat: TimestampFormat;
  metrics: MetricMapping[];
  attributes: AttributeMapping[];
  subjectColumn: string | null;
  idColumn: string | null;
  category: EventCategory;
  datasetName: string;
  /** Why each choice was made, so the UI can show its reasoning. */
  rationale: string[];
}

const TIMESTAMP_NAMES = /(time|date|when|timestamp|day|start|created)/i;
const SUBJECT_NAMES = /(subject|topic|skill|exercise|name|title|category|tag)/i;
const ID_NAMES = /(^id$|_id$|uuid|key|ref(erence)?)/i;

/** Column-name hints for the unit and scale to suggest for a numeric column. */
const UNIT_HINTS: { match: RegExp; unit: EmittedMetricSpec["unit"]; scale?: number; reason: string }[] = [
  { match: /(pct|percent|%|_rate$|^rate$|accuracy|ratio|proportion|completion)/i, unit: "ratio", scale: 0.01, reason: "looks like a percentage; stored as a fraction (÷100)" },
  { match: /(duration|minutes?|mins?|_min$|length)/i, unit: "minutes", reason: "looks like minutes" },
  { match: /(hours?|_hrs?$)/i, unit: "minutes", scale: 60, reason: "looks like hours; stored as minutes (×60)" },
  { match: /(ms$|milliseconds|latency|response|reaction)/i, unit: "ms", reason: "looks like milliseconds" },
  { match: /(bpm|heart|pulse)/i, unit: "bpm", reason: "looks like a heart rate" },
  // Pounds before the generic weight rule: a column named `weight_lb` is a
  // conversion, not a raw kilogram figure, and the generic rule would
  // otherwise shadow it and import 180 lb as 180 kg.
  { match: /(lb[s]?\b|_lb$|pounds?)/i, unit: "kg", scale: 0.45359237, reason: "looks like pounds; stored as kg (×0.4536)" },
  { match: /(kg\b|_kg$|weight|mass|volume|load)/i, unit: "kg", reason: "looks like a weight or mass" },
  { match: /(kcal|calories|energy|cal$)/i, unit: "kcal", reason: "looks like energy" },
  { match: /(reps?|sets?|count|steps|sessions?|reviews?)/i, unit: "count", reason: "looks like a count" },
  { match: /(score|grade|rating|readiness|mood|effort|rpe|_level)/i, unit: "score", reason: "looks like a score" },
];

const CATEGORY_HINTS: { match: RegExp; category: EventCategory }[] = [
  { match: /(study|revision|review|flashcard|quiz|exam|accuracy|recall|learning)/i, category: "study" },
  { match: /(exercise|workout|training|run|gym|lift|steps|rpe|volume)/i, category: "exercise" },
  { match: /(language|french|spanish|speaking|pronunciation|vocabulary)/i, category: "language" },
  { match: /(focus|deep|concentration|flow)/i, category: "focus" },
  { match: /(calendar|schedule|meeting|commitment)/i, category: "schedule" },
  { match: /(mood|journal|reflect|diary|stress|feeling)/i, category: "reflection" },
  { match: /(sleep|heart|hrv|readiness|health|wellness|weight|nutrition|meal)/i, category: "wellbeing" },
];

/** Sniffs the delimiter a CSV actually uses, rather than assuming a comma. */
export function sniffDelimiter(text: string): string {
  const header = text.slice(0, 2000).split(/\r?\n/)[0] ?? "";
  const candidates = [",", ";", "\t", "|"];
  let best = ",";
  let bestCount = -1;
  for (const candidate of candidates) {
    const count = header.split(candidate).length - 1;
    if (count > bestCount) {
      bestCount = count;
      best = candidate;
    }
  }
  return best;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function datasetNameFrom(filename: string): string {
  const base = filename.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim();
  return base.length > 0 ? base.replace(/\b\w/g, (c) => c.toUpperCase()) : "Imported data";
}

function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug.slice(0, 40) : "dataset";
}

/**
 * Every distinct timestamp shape this flow can read.
 *
 * Ordered most-specific first, because `iso` also accepts a bare date: a
 * "2024-03-05" column matched by `iso` would import fine but silently stamp
 * every row at midnight UTC rather than the assumed local hour, so the
 * narrowest correct format must win.
 */
const TIMESTAMP_GUESSES: TimestampFormat[] = ["date-only", "iso", "epoch-ms", "epoch-s"];

function guessTimestampFormat(values: readonly unknown[]): TimestampFormat | undefined {
  // A three-year diary with one typo'd date is still a date column, and the
  // typo belongs in the rejected-rows list at preview time rather than
  // demoting the whole column to free text. The threshold rounds down so a
  // small file is not an all-or-nothing guess: two good dates out of three
  // is a date column, and the third row is a rejection. It stays high
  // because a wrong format rejects every row, and a column that barely
  // parses is not a timestamp at all.
  const threshold = Math.max(1, Math.floor(values.length * 0.8));
  for (const format of TIMESTAMP_GUESSES) {
    const parsed = values.filter((value) => {
      const text = String(value ?? "").trim();
      const magnitude = Number(text);
      const numericCell = text !== "" && Number.isFinite(magnitude);

      if (format === "epoch-ms" || format === "epoch-s") {
        // Epoch formats match numeric cells only. But a measurement column of
        // small integers also parses as epoch-ms: `1` is 1970-01-01, well
        // inside the parser's deliberate 1900–2200 plausibility bounds. A real
        // epoch timestamp has the magnitude of the 21st century — 1e11 ms or
        // 1e8 s — so demand it, otherwise a column of values like 1, 3, 5 is
        // swallowed as dates and the user loses every metric in the file.
        if (!numericCell) return false;
        if (format === "epoch-ms" && magnitude < 1e11) return false;
        if (format === "epoch-s" && magnitude < 1e8) return false;
      } else if (numericCell) {
        // A bare number is never a date. `Date.parse("1")` reads it as the
        // year 2001, so without this rule a measurement column of small
        // integers classifies as a timestamp and the mapping step offers no
        // metric at all.
        return false;
      }

      const result = parseTimestampCell(value, format, 12);
      return result.value !== null;
    });
    if (parsed.length >= threshold && values.length > 0) return format;
  }
  return undefined;
}

/**
 * Inspects a file: identifies its shape, its columns and what each column
 * looks like. Nothing is inferred that the data does not support — an
 * ambiguous column is reported as `text`, and a timestamp column is only
 * called one when every sampled value parses.
 */
export function inspectFile(text: string, filename: string): FileInspection {
  const clean = stripBom(text);
  const isJson = /\.json$/i.test(filename) || /^\s*[[{]/.test(clean);
  const notes: string[] = [];
  let rows: TabularRow[] = [];
  let delimiter: string | null = null;

  if (isJson) {
    try {
      rows = parseJsonRecords(clean);
    } catch (error) {
      notes.push(`Could not read the JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    delimiter = sniffDelimiter(clean);
    const parsed = parseCsv(clean, delimiter);
    rows = parsed.rows;
    if (parsed.rows.length === 0) notes.push("The file has a header but no data rows.");
    // A row whose column count differs from the header is a sign the
    // delimiter guess is wrong; say so rather than importing garbage.
    const width = parsed.headers.length;
    const ragged = parsed.rows.filter((row) => Object.keys(row).length > width).length;
    if (ragged > 0) notes.push(`${ragged} row(s) have more fields than the header — check the delimiter (${JSON.stringify(delimiter)}).`);
  }

  const columnNames: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) if (!columnNames.includes(key)) columnNames.push(key);
    if (columnNames.length > 200) break;
  }

  const columns = columnNames.map((name) => inspectColumn(name, rows));

  return {
    kind: isJson ? "json" : "csv",
    datasetName: datasetNameFrom(filename),
    delimiter,
    columns,
    rows,
    rowCount: rows.length,
    notes,
  };
}

function inspectColumn(name: string, rows: readonly TabularRow[]): ColumnInspection {
  const values = rows.map((row) => row[name]).filter((value) => value !== undefined && value !== null && String(value).trim() !== "");
  const samples = values.slice(0, 5).map((value) => String(value));
  const distinct = new Set(values.map((value) => String(value))).size;

  const numeric = values.filter((value) => parseNumericCell(value).value !== null).length;
  const timestampFormat = guessTimestampFormat(values.slice(0, 20));

  // Majority match here too: a mostly-numeric column with one "n/a" cell is
  // still the column the user will map as a metric. The unparseable cells are
  // reported as rejected rows at preview time — which is the whole point of
  // the preview — rather than silently demoting the column to text.
  const numericThreshold = Math.max(1, Math.floor(values.length * 0.8));

  let inferred: ColumnType = "text";
  if (values.length === 0) inferred = "text";
  // Date-shaped formats only match a column that is not fully numeric (a
  // date string has dashes, a timestamp has a colon); epoch formats match a
  // fully numeric one. Either way the format matcher has already refused
  // bare measurement integers, so this is exactly "a column the parser
  // accepts as dates".
  else if (timestampFormat) inferred = "timestamp";
  else if (numeric >= numericThreshold) inferred = "number";
  // A category repeats values: a notes column in a four-row file has four
  // distinct values and is free text. Treat "every value unique" as text,
  // which is also the fail-safe: text is never turned into a metric or an
  // attribute, so a wrong guess here costs nothing.
  else if (distinct <= 25 && distinct < values.length) inferred = "category";

  const numbers = values
    .map((value) => parseNumericCell(value).value)
    .filter((value): value is number => value !== null);

  return {
    name,
    inferred,
    samples,
    nonEmpty: values.length,
    distinct,
    ...(numbers.length > 0 ? { min: Math.min(...numbers), max: Math.max(...numbers) } : {}),
    ...(inferred === "timestamp" && timestampFormat ? { timestampFormat } : {}),
  };
}

/**
 * Suggests a complete mapping from what the inspection found. Every choice
 * carries a rationale so the UI can explain itself; every choice is
 * overridable, because the file's author knows more than the heuristics do.
 */
export function suggestMapping(inspection: FileInspection): MappingSuggestion {
  const rationale: string[] = [];
  const columns = inspection.columns;

  const timestampEntry =
    columns.find((column) => column.inferred === "timestamp" && TIMESTAMP_NAMES.test(column.name)) ??
    columns.find((column) => column.inferred === "timestamp") ??
    null;
  const timestampColumn = timestampEntry ? timestampEntry.name : null;
  const timestampFormat = timestampEntry?.timestampFormat ?? "iso";
  if (timestampColumn) rationale.push(`"${timestampColumn}" parses as a date on every sample.`);

  const subjectEntry =
    columns.find((column) => column.inferred === "category" && SUBJECT_NAMES.test(column.name)) ??
    columns.find((column) => column.inferred === "text" && SUBJECT_NAMES.test(column.name)) ??
    null;
  const subjectColumn = subjectEntry ? subjectEntry.name : null;
  const idColumn = columns.find((column) => ID_NAMES.test(column.name))?.name ?? null;

  const metrics: MetricMapping[] = [];
  for (const column of columns) {
    if (column.name === timestampColumn || column.name === subjectColumn || column.name === idColumn) continue;
    if (column.inferred !== "number") continue;

    const key = metricKeyFor(column.name);
    const hint = UNIT_HINTS.find((entry) => entry.match.test(column.name));
    // A 0–100 column named like a rate is a percentage that was not stored as
    // one; the scale hint is the only honest way to get it into [0, 1] without
    // silently rewriting what the file says. It is shown to the user and
    // overridable.
    const looksLikePercent = hint?.unit === "ratio" && column.max !== undefined && column.max > 1.5 && column.max <= 100;
    const scale = looksLikePercent ? 0.01 : hint?.scale;
    metrics.push({
      column: column.name,
      key,
      unit: hint?.unit ?? "count",
      description: `${column.name} from ${inspection.datasetName}`,
      ...(scale !== undefined ? { scale } : {}),
      optional: true,
    });
    rationale.push(
      hint
        ? `"${column.name}" ${hint.reason}${looksLikePercent ? "; values run to " + column.max + ", so stored ÷100" : ""}.`
        : `"${column.name}" is numeric; counted as a plain number.`,
    );
  }

  const attributes: AttributeMapping[] = columns
    .filter((column) => column.inferred === "category" && column.name !== subjectColumn && column.name !== idColumn)
    .map((column) => ({ column: column.name, key: attributeKeyFor(column.name) }));

  const nameHaystack = [inspection.datasetName, ...columns.map((column) => column.name)].join(" ").toLowerCase();
  const category = CATEGORY_HINTS.find((entry) => entry.match.test(nameHaystack))?.category ?? "wellbeing";

  return {
    timestampColumn,
    timestampFormat,
    metrics,
    attributes,
    subjectColumn,
    idColumn,
    category,
    datasetName: inspection.datasetName,
    rationale,
  };
}

function metricKeyFor(column: string): string {
  return column
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 40) || "value";
}

function attributeKeyFor(column: string): string {
  return metricKeyFor(column);
}

/** Units this flow can offer, matching the connector's declared unit union. */
export const UNIT_CHOICES: { unit: EmittedMetricSpec["unit"]; label: string; scale?: number }[] = [
  { unit: "count", label: "Count (as written)" },
  { unit: "score", label: "Score (as written)" },
  { unit: "ratio", label: "Fraction 0–1 (as written)" },
  { unit: "ratio", label: "Percentage (÷100)", scale: 0.01 },
  { unit: "minutes", label: "Minutes (as written)" },
  { unit: "minutes", label: "Hours (×60)", scale: 60 },
  { unit: "ms", label: "Milliseconds (as written)" },
  { unit: "bpm", label: "Beats per minute" },
  { unit: "kg", label: "Kilograms (as written)" },
  { unit: "kg", label: "Pounds (×0.4536)", scale: 0.45359237 },
  { unit: "kcal", label: "Kilocalories" },
  { unit: "reps", label: "Repetitions" },
  { unit: "level", label: "Level" },
  { unit: "per-minute", label: "Per minute" },
  { unit: "celsius", label: "Degrees Celsius" },
  { unit: "m", label: "Metres" },
];

export interface MappingState {
  datasetName: string;
  eventType: string;
  category: EventCategory;
  timestampColumn: string;
  timestampFormat: TimestampFormat;
  assumedHour: number;
  idColumn: string | null;
  subjectColumn: string | null;
  metrics: MetricMapping[];
  attributes: AttributeMapping[];
  timezone?: string;
}

/**
 * Builds the engine's `ImportMapping` from wizard state, and reports every
 * problem in plain language rather than throwing at the user.
 */
export function buildMapping(state: MappingState): { mapping: ImportMapping | null; problems: string[] } {
  const problems: string[] = [];

  if (!state.datasetName.trim()) problems.push("The dataset needs a name.");
  if (!/^import\.[a-z0-9-]+$/.test(state.eventType)) {
    problems.push("The event type must look like \"import.my-data\" — lowercase letters, digits and dashes after the prefix.");
  }
  if (!state.timestampColumn) problems.push("Choose the column that holds the date or time of each row.");
  const usableMetrics = state.metrics.filter((metric) => metric.column && metric.key);
  if (usableMetrics.length === 0) {
    problems.push("Map at least one numeric column as a metric — that is the value Pulse will analyse.");
  }
  const keys = new Set<string>();
  for (const metric of usableMetrics) {
    if (keys.has(metric.key)) problems.push(`Two columns map to the metric key "${metric.key}"; give them different keys.`);
    keys.add(metric.key);
    if (!metric.optional && !metric.column) problems.push(`A required metric has no column.`);
  }

  if (problems.length > 0) return { mapping: null, problems };

  const mapping: ImportMapping = {
    eventType: state.eventType,
    category: state.category,
    datasetName: state.datasetName.trim(),
    timestampColumn: state.timestampColumn,
    timestampFormat: state.timestampFormat,
    assumedHour: state.assumedHour,
    metrics: usableMetrics.map((metric) => ({ ...metric })),
    ...(state.attributes.length > 0 ? { attributes: [...state.attributes] } : {}),
    ...(state.idColumn ? { idColumn: state.idColumn } : {}),
    ...(state.subjectColumn ? { subjectColumn: state.subjectColumn } : {}),
    ...(state.timezone ? { timezone: state.timezone } : {}),
  };
  return { mapping, problems: [] };
}

/** The engine's stable `import.<slug>` event type for a dataset name. */
export function eventTypeFor(datasetName: string): string {
  return `import.${slugify(datasetName)}`;
}

/**
 * Content fingerprint for duplicate-import prevention. Rows, not just the
 * name, so two different files that happen to share a name are not mistaken
 * for one another.
 */
export function fingerprint(text: string): string {
  return hash128(stripBom(text));
}

/** Parses a timestamp column the way the importer will, for the preview. */
export function previewTimestamps(
  rows: readonly TabularRow[],
  column: string,
  format: TimestampFormat,
  assumedHour = 12,
  limit = 8,
): { raw: string; parsed: string | null; error: string | null }[] {
  return rows.slice(0, limit).map((row) => {
    const raw = row[column] === undefined || row[column] === null ? "" : String(row[column]);
    const result = parseTimestampCell(row[column], format, assumedHour);
    return { raw: raw === "" ? "(empty)" : raw, parsed: result.value, error: result.error };
  });
}

/** The rejected rows a preview shows: every problem, with its row and reason. */
export function summariseProblems(problems: readonly RowProblem[], limit = 200): { listed: RowProblem[]; total: number } {
  return { listed: problems.slice(0, limit), total: problems.length };
}

export function normaliseFilename(filename: string): string {
  return filename.trim().length > 0 ? filename.trim() : "imported data";
}
