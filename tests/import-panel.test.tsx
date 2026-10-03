/**
 * The import flow as a user experiences it: choose a file, map the columns,
 * preview the normalised events and the rejected rows, confirm, ingest, see
 * coverage — and revoke later.
 *
 * The load-bearing product rule is asserted directly: nothing is persisted,
 * stored or consented before the user confirms. Everything before the confirm
 * step is computed in memory against rows the engine has never seen.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ImportPanel } from "../src/ui/import/ImportPanel.js";
import { Pulse } from "../src/pulse.js";
import type { PulseEvent } from "../src/events/schema.js";

const CSV = [
  "date,hrs_slept,sleep_quality",
  "2024-03-05,7.5,4",
  "2024-03-06,6.0,3",
  "2024-03-07,8.25,5",
].join("\n");

function fileFor(text: string, name = "sleep.csv"): File {
  return new File([text], name, { type: "text/csv" });
}

/** Drops a file on the panel the way the drag/drop target receives one. */
async function dropFile(container: HTMLElement, file: File, expectStep = true): Promise<void> {
  const target = container.querySelector(".import__drop");
  expect(target).not.toBeNull();
  await act(async () => {
    fireEvent.drop(target!, { dataTransfer: { files: [file] } });
  });
  // The read resolves as a microtask; wait on the step change it produces
  // rather than assuming the render has already caught up.
  if (expectStep) {
    await waitFor(() => expect(screen.getByRole("heading", { name: "Map the columns" })).toBeTruthy());
  }
}

function pickFile(file: File): void {
  const input = screen.getByLabelText(/Choose a file/i) as HTMLInputElement;
  fireEvent.change(input, { target: { files: [file] } });
}

function eventsOf(pulse: Pulse): PulseEvent[] {
  return pulse.events();
}

describe("the CSV/JSON import flow", () => {
  let pulse: Pulse;

  beforeEach(() => {
    globalThis.localStorage?.clear();
    pulse = new Pulse({ timezone: "UTC", now: () => Date.parse("2026-01-10T00:00:00Z") });
  });

  afterEach(() => {
    cleanup();
  });

  it("offers both drag/drop and a file picker, and starts at step one", () => {
    render(<ImportPanel pulse={pulse} />);
    expect(screen.getByText("Choose file")).toBeTruthy();
    expect(screen.getByLabelText(/Choose a file/i)).toBeTruthy();
    expect(screen.getByText(/drop one here/i)).toBeTruthy();
  });

  it("inspects a dropped CSV and moves to the mapping step", async () => {
    const { container } = render(<ImportPanel pulse={pulse} />);
    await dropFile(container, fileFor(CSV));

    expect(screen.getByRole("heading", { name: "Map the columns" })).toBeTruthy();
    expect(screen.getAllByText(/3 rows/).length).toBeGreaterThan(0);
    // The suggested mapping is prefilled but never applied.
    const timestamp = screen.getByLabelText("Date / time column") as HTMLSelectElement;
    expect(timestamp.value).toBe("date");
  });

  it("reads a file through the picker as well as drag/drop", async () => {
    render(<ImportPanel pulse={pulse} />);
    await act(async () => {
      pickFile(fileFor(CSV));
    });
    await waitFor(() => expect(screen.getByRole("heading", { name: "Map the columns" })).toBeTruthy());
  });

  it("shows how each date value parses, and flags the ones that fail", async () => {
    const withBadDate = ["date,value", "2024-03-05,1", "not-a-date,2", "2024-03-07,3"].join("\n");
    const { container } = render(<ImportPanel pulse={pulse} />);
    await dropFile(container, fileFor(withBadDate));

    fireEvent.click(screen.getByRole("button", { name: /Preview the import/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Preview" })).toBeTruthy());
    // The rejected row is listed with its row number and reason.
    expect(screen.getAllByText(/rejected row/i).length).toBeGreaterThan(0);
  });

  it("persists nothing before the user confirms", async () => {
    const { container } = render(<ImportPanel pulse={pulse} />);
    await dropFile(container, fileFor(CSV));
    fireEvent.click(screen.getByRole("button", { name: /Preview the import/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Preview" })).toBeTruthy());

    // Nothing stored, nothing consented, no events.
    expect(eventsOf(pulse).length).toBe(0);
    expect(pulse.store.size).toBe(0);
    expect(pulse.consent.list().length).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Confirm" })).toBeTruthy());
    expect(eventsOf(pulse).length).toBe(0);
  });

  it("ingests on confirm and reports coverage", async () => {
    const { container } = render(<ImportPanel pulse={pulse} onDone={() => undefined} />);
    await dropFile(container, fileFor(CSV));
    fireEvent.click(screen.getByRole("button", { name: /Preview the import/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Preview" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Confirm" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Import \d+ rows/i }));

    await waitFor(() => expect(screen.getByRole("heading", { name: "Imported" })).toBeTruthy());
    expect(screen.getAllByText(/are now part of your evidence base/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Coverage:/i).length).toBeGreaterThan(0);
    // The engine actually holds the rows now, and consent was granted.
    await waitFor(() => expect(eventsOf(pulse).length).toBeGreaterThan(0));
    expect(pulse.consent.list().length).toBeGreaterThan(0);
  });

  it("previews the first rows as normalised events before importing", async () => {
    const { container } = render(<ImportPanel pulse={pulse} />);
    await dropFile(container, fileFor(CSV));
    fireEvent.click(screen.getByRole("button", { name: /Preview the import/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Preview" })).toBeTruthy());

    // The sample table shows the parsed timestamp and the metric values.
    expect(screen.getByText("First events")).toBeTruthy();
    expect(screen.getAllByText(/2024-03-05/).length).toBeGreaterThan(0);
  });

  it("names the columns it is ignoring", async () => {
    const withNotes = ["date,value,notes", "2024-03-05,1,free text here", "2024-03-06,2,more text"].join("\n");
    const { container } = render(<ImportPanel pulse={pulse} />);
    await dropFile(container, fileFor(withNotes));
    fireEvent.click(screen.getByRole("button", { name: /Preview the import/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Preview" })).toBeTruthy());
    expect(screen.getByText(/Ignored columns/i)).toBeTruthy();
  });

  it("lists the imported files and allows revoke and delete", async () => {
    const { container } = render(<ImportPanel pulse={pulse} />);
    await dropFile(container, fileFor(CSV));
    fireEvent.click(screen.getByRole("button", { name: /Preview the import/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Preview" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Confirm" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Import \d+ rows/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Imported" })).toBeTruthy());
    await waitFor(() => expect(eventsOf(pulse).length).toBeGreaterThan(0));

    const ledger = screen.getByRole("region", { name: /Imported files/i });
    const remove = within(ledger).getByRole("button", { name: /Remove and revoke/i });
    await act(async () => {
      fireEvent.click(remove);
    });

    // Revoking deletes the events and revokes the consent. The source id is
    // the import's own (`import-<fingerprint>`), not a shared `file-import`.
    await waitFor(() => expect(eventsOf(pulse).length).toBe(0));
    expect(pulse.consent.list().filter((grant) => grant.granted)).toEqual([]);
  });

  it("warns when the same file is presented again", async () => {
    const first = render(<ImportPanel pulse={pulse} />);
    await dropFile(first.container, fileFor(CSV));
    fireEvent.click(screen.getByRole("button", { name: /Preview the import/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Preview" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Confirm" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Import \d+ rows/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Imported" })).toBeTruthy());
    cleanup();

    // Presenting the identical file again must surface the duplicate.
    const second = render(<ImportPanel pulse={pulse} />);
    await dropFile(second.container, fileFor(CSV));
    fireEvent.click(screen.getByRole("button", { name: /Preview the import/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Preview" })).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Confirm" })).toBeTruthy());
    expect(screen.getByRole("alert").textContent).toMatch(/already imported/i);
  });

  it("announces step changes for screen readers", async () => {
    const { container } = render(<ImportPanel pulse={pulse} />);
    // Scoped to the live region: a busy line can add a second status role.
    const status = container.querySelector(".import__announce")!;
    expect(status.getAttribute("aria-live")).toBe("polite");
    await dropFile(container, fileFor(CSV));
    await waitFor(() => expect(status.textContent).toMatch(/Map columns/i));
  });

  it("keeps the engine honest about rejected rows rather than dropping them silently", async () => {
    const ragged = ["date,value", "2024-03-05,1", "2024-03-06,not-a-number", "2024-03-07,3"].join("\n");
    const { container } = render(<ImportPanel pulse={pulse} />);
    await dropFile(container, fileFor(ragged));
    fireEvent.click(screen.getByRole("button", { name: /Preview the import/i }));
    await waitFor(() => expect(screen.getByRole("heading", { name: "Preview" })).toBeTruthy());

    // The counts state both sides of the truth.
    expect(screen.getAllByText(/of 3 rows would import/i).length).toBeGreaterThan(0);
    const summary = screen.getAllByText(/rejected/i)[0]!;
    expect(summary.textContent).toMatch(/\d/);
  });
});

describe("the import panel's no-op safety", () => {
  it("does not touch the engine when a file has no rows", async () => {
    globalThis.localStorage?.clear();
    const pulse = new Pulse({ timezone: "UTC" });
    const { container } = render(<ImportPanel pulse={pulse} />);
    await dropFile(container, fileFor("date,value\n", "empty.csv"), false);

    expect(pulse.store.size).toBe(0);
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/no data rows/i));
    cleanup();
  });

  it("clears the local ledger between runs so tests are isolated", () => {
    const pulse = new Pulse({ timezone: "UTC" });
    render(<ImportPanel pulse={pulse} />);
    expect(screen.queryByRole("region", { name: /Imported files/i })).toBeNull();
    cleanup();
    void vi.restoreAllMocks();
  });
});
