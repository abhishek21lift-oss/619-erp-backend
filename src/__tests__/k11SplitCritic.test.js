'use strict';

// The audit's split rule: does the week's composition match the K11 shape for
// this client's level and frequency?

const { auditPlan } = require('../modules/pt-os/plan-critic');
const { normaliseName } = require('../modules/pt-os/k11-splits');

const PATTERNS = {
  'Back Squat': 'Squat',
  'Romanian Deadlift': 'Hinge',
  'Bench Press': 'Horizontal Push',
  'Overhead Press': 'Vertical Push',
  'Barbell Row': 'Horizontal Pull',
  'Lat Pulldown': 'Vertical Pull',
  'Triceps Pushdown': 'Isolation',
  'Plank': 'Anti-Extension',
  'Treadmill': 'Locomotion',
};
const screened = new Map(Object.entries(PATTERNS).map(([name, pattern]) => [
  normaliseName(name),
  { name, movement_pattern: pattern, verdict: 'allow', reasons: [] },
]));
const day = (focus, names) => ({
  focus,
  estimated_minutes: 45,
  exercises: names.map((name) => ({
    name, sets: 3, reps: '8-10', rir_or_rpe: 'RIR 2', rest_seconds: 90,
  })),
});
function plan(days) {
  return {
    weeks: 4,
    goal: 'general_fitness',
    warm_up: '5 min',
    cool_down: '5 min',
    progression_notes: 'Add 2.5 kg when all sets hit the top rep.',
    weekly_schedule: Object.fromEntries(days.map((d, i) => [
      ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'][i], d,
    ])),
  };
}
const requested = (level, days) => ({ experience_level: level, training_days: days });

test('beginner 3-day push/pull/legs is a split mismatch worth a revision', () => {
  const a = auditPlan(plan([
    day('Push', ['Bench Press', 'Overhead Press']),
    day('Pull', ['Barbell Row', 'Lat Pulldown']),
    day('Legs', ['Back Squat', 'Romanian Deadlift']),
  ]), { screened, requested: requested('beginner', 3) });
  const v = a.violations.find((x) => x.rule === 'split_mismatch');
  expect(v.severity).toBe('major');
  expect(v.detail).toMatch(/full[_ ]body/i);
  expect(a.needs_revision).toBe(true);
});

test('beginner 3-day full body passes the split rule', () => {
  const a = auditPlan(plan([
    day('Full body', ['Back Squat', 'Bench Press', 'Barbell Row']),
    day('Full body', ['Romanian Deadlift', 'Overhead Press', 'Lat Pulldown']),
    day('Full body', ['Back Squat', 'Bench Press', 'Barbell Row']),
  ]), { screened, requested: requested('beginner', 3) });
  expect(a.violations.some((x) => x.rule === 'split_mismatch')).toBe(false);
});

test('advanced 6-day triple split passes', () => {
  const a = auditPlan(plan([
    day('Legs', ['Back Squat', 'Romanian Deadlift']),
    day('Cardio', ['Treadmill']),
    day('Pull', ['Barbell Row', 'Lat Pulldown']),
    day('Cardio', ['Treadmill']),
    day('Push', ['Bench Press', 'Overhead Press']),
    day('Cardio', ['Treadmill']),
  ]), { screened, requested: requested('advanced', 6) });
  expect(a.violations.some((x) => x.rule === 'split_mismatch')).toBe(false);
});

test('an unclassifiable day reports the limit, not a guessed split', () => {
  const a = auditPlan(plan([
    day('Legs', ['Back Squat']),
    day('Mystery', ['Mystery Machine']),
    day('Push', ['Bench Press']),
  ]), { screened, requested: requested('advanced', 3) });
  expect(a.violations.some((x) => x.rule === 'focus_unclear')).toBe(true);
  expect(a.violations.some((x) => x.rule === 'split_mismatch')).toBe(false);
});

test('a label that contradicts the exercises is a minor finding only', () => {
  const a = auditPlan(plan([
    day('Pull', ['Bench Press', 'Overhead Press', 'Triceps Pushdown']),
  ]), { screened, requested: requested('beginner', 1) });
  const v = a.violations.find((x) => x.rule === 'focus_mismatch');
  expect(v.severity).toBe('minor');
  expect(a.needs_revision).toBe(false);
});

test('the K11 pull day may carry the deadlift without suppressing the split check', () => {
  const a = auditPlan(plan([
    day('Legs', ['Back Squat']),
    day('Pull', ['Barbell Row', 'Lat Pulldown', 'Romanian Deadlift']),
    day('Push', ['Bench Press', 'Overhead Press']),
  ]), { screened, requested: requested('advanced', 3) });
  expect(a.violations.some((x) => x.rule === 'focus_unclear')).toBe(false);
  expect(a.violations.some((x) => x.rule === 'split_mismatch')).toBe(false);
});

test('a wrong day count stays a frequency fact and the split check does not crash', () => {
  const a = auditPlan(plan([
    day('Push', ['Bench Press']),
    day('Pull', ['Barbell Row']),
    day('Legs', ['Back Squat']),
  ]), { screened, requested: requested('advanced', 6) });
  expect(a.violations.some((x) => x.rule === 'frequency_mismatch')).toBe(true);
  // The generated 3 days are still a valid advanced 3-day split.
  expect(a.violations.some((x) => x.rule === 'split_mismatch')).toBe(false);
});

test('no experience level leaves the old behaviour unchanged', () => {
  const a = auditPlan(plan([day('Push', ['Bench Press'])]), {
    screened, requested: { training_days: 1 },
  });
  expect(a.violations.some((x) => x.rule.startsWith('split_'))).toBe(false);
  expect(a.violations.some((x) => x.rule === 'focus_mismatch')).toBe(false);
});
