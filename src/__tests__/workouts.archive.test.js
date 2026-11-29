// Archive a programme without ending the clients running it.
//
// Delete soft-deletes the plan AND cancels every live assignment. That is the
// right destructive action, but it is the only one: a trainer who wants to
// stop offering a template has to choose between keeping it in the library and
// cancelling the clients mid-block. Archive hides it from the list and leaves
// assignments alone.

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
const PLAN = 'plan-1';
const USER = { id: 'u-1', role: 'trainer', organization_id: ORG, trainer_id: null };

const sqls = () => pool.query.mock.calls.map(([s]) => String(s).replace(/\s+/g, ' '));
const find = (re) => sqls().find((s) => re.test(s));

beforeEach(() => {
  mockUser = USER;
  pool.query.mockReset();
  pool.query.mockImplementation(async (sql) => {
    const s = String(sql).replace(/\s+/g, ' ');
    if (/SELECT wp\.\* FROM workout_plans wp/.test(s)) {
      return { rows: [{ id: PLAN, organization_id: ORG, parent_plan_id: null, duration_weeks: 8 }] };
    }
    if (/UPDATE workout_plans SET is_active/.test(s)) return { rows: [{ id: PLAN }], rowCount: 1 };
    if (/SELECT wp\.id, wp\.duration_weeks FROM workout_plans wp/.test(s)) {
      return { rows: s.includes('wp.is_active = TRUE') ? [] : [{ id: PLAN, duration_weeks: 8 }] };
    }
    if (/SELECT 1 FROM pt_clients/.test(s)) return { rows: [{ '?column?': 1 }] };
    return { rows: [], rowCount: 0 };
  });
});

describe('POST /plans/:id/archive', () => {
  it('hides the plan without touching its assignments', async () => {
    const res = await request(app).post(`/api/workouts/plans/${PLAN}/archive`).expect(200);
    expect(res.body.message).toMatch(/archived/i);

    const update = pool.query.mock.calls.find(([s]) => /UPDATE workout_plans SET is_active = \$3/.test(String(s)));
    expect(update?.[1]).toEqual([PLAN, ORG, false]);
    expect(find(/UPDATE workout_assignments/)).toBeUndefined();
  });

  it('can be undone', async () => {
    await request(app).post(`/api/workouts/plans/${PLAN}/unarchive`).expect(200);
    const update = pool.query.mock.calls.find(([s]) => /UPDATE workout_plans SET is_active = \$3/.test(String(s)));
    expect(update?.[1]).toEqual([PLAN, ORG, true]);
  });

  it('refuses to archive a version snapshot', async () => {
    pool.query.mockImplementation(async (sql) => {
      const s = String(sql).replace(/\s+/g, ' ');
      if (/SELECT wp\.\* FROM workout_plans wp/.test(s)) {
        return { rows: [{ id: PLAN, organization_id: ORG, parent_plan_id: 'live-1' }] };
      }
      return { rows: [], rowCount: 0 };
    });
    await request(app).post(`/api/workouts/plans/${PLAN}/archive`).expect(404);
  });
});

describe('assigning', () => {
  it('refuses an archived plan', async () => {
    await request(app).post('/api/workouts/assign').send({
      workout_plan_id: PLAN, client_id: 'c-1',
    }).expect(404);

    const read = find(/SELECT wp\.id, wp\.duration_weeks FROM workout_plans wp/);
    expect(read).toMatch(/wp\.is_active = TRUE/);
  });
});
