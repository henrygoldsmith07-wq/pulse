/**
 * Cross-app audit aggregation.
 *
 * Each first-party app keeps its own hash-chained audit ledger (see
 * `audit.ts`). When the user — or a support flow — wants one view over all
 * of them, the per-app chains are exported and merged. The security property
 * is preserved by construction: continuity is verified *per app, against
 * that app's own chain*, using the very same hashing and linkage rules
 * `PrivacyAuditLog.verifyChain` applies (this module rebuilds a log over each
 * exported entry list rather than re-implementing the hash). A tampered app
 * therefore invalidates exactly itself: one corrupted chain can never
 * taint a sibling's evidence, only fail to corroborate it.
 *
 * Privacy is inherited, not re-enforced: an {@link AuditEntry} structurally
 * cannot carry content — audit.ts drops non-allowlisted metadata keys,
 * truncates long strings and admits no free-text field — so merged output
 * adds nothing new to leak. This module copies entries verbatim and accepts
 * no other payload shape at all.
 */

import { PrivacyAuditLog, createMemoryAuditAdapter, type AuditEntry } from "./audit.js";

/** One app's exported ledger: entries verbatim plus the head its owner claims. */
export interface ExportedAuditChain {
  /** Non-empty app identifier; required so a merge result is always attributable. */
  appId: string;
  entries: AuditEntry[];
  /**
   * Hash of the final entry at export time (null for an empty ledger).
   * `mergeChains` verifies any supplied claim against the entries themselves,
   * so a chain whose declared head disagrees with its own tail is rejected
   * even when every link inside it still holds.
   */
  headHash: string | null;
}

export interface MergedAppChain {
  appId: string;
  entryCount: number;
  headHash: string | null;
  entries: AuditEntry[];
}

export interface InvalidAppChain {
  appId: string;
  reason: string;
}

export interface MergeReport {
  /** Chains that passed every check, one per valid app. */
  merged: MergedAppChain[];
  /** Chains that failed, with a human-readable reason naming the app. */
  invalid: InvalidAppChain[];
  /** appId → head hash for the VALID chains only; absent apps contributed nothing trustworthy. */
  heads: Record<string, string | null>;
}

/**
 * Exports a live ledger as a plain serialisable object.
 *
 * `appId` is supplied by the caller because the log itself does not know
 * which app it belongs to; an empty or blank id throws rather than merging
 * into an unattributable blob later. Entries come back as defensive copies,
 * so the exporter cannot be used to reach around the log's immutability.
 */
export function exportChain(log: PrivacyAuditLog, appId: string): ExportedAuditChain {
  if (typeof appId !== "string" || appId.trim().length === 0) {
    throw new Error("crossapp export: appId must be a non-empty string");
  }
  const entries = log.list();
  return {
    appId,
    entries,
    headHash: entries.length > 0 ? entries[entries.length - 1]!.hash : null,
  };
}

/**
 * Verifies one app's chain with audit.ts's own machinery: a fresh
 * `PrivacyAuditLog` is rebuilt over the exported entries and its
 * `verifyChain` walks sequence continuity, prevHash linkage and self-hash
 * integrity. Rebuilding rather than duplicating the walk guarantees the two
 * implementations can never drift apart.
 */
async function verifiesIndependently(entries: readonly AuditEntry[]): Promise<boolean> {
  const adapter = createMemoryAuditAdapter();
  await adapter.replaceAll([...entries]);
  const log = new PrivacyAuditLog(adapter);
  await log.load();
  return (await log.verifyChain()).valid;
}

function duplicateSeq(entries: readonly AuditEntry[]): number | null {
  const seen = new Set<number>();
  for (const entry of entries) {
    if (!Number.isInteger(entry.seq) || seen.has(entry.seq)) return Number(entry.seq);
    seen.add(entry.seq);
  }
  return null;
}

function lastHash(entries: readonly AuditEntry[]): string | null {
  return entries.length > 0 ? entries[entries.length - 1]!.hash : null;
}

/**
 * Merges independently exported per-app chains into one report.
 *
 * Per app, in order: the appId must be a non-empty string; entries must be an
 * array; sequence numbers must be unique within the chain; a supplied
 * `headHash` claim must equal the final entry's actual hash; and the chain
 * must validate under audit.ts's own verification. Any failure records the
 * app in `invalid` with a reason naming what broke — and nothing else: a bad
 * chain is quarantined, never partially merged, and never allowed to alter
 * how another app's chain is judged.
 */
export async function mergeChains(chains: readonly ExportedAuditChain[]): Promise<MergeReport> {
  const merged: MergedAppChain[] = [];
  const invalid: InvalidAppChain[] = [];
  const heads: Record<string, string | null> = {};
  const claimedApps = new Set<string>();

  for (const chain of chains) {
    const appId = typeof chain?.appId === "string" ? chain.appId : "";
    if (appId.trim().length === 0) {
      invalid.push({ appId: appId.length > 0 ? appId : "(missing)", reason: "appId must be a non-empty string" });
      continue;
    }
    if (claimedApps.has(appId)) {
      invalid.push({ appId, reason: `more than one chain submitted for "${appId}"` });
      continue;
    }
    claimedApps.add(appId);

    if (!Array.isArray(chain.entries)) {
      invalid.push({ appId, reason: "entries must be an array" });
      continue;
    }

    const dupeSeq = duplicateSeq(chain.entries);
    if (dupeSeq !== null) {
      invalid.push({ appId, reason: `duplicate seq ${String(dupeSeq)} within the chain` });
      continue;
    }

    const actualHead = lastHash(chain.entries);
    if (chain.headHash != null && chain.headHash !== actualHead) {
      invalid.push({ appId, reason: "declared head hash does not match the chain's final entry" });
      continue;
    }

    if (!(await verifiesIndependently(chain.entries))) {
      invalid.push({ appId, reason: "hash chain fails audit verification (broken linkage or self-hash)" });
      continue;
    }

    merged.push({ appId, entryCount: chain.entries.length, headHash: actualHead, entries: chain.entries.map((entry) => ({ ...entry })) });
    heads[appId] = actualHead;
  }

  return { merged, invalid, heads };
}
