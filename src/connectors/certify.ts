/**
 * Connector certification.
 *
 * `certifyIngest` runs a canned battery against a connector *through a real
 * Pulse instance* — real consent, real sync engine, real store — and reports
 * each check with a plain-language detail. It is the programmatic equivalent
 * of the manual checklist a reviewer would walk before trusting a new source:
 *
 *   declaration         the connector is registered, semver'd, and declares
 *                       scopes and an output contract
 *   freshness-card      the health dashboard can render a card for it
 *   ingest-accounting   every fetched record is accounted for exactly once
 *                       (inserted, duplicate, updated or rejected)
 *   dedupe-on-replay    replaying history inserts nothing new
 *   rejection-reasons   every rejection carries a human-readable reason
 *   event-integrity     stored events validate, hold finite metrics, and their
 *                       localDate matches their instant + zone
 *   order-independence  storage converges regardless of arrival order
 *
 * Pure with respect to the world: the only state it touches is the instance
 * it is handed.
 */

import type { Pulse } from "../pulse.js";
import { validateEvent, type PulseEvent, type SourceId } from "../events/schema.js";
import { localDate, toInstant } from "../events/time.js";
import type { Connector } from "./types.js";
import type { SyncReport } from "./sync.js";

export interface CertifyCheck {
  name: string;
  pass: boolean;
  /** Human-readable evidence for the verdict. */
  detail: string;
}

export interface Certification {
  connectorId: SourceId;
  certified: boolean;
  checks: CertifyCheck[];
}

const SEMVER_RE = /^\d+\.\d+\.\d+$/;

function sourceEvents(pulse: Pulse, connectorId: SourceId): PulseEvent[] {
  return pulse.store.query({ sources: [connectorId], includeSensitive: true });
}

/**
 * Certifies one connector on the given instance. Runs live syncs and a full
 * historical replay, so call it on a purpose-built instance — certification
 * is deliberately allowed to move the connector's cursor.
 */
export async function certifyIngest(pulse: Pulse, connectorId: SourceId): Promise<Certification> {
  const checks: CertifyCheck[] = [];
  const add = (name: string, pass: boolean, detail: string): void => {
    checks.push({ name, pass, detail });
  };

  // 1. Declaration: registered, versioned, scoped, declares what it emits.
  let connector: Connector | null = null;
  try {
    connector = pulse.requireConnector(connectorId);
  } catch {
    connector = null;
  }
  const declared =
    connector !== null &&
    SEMVER_RE.test(connector.version) &&
    connector.scopes.length > 0 &&
    connector.emits.length > 0 &&
    connector.emits.every((spec) => spec.metrics.length > 0);
  add(
    "declaration",
    declared,
    connector
      ? `registered as "${String(connector.id)}" v${connector.version}; ${connector.emits.length} event spec(s), ${connector.scopes.length} scope(s)`
      : `no connector registered under "${String(connectorId)}"`,
  );

  // 2. Freshness card: the dashboard can describe this source's health.
  const card = pulse.connectorDashboard().cards.find((entry) => entry.source === connectorId) ?? null;
  add(
    "freshness-card",
    card !== null && typeof card.freshness === "string" && typeof card.cadence === "string",
    card ? `card rendered: freshness=${card.freshness}, cadence=${card.cadence}` : "no dashboard card rendered",
  );

  // 3. Ingest accounting: one live sync, every record classified exactly once.
  let report: SyncReport;
  try {
    report = await pulse.sync(connectorId);
  } catch (error) {
    // An unregistered id (or a sync that refuses to start) is a failed
    // battery, not a crashed one.
    const message = error instanceof Error ? error.message : String(error);
    report = {
      source: connectorId,
      syncId: "certify",
      mode: "live",
      startedAt: new Date(0).toISOString(),
      finishedAt: new Date(0).toISOString(),
      fetched: 0,
      inserted: 0,
      duplicates: 0,
      updated: 0,
      rejected: 0,
      rejectionSamples: [],
      warnings: [],
      pages: 0,
      cursor: null,
      health: { status: "failing", message, checkedAt: new Date(0).toISOString() },
      error: message,
    };
  }
  const accounted = report.fetched === report.inserted + report.duplicates + report.updated + report.rejected;
  add(
    "ingest-accounting",
    !report.error && accounted,
    report.error
      ? `sync failed: ${report.error}`
      : `fetched=${report.fetched} inserted=${report.inserted} duplicates=${report.duplicates} updated=${report.updated} rejected=${report.rejected}`,
  );

  // 4. Dedupe on replay: re-reading the source's whole history inserts nothing.
  const held = sourceEvents(pulse, connectorId);
  if (held.length === 0) {
    add("dedupe-on-replay", true, "no stored events to replay");
  } else {
    const earliest = held.reduce((min, event) => (event.localDate < min ? event.localDate : min), held[0]!.localDate);
    const replay = await pulse.backfill(connectorId, localDate(toInstant(earliest) - 86_400_000, "UTC"));
    const after = sourceEvents(pulse, connectorId);
    add(
      "dedupe-on-replay",
      replay.inserted === 0 && replay.duplicates === held.length && after.length === held.length,
      `replayed ${replay.fetched} record(s): inserted=${replay.inserted} duplicates=${replay.duplicates}; store holds ${after.length}`,
    );
  }

  // 5. Rejection reasons: a rejection the user cannot read is a silent loss.
  const reasonsWellFormed =
    report.rejectionSamples.every((sample) => sample.length > 0) &&
    (report.rejected === 0 || report.rejectionSamples.length > 0);
  add(
    "rejection-accounting",
    reasonsWellFormed,
    `${report.rejected} rejected, ${report.rejectionSamples.length} reason sample(s) captured`,
  );

  // 6. Event integrity: schema-valid, finite metrics, consistent calendar math.
  const verified = sourceEvents(pulse, connectorId);
  const broken: string[] = [];
  for (const event of verified) {
    const isoParseable = !Number.isNaN(Date.parse(event.occurredAt));
    if (!validateEvent(event).valid || !isoParseable) broken.push(event.id);
    else {
      for (const value of Object.values(event.metrics)) {
        if (!Number.isFinite(value)) {
          broken.push(event.id);
          break;
        }
      }
      if (
        !broken.includes(event.id) &&
        event.localDate !== localDate(toInstant(event.occurredAt), event.timezone)
      ) {
        broken.push(event.id);
      }
    }
  }
  add(
    "event-integrity",
    broken.length === 0,
    broken.length === 0
      ? `${verified.length} stored event(s) validate; localDate matches zone derivation`
      : `${broken.length} malformed event(s), e.g. ${broken[0]}`,
  );

  // 7. Order independence: reversing arrival order changes nothing.
  if (verified.length === 0) {
    add("order-independence", true, "no stored events to reorder");
  } else {
    const before = pulse.store.size;
    const reversed = [...verified].reverse();
    const put = await pulse.store.put(reversed);
    add(
      "order-independence",
      put.inserted === 0 && put.updated === 0 && pulse.store.size === before,
      `reverse-put of ${reversed.length} event(s): inserted=${put.inserted} updated=${put.updated}; store size ${before} -> ${pulse.store.size}`,
    );
  }

  return { connectorId, certified: checks.every((check) => check.pass), checks };
}
