// Per-exercise progress for cardio, not just weight × reps.
//
// The endpoint selected only sets with weight_kg AND reps, so a treadmill run
// was stored and then invisible: no chart, no trend, no best. A cardio set's
// comparable numbers are duration and distance.

const request = require('supertest');

jest.mock('../db/pool', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('../middleware/auth', () => ({
  auth: (req, _res, next) => { req.user = global.__mockUser; next(); },
  requireTrainer: (...a) => jest.requireActual('../middleware/rbac').requireTrainer(...a),
}));
jest.mock('../middleware/rbac', () => ({ requireTrainer: (_req, _res, next) => next() }));
jest.mock('../lib/activityLog', () => ({ logActivity: jest.fn() }));

const pool = require('../db/pool');

function app() {
  const express = require('express');
  const a = express();
  a.use(express.json());
  a.use('/api/pt-os', require('../modules/pt-os/workout-log.routes'));
  return a;
}

const ORG = '11111111-1111-1111-1111-111111111111';

beforeEach(() => {
  jest.clearAllMocks();
  global.__mockUser = { id: 'u-1', role: 'trainer', organization_id: ORG };
  pool.query.mockResolvedValue({ rows: [] });
});

describe('GET /workout-log/progress — cardio', () => {
  it('returns the longest duration and distance for a cardio exercise', async () => {
    pool.query.mockResolvedValue({
      rows: [
        { session_date: '2026-11-20', weight_kg: null, reps: null, duration_seconds: 1200, distance: 3.2, distance_unit: 'km' },
        { session_date: '2026-11-20', weight_kg: null, reps: null, duration_seconds: 1800, distance: 5.0, distance_unit: 'km' },
        { session_date: '2026-11-22', weight_kg: null, reps: null, duration_seconds: 1500, distance: 4.0, distance_unit: 'km' },
      ],
    });

    const res = await request(app())
      .get('/api/pt-os/workout-log/progress?client_id=c-1&exercise_id=ex-run')
      .expect(200);

    expect(res.body.data).toEqual([
      { session_date: '2026-11-20', best_duration_seconds: 1800, best_distance_m: 5000 },
      { session_date: '2026-11-22', best_duration_seconds: 1500, best_distance_m: 4000 },
    ]);
    const sql = String(pool.query.mock.calls[0][0]).replace(/\s+/g, ' ');
    expect(sql).toMatch(/s\.duration_seconds/);
    expect(sql).toMatch(/s\.distance/);
  });

  it('keeps the strength series unchanged', async () => {
    pool.query.mockResolvedValue({
      rows: [{ session_date: '2026-11-20', weight_kg: 80, reps: 5 }],
    });
    const res = await request(app())
      .get('/api/pt-os/workout-log/progress?client_id=c-1&exercise_id=ex-bench')
      .expect(200);
    expect(res.body.data[0]).toMatchObject({ best_weight: 80, best_reps: 5, volume: 400 });
    expect(res.body.data[0].best_duration_seconds).toBeUndefined();
  });
});
