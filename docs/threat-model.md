# Pulse — Privacy Threat Model

Scope: Pulse is a **local-first personal-evidence engine**. It ingests life
events from connectors and sibling apps, derives statistical findings over
them, and lets one person act on that evidence. Everything in this document
describes the system **as shipped**, with file references so each claim can be
audited against source. No marketing language: where a defence is partial, or
where a defence exists as a library but is not wired into the shipped path,
that is stated next to it.

Two rules this document follows, because the previous version of it broke both:

1. A ✅ means the mitigation runs in the code a user actually exercises. A
   helper that exists, is well tested, and is never called by a shipped path
   is described as a helper — not as a mitigation.
2. Every file reference is a line range that can be opened and read.

---

## 1. Assets

| Asset | Where it lives | Notes |
|---|---|---|
| Raw events | event store (`src/events/store.ts`), schema in `src/events/schema.ts` | The factual record of a life: workouts, meals, reviews, readings. Metrics are numeric; free text lives only in `notes` (`schema.ts:101`) and never enters analytics. |
| Free-text reflections | `reflect.*` events, marked `sensitivity: "sensitive"` by default (`src/events/normalise.ts:56`, `DEFAULT_SENSITIVE_SOURCES`) | Highest-sensitivity content: journal entries with mood/energy/stress ratings plus prose. |
| Hypothesis library & experiment ledger | `src/hypotheses/library.ts`, `src/experiments/*`, ledgers under `src/discovery/replication.ts`, `contradictions.ts` | Reveals what the user believes and tests about themselves — intimate even though it contains no raw events. |
| Insight history & collections | `src/history/insight-history.ts`, `insight-collections.ts` | A longitudinal record of every published/rejected claim; a diary of one's intellectual life. |
| Export bundles | full export (`src/privacy/export.ts`), research export (`src/privacy/research-export.ts`) | Portable aggregates of everything above. The research export is gated: it must survive `assertNoRawContent` before it is returned (`research-export.ts`, the call at the end of `buildResearchExport`). The shipped download writes plain JSON and is **not** signed — see §4.4. |
| Encryption keys / passphrases | held by the user; key material handled in `src/privacy/encryption.ts` | AES-GCM envelopes are only as strong as these. Lost keys mean lost data **by design** — see §5. |
| The AI provider key | `src/ai/settings.ts` | Stored inside the encrypted vault (`createEncryptedAiSettingsStore`), not in a sibling localStorage key, and never written next to its own ciphertext. A wrong passphrase yields `mode: "offline"`, not a readable key. |
| Consent state | `src/privacy/consent.ts` (`ConsentRegistry`) | Gates which sources may sync, which may be exported, and which may feed AI processing. |
| Audit trail | `src/privacy/audit.ts` (`PrivacyAuditLog`, class at `audit.ts:191`) | Append-only, hash-chained, content-free (metadata keys whitelisted at `AUDIT_META_KEYS`, values length-capped). Written on the shipped paths — consent, deletion, export, sync — and shown, chain-verified, in the Sources & privacy view. See §4.3. |
| The synced copy of the vault | the account/sync server (`src/ui/account.ts`) | Optional. The server holds a sealed blob it cannot open (§4.7). |

## 2. Trust boundaries and entry points

1. **Same-origin sibling apps** → `src/connectors/same-origin.ts`; Arise/Forq/Reflect read *their own* storage keys and consent flags (`ARISE_STORAGE_KEY`, `FORQ_PULSE_OPT_IN_KEY`, `REFLECT_CONSENT_KEY`; see `tests/same-origin.test.ts`). Boundary assumption: same-origin script execution is trusted.
2. **Wearable / vendor APIs** → `src/connectors/wearable.ts`, `wearables.ts`, `health-events.ts` (health.platform exports), `src/connectors/sdk.ts` for third-party readers.
3. **Tabular imports** → `src/connectors/tabular.ts`; arbitrary user-supplied files become events through the same normalisation boundary (`normaliseEvent`, `assertValidEvent` in `schema.ts:280`).
4. **Local persistence** → localStorage/IndexedDB via `BlobStorage` (`encryption.ts`: `createLocalStorageBlobStorage`), encrypted adapters (`createEncryptedAdapter`), plain memory adapter (`store.ts:433-443`).
5. **Share / research exports** → `export.ts`, `research-export.ts`. The research export must survive `assertNoRawContent` before it is returned, and the check runs inside the builder, not in the caller (`research-export.ts`; `assertNoRawContent` at `redaction.ts:83`).
6. **AI provider calls** → prompt assembly is composed of engine-computed statistics only (`ask/answer.ts` — "under the numeric guard … it never produces [numbers] itself"). The last gate before anything leaves the device is `redactForPrompt` (`ai/guard.ts:148`), which flattens control characters and caps length; user-supplied attribute values are masked out of the text the provider receives (`maskAttributeValues`, `privacy/redaction.ts`; applied in `ui/panels/AskPanel.tsx:258-284`).
7. **Classifier question routing (opt-in)** → `ask/classifier.ts`. When — and only when — the user turns on *Settings → AI → Question routing*, a question that Pulse's own regex rules cannot parse is sent to the endpoint the user configured, truncated to 500 characters (`ask/classifier.ts:37`, `MAX_QUESTION_LENGTH`), to be mapped onto one of the 9 intents Pulse already knows how to answer. Nothing else is sent: no events, no metrics, no notes, no answers. Off by default and independent of the narration mode, so an `offline` user can leave it off. See §4.6.
8. **Account & encrypted sync (optional)** → `src/ui/account.ts`. Where a deployment configures it, *Settings → Account & sync* offers Google sign-in and an explicit, manual upload of the local vault. The uploaded payload is the vault dump re-sealed with the vault passphrase; the passphrase never leaves the device. See §4.7.
9. **The in-process evidence API** → `src/evidence-api/api.ts` (`transport: "in-process"`). A read-only facade over the live evidence graph, callable by code inside the page, not a network service. Its export hand-offs go through the same gated research export.

> There is no telemetry. `summariseForTelemetry` (`redaction.ts:46`) is a library helper that produces a small-cohort-suppressed summary; no shipped code path calls it and no data is sent anywhere for measurement. An earlier version of this document listed it as an entry point. It is not one.

## 3. Adversaries

- **A1 Local malware** on the user's device.
- **A2 Curious co-user** of a shared device (no malware, just access).
- **A3 Malicious imported file** (crafted CSV/JSON fed to tabular import).
- **A4 Compromised vendor API** returning hostile or poisoned data.
- **A5 Network observer** positioned to see AI-provider traffic, or sync traffic.
- **A6 Breach of the optional sync server** or of any backup it holds.
- **A7 The user's own cloud account** (email address, sign-in state) in a deployment that enables sync.

## 4. STRIDE per boundary, mapped to shipped mitigations

Legend: ✅ shipped mitigation · 📦 ships as a library, not on the shipped path · ⚠️ residual (see §5).

### 4.1 Same-origin sibling-app boundary (entry point 1)

| Threat | Mitigation | Reference |
|---|---|---|
| Spoofing — sibling app impersonates another's data | Connector reads only its app's own namespaced storage key and its own consent flag; refuses to invent timestamps | ✅ `same-origin.ts`; `tests/same-origin.test.ts` ("refuse to invent a timestamp") |
| Tampering — sibling writes forged records into Pulse | Records still cross the universal validation boundary (`assertValidEvent`, strict numeric/ISO checks, `schema.ts:165-280`) before storage; dedupe makes replay a no-op (`store.ts:226-240`) | ✅ |
| Information disclosure — Pulse exfiltrates sibling data beyond consent | Consent registry gates sync per source; sensitive sources excluded unless explicitly requested everywhere downstream (`store.query` default, `store.ts:422`; export paths honour it too) | ✅ `consent.ts`, `store.ts:422` |
| Elevation of privilege — sibling flips Pulse consent flags | Consent flags live in each app's own opt-in keys; Pulse honours but does not grant them unilaterally | ⚠️ same-origin trust assumed uncompromised (§5) |

### 4.2 Vendor/wearable APIs and imports (entry points 2–3)

| Threat | Mitigation | Reference |
|---|---|---|
| Tampering — vendor/import feeds poisoned numbers that manufacture false findings | Discovery is wrapped in evidence guards: minimum-sample gates (`safeguards.ts:55-77`), family correction BH/BY (`multiple.ts`), negative-control suspicion (`rigour.ts:negativeOutcomeCheck`), holdout replication (`holdout.ts`), confounder adjustment (`confounders.ts`), causal-language ban (`finding.ts:137-139`); guarded by `scripts/mutation-check.mjs` | ✅ |
| Information disclosure — import file leaks content into notes/analytics | Connectors may describe only *what happened*; derived fields computed centrally (`normalise.ts` header); free text never enters the prompt path — the prompt is built from engine statistics and the user's attribute values are masked out of it (`ai/guard.ts:148`, `privacy/redaction.ts`) | ✅ |
| DoS — pathological file wedges ingest | Strict schema validation rejects malformed rows loudly at the boundary (`validateEvent`/`assertValidEvent`, `schema.ts:165-280`) rather than admitting NaN/Infinity that would poison statistics silently | ✅ |
| Repudiation — "where did this reading come from?" | Every event carries provenance (connector id/version/sync id/raw hash, `schema.ts:70`) and quality scoring flags unstable sources (`quality/score.ts` via `pulse.quality()`) | ✅ |

### 4.3 Local persistence (entry point 4)

| Threat | Mitigation | Reference |
|---|---|---|
| Information disclosure — device thief/co-user reads the store | AES-GCM (256-bit) with PBKDF2-HMAC-SHA256 @ 310k iterations (`encryption.ts:17`, `encryption.ts:74-77`); whole-store encryption adapters (`createEncryptedAdapter`) | ✅ against offline reading of stolen media; ⚠️ useless while unlocked session is compromised (§5) |
| Tampering — silent rewrite of stored history | Re-ingest detects upstream edits via `provenance.rawHash` and reports them as *updates*, not silent rewrites (`store.ts:231-234`); insight history persists through a serial queue so out-of-order writes can't clobber newer snapshots (`pulse.ts:293`) | ✅ |
| Repudiation — "did Pulse delete what I asked it to?" | Content-free, append-only, hash-chained audit trail (`audit.ts`), now written on the shipped paths: every connection, revocation, deletion, export and sync appends an entry, and the Sources & privacy view verifies the chain on render and reports a break rather than hiding it. The trail persists in its own encrypted store. It is still not a system of record against an adversary holding the passphrase (§5, residual risk 7) | ✅ for the honest user; ⚠️ against vault compromise | `audit.ts`, `pulse.ts` (`recordAudit`), `ui/panels/SourcesPanel.tsx` |
| Elevation of privilege — corrupt payload smuggles foreign-schema rows | Load-path behaviour pinned by `tests/store-recovery.test.ts`; note DEFECT D5 there: future-schema entries currently load unmigrated — known gap, not yet fixed | ⚠️ |

### 4.4 Share / research exports (entry point 5)

| Threat | Mitigation | Reference |
|---|---|---|
| Information disclosure — raw events or free text escape in a "science" share | The research export carries **no raw events, no free text, no authored beliefs**, and the builder refuses to return a payload that would carry any: `assertNoRawContent` runs inside `buildResearchExport` and throws on a violation, so a bad payload fails the export instead of shipping it. Sensitive sources are excluded unless requested by name | ✅ `research-export.ts`, `redaction.ts:83` |
| Tampering — recipient edits a shared bundle and attributes it to Pulse | `signExport`/`verifyExport` implement HMAC-SHA-256 over a canonical serialisation and make "unchanged since signing" checkable — but **the shipped download writes plain, unsigned JSON** (`ui/panels/SourcesPanel.tsx:12-20`). The recipient has no way to check the file's provenance | 📦 `lifecycle.ts:212` (`signExport`) |
| Re-identification of tiny cohorts in published tables | `suppressSmallCells` (min cell 5) and `kAnonymityCheck` (k = 3) ship and fail closed, and the export documents the rule it applied. **They are controls for aggregate, multi-subject tables. The research export is a single-subject file about one person**, so k-anonymity over equivalence classes does not apply to it, and no shipped path applies small-cell suppression to it | 📦 `disclosure.ts:53`, `disclosure.ts:96` |
| MNAR distortion — gaps in self-reported data bias shared conclusions | Missingness diagnostics distinguish MCAR vs MNAR (`robustness.ts: mnarDiagnostics`; pinned in `tests/adversarial.test.ts` "Informative missingness") and honesty controls annotate findings accordingly | ✅ |

### 4.5 AI provider calls (entry point 6)

| Threat | Mitigation | Reference |
|---|---|---|
| Information disclosure — private prose leaves the device in prompts | The prompt is assembled from engine-computed statistics. Every attribute value and every note the user's own events carry is masked out of the text the provider receives (`maskAttributeValues`, `privacy/redaction.ts`; `ui/panels/AskPanel.tsx:258-284`), and the last gate flattens control characters and caps length so an imported value cannot forge a new prompt line or become the whole prompt (`redactForPrompt`, `ai/guard.ts:148-155`). Sensitive sources are excluded from AI by default (`consent.ts:141-142`, `allowAiProcessing`) | ✅ |
| Hallucinated numbers presented as the user's data | Answers are composed locally from computed statistics; the model sits "under the numeric guard" and cannot originate figures (`ask/answer.ts` header, `ai/guard.ts:85-101`). Causal language in an explanation is rejected outright (`ai/guard.ts:197-203`) | ✅ |
| Network observer reads payloads in transit | Transport security is delegated to the provider endpoint (HTTPS) | ⚠️ nothing above TLS is asserted in-repo; a malicious local proxy sees whatever the app sends (already text-free by the guards above) |

> `prepareForAi` (`redaction.ts:112`) filters and strips events for a prompt. **It is not on the shipped prompt path** — the shipped path is `ask/answer.ts` → `buildNarrativeRequest` → `buildPrompt`. The helper remains a library function for callers that want to hand a raw event list to a model.

### 4.6 Classifier question routing (entry point 7)

| Threat | Mitigation | Reference |
|---|---|---|
| The user's typed questions leave the device without them knowing | Off by default; a dedicated consent switch separate from the narration mode, with its own endpoint field. `resolveClassifierClient` returns `null` unless `enabled` **and** a URL are both present, so a half-finished setting degrades to the deterministic parser rather than calling out | ✅ `ai/settings.ts` |
| More than the question leaves the device | The request body is `{ taxonomy, question }` and nothing else. Truncated to 500 characters. No event data, metric values, connector payloads or free-text notes are in scope — the classifier infers *intent*, not answers | ✅ `ask/classifier.ts` (`MAX_QUESTION_LENGTH`, `classify`) |
| A classifier response routes a question into an analysis it cannot support | Versioned taxonomy with mismatch rejection; only the 9 declared intents map, everything else degrades to `unknown`; confidence floor of 0.7; a 5s ceiling; malformed, non-2xx and network failures all fail closed to the deterministic parse | ✅ `ask/classifier.ts`, `ask/intents.ts` (`resolveIntent`) |
| The classifier's answer is trusted as if it were the engine's | It never is. It returns an intent label only. Every number in the answer is then computed on-device by the existing `ask/answer.ts` pipeline, under the same numeric guard as the narration providers | ✅ `ask/answer.ts` (`answerFromParse`) |
| Consent silently persists or silently disappears | Stored encrypted inside the vault with the rest of the AI settings, and re-read on every boot, so clearing it revokes on next load. Saving the narration settings explicitly carries the consent across rather than dropping it | ✅ `ai/settings.ts`, `ui/AiSettings.tsx` |
| A project-wide endpoint or token baked into the bundle | Nothing reads an env var for this path; the endpoint and optional token are entered at runtime and stored encrypted at rest, exactly like the BYOK keys | ✅ `ai/settings.ts` (`resolveClassifierClient`) |

### 4.7 Account & encrypted sync (entry point 8)

| Threat | Mitigation | Reference |
|---|---|---|
| Information disclosure — personal data readable on the server | What is uploaded is `exportKvBackup`'s dump of the local vault, whose values are already ciphertext, sealed once more with the vault passphrase into a single `EncryptedBlob`. The passphrase never leaves the device, so the server, its database and any backup of it hold something none of them can open | ✅ `ui/account.ts:104-153` |
| Tampering — one device silently overwrites another's copy | The push is a server-side compare-and-swap: a PUT declares the remote version it believes it is replacing, and the server writes only if that version is still current. A conflict is refused and reported, not merged | ✅ `ui/account.ts:118-143` |
| Tampering — a client bug uploads plaintext | The sync route refuses any payload that is not a sealed blob | ✅ (server route; the client builds the sealed blob itself) |
| Information disclosure — account metadata | The server learns the email address and when the user last uploaded. Nothing uploads automatically: signing in sends nothing, pressing *Upload this device* does | ⚠️ A6/A7 — an email address is personal data, and a breach of the sync server exposes the ciphertext and that address |
| Repudiation — "who uploaded this?" | The sync record carries an account and an upload timestamp. The local audit trail records every source sync | ⚠️ the trail is per-device; it cannot say which *account* uploaded, only which device did |

### 4.8 The in-process evidence API (entry point 9)

| Threat | Mitigation | Reference |
|---|---|---|
| Spoofing — a caller reaches data it should not | The facade is read-only, in-process, and exposes query methods that carry no raw events, metric attributes or notes; export methods are explicit, privacy-aware hand-offs | ✅ `evidence-api/api.ts` |
| Information disclosure — the export hand-off leaks | The research-export hand-off returns the same gated payload as the download path, because the gate lives in the builder | ✅ `privacy/research-export.ts` |

## 5. Residual risks, stated plainly

1. **Device compromise defeats everything local.** Malware running as the user
   (A1) reads plaintext after decryption, logs keystrokes for the passphrase,
   or simply reads the screen. Encryption protects data at rest, not a
   compromised runtime. No in-repo mechanism changes this.
2. **Lost keys are unrecoverable — BY DESIGN.** AES-GCM envelopes have no
   escrow (`encryption.ts`). Forgetting the passphrase destroys the store, and
   destroys the synced copy too, because the server cannot open it either.
   `rotateKey` (`lifecycle.ts:107`) re-encrypts stored records under a new
   passphrase, but it is a library function with no shipped entry point, and
   it cannot recover an unknown old passphrase. This is the cost of holding no
   server-side copy; it is accepted, not solved.
3. **Same-origin trust assumes sibling apps are uncompromised.** If a sibling
   app (or any same-origin script, e.g. a compromised dependency loaded into
   the page) is hostile, storage-key isolation (`same-origin.ts`) is worth
   nothing — same-origin means same-trust-domain. Cross-origin isolation is
   out of scope for this codebase.
4. **AI numeric-guard limits.** The guard constrains what the assistant
   *claims*; provider-side retention of the prompts is governed by the
   provider's policy, not by Pulse. The masking and the last gate minimise
   what is sent; they cannot prevent a provider from keeping it.
5. **Small-cell suppression without complementary suppression**
   (`disclosure.ts` header): a suppressed row can sometimes be recovered by
   subtracting published totals. This matters for aggregate tables; the
   shipped research export is single-subject and does not apply the control.
6. **The shipped export is unsigned.** `signExport` exists and is tested, but
   the download path writes plain JSON, so a recipient cannot verify that a
   file came from Pulse or that it was not edited in transit. The file's
   integrity rests on transport and on the reader's judgement.
7. **The audit trail is written, but it is not a system of record.** The
   shipped paths now append an entry for every connection, revocation,
   deletion, export and sync, and the chain is verified on render — but the
   trail lives in the same vault as the data it describes, so an attacker with
   the passphrase can delete the entry as easily as the data. It answers "what
   did Pulse do?" for the honest user; it does not answer "did Pulse do
   anything else?" against an adversary who holds the vault. Cross-app chain
   verification (`crossapp.ts`) remains the only claim the format makes that
   does not depend on the store being untouched.
8. **Load-path corruption contract has sharp edges** (pinned in
   `tests/store-recovery.test.ts`): duplicate dedupe keys collapse last-write-
   wins (D1), null rows reject with an undiagnosed TypeError (D2), failed
   loads leave partial in-memory state (D3), missing-keyed rows load under
   `undefined` (D4), and future-schema rows load unmigrated (D5). These are
   recorded defects, not endorsements.
9. **The FDR budget tolerates a measured leak.** Under autocorrelated nulls a
   small number of false discoveries still publishes within a documented
   tolerance, each annotated with its ESS penalty (`tests/adversarial.test.ts`,
   "Autocorrelated nulls" block). Honest imperfection, deliberately pinned
   rather than hidden.
10. **Optional sync widens the blast radius.** With no account, a breach of
    Pulse costs a user nothing because there is no server-side copy. With one,
    a breach of the sync server costs the ciphertext and the account's email
    address. That is a trade the user makes explicitly, and the product says
    so in *Settings → Account & sync* — but it is a real widening.

---

*Maintainers: update this document alongside any change to `src/privacy/*`,
the discovery guards, or the persistence layer — and re-check every ✅ against
the shipped path before adding it. The mutation harness
(`scripts/mutation-check.mjs`, run manually via CI's `mutation-guards` job)
is the executable half of §4.2/§4.4 claims about evidence guards.*
