/**
 * The record cipher's key must survive a reload.
 *
 * The defect this pins: `createRecordCipher` minted a fresh salt on every call,
 * so the second open derived a different key and every record written before it
 * failed AES-GCM authentication — the store reported the vault as corrupt and
 * skipped the lot. The ciphertext was never damaged; only the key was wrong.
 *
 * What a user saw was "N persisted record(s) failed the integrity check and
 * were skipped" over a perfectly good vault — the one message in the product
 * that is supposed to mean tampering, printed at a user who had simply closed
 * the tab and come back.
 *
 * The salt is now minted once, persisted in meta and reused, and records that
 * still name an older per-session salt stay readable through the fallback.
 */

import { describe, it, expect } from "vitest";
import { buildVaultAdapters, type VaultAdapters } from "../src/ui/realMode.js";
import { createMemoryKvDriver, readMetaValue } from "../src/events/idb.js";
import { createRecordCipher } from "../src/privacy/encryption.js";
import { normaliseEvent } from "../src/events/normalise.js";
import type { PulseEvent } from "../src/events/schema.js";

const PASSPHRASE = "a long vault passphrase";

function event(date: string, key: string): PulseEvent {
  return normaliseEvent(
    {
      source: "revise",
      type: "revise.review",
      category: "study",
      occurredAt: `${date}T10:00:00.000Z`,
      metrics: { accuracy: 0.8 },
      attributes: { studyTag: key },
    },
    { connectorId: "revise", connectorVersion: "1.0.0", syncId: "s1", ingestMode: "live", timezone: "UTC" },
  );
}

/**
 * `VaultAdapters.events` is deliberately typed as a structural stand-in, so the
 * two methods these tests drive are named here rather than reached through it.
 */
function eventStore(adapters: VaultAdapters) {
  return adapters.events as unknown as {
    putEvents(events: readonly PulseEvent[]): Promise<void>;
    loadAll(): Promise<{ events: PulseEvent[]; corrupted: { store: string; key: string }[] }>;
  };
}

describe("the vault's record key survives a reload", () => {
  it("mints the salt once and reuses it on the next open", async () => {
    const kv = createMemoryKvDriver();
    await buildVaultAdapters(PASSPHRASE, { driver: kv });
    const first = await readMetaValue<string>(kv, "vault-salt");
    expect(first).toBeTruthy();

    await buildVaultAdapters(PASSPHRASE, { driver: kv });
    expect(await readMetaValue<string>(kv, "vault-salt")).toBe(first);
  });

  it("reads back events written by the previous session, and calls none of them corrupt", async () => {
    const kv = createMemoryKvDriver();
    const before = await buildVaultAdapters(PASSPHRASE, { driver: kv });
    await eventStore(before).putEvents([event("2026-08-01", "keep"), event("2026-08-02", "keep-too")]);

    // The reload: a second engine over the same vault, as a closed tab reopens.
    const after = await buildVaultAdapters(PASSPHRASE, { driver: kv });
    const loaded = await eventStore(after).loadAll();

    expect(loaded.corrupted).toEqual([]);
    expect(loaded.events.map((row) => row.attributes.studyTag).sort()).toEqual(["keep", "keep-too"]);
  });

  it("still reads a record that names an older per-session salt", async () => {
    // Exactly what the pre-fix build wrote: one salt per session, recorded in
    // the blob and ignored by the reader on the way back in. Dropping these
    // would turn a fixed bug into permanent data loss for anyone who already
    // had a vault.
    const legacy = await createRecordCipher(PASSPHRASE);
    const payload = await legacy.encrypt({ hello: "old vault" });

    const reopened = await createRecordCipher(PASSPHRASE);
    expect(await reopened.decrypt<{ hello: string }>(payload)).toEqual({ hello: "old vault" });
  });

  it("still refuses a wrong passphrase — the fallback is not a skeleton key", async () => {
    const cipher = await createRecordCipher(PASSPHRASE);
    const payload = await cipher.encrypt({ secret: 1 });

    const wrong = await createRecordCipher("a different passphrase");
    await expect(wrong.decrypt(payload)).rejects.toThrow(/wrong passphrase/);
  });
});
