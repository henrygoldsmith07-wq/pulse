import { describe, expect, it } from "vitest";
import { encryptJson, decryptJson } from "../src/privacy/encryption.js";
import {
  createMemoryKvDriver,
  exportKvBackup,
  importKvBackup,
  type KvBackup,
} from "../src/events/idb.js";

/**
 * Sync exists to move a vault between devices WITHOUT the server being able to
 * read it. These tests pin both halves: the sealed envelope carries no readable
 * content, and a round trip through it restores the vault exactly.
 */

/** Mirrors `isSealedPayload` in api/sync.js. */
function isSealedPayload(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const blob = value as Record<string, unknown>;
  return (
    blob.format === "pulse-encrypted" &&
    blob.version === 1 &&
    blob.algorithm === "AES-GCM" &&
    typeof blob.salt === "string" &&
    typeof blob.iv === "string" &&
    typeof blob.ciphertext === "string"
  );
}

const STORES = ["meta", "blobs", "events", "cursors"] as const;
const PASSPHRASE = "correct horse battery staple";

async function seededDriver() {
  const driver = createMemoryKvDriver();
  await driver.txn(["blobs"], "readwrite", async (txn) => {
    txn.put("blobs", "history", { ciphertext: "already-encrypted-by-the-vault" });
  });
  await driver.txn(["events"], "readwrite", async (txn) => {
    txn.put("events", "e1", { payload: "a-sensitive-observation" });
  });
  return driver;
}

describe("account sync envelope", () => {
  it("seals a vault dump into a blob the server cannot read", async () => {
    const backup = await exportKvBackup(await seededDriver(), STORES);
    const sealed = await encryptJson(backup, PASSPHRASE);

    const wire = JSON.stringify(sealed);
    // Nothing recognisable from the vault may survive into what is uploaded.
    expect(wire).not.toContain("a-sensitive-observation");
    expect(wire).not.toContain("already-encrypted-by-the-vault");
    expect(wire).not.toContain("pulse-kv-backup");
    expect(isSealedPayload(sealed)).toBe(true);
  });

  it("round-trips a vault onto a second device", async () => {
    const source = await seededDriver();
    const backup = await exportKvBackup(source, STORES);
    const sealed = await encryptJson(backup, PASSPHRASE);

    // The second device knows only the passphrase and the blob.
    const restored = await decryptJson<KvBackup>(sealed, PASSPHRASE);
    const target = createMemoryKvDriver();
    await importKvBackup(target, restored);

    const events = await target.getAll("events");
    expect(events).toContainEqual({ key: "e1", value: { payload: "a-sensitive-observation" } });
    const blobs = await target.getAll("blobs");
    expect(blobs).toContainEqual({
      key: "history",
      value: { ciphertext: "already-encrypted-by-the-vault" },
    });
  });

  it("cannot be opened with the wrong passphrase", async () => {
    const backup = await exportKvBackup(await seededDriver(), STORES);
    const sealed = await encryptJson(backup, PASSPHRASE);
    await expect(decryptJson(sealed, "not the passphrase")).rejects.toThrow();
  });

  it("rejects an unsealed payload at the server boundary", async () => {
    // A client bug that skipped encryption must not be able to put vault
    // contents in the database. This is the check that stops it.
    const backup = await exportKvBackup(await seededDriver(), STORES);
    expect(isSealedPayload(backup)).toBe(false);
    expect(isSealedPayload(null)).toBe(false);
    expect(isSealedPayload({ format: "pulse-encrypted", version: 1 })).toBe(false);
    expect(
      isSealedPayload({
        format: "something-else",
        version: 1,
        algorithm: "AES-GCM",
        salt: "s",
        iv: "i",
        ciphertext: "c",
      }),
    ).toBe(false);
  });
});
