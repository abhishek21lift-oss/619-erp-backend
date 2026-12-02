'use strict';
// 299 + 300 — the supplied 592-record Global Exercise Master import.
//
// The properties that are easy to break and expensive to notice:
//
//   1. The set is exactly 592 unique source records, not "whatever the VALUES
//      block happens to hold".
//   2. Every record resolves to one shared row; the three rows 297 already
//      archived stay archived, and nothing is deleted or re-archived.
//   3. The nine supplied body groups are stored, separate from the anatomical
//      muscle_group the programming engine reads.
//   4. Primary/secondary/stretched come from the supplied target, never
//      invented, and a matched row ends with one primary.
//   5. No descriptions, cues, media or equipment guesses are authored.
//   6. Re-running converges: every insert is guarded and every link is
//      ON CONFLICT / NOT EXISTS.

const fs = require('fs');
const path = require('path');

const read = (name) => fs.readFileSync(
  path.join(__dirname, '..', 'db', 'migrations', name), 'utf8',
);
const strip = (sql) => sql.replace(/--[^\n]*/g, ' ');
const schema = strip(read('299_exercise_master_schema.sql'));
const importSql = strip(read('300_exercise_master_library.sql'));

describe('exercise master schema (299)', () => {
  it('adds the nine-group body_group column without removing anything', () => {
    expect(schema).toMatch(/ADD COLUMN IF NOT EXISTS body_group TEXT/i);
    for (const group of [
      'Chest', 'Back', 'Shoulders', 'Arms', 'Legs', 'Core', 'Cardio',
      'Power & Athletic', 'Mobility & Recovery',
    ]) {
      expect(schema).toContain(`'${group}'`);
    }
    expect(schema).toMatch(/CREATE INDEX IF NOT EXISTS exercises_body_group_idx/i);
    expect(schema).not.toMatch(/DROP COLUMN/i);
  });

  it('allows the fourth muscle role and the missing equipment row', () => {
    expect(schema).toMatch(/CHECK \(role IN \('primary', 'secondary', 'stabilizer', 'stretched'\)\)/i);
    expect(schema).toMatch(/INSERT INTO equipment_types[\s\S]*'cardio-machine', 'Cardio Machine'/i);
    expect(schema).toMatch(/ON CONFLICT \(slug\) DO NOTHING/i);
  });
});

describe('exercise master import (300)', () => {
  const ids = [...importSql.matchAll(/^ {2}\('(EX\d{4})'/gm)].map((m) => m[1]);

  it('carries exactly 592 unique source records', () => {
    expect(ids).toHaveLength(592);
    expect(new Set(ids).size).toBe(592);
    expect(ids[0]).toBe('EX0001');
    expect(ids[ids.length - 1]).toBe('EX0592');
  });

  it('never deletes or archives an exercise', () => {
    expect(importSql).not.toMatch(/DELETE\s+FROM\s+exercises/i);
    expect(importSql).not.toMatch(/TRUNCATE\s+exercises/i);
    expect(importSql).not.toMatch(/SET\s+archived_at\s*=/i);
  });

  it('matches only shared rows and keeps the three archived duplicates', () => {
    const resolve = importSql.match(/UPDATE _exercise_master m\s+SET exercise_id[\s\S]*?;/i);
    expect(resolve).not.toBeNull();
    expect(resolve[0]).toMatch(/e\.organization_id IS NULL/g);
    expect(importSql).toMatch(/archived_at IS NOT NULL/);
    expect(importSql).toMatch(/verification_status = 'duplicate_review'/);
    // A studio's custom row is never renamed, remapped or overwritten.
    expect(importSql).not.toMatch(/SET organization_id/i);
  });

  it('stores the supplied body groups as editorial classification', () => {
    for (const group of [
      'Power & Athletic', 'Mobility & Recovery', 'Chest', 'Back', 'Shoulders',
      'Arms', 'Legs', 'Core', 'Cardio',
    ]) {
      expect(importSql).toContain(`'${group}'`);
    }
    expect(importSql).toMatch(/SET body_group = m\.body_group/);
    expect(importSql).toMatch(/SET body_group = muscle_group/);
  });

  it('builds the muscle map without inventing stabilizers', () => {
    expect(importSql).toMatch(/role_stretched/);
    expect(importSql).toMatch(/'stretched'/);
    expect(importSql).toMatch(/CASE WHEN m\.role_stretched THEN 'stretched' ELSE 'primary' END/);
    expect(importSql).toMatch(/SET role = 'secondary'\s+FROM _exercise_master m/);
    expect(importSql).not.toMatch(/'stabilizer'/);
  });

  it('does not author descriptions, cues, media or equipment guesses', () => {
    for (const column of [
      'description', 'instructions', 'coaching_cues', 'common_mistakes',
      'safety_tips', 'video_url', 'image_url', 'gif_url',
    ]) {
      expect(importSql).not.toMatch(new RegExp(`\\b${column}\\b`, 'i'));
    }
    expect(importSql).not.toContain('Unspecified?');
    expect(importSql).not.toContain('Dumbbell / Kettlebell');
    expect(importSql).toMatch(/LEFT JOIN equipment_types q ON q\.slug = m\.equipment_slug/);
  });

  it('is re-runnable without duplicate rows, aliases or muscle links', () => {
    expect(importSql).toMatch(/AND NOT EXISTS \(\s*SELECT 1 FROM exercises e WHERE e\.slug = m\.slug/i);
    // A primary-only target must not blank the legacy secondary_muscles text.
    expect(importSql).toMatch(/AND EXISTS \(SELECT 1 FROM unnest\(m\.secondary_muscles\)\)/i);
    expect(importSql).toMatch(/ON CONFLICT DO NOTHING/i);
    expect(importSql).toMatch(/ON CONFLICT \(exercise_id, muscle_id\) DO NOTHING/i);
    expect(importSql).toMatch(/UPDATE _exercise_master m\s+SET exercise_id = e\.id/);
  });

  it('leaves every new row in review without downgrading a verified row', () => {
    expect(importSql).toMatch(/'needs_review'/);
    expect(importSql).toMatch(/WHEN e\.verification_status IN \('verified', 'duplicate_review'\)/);
    expect(importSql).not.toMatch(/SET verification_status = 'verified'/);
  });
});
