# Pulse — Privacy Threat Model

Scope: Pulse is a **local-first personal-evidence engine**. It ingests life
events from connectors and sibling apps, derives statistical findings over
them, and lets one person act on that evidence. Everything in this document
describes the system **as shipped**, with file references so each claim can be
audited against source. No marketing language: where a defence is partial, the
limitation is stated next to it.

---

## 1. Assets

| Asset | Where it lives | Notes |
|---|---|---|
| Raw events | event store (`src/events/store.ts`), schema in `src/events/schema.ts` | The factual record of a life: workouts, meals, reviews, readings. Metrics are numeric; free text lives only in `notes` (`schema.ts:101`) and never enters analytics. |
| Free-text reflections | `reflect.*` events, marked `sensitivity: "sensitive"` by default (`normalise.ts:56`, `DEFAULT_SENSITIVE_SOURCES`) | Highest-sensitivity content: journal entries with mood/energy/stress ratings plus prose. |
| Hypothesis library & experiment ledger | `src/hypotheses/library.ts`, `src/experiments/*`, ledgers under `src/discovery/replication.ts`, `contradictions.ts` | Reveals what the user believes and tests about themselves — intimate even though it contains no raw events. |
| Insight history & collections | `src/history/insight-history.ts`, `insight-collections.ts` | A longitudinal record of every published/rejected claim; a diary of one's intellectual life. |
| Export bundles | full export (`src/privacy/export.ts`), research export (`src/privacy/research-export.ts`) | Portable aggregates of everything above; tamper-evidenced via HMAC (`lifecycle.ts`). |
| Encryption keys / passphrases | held by the user; key material handled in `src/privacy/encryption.ts`, rotation log in `src/privacy/lifecycle.ts` | AES-GCM envelopes are only as strong as these. Lost keys mean lost data **by design** — see §5. |
| Consent state | `src/privacy/consent.ts` (`ConsentRegistry`) | Gates which sources may sync and which may feed AI processing. |
| Audit log | `src/privacy/audit.ts` (`PrivacyAuditLog`) | Append-only, hash-chained, content-free (metadata keys whitelisted at `AUDIT_META_KEYS`, values length-capped). |

## 2. Trust boundaries and entry points

1. **Same-origin sibling apps** → `src/connectors/same-origin.ts`; Arise/Forq/Reflect read *their own* storage keys and consent flags (`ARISE_STORAGE_KEY`, `FORQ_PULSE_OPT_IN_KEY`, `REFLECT_CONSENT_KEY`; see `tests/same-origin.test.ts`). Boundary assumption: same-origin script execution is trusted.
2. **Wearable / vendor APIs** → `src/connectors/wearable.ts`, `wearables.ts`, `health-events.ts` (health.platform exports), `src/connectors/sdk.ts` for third-party readers.
3. **Tabular imports** → `src/connectors/tabular.ts`; arbitrary user-supplied files become events through the same normalisation boundary (`normaliseEvent`, `assertValidEvent` in `schema.ts:233`).
4. **Local persistence** → localStorage/IndexedDB via `BlobStorage` (`encryption.ts`: `createLocalStorageBlobStorage`), encrypted adapters (`createEncryptedAdapter`), plain memory adapter (`store.ts:216`).
5. **Share / research exports** → `export.ts`, `research-export.ts` (+ `assertNoRawContent` gate in `redaction.ts`), signed with `signExport` (`lifecycle.ts`).
6. **AI provider calls** → prompt assembly strips free text per-source (`prepareForAi` in `redaction.ts`); answers are computed locally from statistics (`ask/answer.ts` — "under the numeric guard … it never produces [numbers] itself").
7. **Classifier question routing (opt-in)** → `ask/classifier.ts`. When — and only when — the user turns on *Settings → AI → Question routing*, a question that Pulse's own regex rules cannot parse is sent to the endpoint the user configured, truncated to 500 characters, to be mapped onto one of the 9 intents Pulse already knows how to answer. Nothing else is sent: no events, no metrics, no notes, no answers. Off by default and independent of the narration mode, so an `offline` user can leave it off. See §4.6.
8. **Telemetry** → `summariseForTelemetry` (`redaction.ts`, min cohort 5) — off-device summaries must pass small-cell suppression.

## 3. Adversaries

- **A1 Local malware** on the user's device.
- **A2 Curious co-user** of a shared device (no malware, just access).
- **A3 Malicious imported file** (crafted CSV/JSON fed to tabular import).
- **A4 Compromised vendor API** returning hostile or poisoned data.
- **A5 Network observer** positioned to see AI-provider traffic.
- **A6 Future breach of any cloud host** that ever stores an export bundle or backup.

## 4. STRIDE per boundary, mapped to shipped mitigations

Legend: ✅ shipped mitigation · ⚠️ residual (see §5).

### 4.1 Same-origin sibling-app boundary (entry point 1)

| Threat | Mitigation | Reference |
|---|---|---|
| Spoofing — sibling app impersonates another's data | Connector reads only its app's own namespaced storage key and its own consent flag; refuses to invent timestamps | ✅ `same-origin.ts`; `tests/same-origin.test.ts` ("refuse to invent a timestamp") |
| Tampering — sibling writes forged records into Pulse | Records still cross the universal validation boundary (`assertValidEvent`, strict numeric/ISO checks, `schema.ts:131-242`) before storage; dedupe makes replay a no-op (`store.ts:86-107`) | ✅ |
| Information disclosure — Pulse exfiltrates sibling data beyond consent | Consent registry gates sync per source; sensitive sources excluded unless explicitly requested everywhere downstream (`store.query` default, `store.ts:205`; export paths honour it too) | ✅ `consent.ts`, `store.ts:205` |
| Elevation of privilege — sibling flips Pulse consent flags | Consent flags live in each app's own opt-in keys; Pulse honours but does not grant them unilaterally | ⚠️ same-origin trust assumed uncompromised (§5) |

### 4.2 Vendor/wearable APIs and imports (entry points 2–3)

| Threat | Mitigation | Reference |
|---|---|---|
| Tampering — vendor/import feeds poisoned numbers that manufacture false findings | Discovery is wrapped in evidence guards: minimum-sample gates (`safeguards.ts:56-77`), family correction BH/BY (`multiple.ts`), negative-control suspicion (`rigour.ts:negativeOutcomeCheck`), holdout replication (`holdout.ts`), confounder adjustment (`confounders.ts`), causal-language ban (`finding.ts:138`); guarded by `scripts/mutation-check.mjs` | ✅ |
| Information disclosure — import file leaks content into notes/analytics | Connectors may describe only *what happened*; derived fields computed centrally (`normalise.ts` header); free text excluded from AI prompts (`prepareForAi`) | ✅ |
| DoS — pathological file wedges ingest | Strict schema validation rejects malformed rows loudly at the boundary (`validateEvent`/`assertValidEvent`) rather than admitting NaN/Infinity that would poison statistics silently | ✅ |
| Repudiation — "where did this reading come from?" | Every event carries provenance (connector id/version/sync id/raw hash, `schema.ts:59-71`) and quality scoring flags unstable sources (`quality/score.ts` via `pulse.quality()`) | ✅ |

### 4.3 Local persistence (entry point 4)

| Threat | Mitigation | Reference |
|---|---|---|
| Information disclosure — device thief/co-user reads the store | AES-GCM (256-bit) with PBKDF2-HMAC-SHA256 @ 310k iterations (`encryption.ts`, OWASP-aligned constant); whole-store encryption adapters (`createEncryptedAdapter`) | ✅ against offline reading of stolen media; ⚠️ useless while unlocked session is compromised (§5) |
| Tampering — silent rewrite of stored history | Re-ingest detects upstream edits via `provenance.rawHash` and reports them as *updates*, not silent rewrites (`store.ts:93-98`); insight history persists through a serial queue so out-of-order writes can't clobber newer snapshots (`pulse.ts:419-425`) | ✅ |
| Repudiation — "did Pulse delete what I asked it to?" | Content-free, append-only, hash-chained audit log: each entry hashes all fields including the previous hash (`audit.ts`, `AuditEntry.hash` covers `prevHash`); chain verification exposed (`ChainVerification`) | ✅ |
| Elevation of privilege — corrupt payload smuggles foreign-schema rows | Load-path behaviour pinned by `tests/store-recovery.test.ts`; note DEFECT D5 there: future-schema entries currently load unmigrated — known gap, not yet fixed | ⚠️ |

### 4.4 Share / research exports (entry point 5)

| Threat | Mitigation | Reference |
|---|---|---|
| Information disclosure — raw events or free text escape in a "science" share | Research export carries **no raw events, no free text, no authored beliefs** and must survive `assertNoRawContent` before shipping (`research-export.ts` header + `redaction.ts`); sensitive sources excluded unless requested by name | ✅ |
| Re-identification of tiny cohorts in published tables | Small-cell suppression (min cell 5, documented in the export itself) and k-anonymity check failing closed (`disclosure.ts`: `DEFAULT_MIN_CELL = 5`, `DEFAULT_K = 3`); telemetry summaries require cohort ≥ 5 (`redaction.ts`) | ✅ complementary suppression explicitly out of scope (`disclosure.ts` header) — ⚠️ subtraction attacks possible when totals travel with suppressed rows |
| Tampering — recipient edits a shared bundle and attributes it to Pulse | HMAC-SHA-256 over canonical JSON serialisation; `verifyExport` makes "unchanged since signing" checkable (`lifecycle.ts`) | ✅ |
| MNAR distortion — gaps in self-reported data bias shared conclusions | Missingness diagnostics distinguish MCAR vs MNAR (`robustness.ts: mnarDiagnostics`; pinned in `tests/adversarial.test.ts` "Informative missingness") and honesty controls annotate findings accordingly | ✅ |

### 4.5 AI provider calls (entry point 6)

| Threat | Mitigation | Reference |
|---|---|---|
| Information disclosure — private prose leaves the device in prompts | Per-source allowlist + `notes` stripped (`prepareForAi`, `redaction.ts`); sensitive sources default OFF for AI (`consent.ts`: `allowAiProcessing ?? !requiresExplicitPermission…`) | ✅ |
| Hallucinated numbers presented as the user's data | Answers are composed locally from computed statistics; the model sits "under the numeric guard" and cannot originate figures (`ask/answer.ts` header) | ✅ |
| Network observer reads payloads in transit | Transport security is delegated to the provider endpoint (HTTPS) | ⚠️ nothing above TLS is asserted in-repo; a malicious local proxy sees whatever the app sends (already text-free by the guards above) |

### 4.6 Classifier question routing (entry point 7)

| Threat | Mitigation | Reference |
|---|---|---|
| The user's typed questions leave the device without them knowing | Off by default; a dedicated consent switch separate from the narration mode, with its own endpoint field. `resolveClassifierClient` returns `null` unless `enabled` **and** a URL are both present, so a half-finished setting degrades to the deterministic parser rather than calling out | `ai/settings.ts` |
| More than the question leaves the device | The request body is `{ taxonomy, question }` and nothing else. Truncated to 500 characters. No event data, metric values, connector payloads or free-text notes are in scope — the classifier infers *intent*, not answers | `ask/classifier.ts` (`MAX_QUESTION_LENGTH`, `classify`) |
| A classifier response routes a question into an analysis it cannot support | Versioned taxonomy with mismatch rejection; only the 9 declared intents map, everything else degrades to `unknown`; confidence floor of 0.7; a 5s ceiling; malformed, non-2xx and network failures all fail closed to the deterministic parse | `ask/classifier.ts`, `ask/intents.ts` (`resolveIntent`) |
| The classifier's answer is trusted as if it were the engine's | It never is. It returns an intent label only. Every number in the answer is then computed on-device by the existing `ask/answer.ts` pipeline, under the same numeric guard as the narration providers | `ask/answer.ts` (`answerFromParse`) |
| Consent silently persists or silently disappears | Stored encrypted in the same record as the rest of the AI settings, and re-read on every boot, so clearing it revokes on next load. Saving the narration settings explicitly carries the consent across rather than dropping it | `ai/settings.ts`, `ui/AiSettings.tsx` |
| A project-wide endpoint or token baked into the bundle | Nothing reads an env var for this path; the endpoint and optional token are entered at runtime and stored encrypted at rest, exactly like the BYOK keys | `ai/settings.ts` (`resolveClassifierClient`) |

## 5. Residual risks, stated plainly

1. **Device compromise defeats everything local.** Malware running as the user
   (A1) reads plaintext after decryption, logs keystrokes for the passphrase,
   or simply reads the screen. Encryption protects data at rest, not a
   compromised runtime. No in-repo mechanism changes this.
2. **Lost keys are unrecoverable — BY DESIGN.** AES-GCM envelopes have no
   escrow (`encryption.ts`). Forgetting the passphrase destroys the store.
   Rotation (`lifecycle.rotateKey`) re-encrypts under a new passphrase but
   cannot recover an unknown old one. This is the cost of holding no server-
   side copy; it is accepted, not solved.
3. **Same-origin trust assumes sibling apps are uncompromised.** If a sibling
   app (or any same-origin script, e.g. a compromised dependency loaded into
   the page) is hostile, storage-key isolation (`same-origin.ts`) is worth
   nothing — same-origin means same-trust-domain. Cross-origin isolation is
   out of scope for this codebase.
4. **AI numeric-guard limits.** The guard constrains what the assistant
   *claims*; prompt contents still include per-source metrics the user opted
   into, and provider-side retention of those prompts is governed by the
   provider's policy, not by Pulse. `prepareForAi` minimises; it cannot
   prevent.
5. **Small-cell suppression without complementary suppression**
   (`disclosure.ts` header): a suppressed row can sometimes be recovered by
   subtracting published totals. Documented in each export's suppression rule;
   not eliminated.
6. **Load-path corruption contract has sharp edges** (pinned in
   `tests/store-recovery.test.ts`): duplicate dedupe keys collapse last-write-
   wins (D1), null rows reject with an undiagnosed TypeError (D2), failed
   loads leave partial in-memory state (D3), missing-keyed rows load under
   `undefined` (D4), and future-schema rows load unmigrated (D5). These are
   recorded defects, not endorsements.
7. **The FDR budget tolerates a measured leak.** Under autocorrelated nulls a
   small number of false discoveries still publishes within a documented
   tolerance, each annotated with its ESS penalty (`tests/adversarial.test.ts`,
   "Autocorrelated nulls" block). Honest imperfection, deliberately pinned
   rather than hidden.

---

*Maintainers: update this document alongside any change to `src/privacy/*`,
the discovery guards, or the persistence layer. The mutation harness
(`scripts/mutation-check.mjs`, run manually via CI's `mutation-guards` job)
is the executable half of §4.2/§4.4 claims about evidence guards.*
