'use strict';

// The preview generator follows the same K11 split table as the audit.
// Lifting days stay inside their family; "abs + cardio" days carry real main
// work so the preview save path does not drop them.

const { generateWorkout } = require('../modules/pt-os/workout-generator');

const ex = (id, name, movementPattern, extra = {}) => ({
  id, name, movementPattern, mechanic: 'compound', category: 'Strength', ...extra,
});
const pool = [
  ex(1, 'Back Squat', 'Squat'), ex(2, 'Leg Press', 'Squat'), ex(3, 'Romanian Deadlift', 'Hinge'),
  ex(4, 'Walking Lunge', 'Lunge'), ex(5, 'Bench Press', 'Horizontal Push'),
  ex(6, 'Overhead Press', 'Vertical Push'), ex(7, 'Barbell Row', 'Horizontal Pull'),
  ex(8, 'Lat Pulldown', 'Vertical Pull'), ex(9, 'Triceps Pushdown', 'Isolation'),
  ex(10, 'Biceps Curl', 'Isolation'), ex(11, 'Plank', 'Anti-Extension'),
  ex(12, 'Cable Crunch', 'Core'), ex(13, 'Treadmill', 'Locomotion', { category: 'Cardio' }),
];

const focuses = (draft) => draft.sessions.map((s) => s.focus);

test('intermediate 6 days follows the K11 week', () => {
  const draft = generateWorkout({
    client: { goal: 'general_fitness', experience: 'intermediate' }, pool,
    options: { daysPerWeek: 6 },
  });
  expect(focuses(draft)).toEqual(['Lower body', 'Cardio + abs', 'Upper body', 'Cardio + abs', 'Lower body', 'Cardio + abs']);
});

test('advanced 6 days uses the triple split', () => {
  const draft = generateWorkout({
    client: { goal: 'general_fitness', experience: 'advanced' }, pool,
    options: { daysPerWeek: 6 },
  });
  expect(focuses(draft)).toEqual(['Lower body', 'Cardio + abs', 'Pull', 'Cardio + abs', 'Push', 'Cardio + abs']);
});

test('push and pull days never mix the opposite family', () => {
  const draft = generateWorkout({
    client: { goal: 'general_fitness', experience: 'advanced' }, pool,
    options: { daysPerWeek: 3 },
  });
  const push = draft.sessions.find((s) => s.focus === 'Push');
  const pull = draft.sessions.find((s) => s.focus === 'Pull');
  const lower = draft.sessions.find((s) => s.focus === 'Lower body');
  for (const e of push.mainWork) expect(['Horizontal Push', 'Vertical Push', 'Isolation']).toContain(e.movementPattern);
  for (const e of pull.mainWork) expect(['Horizontal Pull', 'Vertical Pull', 'Isolation']).toContain(e.movementPattern);
  for (const e of lower.mainWork) expect(['Squat', 'Hinge', 'Lunge', 'Isolation']).toContain(e.movementPattern);
});

test('a cardio day is saveable: core rows plus conditioning, no strength family', () => {
  const draft = generateWorkout({
    client: { goal: 'general_fitness', experience: 'beginner' }, pool,
    options: { daysPerWeek: 6 },
  });
  const cardioDay = draft.sessions.find((s) => s.focus === 'Cardio + abs');
  expect(cardioDay.mainWork.length).toBeGreaterThan(0);
  for (const e of cardioDay.mainWork) expect(['Anti-Extension', 'Core', 'Rotation']).toContain(e.movementPattern);
  expect(cardioDay.conditioning).not.toBeNull();
});

test('cardio disabled turns a cardio day into a core session', () => {
  const draft = generateWorkout({
    client: { goal: 'general_fitness', experience: 'beginner' }, pool,
    options: { daysPerWeek: 6, includeCardio: false },
  });
  const cardioDay = draft.sessions.find((s) => s.focus === 'Core + abs');
  expect(cardioDay).toBeTruthy();
  expect(cardioDay.conditioning).toBeNull();
});
