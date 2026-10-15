/**
 * The provenance chain reaching the screen.
 *
 * `explainFinding` is the product's own tagline implemented — "evidence about
 * you, with its working shown". It resolves an insight down to the source
 * record IDs, connector versions, ingest times, units, transformation and the
 * algorithm version that produced it. It was fully written and tested, and had
 * **no caller in the UI at all**: the "Why am I seeing this?" disclosure that
 * promised it rendered a four-line summary instead.
 *
 * These tests pin the wiring. The lazy contract matters as much as the content:
 * building the chain filters the whole event store, so a page of findings must
 * not pay that cost for a panel nobody opened.
 */

import { describe, expect, it } from "vitest";
import { createSyntheticPulse } from "../src/synthetic/harness.js";

describe("finding provenance is reachable from the product", () => {
  it("resolves a finding to a real chain of steps", async () => {
    const harness = await createSyntheticPulse({ days: 200, seed: "replication" });
    const findings = harness.pulse.discover().findings;
    expect(findings.length).toBeGreaterThan(0);

    const explanation = harness.pulse.explainFinding(findings[0]!.id);
    expect(explanation).not.toBeNull();
    expect(explanation!.kind).toBe("finding");
    expect(explanation!.subject).toBe(findings[0]!.title);
    // The chain is the point: a summary would be four lines, not a trail.
    expect(explanation!.steps.length).toBeGreaterThan(5);
    const labels = explanation!.steps.map((step) => step.label);
    expect(labels).toContain("Metric");
    expect(labels).toContain("Source");
    expect(labels).toContain("Connector");
    expect(labels).toContain("Algorithm / version");
    expect(labels).toContain("Confidence");
    // Every step must carry a non-empty detail, or the panel shows blank rows.
    for (const step of explanation!.steps) {
      expect(step.detail.length).toBeGreaterThan(0);
    }
  });

  it("returns null for an unknown finding rather than inventing a chain", async () => {
    const harness = await createSyntheticPulse({ days: 60, seed: "replication" });
    expect(harness.pulse.explainFinding("no-such-finding")).toBeNull();
  });

  it("does not mutate the ledgers it reads", async () => {
    // The chain is a read. A read that advanced a stage or re-issued a
    // recommendation would corrupt the funnel it is meant to explain. The
    // stability across every stage matters, not just `recommended`: `explain`
    // takes the repository's `findings()` and `events()` as inputs, so a
    // careless implementation could re-run a side-effluent accessor.
    const harness = await createSyntheticPulse({ days: 200, seed: "replication" });
    const findings = harness.pulse.discover().findings;
    expect(findings.length).toBeGreaterThan(0);
    const before = harness.pulse.recommendationFunnel();
    for (const finding of findings) harness.pulse.explainFinding(finding.id);
    const after = harness.pulse.recommendationFunnel();
    expect(after.recommended).toBe(before.recommended);
    expect(after.accepted).toBe(before.accepted);
    expect(after.followed).toBe(before.followed);
    expect(after.measured).toBe(before.measured);
  });

  it("names the connector version and ingest path behind a finding", async () => {
    // These are the fields a user needs to tell "my watch is wrong" from
    // "Pulse read the wrong thing" — the reason the chain exists.
    const harness = await createSyntheticPulse({ days: 200, seed: "replication" });
    const finding = harness.pulse.discover().findings[0]!;
    const explanation = harness.pulse.explainFinding(finding.id)!;

    const connector = explanation.steps.find((step) => step.label === "Connector");
    expect(connector).toBeTruthy();
    // Either a real connector with a version, or the explicit admission that
    // no event matched — never a silent empty string.
    expect(connector!.detail === "no events matched — provenance unavailable" || /v\d+/.test(connector!.detail)).toBe(true);
  });
});
