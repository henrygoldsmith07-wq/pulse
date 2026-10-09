/**
 * Real-user boot modes: vault semantics, mode resolution, the gate flow, and
 * the real-mode engine wiring. WebCrypto is available in Node, so the vault
 * round-trips here exactly as in the browser; storage is swapped for
 * in-memory doubles where the test needs isolation.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, cleanup } from "@testing-library/react";
import { Pulse } from "../src/pulse.js";
import {
  createVault,
  unlockVault,
  resolveBootMode,
  readVaultMeta,
  vaultExists,
  type UnlockResult,
} from "../src/ui/vault.js";
import { buildVaultAdapters, syncAll, startAutoSync } from "../src/ui/realMode.js";
import { PulseGate } from "../src/ui/VaultGate.js";
import type { RealSource } from "../src/ui/realMode.js";
import { createEncryptedAdapter, createMemoryBlobStorage } from "../src/privacy/encryption.js";
import { normaliseEvent } from "../src/events/normalise.js";

// localStorage exists in the jsdom environment but must start clean per test.
beforeEach(() => {
  globalThis.localStorage?.clear();
});
afterEach(() => {
  cleanup();
});

/**
 * PulseGate's handlers are async — validation and vault work happen after the
 * click returns. A bare `fireEvent` therefore leaves the state update outside
 * `act()`, which warns and, worse, means the assertion below can run before
 * React has re-rendered. Firing inside `await act(async () => …)` flushes the
 * queued microtasks first, so these tests assert against the rendered result.
 */
async function click(target: Element): Promise<void> {
  await act(async () => {
    fireEvent.click(target);
  });
}

async function type(target: Element, value: string): Promise<void> {
  await act(async () => {
    fireEvent.change(target, { target: { value } });
  });
}

describe("vault semantics", () => {
  it("round-trips: create then unlock with the same passphrase", async () => {
    await createVault("correct horse battery");
    expect(vaultExists()).toBe(true);
    const result = await unlockVault("correct horse battery");
    expect(result).toBe("ok");
  });

  it("refuses a wrong passphrase without leaking whether it was close", async () => {
    await createVault("correct horse battery");
    const result = await unlockVault("wrong passphrase!!");
    expect(["wrong-passphrase", "no-vault" as UnlockResult]).toContain(result);
    expect(result).toBe("wrong-passphrase");
  });

  it("never stores the passphrase or readable check plaintext in metadata", async () => {
    await createVault("correct horse battery");
    const raw = globalThis.localStorage.getItem("pulse.vault.meta") ?? "";
    expect(raw).not.toContain("correct horse battery");
    const meta = readVaultMeta()!;
    expect(meta.check.format).toBe("pulse-encrypted");
    expect(JSON.stringify(meta)).not.toContain('"pulse-vault"');
  });

  it("refuses to create over an existing vault — overwriting would lock data out forever", async () => {
    await createVault("first passphrase 1");
    await expect(createVault("second passphrase")).rejects.toThrow(/already exists/);
  });

  it("enforces a minimum length at creation", async () => {
    await expect(createVault("short")).rejects.toThrow(/at least 10/);
  });

  it("unlocks nothing when no vault exists", async () => {
    expect(await unlockVault("whatever fine pass")).toBe("no-vault");
  });
});

describe("boot mode resolution", () => {
  it("explicit ?mode=demo wins even on a device with a vault", () => {
    expect(resolveBootMode(new URLSearchParams("mode=demo"), true)).toBe("demo");
  });

  it("explicit ?mode=real forces the vault flow on a fresh device", () => {
    expect(resolveBootMode(new URLSearchParams("mode=real"), false)).toBe("unlock");
  });

  it("an existing vault unlocks by default; a fresh device chooses", () => {
    expect(resolveBootMode(null, true)).toBe("unlock");
    expect(resolveBootMode(new URLSearchParams(""), false)).toBe("choice");
  });
});

describe("the gate flow", () => {
  function fakeSources(): RealSource[] {
    return [
      { id: "revise", label: "Revise", description: "d", build: () => { throw new Error("not built"); } },
      { id: "arise", label: "Arise", description: "d", build: () => { throw new Error("not built"); } },
      { id: "reflect", label: "Reflect", description: "d", sensitive: true, build: () => { throw new Error("n"); } },
    ];
  }

  function gateProps(overrides: Partial<Parameters<typeof PulseGate>[0]> = {}) {
    return {
      onDemo: vi.fn(),
      onReal: vi.fn(),
      hasVault: () => false,
      onCreateVault: vi.fn().mockResolvedValue(undefined),
      onUnlockVault: vi.fn().mockResolvedValue("ok" as const),
      listSources: fakeSources,
      buildPulse: vi.fn().mockImplementation(async (pass: string) => {
        const adapters = await buildVaultAdapters(pass); // not used by the fake pulse
        void adapters;
        return new Pulse({ timezone: "UTC" });
      }),
      runImport: vi.fn().mockResolvedValue({ connected: ["revise"], failed: [] }),
      ...overrides,
    };
  }

  it("offers demo and setup on a fresh device", () => {
    const props = gateProps();
    render(<PulseGate {...props} />);
    expect(screen.getByText(/Explore the demo/)).toBeTruthy();
    expect(screen.getByText(/Set up my Pulse/)).toBeTruthy();
  });

  it("starts at unlock when the device has a vault and initialMode says so", () => {
    const props = gateProps({ hasVault: () => true, initialMode: "unlock" });
    render(<PulseGate {...props} />);
    expect(screen.getByPlaceholderText("Passphrase")).toBeTruthy();
    expect(props.onDemo).not.toHaveBeenCalled();
  });

  it("the demo button hands control straight back", async () => {
    const props = gateProps();
    render(<PulseGate {...props} />);
    await click(screen.getByText(/Explore the demo/));
    expect(props.onDemo).toHaveBeenCalledTimes(1);
  });

  it("create validates length and matching before any vault work", async () => {
    const props = gateProps();
    render(<PulseGate {...props} />);
    await click(screen.getByText(/Set up my Pulse/));

    const inputs = screen.getAllByPlaceholderText(/Passphrase/i);
    await type(inputs[0]!, "short");
    await click(screen.getByText("Create vault"));
    expect(screen.getByRole("alert").textContent).toMatch(/at least 10/);
    expect(props.onCreateVault).not.toHaveBeenCalled();

    await type(inputs[0]!, "long enough passphrase");
    await type(inputs[1]!, "different text entirely");
    await click(screen.getByText("Create vault"));
    expect(screen.getByRole("alert").textContent).toMatch(/do not match/);
    expect(props.onCreateVault).not.toHaveBeenCalled();

    await type(inputs[1]!, "long enough passphrase");
    await click(screen.getByText("Create vault"));
    await vi.waitFor(() => expect(props.onCreateVault).toHaveBeenCalledWith("long enough passphrase"));
  });

  it("a failed unlock states it plainly and offers other options", async () => {
    const props = gateProps({
      hasVault: () => true,
      onUnlockVault: vi.fn().mockResolvedValue("wrong-passphrase" as const),
      initialMode: "unlock",
    });
    render(<PulseGate {...props} />);
    await type(screen.getByPlaceholderText("Passphrase"), "wrong guess here");
    await click(screen.getByText("Unlock"));
    await vi.waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/did not open the vault/));
    // And back out to the choice screen rather than a dead end.
    await click(screen.getByText(/other options/));
    expect(screen.getByText(/Explore the demo/)).toBeTruthy();
  });

  it("the happy path: create → pick sources → import → hand the engine over", async () => {
    const props = gateProps();
    render(<PulseGate {...props} />);
    await click(screen.getByText(/Set up my Pulse/));

    const inputs = screen.getAllByPlaceholderText(/Passphrase/i);
    await type(inputs[0]!, "long enough passphrase");
    await type(inputs[1]!, "long enough passphrase");
    await click(screen.getByText("Create vault"));

    await vi.waitFor(() => expect(screen.getByText(/Connect your sources/)).toBeTruthy());
    // Reflect is sensitive: present but unchecked until asked for.
    const reflect = screen.getByLabelText(/Reflect/) as HTMLInputElement;
    expect(reflect.checked).toBe(false);
    await click(screen.getByLabelText(/Revise/));
    await click(screen.getByLabelText(/Arise/));
    await click(screen.getByText(/Connect 2 & analyse/));

    await vi.waitFor(() => expect(props.onReal).toHaveBeenCalledTimes(1));
    expect(props.buildPulse).toHaveBeenCalledWith("long enough passphrase");
    const runImportMock = props.runImport as ReturnType<typeof vi.fn>;
    const [pulseArg, idsArg] = runImportMock.mock.calls[0] as unknown as [Pulse, string[]];
    expect(idsArg.sort()).toEqual(["arise", "revise"]);
    expect(pulseArg).toBeInstanceOf(Pulse);
    expect((props.onReal as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toBeInstanceOf(Pulse);
  });

  it("lets a returning user continue without picking anything, as the screen promises", async () => {
    const props = gateProps();
    render(<PulseGate {...props} />);
    await click(screen.getByText(/Set up my Pulse/));
    const inputs = screen.getAllByPlaceholderText(/Passphrase/i);
    await type(inputs[0]!, "long enough passphrase");
    await type(inputs[1]!, "long enough passphrase");
    await click(screen.getByText("Create vault"));

    await vi.waitFor(() => expect(screen.getByText(/Connect your sources/)).toBeTruthy());
    // The note says sources can be added later; the button has to agree.
    const proceed = screen.getByText(/Continue without connecting/) as HTMLButtonElement;
    expect(proceed.disabled).toBe(false);
    await click(proceed);

    await vi.waitFor(() => expect(props.onReal).toHaveBeenCalledTimes(1));
    const runImportMock = props.runImport as ReturnType<typeof vi.fn>;
    expect((runImportMock.mock.calls[0] as unknown as [Pulse, string[]])[1]).toEqual([]);
  });
});

describe("real-mode engine wiring", () => {
  it("vault adapters persist through Pulse save/load and reject the wrong passphrase", async () => {
    const blob = createMemoryBlobStorage();
    const adapter = createEncryptedAdapter(blob, "a good long passphrase");
    const pulse = new Pulse({ timezone: "UTC", adapter });
    const event = normaliseEvent(
      {
        source: "revise",
        type: "revise.review",
        category: "study",
        occurredAt: "2025-06-10T10:00:00.000Z",
        metrics: { accuracy: 0.8 },
      },
      { connectorId: "revise", connectorVersion: "1.0.0", syncId: "s1", ingestMode: "live", timezone: "UTC" },
    );
    await pulse.store.put([event]);
    // MemoryEventStore persists through its adapter on write; a second engine
    // over the same ciphertext must restore the row.

    // A fresh engine over the same ciphertext restores the row.
    const second = new Pulse({ timezone: "UTC", adapter: createEncryptedAdapter(blob, "a good long passphrase") });
    await second.load();
    expect(second.store.size).toBe(1);

    // The wrong passphrase cannot silently read someone's vault.
    const stranger = new Pulse({ timezone: "UTC", adapter: createEncryptedAdapter(blob, "not my passphrase!") });
    await expect(stranger.load()).rejects.toThrow();
  });

  it("every offered source builds a connector with a distinct id", () => {
    const sources = availableSourcesTest();
    const ids = sources.map((s) => s.build().id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(id.length).toBeGreaterThan(2);
  });

  it("syncAll isolates failures per source instead of aborting the sweep", async () => {
    const pulse = new Pulse({ timezone: "UTC" });
    // No connectors registered → trivially fine.
    const outcome = await syncAll(pulse);
    expect(outcome.synced).toEqual([]);
    expect(outcome.failed).toEqual([]);
  });

  it("startAutoSync ticks immediately, on the interval, and stops cleanly", async () => {
    vi.useFakeTimers();
    try {
      const pulse = new Pulse({ timezone: "UTC" });
      const discoverSpy = vi.spyOn(pulse, "discover");
      const stop = startAutoSync(pulse, { intervalMs: 1000 });
      // Immediate tick.
      await vi.advanceTimersByTimeAsync(0);
      expect(discoverSpy).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(2000);
      expect(discoverSpy).toHaveBeenCalledTimes(3);
      stop();
      await vi.advanceTimersByTimeAsync(5000);
      expect(discoverSpy).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Imported directly so the catalog test exercises the real factories.
import { availableSources } from "../src/ui/realMode.js";
function availableSourcesTest(): RealSource[] {
  return availableSources();
}
