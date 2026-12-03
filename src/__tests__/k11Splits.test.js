'use strict';

// The K11 level × frequency table, and the focus inference both the audit and
// the generator read. Pure functions: no DB, no clock, no randomness.

const {
  FOCUS, allowedSplits, inferDayFocus, focusFromLabel, normaliseName,
} = require('../modules/pt-os/k11-splits');

test('beginner 6-day is the printed 3 full-body + 3 cardio week', () => {
  expect(allowedSplits('beginner', 6)).toEqual({
    allowed: [['full_body', 'cardio', 'full_body', 'cardio', 'full_body', 'cardio']],
    source: 'printed',
    note: expect.any(String),
  });
});

test('every level and 2-6 days returns sequences of the right length', () => {
  for (const level of ['beginner', 'intermediate', 'advanced', 'athlete']) {
    for (let days = 2; days <= 6; days += 1) {
      const policy = allowedSplits(level, days);
      expect(policy).not.toBeNull();
      expect(policy.allowed.length).toBeGreaterThan(0);
      for (const sequence of policy.allowed) {
        expect(sequence).toHaveLength(days);
        for (const focus of sequence) expect(Object.values(FOCUS)).toContain(focus);
      }
    }
  }
});

test('beginner is never split', () => {
  for (let days = 2; days <= 6; days += 1) {
    const focuses = allowedSplits('beginner', days).allowed.flat();
    expect(focuses).not.toContain('push');
    expect(focuses).not.toContain('pull');
    expect(focuses).not.toContain('upper');
    expect(focuses).not.toContain('lower');
  }
});

test('intermediate 6-day is UB/LB alternating with cardio between', () => {
  expect(allowedSplits('intermediate', 6).allowed).toContainEqual(
    ['lower', 'cardio', 'upper', 'cardio', 'lower', 'cardio'],
  );
});

test('advanced 6-day accepts both printed shapes', () => {
  const { allowed } = allowedSplits('advanced', 6);
  expect(allowed).toContainEqual(['lower', 'cardio', 'pull', 'cardio', 'push', 'cardio']);
  expect(allowed).toContainEqual(['lower', 'lower', 'cardio', 'pull', 'cardio', 'push']);
});

test('athlete 5-day accepts the derived super-advanced shape', () => {
  expect(allowedSplits('athlete', 5).allowed).toContainEqual(
    ['lower', 'pull', 'pull', 'push', 'push'],
  );
});

test('no K11 basis returns null', () => {
  expect(allowedSplits('beginner', 1)).toBeNull();
  expect(allowedSplits('beginner', 7)).toBeNull();
  expect(allowedSplits('unknown', 3)).toBeNull();
  expect(allowedSplits(null, 3)).toBeNull();
});

const screened = new Map(Object.entries({
  'barbell bench press': { movement_pattern: 'Horizontal Push' },
  'overhead press': { movement_pattern: 'Vertical Push' },
  'triceps pushdown': { movement_pattern: 'Isolation' },
  'barbell row': { movement_pattern: 'Horizontal Pull' },
  'lat pulldown': { movement_pattern: 'Vertical Pull' },
  'biceps curl': { movement_pattern: 'Isolation' },
  'back squat': { movement_pattern: 'Squat' },
  'romanian deadlift': { movement_pattern: 'Hinge' },
  'walking lunge': { movement_pattern: 'Lunge' },
  'treadmill': { movement_pattern: 'Locomotion' },
  'plank': { movement_pattern: 'Anti-Extension' },
  'cable crunch': { movement_pattern: 'Core' },
}));
const day = (...names) => ({ exercises: names.map((name) => ({ name })) });

test('infers each lifting focus', () => {
  expect(inferDayFocus(day('Barbell Bench Press', 'Overhead Press', 'Triceps Pushdown'), screened)).toBe('push');
  expect(inferDayFocus(day('Barbell Row', 'Lat Pulldown', 'Biceps Curl'), screened)).toBe('pull');
  expect(inferDayFocus(day('Back Squat', 'Romanian Deadlift'), screened)).toBe('lower');
  expect(inferDayFocus(day('Barbell Bench Press', 'Barbell Row', 'Lat Pulldown'), screened)).toBe('upper');
  expect(inferDayFocus(day('Back Squat', 'Barbell Bench Press', 'Barbell Row'), screened)).toBe('full_body');
});

test('cardio day with abs classifies as cardio', () => {
  expect(inferDayFocus(day('Treadmill', 'Plank', 'Cable Crunch'), screened)).toBe('cardio');
  expect(inferDayFocus(day('Treadmill'), screened)).toBe('cardio');
});

test('mixed and unknown days are not guessed', () => {
  expect(inferDayFocus(day('Back Squat', 'Barbell Bench Press'), screened)).toBeNull();
  expect(inferDayFocus(day('Mystery Machine'), screened)).toBeNull();
});

test('a two-family day takes the larger side', () => {
  // K11's pull day carries the deadlift; the pulls outnumber the hinge.
  expect(inferDayFocus(day('Barbell Row', 'Lat Pulldown', 'Romanian Deadlift'), screened)).toBe('pull');
  // The same hinge on a legs day does not turn it into a pull day.
  expect(inferDayFocus(day('Back Squat', 'Walking Lunge', 'Romanian Deadlift'), screened)).toBe('lower');
  expect(inferDayFocus(day('Back Squat', 'Barbell Bench Press'), screened)).toBeNull();
});

test('labels map to the same vocabulary', () => {
  expect(focusFromLabel('Pull day')).toBe('pull');
  expect(focusFromLabel('Lower body')).toBe('lower');
  expect(focusFromLabel('Legs')).toBe('lower');
  expect(focusFromLabel('Upper body')).toBe('upper');
  expect(focusFromLabel('Full body')).toBe('full_body');
  expect(focusFromLabel('Cardio + abs')).toBe('cardio');
  expect(focusFromLabel('Push + Pull')).toBeNull();
});

test('normaliseName folds punctuation and spacing', () => {
  expect(normaliseName('  Leg Press (Machine) ')).toBe('leg press machine');
});
