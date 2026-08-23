/**
 * Cross-app audit aggregation tests.
 *
 * Pins the guarantees `crossapp.ts` makes on top of the per-app hash chains:
 * an honest chain exports and merges cleanly; ANY single flipped byte inside
 * an app's entries breaks that app's chain under audit.ts's own verification;
 * a declared head that disagrees with the entries is rejected even when the
 * links inside still hold; duplicate sequence numbers are named; empty app
 * ids are quarantined rather than thrown; and one corrupted app never
 * changes the verdict on another.
 *
 * Async crypto throughout (every hash recomputation is awaited), pinned
 * clock, no wall-clock reads.
 */

import { describe, expect, it } from "vitest";
import {
  AUDIT_META_KEYS,
  PrivacyAuditLog,
  type AuditAction,
  type AuditEntry,
} from "../src/privacy/audit.js";
import { exportChain, mergeChains, type ExportedAuditChain } from "../src/privacy/crossapp.js";

const clock = (): number => Date.parse("2025-08-01T09:00:00Z");

async function appendSome(log: PrivacyAuditLog): Promise<void> {
  await log.append("consent.granted", { kind: "source", id: "revise" });
  await log.append("sync.completed", { kind: "source", id: "revise" }, { source: "revise", count: 12 });
  await log.append("export.created", null, { format: "pulse-export" });
}

async function chainFor(appId: string): Promise<ExportedAuditChain> {
  const log = new PrivacyAuditLog(null, { now: clock });
  await appendSome(log);
  return exportChain(log, appId);
}

/** Deep clone so hostile edits cannot leak into a sibling test's fixture. */
function clone(chain: ExportedAuditChain): ExportedAuditChain {
  return JSON.parse(JSON.stringify(chain)) as ExportedAuditChain;
}

describe("exportChain", () => {
  it("exports the appId, verbatim entries and the true head hash", async () => {
    const log = new PrivacyAuditLog(null, { now: clock });
    await appendSome(log);
    const exported = exportChain(log, "revise");

    expect(exported.appId).toBe("revise");
    expect(exported.entries).toHaveLength(3);
    expect(exported.headHash).toBe(exported.entries[2]!.hash);
    expect(exported.headHash).toMatch(/^[0-9a-f]{64}$/);
    // Serialisable round-trip loses nothing.
    expect(JSON.parse(JSON.stringify(exported))).toEqual(exported);
  });

  it("exports an empty ledger as entries [] with a null head", () => {
    const exported = exportChain(new PrivacyAuditLog(null, { now: clock }), "reflect");
    expect(exported.entries).toEqual([]);
    expect(exported.headHash).toBeNull();
  });

  it("hands out defensive copies — editing the export cannot touch the live log", async () => {
    const log = new PrivacyAuditLog(null, { now: clock });
    await appendSome(log);
    const exported = exportChain(log, "rapport");
    (exported.entries[0] as AuditEntry).action = "ledger.cleared";

    expect(log.list()[0]!.action).toBe("consent.granted");
  });

  it("refuses empty, blank or non-string appIds", () => {
    const log = new PrivacyAuditLog(null, { now: clock });
    expect(() => exportChain(log, "")).toThrow(/appId must be a non-empty string/);
    expect(() => exportChain(log, "   ")).toThrow(/appId must be a non-empty string/);
    expect(() => exportChain(log, 42 as unknown as string)).toThrow(/appId must be a non-empty string/);
  });
});

describe("mergeChains", () => {
  it("validates independent good chains and reports their heads", async () => {
    const report = await mergeChains([await chainFor("revise"), await chainFor("chrono")]);
    expect(report.invalid).toEqual([]);
    expect(report.merged.map((chain) => chain.appId).sort()).toEqual(["chrono", "revise"]);
    for (const chain of report.merged) expect(chain.entryCount).toBe(3);
    for (const chain of report.merged) expect(report.heads[chain.appId]).toBe(chain.headHash);
    expect(Object.keys(report.heads).sort()).toEqual(["chrono", "revise"]);
  });

  it.each([
    { name: "timestamp", mutate: (entries: AuditEntry[]) => { entries[0]!.at = "2025-08-01T09:01:00.000Z"; } },
    { name: "action", mutate: (entries: AuditEntry[]) => { entries[1]!.action = "consent.revoked" as AuditAction; } },
    { name: "subject id", mutate: (entries: AuditEntry[]) => { entries[1]!.subjectId = "arise"; } },
    { name: "stored hash", mutate: (entries: AuditEntry[]) => { entries[1]!.hash = `${entries[1]!.hash.slice(0, -1)}${entries[1]!.hash.endsWith("f") ? "e" : "f"}`; } },
    { name: "prev-hash link", mutate: (entries: AuditEntry[]) => { entries[1]!.prevHash = `0${entries[1]!.prevHash!.slice(1)}`; } },
    { name: "metadata value", mutate: (entries: AuditEntry[]) => { entries[1]!.meta!.count = 13; } },
  ])("detects a flipped byte in the $name and quarantines exactly that app", async ({ mutate }) => {
    const honest = await chainFor("chrono");
    const tampered = clone(await chainFor("revise"));
    mutate(tampered.entries);

    const report = await mergeChains([tampered, honest]);

    expect(report.merged.map((chain) => chain.appId)).toEqual(["chrono"]);
    expect(report.invalid).toHaveLength(1);
    expect(report.invalid[0]!.appId).toBe("revise");
    expect(report.invalid[0]!.reason).toMatch(/audit verification/i);
    expect(report.heads).toEqual({ chrono: honest.headHash });
  });

  it("rejects a wrong-head claim even when every link inside still holds", async () => {
    const chain = clone(await chainFor("forq"));
    chain.headHash = `0${chain.headHash!.slice(1)}`;

    const report = await mergeChains([chain]);
    expect(report.merged).toEqual([]);
    expect(report.invalid[0]!.appId).toBe("forq");
    expect(report.invalid[0]!.reason).toMatch(/declared head hash does not match/);

    // A truthful claim about the SAME bytes merges cleanly.
    const honest = await chainFor("forq");
    expect((await mergeChains([honest])).invalid).toEqual([]);
  });

  it("names duplicate sequence numbers within one app's chain", async () => {
    const chain = clone(await chainFor("habit"));
    chain.entries[2]!.seq = chain.entries[1]!.seq;

    const report = await mergeChains([chain]);
    expect(report.merged).toEqual([]);
    expect(report.invalid[0]!.reason).toMatch(/duplicate seq \d+/);
  });

  it("quarantines an empty or non-string appId instead of throwing", async () => {
    const good = await chainFor("revise");
    const report = await mergeChains([
      { appId: "", entries: [], headHash: null },
      { appId: "   ", entries: [], headHash: null },
      { appId: 7 as unknown as string, entries: [], headHash: null },
      good,
    ]);
    expect(report.invalid.map((entry) => entry.reason)).toEqual([
      "appId must be a non-empty string",
      "appId must be a non-empty string",
      "appId must be a non-empty string",
    ]);
    expect(report.merged.map((chain) => chain.appId)).toEqual(["revise"]);
  });

  it("refuses two chains claiming the same appId", async () => {
    const first = await chainFor("revise");
    const second = await chainFor("revise");
    const report = await mergeChains([first, second]);
    expect(report.merged).toHaveLength(1);
    expect(report.invalid[0]).toMatchObject({ appId: "revise" });
    expect(report.invalid[0]!.reason).toMatch(/more than one chain/);
  });

  it("carries no content: merged entries hold only allowlisted audit fields", async () => {
    const report = await mergeChains([await chainFor("reflect"), await chainFor("arise")]);
    const fieldAllowlist = ["seq", "at", "action", "subjectKind", "subjectId", "prevHash", "hash", "meta"];
    for (const chain of report.merged) {
      for (const entry of chain.entries) {
        for (const key of Object.keys(entry)) expect(fieldAllowlist).toContain(key);
        for (const [key, value] of Object.entries(entry.meta ?? {})) {
          expect(AUDIT_META_KEYS).toContain(key);
          expect(["string", "number"]).toContain(typeof value);
        }
      }
    }
  });
});
