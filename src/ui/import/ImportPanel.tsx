/**
 * The "Connect your data" import flow.
 *
 * Choose a file → inspect it → map date/time and metric columns → choose
 * units → preview the normalised events → see the rows that would be rejected
 * → confirm → ingest → coverage result. Drag/drop and a file picker both.
 *
 * The product rule that shapes every screen here: nothing is persisted until
 * the user confirms. The inspection, the preview and the rejection list are
 * computed in memory against rows the engine has never seen; only the confirm
 * step registers a connector, grants consent and runs the sync. And because a
 * file can be imported twice by accident, the content fingerprint is checked
 * before the confirm is even offered.
 *
 * The flow is a numbered sequence with a visible position, operable by
 * keyboard alone, and every step is announced for screen readers.
 */

import React, { useCallback, useMemo, useRef, useState } from "react";
import type { Pulse } from "../../pulse.js";
import type { SourceId } from "../../events/schema.js";
import {
  createFileImportConnector,
  previewImport,
  type ImportMapping,
  type ImportPreview,
  type TabularRow,
} from "../../connectors/tabular.js";
import {
  UNIT_CHOICES,
  buildMapping,
  eventTypeFor,
  fingerprint,
  inspectFile,
  previewTimestamps,
  suggestMapping,
  summariseProblems,
  type FileInspection,
  type MappingSuggestion,
  type MappingState,
} from "./wizard.js";

const STEP_LABELS = [
  "Choose file",
  "Map columns",
  "Preview",
  "Confirm",
  "Done",
] as const;

interface StoredImport {
  sourceId: string;
  datasetName: string;
  fingerprint: string;
  importedAt: string;
  rowsAccepted: number;
  rowsRejected: number;
  firstEventAt: string | null;
  lastEventAt: string | null;
}

export interface ImportPanelProps {
  pulse: Pulse;
  /** Called after an import lands or is revoked, so the shell can refresh. */
  onDone?: () => void;
}

/**
 * Local record of what this device imported. Kept beside the vault rather than
 * inside it: it is a UI convenience (duplicate prevention and the revoke
 * list), and the authoritative record is the events themselves.
 */
const IMPORT_LEDGER_KEY = "pulse.imports";

function readLedger(): StoredImport[] {
  try {
    const raw = globalThis.localStorage?.getItem(IMPORT_LEDGER_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as StoredImport[]) : [];
  } catch {
    return [];
  }
}

function writeLedger(imports: readonly StoredImport[]): void {
  try {
    globalThis.localStorage?.setItem(IMPORT_LEDGER_KEY, JSON.stringify(imports));
  } catch {
    // Storage being unavailable must not break the import itself; the events
    // live in the vault regardless.
  }
}

export function ImportPanel({ pulse, onDone }: ImportPanelProps): React.JSX.Element {
  const [step, setStep] = useState(0);
  const [inspection, setInspection] = useState<FileInspection | null>(null);
  const [fileFingerprint, setFileFingerprint] = useState<string>("");
  const [suggestion, setSuggestion] = useState<MappingSuggestion | null>(null);
  const [state, setState] = useState<MappingState | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<StoredImport | null>(null);
  const [imports, setImports] = useState<StoredImport[]>(() => readLedger());
  const [dragging, setDragging] = useState(false);
  const [announcement, setAnnouncement] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);

  const alreadyImported = useMemo(() => {
    if (!fileFingerprint) return null;
    return imports.find((entry) => entry.fingerprint === fileFingerprint) ?? null;
  }, [fileFingerprint, imports]);

  const goto = useCallback((next: number, message: string) => {
    setStep(next);
    setAnnouncement(`${STEP_LABELS[next]}. ${message}`);
  }, []);

  const acceptText = useCallback(
    (text: string, filename: string) => {
      setError(null);
      const nextInspection = inspectFile(text, filename);
      const nextFingerprint = fingerprint(text);
      if (nextInspection.rows.length === 0) {
        setError("That file has no data rows. Export the file with a header row and at least one record.");
        return;
      }
      const nextSuggestion = suggestMapping(nextInspection);
      setInspection(nextInspection);
      setFileFingerprint(nextFingerprint);
      setSuggestion(nextSuggestion);
      setState({
        datasetName: nextSuggestion.datasetName,
        eventType: eventTypeFor(nextSuggestion.datasetName),
        category: nextSuggestion.category,
        timestampColumn: nextSuggestion.timestampColumn ?? "",
        timestampFormat: nextSuggestion.timestampFormat,
        assumedHour: 12,
        idColumn: nextSuggestion.idColumn,
        subjectColumn: nextSuggestion.subjectColumn,
        metrics: nextSuggestion.metrics,
        attributes: nextSuggestion.attributes,
      });
      goto(1, `${nextInspection.rowCount} rows found across ${nextInspection.columns.length} columns.`);
    },
    [goto],
  );

  const readFile = useCallback(
    (file: File) => {
      setBusy(`Reading ${file.name}…`);
      // A promise over FileReader rather than `file.text()`: File in some
      // test environments (jsdom) has no `text()`, while FileReader is present
      // everywhere the browser is. Wrapping it in a promise means the caller
      // sees one awaitable unit of work instead of a racy load event.
      const read = new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result ?? ""));
        reader.onerror = () => reject(reader.error ?? new Error(`Could not read ${file.name}.`));
        reader.readAsText(file);
      });
      void read
        .then((text) => {
          setBusy(null);
          acceptText(text, file.name);
        })
        .catch(() => {
          setBusy(null);
          setError(`Could not read ${file.name}.`);
        });
    },
    [acceptText],
  );

  const onFileChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      if (file) readFile(file);
    },
    [readFile],
  );

  const onDrop = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault();
      setDragging(false);
      const file = event.dataTransfer.files?.[0];
      if (file) readFile(file);
    },
    [readFile],
  );

  // --- mapping state helpers -------------------------------------------

  const patchState = useCallback((patch: Partial<MappingState>) => {
    setState((current) => (current ? { ...current, ...patch } : current));
  }, []);

  const patchMetric = useCallback((index: number, patch: Partial<MappingState["metrics"][number]>) => {
    setState((current) => {
      if (!current) return current;
      const metrics = current.metrics.map((metric, i) => (i === index ? { ...metric, ...patch } : metric));
      return { ...current, metrics };
    });
  }, []);

  const buildPreview = useCallback(() => {
    if (!inspection || !state) return;
    const { mapping, problems } = buildMapping(state);
    if (!mapping) {
      setError(problems.join(" "));
      return;
    }
    setError(null);
    const nextPreview = previewImport(inspection.rows, mapping, 8);
    setPreview(nextPreview);
    goto(2, `${nextPreview.accepted} of ${nextPreview.totalRows} rows would import.`);
  }, [inspection, state, goto]);

  const confirmImport = useCallback(async () => {
    if (!inspection || !state || !preview) return;
    const { mapping } = buildMapping(state);
    if (!mapping) return;

    const sourceId = `import-${fileFingerprint.slice(0, 12)}`;
    setBusy("Importing…");
    try {
      const connector = createFileImportConnector(inspection.rows, mapping as ImportMapping, { sourceId });
      pulse.registerConnector(connector);
      pulse.connect(sourceId as SourceId);
      const report = await pulse.sync(sourceId as SourceId, { mode: "backfill", timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" });

      const entry: StoredImport = {
        sourceId,
        datasetName: mapping.datasetName,
        fingerprint: fileFingerprint,
        importedAt: new Date().toISOString(),
        rowsAccepted: report.inserted,
        rowsRejected: report.rejected,
        firstEventAt: preview.firstEventAt,
        lastEventAt: preview.lastEventAt,
      };
      const nextLedger = [...imports.filter((item) => item.sourceId !== sourceId), entry];
      setImports(nextLedger);
      writeLedger(nextLedger);
      setResult(entry);
      goto(4, `${report.inserted} rows imported from ${mapping.datasetName}.`);
      onDone?.();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }, [inspection, state, preview, pulse, imports, fileFingerprint, goto, onDone]);

  const revokeImport = useCallback(
    async (sourceId: string) => {
      setBusy("Removing…");
      try {
        await pulse.forgetSource(sourceId as SourceId);
        const nextLedger = imports.filter((item) => item.sourceId !== sourceId);
        setImports(nextLedger);
        writeLedger(nextLedger);
        setAnnouncement("Import removed and its consent revoked.");
        onDone?.();
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        setBusy(null);
      }
    },
    [imports, pulse, onDone],
  );

  const problems = preview ? summariseProblems(preview.problems) : null;
  const timestampPreview =
    inspection && state && state.timestampColumn
      ? previewTimestamps(inspection.rows, state.timestampColumn, state.timestampFormat, state.assumedHour)
      : [];

  return (
    <section className="import" aria-labelledby="import-heading">
      <h2 id="import-heading">Connect your data</h2>
      <p className="muted">
        Import a CSV or JSON export. Nothing leaves this device, and nothing is stored until you confirm.
      </p>

      <ol className="import__steps" aria-label="Import progress">
        {STEP_LABELS.map((label, index) => (
          <li
            key={label}
            className={index === step ? "import__step import__step--active" : index < step ? "import__step import__step--done" : "import__step"}
            aria-current={index === step ? "step" : undefined}
          >
            <span className="import__step-number" aria-hidden="true">{index + 1}</span>
            {label}
          </li>
        ))}
      </ol>

      <p role="status" aria-live="polite" className="import__announce">
        {announcement}
      </p>

      {busy ? <p role="status" className="import__busy">{busy}</p> : null}
      {error ? (
        <p role="alert" className="import__error">
          {error}
        </p>
      ) : null}

      {step === 0 ? (
        <div
          className={dragging ? "import__drop import__drop--over" : "import__drop"}
          onDragOver={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
        >
          <p>
            <label htmlFor="import-file">Choose a file, or drop one here.</label>
          </p>
          <input
            id="import-file"
            ref={fileInput}
            type="file"
            accept=".csv,.json,text/csv,application/json"
            onChange={onFileChange}
          />
          <p className="muted">CSV and JSON. The header row names the columns; the first row of data is row 1.</p>
        </div>
      ) : null}

      {step === 1 && inspection && state ? (
        <div className="import__mapping">
          <h3>Map the columns</h3>
          <p className="muted">
            {inspection.rowCount} rows · {inspection.kind.toUpperCase()}
            {inspection.delimiter ? ` · delimiter ${JSON.stringify(inspection.delimiter)}` : ""}
          </p>
          {suggestion && suggestion.rationale.length > 0 ? (
            <details className="import__rationale">
              <summary>Why Pulse suggested this mapping</summary>
              <ul>
                {suggestion.rationale.map((entry) => (
                  <li key={entry}>{entry}</li>
                ))}
              </ul>
              <p className="muted">Everything below is a suggestion. Nothing is applied until you confirm.</p>
            </details>
          ) : null}
          {inspection.notes.map((note) => (
            <p key={note} className="import__note">
              {note}
            </p>
          ))}

          <div className="import__field">
            <label htmlFor="import-name">Dataset name</label>
            <input
              id="import-name"
              value={state.datasetName}
              onChange={(event) =>
                patchState({ datasetName: event.target.value, eventType: eventTypeFor(event.target.value) })
              }
            />
            <p className="muted">
              Stored as event type <code>{state.eventType}</code>
            </p>
          </div>

          <div className="import__field">
            <label htmlFor="import-timestamp">Date / time column</label>
            <select
              id="import-timestamp"
              value={state.timestampColumn}
              onChange={(event) => {
                const column = inspection.columns.find((entry) => entry.name === event.target.value);
                patchState({
                  timestampColumn: event.target.value,
                  ...(column?.timestampFormat ? { timestampFormat: column.timestampFormat } : {}),
                });
              }}
            >
              <option value="">Choose a column…</option>
              {inspection.columns.map((column) => (
                <option key={column.name} value={column.name}>
                  {column.name} ({column.inferred})
                </option>
              ))}
            </select>
          </div>

          <div className="import__field">
            <label htmlFor="import-format">Date format</label>
            <select
              id="import-format"
              value={state.timestampFormat}
              onChange={(event) => patchState({ timestampFormat: event.target.value as MappingState["timestampFormat"] })}
            >
              <option value="iso">ISO 8601 (2024-03-05T07:30:00Z)</option>
              <option value="date-only">Date only (2024-03-05)</option>
              <option value="epoch-ms">Epoch milliseconds</option>
              <option value="epoch-s">Epoch seconds</option>
            </select>
          </div>

          {timestampPreview.length > 0 ? (
            <div className="import__timestamp-preview">
              <h4>How those dates parse</h4>
              <table>
                <caption className="visually-hidden">Raw date values and how Pulse reads them</caption>
                <thead>
                  <tr>
                    <th scope="col">In the file</th>
                    <th scope="col">Read as</th>
                  </tr>
                </thead>
                <tbody>
                  {timestampPreview.map((entry, index) => (
                    <tr key={`${entry.raw}-${index}`}>
                      <td>{entry.raw}</td>
                      <td className={entry.parsed ? "" : "import__bad-value"}>
                        {entry.parsed ?? `✗ ${entry.error ?? "could not be read"}`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}

          <fieldset className="import__metrics">
            <legend>Metric columns</legend>
            {state.metrics.map((metric, index) => (
              <div key={`${metric.column}-${index}`} className="import__metric-row">
                <span className="import__metric-column">{metric.column}</span>
                <label>
                  Metric key
                  <input
                    value={metric.key}
                    onChange={(event) => patchMetric(index, { key: event.target.value })}
                  />
                </label>
                <label>
                  Unit
                  <select
                    value={metric.unit}
                    onChange={(event) => {
                      const choice = UNIT_CHOICES.find((entry) => entry.unit === event.target.value);
                      patchMetric(index, { unit: event.target.value as MappingState["metrics"][number]["unit"] });
                      if (choice) patchMetric(index, { ...(choice.scale !== undefined ? { scale: choice.scale } : { scale: undefined }) });
                    }}
                  >
                    {UNIT_CHOICES.map((choice) => (
                      <option key={choice.label} value={choice.unit}>
                        {choice.label}
                      </option>
                    ))}
                  </select>
                </label>
                {metric.scale !== undefined ? (
                  <span className="muted">converted ×{metric.scale}</span>
                ) : null}
                <label className="import__optional">
                  <input
                    type="checkbox"
                    checked={metric.optional ?? false}
                    onChange={(event) => patchMetric(index, { optional: event.target.checked })}
                  />
                  Optional
                </label>
              </div>
            ))}
          </fieldset>

          {inspection.columns.length > 0 ? (
            <div className="import__columns">
              <h4>Columns in the file</h4>
              <ul>
                {inspection.columns.map((column) => {
                  const used =
                    column.name === state.timestampColumn ||
                    state.metrics.some((metric) => metric.column === column.name) ||
                    state.attributes.some((attribute) => attribute.column === column.name) ||
                    column.name === state.subjectColumn ||
                    column.name === state.idColumn;
                  return (
                    <li key={column.name} className={used ? "" : "import__ignored-column"}>
                      {column.name} — {used ? "used" : "ignored"}
                      <span className="muted"> ({column.inferred}, {column.nonEmpty} values)</span>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}

          <div className="actions">
            <button type="button" onClick={() => goto(0, "Choose a different file.")}>
              Back
            </button>
            <button type="button" onClick={buildPreview} disabled={!state.timestampColumn}>
              Preview the import
            </button>
          </div>
        </div>
      ) : null}

      {step === 2 && preview ? (
        <div className="import__preview">
          <h3>Preview</h3>
          <p>
            <strong>{preview.accepted}</strong> of {preview.totalRows} rows would import.
            {preview.rejected > 0 ? ` ${preview.rejected} row(s) would be rejected.` : " No rows would be rejected."}
          </p>
          {preview.firstEventAt && preview.lastEventAt ? (
            <p className="muted">
              Covers {preview.firstEventAt.slice(0, 10)} to {preview.lastEventAt.slice(0, 10)}.
            </p>
          ) : null}

          <h4>First events</h4>
          <table>
            <caption className="visually-hidden">Normalised events the import would produce</caption>
            <tbody>
              {preview.sample.map((event, index) => (
                <tr key={index}>
                  <td>{String(event.occurredAt).slice(0, 19).replace("T", " ")}</td>
                  <td>{event.type}</td>
                  <td>
                    {Object.entries(event.metrics)
                      .map(([key, value]) => `${key} = ${typeof value === "number" ? value.toFixed(2) : String(value)}`)
                      .join(", ")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {preview.unmappedColumns.length > 0 ? (
            <p className="import__note">
              Ignored columns: {preview.unmappedColumns.join(", ")}. Nothing from them will be stored.
            </p>
          ) : null}
          {preview.emptyColumns.length > 0 ? (
            <p className="import__note">
              Mapped but empty everywhere: {preview.emptyColumns.join(", ")}.
            </p>
          ) : null}

          {problems && problems.total > 0 ? (
            <details className="import__problems">
              <summary>
                {problems.total} rejected row(s) and why
              </summary>
              <table>
                <caption className="visually-hidden">Rejected rows and their reasons</caption>
                <thead>
                  <tr>
                    <th scope="col">Row</th>
                    <th scope="col">Column</th>
                    <th scope="col">Reason</th>
                  </tr>
                </thead>
                <tbody>
                  {problems.listed.map((problem) => (
                    <tr key={`${problem.row}-${problem.column}-${problem.reason}`}>
                      <td>{problem.row}</td>
                      <td>{problem.column ?? "(row)"}</td>
                      <td>{problem.reason}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </details>
          ) : null}

          <div className="actions">
            <button type="button" onClick={() => goto(1, "Adjust the mapping.")}>
              Back
            </button>
            <button type="button" onClick={() => goto(3, "Confirm the import.")}>
              Continue
            </button>
          </div>
        </div>
      ) : null}

      {step === 3 && preview ? (
        <div className="import__confirm">
          <h3>Confirm</h3>
          <p>
            Import <strong>{preview.accepted}</strong> rows of {preview.datasetName} into Pulse? They stay on this device,
            feed the same analysis as any other source, and can be deleted at any time from Sources & privacy.
          </p>
          {alreadyImported ? (
            <p role="alert" className="import__error">
              This exact file was already imported on {alreadyImported.importedAt.slice(0, 10)}. Importing again would
              duplicate every row — Pulse will de-duplicate identical events, but the source will be counted twice in
              coverage.
            </p>
          ) : null}
          <div className="actions">
            <button type="button" onClick={() => goto(2, "Back to the preview.")}>
              Back
            </button>
            <button type="button" onClick={() => void confirmImport()}>
              {alreadyImported ? "Import again anyway" : `Import ${preview.accepted} rows`}
            </button>
          </div>
        </div>
      ) : null}

      {step === 4 && result ? (
        <div className="import__done">
          <h3>Imported</h3>
          <p>
            <strong>{result.rowsAccepted}</strong> rows from {result.datasetName} are now part of your evidence base.
            {result.rowsRejected > 0 ? ` ${result.rowsRejected} row(s) were rejected.` : ""}
          </p>
          {result.firstEventAt && result.lastEventAt ? (
            <p className="muted">
              Coverage: {result.firstEventAt.slice(0, 10)} to {result.lastEventAt.slice(0, 10)}.
            </p>
          ) : null}
          <p className="muted">
            Discovery runs over it automatically. If the import is shorter than a couple of weeks, Pulse will say so
            rather than publish a finding from too little data.
          </p>
          <div className="actions">
            <button type="button" onClick={() => goto(0, "Import another file.")}>
              Import another file
            </button>
          </div>
        </div>
      ) : null}

      {imports.length > 0 ? (
        <section className="import__ledger" aria-labelledby="import-ledger-heading">
          <h3 id="import-ledger-heading">Imported files</h3>
          <ul>
            {imports.map((entry) => (
              <li key={entry.sourceId}>
                <strong>{entry.datasetName}</strong>{" "}
                <span className="muted">
                  {entry.rowsAccepted} rows · imported {entry.importedAt.slice(0, 10)}
                </span>{" "}
                <button type="button" onClick={() => void revokeImport(entry.sourceId)}>
                  Remove and revoke
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </section>
  );
}

export type { StoredImport, MappingState, FileInspection, MappingSuggestion };
export type { TabularRow, ImportMapping, ImportPreview };
