'use strict';

// K11's level-specific weekly split, in one place.
//
// Two consumers need the same answer to "is this the right shape of week for
// this client": the audit that judges a model's plan, and the deterministic
// generator that writes one. Keeping the table here means the two cannot
// disagree, and a printed template is changed in exactly one row.
//
// K11 counts ACTIVE days, not lifting days. The app's `training_days` is total
// sessions, so the table below maps it explicitly: a beginner's printed week is
// three full-body days plus three cardio+abs days, which is six sessions.
// Frequencies K11 does not print are derived by its own stated principle
// (linear progression, minimum overlap, one rest day) and marked `derived`.

const FOCUS = Object.freeze({
  FULL_BODY: 'full_body',
  UPPER: 'upper',
  LOWER: 'lower',
  PUSH: 'push',
  PULL: 'pull',
  CARDIO: 'cardio',
});

const FB = FOCUS.FULL_BODY;
const U = FOCUS.UPPER;
const L = FOCUS.LOWER;
const PUSH = FOCUS.PUSH;
const PULL = FOCUS.PULL;
const C = FOCUS.CARDIO;

const SPLIT_POLICY = Object.freeze({
  beginner: Object.freeze({
    2: [[FB, FB]],
    3: [[FB, FB, FB]],
    4: [[FB, C, FB, FB]],
    5: [[FB, C, FB, C, FB]],
    6: [[FB, C, FB, C, FB, C]],
  }),
  intermediate: Object.freeze({
    2: [[L, U], [U, L]],
    3: [[L, U, L], [U, L, U]],
    4: [[L, C, U, L], [U, C, L, U]],
    5: [[L, C, U, C, L], [U, C, L, C, U]],
    6: [[L, C, U, C, L, C], [U, C, L, C, U, C]],
  }),
  advanced: Object.freeze({
    2: [[U, L]],
    3: [[L, PULL, PUSH]],
    4: [[L, C, PULL, PUSH], [L, L, PULL, PUSH]],
    5: [[L, C, PULL, C, PUSH], [L, L, C, PULL, PUSH]],
    6: [[L, C, PULL, C, PUSH, C], [L, L, C, PULL, C, PUSH]],
  }),
  athlete: Object.freeze({
    2: [[U, L]],
    3: [[L, PULL, PUSH]],
    4: [[L, C, PULL, PUSH], [L, L, PULL, PUSH]],
    5: [[L, C, PULL, C, PUSH], [L, L, C, PULL, PUSH], [L, PULL, PULL, PUSH, PUSH]],
    6: [[L, C, PULL, C, PUSH, C], [L, L, C, PULL, C, PUSH], [L, L, PULL, PULL, PUSH, PUSH]],
  }),
});

// Frequencies K11 prints as a whole week (Scheduling slides 17-25). Every other
// row in the table is derived from one of these.
const PRINTED = new Set(['beginner:6', 'intermediate:6', 'advanced:6', 'athlete:6']);

const NOTES = Object.freeze({
  beginner: 'K11 beginner week: full body Mon/Wed/Fri, cardio+abs Tue/Thu/Sat',
  intermediate: 'K11 intermediate week: lower / abs+cardio / upper / cardio, week 2 mirrors',
  advanced: 'K11 advanced: PPL triple split or four-day split, cardio between lifting days',
  athlete: 'K11 super advanced: lower / calves+cardio / pull / pull+cardio / push+abs / shoulders+cardio',
});

/**
 * The K11 shapes allowed for one level and session count.
 *
 * @returns {{ allowed: string[][], source: 'printed'|'derived', note: string } | null}
 *          `null` means K11 has no basis for this frequency; callers must not
 *          invent a rule from it.
 */
function allowedSplits(level, trainingDays) {
  const key = String(level || '').toLowerCase();
  const days = Number(trainingDays);
  if (!Number.isInteger(days) || days < 2 || days > 6) return null;
  const row = SPLIT_POLICY[key]?.[days];
  if (!row) return null;
  const source = PRINTED.has(`${key}:${days}`) ? 'printed' : 'derived';
  const note = source === 'printed'
    ? NOTES[key]
    : `${NOTES[key]} (derived for ${days} sessions)`;
  return { allowed: row.map((sequence) => [...sequence]), source, note };
}

/**
 * What family each `movement_pattern` belongs to.
 *
 * Isolation, General and Mobility are neutral: an accessory can sit on any day
 * and must not decide its focus. Core work is neutral for the same reason.
 */
const PATTERN_FAMILY = Object.freeze({
  Squat: 'lower',
  Hinge: 'lower',
  Lunge: 'lower',
  'Horizontal Push': 'push',
  'Vertical Push': 'push',
  'Horizontal Pull': 'pull',
  'Vertical Pull': 'pull',
  Locomotion: 'cardio',
});

const CORE_PATTERNS = Object.freeze([
  'Core', 'Anti-Extension', 'Trunk Flexion', 'Rotation', 'Carry',
]);

/** A name the library and the plan can be compared on. */
function normaliseName(name) {
  return String(name ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * The focus of one session, inferred from the library rows its exercises
 * resolved to.
 *
 * Order matters and is K11's: cardio first (an "abs + cardio" day is a cardio
 * day), then the lifting families. A day that mixes families without being a
 * full-body day takes the larger side when the mix is lower plus one upper
 * family — K11's pull day carries the deadlift — and returns `null` when the
 * sides tie, so the audit reports that limit instead of inventing a split
 * verdict.
 */
function inferDayFocus(session, screened) {
  const exercises = Array.isArray(session?.exercises) ? session.exercises : [];
  if (!exercises.length || !(screened instanceof Map)) return null;

  const counts = { lower: 0, push: 0, pull: 0, cardio: 0, neutral: 0 };
  let resolved = 0;
  for (const ex of exercises) {
    const hit = screened.get(normaliseName(ex?.name));
    const pattern = hit?.movement_pattern;
    if (!pattern) continue;
    resolved += 1;
    const family = PATTERN_FAMILY[pattern];
    if (family) counts[family] += 1;
    else counts.neutral += 1;
  }
  if (!resolved) return null;

  const strength = counts.lower + counts.push + counts.pull;
  if (counts.cardio > 0 && (counts.cardio * 2 >= resolved || strength === 0)) {
    return FOCUS.CARDIO;
  }
  if (counts.lower && counts.push && counts.pull) return FOCUS.FULL_BODY;
  if (counts.push && counts.pull && !counts.lower) return FOCUS.UPPER;
  if (counts.lower && !counts.push && !counts.pull) return FOCUS.LOWER;
  if (counts.push && !counts.lower && !counts.pull) return FOCUS.PUSH;
  if (counts.pull && !counts.lower && !counts.push) return FOCUS.PULL;
  // Two families, one of them a leg lift. K11's own pull day carries the
  // deadlift, and a leg day can carry a press; the larger side names the day.
  // An even split stays `null` — that is the case the rule must not guess.
  if (counts.lower && counts.push && !counts.pull) {
    if (counts.push !== counts.lower) return counts.push > counts.lower ? FOCUS.PUSH : FOCUS.LOWER;
  }
  if (counts.lower && counts.pull && !counts.push) {
    if (counts.pull !== counts.lower) return counts.pull > counts.lower ? FOCUS.PULL : FOCUS.LOWER;
  }
  return null;
}

/**
 * A session's own label as a focus, or `null` when it names no family or more
 * than one. Used only to catch a label that contradicts the exercises.
 */
function focusFromLabel(label) {
  const value = String(label ?? '').toLowerCase();
  if (!value) return null;
  const families = new Set();
  if (/\bfull\b/.test(value) || /full[\s_-]*body/.test(value)) families.add(FOCUS.FULL_BODY);
  if (/\bupper\b/.test(value)) families.add(FOCUS.UPPER);
  if (/\blower\b/.test(value) || /\blegs?\b/.test(value)) families.add(FOCUS.LOWER);
  if (/\bpush\b/.test(value)) families.add(FOCUS.PUSH);
  if (/\bpull\b/.test(value)) families.add(FOCUS.PULL);
  if (/\bcardio\b/.test(value) || /\bconditioning\b/.test(value)) families.add(FOCUS.CARDIO);
  if (families.size !== 1) return null;
  return [...families][0];
}

/**
 * The pattern list a generator should fill for one focus.
 *
 * `full_body` and `cardio` are `null`: the goal shape still decides a full-body
 * day, and a cardio day is core work plus conditioning rather than a pattern
 * list. Exported for the generator only.
 */
const FOCUS_PATTERNS = Object.freeze({
  [FOCUS.FULL_BODY]: null,
  [FOCUS.UPPER]: Object.freeze(['Horizontal Push', 'Horizontal Pull', 'Vertical Push', 'Vertical Pull']),
  [FOCUS.LOWER]: Object.freeze(['Squat', 'Hinge', 'Lunge']),
  [FOCUS.PUSH]: Object.freeze(['Horizontal Push', 'Vertical Push']),
  [FOCUS.PULL]: Object.freeze(['Horizontal Pull', 'Vertical Pull']),
  [FOCUS.CARDIO]: null,
});

module.exports = {
  FOCUS,
  allowedSplits,
  inferDayFocus,
  focusFromLabel,
  normaliseName,
  FOCUS_PATTERNS,
  CORE_PATTERNS,
};
