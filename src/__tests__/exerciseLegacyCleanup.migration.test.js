'use strict';
// 301 — remove the pre-master library rows from the shared exercise library.
//
// The properties worth pinning:
//   1. Only live shared rows outside the 592-record master are targeted.
//   2. Every candidate is copied to the archive backup before any deletion.
//   3. A row is hard-deleted only when nothing references it; the rest is
//      archived so plans and history keep resolving.
//   4. Custom studio rows are never touched.

const fs = require('fs');
const path = require('path');

const sql = fs.readFileSync(
  path.join(__dirname, '..', 'db', 'migrations', '301_purge_legacy_exercise_library.sql'),
  'utf8',
).replace(/--[^\n]*/g, ' ');

describe('legacy exercise cleanup (301)', () => {
  it('targets only live shared rows outside the master set', () => {
    expect(sql).toMatch(/organization_id IS NULL/g);
    expect(sql).toMatch(/deleted_at IS NULL/g);
    expect(sql).toMatch(/archived_at IS NULL/g);
    expect(sql).toMatch(/family IS NULL/g);
    expect(sql).not.toMatch(/SET organization_id/i);
    expect(sql).not.toMatch(/family = NULL/i);
  });

  it('copies candidates to the archive backup before deleting', () => {
    const backup = sql.indexOf('INSERT INTO archive.exercise_legacy_301_backup');
    const del = sql.indexOf('DELETE FROM exercises');
    expect(backup).toBeGreaterThan(-1);
    expect(del).toBeGreaterThan(backup);
    expect(sql).toMatch(/ON CONFLICT \(id\) DO NOTHING/i);
  });

  it('hard-deletes only unreferenced rows', () => {
    const del = sql.match(/DELETE FROM exercises e([\s\S]*?);/i);
    expect(del).not.toBeNull();
    for (const table of [
      'workout_exercises',
      'archive.workout_template_exercises',
      'workout_session_exercises',
      'archive.exercise_performances',
      'archive.personal_records',
      'workout_training_maxes',
      'exercise_favorites',
      'exercise_relations',
    ]) {
      expect(del[1]).toMatch(new RegExp(`NOT EXISTS \\(SELECT 1 FROM ${table.replace('.', '\\.')} `, 'i'));
    }
  });

  it('archives whatever is left instead of breaking a reference', () => {
    const update = sql.match(/UPDATE exercises e\s+SET archived_at = NOW\(\)([\s\S]*)/i);
    expect(update).not.toBeNull();
    expect(update[1]).toMatch(/is_active = FALSE/);
    expect(update[0]).toMatch(/family IS NULL/);
  });
});
