// Reading and restoring a saved version.
//
// A snapshot is only useful if a trainer can open it and put it back. The
// listing endpoint has always shown a date and an exercise count; these tests
// pin the two missing verbs:
//
//   GET  /plans/:id/versions/:versionId          read the archived prescription
//   POST /plans/:id/versions/:versionId/restore  copy it back onto the live plan
//
// Restore must keep the live plan's id and assignments. It replaces the
// prescription, not the programme clients are attached to.

process.env.JWT_SECRET = 'test-secret-at-least-32-characters-long!!';

jest.mock('../db/pool', () => {
  const query = jest.fn();
  return { query, connect: jest.fn(async () => ({ query, release: () => {} })) };
});

let mockUser;
jest.mock('../middleware/auth', () => ({
  auth: (req, _res, next) => { req.user = mockUser; next(); },
  requireTrainer: (...a) => jest.requireActual('../middleware/rbac').requireTrainer(...a),
}));
jest.mock('../lib/screeningGate', () => ({
  checkScreeningGate: jest.fn(async () => ({ blocked: null, warnings: [] })),
}));

const request = require('supertest');
const express = require('express');
const pool = require('../db/pool');

const app = express();
app.use(express.json());
app.use('/api/workouts', require('../routes/workouts'));

const ORG = '11111111-1111-1111-1111-111111111111';
const PLAN = 'plan-live';
const SNAPSHOT = 'plan-snapshot';
const USER = { id: 'u-1', role: 'trainer', organization_id: ORG, trainer_id: null };

const sqls = () => pool.query.mock.calls.map(([s]) => String(s).replace(/\s+/g, ' '));
const find = (re) => sqls().find((s) => re.test(s));
const paramsOf = (re) => {
  const call = pool.query.mock.calls.find(([s]) => re.test(String(s).replace(/\s+/g, ' ')));
  return call ? call[1] : null;
};

const LIVE = { id: PLAN, organization_id: ORG, version: 4, parent_plan_id: null, duration_weeks: 8 };
const SNAP = {
  id: SNAPSHOT, parent_plan_id: PLAN, organization_id: ORG, version: 3,
  name: 'Base block', duration_weeks: 6, sessions_per_week: 4,
};

beforeEach(() => {
  mockUser = USER;
  pool.query.mockReset();
  pool.query.mockImplementation(async (sql) => {
    const s = String(sql).replace(/\s+/g, ' ');
    if (/SELECT wp\.id FROM workout_plans wp/.test(s)) return { rows: [{ id: PLAN }] };
    if (/SELECT \* FROM workout_plans\b/.test(s) && /parent_plan_id = \$2/.test(s)) {
      return { rows: [SNAP] };
    }
    if (/SELECT wp\.\* FROM workout_plans wp/.test(s) && /parent_plan_id = \$1/.test(s)) {
      return { rows: [SNAP] };
    }
    if (/SELECT wp\.\* FROM workout_plans wp/.test(s)) return { rows: [LIVE] };
    if (/SELECT .*FROM workout_exercises we/.test(s)) {
      return { rows: [{ id: 'we-1', exercise_id: 'ex-1', day_of_week: 1 }] };
    }
    if (/UPDATE workout_plans SET/.test(s)) {
      return { rows: [{ ...LIVE, version: 5 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
});

describe('GET /plans/:id/versions/:versionId', () => {
  it('returns the archived plan and its exercises', async () => {
    const res = await request(app)
      .get(`/api/workouts/plans/${PLAN}/versions/${SNAPSHOT}`)
      .expect(200);

    expect(res.body.id).toBe(SNAPSHOT);
    expect(res.body.exercises).toHaveLength(1);
    expect(find(/parent_plan_id = \$1/)).toBeDefined();
  });

  it('refuses a snapshot that belongs to another plan', async () => {
    pool.query.mockImplementation(async (sql) => {
      const s = String(sql).replace(/\s+/g, ' ');
      if (/SELECT wp\.id FROM workout_plans wp/.test(s)) return { rows: [{ id: PLAN }] };
      return { rows: [] };
    });
    await request(app)
      .get(`/api/workouts/plans/${PLAN}/versions/other-snapshot`)
      .expect(404);
  });

  it('does not let a member read the history', async () => {
    mockUser = { ...USER, role: 'member' };
    await request(app)
      .get(`/api/workouts/plans/${PLAN}/versions/${SNAPSHOT}`)
      .expect(403);
  });
});

describe('POST /plans/:id/versions/:versionId/restore', () => {
  it('copies the snapshot rows onto the live plan and bumps its version', async () => {
    const res = await request(app)
      .post(`/api/workouts/plans/${PLAN}/versions/${SNAPSHOT}/restore`)
      .expect(200);

    expect(res.body.plan.id).toBe(PLAN);
    expect(find(/DELETE FROM workout_exercises WHERE workout_plan_id = \$1/)).toBeDefined();
    const copy = find(/INSERT INTO workout_exercises/);
    expect(copy).toMatch(/SELECT gen_random_uuid\(\)::text, \$1/);
    expect(paramsOf(/INSERT INTO workout_exercises/)[0]).toBe(PLAN);
    expect(find(/version = version \+ 1/)).toBeDefined();
    // The live plan is never repointed; assignments stay where they are.
    expect(find(/UPDATE workout_assignments/)).toBeUndefined();
  });

  it('restores the plan-level prescription, not just the exercise rows', async () => {
    await request(app)
      .post(`/api/workouts/plans/${PLAN}/versions/${SNAPSHOT}/restore`)
      .expect(200);
    const update = find(/UPDATE workout_plans SET[\s\S]*progression_type/);
    expect(update).toBeDefined();
    expect(update).toMatch(/deload_every_weeks/);
  });

  it('refuses a snapshot that is not a child of the live plan', async () => {
    pool.query.mockImplementation(async (sql) => {
      const s = String(sql).replace(/\s+/g, ' ');
      if (/SELECT \* FROM workout_plans\b/.test(s) && /parent_plan_id = \$2/.test(s)) return { rows: [] };
      if (/SELECT wp\.\* FROM workout_plans wp/.test(s) && /parent_plan_id = \$1/.test(s)) return { rows: [] };
      if (/SELECT wp\.\* FROM workout_plans wp/.test(s)) return { rows: [LIVE] };
      return { rows: [], rowCount: 0 };
    });
    await request(app)
      .post(`/api/workouts/plans/${PLAN}/versions/other-snapshot/restore`)
      .expect(404);
  });

  it('refuses to restore into a snapshot', async () => {
    pool.query.mockImplementation(async (sql) => {
      const s = String(sql).replace(/\s+/g, ' ');
      if (/SELECT \* FROM workout_plans\b/.test(s) && /parent_plan_id = \$2/.test(s)) return { rows: [SNAP] };
      if (/SELECT wp\.\* FROM workout_plans wp/.test(s) && /parent_plan_id = \$1/.test(s)) return { rows: [SNAP] };
      if (/SELECT wp\.\* FROM workout_plans wp/.test(s)) return { rows: [{ ...LIVE, parent_plan_id: PLAN }] };
      return { rows: [], rowCount: 0 };
    });
    await request(app)
      .post(`/api/workouts/plans/${PLAN}/versions/${SNAPSHOT}/restore`)
      .expect(404);
  });
});
