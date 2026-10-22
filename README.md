# Pulse

Privacy-first personal analytics and experimentation engine — the intelligence
layer over the rest of the ecosystem.

Pulse connects data from your other apps and turns it into **evidence-backed**
insights, experiments and recommended actions. It is deliberately not a habit
tracker and not a dashboard of correlations.

The core loop:

```
COLLECT → NORMALISE → VALIDATE → ANALYSE → DISCOVER → HYPOTHESISE
→ EXPERIMENT → RECOMMEND → MEASURE → LEARN
```

## The rule everything else serves

**Correlation is never presented as causation.** Every insight must show what
was found, which data supports it, the sample size, the effect size, the
confidence, the possible confounders, whether it is an observation, a
correlation, a hypothesis or an experimental result, and a recommended next
action — or an explicit "no action is justified yet".

That contract is a type (`Finding` in `src/discovery/finding.ts`) with a
validator, not a convention. A finding that uses causal language without
experimental evidence, or that is graded high confidence off a correlation, is
rejected before it reaches the UI.

### What each kind of evidence is allowed to ask of you

Naming the evidence class is not enough on its own. A well-measured
correlation scores near the top of a good day, and when ranking decided what
Today presented as *the action*, a high score became a causal instruction.
Ranking answers "how useful is this?", not "how strong is the claim?" — and
the second question is the one the promise above is about.

So `src/recommendations/ladder.ts` states the answer once, and every surface
that turns a finding into an instruction consults it:

| Evidence | What it may ask you to do |
|---|---|
| Observation | Look at it, and collect more data |
| Association | Investigate, or design an experiment |
| Association that replicated in fresh data | Design an experiment, more insistently |
| Controlled experiment that held up | Change the behaviour |

Only the last rung issues an instruction. A claim that failed to replicate
does not drop back to its original rung — it falls to the bottom, because
evidence that has been contradicted is evidence against, not weak evidence.

The ladder narrows instructions, not opportunity. An observational finding can
still produce an excellent recommendation to go and collect data, and a
replicated association can still produce a strong recommendation to run an
test. "Go and find out whether this is real" is the honest next step when it
is not known yet, and it is a real recommendation, not a consolation prize.

### What a recommendation shows you

A recommendation is the one thing in Pulse that asks you to change your
behaviour, so it is the one thing that most needs to be arguable. The card
carries all of it:

- **What to do** — the instruction, matched to the rung the evidence allowed.
- **What supports it** — the evidence blocks behind the claim.
- **Keep in mind** — the causality note, the confidence limitations and the
  uncontrolled confounders, shown rather than buried.
- **Why am I seeing this?** — the engine's own working: where the suggestion
  came from, the score arithmetic, the confidence, and the underlying insight.
  It is built when you open it, not before.

It then asks two different questions, because they are different facts. *Did
it help?* is the outcome. *Did you actually do it?* is the follow-through, and
it is kept in a separate channel: how practical an action turns out to be for
you is a different kind of signal from whether it worked, and the engine
scales the two separately. After enough follow-through observations, an action
you keep not doing is demoted rather than asked again — and the card says
which signal moved its ranking, because a ranking that adapts silently is one
you cannot check.

## Running it

```bash
npm install
npm run dev        # boots against a synthetic benchmark user — no accounts, no network
npm run verify     # lint + type-check + unit tests + build
npm run test:e2e   # browser tests, including axe accessibility in both colour schemes
```

The dev build carries no real data. It generates a seeded synthetic person with
relationships known by construction, so the app is explorable and the engine is
testable against a known answer.

## Layout

Analytics is completely independent of the UI. Everything under `src/` except
`ui/` is framework-free and runs in plain Node.

| Directory | What lives there |
|---|---|
| `events/` | Versioned universal event schema, DST-safe time maths, migrations, dedup, storage |
| `connectors/` | Connector SDK, sync engine (consent, paging, cursors, backfill, health), one module per source, cross-source reconciliation and the connector health dashboard |
| `quality/` | Five-dimension data-quality scoring that feeds the confidence grade |
| `metrics/` | Metric registry, curated catalogue, per-event and per-day computation |
| `timeseries/` | Trend (Theil-Sen + Mann-Kendall), context-aware baselines, drift and change points, seasonal adjustment, distributed lag/carryover analysis, cross-app timeline |
| `statistics/` | Distributions, comparisons, effect sizes, correlation, multiple-testing, power, seeded resampling, confidence grading and P1 safeguards |
| `discovery/` | Candidate generation, confounder detection and adjustment, the relationship scan |
| `hypotheses/` | Hypothesis records and their status machine |
| `experiments/` | Crossover / A-B / before-after design and analysis |
| `recommendations/` | Evidence-weighted ranking and insight feedback |
| `predictions/` | Walk-forward validated models that refuse to publish unless they beat the baselines |
| `knowledge/` | The personal knowledge graph |
| `evidence-graph/` | The personal evidence graph — beliefs, their evidence, and contradiction detection |
| `evidence-api/` | Versioned, read-only DTO access to the personal evidence graph |
| `reports/` | The weekly intelligence brief |
| `privacy/` | Consent, export, per-source deletion, redaction, encryption at rest |
| `ai/` | The narrow AI boundary and its numeric guard |
| `ask/` | Natural-language question parsing and deterministic answering |
| `synthetic/` | Benchmark users with known ground truth |
| `ui/` | A thin React layer that renders what the engine computed; `ui/panels/` holds the tab bodies that stand on their own |

## How Pulse avoids fooling you

Personal analytics fails in a specific way: with twenty metrics there are
hundreds of comparisons, and at p < 0.05 a good handful will look significant
on pure noise. Nine defences, all tested:

1. **Curated metrics.** Only quantities someone has classified as an outcome,
   behaviour or context are scanned. `role` and `direction` are editorial
   judgements, and a third-party connector's metrics start as `context` — never
   as outcomes — until someone vets them.
2. **Explicit candidates.** Pulse asks five shapes of question a person would
   actually ask, not every pair against every other pair. Metrics riding on the
   same underlying event get one question between them, not one each.
3. **An independence floor.** Twelve flashcard reviews in one sitting are one
   sitting. Every group comparison is computed on *sitting-level* cluster means,
   and nothing is published below 14 distinct days.
4. **Multiple-testing correction within families.** Benjamini-Hochberg is applied
   within each outcome metric's family of related questions — pooling unrelated
   questions over-corrects — and both the family size and the total scan are
   shown to the user.
5. **An effect-size floor.** Statistical detectability is not a finding. An
   effect too small to act on is rejected with that reason recorded.
6. **Confounder adjustment, not confounder disclaimers.** Time of day, day of
   week, secular trend and session mix are each tested, and where a group
   difference exists the effect is re-estimated within two-hour strata. An
   effect that loses more than a third of its size under adjustment is marked
   uncontrolled and is never promoted to "run an experiment".

Findings are also checked for out-of-sample replication across a time split,
and observational evidence is capped below "high" confidence however good the
data is.

7. **Contradictory evidence is tracked, not dropped.** The replication
   signature includes direction, so a later discovery of the same pair
   pointing the *other* way would otherwise look like an unrelated new claim.
   A contradiction ledger catches it: every sighting of a conflicted pair is
   recorded, and every finding on either side is marked `contradicted` —
   overriding any replication status it had — with a note naming the
   conflicting sighting. A claim seen pointing both ways is suspect whichever
   side it was on, and the ledger keeps that conflict auditable and in the
   export until one side's data is gone.
8. **Findings are stress-tested before they are trusted.** Every finding
   carries a counterfactual analysis: the sittings most responsible for the
   effect are removed one at a time and the same test re-run, watching for
   the direction to flip or the p-value to cross the threshold the finding
   itself survived. A claim that reverses when a single sitting is removed is
   labelled `fragile` and flagged as load-bearing — acting on it would be
   acting on a handful of days — while a claim that survives is   labelled
   `robust`. The removal order is greedy and the correction is not recomputed
   per removal, so the numbers are a probe, not a proof, and the statement
   says so.
9. **Absence is inspectable.** Every question the engine asks and declines to
   publish is kept — the rejection trail — with the question phrased as the
   engine asked it and the reason it failed. An evidence search indexes
   findings, the rejection trail, experiments and hypotheses by the metrics
   and words involved, so a user can see that a metric they care about was
   checked and exactly why it is not being reported. Ranked deterministically
   by how much of the query each document mentions, with published evidence
   ahead of the rejection trail on equal scores.


### P1 statistics safeguards

The P1 layer in `statistics/safeguards.ts`, `timeseries/context.ts` and
`connectors/agreement.ts` makes the remaining failure modes explicit:

- **Personal context and baselines:** travel, illness, school, work and
  holiday labels; weekday/weekend and seasonal adjustment; context-aware
  baselines; baseline drift and change-point detection.
- **Temporal structure:** distributed lag models, carryover detection and
  autocorrelation-adjusted effective sample sizes. Estimated timestamps carry
  uncertainty windows, so weak temporal ordering cannot masquerade as a lag.
- **Robustness:** minimum observation/day thresholds, independent holdout
  periods, confounder and negative-control sensitivity, outlier sensitivity,
  effect stability and measurement-error propagation.
- **Evidence quality:** named BH/Holm/Bonferroni safeguards, reliability
  weighting and nearest-timestamp cross-source agreement checks. Discovery
  confidence surfaces serial correlation, unstable effects, low reliability and
  uncertain timestamps as limitations.

All primitives are deterministic and operate on local arrays or event
metadata. They do not send data to a server or make a causal claim by
themselves.

### User-controlled statistical inspector

The **Inspector** tab lets a person choose an outcome, exposure and optional
negative-control metric, then re-run the safeguards with an explicit policy:

- Benjamini–Hochberg, Holm or Bonferroni correction and a chosen significance level;
- autocorrelation lag, forward temporal-lag scan and independent holdout fraction;
- outlier cutoff, reliability weighting and uncertain-timestamp exclusion;
- weekday/weekend, calendar-trend and seasonal sensitivity controls.

The report shows raw and corrected p-values, effective sample sizes, holdout
direction, lag results, timestamp exclusions and limitations. Each lag tested
joins the correction family. Applying controls is explicit and never mutates
the finding ledger; the inspector is diagnostic evidence, not a causal claim.

## Experiments

Pulse turns a strong association into a structured experiment: hypothesis,
condition A, condition B, target metric, minimum sample derived from the
predicted effect, duration, likely confounders, analysis method and success
criteria — with the predicted direction and size registered *before* the run.

The Experiments view includes versioned templates for the three supported
designs: weekly crossover, balanced daily A/B and before/after baseline. A
template is a reproducible starting point, not a claim that every hypothesis
should use the same design; its caveats are shown before the run and its ID and
version are retained in the export.

Crossover is the default because it removes the biggest confounder in personal
data: you, changing over time.

Analysis can return `supported`, `refuted`, `inconclusive` or `invalid`.
`inconclusive` is a first-class outcome, not a failure to record, and an
underpowered null is never reported as evidence of no effect.

## Personal evidence graph

Above the findings sits what the person *believes* and why. Every belief is a
claim; every claim is settled only by evidence that carries its class and
confidence, and the same rules apply as everywhere else:

- every evidence edge names the engine entity it came from — no provenance, no
  edge;
- observational evidence caps a claim below "high" confidence;
- a claim worded causally is never endorsed unless an experiment backs it;
- supporting and refuting evidence that are both strong is surfaced as
  **contested**, not averaged into a mild "supported".

The Evidence view also includes a personal causal map: relationships are shown
as input → outcome edges with explicit `Observed`, `Repeated`,
`Experiment-supported`, `Contradicted` or `Unknown` labels. Every edge on it
comes from the engine — the map used to draw five hardcoded relationships with
invented sample sizes on top of the real ones. Selecting an uncertain edge
offers to design an experiment for it, and the design comes back from the
engine with its real duration, session target and end date.

A belief with no evidence is **open**, not true. Claims are derived from
findings, hypotheses and experiment results, and can be authored directly via
`pulse.recordClaim(...)` — the engine labels each so the two can never be
confused.

## Personal Evidence API

`pulse.personalEvidence()` exposes a versioned, read-only in-process
contract for sibling UI code and trusted local integrations:

```ts
const evidence = pulse.personalEvidence();
const supported = evidence.listClaims({ status: "supported", limit: 20 });
const detail = supported[0] ? evidence.explainClaim(supported[0].id) : null;
const snapshot = evidence.snapshot();
```

The API returns claims, confidence, evidence nodes, provenance edges and
deterministic query results. It never returns raw events, metric attributes or
notes, and it rebuilds from the live graph on every call so source deletion is
reflected immediately. Claim and evidence statements can still contain the
person's own text; a future HTTP host must add authentication, tenancy,
transport redaction and rate limiting before exposing this contract remotely.
The API also exposes explicit `fullExport()` and `researchExport()` hand-offs;
the latter is the de-identified shareable payload. The older
`personalEvidenceApi()` method remains as a compatibility alias.

## Personal causal hypothesis library

Pulse's findings answer "what is true?" and its experiments answer "what is
causal?" — but neither is the user's own record of what they believe. The
library is that record: beliefs the user holds about what changes what, each
with a standing — untested → plausible → strengthening → confirmed or refuted —
that follows the evidence filed under it. Findings are promoted in one click
from the Insights tab (the finding becomes the belief's first evidence), and an
analysed experiment moves the standing when its verdict is decisive. The user
can override any standing; only "retired" is sticky. Beliefs, evidence and
standing history are scrubbed when a source that supplied them is deleted, and
persist at rest through the same encrypted adapter as the event store.

## Persistent insight history

Every discovery scan is a point-in-time photograph of what the engine believes;
the history ledger keeps each one and matches insights across scans by the
relationship they describe, so the Insights tab shows each insight's journey —
appeared, strengthened, weakened, reversed, disappeared (with the scan's own
rejection reason) — rather than only its current state. Identical rescans are ignored, so
the history records change, not churn, and it survives reloads: scans are
written through an encrypted adapter and restored by `pulse.load()` before the
boot replays them.

## Research export

`pulse.researchExport()` is the shareable form of the data: a de-identified,
statistics-first snapshot that can go to a researcher or into a study without
carrying a year of personal data along with it. Findings carry effect sizes,
confidence intervals, corrected p-values, sample sizes and confounders — never
titles, statements or narratives. Experiments carry verdicts, observed effects,
power and adherence. Coverage is counts and grades, never events, and each
insight's journey is condensed to its signature and change sequence. The whole
payload must survive the same redaction guard that protects anything else
leaving the device (`assertNoRawContent`), and sensitive sources are excluded
unless asked for by name — the same consent rules as the full export. The
Sources & privacy view offers it as a JSON download.

## AI boundary

AI is used for explanation, summarisation, natural-language querying and
hypothesis wording. It is never used to produce a number.

That is enforced, not promised: any narrative a model returns is scanned for
numeric tokens, and every one must appear in the fact set the deterministic
engine computed. A single unverifiable number rejects the whole narrative and
the deterministic text is used instead. Causal language in an explanation is
rejected the same way. Pulse is fully functional with no AI provider
configured.

What is sent is the engine's own statistics and nothing else. The prompt is
assembled from computed figures; every attribute value and every note your
events carry is masked out of the text the provider receives, and a last gate
flattens control characters and caps length — so a value imported from a file
cannot forge a new line of the prompt or become the whole prompt.

### Question routing (a separate, opt-in egress)

Ask Pulse parses questions with its own deterministic rules. When a question is
too unusual for those rules — a paraphrase rather than a known phrasing — it can
fall back to a **classifier** that maps it onto one of the nine question types
Pulse already knows how to answer.

This is the one feature that sends something you typed to a third party, so it
is deliberately fenced off:

- **Off by default**, behind its own switch in *Settings → AI → Question
  routing*, separate from the OFFLINE / BYOK / LOCAL narration mode. You can be
  fully offline and still leave this off.
- **No bundled endpoint or key.** The URL and optional token are entered at
  runtime and stored encrypted at rest, like a BYOK key. There is no env var
  for it, precisely so it cannot become ambient.
- **Only the question leaves** — truncated to 500 characters. No events, no
  metric values, no connector payloads, no free-text notes. The classifier
  infers *intent*, never an answer.
- **It cannot influence a number.** The classifier returns an intent label; the
  answer, and every figure in it, is then computed on this device by the normal
  pipeline under the numeric guard above.
- **It fails closed.** A version mismatch, an unrecognised label, confidence
  below 0.7, a 5-second timeout, a non-2xx or malformed response, or a network
  error all leave the deterministic answer in place.

Turning the switch off and saving removes the stored endpoint and token; the
next boot installs no classifier. See
[`docs/threat-model.md` §4.6](docs/threat-model.md) for the full analysis.

## Privacy

- Everything is processed locally. There is no server unless you turn on the
  optional [Accounts & encrypted sync](#accounts--encrypted-sync-optional), and
  even then the server holds only a blob it cannot open.
- Consent is per-source and per-scope, with the scope descriptions shown verbatim.
- The Sources & privacy view shows each source's **app-side opt-in** — the
  flag the source app itself controls (Habit, Rapport, Reflect, Arise, Forq,
  French Practice) — read live from that app's storage, so a source revoked in
  its own app is visibly "paused at source" rather than silently quiet, and
  Revise's server-side gate is labelled as such.
- **Reflect requires its own explicit permission** and can never be enabled by a
  bulk "connect everything" action.
- Sensitive sources are excluded from analysis, exports and AI prompts unless
  asked for by name.
- Any source can be revoked and its data deleted on its own — and the findings
  that depended on it are invalidated with it.
- **A privacy audit trail.** Every connection, revocation, deletion, export and
  sync appends an entry to a hash-chained log — content-free, and stored in
  its own encrypted store so a deletion cannot take the record of it with it.
  The Sources & privacy view verifies the chain and says so, including when
  it is broken.
- Full export in JSON, NDJSON or CSV. Free text never enters the analytic path.
- AES-GCM encryption at rest with a PBKDF2-derived key (310k iterations).
- The event store, insight history and causal hypothesis library persist
  through the same encrypted adapter and survive reloads via `pulse.load()`.
- **No telemetry.** Pulse measures nothing and sends nothing for measurement.
  A small-cohort-suppressed summary helper exists in `src/privacy/redaction.ts`
  for anyone who wants to build one; no shipped code path calls it.

## Testing

`npm test` runs 1,900+ tests covering the schema, migrations, connector contracts,
deduplication and cross-source reconciliation, connector freshness and coverage
gaps, file-import parsing and coercion, timezone and DST behaviour, missing data,
metrics, statistics (checked against published reference values), lag analysis,
experiment analysis, recommendation ranking, privacy and security, the AI guard,
the full core loop, performance budgets, and accessibility.

The benchmark users are the centrepiece. Each carries planted true effects,
planted null effects and a deliberately confounded relationship, so the suite
asserts both halves of the job:

- **sensitivity** — the planted effects are found;
- **specificity** — the planted non-effects are *not*, and the confounded one is
  flagged rather than endorsed.

The specificity tests are the load-bearing ones. Any tool will find something.

`npm run test:e2e` runs the browser suite (Playwright) against a real build: it
boots, checks colour contrast in both schemes, walks every tab with the
keyboard, and proves the whole evidence loop — search, drill to a scan, open a
finding, and return to the query. The synthetic user is booted once per worker
and shared, and the preview server is rebuilt on every run unless you keep one
alive: start `npm run e2e:serve` once in a terminal and subsequent runs reuse
it, skipping the rebuild.

## Where the data comes from

Two different questions get conflated here, so they are answered separately:
what the **engine** can read, and what you can actually turn on **in the app
today**. Only the second is a product capability.

### Available in the app today

These are the sources the Sources view offers. All are same-origin sibling apps
or the first-party cloud API, so they need no third-party OAuth and no device
permissions.

| Source | Module | What it contributes |
|---|---|---|
| Revise | `connectors/revise.ts` | Study history from `/api/pulse/history`, which the app refuses server-side unless its `pulseEnabled` flag is on |
| Arise | `connectors/arise.ts` | Training sessions and readiness — read from Arise's IndexedDB database (`arise-idb-v1`), with the legacy `localStorage` store as a fallback |
| Forq | `connectors/forq.ts` | Meals and day plans |
| Le Studio French | `connectors/french.ts` | Speaking practice and reviews |
| Habit | `connectors/habit.ts` | Daily check-ins, from the app's local mirror, gated by Habit's own opt-in flag |
| Rapport | `connectors/rapport.ts` | Drills and challenges, from the app's local mirror, gated by Rapport's own opt-in flag |
| Reflect | `connectors/reflect.ts` | Journal entries — mood, energy, stress. Free text is never sent to an AI provider, and leaves this device only as ciphertext inside the optional encrypted sync. Marked sensitive |

**Where the bytes actually come from matters as much as the mapping.** Arise
moved its store to IndexedDB and demoted `localStorage['arise.store.v1']` to a
pointer (`{ __ariseIdb: true, version, preferences }`). A reader that only
looked at that key found the app's Pulse opt-in and no data — a source that
reports itself connected and healthy while delivering nothing, which is worse
than one that says it is broken. `connectors/arise-idb.ts` reads the database
Arise really persists to and recomposes it into the store shape the connector
already speaks, so there is one mapping, one timestamp rule and one consent
rule; only the source of the bytes changed. `connectors/same-origin.ts` exposes
the same pipeline for any sibling app whose state outgrows `localStorage`.

Because these readers are same-origin by design, **the sibling apps must be
served from the same origin as Pulse** — one host and one port. Run
separately on separate ports, each app gets its own `localStorage` and Pulse
can see none of them. That is why both Pulse and Arise build with
`base: "./"`: the ecosystem shell serves every app from one origin under a
path prefix, which is what makes the connections work at all.

### Which sources have an app to read, on this machine

A connector can only ever be as good as the source sitting beside it, so this
is stated plainly rather than left to be discovered by connecting something and
watching nothing arrive:

| Source | Local app | Reads |
|---|---|---|
| Revise | `revise/` | `/api/pulse/history` over HTTP, gated by its own `pulseEnabled` setting |
| Arise | `arise/` | IndexedDB `arise-idb-v1` |
| Forq | `food-shopping-os/` | `localStorage['forq-state-v2']`, gated by `forq-pulse-opt-in` |
| Habit | — | no app present here |
| Rapport | `Rapport/` is empty | no app present here |
| Reflect | — | no app present here |
| Le Studio French | `le-studio-site/` is a marketing site, not the practice app | no app present here |

`npm run shell` builds and serves Pulse and Arise together, so those two are
exercisable locally today. Revise and Forq are Next.js apps, so joining that
shell needs each of them to serve under a path prefix from its own config — a
change in *their* repositories, which is why it is not made here.

### Implemented in the engine, not yet reachable from the app

These adapters are written, tested and contract-complete, and they will work
against a source that is present. **You cannot turn them on in the web product
today**, and this table did not previously say so. Wiring them needs UI that
does not exist yet: a device-permission flow for the health platforms, an
OAuth consent screen for the vendors, a file picker and column-mapping step
for imports, and a calendar permission prompt.

| Source | Module | What it would contribute |
|---|---|---|
| Apple Health, Health Connect | `connectors/health.ts` | Sleep, daily vitals, movement, body composition, workouts |
| Garmin, Fitbit, WHOOP, Oura | `connectors/wearables.ts` | The same physiology read first-hand, plus each vendor's own scores |
| Google Calendar, Outlook | `connectors/calendar.ts` | Commitment times and day shape — no titles, no attendees, no locations |
| Any CSV or JSON file | `connectors/tabular.ts` | Whatever the user maps, previewed before a single row is stored |
| Habit (Supabase) | `connectors/habit.ts` | Habit check-ins — one event per habit per day, done or missed |
| Chrono | `connectors/chrono.ts` | Time and attention patterns |

The distinction is kept honest by `availableSources()` in
`src/ui/realMode.ts`, which is the single list the Sources view renders.
Adding an adapter under `connectors/` therefore does not silently make it
appear in the product.

Three decisions in that layer are worth knowing about.

**Measured physiology is shared; invented scores are not.** Every health source
emits the same `health.*` events with the same metric keys, so resting heart
rate is one series whichever band took it and switching device does not split
a year of data in two. WHOOP Recovery, Oura Readiness, Garmin Body Battery and
Fitbit Readiness are *models*, not measurements — all "0–100, higher is better"
and all computed differently — so they stay under `whoop.score`, `oura.score`
and so on, and are never pooled.

**A platform is an aggregator, so attribution is kept.** Apple Health will
happily hand over a step count that Garmin Connect wrote into it. Every health
event carries `origin_app` and `first_hand`, and `connectors/reconcile.ts` uses
them to recognise one measurement arriving twice. Double-counting inflates
daily totals, but the real damage is subtler: the sample looks twice as large
as it is, and the two "sources" agree perfectly, which reads as independent
corroboration when it is one watch wearing two hats. Reconciliation returns a
view plus a report of what it set aside and why — nothing is deleted, and the
user can override the precedence.

**A gap is not automatically a fault.** `connectors/dashboard.ts` judges
freshness against each connector's declared cadence, because a sleep tracker
silent for three days is broken and a file import silent for three months is
finished. When every source went quiet on the same days, that is named as a
blackout — a holiday, a flat battery — and excluded from the per-connector gap
counts, so the dashboard stays worth reading.

## Importing a file

`previewImport` is a dry run: it reports how many rows would land, names the
row and column behind every rejection, and lists the columns the mapping is
ignoring. Nothing is stored until the user agrees to it.

The importer refuses to guess. A blank cell is *not measured* rather than zero,
`1,234` is rejected rather than read as either 1234 or 1.234, and a
milliseconds column mapped as seconds is caught by a plausibility bound. An
import that fails loudly costs one row; an import that succeeds quietly and
wrongly costs the dataset.

## Adding a connector

Implement a reader and a pure mapping function, then hand both to
`defineReaderConnector`. Paging, cursors, health checks, consent enforcement,
normalisation, validation and de-duplication come from the SDK — a connector
cannot accidentally skip a safety step.

Declare what you emit (`emits`) and what you read (`scopes`). `checkContract`
verifies at test time that a connector only emits metrics it declared, within
the ranges it declared.

## Accounts & encrypted sync (optional)

Pulse runs entirely on your device with no account. Where a deployment
configures it, **Settings → Account & sync** also offers Google sign-in so one
person's vault follows them between devices.

**The server stores ciphertext it cannot read.** What is uploaded is
`exportKvBackup`'s dump of the local vault — whose values are already
ciphertext, because the vault stores them that way — sealed once more with the
vault passphrase into a single `EncryptedBlob`. The passphrase never leaves the
device, so the server, its database and any backup of it hold something none of
them can open. The sync route refuses any payload that is not a sealed blob, so
a client bug cannot upload plaintext.

Nothing uploads automatically: signing in sends nothing, pressing *Upload this
device* does. If another device has uploaded since this one last looked, the
push is refused and you are asked — the server cannot merge two blobs it cannot
read, and a wrong merge would silently corrupt an event history.

The trade is real and worth stating: the server learns your email address and
when you last uploaded, and **if you lose the passphrase the synced copy is
unrecoverable by anyone**.

To enable it, set `DATABASE_URL`, `AUTH_SECRET`, `AUTH_GOOGLE_ID` and
`AUTH_GOOGLE_SECRET` (see [`.env.example`](.env.example)) and apply
`database/migrations/001_accounts_and_sync.sql`. With any of them missing the
section does not appear at all.

The routes under `api/` are serverless functions, so `npm run dev` (Vite alone)
serves the app without them — use `vercel dev` to exercise sign-in locally.
