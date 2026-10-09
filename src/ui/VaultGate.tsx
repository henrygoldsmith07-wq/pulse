/**
 * The gate between opening Pulse and seeing an analysis.
 *
 * Two honest doors:
 *  - REAL: create or unlock this device's encrypted vault, choose which
 *    sibling apps may feed it, watch the first import land, then enter the
 *    analysis over real history.
 *  - DEMO: the synthetic benchmark user, clearly labelled, one click away.
 *
 * Every engine operation arrives via props so the flow is testable without
 * WebCrypto, storage or network; the defaults are the real implementations.
 */

import { useRef, useState } from "react";
import type { Pulse } from "../pulse.js";
import {
  createVault,
  unlockVault,
  type UnlockResult,
} from "./vault.js";
import { availableSources, createRealPulse, importSources, type ImportProgress, type RealSource } from "./realMode.js";

export interface PulseGateProps {
  /** Switches the whole boot to the synthetic demo user. */
  onDemo: () => void;
  /** The real engine finished its first sync and analysis; render the app. */
  onReal: (pulse: Pulse) => void;
  /** Starting screen; when omitted the device decides — vault unlocks, fresh device chooses. */
  initialMode?: "choice" | "unlock";
  // --- injectable operations (defaults are the real ones) ---
  hasVault?: () => boolean;
  onCreateVault?: (passphrase: string) => Promise<void>;
  onUnlockVault?: (passphrase: string) => Promise<UnlockResult>;
  listSources?: () => RealSource[];
  buildPulse?: (passphrase: string) => Promise<Pulse>;
  runImport?: typeof importSources;
}

const MIN_PASSPHRASE = 10;

export function PulseGate(props: PulseGateProps) {
  const {
    onDemo,
    onReal,
    hasVault = vaultExistsDefault,
    onCreateVault = createVault,
    onUnlockVault = unlockVault,
    listSources = availableSources,
    buildPulse = createRealPulse,
    runImport = importSources,
  } = props;

  const startPhase: Phase =
    props.initialMode ?? (hasVault() ? "unlock" : "choice");

  const [phase, setPhase] = useState<Phase>(startPhase);
  const [passphrase, setPassphrase] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const chosen = useRef<Set<string>>(new Set());
  const importDays = useRef(365);
  const heldPassphrase = useRef<string | null>(null);
  const [progress, setProgress] = useState<ImportProgress[]>([]);

  async function submitCreate(): Promise<void> {
    setError(null);
    if (passphrase.length < MIN_PASSPHRASE) {
      setError(`A passphrase needs at least ${MIN_PASSPHRASE} characters.`);
      return;
    }
    if (passphrase !== confirm) {
      setError("The two passphrases do not match.");
      return;
    }
    setBusy(true);
    try {
      await onCreateVault(passphrase);
      heldPassphrase.current = passphrase;
      clearEntry();
      setPhase("sources");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  async function submitUnlock(): Promise<void> {
    setError(null);
    setBusy(true);
    try {
      const result = await onUnlockVault(passphrase);
      if (result !== "ok") {
        setError("That passphrase did not open the vault.");
        return;
      }
      heldPassphrase.current = passphrase;
      clearEntry();
      setPhase("sources");
    } finally {
      setBusy(false);
    }
  }

  async function submitImport(): Promise<void> {
    const pass = heldPassphrase.current;
    if (!pass) {
      setError("The vault locked unexpectedly — unlock again.");
      setPhase(hasVault() ? "unlock" : "choice");
      return;
    }
    setBusy(true);
    try {
      const pulse = await buildPulse(pass);
      const ids = [...chosen.current];
      await runImport(pulse, ids, {
        days: importDays.current,
        onProgress: (p) =>
          setProgress((prev) => {
            const rest = prev.filter((row) => row.id !== p.id);
            return [...rest, p].sort((a, b) => a.id.localeCompare(b.id));
          }),
      });
      // First analysis over whatever actually arrived — including zero rows
      // from a fresh install, which is a valid state, not a failure.
      pulse.discover();
      onReal(pulse);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  }

  function clearEntry(): void {
    setPassphrase("");
    setConfirm("");
  }

  function toggleSource(id: string): void {
    const next = new Set(chosen.current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    chosen.current = next;
    forceRender();
  }

  const [, setTick] = useState(0);
  const forceRender = (): void => setTick((t) => t + 1);

  if (phase === "choice") {
    return (
      <div className="gate" role="main">
        <h1 className="gate__title">Open Pulse</h1>
        <p className="gate__lede">
          Everything runs in this browser and at rest is encrypted under your passphrase.
        </p>
        <div className="gate__cards">
          <button type="button" className="gate__card gate__card--primary" onClick={() => setPhase("create")}>
            <span className="gate__card-title">Set up my Pulse</span>
            <span className="gate__card-sub">
              Create an encrypted vault, connect your apps, analyse your own history.
            </span>
          </button>
          <button type="button" className="gate__card" onClick={onDemo}>
            <span className="gate__card-title">Explore the demo</span>
            <span className="gate__card-sub">
              A synthetic benchmark person with planted effects. Nothing about you is recorded.
            </span>
          </button>
        </div>
      </div>
    );
  }

  if (phase === "create" || phase === "unlock") {
    const creating = phase === "create";
    return (
      <div className="gate" role="main">
        <h1 className="gate__title">{creating ? "Create your vault" : "Unlock your vault"}</h1>
        <p className="gate__lede">
          {creating
            ? "One passphrase encrypts everything Pulse stores. It never leaves this device, and it cannot be recovered — lose it and the vault stays sealed."
            : "Enter the passphrase that created this vault."}
        </p>
        <form
          className="gate__form"
          onSubmit={(e) => {
            e.preventDefault();
            void (creating ? submitCreate() : submitUnlock());
          }}
        >
          <input
            className="gate__input"
            type="password"
            autoComplete={creating ? "new-password" : "current-password"}
            placeholder="Passphrase"
            value={passphrase}
            onChange={(e) => setPassphrase(e.target.value)}
            autoFocus
          />
          {creating && (
            <input
              className="gate__input"
              type="password"
              autoComplete="new-password"
              placeholder="Repeat passphrase"
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
            />
          )}
          {error && (
            <p className="gate__error" role="alert">
              {error}
            </p>
          )}
          <button className="gate__submit" type="submit" disabled={busy || passphrase.length === 0}>
            {busy ? "Working…" : creating ? "Create vault" : "Unlock"}
          </button>
        </form>
        {!creating && (
          <button type="button" className="gate__link" onClick={() => setPhase("choice")}>
            This is not my device — other options
          </button>
        )}
      </div>
    );
  }

  if (phase === "sources") {
    const sources = listSources();
    return (
      <div className="gate" role="main">
        <h1 className="gate__title">Connect your sources</h1>
        <p className="gate__lede">
          Pulse reads these apps from this browser. A source you skip can be connected later; Reflect stays off unless
          you ask for it, because it carries free text.
        </p>
        <ul className="gate__sources">
          {sources.map((source) => (
            <li key={source.id}>
              <label className="gate__source">
                {/* Controlled by `chosen`, which lives in a ref so the
                    force-render below is what repaints the list. Passing
                    `defaultChecked` as well would make this both controlled
                    and uncontrolled at once, which React warns about and
                    which leaves the box showing the wrong state. */}
                <input
                  type="checkbox"
                  checked={chosen.current.has(source.id)}
                  onChange={() => toggleSource(source.id)}
                />
                <span className="gate__source-label">{source.label}</span>
                <span className="gate__source-desc">{source.description}</span>
                {source.sensitive && <span className="gate__badge">sensitive</span>}
              </label>
            </li>
          ))}
        </ul>
        <label className="gate__days">
          Import history{" "}
          <input
            type="number"
            min={14}
            max={730}
            defaultValue={365}
            onChange={(e) => {
              importDays.current = Number(e.target.value) || 365;
            }}
          />{" "}
          days back
        </label>
        {progress.length > 0 && (
          <ul className="gate__progress">
            {progress.map((row) => (
              <li key={row.id} className={`gate__progress-row gate__progress-row--${row.state}`}>
                {row.id}: {row.state}
                {row.detail ? ` — ${row.detail}` : ""}
              </li>
            ))}
          </ul>
        )}
        {error && (
          <p className="gate__error" role="alert">
            {error}
          </p>
        )}
        <button className="gate__submit" type="button" disabled={busy} onClick={() => void submitImport()}>
          {busy
            ? "Connecting…"
            : chosen.current.size === 0
              ? "Continue without connecting"
              : `Connect ${chosen.current.size} & analyse`}
        </button>
        {/* Picking nothing is a real choice: a returning user's sources are
            already connected in the vault, and a new one can add sources from
            Settings. Disabling the button here stranded both. */}
        <p className="gate__note">You can also continue with none connected and add sources later.</p>
      </div>
    );
  }

  // Unreachable; every phase above returns.
  return null;
}

function vaultExistsDefault(): boolean {
  // Imported lazily-by-value through props default; direct import would make
  // the module read storage at evaluation time in tests.
  return globalThis.localStorage?.getItem("pulse.vault.meta") != null;
}

type Phase = "choice" | "create" | "unlock" | "sources";
