'use strict';
// 320_exercise_pdf_library.sql — the Deeksha Week 1-5 PDF names and the
// requested stretching categories join the shared library.
//
// Properties that are easy to break and expensive to notice:
//
//   1. The set is exactly the 32 reviewed rows (18 new PDF strength names,
//      8 stretches and 6 revived archived rows), not whatever VALUES holds.
//   2. Archived rows are revived by exact legacy slug, never deleted or
//      re-archived; studio custom rows are never touched.
//   3. The PDF spellings stay searchable as global aliases.
//   4. Classification only — no descriptions, cues, media or equipment guesses.
//   5. Re-running converges: guarded inserts and ON CONFLICT links/aliases.

const fs = require('fs');
const path = require('path');

const MIGRATION = path.join(
  __dirname, '..', 'db', 'migrations', '320_exercise_pdf_library.sql',
);
const sql = fs.readFileSync(MIGRATION, 'utf8');
const body = sql.replace(/--[^\n]*/g, ' ');

describe('PDF exercise library migration (320)', () => {
  const rows = [...body.matchAll(
    /^\s*\('(PDF_\d+)',\s*'([^']+)',\s*(NULL|'[^']+'),\s*'((?:[^']|'')+)'/gm,
  )].map((m) => ({
    sourceId: m[1],
    slug: m[2],
    reviveSlug: m[3] === 'NULL' ? null : m[3].slice(1, -1),
    name: m[4].replace(/''/g, "'"),
  }));

  it('carries exactly 32 unique reviewed rows', () => {
    expect(rows).toHaveLength(32);
    expect(new Set(rows.map((r) => r.sourceId)).size).toBe(32);
    expect(new Set(rows.map((r) => r.slug)).size).toBe(32);
    expect(rows[0].sourceId).toBe('PDF_01');
    expect(rows[rows.length - 1].sourceId).toBe('PDF_32');
  });

  it('contains the PDF names and the requested stretching categories', () => {
    const names = rows.map((r) => r.name);
    for (const name of [
      'Static Lunges', 'Unilateral Leg Press', 'Toe Raises',
      'Unilateral Leg Curls', 'Narrow-Grip Chin-Ups', 'Low Cable Row',
      'Supported Row', 'Dumbbell Prone High Row', 'Standing DB Curl',
      "Farmers' Walk", 'Flat Barbell Bench Press',
      'Decline Dumbbell Chest Press', 'Incline Dumbbell Chest Press',
      'Forward Crunch', 'High Pulley Lateral Flexion',
      'Seated Trunk Rotation', 'Parallel Bar Dips',
      'Decline Close-Grip Bench Press', 'Triceps Cable Pushdown',
      'Barbell Deadlift', 'Calf Press', 'Seated Calf Raises',
      'Standing / Straight-Leg Calf Raises', 'Hammer Curls',
      'Glute Stretch', 'Lumbar Stretch', 'Chest Stretch',
      'Abdominal Stretch', 'Biceps Stretch', 'Triceps Stretch',
      'Shoulder Stretch', 'Full-Body Stretch',
    ]) {
      expect(names).toContain(name);
    }
  });

  it('revives only the six exact archived legacy slugs', () => {
    const revived = rows.filter((r) => r.reviveSlug).map((r) => r.reviveSlug).sort();
    expect(revived).toEqual([
      'barbell-deadlift', 'calf-press', 'hammer-curls',
      'seated-calf-raise', 'standing-calf-raises', 'triceps-pushdown',
    ]);
    // Triceps Pushdown moves to the PDF slug; its old name stays an alias.
    expect(rows.find((r) => r.reviveSlug === 'triceps-pushdown')).toMatchObject({
      slug: 'triceps-cable-pushdown',
      name: 'Triceps Cable Pushdown',
    });
    expect(body).toContain("'Triceps Pushdown'");
  });

  it('never hard-deletes or newly archives an exercise', () => {
    expect(body).not.toMatch(/DELETE\s+FROM\s+exercises/i);
    expect(body).not.toMatch(/TRUNCATE\s+exercises/i);
    expect(body).not.toMatch(/SET\s+archived_at\s*=/i);
    expect(body).toMatch(/archived_at = NULL/);
  });

  it('touches only shared rows and guards revival/insertion', () => {
    const revive = body.match(/UPDATE exercises e\s+SET name = m\.name[\s\S]*?;/i);
    expect(revive).not.toBeNull();
    expect(revive[0]).toMatch(/e\.organization_id IS NULL/);
    expect(revive[0]).toMatch(/e\.archived_at IS NOT NULL/);
    expect(revive[0]).toMatch(/x\.slug = m\.slug[\s\S]*x\.id <> e\.id/);
    expect(body).toMatch(/INSERT INTO exercises \([\s\S]*?WHERE NOT EXISTS \(\s*SELECT 1 FROM exercises e WHERE e\.slug = m\.slug/i);
    expect(body).toMatch(/UPDATE _pdf_exercise m\s+SET exercise_id = e\.id[\s\S]*?e\.organization_id IS NULL/);
  });

  it('builds the muscle map and aliases without duplicate links', () => {
    expect(body).toContain("WHEN m.role_stretched THEN 'stretched' ELSE 'primary' END");
    expect(body).toMatch(/ON CONFLICT \(exercise_id, muscle_id\) DO NOTHING/);
    expect(body).toMatch(/INSERT INTO exercise_aliases \(exercise_id, organization_id, alias\)/);
    expect(body).toMatch(/ON CONFLICT DO NOTHING/);
    for (const alias of [
      'Lateral Flexion', 'Prone High Row', 'Dumbbell Bent-Over Row',
      'Front Squat', 'Barbell Push Press', 'Dumbbell Push Press',
      'Standing Overhead Press', 'Lower Back Stretch', 'Abs Stretch',
      'Full Body Stretches',
    ]) {
      expect(body).toContain(`'${alias}'`);
    }
  });

  it('leaves new/revived rows in review without inventing content', () => {
    for (const column of [
      'description', 'instructions', 'coaching_cues', 'common_mistakes',
      'safety_tips', 'video_url', 'image_url', 'gif_url',
    ]) {
      expect(body).not.toMatch(new RegExp(`\\b${column}\\b`, 'i'));
    }
    expect(body).toContain("'needs_review'");
    expect(body).not.toMatch(/SET verification_status = 'verified'/i);
  });
});
