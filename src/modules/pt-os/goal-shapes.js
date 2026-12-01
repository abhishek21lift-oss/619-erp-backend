'use strict';

// The deterministic goal shapes.
//
// Kept in their own module because two consumers need the same numbers: the
// generator that builds a session, and the audit that judges a model's plan.
// Importing them from workout-generator would pull the generator's cardio,
// powerlifting and sequencing dependencies into the audit for three constants.

/** Movement patterns a balanced session tries to cover, in priority order. */
const PATTERN_COVERAGE = Object.freeze(['Squat', 'Hinge', 'Horizontal Push', 'Horizontal Pull', 'Vertical Push', 'Vertical Pull', 'Carry', 'Anti-Extension']);

/** Goal → how many main exercises and which patterns come first. */
const GOAL_SHAPE = Object.freeze({
  strength: { mainCount: 5, patterns: ['Squat', 'Hinge', 'Horizontal Push', 'Horizontal Pull', 'Vertical Push'], cardioMinutes: 0 },
  powerlifting: { mainCount: 4, patterns: ['Squat', 'Hinge', 'Horizontal Push', 'Vertical Push'], cardioMinutes: 0 },
  hypertrophy: { mainCount: 6, patterns: ['Horizontal Push', 'Horizontal Pull', 'Squat', 'Vertical Push', 'Vertical Pull', 'Hinge'], cardioMinutes: 10 },
  fat_loss: { mainCount: 4, patterns: ['Squat', 'Horizontal Push', 'Horizontal Pull', 'Hinge'], cardioMinutes: 20 },
  endurance: { mainCount: 4, patterns: ['Squat', 'Horizontal Pull', 'Core', 'Hinge'], cardioMinutes: 25 },
  general_fitness: { mainCount: 5, patterns: ['Squat', 'Horizontal Push', 'Horizontal Pull', 'Hinge', 'Anti-Extension'], cardioMinutes: 15 },
});

const DEFAULT_SHAPE = GOAL_SHAPE.general_fitness;

module.exports = { PATTERN_COVERAGE, GOAL_SHAPE, DEFAULT_SHAPE };
