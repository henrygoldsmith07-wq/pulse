#!/usr/bin/env node
/**
 * Targeted mutation testing for Pulse's EVIDENCE GUARDS.
 *
 * WHY THESE LINES SPECIFICALLY
 * ----------------------------
 * Every mutant below sits on a guard that gates whether a statistical claim
 * is published to the user: retention thresholds (does the effect survive
 * adjustment/outliers/time blocks?), suspicion thresholds (negative controls,
 * leakage), the minimum-effect floor, the family-correction level, BH's
 * monotonicity walk, the observational confidence cap, the search-size
 * penalty and the causal-language ban. These are the lines that stand
 * between noisy personal data and a confident sentence on screen. If one of
 * them silently flips during a refactor or an optimisation pass, the suite
 * must notice immediately. A surviving mutant means NO test pins that guard
 * today - exactly the gap this script exists to surface.
 *
 * HOW IT WORKS
 * ------------
 * For each mutant: verify its `find` string occurs EXACTLY ONCE in the target
 * file -> save the original bytes -> apply the replacement -> run the focused
 * vitest selection named in `expectFailuresIn` -> restore the original bytes
 * ALWAYS (try/finally) and verify byte-identical. A green BASELINE run of the
 * same selection happens before mutating, so a kill is never vacuous.
 *
 *   KILLED    = at least one selected test failed under mutation (good).
 *   SURVIVED  = the suite stayed green under mutation = test gap. Report it;
 *               never weaken tests to convert a survivor into a kill.
 *
 * HOW TO EXTEND
 * -------------
 * Add an entry to MUTANTS below:
 *   { name, file, find, replaceWith, expectFailuresIn }
 *   - `find` must be copied VERBATIM from source and occur once (enforced).
 *     "\n" inside your entry is translated to the file's real EOL (CRLF-safe).
 *   - expectFailuresIn entries are "tests/x.test.ts", or
 *     { file, test: "<fragment>" } where fragment goes to vitest `-t`, so one
 *     case runs instead of a whole file. Pick the SMALLEST selection you
 *     believe pins the guard; a wrong belief surfaces as a survivor.
 *   - Mutate behaviour (thresholds, operators, conjunctions), not formatting.
 *
 * CI: runs MANUALLY ONLY (workflow_dispatch; see .github/workflows/pulse.yml),
 * never on the PR-critical path - a sweep costs minutes, not seconds.
 *
 * Usage: node scripts/mutation-check.mjs [--only <name-substring>]
 * Exit codes: 0 all killed | 1 survivor(s) exist | 2 setup/safety failure
 * (bad find-string, red baseline, timeout, restore mismatch).
 */

import { exec } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PER_RUN_TIMEOUT_MS = 240_000;
const MAX_BUFFER = 64 * 1024 * 1024;

const MUTANTS = [
  {
    name: "outlier-retention-floor-lifted",
    file: "src/statistics/safeguards.ts",
    // outlierSensitivity: stability verdict after MAD-based outlier removal.
    // Statement-deletion style: the conjunction collapses to always-true,
    // so outlier-driven instability can never mark a comparison unstable.
    find: "stable: sameDirection && retention >= (options.retentionThreshold ?? 0.67),",
    replaceWith: "stable: true,",
    expectFailuresIn: [
      { file: "tests/statistics-safeguards.test.ts", test: "depends on outliers or a time block" },
    ],
  },
  {
    name: "block-stability-floor-lifted",
    file: "src/statistics/safeguards.ts",
    // effectStability: per-time-block retention gate. 0.67 -> 1.01 makes even
    // a perfectly stable effect read as unstable (and anything real worse).
    find: "stable: directionAgreement && minimumRetention >= (options.retentionThreshold ?? 0.67),",
    replaceWith: "stable: directionAgreement && minimumRetention >= (options.retentionThreshold ?? 1.01),",
    expectFailuresIn: [
      { file: "tests/statistics-safeguards.test.ts", test: "depends on outliers or a time block" },
    ],
  },
  {
    name: "stratified-retention-operator-flipped",
    file: "src/discovery/confounders.ts",
    // stratifiedEffect survival clause: >= -> <= inverts which adjusted
    // effects count as "the confounder did not explain it".
    find: "Math.abs(adjustedDifference) >= Math.abs(rawDifference) * 0.67",
    replaceWith: "Math.abs(adjustedDifference) <= Math.abs(rawDifference) * 0.67",
    expectFailuresIn: [
      { file: "tests/discovery.test.ts", test: "preserves a genuine effect under stratification" },
    ],
  },
  {
    name: "holdout-split-fraction-default-inflated",
    file: "src/statistics/safeguards.ts",
    // independentHoldoutPeriods: default holdout share 0.2 -> 2 demands a
    // holdout twice the size of the whole history, collapsing every split
    // into "no training data". The chronological-split test pins the exact
    // train/holdout boundary, so this cannot slip through.
    find: "const requested = Math.max(holdoutDays, Math.ceil(unique.length * (options.holdoutFraction ?? 0.2)));",
    replaceWith: "const requested = Math.max(holdoutDays, Math.ceil(unique.length * (options.holdoutFraction ?? 2)));",
    expectFailuresIn: [
      { file: "tests/statistics-safeguards.test.ts", test: "creates a chronological holdout and applies the selected correction" },
    ],
  },
  {
    name: "negative-control-suspicion-threshold-tightened",
    file: "src/discovery/rigour.ts",
    // negativeOutcomeCheck: |r| > 0.3 flags an exposure tracking an outcome
    // it has no route to. 0.3 -> 0.05 condemns ordinary noise as suspicion,
    // so the clean-data contract ("genuinely unrelated controls pass")
    // breaks while the planted case still fires.
    find: "const DEFAULT_NEGATIVE_CONTROL_R_THRESHOLD = 0.3;",
    replaceWith: "const DEFAULT_NEGATIVE_CONTROL_R_THRESHOLD = 0.05;",
    expectFailuresIn: [{ file: "tests/rigour.test.ts", test: "passes genuinely clean data" }],
  },
  {
    name: "negative-control-gate-disarmed",
    file: "src/discovery/rigour.ts",
    // The comparison itself severed from the verdict: nothing can ever be
    // suspicious, whatever the correlation says.
    find: "const suspicious = adequatelyPowered && Math.abs(correlation.r) > maxAbsoluteCorrelation;",
    replaceWith: "const suspicious = adequatelyPowered && false;",
    expectFailuresIn: [{ file: "tests/rigour.test.ts", test: "flags an exposure that moves a control" }],
  },
  {
    name: "leakage-tolerance-tightened",
    file: "src/discovery/rigour.ts",
    // Same-day leakage tolerance: 0.02 -> 0.001 reclassifies one stray row
    // from negligible to damning - the other side of the same guard.
    find: "const LEAKAGE_TOLERANCE_SHARE = 0.02;",
    replaceWith: "const LEAKAGE_TOLERANCE_SHARE = 0.001;",
    expectFailuresIn: [{ file: "tests/rigour.test.ts", test: "calls a single stray row negligible" }],
  },
  {
    name: "discovery-min-effect-default-raised",
    file: "src/discovery/engine.ts",
    // Minimum |standardised effect| worth reporting: 0.2 -> 0.99 silences
    // every small-but-real finding the engine exists to surface.
    find: "const minEffect = options.minEffect ?? 0.2;",
    replaceWith: "const minEffect = options.minEffect ?? 0.99;",
    expectFailuresIn: [
      { file: "tests/adversarial.test.ts", test: "whatever publishes carries the safeguards" },
    ],
  },
  {
    name: "discovery-fdr-default-loosened",
    file: "src/discovery/engine.ts",
    // Family-correction level: 0.05 -> 0.5 publishes half the family's false
    // discoveries as findings.
    find: "const fdrLevel = options.fdrLevel ?? 0.05;",
    replaceWith: "const fdrLevel = options.fdrLevel ?? 0.5;",
    expectFailuresIn: [{ file: "tests/adversarial.test.ts", test: "attributes the improvement to nothing" }],
  },
  {
    name: "bh-monotonicity-walk-neutralised",
    file: "src/statistics/multiple.ts",
    // Benjamini-Hochberg step-down running-minimum removed: adjusted
    // p-values stop being monotone in rank, breaking the procedure's
    // guarantee. This two-line pair is unique to BH (BY folds its
    // dependenceDivisor into the same expression).
    find: "const value = Math.min(1, (pValues[i]! * m) / (k + 1));\n    running = Math.min(running, value);",
    replaceWith: "const value = Math.min(1, (pValues[i]! * m) / (k + 1));\n    running = value;",
    expectFailuresIn: [{ file: "tests/statistics-properties.test.ts", test: "monotone in rank" }],
  },
  {
    name: "observational-confidence-cap-lifted",
    file: "src/statistics/confidence.ts",
    // The rule the product rests on: no correlation grades above 0.74,
    // however good the data. Lifting it lets observational evidence reach
    // "high confidence".
    find: 'if (input.evidenceClass !== "experiment") score = Math.min(score, 0.74);',
    replaceWith: 'if (input.evidenceClass !== "experiment") score = Math.min(score, 0.99);',
    expectFailuresIn: [{ file: "tests/statistics.test.ts", test: "caps observational evidence below high" }],
  },
  {
    name: "search-size-penalty-removed",
    file: "src/statistics/confidence.ts",
    // A result found while scanning 400 comparisons deserves less trust than
    // one found among 3; removing the penalty hides how the result was found.
    find: "if (family > 20) {",
    replaceWith: "if (family > 1_000_000) {",
    expectFailuresIn: [{ file: "tests/statistics.test.ts", test: "penalises a result found in a large search" }],
  },
  {
    name: "causal-language-guard-disarmed",
    file: "src/discovery/finding.ts",
    // validateFinding's causal-language ban for non-experimental claims -
    // the wording guard that keeps an N-of-1 correlation honest.
    find: 'if (finding.evidenceClass !== "experiment" && /\\b(causes?|caused|because of|leads to|makes you)\\b/i.test(finding.statement)) {',
    replaceWith: 'if (false && /\\b(causes?|caused|because of|leads to|makes you)\\b/i.test(finding.statement)) {',
    expectFailuresIn: [{ file: "tests/discovery.test.ts", test: "rejects causal language" }],
  },
];

// ---------------------------------------------------------------------------------------
// Harness plumbing - dependency-free, Windows-first (npx.cmd), POSIX fallback.
// ---------------------------------------------------------------------------------------

const onlyArg = process.argv.indexOf("--only");
const only = onlyArg !== -1 ? process.argv[onlyArg + 1] : null;
const mutants = only ? MUTANTS.filter((mutant) => mutant.name.includes(only)) : MUTANTS;
if (mutants.length === 0) {
  console.error(`No mutants match --only "${only}". Known names:`);
  for (const mutant of MUTANTS) console.error(`  ${mutant.name}`);
  process.exit(2);
}

function parseSelection(entry) {
  return typeof entry === "string" ? { file: entry, test: undefined } : { file: entry.file, test: entry.test };
}

/** Runs vitest on one file (optionally one `-t` case). Resolves {code, timedOut, output}. */
function runVitest(file, testName) {
  const npx = process.platform === "win32" ? "npx.cmd" : "npx";
  const parts = [npx, "vitest", "run", "--reporter=basic", JSON.stringify(file)];
  if (testName) parts.push("-t", JSON.stringify(testName));
  const command = parts.join(" ");
  return new Promise((resolveRun) => {
    exec(
      command,
      {
        cwd: ROOT,
        maxBuffer: MAX_BUFFER,
        timeout: PER_RUN_TIMEOUT_MS,
        windowsHide: true,
        env: { ...process.env, CI: "1" },
      },
      (error, stdout, stderr) => {
        const timedOut = Boolean(error && error.killed);
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolveRun({ code, timedOut, output: `${stdout}\n${stderr}` });
      },
    );
  });
}

const baselineCache = new Map();
async function ensureGreenBaseline(file, testName) {
  const key = `${file}::${testName ?? ""}`;
  if (baselineCache.has(key)) return baselineCache.get(key);
  const started = Date.now();
  const run = await runVitest(file, testName);
  if (run.timedOut) throw new Error(`baseline TIMEOUT for ${file} (-t "${testName}")`);
  if (/no tests?( were)? found|no test files found/i.test(run.output)) {
    throw new Error(`baseline matched ZERO tests for ${file} -t "${testName}" - fix the selector`);
  }
  const result = { ok: run.code === 0, seconds: (Date.now() - started) / 1000 };
  baselineCache.set(key, result);
  return result;
}

/** Applies one mutant to one file. Returns a restore function. */
function mutateOnDisk(file, find, replaceWith) {
  const path = resolve(ROOT, file);
  const originalBuffer = readFileSync(path);
  const original = originalBuffer.toString("utf8");
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const findEol = find.split("\n").join(eol);
  const replaceWithEol = replaceWith.split("\n").join(eol);

  const occurrences = original.split(findEol).length - 1;
  if (occurrences !== 1) {
    throw new Error(
      `find-string for "${file}" occurs ${occurrences} times (need exactly 1): ${JSON.stringify(find.slice(0, 80))}`,
    );
  }
  writeFileSync(path, original.replace(findEol, replaceWithEol), "utf8");

  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    writeFileSync(path, originalBuffer); // verbatim bytes, EOLs untouched
    const after = readFileSync(path);
    if (Buffer.compare(after, originalBuffer) !== 0) {
      throw new Error(`FATAL: restore of ${file} did not reproduce the original bytes`);
    }
  };
  return { restore };
}

function pad(value, width) {
  const text = String(value);
  return text.length >= width ? text : text + " ".repeat(width - text.length);
}

async function main() {
  console.log(`mutation-check over ${mutants.length} evidence-guard mutant(s) in ${ROOT}\n`);

  // Phase 1: baselines (cached per unique selection).
  for (const mutant of mutants) {
    for (const selection of mutant.expectFailuresIn.map(parseSelection)) {
      const baseline = await ensureGreenBaseline(selection.file, selection.test);
      if (!baseline.ok) {
        throw new Error(
          `baseline RED for ${selection.file} (-t "${selection.test}"): cannot judge kills against a failing suite`,
        );
      }
    }
  }

  // Phase 2: mutate, run, restore, judge.
  const rows = [];
  let survivors = 0;
  for (const mutant of mutants) {
    const selections = mutant.expectFailuresIn.map(parseSelection);
    const { restore } = mutateOnDisk(mutant.file, mutant.find, mutant.replaceWith);
    const started = Date.now();
    try {
      const runs = [];
      for (const selection of selections) runs.push(await runVitest(selection.file, selection.test));
      const seconds = (Date.now() - started) / 1000;
      const vacuous = runs.some((run) => /no tests?( were)? found|no test files found/i.test(run.output));
      const anyTimeout = runs.some((run) => run.timedOut);
      const anyFailure = runs.some((run) => run.code !== 0);
      const killed = !vacuous && !anyTimeout && anyFailure;
      if (!killed) survivors += 1;
      rows.push({
        name: mutant.name,
        killer: selections.map((s) => `${s.file}${s.test ? ` -t "${s.test}"` : ""}`).join("; "),
        killed,
        seconds,
        note: vacuous ? "matched zero tests" : anyTimeout ? "TIMED OUT" : killed ? "" : "SURVIVED",
      });
    } finally {
      restore(); // ALWAYS, including on error/timeout paths
    }
  }

  // Phase 3: scorecard.
  const nameWidth = Math.max(...rows.map((r) => r.name.length), "MUTANT".length) + 2;
  const verdictWidth = 8;
  const secsWidth = 9;
  console.log(pad("MUTANT", nameWidth) + pad("KILLED", verdictWidth) + pad("SECONDS", secsWidth) + "NOTE");
  for (const row of rows) {
    console.log(
      pad(row.name, nameWidth) +
        pad(row.killed ? "yes" : "NO", verdictWidth) +
        pad(row.seconds.toFixed(1), secsWidth) +
        [row.note, row.killer].filter(Boolean).join("  <- "),
    );
  }
  const totalSeconds = rows.reduce((total, row) => total + row.seconds, 0);
  const killedCount = rows.filter((row) => row.killed).length;
  console.log(`\nscore: ${killedCount}/${rows.length} killed  (wall ~${totalSeconds.toFixed(1)}s across mutated runs)`);
  if (survivors > 0) {
    console.log("SURVIVORS ARE TEST GAPS: no pinned test covers those guards. Do NOT weaken tests to fix this;");
    console.log("add a pinning test or record the gap prominently.");
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`\nmutation-check aborted: ${error.message}`);
  process.exitCode = 2;
});
