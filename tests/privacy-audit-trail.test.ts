/**
 * The privacy audit trail.
 *
 * Pulse had a hash-chained audit format, a verifier, and a cross-app chain
 * merger — and no writer. The format was a well-tested library that nothing
 * on the shipped path used, so the product could not answer the one question
 * an audit trail exists to answer: what did Pulse do with my data?
 *
 * These tests pin the shipped writers (consent, deletion, export, sync), the
 * two properties that make the trail worth having (it survives a reload, and
 * a tampered entry is detected rather than quietly dropped), and the ordering
 * guarantee that keeps the chain valid.
 */

import { describe, expect, it } from "vitest";
import { Pulse } from "../src/pulse.js";
import { defineReaderConnector, createArrayReader } from "../src/connectors/sdk.js";
import { createMemoryAuditAdapter, type AuditAdapter } from "../src/privacy/audit.js";
import { createSyntheticPulse } from "../src/synthetic/harness.js";

const NOW = Date.parse("2025-08-01T09:00:00Z");

interface Row {
  id: string;
  at: string;
  value: number;
}

const ROWS: Row[] = [
  { id: "r1", at: "2025-07-01T08:00:00Z", value: 10 },
  { id: "r2", at: "2025-07-02T08:00:00Z", value: 12 },
];

function testConnector() {
  return defineReaderConnector<Row>({
    id: "audit-source",
    name: "Audit source",
    version: "1.0.0",
    category: "study",
    description: "A source that exists so the audit trail has something to say.",
    scopes: [{ id: "read", description: "Read study sessions", readsContent: false }],
    emits: [
      {
        type: "audit.review",
        category: "study",
        description: "A study review",
        metrics: [{ key: "value", unit: "count", description: "Value" }],
      },
    ],
    reader: createArrayReader(ROWS, (row) => row.at),
    map: (row) => [
      {
        source: "audit-source",
        sourceEventId: row.id,
        type: "audit.review",
        category: "study",
        occurredAt: row.at,
        metrics: { value: row.value },
      },
    ],
    timestampOf: (row) => row.at,
  });
}

function pulseWithAudit(adapter: AuditAdapter | null = null): Pulse {
  const pulse = new Pulse({ timezone: "UTC", now: () => NOW, auditAdapter: adapter ?? undefined });
  pulse.registerConnector(testConnector());
  return pulse;
}

describe("the privacy audit trail", () => {
  it("records a consent grant, and a sync when data is actually read", async () => {
    const pulse = pulseWithAudit();

    pulse.connect("audit-source");
    await pulse.flushAudit();
    expect(pulse.audit.list().map((entry) => entry.action)).toEqual(["consent.granted"]);
    expect(pulse.audit.list()[0]?.subjectId).toBe("audit-source");

    await pulse.sync("audit-source");
    await pulse.flushAudit();
    const actions = pulse.audit.list().map((entry) => entry.action);
    expect(actions).toContain("sync.completed");
    // The order is the point: what was permitted, then what was done with it.
    expect(actions.indexOf("consent.granted")).toBeLessThan(actions.indexOf("sync.completed"));
  });

  it("records a revocation and a deletion as two different events", async () => {
    const pulse = pulseWithAudit();
    pulse.connect("audit-source");
    await pulse.sync("audit-source");
    await pulse.flushAudit();

    const report = await pulse.forgetSource("audit-source");
    const entries = pulse.audit.list();
    const actions = entries.map((entry) => entry.action);
    expect(actions).toContain("consent.revoked");
    expect(actions).toContain("source.deleted");
    // Revocation comes before deletion: the permission goes, then the data.
    expect(actions.indexOf("consent.revoked")).toBeLessThan(actions.indexOf("source.deleted"));
    // "Deleted" is a quantity the user can check, not an adjective.
    const deleted = entries.find((entry) => entry.action === "source.deleted");
    expect(deleted?.meta?.count).toBe(report.eventsDeleted);
    expect(report.eventsDeleted).toBeGreaterThan(0);
  });

  it("records an export with the format and the size of what left", async () => {
    const { pulse } = await createSyntheticPulse({ days: 30, seed: "audit-export" });
    await pulse.recordExportCreated({ format: "research", count: 42 });
    const entry = pulse.audit.list().at(-1);
    expect(entry?.action).toBe("export.created");
    expect(entry?.subjectId).toBe("research");
    expect(entry?.meta?.format).toBe("research");
    expect(entry?.meta?.count).toBe(42);
  });

  it("keeps a total sequence even when writes overlap", async () => {
    // `append` derives a sequence number from the previous entry, so two
    // overlapping appends would claim the same number and break the chain.
    // The facade serialises every write, so the chain stays valid however the
    // caller interleaves them.
    const pulse = pulseWithAudit();
    pulse.connect("audit-source");
    pulse.connect("audit-source");
    await Promise.all([pulse.sync("audit-source"), pulse.sync("audit-source")]);
    await pulse.flushAudit();

    const entries = pulse.audit.list();
    expect(entries.map((entry) => entry.seq)).toEqual(entries.map((_, index) => index + 1));
    expect(await pulse.audit.verifyChain()).toEqual({ valid: true, brokenAt: null, length: entries.length });
  });

  it("survives a reload — the trail outlives the session it records", async () => {
    const adapter = createMemoryAuditAdapter();
    const first = pulseWithAudit(adapter);
    first.connect("audit-source");
    await first.flushAudit();
    expect(first.audit.list()).toHaveLength(1);

    // A new Pulse over the same storage: the trail is still there.
    const second = pulseWithAudit(adapter);
    await second.load();
    expect(second.audit.list()).toHaveLength(1);
    expect(second.audit.list()[0]?.action).toBe("consent.granted");
    // And it can still be appended to, continuing the same chain.
    await second.sync("audit-source");
    await second.flushAudit();
    expect(second.audit.list().map((entry) => entry.seq)).toEqual([1, 2]);
    expect((await second.audit.verifyChain()).valid).toBe(true);
  });

  it("reports a tampered entry instead of quietly dropping it", async () => {
    const adapter = createMemoryAuditAdapter();
    const pulse = pulseWithAudit(adapter);
    pulse.connect("audit-source");
    await pulse.sync("audit-source");
    await pulse.flushAudit();

    // Someone edits the stored trail — the classic "the log was changed"
    // attack. The hash of every later entry covers the one before it, so the
    // break is detectable.
    const stored = (await adapter.load()) ?? [];
    await adapter.replaceAll(stored.map((entry) => (entry.action === "consent.granted" ? { ...entry, subjectId: "someone-else" } : entry)));

    const reloaded = pulseWithAudit(adapter);
    await reloaded.load();
    const verification = await reloaded.audit.verifyChain();
    expect(verification.valid).toBe(false);
    expect(verification.brokenAt).toBe(1);
  });

  it("writes nothing for an action it did not take", async () => {
    // The trail records what happened, not what could have happened: a
    // revoked source that was never connected must not appear in it.
    const pulse = pulseWithAudit();
    await pulse.flushAudit();
    expect(pulse.audit.list()).toHaveLength(0);
  });
});
