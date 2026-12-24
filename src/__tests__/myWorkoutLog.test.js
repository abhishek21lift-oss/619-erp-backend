'use strict';
// Trainer personal workout log: trainer-owned sessions with no client record.
// Pins the SQL contract (owner + org + source guards, personal PR history) and
// the HTTP rules without needing a live Postgres.

const fs = require('fs');
const path = require('path');

const ORG = '11111111-1111-4111-8111-111111111111';
const USER = 'usr-trainer-1';

const mockQueries = [];
let mockResponder = () => ({ rows: [] });
let mockUser = { id: USER, role: 'trainer', organization_id: ORG, name: 'Trainer' };

const recordQuery = async (sql, params) => {
  const flat = String(sql).replace(/\s+/g, ' ').trim();
  mockQueries.push({ sql: flat, params: params || [] });
  return mockResponder(flat, params || []);
};

jest.mock('../db/pool', () => ({
  query: jest.fn((sql, params) => recordQuery(sql, params)),
  connect: jest.fn(async () => ({
    query: jest.fn((sql, params) => recordQuery(sql, params)),
    release: () => {},
  })),
}));

jest.mock('../middleware/auth', () => ({
  auth: (req, _res, next) => { req.user = mockUser; next(); },
  requireTrainer: (...a) => jest.requireActual('../middleware/rbac').requireTrainer(...a),
}));

jest.mock('../lib/activityLog', () => ({ logActivity: jest.fn() }));

const express = require('express');
const request = require('supertest');
const workoutLogService = require('../modules/pt-os/workout-log.service');

function app() {
  const a = express();
  a.use(express.json());
  a.use('/api/pt-os', require('../modules/pt-os/my-workout-log.routes'));
  return a;
}

const find = (re) => mockQueries.find((q) => re.test(q.sql));

beforeEach(() => {
  mockQueries.length = 0;
  mockResponder = () => ({ rows: [] });
  mockUser = { id: USER, role: 'trainer', organization_id: ORG, name: 'Trainer' };
});

describe('317_trainer_personal_workout_log.sql', () => {
  const sql = fs.readFileSync(
    path.join(__dirname, '..', 'db', 'migrations', '317_trainer_personal_workout_log.sql'),
    'utf8',
  );
  const body = sql.replace(/--[^\n]*/g, ' ').replace(/\s+/g, ' ');

  it('allows a client-less personal row with exactly one subject', () => {
    expect(body).toMatch(/ALTER TABLE workout_sessions ALTER COLUMN client_id DROP NOT NULL/i);
    expect(body).toMatch(/owner_user_id TEXT REFERENCES users\(id\) ON DELETE CASCADE/i);
    expect(body).toMatch(/CHECK \(\(client_id IS NOT NULL\) <> \(owner_user_id IS NOT NULL\)\)/);
    expect(body).toMatch(/CHECK \(source IN \('studio', 'member', 'personal'\)\)/);
    expect(body).toMatch(/CHECK \(\(source = 'personal'\) = \(owner_user_id IS NOT NULL\)\)/);
  });

  it('has one open personal session per trainer and a date index', () => {
    expect(body).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS workout_sessions_one_open_personal_idx ON workout_sessions \(owner_user_id\) WHERE source = 'personal' AND status = 'in_progress'/,
    );
    expect(body).toMatch(
      /CREATE INDEX IF NOT EXISTS workout_sessions_owner_date_idx ON workout_sessions \(owner_user_id, session_date DESC\)/,
    );
  });

  it('is additive and leaves transaction control to the runner', () => {
    expect(body).not.toMatch(/DROP TABLE|TRUNCATE|DELETE FROM/i);
    expect(body).not.toMatch(/\bBEGIN\b|\bCOMMIT\b|\bROLLBACK\b/i);
  });
});

describe('POST /api/pt-os/my-workout-log/sessions', () => {
  it('starts a client-less personal session owned by the trainer', async () => {
    mockResponder = (sql) => {
      if (/INSERT INTO workout_sessions/.test(sql)) {
        return {
          rows: [{
            id: 'ws-p1', client_id: null, owner_user_id: USER, source: 'personal',
            status: 'in_progress', session_date: '2026-12-25',
          }],
        };
      }
      return { rows: [] };
    };

    const res = await request(app())
      .post('/api/pt-os/my-workout-log/sessions')
      .send({ session_date: '2026-12-25', program_name: 'Push' })
      .expect(201);

    expect(res.body.data).toMatchObject({ id: 'ws-p1', client_id: null, source: 'personal' });
    expect(res.body.resumed).toBe(false);
    const insert = find(/INSERT INTO workout_sessions/);
    expect(insert.sql).toContain("'personal'");
    expect(insert.params[0]).toBe(USER);
    expect(insert.params[1]).toBe(ORG);
    expect(insert.params[2]).toBe('2026-12-25');
    expect(insert.params[3]).toBe('Push');
  });

  it('resumes the open personal session instead of creating a second', async () => {
    mockResponder = (sql) => {
      if (/SELECT \* FROM workout_sessions/.test(sql) && /status = 'in_progress'/.test(sql)) {
        return { rows: [{ id: 'ws-open', source: 'personal', owner_user_id: USER, status: 'in_progress' }] };
      }
      return { rows: [] };
    };

    const res = await request(app())
      .post('/api/pt-os/my-workout-log/sessions')
      .send({})
      .expect(200);

    expect(res.body).toMatchObject({ resumed: true, data: { id: 'ws-open' } });
    expect(find(/INSERT INTO workout_sessions/)).toBeUndefined();
    const open = find(/SELECT \* FROM workout_sessions/);
    expect(open.sql).toContain('owner_user_id = $2');
    expect(open.sql).toContain("source = 'personal'");
    expect(open.params).toEqual([ORG, USER]);
  });

  it('rejects a malformed date', async () => {
    const res = await request(app())
      .post('/api/pt-os/my-workout-log/sessions')
      .send({ session_date: '25-12-2026' })
      .expect(400);
    expect(res.body.error.code).toBe('BAD_REQUEST');
  });

  it('is forbidden for a member account', async () => {
    mockUser = { id: 'usr-member', role: 'member', organization_id: ORG, pt_client_id: 'cl-1' };
    await request(app()).post('/api/pt-os/my-workout-log/sessions').send({}).expect(403);
  });
});

describe('personal session routes scope by organization and owner', () => {
  it('lists only the caller\'s personal sessions in their studio', async () => {
    mockResponder = () => ({ rows: [{ id: 'ws-p1', source: 'personal' }] });
    const res = await request(app()).get('/api/pt-os/my-workout-log/sessions').expect(200);
    expect(res.body.data).toHaveLength(1);
    const list = find(/FROM workout_sessions ws/);
    expect(list.sql).toMatch(/ws\.owner_user_id = \$2/);
    expect(list.sql).toMatch(/ws\.organization_id = \$1/);
    expect(list.sql).toMatch(/ws\.source = 'personal'/);
    expect(list.params).toEqual([ORG, USER, 50, 0]);
  });

  it('returns detail with summary and a 404 for someone else\'s session', async () => {
    mockResponder = (sql) => {
      if (/FROM workout_sessions/.test(sql) && /owner_user_id = \$3/.test(sql)) {
        return { rows: [{ id: 'ws-p1', source: 'personal', session_date: '2026-12-25' }] };
      }
      if (/FROM workout_session_exercises wse/.test(sql)) {
        return {
          rows: [{
            id: 'wse-1', exercise_name: 'Bench Press',
            sets: [{ id: 's1', completed: true, weight_kg: '80', reps: 5, rpe: '8', is_pr_weight: true }],
          }],
        };
      }
      return { rows: [] };
    };

    const res = await request(app()).get('/api/pt-os/my-workout-log/sessions/ws-p1').expect(200);
    expect(res.body.data.summary).toMatchObject({
      total_sets: 1, total_reps: 5, total_volume: 400, planned_sets: 1,
      completion_pct: 100, prs: 1, avg_rpe: 8,
    });
    const detail = find(/FROM workout_sessions/);
    expect(detail.sql).toMatch(/owner_user_id = \$3/);
    expect(detail.params).toEqual(['ws-p1', ORG, USER]);

    mockResponder = () => ({ rows: [] });
    await request(app()).get('/api/pt-os/my-workout-log/sessions/someone-elses').expect(404);
  });

  it('patches and deletes only an owned personal session', async () => {
    mockResponder = (sql) => {
      if (/UPDATE workout_sessions SET/.test(sql)) {
        return { rows: [{ id: 'ws-p1', status: 'completed', owner_user_id: USER }] };
      }
      if (/DELETE FROM workout_sessions/.test(sql)) {
        return { rows: [{ id: 'ws-p1' }] };
      }
      return { rows: [] };
    };

    const patched = await request(app())
      .patch('/api/pt-os/my-workout-log/sessions/ws-p1')
      .send({ status: 'completed', notes: 'Felt strong' })
      .expect(200);
    expect(patched.body.data.status).toBe('completed');

    const update = find(/UPDATE workout_sessions SET/);
    expect(update.sql).toContain('completed_at = COALESCE(completed_at, NOW())');
    expect(update.sql).toMatch(/owner_user_id = \$3/);
    expect(update.sql).toMatch(/source = 'personal'/);
    expect(update.params).toEqual(['ws-p1', ORG, USER, 'Felt strong', 'completed']);

    await request(app()).delete('/api/pt-os/my-workout-log/sessions/ws-p1').expect(200);
    const del = find(/DELETE FROM workout_sessions/);
    expect(del.sql).toMatch(/owner_user_id = \$3/);
    expect(del.sql).toMatch(/source = 'personal'/);
    expect(del.params).toEqual(['ws-p1', ORG, USER]);
  });

  it('returns 404 when no owned session matches', async () => {
    await request(app()).patch('/api/pt-os/my-workout-log/sessions/other')
      .send({ status: 'completed' }).expect(404);
    await request(app()).delete('/api/pt-os/my-workout-log/sessions/other').expect(404);
  });
});

describe('personal exercises and sets', () => {
  const EX_ROW = { exercise_id: 'ex-bench', exercise_name: 'Bench Press', session_id: 'ws-p1' };

  it('adds and removes exercises only inside the trainer\'s personal session', async () => {
    mockResponder = (sql) => {
      if (/INSERT INTO workout_session_exercises/.test(sql)) {
        return { rows: [{ id: 'wse-1', exercise_name: 'Bench Press', sets: [] }] };
      }
      if (/DELETE FROM workout_session_exercises/.test(sql)) return { rows: [{ id: 'wse-1' }] };
      return { rows: [] };
    };

    const added = await request(app())
      .post('/api/pt-os/my-workout-log/sessions/ws-p1/exercises')
      .send({ exercise_id: 'ex-bench', exercise_name: 'Bench Press' })
      .expect(201);
    expect(added.body.data.id).toBe('wse-1');
    const insert = find(/INSERT INTO workout_session_exercises/);
    expect(insert.sql).toMatch(/ws\.owner_user_id = \$6/);
    expect(insert.sql).toMatch(/ws\.source = 'personal'/);
    expect(insert.params).toEqual(['ws-p1', 'ex-bench', 'Bench Press', null, ORG, USER]);

    await request(app()).delete('/api/pt-os/my-workout-log/exercises/wse-1').expect(200);
    const del = find(/DELETE FROM workout_session_exercises/);
    expect(del.sql).toMatch(/ws\.owner_user_id = \$3/);
    expect(del.sql).toMatch(/ws\.source = 'personal'/);
  });

  it('computes PR flags against the trainer\'s own history, not a client', async () => {
    mockResponder = (sql) => {
      if (/SELECT wse\.exercise_id/.test(sql)) return { rows: [EX_ROW] };
      if (/MAX\(s\.weight_kg\)/.test(sql)) {
        return { rows: [{ max_weight: '80', max_reps: '5', max_volume: '400', has_history: true }] };
      }
      if (/INSERT INTO workout_sets/.test(sql)) {
        return { rows: [{ id: 'set-1', weight_kg: '85', reps: 5, is_pr_weight: true, is_pr_volume: true }] };
      }
      return { rows: [] };
    };

    const res = await request(app())
      .post('/api/pt-os/my-workout-log/exercises/wse-1/sets')
      .send({ set_number: 1, weight_kg: 85, reps: 5, completed: true })
      .expect(201);
    expect(res.body.data).toMatchObject({ id: 'set-1', is_pr_weight: true });

    const history = find(/MAX\(s\.weight_kg\)/);
    expect(history.sql).toMatch(/ws\.owner_user_id = \$1/);
    expect(history.sql).not.toMatch(/ws\.client_id = \$1/);
    expect(history.params).toEqual([USER, ORG, 'ex-bench', 'ws-p1']);

    const insert = find(/INSERT INTO workout_sets/);
    expect(insert.sql).toMatch(/ws\.owner_user_id = \$27/);
    expect(insert.sql).toMatch(/ws\.source = 'personal'/);
    expect(insert.params[21]).toBe(true); // is_pr_weight
    expect(insert.params[23]).toBe(true); // is_pr_volume
  });

  it('refuses a duplicate set number with 409', async () => {
    mockResponder = (sql) => {
      if (/SELECT wse\.exercise_id/.test(sql)) return { rows: [EX_ROW] };
      return { rows: [] };
    };
    const res = await request(app())
      .post('/api/pt-os/my-workout-log/exercises/wse-1/sets')
      .send({ set_number: 2, weight_kg: 80, reps: 5 })
      .expect(409);
    expect(res.body.error.code).toBe('DUPLICATE_SET_NUMBER');
  });

  it('refuses to add a set to another trainer\'s exercise', async () => {
    await request(app())
      .post('/api/pt-os/my-workout-log/exercises/not-mine/sets')
      .send({ set_number: 1 })
      .expect(404);
    expect(find(/INSERT INTO workout_sets/)).toBeUndefined();
  });

  it('updates and deletes a set only when it belongs to the trainer\'s personal session', async () => {
    mockResponder = (sql) => {
      if (/SELECT s\.\*, wse\.exercise_id/.test(sql)) {
        return {
          rows: [{
            id: 'set-1', exercise_id: 'ex-bench', exercise_name: 'Bench Press', session_id: 'ws-p1',
            weight_kg: '80', reps: 5, completed: true, set_type: 'working',
            is_pr_weight: false, is_pr_reps: false, is_pr_volume: false,
          }],
        };
      }
      if (/MAX\(s\.weight_kg\)/.test(sql)) {
        return { rows: [{ max_weight: '80', max_reps: '5', max_volume: '400', has_history: true }] };
      }
      if (/UPDATE workout_sets s/.test(sql)) return { rows: [{ id: 'set-1', weight_kg: '90' }] };
      if (/DELETE FROM workout_sets s/.test(sql)) return { rows: [{ id: 'set-1' }] };
      return { rows: [] };
    };

    await request(app())
      .patch('/api/pt-os/my-workout-log/sets/set-1')
      .send({ weight_kg: 90 })
      .expect(200);
    const update = find(/UPDATE workout_sets s/);
    expect(update.sql).toMatch(/ws\.owner_user_id = \$3/);
    expect(update.sql).toMatch(/ws\.source = 'personal'/);

    await request(app()).delete('/api/pt-os/my-workout-log/sets/set-1').expect(200);
    const del = find(/DELETE FROM workout_sets s/);
    expect(del.sql).toMatch(/ws\.owner_user_id = \$3/);
    expect(del.sql).toMatch(/ws\.source = 'personal'/);
  });
});

describe('shared client workout-log guards exclude personal rows', () => {
  it('getSessionState, ensureSessionWritable and voidSession refuse personal sessions', async () => {
    await workoutLogService.getSessionState({ query: recordQuery }, { orgId: ORG, sessionId: 'ws-p1' });
    await workoutLogService.ensureSessionWritable({ query: recordQuery }, { orgId: ORG, sessionId: 'ws-p1' });
    await workoutLogService.voidSession({ sessionId: 'ws-p1', orgId: ORG, userId: USER });

    for (const q of mockQueries) {
      expect(q.sql).toMatch(/source <> 'personal'/);
    }
    const routesSrc = fs.readFileSync(
      path.join(__dirname, '..', 'modules', 'pt-os', 'workout-log.routes.js'), 'utf8',
    );
    expect(routesSrc).toContain('AND client_id IS NOT NULL');
  });

  it('org-wide metrics and privacy export exclude client-less personal rows', () => {
    const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    expect(read('modules/pt-os/pt-os.service.js')).toContain('AND client_id IS NOT NULL');
    expect(read('modules/insights/metric-engine.js')).toContain('AND client_id IS NOT NULL');
    expect(read('modules/platform/privacy/service.js'))
      .toMatch(/FROM workout_sessions WHERE organization_id = \$1 AND client_id IS NOT NULL/);
  });
});
