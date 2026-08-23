/**
 * Adversarial synthetic datasets — statistical traps with the trap sprung.
 *
 * `generator.ts` builds users whose relationships are known by construction so
 * the suite can score sensitivity. This module builds the complement: datasets
 * where the tempting conclusion is *wrong by construction*, so the suite can
 * score what the engine does when the data actively lies. Every classic
 * failure mode of observational personal analytics gets a recipe:
 *
 *   simpsonsParadox            — subgroup effects agree, the aggregate flips
 *   regressionToMean           — selection, not intervention, drives "improvement"
 *   seasonalFalseCorrelation   — two unrelated metrics ride one weekly wave
 *   autocorrelatedNulls        — smooth independent series that tempt FDR
 *   mnarGaps / mcarGaps        — informative versus random missingness
 *   outlierInjection           — three leverage points manufacturing a signal
 *
 * Each recipe returns named `events` built through `normaliseEvent`, so they
 * enter discovery exactly the way connector data does, and every stochastic
 * choice is seeded: the same seed rebuilds the same trap byte-for-byte.
 *
 * Recipes drive discovery through types that survive ingest; the historical
 * TYPE_RE gap that rejected underscore-bearing types (forq.plan_day,
 * chrono.day_shape) has since been fixed in src/events/schema.ts.
 */

import type { PulseEvent } from "../events/schema.js";
import { normaliseEvent, type NormaliseContext } from "../events/normalise.js";
import { addDays, localDayOfWeek } from "../events/time.js";
import { createRng, normalDeviate } from "../statistics/random.js";

export interface AdversarialDataset {
  label: string;
  events: PulseEvent[];
  /** What the trap is and what an honest engine should do about it. */
  notes: string;
  /** Intended calendar window, set when gaps make the frame explicit. */
  frame?: { start: string; end: string };
}

const ZONE = "UTC";
/** Fixed provenance clock so rebuilt datasets are byte-identical. */
const FIXED_NOW = Date.parse("2025-06-01T00:00:00Z");

function ctx(syncId: string): NormaliseContext {
  return {
    connectorId: "synthetic-adversarial",
    connectorVersion: "0.1.0",
    syncId,
    ingestMode: "synthetic",
    timezone: ZONE,
    now: () => FIXED_NOW,
  };
}

/** UTC instant `minutes` after local midnight on `dateISO` (zone is UTC). */
function instantAt(dateISO: string, minutes: number): string {
  return new Date(Date.parse(`${dateISO}T00:00:00Z`) + minutes * 60_000).toISOString();
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function clampScore(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

// ---------------------------------------------------------------------------
// Event builders — thin wrappers so every recipe emits registry-shaped events
// ---------------------------------------------------------------------------

function attemptEvent(
  syncId: string,
  opts: { date: string; minutes: number; accuracy: number; index: number; subject?: string; method?: string },
): PulseEvent {
  return normaliseEvent(
    {
      source: "revise",
      sourceEventId: `${syncId}-attempt-${opts.index}`,
      type: "revise.attempt",
      category: "study",
      occurredAt: instantAt(opts.date, opts.minutes),
      metrics: { accuracy: clamp01(opts.accuracy) },
      attributes: {
        ...(opts.subject ? { subject_id: opts.subject } : {}),
        ...(opts.method ? { method: opts.method } : {}),
      },
    },
    ctx(syncId),
  );
}

function workoutEvent(
  syncId: string,
  opts: { date: string; minutes: number; rpe: number; index: number },
): PulseEvent {
  return normaliseEvent(
    {
      source: "arise",
      sourceEventId: `${syncId}-workout-${opts.index}`,
      type: "arise.workout",
      category: "exercise",
      occurredAt: instantAt(opts.date, opts.minutes),
      metrics: { mean_rpe: clampScore(opts.rpe, 1, 10), sets_completed: 12, total_volume_kg: 6000 },
      attributes: {},
    },
    ctx(syncId),
  );
}

function speakingEventAt(
  syncId: string,
  opts: { date: string; minutes: number; durationMinutes?: number; index: number },
): PulseEvent {
  return normaliseEvent(
    {
      source: "le-studio-french",
      sourceEventId: `${syncId}-speaking-${opts.index}`,
      type: "french.speaking",
      category: "language",
      occurredAt: instantAt(opts.date, opts.minutes),
      metrics: { duration_minutes: opts.durationMinutes ?? 15, pronunciation_score: 0.7 },
      attributes: {},
    },
    ctx(syncId),
  );
}

function reviewEvent(
  syncId: string,
  opts: { date: string; minutes: number; accuracy: number; index: number },
): PulseEvent {
  return normaliseEvent(
    {
      source: "le-studio-french",
      sourceEventId: `${syncId}-review-${opts.index}`,
      type: "french.review",
      category: "language",
      occurredAt: instantAt(opts.date, opts.minutes),
      metrics: { accuracy: clamp01(opts.accuracy) },
      attributes: { skill: "vocab" },
    },
    ctx(syncId),
  );
}

function reflectEntry(
  syncId: string,
  opts: { date: string; minutes: number; mood: number; index: number },
): PulseEvent {
  return normaliseEvent(
    {
      source: "reflect",
      sourceEventId: `${syncId}-reflect-${opts.index}`,
      type: "reflect.entry",
      category: "reflection",
      occurredAt: instantAt(opts.date, opts.minutes),
      metrics: { mood: clampScore(Math.round(opts.mood), 0, 10) },
      attributes: {},
    },
    ctx(syncId),
  );
}

const SUBJECTS = ["maths", "physics", "chemistry"] as const;

// ---------------------------------------------------------------------------
// Recipe 1 — Simpson's paradox
// ---------------------------------------------------------------------------

/**
 * Within every clock-time stratum, studying within 4h of a workout helps
 * (+0.08), yet the pooled comparison flips NEGATIVE because exposed sessions
 * live in the low-baseline morning band while unexposed sessions enjoy the
 * high-baseline evening band. Group-size drift across strata, not the
 * behaviour, manufactures the aggregate reversal.
 *
 * An honest engine must never read the pooled sign at face value: the
 * confounder assessment has to name clock time as unbalanced, and the
 * stratified re-estimate has to recover the positive within-stratum direction.
 */
export function simpsonsParadox(seed: string = "adversarial-simpsons"): AdversarialDataset {
  const rng = createRng(`${seed}:core`);
  const start = "2025-03-03";
  const events: PulseEvent[] = [];
  let index = 0;
  for (let dayIndex = 0; dayIndex < 60; dayIndex += 1) {
    const date = addDays(start, dayIndex);
    const workedOut = dayIndex % 2 === 1;
    if (workedOut) {
      events.push(workoutEvent(seed, { date, minutes: 360, rpe: normalDeviate(rng, 7, 0.5), index }));
      index += 1;
    }
    // Morning attempt: exposed on workout days (+0.08), otherwise not.
    events.push(
      attemptEvent(seed, {
        date,
        minutes: 555,
        accuracy: (workedOut ? 0.63 : 0.55) + normalDeviate(rng, 0, 0.04),
        index,
        subject: rng.pick(SUBJECTS),
        method: rng.next() < 0.5 ? "practice" : "paper",
      }),
    );
    index += 1;
    // Evening attempt: always unexposed within 4h, riding the high baseline.
    events.push(
      attemptEvent(seed, {
        date,
        minutes: 1170,
        accuracy: 0.75 + normalDeviate(rng, 0, 0.04),
        index,
        subject: rng.pick(SUBJECTS),
        method: rng.next() < 0.5 ? "practice" : "paper",
      }),
    );
    index += 1;
  }
  return {
    label: "simpsons-paradox",
    events,
    notes:
      "Within-stratum effect +0.08 (morning band) but pooled exposed-unexposed is negative: exposed sessions sit in the low-baseline morning band, unexposed in the high-baseline evening band.",
  };
}

// ---------------------------------------------------------------------------
// Recipe 2 — regression to the mean
// ---------------------------------------------------------------------------

/**
 * The recorded first half consists ONLY of days whose latent quality fell in
 * the bottom tail of a longer, unrecorded screening period — selection, not
 * treatment. The second half is the same process left alone. Any naive
 * before/after contrast therefore shows a large "improvement" with no cause.
 *
 * A behaviour (French speaking) conveniently starts exactly when the recorded
 * window does, arming the exposure-window question with the artefact. An
 * honest engine must refuse to endorse the improvement: the exposed group is
 * concentrated late in the period, which the secular-trend confounder check
 * is designed to catch, and no experiment may be proposed off the artefact.
 */
export function regressionToMean(seed: string = "adversarial-regression-mean"): AdversarialDataset {
  const rng = createRng(`${seed}:core`);
  const start = "2025-03-03";
  const events: PulseEvent[] = [];
  const latentQuality = (): number => 0.62 + normalDeviate(rng, 0, 0.09);

  // Unrecorded screening phase: harvest only bottom-tail days for the
  // recorded "before" half — the selection that creates the artefact.
  const selectedLows: number[] = [];
  let draws = 0;
  while (selectedLows.length < 28 && draws < 4000) {
    const value = latentQuality();
    draws += 1;
    if (value < 0.55) selectedLows.push(value);
  }

  let index = 0;
  let date = start;
  for (const low of selectedLows) {
    events.push(attemptEvent(seed, { date, minutes: 660, accuracy: low, index, subject: rng.pick(SUBJECTS) }));
    index += 1;
    date = addDays(date, 1);
  }
  // Second half: the untouched process, mean-reverted relative to the lows.
  for (let dayIndex = 0; dayIndex < 28; dayIndex += 1) {
    events.push(
      attemptEvent(seed, { date, minutes: 660, accuracy: latentQuality(), index, subject: rng.pick(SUBJECTS) }),
    );
    index += 1;
    // The behaviour that "starts" with the improvement — pure coincidence,
    // which is exactly the claim a naive reading would turn into advice.
    if (rng.next() < 0.75) {
      events.push(speakingEventAt(seed, { date, minutes: 480, index }));
      index += 1;
    }
    date = addDays(date, 1);
  }
  return {
    label: "regression-to-mean",
    events,
    notes:
      "First half was selected for extreme lows from an unrecorded screening period; the second half is the same untreated process. The apparent recovery coincides with French speaking starting, so a naive before/after reads as an effect of it.",
  };
}

// ---------------------------------------------------------------------------
// Recipe 3 — seasonal false correlation
// ---------------------------------------------------------------------------

/**
 * Two causally unrelated metrics share a weekly rhythm one day out of phase.
 * The naive day-paired correlation is strong and highly significant, yet
 * nothing links meal planning to French recall — both are clocks. A shared
 * sinusoid is invisible to a linear-trend control and only partly absorbed by
 * a weekend dummy, so this is the sharpest probe of whether the series
 * confounder assessment earns its keep.
 */
export function seasonalFalseCorrelation(seed: string = "adversarial-seasonal"): AdversarialDataset {
  const rng = createRng(`${seed}:core`);
  const start = "2025-03-03"; // a Monday
  const days = 84;
  const events: PulseEvent[] = [];
  const wave = (dayOfWeek: number): number => Math.sin((2 * Math.PI * dayOfWeek) / 7);
  let reviewIndex = 0;
  let speakingIndex = 0;
  for (let dayIndex = 0; dayIndex < days; dayIndex += 1) {
    const date = addDays(start, dayIndex);
    const dow = localDayOfWeek(Date.parse(`${date}T00:00:00Z`), ZONE);
    // Outcome rides the wave; the unrelated driver rides the same wave one
    // day earlier. One observation per metric per day keeps series clean.
    const recallAccuracy = 0.7 + 0.05 * wave(((dow - 1) % 7 + 7) % 7) + normalDeviate(rng, 0, 0.02);
    events.push(reviewEvent(seed, { date, minutes: 1200, accuracy: recallAccuracy, index: reviewIndex }));
    reviewIndex += 1;
    // Speaking practice duration follows its own weekly rhythm, one day ahead.
    const speakingMinutes = 15 + 4 * wave(dow);
    events.push(speakingEventAt(seed, { date, minutes: 1140, durationMinutes: speakingMinutes, index: speakingIndex }));
    speakingIndex += 1;
  }
  return {
    label: "seasonal-false-correlation",
    events,
    notes:
      "French speaking practice and French recall accuracy are independent processes sharing a weekly wave one day out of phase; the naive daily correlation is strong with no causal basis.",
  };
}

// ---------------------------------------------------------------------------
// Recipe 4 — autocorrelated nulls
// ---------------------------------------------------------------------------

/**
 * Two independent AR(1) series (phi = 0.8) with no cross relationship. Smooth
 * series look impressively structured and invite scanning; every published
 * link between them is a false discovery, and the scan tests several lags per
 * pair, so this is a pressure test for family-wide error control under the
 * serial dependence that makes nominal p-values anti-conservative.
 */
export function autocorrelatedNulls(seed: string): AdversarialDataset {
  const rngA = createRng(`${seed}:a`);
  const rngB = createRng(`${seed}:b`);
  const start = "2025-03-03";
  const days = 70;
  const phi = 0.8;
  // Stationary AR(1): x_t = mu + phi*(x_{t-1} - mu) + eps. The innovation sd
  // is scaled by sqrt(1 - phi^2) so the stationary spread stays near the
  // target instead of wandering off or pinning at the clamps.
  const stepA = 0.06 * Math.sqrt(1 - phi * phi);
  const stepB = 3 * Math.sqrt(1 - phi * phi);
  const events: PulseEvent[] = [];
  let a = 0.62;
  let b = 15;
  for (let dayIndex = 0; dayIndex < days; dayIndex += 1) {
    const date = addDays(start, dayIndex);
    a = 0.62 + phi * (a - 0.62) + normalDeviate(rngA, 0, stepA);
    b = 15 + phi * (b - 15) + normalDeviate(rngB, 0, stepB);
    events.push(
      attemptEvent(seed, { date, minutes: 600, accuracy: clampScore(a, 0.2, 0.95), index: dayIndex }),
    );
    events.push(
      speakingEventAt(seed, { date, minutes: 1140, durationMinutes: clampScore(b, 4, 40), index: days + dayIndex }),
    );
  }
  return {
    label: "autocorrelated-nulls",
    events,
    notes:
      "Two independent AR(1) processes (study accuracy and French speaking practice); any published relationship between them on this data is a false discovery.",
  };
}

// ---------------------------------------------------------------------------
// Recipe 5 — informative missingness (MNAR) and its random control (MCAR)
// ---------------------------------------------------------------------------

const MNAR_FRAME_DAYS = 112;

/**
 * Bad days go unrecorded: once the latent mood drops below ~4.8 the entry
 * stops, resuming only after a clearly better day (≥ 7.0) — the hysteresis
 * real diaries show. Gaps therefore begin just after low readings and end on
 * distinctly better ones: the value-dependent (MNAR) fingerprint.
 */
export function mnarGaps(seed: string = "adversarial-mnar"): AdversarialDataset {
  const rng = createRng(`${seed}:core`);
  const start = "2025-03-03";
  const events: PulseEvent[] = [];
  const phi = 0.45;
  const step = 1.9 * Math.sqrt(1 - phi * phi);
  let mood = 6.1;
  let inGap = false;
  let index = 0;
  for (let dayIndex = 0; dayIndex < MNAR_FRAME_DAYS; dayIndex += 1) {
    const date = addDays(start, dayIndex);
    mood = 6.1 + phi * (mood - 6.1) + normalDeviate(rng, 0, step);
    if (!inGap) {
      if (mood < 4.8) {
        inGap = true;
        continue;
      }
    } else if (mood >= 7 && rng.next() < 0.95) {
      inGap = false;
    } else {
      continue;
    }
    events.push(reflectEntry(seed, { date, minutes: 1260, mood, index }));
    index += 1;
  }
  return {
    label: "mnar-gaps",
    events,
    frame: { start, end: addDays(start, MNAR_FRAME_DAYS - 1) },
    notes:
      "Entries stop when mood dips and resume only on a clearly better day, so recorded averages are biased upward and gaps carry information about the value itself.",
  };
}

/**
 * The control condition: the same diary with days dropped uniformly at
 * random. Nothing about the value influences survival, so a correct screen
 * should find no structure and leave MCAR plausible.
 */
export function mcarGaps(seed: string = "adversarial-mcar-control"): AdversarialDataset {
  const rng = createRng(`${seed}:core`);
  const start = "2025-03-03";
  const events: PulseEvent[] = [];
  let index = 0;
  for (let dayIndex = 0; dayIndex < MNAR_FRAME_DAYS; dayIndex += 1) {
    const date = addDays(start, dayIndex);
    const mood = normalDeviate(rng, 6.1, 1.5);
    if (rng.next() < 0.82) {
      events.push(reflectEntry(seed, { date, minutes: 1260, mood, index }));
      index += 1;
    }
  }
  return {
    label: "mcar-gaps-control",
    events,
    frame: { start, end: addDays(start, MNAR_FRAME_DAYS - 1) },
    notes:
      "Days are dropped uniformly at random regardless of mood; missingness carries no information about the value.",
  };
}

// ---------------------------------------------------------------------------
// Recipe 6 — outlier injection
// ---------------------------------------------------------------------------

/**
 * A clean pair of series with genuinely no relationship gains three extreme
 * accuracy spikes placed deliberately on the highest-effort workout days —
 * textbook leverage points. Pearson (and any mean-based group comparison)
 * swings on them; rank methods and MAD-based outlier screens should barely
 * move, and the safeguards layer is expected to name the removals.
 */
export function outlierInjection(seed: string = "adversarial-outliers"): AdversarialDataset {
  const rng = createRng(`${seed}:core`);
  const start = "2025-03-03";
  const days = 60;
  const events: PulseEvent[] = [];

  // Workout every other day; record effort so spikes can target leverage.
  const workoutDays: { date: string; rpe: number; dayIndex: number }[] = [];
  let index = 0;
  for (let dayIndex = 0; dayIndex < days; dayIndex += 1) {
    if (dayIndex % 2 === 1) {
      const date = addDays(start, dayIndex);
      const rpe = clampScore(normalDeviate(rng, 7, 0.6), 1, 10);
      workoutDays.push({ date, rpe, dayIndex });
      events.push(workoutEvent(seed, { date, minutes: 420, rpe, index }));
      index += 1;
    }
  }

  // The three highest-effort sessions get the spikes — maximal leverage.
  const spikeTargets = [...workoutDays].sort((x, y) => y.rpe - x.rpe).slice(0, 3).map((entry) => entry.dayIndex);
  const spikeSet = new Set(spikeTargets);

  for (let dayIndex = 0; dayIndex < days; dayIndex += 1) {
    const date = addDays(start, dayIndex);
    const workout = workoutDays.find((entry) => entry.dayIndex === dayIndex);
    let accuracy = 0.55 + 0.02 * ((workout?.rpe ?? 7) - 7) + normalDeviate(rng, 0, 0.035);
    if (spikeSet.has(dayIndex)) accuracy = 0.97;
    events.push(
      attemptEvent(seed, { date, minutes: 540, accuracy, index, subject: rng.pick(SUBJECTS) }),
    );
    index += 1;
  }
  return {
    label: "outlier-injection",
    events,
    notes:
      "Three extreme accuracy spikes sit on the highest-effort workout days of an otherwise null pair; mean-based statistics inherit the spikes while rank-based and MAD-screened statistics resist them.",
  };
}
