/**
 * The encrypted local vault.
 *
 * A vault is one passphrase unlocking every persisted store: events, insight
 * history, causal library, recommendation outcomes, finding feedback. The
 * passphrase itself is never stored — the vault metadata holds only an
 * AES-GCM "check" blob of known plaintext, so unlocking means proving the
 * passphrase decrypts it. Wrong passphrase and tampered data are
 * deliberately indistinguishable (the cipher says so, not us).
 *
 * Kept free of React so the semantics are testable without a DOM.
 */

import { createEncryptedBlobAdapter, encryptJson } from "../privacy/encryption.js";
import type { EncryptedBlob } from "../privacy/encryption.js";

const VAULT_META_KEY = "pulse.vault.meta";
/** Known plaintext inside the check blob: decrypting it proves the passphrase. */
const VAULT_CHECK_PLAINTEXT = JSON.stringify({ kind: "pulse-vault", version: 1 });

export interface VaultMeta {
  version: 1;
  createdAt: string;
  check: EncryptedBlob;
}

export function readVaultMeta(): VaultMeta | null {
  try {
    const raw = globalThis.localStorage?.getItem(VAULT_META_KEY);
    return raw ? (JSON.parse(raw) as VaultMeta) : null;
  } catch {
    return null;
  }
}

export function vaultExists(): boolean {
  return readVaultMeta() !== null;
}

/** Creates the vault record. Throws if one already exists — overwriting would lock the old data out forever. */
export async function createVault(passphrase: string): Promise<void> {
  if (passphrase.length < 10) throw new Error("A passphrase needs at least 10 characters");
  if (readVaultMeta()) throw new Error("A vault already exists on this device");
  const check = await encryptJson(VAULT_CHECK_PLAINTEXT, passphrase);
  const meta: VaultMeta = { version: 1, createdAt: new Date().toISOString(), check };
  globalThis.localStorage?.setItem(VAULT_META_KEY, JSON.stringify(meta));
}

export type UnlockResult = "ok" | "wrong-passphrase" | "no-vault";

/** Proves the passphrase against the check blob without touching any data. */
export async function unlockVault(passphrase: string): Promise<UnlockResult> {
  const meta = readVaultMeta();
  if (!meta) return "no-vault";
  const probe = createEncryptedBlobAdapter<string>(
    {
      read: async () => JSON.stringify(meta.check),
      write: async () => {
        // The probe never writes; unlock is a read-only proof.
      },
    },
    passphrase,
  );
  try {
    const plain = await probe.load();
    return plain === VAULT_CHECK_PLAINTEXT ? "ok" : "wrong-passphrase";
  } catch {
    // decryptJson already refuses to distinguish wrong passphrase from
    // tampering; both land here and both mean "not unlocked".
    return "wrong-passphrase";
  }
}

/**
 * Decides how the app should start.
 *
 * Explicit intent wins: `?mode=demo` forces the synthetic user, `?mode=real`
 * forces the vault flow, whatever the device state. Otherwise an existing
 * vault unlocks; a fresh device chooses.
 */
export function resolveBootMode(
  search: URLSearchParams | null,
  hasVault: boolean,
): "demo" | "unlock" | "choice" {
  const requested = search?.get("mode");
  if (requested === "demo") return "demo";
  if (requested === "real") return "unlock";
  return hasVault ? "unlock" : "choice";
}
