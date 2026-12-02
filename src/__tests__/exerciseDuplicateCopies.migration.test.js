'use strict';
// 296_retire_duplicate_exercise_copies.sql — the last visible duplicate.
//
// 288 retired `Pullups` / `Pushups`. `Ab Roller (Copy)` stayed because it is a
// studio's custom row and the owner had not confirmed it was disposable. The
// confirmation is now on record, so this migration retires it — and any other
// custom `<built-in> (Copy)` row — only when nothing references it.
//
// These tests pin the properties that are easy to lose in a later edit:
//
//   1. Soft delete only. A hard DELETE would strip an old export of the row it
//      still resolves by id.
//   2. The target is custom, org-owned rows named `<built-in> (Copy)` whose
//      base name is a live built-in — not a studio's own exercise that happens
//      to end in "(Copy)".
//   3. Every usage table guards the update. A used copy is somebody's plan or
//      history and must stay even when the name looks like debris.
//   4. Idempotent: the UPDATE matches live rows only.

const fs = require('fs');
const path = require('path');

const MIGRATION = path.join(
  __dirname, '..', 'db', 'migrations', '296_retire_duplicate_exercise_copies.sql',
);
const sql = fs.readFileSync(MIGRATION, 'utf8');
const body = sql
  .split('\n')
  .map((line) => line.replace(/--.*$/, ''))
  .join('\n');

describe('296 retire duplicate exercise copies', () => {
  it('soft-deletes and never hard-deletes an exercise row', () => {
    expect(body).not.toMatch(/DELETE\s+FROM\s+exercises\b/i);
    expect(body).toMatch(/UPDATE exercises e\s+SET deleted_at = NOW\(\),\s+is_active = FALSE/i);
  });

  it('only targets live, custom, org-owned copies of a live built-in', () => {
    expect(body).toMatch(/e\.deleted_at IS NULL/i);
    expect(body).toMatch(/e\.is_custom/i);
    expect(body).toMatch(/e\.organization_id IS NOT NULL/i);
    expect(body).toMatch(/lower\(e\.name\) LIKE '% \(copy\)'/i);
    expect(body).toMatch(/b\.deleted_at IS NULL/i);
    expect(body).toMatch(/b\.organization_id IS NULL/i);
    expect(body).toMatch(/lower\(btrim\(left\(e\.name, length\(e\.name\) - 7\)\)\)/i);
  });

  it('refuses to retire a copy that anything still uses', () => {
    expect(body).toMatch(/NOT EXISTS \(SELECT 1 FROM workout_exercises/i);
    expect(body).toMatch(/NOT EXISTS \(SELECT 1 FROM workout_session_exercises/i);
    expect(body).toMatch(/NOT EXISTS \(SELECT 1 FROM exercise_recent_usage/i);
    expect(body).toMatch(/NOT EXISTS \(SELECT 1 FROM exercise_favorites/i);
    expect(body).toMatch(/NOT EXISTS \(SELECT 1 FROM workout_training_maxes/i);
    expect(body).toMatch(/exercise_relations rel/i);
    expect(body).toMatch(/rel\.exercise_id = e\.id OR rel\.related_exercise_id = e\.id/i);
  });
});
