/**
 * Google account and cross-device sync.
 *
 * The section hides itself entirely unless the deployment has accounts
 * configured — offering a sign-in button that cannot work would be worse than
 * offering nothing.
 *
 * Sync is opt-in per action, never automatic. Nothing is uploaded because you
 * signed in; something is uploaded when you press the button, sealed with your
 * vault passphrase on this device first. The passphrase is asked for here
 * rather than held in app state: it is needed only for these two actions.
 */

import { useEffect, useState } from "react";
import {
  deleteRemote,
  fetchAccount,
  pull,
  push,
  remoteUpdatedAt,
  signOut,
  startGoogleSignIn,
  type AccountState,
} from "./account.js";

/** Google's four-colour "G", inlined so the button needs no network image. */
function GoogleMark(): React.JSX.Element {
  return (
    <svg width="16" height="16" viewBox="0 0 18 18" aria-hidden="true">
      <path fill="#4285F4" d="M17.64 9.2c0-.64-.06-1.25-.16-1.84H9v3.48h4.84a4.14 4.14 0 0 1-1.8 2.72v2.26h2.92c1.7-1.57 2.68-3.88 2.68-6.62Z" />
      <path fill="#34A853" d="M9 18c2.43 0 4.47-.8 5.96-2.18l-2.92-2.26c-.81.54-1.84.86-3.04.86-2.34 0-4.32-1.58-5.03-3.7H.96v2.33A9 9 0 0 0 9 18Z" />
      <path fill="#FBBC05" d="M3.97 10.72a5.41 5.41 0 0 1 0-3.44V4.95H.96a9 9 0 0 0 0 8.1l3.01-2.33Z" />
      <path fill="#EA4335" d="M9 3.58c1.32 0 2.5.45 3.44 1.35l2.58-2.58C13.46.89 11.43 0 9 0A9 9 0 0 0 .96 4.95l3.01 2.33C4.68 5.16 6.66 3.58 9 3.58Z" />
    </svg>
  );
}

export function AccountSettingsSection(): React.JSX.Element | null {
  const [account, setAccount] = useState<AccountState>({ available: false, user: null });
  const [passphrase, setPassphrase] = useState("");
  const [knownRemote, setKnownRemote] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const next = await fetchAccount();
      if (!alive) return;
      setAccount(next);
      if (next.user) {
        const at = await remoteUpdatedAt().catch(() => null);
        if (alive) setKnownRemote(at);
      }
    })();
    return () => {
      alive = false;
    };
  }, []);

  // The OAuth callback returns with ?signin=…; report it once, then clean the
  // URL so a refresh does not repeat the message.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const outcome = params.get("signin");
    if (!outcome) return;
    setStatus(
      outcome === "ok"
        ? "Signed in."
        : outcome === "cancelled"
          ? "Sign-in cancelled."
          : "Sign-in failed. Please try again.",
    );
    params.delete("signin");
    params.delete("reason");
    const query = params.toString();
    window.history.replaceState({}, "", window.location.pathname + (query ? `?${query}` : ""));
  }, []);

  if (!account.available) return null;

  async function upload(force = false): Promise<void> {
    setBusy(true);
    setStatus(null);
    const result = await push(passphrase, knownRemote, force);
    setBusy(false);
    if (result.status === "ok") {
      setKnownRemote(result.updatedAt);
      setStatus("Uploaded. The server holds ciphertext it cannot read.");
      return;
    }
    if (result.status === "conflict") {
      // Never overwrite a copy this device has not seen without asking.
      const when = result.remoteUpdatedAt
        ? new Date(result.remoteUpdatedAt).toLocaleString()
        : "unknown";
      if (window.confirm(`Another device uploaded at ${when}. Overwrite it with this device's vault?`)) {
        await upload(true);
        return;
      }
      setStatus("Left the other device's copy alone.");
      return;
    }
    setStatus("message" in result ? result.message : "Sync failed.");
  }

  async function download(): Promise<void> {
    if (!window.confirm("Restore this account's vault onto this device? Existing entries with the same keys are overwritten.")) return;
    setBusy(true);
    setStatus(null);
    const result = await pull(passphrase);
    setBusy(false);
    if (result.status === "ok") {
      setKnownRemote(result.updatedAt);
      setStatus("Restored. Reload to read the restored vault.");
      return;
    }
    if (result.status === "empty") {
      setStatus("Nothing has been uploaded for this account yet.");
      return;
    }
    setStatus("message" in result ? result.message : "Sync failed.");
  }

  return (
    <section className="settings__section" aria-labelledby="settings-account-heading">
      <h2 id="settings-account-heading">Account &amp; sync</h2>
      <p className="muted">
        Optional. Signing in lets one account carry your vault between devices. Everything is
        sealed with your vault passphrase on this device before it is uploaded — the server stores
        ciphertext it cannot read, and the passphrase is never sent. Lose the passphrase and the
        synced copy is unrecoverable.
      </p>

      {account.user ? (
        <>
          <p className="muted">
            Signed in as <strong>{account.user.email}</strong>
            {knownRemote
              ? ` — last upload ${new Date(knownRemote).toLocaleString()}`
              : " — nothing uploaded yet"}
            .
          </p>
          <label>
            Vault passphrase
            <input
              type="password"
              value={passphrase}
              onChange={(event) => setPassphrase(event.target.value)}
              autoComplete="current-password"
              placeholder="the passphrase that unlocks your vault"
            />
          </label>
          <div className="settings__actions">
            <button type="button" onClick={() => void upload()} disabled={busy || !passphrase}>
              Upload this device
            </button>
            <button type="button" onClick={() => void download()} disabled={busy || !passphrase}>
              Restore from account
            </button>
            <button
              type="button"
              onClick={async () => {
                await signOut();
                setAccount({ ...account, user: null });
                setKnownRemote(null);
                setPassphrase("");
                setStatus("Signed out. Your vault stays on this device.");
              }}
            >
              Sign out
            </button>
            <button
              type="button"
              onClick={async () => {
                if (!window.confirm("Delete the synced copy from the server? This device keeps its vault.")) return;
                await deleteRemote();
                setKnownRemote(null);
                setStatus("Removed the synced copy from the server.");
              }}
            >
              Delete synced copy
            </button>
          </div>
        </>
      ) : (
        <button type="button" onClick={startGoogleSignIn}>
          <GoogleMark /> Continue with Google
        </button>
      )}

      {status ? <p role="status" className="muted">{status}</p> : null}
    </section>
  );
}
