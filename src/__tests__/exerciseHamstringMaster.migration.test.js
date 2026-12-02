'use strict';
// 298_hamstring_exercise_master.sql — the curated 79-exercise Hamstrings set.
//
// This migration is stricter than 297: the source list reuses rows that already
// exist under another spelling, so it must rename in place (keeping every
// plan/logged-set FK) instead of archiving the old row and inserting a new one.
//
//   1. The set is exactly 79 rows, not "whatever the VALUES block holds".
//   2. Nothing is archived or deleted; the legacy id survives the rename.
//   3. The old name stays searchable as an alias.
//   4. Classification only — no invented descriptions, cues, media or heads.

const fs = require('fs');
const path = require('path');

const MIGRATION = path.join(
  __dirname, '..', 'db', 'migrations', '298_hamstring_exercise_master.sql',
);
const sql = fs.readFileSync(MIGRATION, 'utf8');
const body = sql.replace(/--[^\n]*/g, ' ');

describe('hamstring exercise master migration', () => {
  it('carries exactly the 79 canonical rows', () => {
    const rows = body.match(/^\s*\('/gm) || [];
    expect(rows.length).toBe(79);
  });

  it('never deletes or archives an exercise', () => {
    expect(body).not.toMatch(/DELETE\s+FROM\s+exercises/i);
    expect(body).not.toMatch(/TRUNCATE\s+exercises/i);
    // `archived_at = NULL` inside the metadata UPDATE is fine; an archive
    // statement that sets it is not.
    expect(body).not.toMatch(/SET\s+archived_at\s*=/i);
  });

  it('renames the legacy row before inserting, so history keeps its id', () => {
    const rename = body.indexOf('UPDATE exercises e\nSET slug = m.slug');
    const insert = body.indexOf('INSERT INTO exercises (name, slug, muscle_group)');
    expect(rename).toBeGreaterThan(-1);
    expect(insert).toBeGreaterThan(rename);
    expect(body.slice(rename, insert)).toMatch(/e\.organization_id IS NULL/);
  });

  it('keeps the old name as an alias after the rename', () => {
    expect(body).toMatch(/INSERT INTO exercise_aliases \(exercise_id, organization_id, alias\)/i);
    expect(body).toMatch(/SELECT e\.id, NULL, m\.old_name/i);
    expect(body).toMatch(/ON CONFLICT DO NOTHING/i);
    // The supplied label for a row whose instructions are not a stretch stays
    // searchable even though the canonical name keeps its strength meaning.
    expect(body).toMatch(/Prone Manual Hamstring Stretch/);
  });

  it('replaces the muscle map with a fixed primary/secondary/stabilizer end state', () => {
    expect(body).toMatch(/DELETE FROM exercise_muscles em/i);
    for (const role of ['primary', 'secondary', 'stabilizer']) {
      expect(body).toMatch(new RegExp(`'${role}'`, 'i'));
    }
    expect(body).toMatch(/ON CONFLICT \(exercise_id, muscle_id\) DO UPDATE SET role/i);
  });

  it('does not invent hamstring heads or coaching content', () => {
    expect(body).not.toMatch(/biceps femoris|semitendinosus|semimembranosus/i);
    const meta = body.match(/UPDATE exercises e\s+SET name = m\.name[\s\S]*?;/i);
    expect(meta).not.toBeNull();
    for (const column of ['description', 'instructions', 'coaching_cues', 'video_url', 'image_url']) {
      expect(meta[0]).not.toMatch(new RegExp(`\\b${column}\\s*=`));
    }
    expect(meta[0]).toMatch(/verification_status = 'needs_review'/);
  });
});
