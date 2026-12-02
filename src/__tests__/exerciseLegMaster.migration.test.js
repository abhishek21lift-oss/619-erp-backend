'use strict';
// 297_leg_exercise_master.sql — the curated leg set replaces the legacy
// Quadriceps section without deleting a row.
//
// Three properties are easy to break in a later edit and invisible until a
// trainer or a member notices:
//
//   1. The set is 132 rows, not "whatever the VALUES block happens to hold".
//   2. Legacy rows are archived, never deleted — plans, logged sets and
//      personal records still point at their ids, and the resolver must be
//      able to say what they were.
//   3. The rename never takes the old name away: the alias is written from
//      `old_name` before the row is archived, so "Leg Extensions" still finds
//      "Leg Extension".

const fs = require('fs');
const path = require('path');

const MIGRATION = path.join(
  __dirname, '..', 'db', 'migrations', '297_leg_exercise_master.sql',
);
const sql = fs.readFileSync(MIGRATION, 'utf8');
const body = sql.replace(/--[^\n]*/g, ' ');

describe('leg exercise master migration', () => {
  it('carries exactly the 132 canonical rows', () => {
    const rows = body.match(/^\s*\('/gm) || [];
    expect(rows.length).toBe(132);
  });

  it('never hard-deletes an exercise', () => {
    expect(body).not.toMatch(/DELETE\s+FROM\s+exercises/i);
    expect(body).not.toMatch(/TRUNCATE\s+exercises/i);
  });

  it('archives only global Quadriceps rows outside the master set', () => {
    const archive = body.match(/UPDATE exercises e\s+SET archived_at[\s\S]*?;/i);
    expect(archive).not.toBeNull();
    expect(archive[0]).toMatch(/e\.organization_id IS NULL/);
    expect(archive[0]).toMatch(/e\.primary_muscle_id = \(SELECT id FROM muscles WHERE slug = 'quadriceps'\)/);
    expect(archive[0]).toMatch(/NOT EXISTS \(SELECT 1 FROM _leg_master m WHERE m\.slug = e\.slug\)/);
    // A custom studio row must never be caught by the shared-library cleanup.
    expect(archive[0]).not.toMatch(/e\.organization_id =/);
  });

  it('keeps the old name as an alias after the rename', () => {
    expect(body).toMatch(/INSERT INTO exercise_aliases \(exercise_id, organization_id, alias\)/i);
    expect(body).toMatch(/SELECT e\.id, NULL, m\.old_name/i);
    expect(body).toMatch(/ON CONFLICT DO NOTHING/i);
  });

  it('adds the muscle role the master set needs', () => {
    expect(body).toMatch(/CHECK \(role IN \('primary','secondary','stabilizer'\)\)/i);
    // The muscle does not exist in older databases; the insert must be safe.
    expect(body).toMatch(/INSERT INTO muscles[\s\S]*WHERE NOT EXISTS \(SELECT 1 FROM muscles WHERE slug = 'hip-flexors'\)/i);
  });

  it('does not invent coaching content', () => {
    // Classification only. Descriptions, instructions, cues, safety notes and
    // media stay exactly as imported; flagging them needs review is the point.
    const meta = body.match(/UPDATE exercises e\s+SET name = m\.name[\s\S]*?;/i);
    expect(meta).not.toBeNull();
    for (const column of ['description', 'instructions', 'coaching_cues', 'video_url', 'image_url']) {
      expect(meta[0]).not.toMatch(new RegExp(`\\b${column}\\s*=`));
    }
    expect(meta[0]).toMatch(/verification_status = 'needs_review'/);
  });
});
