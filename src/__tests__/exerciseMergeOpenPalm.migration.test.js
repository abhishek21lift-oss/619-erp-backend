'use strict';
// 304 — merge the two names of one kettlebell drill and flag the squat cluster.
//
// The properties worth pinning:
//   1. Only the two shared rows are touched; a custom row is never involved.
//   2. Every usage table is repointed before the duplicate is retired.
//   3. Unique-per-owner rows are merged, not dropped.
//   4. Soft delete only. A hard DELETE would strip an old export of the id.
//   5. The squat cluster is flagged for review, never archived or renamed.
//   6. Idempotent: every statement matches live rows only.

const fs = require('fs');
const path = require('path');

const sql = fs.readFileSync(
  path.join(
    __dirname, '..', 'db', 'migrations',
    '304_merge_open_palm_kettlebell_clean.sql',
  ),
  'utf8',
);
const body = sql.replace(/--[^\n]*/g, ' ');

describe('304 merge open-palm kettlebell clean', () => {
  it('touches only the two shared slugs', () => {
    expect(body).toMatch(/keep\.slug = 'open-palm-kettlebell-clean'/);
    expect(body).toMatch(/dup\.slug = 'one-arm-open-palm-kettlebell-clean'/);
    expect(body).toMatch(/keep\.organization_id IS NULL/);
    expect(body).toMatch(/dup\.organization_id IS NULL/);
    expect(body).toMatch(/keep\.deleted_at IS NULL/);
    expect(body).toMatch(/dup\.deleted_at IS NULL/);
    expect(body).toMatch(/keep\.archived_at IS NULL/);
    expect(body).toMatch(/dup\.archived_at IS NULL/);
  });

  it('repoints every live usage table before retiring the duplicate', () => {
    const retire = body.indexOf('SET deleted_at = NOW()');
    expect(retire).toBeGreaterThan(-1);

    for (const table of ['workout_exercises', 'workout_session_exercises']) {
      const at = body.indexOf(`UPDATE ${table}`);
      expect(at).toBeGreaterThan(-1);
      expect(at).toBeLessThan(retire);
    }
  });

  it('never touches tables 193/195 moved to the archive schema', () => {
    for (const table of [
      'workout_template_exercises',
      'exercise_performances',
      'personal_records',
    ]) {
      expect(body).not.toMatch(new RegExp(`UPDATE ${table}\\b`));
      expect(body).not.toMatch(new RegExp(`FROM ${table}\\b`));
    }
  });

  it('merges rows that are unique per owner instead of dropping a side', () => {
    expect(body).toMatch(/ON CONFLICT \(client_id, exercise_id\) DO UPDATE/);
    expect(body).toMatch(/GREATEST\(\s*workout_training_maxes\.training_max_kg/);
    expect(body).toMatch(/ON CONFLICT \(user_id, exercise_id\) DO UPDATE/);
    expect(body).toMatch(
      /use_count = exercise_recent_usage\.use_count \+ EXCLUDED\.use_count/,
    );
    expect(body).toMatch(/INSERT INTO exercise_favorites[\s\S]*?ON CONFLICT DO NOTHING/);
    expect(body).toMatch(/p\.dup_id IN \(r\.exercise_id, r\.related_exercise_id\)/);
    // A keep<->duplicate relation would become a self-relation.
    expect(body).toMatch(
      /r\.exercise_id <> p\.keep_id\s+AND r\.related_exercise_id <> p\.keep_id/,
    );
  });

  it('soft-deletes and never hard-deletes an exercise row', () => {
    expect(body).not.toMatch(/DELETE\s+FROM\s+exercises\b/i);
    expect(body).toMatch(/UPDATE exercises d\s+SET deleted_at = NOW\(\),/);
    expect(body).toMatch(/is_active = FALSE/);
    expect(body).toMatch(/verification_status = 'duplicate_review'/);
  });

  it('keeps the retired spelling searchable', () => {
    expect(body).toMatch(/INSERT INTO exercise_aliases/);
    expect(body).toMatch(/SELECT p\.keep_id, NULL, d\.name/);
    expect(body).toMatch(/search_keywords = NULLIF\(btrim\(concat_ws/);
  });

  it('flags the squat cluster without archiving or renaming it', () => {
    expect(body).toMatch(/slug IN \('barbell-full-squat', 'olympic-squat'\)/);
    expect(body).toMatch(/verification_status IS DISTINCT FROM 'duplicate_review'/);
    expect(body).not.toMatch(/archived_at\s*=\s*NOW\(\)/i);
    expect(body).not.toMatch(/SET\s+name\s*=/i);
  });

  it('is idempotent: the retire matches live rows only', () => {
    expect(body).toMatch(/d\.deleted_at IS NULL/);
  });
});
