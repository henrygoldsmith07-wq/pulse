/**
 * The Pulse side of the cross-repo event contract.
 *
 *   Forq/Arise/Revise CI → validate their export against
 *     schema/pulse-event-v1.schema.json (+ fixtures copied from here).
 *   Pulse CI (this file) → every published fixture ingests through the REAL
 *     pipeline today, invalid fixtures are rejected with named issues, the
 *     schema file and the TS validator agree, and the generic protocol
 *     connector works end to end over same-origin storage.
 */

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import { Pulse } from "../src/pulse.js";
import {
  validatePulseEventV1,
  validateExport,
  buildPulseEventV1,
  buildExport,
} from "../src/protocol/v1.js";
import { createProtocolSourceConnector } from "../src/connectors/protocol.js";
import { EVENT_CATEGORIES, MAX_TYPE_LENGTH } from "../src/events/schema.js";

const FIXTURE_DIR = path.join(process.cwd(), "fixtures", "pulse-event-v1");
const SCHEMA_PATH = path.join(process.cwd(), "schema", "pulse-event-v1.schema.json");

function readFixture(rel: string): unknown {
  return JSON.parse(readFileSync(path.join(FIXTURE_DIR, rel), "utf8"));
}

function validFixtures(): string[] {
  if (!existsSync(FIXTURE_DIR)) throw new Error("protocol fixtures directory missing");
  return readdirSync(FIXTURE_DIR).filter((f) => f.endsWith(".json")).sort();
}

function invalidFixtures(): string[] {
  return readdirSync(path.join(FIXTURE_DIR, "invalid")).filter((f) => f.endsWith(".json")).sort();
}

describe("published fixtures ingest through the real pipeline", () => {
  for (const file of validFixtures()) {
    it(`ingests ${file} end to end`, async () => {
      const pulse = new Pulse({ timezone: "Europe/London" });
      const result = await pulse.ingestProtocolExport(readFixture(file));
      // Every record in a published valid fixture must land.
      expect(result.rejected).toEqual([]);
      expect(result.accepted + result.duplicates).toBe(result.offered);
      expect(result.accepted).toBeGreaterThan(0);
    });
  }

  it("re-ingesting the same export is a clean duplicate no-op", async () => {
    const pulse = new Pulse({ timezone: "UTC" });
    const envelope = readFixture("revise-review.json");
    const first = await pulse.ingestProtocolExport(envelope);
    expect(first.accepted).toBe(first.offered);
    const second = await pulse.ingestProtocolExport(envelope);
    expect(second.accepted).toBe(0);
    expect(second.duplicates).toBe(second.offered);
  });

  it("ingested protocol events are indistinguishable in analysis", async () => {
    const pulse = new Pulse({ timezone: "UTC" });
    await pulse.ingestProtocolExport(readFixture("revise-review.json"));
    const events = pulse.store.all();
    expect(events).toHaveLength(1);
    const [only] = events;
    expect(only!.source).toBe("revise");
    expect(only!.type).toBe("revise.review");
    expect(only!.metrics["accuracy"]).toBeCloseTo(0.86, 5);
    expect(only!.provenance.connectorVersion).toBe("1.9.0");
    // Ingest-time derivations still happened: local day is derived, not trusted.
    expect(typeof only!.localDate).toBe("string");
    expect(Number.isInteger(only!.localMinutes)).toBe(true);
  });

  it("splits mixed exports: valid records accepted, invalid rejected with reasons", async () => {
    const good = buildPulseEventV1({
      source: "forq",
      sourceVersion: "2.4.0",
      id: "mixed-good",
      eventType: "forq.meal",
      category: "wellbeing",
      occurredAt: "2026-08-22T12:00:00Z",
      metrics: { energy_kcal: 500 },
    });
    const bad = { ...good, id: "mixed-bad", eventType: "Not A Type" };
    const result = await new Pulse({ timezone: "UTC" }).ingestProtocolExport(
      buildExport("forq", "2.4.0", [good, bad as never]),
    );
    expect(result.accepted).toBe(1);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]!.id).toBe("mixed-bad");
    expect(result.rejected[0]!.issues.some((issue) => /eventType/.test(issue))).toBe(true);
  });
});

describe("invalid fixtures are refused with named issues", () => {
  // Envelope-level violations abort loudly before any event is touched.
  it("rejects an export whose protocol or version is wrong", async () => {
    const envelope = readFixture(path.join("invalid", "wrong-protocol.json"));
    await expect(new Pulse({ timezone: "UTC" }).ingestProtocolExport(envelope)).rejects.toThrow(
      /protocol must be "pulse.export"/,
    );
  });

  for (const file of invalidFixtures().filter((f) => f !== "wrong-protocol.json")) {
    it(`rejects invalid/${file}`, async () => {
      const envelope = readFixture(path.join("invalid", file));
      const check = validateExport(envelope);
      expect(check.issues.length + check.eventIssues.size).toBeGreaterThan(0);

      const pulse = new Pulse({ timezone: "UTC" });
      const result = await pulse.ingestProtocolExport(envelope);
      expect(result.accepted).toBe(0);
      expect(result.rejected.length).toBeGreaterThan(0);
    });
  }
});

describe("the JSON schema and the validator agree", () => {
  const schema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8")) as {
    definitions: Record<string, Record<string, unknown>>;
  };

  it("the schema file exists beside the code that mirrors it", () => {
    expect(existsSync(SCHEMA_PATH)).toBe(true);
  });

  it("category enums match the engine's registry exactly", () => {
    const eventDef = schema.definitions!.event! as { properties?: Record<string, { enum?: string[] }> };
    const schemaCategories = eventDef.properties!.category!.enum!;
    expect(schemaCategories).toEqual([...EVENT_CATEGORIES]);
  });

  it("the eventType grammar matches the internal TYPE_RE family", () => {
    const typeSchema = schema.definitions!.eventType! as { pattern?: string; maxLength?: number };
    // Same length cap...
    expect(typeSchema.maxLength).toBe(MAX_TYPE_LENGTH);
    // ...and a grammar that accepts/rejects the same probes as the validator.
    const pattern = new RegExp(typeSchema.pattern!);
    for (const probe of ["forq.meal", "chrono.day_shape", "import.sleep-diary.night"]) {
      expect(pattern.test(probe)).toBe(true);
      expect(validatePulseEventV1(buildProbeWithEventType(probe))).toEqual([]);
    }
    for (const probe of ["Forq.Meal", "forq meal", "uppercase.X", "no-namespace", ".hidden"]) {
      expect(pattern.test(probe)).toBe(false);
      expect(validatePulseEventV1(buildProbeWithEventType(probe)).length).toBeGreaterThan(0);
    }
  });

  function buildProbeWithEventType(eventType: string): unknown {
    return buildPulseEventV1({
      source: "probe",
      sourceVersion: "1.0.0",
      id: "probe-1",
      eventType,
      category: "study",
      occurredAt: "2026-08-22T10:00:00Z",
    });
  }
});

describe("generic protocol connector", () => {
  function storageOf(json: string | null) {
    return { getItem: (_key: string) => json };
  }

  it("feeds a real Pulse end to end from same-origin storage", async () => {
    const envelope = readFixture("forq-meal.json");
    const connector = createProtocolSourceConnector({
      app: "forq",
      storageKey: "forq.pulse-export.v1",
      storage: storageOf(JSON.stringify(envelope)),
      cadence: "daily",
    });
    const pulse = new Pulse({ timezone: "Europe/London" });
    pulse.registerConnector(connector);
    pulse.connect("forq");
    await pulse.backfill("forq", "2026-08-01");
    expect(pulse.store.count({ sources: ["forq"] })).toBe(2);
  });

  it("an empty or absent export stores nothing and stays healthy", async () => {
    const connector = createProtocolSourceConnector({
      app: "arise",
      storageKey: "arise.pulse-export.v1",
      storage: storageOf(null),
    });
    const pulse = new Pulse({ timezone: "UTC" });
    pulse.registerConnector(connector);
    pulse.connect("arise");
    await pulse.backfill("arise", "2026-08-01");
    expect(pulse.store.size).toBe(0);
  });

  it("a corrupt envelope surfaces at the boundary instead of poisoning analysis", async () => {
    const connector = createProtocolSourceConnector({
      app: "broken-app",
      storageKey: "x.pulse-export.v1",
      storage: storageOf("{ not json"),
    });
    const pulse = new Pulse({ timezone: "UTC" });
    pulse.registerConnector(connector);
    pulse.connect("broken-app");
    const report = await pulse.sync("broken-app", { timezone: "UTC" });
    expect(report.warnings.length).toBeGreaterThan(0);
  });

  it("rejects an export whose envelope belongs to another app", async () => {
    const envelope = readFixture("forq-meal.json");
    const connector = createProtocolSourceConnector({
      app: "arise",
      storageKey: "arise.pulse-export.v1",
      storage: storageOf(JSON.stringify(envelope)),
    });
    const pulse = new Pulse({ timezone: "UTC" });
    pulse.registerConnector(connector);
    pulse.connect("arise");

    const report = await pulse.sync("arise", { timezone: "UTC" });
    expect(report.inserted).toBe(0);
    expect(report.rejected).toBe(0);
    expect(report.warnings).toContain(
      'Skipped a record: Protocol export app "forq" does not match connector app "arise"',
    );
  });
});



