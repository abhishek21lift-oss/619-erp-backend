// Correcting or voiding a submitted member workout.
//
// A submitted member session is immutable: every trainer write goes through
// ensureSessionWritable, which refuses source = 'member' outright, and DELETE
// uses the same guard. That protected the member's record but left two holes:
//
//   · a duplicate or bogus submission counted in volume, PRs and history
//     forever, because the only removal path was blocked;
//   · an approved workout with a typo could not be corrected at all.
//
// Void keeps the row and its sets for the audit trail and moves it out of
// every query that counts work. Reopen is the same rebuild the member's
// changes_requested path already uses, without requiring that review state.

const ORG = '11111111-1111-4111-8111-111111111111';
const CLIENT = 'cl-1';
const SESSION = 'ws-1';

const mockQueries = [];
let mockResponder = () => ({ rows: [] });

jest.mock('../db/pool', () => ({
  query: jest.fn(async (sql, params) => {
    const flat = String(sql).replace(/\s+/g, ' ').trim();
    mockQueries.push({ sql: flat, params: params || [] });
    return mockResponder(flat, params || []);
  }),
  connect: jest.fn(async () => ({
    query: jest.fn(async (sql, params) => {
      const flat = String(sql).replace(/\s+/g, ' ').trim();
      mockQueries.push({ sql: flat, params: params || [] });
      return mockResponder(flat, params || []);
    }),
    release: () => {},
  })),
}));

jest.mock('../lib/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

jest.mock('../middleware/auth', () => ({
  auth: (req, _res, next) => {
    req.user = { id: 'usr-t', role: 'trainer', organization_id: '11111111-1111-4111-8111-111111111111', name: 'Trainer' };
    next();
  },
  requireTrainer: (...a) => jest.requireActual('../middleware/rbac').requireTrainer(...a),
}));

jest.mock('../lib/activityLog', () => ({ logActivity: jest.fn() }));

const express = require('express');
const request = require('supertest');

const app = express();
app.use(express.json());
app.use('/api/pt-os', require('../modules/pt-os/workout-log.routes'));

const find = (re) => mockQueries.find((q) => re.test(q.sql));
const all = (re) => mockQueries.filter((q) => re.test(q.sql));

beforeEach(() => {
  mockQueries.length = 0;
  mockResponder = () => ({ rows: [] });
});

describe('POST /workout-log/sessions/:id/void', () => {
  it('marks the completed session voided with who and why', async () => {
    mockResponder = (sql) => {
      if (/UPDATE workout_sessions SET status = 'voided'/.test(sql)) {
        return { rows: [{ id: SESSION, client_id: CLIENT, workout_assignment_id: null, status: 'voided' }], rowCount: 1 };
      }
      return { rows: [] };
    };

    const res = await request(app)
      .post(`/api/pt-os/workout-log/sessions/${SESSION}/void`)
      .send({ reason: 'Logged twice' })
      .expect(200);

    expect(res.body.data.status).toBe('voided');
    const update = find(/UPDATE workout_sessions SET status = 'voided'/);
    expect(update.sql).toMatch(/status = 'completed'/);
    expect(update.sql).toMatch(/voided_by = \$3/);
    expect(update.params).toEqual([SESSION, ORG, 'usr-t', 'Logged twice']);
  });

  it('refuses a session that is still in progress', async () => {
    mockResponder = (sql) => {
      if (/SELECT status, review_status FROM workout_sessions/.test(sql)) return { rows: [{ status: 'in_progress' }] };
      return { rows: [] };
    };

    const res = await request(app)
      .post(`/api/pt-os/workout-log/sessions/${SESSION}/void`)
      .expect(409);
    expect(res.body.error.code).toBe('NOT_VOIDABLE');
  });

  it('cannot void another studio\'s session', async () => {
    await request(app)
      .post('/api/pt-os/workout-log/sessions/other/void')
      .expect(404);
    const update = find(/UPDATE workout_sessions SET status = 'voided'/);
    expect(update.params[1]).toBe(ORG);
  });

  it('does not void an already voided session twice', async () => {
    mockResponder = (sql) => {
      if (/SELECT status, review_status FROM workout_sessions/.test(sql)) return { rows: [{ status: 'voided' }] };
      return { rows: [] };
    };
    await request(app)
      .post(`/api/pt-os/workout-log/sessions/${SESSION}/void`)
      .expect(409);
  });
});

describe('POST /workout-log/sessions/:id/reopen', () => {
  it('reopens an approved member session for correction', async () => {
    mockResponder = (sql, params) => {
      if (/SELECT client_id FROM workout_sessions/.test(sql)) return { rows: [{ client_id: CLIENT }] };
      if (/SELECT \* FROM workout_sessions/.test(sql)) {
        return { rows: [{
          id: SESSION, client_id: CLIENT, organization_id: ORG, source: 'member',
          status: 'completed', review_status: 'approved', prescribed: { exercises: [] },
        }] };
      }
      if (/SELECT wse.id, wse.exercise_name/.test(sql)) return { rows: [] };
      if (/UPDATE workout_sessions SET status = 'in_progress'/.test(sql)) {
        return { rows: [{ id: SESSION }], rowCount: 1 };
      }
      return { rows: [] };
    };

    const res = await request(app)
      .post(`/api/pt-os/workout-log/sessions/${SESSION}/reopen`)
      .expect(200);
    expect(res.body.data.session_id).toBe(SESSION);

    const lookup = find(/SELECT \* FROM workout_sessions/);
    // The member path still requires changes_requested; the trainer path does not.
    expect(lookup.sql).toMatch(/\$4::boolean OR review_status = 'changes_requested'/);
    expect(lookup.params[3]).toBe(true);

    const update = find(/UPDATE workout_sessions SET status = 'in_progress'/);
    expect(update.sql).toMatch(/review_status = NULL/);
  });

  it('refuses a session that was never submitted', async () => {
    mockResponder = (sql) => {
      if (/SELECT client_id FROM workout_sessions/.test(sql)) return { rows: [{ client_id: CLIENT }] };
      return { rows: [] };
    };
    await request(app)
      .post(`/api/pt-os/workout-log/sessions/${SESSION}/reopen`)
      .expect(409);
  });

  it('cannot reopen another studio\'s session', async () => {
    await request(app)
      .post('/api/pt-os/workout-log/sessions/other/reopen')
      .expect(404);
  });
});
