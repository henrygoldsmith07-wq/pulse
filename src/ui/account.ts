/**
 * Google account and optional cross-device sync.
 *
 * Pulse is a privacy-first analytics engine, so the server it now has must not
 * become a place where personal data is readable. It is not: what is uploaded
 * is `exportKvBackup`'s dump of the local vault — whose values are ALREADY
 * ciphertext, because the vault stores them that way — sealed once more with
 * the vault passphrase into a single `EncryptedBlob`. The passphrase never
 * leaves the device, so the server, its database and any backup of it hold
 * something none of them can open.
 *
 * Reusing the existing backup/restore path rather than inventing a second
 * "all my data" shape is deliberate: one dump format, one restore, one set of
 * guarantees to keep correct.
 *
 * Conflict handling is a server-side compare-and-swap. A PUT declares the
 * remote version this device believes it is replacing, and the database
 * applies the change only if that version is still current.
 *
 * It used to be decided HERE: read `updated_at`, compare it locally, then send
 * an unconditional overwrite. That is a time-of-check/time-of-use race —
 * another device committing between the read and the write was silently
 * destroyed — and for an event history, silent data loss is the worst kind of
 * bug this product can have.
 *
 * The server still cannot compare two blobs it cannot read, so it does not
 * merge; it only refuses to overwrite a copy the writer has never seen.
 */
import { decryptJson, encryptJson, type EncryptedBlob } from "../privacy/encryption.js";
import {
  createBrowserKvDriver,
  exportKvBackup,
  importKvBackup,
  type KvBackup,
  type KvDriver,
} from "../events/idb.js";

/** The stores the real-mode vault keeps; mirrors createBrowserKvDriver's layout. */
const VAULT_STORES = ["meta", "blobs", "events", "cursors"] as const;
const VAULT_DB = "pulse-real-vault";

export interface AccountState {
  /** False when this deployment has no accounts configured at all. */
  available: boolean;
  user: { id: string; email: string; name?: string | null } | null;
}

const SIGNED_OUT: AccountState = { available: false, user: null };

export async function fetchAccount(): Promise<AccountState> {
  try {
    const response = await fetch("/api/auth/session", { headers: { accept: "application/json" } });
    if (!response.ok) return SIGNED_OUT;
    const body = (await response.json()) as AccountState;
    return { available: Boolean(body.available), user: body.user ?? null };
  } catch {
    // A plain Vite dev server has no API routes; "no accounts" is the right
    // answer there, not a broken screen.
    return SIGNED_OUT;
  }
}

export function startGoogleSignIn(): void {
  // A full navigation: the consent screen is Google's page, not ours.
  window.location.href = "/api/auth/google";
}

export async function signOut(): Promise<void> {
  await fetch("/api/auth/signout", { method: "POST" }).catch(() => undefined);
}

/**
 * The remote version token, or null when the account has no snapshot yet.
 *
 * This is the value a PUT must echo back as `expected_updated_at`.
 */
export async function remoteUpdatedAt(): Promise<string | null> {
  const response = await fetch("/api/sync", { headers: { accept: "application/json" } });
  if (!response.ok) return null;
  const body = (await response.json()) as { state?: { updated_at?: string } | null };
  return body.state?.updated_at ?? null;
}

export type SyncResult =
  | { status: "ok"; updatedAt: string }
  | { status: "empty" }
  | { status: "signed-out" }
  | { status: "unavailable"; message: string }
  | { status: "conflict"; remoteUpdatedAt: string | null }
  | { status: "error"; message: string };

function driverFor(driver?: KvDriver): KvDriver {
  return driver ?? createBrowserKvDriver(VAULT_DB);
}

/**
 * Seals this device's vault and uploads it.
 *
 * `expected` is the timestamp the caller believes is on the server; when the
 * server has moved on, the push is refused as a conflict rather than
 * overwriting a copy this device has never seen. `force` overwrites after the
 * user has been asked.
 */
export async function push(
  passphrase: string,
  expected: string | null,
  force = false,
  driver?: KvDriver,
): Promise<SyncResult> {
  if (!passphrase) return { status: "error", message: "Unlock the vault first." };
  try {
    // The version this device believes is on the server.
    //
    // `expected === null` means "I believe there is no snapshot yet", which the
    // server treats as create-if-absent. `force` re-reads the current version so
    // the write is still a conditional one — forcing is about ignoring the
    // user's data choice, not about giving up the compare-and-swap.
    const base = force ? await remoteUpdatedAt() : expected;
    const backup = await exportKvBackup(driverFor(driver), VAULT_STORES);
    const payload = await encryptJson(backup, passphrase);
    const response = await fetch("/api/sync", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        payload,
        version: backup.version,
        // The whole point of the protocol: this is the remote version the
        // snapshot was derived from, and the server writes only if it is still
        // current.
        expected_updated_at: base,
      }),
    });
    if (response.status === 401) return { status: "signed-out" };
    if (response.status === 503) {
      return { status: "unavailable", message: "Sync is not configured for this deployment." };
    }
    if (response.status === 409) {
      // Another device committed first. The server did NOT overwrite anything;
      // it reports the version now on the remote so the user can be told what
      // they would have replaced instead of losing it silently.
      const body = (await response.json().catch(() => ({}))) as { updated_at?: string | null };
      return { status: "conflict", remoteUpdatedAt: body.updated_at ?? null };
    }
    if (!response.ok) {
      const body = (await response.json().catch(() => ({}))) as { error?: string };
      return { status: "error", message: body.error ?? `Sync failed (${response.status})` };
    }
    const body = (await response.json()) as { updated_at: string };
    return { status: "ok", updatedAt: body.updated_at };
  } catch (error) {
    return { status: "error", message: (error as Error).message };
  }
}

/**
 * Downloads and restores this account's vault.
 *
 * A wrong passphrase is reported as such rather than as a sync failure — only
 * this device can tell those apart, and the difference matters to the user.
 */
export async function pull(passphrase: string, driver?: KvDriver): Promise<SyncResult> {
  if (!passphrase) return { status: "error", message: "Unlock the vault first." };
  try {
    const response = await fetch("/api/sync", { headers: { accept: "application/json" } });
    if (response.status === 401) return { status: "signed-out" };
    if (response.status === 503) {
      return { status: "unavailable", message: "Sync is not configured for this deployment." };
    }
    if (!response.ok) return { status: "error", message: `Sync failed (${response.status})` };

    const body = (await response.json()) as {
      state?: { payload: EncryptedBlob; updated_at: string } | null;
    };
    if (!body.state) return { status: "empty" };

    let backup: KvBackup;
    try {
      backup = await decryptJson<KvBackup>(body.state.payload, passphrase);
    } catch {
      return {
        status: "error",
        message: "Wrong passphrase for this account's synced vault, or the copy is corrupt.",
      };
    }
    await importKvBackup(driverFor(driver), backup);
    return { status: "ok", updatedAt: body.state.updated_at };
  } catch (error) {
    return { status: "error", message: (error as Error).message };
  }
}

/** Removes the account's copy from the server. This device keeps its vault. */
export async function deleteRemote(): Promise<SyncResult> {
  const response = await fetch("/api/sync", { method: "DELETE" });
  if (!response.ok) return { status: "error", message: `Delete failed (${response.status})` };
  return { status: "empty" };
}
