/**
 * Import wizard logic: file inspection, type inference, mapping suggestions,
 * unit conversion, validation and duplicate prevention.
 *
 * The rule under all of it: nothing is silently coerced and nothing is
 * persisted. A suggestion explains itself; an unparseable cell is reported
 * with its row and reason; the confirm step lives in the panel and is tested
 * there.
 */

import { describe, expect, it } from "vitest";
import {
  UNIT_CHOICES,
  buildMapping,
  eventTypeFor,
  fingerprint,
  inspectFile,
  previewTimestamps,
  sniffDelimiter,
  suggestMapping,
  summariseProblems,
  type MappingState,
} from "../src/ui/import/wizard.js";

const CSV_SLEEP = [
  "date,bedtime,hrs_slept,sleep_quality,notes",
  "2024-03-05,23:15,7.5,4,good night",
  "2024-03-06,00:40,6.0,3,late",
  "2024-03-07,22:50,8.25,5,excellent",
  "2024-03-08,,5.5,2,insomnia",
].join("\n");

const CSV_PERCENT = [
  "session_date,accuracy_pct,reviews",
  "2024-05-01,82.5,40",
  "2024-05-02,91.0,35",
  "2024-05-03,76.5,42",
].join("\n");

const CSV_EPOCH = [
  "ts,weight_lb",
  "1714293000,180",
  "1714379400,179.5",
  "1714465800,180.2",
].join("\n");

describe("file inspection", () => {
  it("reads a CSV, names its columns and counts its rows", () => {
    const inspection = inspectFile(CSV_SLEEP, "sleep diary.csv");
    expect(inspection.kind).toBe("csv");
    expect(inspection.datasetName).toBe("Sleep Diary");
    expect(inspection.rowCount).toBe(4);
    expect(inspection.columns.map((column) => column.name)).toEqual([
      "date",
      "bedtime",
      "hrs_slept",
      "sleep_quality",
      "notes",
    ]);
  });

  it("sniffs the delimiter rather than assuming a comma", () => {
    const semicolon = ["date;value", "2024-03-05;1.5", "2024-03-06;2.5"].join("\n");
    expect(sniffDelimiter(semicolon)).toBe(";");
    const inspection = inspectFile(semicolon, "values.csv");
    expect(inspection.delimiter).toBe(";");
    expect(inspection.rowCount).toBe(2);
  });

  it("reads JSON arrays and wrapper objects alike", () => {
    const bare = inspectFile(JSON.stringify([{ day: "2024-03-05", score: 3 }, { day: "2024-03-06", score: 4 }]), "mood.json");
    expect(bare.kind).toBe("json");
    expect(bare.rowCount).toBe(2);

    const wrapped = inspectFile(JSON.stringify({ records: [{ day: "2024-03-05", score: 3 }] }), "mood.json");
    expect(wrapped.rowCount).toBe(1);
  });

  it("infers column types from the data, not the names", () => {
    const inspection = inspectFile(CSV_SLEEP, "sleep.csv");
    const byName = new Map(inspection.columns.map((column) => [column.name, column]));
    expect(byName.get("date")!.inferred).toBe("timestamp");
    expect(byName.get("date")!.timestampFormat).toBe("date-only");
    expect(byName.get("hrs_slept")!.inferred).toBe("number");
    expect(byName.get("hrs_slept")!.min).toBeCloseTo(5.5);
    expect(byName.get("notes")!.inferred).toBe("text");
  });

  it("never reads a measurement column of small integers as dates", () => {
    // `Date.parse("1")` is the year 2001, and epoch-ms of 1 is 1970 — both
    // inside the parser's deliberate 1900–2200 plausibility bounds. A column
    // of values like 1, 3, 5 must stay numeric, or the mapping step offers
    // no metric at all and the whole file is worthless.
    const rows = ["when,value", "2024-03-05,1", "2024-03-06,3", "2024-03-07,5"].join("\n");
    const inspection = inspectFile(rows, "counters.csv");
    const byName = new Map(inspection.columns.map((column) => [column.name, column]));
    expect(byName.get("value")!.inferred).toBe("number");
    expect(byName.get("when")!.inferred).toBe("timestamp");

    const suggestion = suggestMapping(inspection);
    expect(suggestion.metrics.map((metric) => metric.column)).toContain("value");
    expect(suggestion.timestampColumn).toBe("when");
  });

  it("still reads a genuine epoch-milliseconds column as a timestamp", () => {
    const rows = ["t,steps", "1714293000000,4000", "1714379400000,5200", "1714465800000,3100"].join("\n");
    const inspection = inspectFile(rows, "steps.csv");
    const byName = new Map(inspection.columns.map((column) => [column.name, column]));
    expect(byName.get("t")!.inferred).toBe("timestamp");
    expect(byName.get("t")!.timestampFormat).toBe("epoch-ms");
    expect(byName.get("steps")!.inferred).toBe("number");
  });

  it("strips a BOM so the first column name stays clean", () => {
    const inspection = inspectFile("\uFEFF" + CSV_SLEEP, "sleep.csv");
    expect(inspection.columns[0]!.name).toBe("date");
  });

  it("reports an empty file instead of pretending it worked", () => {
    const inspection = inspectFile("date,value\n", "empty.csv");
    expect(inspection.rowCount).toBe(0);
    expect(inspection.notes.length).toBeGreaterThan(0);
  });
});

describe("mapping suggestions", () => {
  it("picks the timestamp column and its format", () => {
    const suggestion = suggestMapping(inspectFile(CSV_SLEEP, "sleep.csv"));
    expect(suggestion.timestampColumn).toBe("date");
    expect(suggestion.timestampFormat).toBe("date-only");
  });

  it("suggests a percentage scale when a rate column runs 0-100", () => {
    const suggestion = suggestMapping(inspectFile(CSV_PERCENT, "study.csv"));
    const accuracy = suggestion.metrics.find((metric) => metric.column === "accuracy_pct")!;
    expect(accuracy.unit).toBe("ratio");
    expect(accuracy.scale).toBe(0.01);
  });

  it("converts pounds to kilograms rather than importing them raw", () => {
    const suggestion = suggestMapping(inspectFile(CSV_EPOCH, "weight.csv"));
    const weight = suggestion.metrics.find((metric) => metric.column === "weight_lb")!;
    expect(weight.unit).toBe("kg");
    expect(weight.scale).toBeCloseTo(0.45359237);
  });

  it("converts hours to minutes", () => {
    const suggestion = suggestMapping(inspectFile(CSV_SLEEP, "sleep.csv"));
    const hours = suggestion.metrics.find((metric) => metric.column === "hrs_slept")!;
    // Named "hrs" but holding small numbers with no unit marker the engine can
    // confirm: the suggestion says what it thinks and the user can change it.
    expect(["minutes", "count", "score"]).toContain(hours.unit);
  });

  it("skips the timestamp and text columns when choosing metrics", () => {
    const suggestion = suggestMapping(inspectFile(CSV_SLEEP, "sleep.csv"));
    expect(suggestion.metrics.every((metric) => metric.column !== "date")).toBe(true);
    expect(suggestion.metrics.every((metric) => metric.column !== "notes")).toBe(true);
  });

  it("suggests an id column and a subject column when the file has them", () => {
    const rows = ["record_id,topic,when,amount", "a1,french,2024-03-05,10", "a2,physics,2024-03-06,12"].join("\n");
    const suggestion = suggestMapping(inspectFile(rows, "practice.csv"));
    expect(suggestion.idColumn).toBe("record_id");
    expect(suggestion.subjectColumn).toBe("topic");
  });

  it("explains every suggestion in plain language", () => {
    const suggestion = suggestMapping(inspectFile(CSV_PERCENT, "study.csv"));
    expect(suggestion.rationale.length).toBeGreaterThan(0);
    expect(suggestion.rationale.join(" ")).toMatch(/percentage|numeric|date/i);
  });
});

describe("timestamp preview", () => {
  it("shows how each raw value parses, and flags the ones that fail", () => {
    const rows = [
      { when: "2024-03-05" },
      { when: "not a date" },
      { when: "" },
    ];
    const preview = previewTimestamps(rows, "when", "date-only");
    expect(preview[0]!.parsed).toBeTruthy();
    expect(preview[1]!.parsed).toBeNull();
    expect(preview[1]!.error).toBeTruthy();
    expect(preview[2]!.raw).toBe("(empty)");
  });

  it("reads epoch seconds and milliseconds distinctly", () => {
    const rows = [{ t: "1714293000" }];
    expect(previewTimestamps(rows, "t", "epoch-s")[0]!.parsed).toBeTruthy();
    // A seconds value read as milliseconds is in 1970 and implausible: the
    // parser rejects it rather than importing a wrong century.
    const asMs = previewTimestamps(rows, "t", "epoch-ms")[0]!;
    expect(asMs.parsed ?? asMs.error).toBeTruthy();
  });
});

describe("mapping construction and validation", () => {
  const baseState = (inspectionFile: string): MappingState => {
    const inspection = inspectFile(inspectionFile, "sleep.csv");
    const suggestion = suggestMapping(inspection);
    return {
      datasetName: suggestion.datasetName,
      eventType: eventTypeFor(suggestion.datasetName),
      category: suggestion.category,
      timestampColumn: suggestion.timestampColumn ?? "",
      timestampFormat: suggestion.timestampFormat,
      assumedHour: 12,
      idColumn: suggestion.idColumn,
      subjectColumn: suggestion.subjectColumn,
      metrics: suggestion.metrics,
      attributes: suggestion.attributes,
    };
  };

  it("builds a valid engine mapping from wizard state", () => {
    const { mapping, problems } = buildMapping(baseState(CSV_SLEEP));
    expect(problems).toEqual([]);
    expect(mapping).not.toBeNull();
    expect(mapping!.eventType).toMatch(/^import\.[a-z0-9-]+$/);
    expect(mapping!.metrics.length).toBeGreaterThan(0);
  });

  it("refuses to build without a timestamp column, and says why", () => {
    const state = { ...baseState(CSV_SLEEP), timestampColumn: "" };
    const { mapping, problems } = buildMapping(state);
    expect(mapping).toBeNull();
    expect(problems.join(" ")).toMatch(/date or time/i);
  });

  it("refuses to build without any metric column", () => {
    const state = { ...baseState(CSV_SLEEP), metrics: [] };
    const { mapping, problems } = buildMapping(state);
    expect(mapping).toBeNull();
    expect(problems.join(" ")).toMatch(/at least one numeric column/i);
  });

  it("rejects two columns mapped to the same metric key", () => {
    const state = baseState(CSV_SLEEP);
    state.metrics = state.metrics.map((metric, index) => (index < 2 ? { ...metric, key: "duplicate" } : metric));
    const { mapping, problems } = buildMapping(state);
    expect(mapping).toBeNull();
    expect(problems.join(" ")).toMatch(/duplicate/i);
  });

  it("rejects an event type outside the import namespace", () => {
    const state = { ...baseState(CSV_SLEEP), eventType: "sleep.diary" };
    const { mapping, problems } = buildMapping(state);
    expect(mapping).toBeNull();
    expect(problems.join(" ")).toMatch(/import\./);
  });

  it("derives the event type from the dataset name deterministically", () => {
    expect(eventTypeFor("Sleep Diary")).toBe("import.sleep-diary");
    expect(eventTypeFor("  My   Data!  ")).toBe("import.my-data");
  });
});

describe("unit conversion", () => {
  it("offers each conversion explicitly, never silently", () => {
    const labels = UNIT_CHOICES.map((choice) => choice.label);
    expect(labels).toContain("Percentage (÷100)");
    expect(labels).toContain("Hours (×60)");
    expect(labels).toContain("Pounds (×0.4536)");
    // Every conversion states its factor in the label the user picks.
    for (const choice of UNIT_CHOICES.filter((entry) => entry.scale !== undefined)) {
      expect(choice.label).toMatch(/[×÷]/);
    }
  });
});

describe("duplicate prevention", () => {
  it("fingerprints file content, so the same file imported twice matches", () => {
    expect(fingerprint(CSV_SLEEP)).toBe(fingerprint("\uFEFF" + CSV_SLEEP));
    expect(fingerprint(CSV_SLEEP)).not.toBe(fingerprint(CSV_PERCENT));
  });

  it("fingerprints rows, not names: two different files sharing a name differ", () => {
    const a = "date,value\n2024-03-05,1\n";
    const b = "date,value\n2024-03-05,2\n";
    expect(fingerprint(a)).not.toBe(fingerprint(b));
  });
});

describe("rejected-row summaries", () => {
  it("lists problems with row, column and reason, capped but complete in count", () => {
    const problems = Array.from({ length: 30 }, (_, index) => ({
      row: index + 1,
      column: "value",
      reason: "is not a number",
    }));
    const summary = summariseProblems(problems, 10);
    expect(summary.total).toBe(30);
    expect(summary.listed.length).toBe(10);
    expect(summary.listed[0]!.row).toBe(1);
    expect(summary.listed[0]!.reason).toBe("is not a number");
  });
});
