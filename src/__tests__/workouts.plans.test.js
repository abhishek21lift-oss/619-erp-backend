// Workout plan endpoints: tenant isolation, trainer access, and the guarantees
// the builder's autosave depends on.
//
// Three of these are regression tests for defects found while redesigning the
// module. Each one was real on the branch this replaces:
//
//   1. NONE of the five plan endpoints filtered by organization, while the
//      assignment endpoints in the same file did. Any authenticated user could
//      read, edit or delete another studio's plan by id.
//   2. Plan writes sat behind adminOrManager, so trainers — the people the
//      module exists for — got a 403 on every save.
//   3. `parseInt(x) || fallback` turned `sets: 0` into 3 and `rest_seconds: 0`
//      into 60, so a trainer could not prescribe a superset with no rest and
//      the value saved was not the value typed.
//
// The fourth group covers the new granular endpoints, whose entire reason for
// existing is that a Monday edit must not touch Tuesday.

process.env.JWT_SECRET = 'test-secret-at-least-32-characters-long!!';

jest.mock('../db/pool', () => {
  const query = jest.fn();
  return { query, connect: jest.fn(async () => ({ query, release: () => {} })) };
});

// The caller's identity is swapped per-test via mockUser. The `mock` prefix is
// required: jest hoists mock factories above declarations and only allows
// out-of-scope references whose name begins with "mock".
let mockUser;
jest.mock('../middleware/auth', () => ({
  auth: (req, _res, next) => { req.user = mockUser; next(); },
  // The real guard — this suite exists partly to prove the trainer gets
  // through it and a member does not.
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

const ORG_A = '11111111-1111-1111-1111-111111111111';
const PLAN = 'plan-1';

// The studio trainer without a coach profile row, and with one. Both are the
// studio's owner; the profile only matters for session/client assignment.
const OWNER_A   = { id: 'u-owner', role: 'trainer', organization_id: ORG_A, trainer_id: null };
const TRAINER_A = { id: 'u-tr',    role: 'trainer', organization_id: ORG_A, trainer_id: 'tr-1' };
const MEMBER_A  = { id: 'u-mem',   role: 'member',  organization_id: ORG_A, trainer_id: null };

/** Every SQL string the request issued, whitespace-collapsed. */
const sqls = () => pool.query.mock.calls.map(([s]) => String(s).replace(/\s+/g, ' '));
/** Params of the first call whose SQL matches. */
const paramsOf = (re) => {
  const call = pool.query.mock.calls.find(([s]) => re.test(String(s).replace(/\s+/g, ' ')));
  return call ? call[1] : null;
};

beforeEach(() => {
  mockUser = OWNER_A;
  pool.query.mockReset();
  // Default: every query resolves to one innocuous row. Individual tests
  // override with mockResolvedValueOnce where the shape matters.
  pool.query.mockResolvedValue({ rows: [{ id: PLAN, organization_id: ORG_A }] });
});

describe('tenant isolation — plans are scoped to the caller\'s studio', () => {
  it('filters the plan list by organization', async () => {
    await request(app).get('/api/workouts/plans');
    const select = sqls().find((s) => /FROM workout_plans wp/.test(s));
    expect(select).toMatch(/wp\.organization_id = \$/);
  });

  it('refuses the plan list to a member — it carries every client\'s assignment', async () => {
    // The list is not reference content: `assignments` names each active
    // client, their progress, dates and status. A member account is inside
    // the studio and passes the mount's feature gate, so only a role check
    // stops it.
    mockUser = MEMBER_A;
    const res = await request(app).get('/api/workouts/plans');
    expect(res.status).toBe(403);
    expect(sqls().some((s) => /FROM workout_plans wp/.test(s))).toBe(false);
  });

  it('scopes plan detail, and lets shared platform templates through', async () => {
    await request(app).get(`/api/workouts/plans/${PLAN}`);
    const select = sqls().find((s) => /SELECT wp\.\* FROM workout_plans/.test(s));
    // Both halves matter: the org match is the isolation, and the IS NULL is
    // what keeps the shared template library visible to every studio.
    expect(select).toMatch(/wp\.organization_id = \$\d/);
    expect(select).toMatch(/wp\.organization_id IS NULL/);
  });

  it('refuses to update a plan belonging to another studio', async () => {
    // loadEditablePlan finds nothing because the org does not match.
    pool.query.mockResolvedValue({ rows: [] });
    const res = await request(app)
      .put(`/api/workouts/plans/${PLAN}`)
      .send({ name: 'Hijacked' });
    expect(res.status).toBe(404);
    // Nothing was written.
    expect(sqls().some((s) => /UPDATE workout_plans SET/.test(s))).toBe(false);
  });

  it('refuses to delete a plan belonging to another studio', async () => {
    pool.query.mockResolvedValue({ rows: [] });
    const res = await request(app).delete(`/api/workouts/plans/${PLAN}`);
    expect(res.status).toBe(404);
    expect(sqls().some((s) => /SET deleted_at=NOW\(\)/.test(s))).toBe(false);
  });

  it('answers 404 rather than 403 for another studio\'s plan', async () => {
    // A 403 would confirm the id exists, which is the fact the tenant
    // boundary is there to hide.
    pool.query.mockResolvedValue({ rows: [] });
    const res = await request(app).delete(`/api/workouts/plans/${PLAN}`);
    expect(res.status).toBe(404);
    expect(res.status).not.toBe(403);
  });

  it('does NOT let a studio edit a shared platform template', async () => {
    // Readable (IS NULL passes the read filter) but not writable: the edit
    // path requires an exact org match, so the SQL must not admit NULL.
    await request(app).put(`/api/workouts/plans/${PLAN}`).send({ name: 'x' });
    const load = sqls().find((s) => /SELECT wp\.\* FROM workout_plans wp WHERE wp\.id/.test(s));
    expect(load).toMatch(/wp\.organization_id = \$\d/);
    expect(load).not.toMatch(/organization_id IS NULL/);
  });
});

describe('trainer access — the module is usable by the people it is for', () => {
  it('lets a trainer create a plan', async () => {
    mockUser = TRAINER_A;
    const res = await request(app).post('/api/workouts/plans').send({ name: 'Push Day' });
    expect(res.status).toBe(201);
  });

  it('lets a trainer edit a plan they own', async () => {
    mockUser = TRAINER_A;
    const res = await request(app).put(`/api/workouts/plans/${PLAN}`).send({ name: 'Push Day v2' });
    expect(res.status).toBe(200);
  });

  it('edits any plan in the studio — the organization is the only boundary', async () => {
    // The creator/assignee narrowing existed for assistant coaches. The
    // trainer owns the studio, so it went with them; the org clause stays.
    for (const user of [TRAINER_A, OWNER_A]) {
      pool.query.mockClear();
      mockUser = user;
      await request(app).put(`/api/workouts/plans/${PLAN}`).send({ name: 'x' });
      const load = sqls().find((s) => /SELECT wp\.\* FROM workout_plans wp WHERE wp\.id/.test(s));
      expect(load).not.toMatch(/pc\.trainer_id|wp\.created_by = /);
      expect(load).toMatch(/wp\.organization_id = \$2/);
      expect(paramsOf(/SELECT wp\.\* FROM workout_plans wp WHERE wp\.id/)).toEqual([PLAN, ORG_A]);
    }
  });

  it('still refuses a member', async () => {
    mockUser = MEMBER_A;
    const res = await request(app).post('/api/workouts/plans').send({ name: 'Nope' });
    expect(res.status).toBe(403);
  });

  it('will not assign a plan to a client outside the studio', async () => {
    mockUser = TRAINER_A;
    pool.query
      .mockResolvedValueOnce({ rows: [{ id: PLAN }] })  // plan is visible
      .mockResolvedValueOnce({ rows: [] });             // client is not in this studio
    const res = await request(app)
      .post('/api/workouts/assign')
      .send({ workout_plan_id: PLAN, client_id: 'someone-elses-client' });
    expect(res.status).toBe(404);
    expect(sqls().some((s) => /INSERT INTO workout_assignments/.test(s))).toBe(false);
  });
});

describe('exercise references are checked at the boundary', () => {
  // exercise_id is client-supplied. Without this check a plan could reference
  // another studio's exercise (and the plan detail would then show its name),
  // or an archived movement the trainer can no longer see.
  const invisibleExercise = () => {
    pool.query.mockImplementation((sql) => {
      if (/FROM exercises/.test(String(sql))) return Promise.resolve({ rows: [] });
      return Promise.resolve({ rows: [{ id: PLAN, organization_id: ORG_A }] });
    });
  };

  it('refuses to create a plan with an exercise this studio cannot see', async () => {
    invisibleExercise();
    const res = await request(app).post('/api/workouts/plans').send({
      name: 'Borrowed', exercises: [{ exercise_id: 'other-studio-ex' }],
    });
    expect(res.status).toBe(404);
    expect(sqls().some((s) => /INSERT INTO workout_plans|INSERT INTO workout_exercises/.test(s))).toBe(false);
  });

  it('refuses a whole-plan replace with an exercise this studio cannot see, before deleting', async () => {
    invisibleExercise();
    const res = await request(app).put(`/api/workouts/plans/${PLAN}`).send({
      name: 'Borrowed', exercises: [{ exercise_id: 'other-studio-ex' }],
    });
    expect(res.status).toBe(404);
    expect(sqls().some((s) => /DELETE FROM workout_exercises|UPDATE workout_plans SET/.test(s))).toBe(false);
  });
});

describe('numeric coercion — a prescribed zero survives', () => {
  it('keeps sets: 0 and rest_seconds: 0 instead of substituting defaults', async () => {
    // `parseInt(0) || 3` is 3. A superset with no rest between movements is a
    // real prescription, and the old handler quietly rewrote it to 60 seconds.
    await request(app).post('/api/workouts/plans').send({
      name: 'Zeroes',
      exercises: [{ exercise_id: 'ex-1', sets: 0, reps: 0, rest_seconds: 0 }],
    });
    const params = paramsOf(/INSERT INTO workout_exercises/);
    expect(params).toContain(0);
    // sets, reps and rest_seconds are all 0 — three of them.
    expect(params.filter((v) => v === 0).length).toBeGreaterThanOrEqual(3);
    expect(params).not.toContain(60);
  });

  it('still falls back when a field is absent', async () => {
    await request(app).post('/api/workouts/plans').send({
      name: 'Defaults', exercises: [{ exercise_id: 'ex-1' }],
    });
    const params = paramsOf(/INSERT INTO workout_exercises/);
    expect(params).toContain(3);   // sets
    expect(params).toContain(12);  // reps
    expect(params).toContain(60);  // rest_seconds
  });

  it('persists the six new parameter columns', async () => {
    await request(app).post('/api/workouts/plans').send({
      name: 'Full', exercises: [{
        exercise_id: 'ex-1', target_weight: 62.5, tempo: '3-1-2-0',
        rpe: 8.5, warmup_sets: 2, superset_group: 'A', config: { amrap: true },
      }],
    });
    const sql = sqls().find((s) => /INSERT INTO workout_exercises/.test(s));
    for (const col of ['target_weight', 'tempo', 'rpe', 'warmup_sets', 'superset_group', 'config']) {
      expect(sql).toContain(col);
    }
    const params = paramsOf(/INSERT INTO workout_exercises/);
    expect(params).toContain(62.5);
    expect(params).toContain('3-1-2-0');
    expect(params).toContain(JSON.stringify({ amrap: true }));
  });
});

describe('granular endpoints — what makes autosave safe', () => {
  it('adding an exercise touches only its own day', async () => {
    // The whole point. The legacy PUT deletes every row for the plan; if the
    // builder autosaved through it, saving Monday would erase Tuesday-Sunday.
    await request(app).post(`/api/workouts/plans/${PLAN}/exercises`)
      .send({ exercise_id: 'ex-1', day_of_week: 1 });
    expect(sqls().some((s) => /DELETE FROM workout_exercises WHERE workout_plan_id = \$1$/.test(s)))
      .toBe(false);
  });

  it('computes the append slot in SQL, so two trainers cannot collide', async () => {
    await request(app).post(`/api/workouts/plans/${PLAN}/exercises`)
      .send({ exercise_id: 'ex-1', day_of_week: 3 });
    const insert = sqls().find((s) => /INSERT INTO workout_exercises/.test(s));
    expect(insert).toMatch(/MAX\(sort_order\) \+ 1/);
  });

  it('patches in place rather than deleting and recreating', async () => {
    // Exercise identity has to survive an edit: it is what drag-reorder and
    // per-card state are keyed on.
    await request(app).patch(`/api/workouts/plans/${PLAN}/exercises/row-9`)
      .send({ sets: 5 });
    expect(sqls().some((s) => /UPDATE workout_exercises SET/.test(s))).toBe(true);
    expect(sqls().some((s) => /DELETE FROM workout_exercises/.test(s))).toBe(false);
  });

  it('opens the transaction before loading the plan, so app_tenant can see it', async () => {
    // pool.connect() scopes app.org_id to the transaction. A plan read before
    // BEGIN returns no rows under the RLS-serving role, which surfaced as a
    // 404 on the builder's autosave and its add-exercise screen.
    const sends = [
      () => request(app).post(`/api/workouts/plans/${PLAN}/exercises`)
        .send({ exercise_id: 'ex-1', day_of_week: 1 }),
      () => request(app).patch(`/api/workouts/plans/${PLAN}/exercises/row-9`)
        .send({ sets: 5 }),
      () => request(app).delete(`/api/workouts/plans/${PLAN}/exercises/row-9`),
      () => request(app).put(`/api/workouts/plans/${PLAN}/days/1/order`)
        .send({ exercise_ids: ['a', 'b'] }),
    ];

    for (const send of sends) {
      pool.query.mockReset();
      pool.query.mockImplementation(async (sql) => {
        const s = String(sql).replace(/\s+/g, ' ');
        if (/SELECT wp\.\* FROM workout_plans wp WHERE wp\.id/.test(s)) {
          return { rows: [{ id: PLAN, organization_id: ORG_A }] };
        }
        if (/SELECT id, name, movement_pattern/.test(s)) {
          return { rows: [{ id: 'ex-1', name: 'Squat' }] };
        }
        if (/SELECT id FROM workout_exercises/.test(s)) {
          return { rows: [{ id: 'a' }, { id: 'b' }] };
        }
        if (/^(BEGIN|COMMIT|ROLLBACK)/.test(s)) return { rows: [] };
        return { rows: [{ id: 'row-1', day_of_week: 1 }] };
      });

      const res = await send();
      expect(res.status).toBeLessThan(300);
      const calls = sqls();
      const begin = calls.findIndex((s) => /^BEGIN/.test(s));
      const load = calls.findIndex((s) => /SELECT wp\.\* FROM workout_plans wp WHERE wp\.id/.test(s));
      expect(begin).toBeGreaterThanOrEqual(0);
      expect(load).toBeGreaterThan(begin);
    }
  });

  it('reads the exercise choice and added row inside the transaction', async () => {
    pool.query.mockImplementation(async (sql) => {
      const s = String(sql).replace(/\s+/g, ' ');
      if (/SELECT wp\.\* FROM workout_plans wp WHERE wp\.id/.test(s)) {
        return { rows: [{ id: PLAN, organization_id: ORG_A }] };
      }
      if (/SELECT id, name, movement_pattern/.test(s)) {
        return { rows: [{ id: 'ex-1', name: 'Squat' }] };
      }
      if (/^INSERT INTO workout_exercises/.test(s)) return { rows: [{ id: 'new-row' }] };
      if (/^SELECT we\.id, we\.exercise_id, e\.name/.test(s)) {
        return { rows: [{ id: 'new-row', exercise_id: 'ex-1', name: 'Squat' }] };
      }
      if (/^(BEGIN|COMMIT)/.test(s)) return { rows: [] };
      return { rows: [{ id: PLAN }] };
    });

    const res = await request(app).post(`/api/workouts/plans/${PLAN}/exercises`)
      .send({ exercise_id: 'ex-1', day_of_week: 1 });

    expect(res.status).toBe(201);
    expect(res.body.exercise.id).toBe('new-row');
    const calls = sqls();
    const begin = calls.findIndex((s) => /^BEGIN/.test(s));
    const load = calls.findIndex((s) => /SELECT wp\.\* FROM workout_plans wp WHERE wp\.id/.test(s));
    const visible = calls.findIndex((s) => /FROM exercises/.test(s));
    const insert = calls.findIndex((s) => /^INSERT INTO workout_exercises/.test(s));
    const read = calls.findIndex((s, i) => i > insert && /FROM workout_exercises we/.test(s));
    const commit = calls.findIndex((s) => /^COMMIT/.test(s));
    expect(load).toBeGreaterThan(begin);
    expect(visible).toBeGreaterThan(begin);
    expect(read).toBeGreaterThan(insert);
    expect(commit).toBeGreaterThan(read);
  });

  it('only patches whitelisted columns', async () => {
    await request(app).patch(`/api/workouts/plans/${PLAN}/exercises/row-9`)
      .send({ sets: 5, id: 'hijack', workout_plan_id: 'other-plan', created_at: 'x' });
    const update = sqls().find((s) => /UPDATE workout_exercises SET/.test(s));
    expect(update).toMatch(/sets = \$/);
    expect(update).not.toMatch(/ id = \$\d.*WHERE/);
    expect(update).not.toMatch(/workout_plan_id = \$\d.*WHERE/);
    expect(update).not.toMatch(/created_at =/);
  });

  it('lets a patch clear a field to null and set a number to zero', async () => {
    await request(app).patch(`/api/workouts/plans/${PLAN}/exercises/row-9`)
      .send({ notes: null, rest_seconds: 0 });
    const update = sqls().find((s) => /UPDATE workout_exercises SET/.test(s));
    expect(update).toMatch(/notes = \$/);
    expect(update).toMatch(/rest_seconds = \$/);
  });

  it('rejects a patch with no editable fields', async () => {
    const res = await request(app).patch(`/api/workouts/plans/${PLAN}/exercises/row-9`).send({});
    expect(res.status).toBe(400);
  });

  it('scopes a delete to the plan in the URL', async () => {
    await request(app).delete(`/api/workouts/plans/${PLAN}/exercises/row-9`);
    const del = sqls().find((s) => /DELETE FROM workout_exercises WHERE id/.test(s));
    // Without the second predicate, a row id from another plan would delete.
    expect(del).toMatch(/workout_plan_id = \$2/);
  });

  it('refuses a reorder that does not name exactly the day\'s exercises', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [] })                                // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: PLAN, organization_id: ORG_A }] }) // loadEditablePlan
      .mockResolvedValueOnce({ rows: [] })                                // lockPlan
      .mockResolvedValueOnce({ rows: [{ id: 'a' }, { id: 'b' }] });       // day owns a, b
    const res = await request(app).put(`/api/workouts/plans/${PLAN}/days/1/order`)
      .send({ exercise_ids: ['a', 'from-another-day'] });
    expect(res.status).toBe(400);
    expect(sqls().some((s) => /SET sort_order = v\.ord/.test(s))).toBe(false);
  });

  it('reorders in a single statement so no two rows share a slot', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [] })                                // BEGIN
      .mockResolvedValueOnce({ rows: [{ id: PLAN, organization_id: ORG_A }] }) // loadEditablePlan
      .mockResolvedValueOnce({ rows: [] })                                // lockPlan
      .mockResolvedValueOnce({ rows: [{ id: 'a' }, { id: 'b' }] })       // day owns a, b
      .mockResolvedValue({ rows: [] });
    const res = await request(app).put(`/api/workouts/plans/${PLAN}/days/1/order`)
      .send({ exercise_ids: ['b', 'a'] });
    expect(res.status).toBe(200);
    const updates = sqls().filter((s) => /SET sort_order = v\.ord/.test(s));
    expect(updates).toHaveLength(1);
  });

  it('requires an exercise_ids array', async () => {
    const res = await request(app).put(`/api/workouts/plans/${PLAN}/days/1/order`).send({});
    expect(res.status).toBe(400);
  });

  it('checks plan access before every granular write', async () => {
    // Each of the four endpoints must load the plan through loadEditablePlan
    // first; otherwise the tenant and trainer rules apply to the plan-level
    // routes but not to the ones the builder actually calls.
    //
    // ONLY the loadEditablePlan SELECT returns nothing; every other query
    // succeeds. So the sole route to a 404 is the access check — a handler
    // that skips it reaches its real query, gets a row, and answers 2xx.
    //
    // The mock keys on the SQL rather than on call order, and that is
    // load-bearing. Two earlier versions both passed while the check was
    // deleted: mocking everything empty let the handler's own
    // `... RETURNING id` produce the 404 by itself, and mocking only the first
    // call empty just moved the same problem, because with the check gone the
    // handler's own query became the first call. Keying on SQL makes the
    // response depend on WHICH query ran, which is the thing under test.
    const isPlanLoad = (sql) => /SELECT wp\.\* FROM workout_plans wp WHERE wp\.id/
      .test(String(sql).replace(/\s+/g, ' '));

    for (const send of [
      () => request(app).post(`/api/workouts/plans/${PLAN}/exercises`).send({ exercise_id: 'e' }),
      () => request(app).patch(`/api/workouts/plans/${PLAN}/exercises/r`).send({ sets: 1 }),
      () => request(app).delete(`/api/workouts/plans/${PLAN}/exercises/r`),
      () => request(app).put(`/api/workouts/plans/${PLAN}/days/1/order`).send({ exercise_ids: ['a'] }),
    ]) {
      pool.query.mockReset();
      pool.query.mockImplementation(async (sql) =>
        (isPlanLoad(sql) ? { rows: [] } : { rows: [{ id: 'a', sort_order: 0 }] }));
      const res = await send();
      expect(res.status).toBe(404);
    }
  });
});

// ── Who is running the plan ────────────────────────────────────────────────
//
// The list used to describe a plan's shape and nothing about its use. There
// was no assigned client in the payload, and `progress` was the literal 0
// whenever the caller did not name one — so every card on the studio-wide
// Workout Plans screen read "0% complete" no matter how much training had
// happened. The number was a placeholder that looked like a measurement.
//
// Adding the roster to the response opens a second hole at the same time: a
// trainer is shown only their own clients everywhere else in this module
// (GET /api/pt/clients narrows to req.user.trainer_id), so a plan card that
// listed every client on the programme would hand them names the rest of the
// app withholds. Both restrictions are asserted here because losing either
// one is silent — the screen looks correct with the wrong names on it.
describe('plan rosters — real progress, and only the clients you may see', () => {
  /** The assignments sub-select, whitespace-collapsed. */
  const rosterSql = () =>
    sqls().find((s) => /FROM workout_assignments wa_r/.test(s));

  it('scopes the roster to the caller\'s studio', async () => {
    mockUser = OWNER_A;
    await request(app).get('/api/workouts/plans');
    expect(rosterSql()).toMatch(/wa_r\.organization_id = \$\d/);
  });

  it('names only clients of the same studio on the card', async () => {
    // The joined client is bound to the assignment's organization, so a
    // mis-linked row can never put another studio's client name on a card.
    mockUser = TRAINER_A;
    await request(app).get('/api/workouts/plans');
    expect(rosterSql()).toMatch(/JOIN pt_clients pc ON pc\.id = wa_r\.client_id AND pc\.organization_id = wa_r\.organization_id/);
  });

  it('does not narrow the trainer to one coach profile\'s clients', async () => {
    mockUser = TRAINER_A;
    await request(app).get('/api/workouts/plans');
    expect(rosterSql()).not.toMatch(/pc\.trainer_id/);
    const call = pool.query.mock.calls.find(([s]) => /FROM workout_assignments wa_r/.test(String(s).replace(/\s+/g, ' ')));
    expect(call[1]).not.toContain(TRAINER_A.trainer_id);
  });

  it('leaves out clients whose record was deleted', async () => {
    mockUser = OWNER_A;
    await request(app).get('/api/workouts/plans');
    expect(rosterSql()).toMatch(/pc\.deleted_at IS NULL/);
  });

  it('counts only assignments that are still running', async () => {
    mockUser = OWNER_A;
    await request(app).get('/api/workouts/plans');
    expect(rosterSql()).toMatch(/wa_r\.status = 'active'/);
  });

  it('reports progress as the mean across the clients running the plan', async () => {
    // The defect in one assertion: this used to be 0 regardless.
    mockUser = OWNER_A;
    pool.query.mockResolvedValueOnce({
      rows: [{
        id: PLAN, organization_id: ORG_A, progress: 0,
        assignments: [
          { client_id: 'c1', client_name: 'Rahul Sharma', progress_pct: 60, start_date: '2026-08-01' },
          { client_id: 'c2', client_name: 'Anita Desai', progress_pct: 40, start_date: '2026-08-08' },
        ],
      }],
    });
    const res = await request(app).get('/api/workouts/plans');
    expect(res.status).toBe(200);
    expect(res.body[0].progress).toBe(50);
    expect(res.body[0].assignments).toHaveLength(2);
  });

  it('rounds rather than emitting a fraction of a percent', async () => {
    mockUser = OWNER_A;
    pool.query.mockResolvedValueOnce({
      rows: [{
        id: PLAN, progress: 0,
        assignments: [
          { client_id: 'c1', progress_pct: 50 },
          { client_id: 'c2', progress_pct: 51 },
        ],
      }],
    });
    const res = await request(app).get('/api/workouts/plans');
    expect(res.body[0].progress).toBe(51);
  });

  it('reports 0 for a plan nobody is running, and says the roster is empty', async () => {
    // Still 0 — but now because there is nothing to average, which is a fact
    // about the plan rather than about the query.
    mockUser = OWNER_A;
    pool.query.mockResolvedValueOnce({
      rows: [{ id: PLAN, progress: 0, assignments: [] }],
    });
    const res = await request(app).get('/api/workouts/plans');
    expect(res.body[0].progress).toBe(0);
    expect(res.body[0].assignments).toEqual([]);
  });

  it('keeps one client\'s own figure when the list is scoped to them', async () => {
    // Asking for a single client's plans must not average them with anybody
    // else's — that view is about that person.
    mockUser = OWNER_A;
    pool.query.mockResolvedValueOnce({
      rows: [{
        id: PLAN, progress: 73,
        assignments: [
          { client_id: 'c1', progress_pct: 73 },
          { client_id: 'c2', progress_pct: 5 },
        ],
      }],
    });
    const res = await request(app).get('/api/workouts/plans?client_id=c1');
    expect(res.body[0].progress).toBe(73);
  });
});

describe('cardio prescriptions cannot bypass validation through whole-plan writes', () => {
  const validCardioConfig = {
    cardio_source: 'k11',
    target_heart_rate_min: 126,
    target_heart_rate_max: 153,
    target_heart_rate: 140,
    target_heart_rate_basis: '% MHR',
    cardio_method: 'mhr',
    cardio_intensity: 'high',
    cardio_frequency_per_week: 4,
    cardio_main_work_minutes: 30,
    cardio_modality: 'Running',
    cardio_modality_category: 'weight-bearing-high-impact',
    cardio_program_type: 'fartlek',
  };

  it('rejects an invalid nested config on create before writing anything', async () => {
    const res = await request(app).post('/api/workouts/plans').send({
      name: 'Bad cardio',
      exercises: [{
        exercise_id: 'ex-1',
        config: { ...validCardioConfig, target_heart_rate: Number.NaN },
      }],
    });

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/cardio/i);
    expect(res.body.exercise_index).toBe(0);
    expect(sqls().some((s) => /INSERT INTO workout_plans|INSERT INTO workout_exercises/.test(s))).toBe(false);
  });

  it('rejects an invalid nested config on whole-plan replace without deleting the stored rows', async () => {
    const res = await request(app).put(`/api/workouts/plans/${PLAN}`).send({
      name: 'Bad cardio',
      exercises: [{
        exercise_id: 'ex-1',
        config: { ...validCardioConfig, cardio_frequency_per_week: 15 },
      }],
    });

    expect(res.status).toBe(400);
    expect(res.body.exercise_index).toBe(0);
    expect(sqls().some((s) => /DELETE FROM workout_exercises|UPDATE workout_plans SET/.test(s))).toBe(false);
  });

  it('persists a valid nested config on create', async () => {
    const res = await request(app).post('/api/workouts/plans').send({
      name: 'Cardio plan',
      exercises: [{ exercise_id: 'ex-1', config: validCardioConfig }],
    });

    expect(res.status).toBe(201);
    const insert = pool.query.mock.calls.find(([sql]) => /INSERT INTO workout_exercises/.test(String(sql)));
    expect(insert).toBeDefined();
    // Positional: config is the last of the prescription columns.
    expect(JSON.parse(insert[1][18])).toEqual(validCardioConfig);
  });
});

describe('provenance — only the path that knows the client may stamp a proposal', () => {
  // POST /plans used to accept a generation_id and stamp it after writing the
  // plan. It cannot know which client the plan will later be assigned to, so
  // one client's proposal could be filed as accepted by another client's plan.
  // That corrupts the only signal the engine has about its own suggestions.
  // The atomic path is /plans/from-generation, which reads the client from the
  // ledger and writes the plan, assignment and stamp together.

  it('refuses a generation id and writes nothing', async () => {
    mockUser = TRAINER_A;
    const res = await request(app).post('/api/workouts/plans')
      .send({ name: 'From AI', generation_id: 'gen-7' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('USE_FROM_GENERATION');
    expect(sqls().some((s) => /INSERT INTO workout_plans/.test(s))).toBe(false);
    expect(sqls().some((s) => /ai_workout_generations/.test(s))).toBe(false);
  });

  it('does not touch the ledger when the plan was written by hand', async () => {
    mockUser = TRAINER_A;
    const res = await request(app).post('/api/workouts/plans').send({ name: 'Hand written' });
    expect(res.status).toBe(201);
    expect(sqls().some((s) => /ai_workout_generations/.test(s))).toBe(false);
  });
});

describe('duplicating a plan', () => {
  // Reuse used to mean assigning the SAME plan to several clients, which
  // coupled their prescriptions. A duplicate is an independent, unassigned
  // copy.

  const mockSource = () => {
    pool.query.mockImplementation((sql) => {
      const s = String(sql).replace(/\s+/g, ' ');
      if (/SELECT wp\.\* FROM workout_plans wp WHERE wp\.id/.test(s)) {
        return Promise.resolve({ rows: [{ id: PLAN, name: 'Push Day', organization_id: ORG_A }] });
      }
      if (/INSERT INTO workout_plans/.test(s)) {
        return Promise.resolve({ rows: [{ id: 'plan-copy', name: 'Push Day (copy)' }] });
      }
      if (/INSERT INTO workout_exercises/.test(s)) {
        return Promise.resolve({ rows: [], rowCount: 4 });
      }
      return Promise.resolve({ rows: [], rowCount: 1 });
    });
  };

  it('creates an unassigned copy and copies every stored exercise', async () => {
    mockUser = TRAINER_A;
    mockSource();

    const res = await request(app).post(`/api/workouts/plans/${PLAN}/duplicate`).send({});

    expect(res.status).toBe(201);
    expect(res.body.plan.name).toBe('Push Day (copy)');
    expect(res.body.copied_exercises).toBe(4);

    const newPlan = sqls().find((s) => /INSERT INTO workout_plans/.test(s));
    expect(newPlan).toMatch(/FROM workout_plans WHERE id = \$4/);
    // A duplicate is a new programme, not a version of the old one.
    expect(newPlan).toMatch(/false, true, \$3, organization_id, 1, NULL/);
    // The protocol blocks and block metadata are part of the programme, not
    // decoration; a copy missing them is a different plan.
    expect(newPlan).toMatch(/warmup_protocol, mobility_protocol, cooldown_protocol/);
    expect(newPlan).toMatch(/periodization_model, split_name, block_phases/);
    expect(newPlan).toMatch(/deload_every_weeks, deload_intensity_pct/);

    const copied = sqls().find((s) => /INSERT INTO workout_exercises/.test(s));
    expect(copied).toMatch(/SELECT gen_random_uuid\(\)::text, \$1, exercise_id/);
    expect(copied).toMatch(/rir/);
    expect(copied).toMatch(/alternatives, cues, config/);
    expect(copied).toMatch(/WHERE workout_plan_id = \$2/);
  });

  it('honours a requested name', async () => {
    mockUser = TRAINER_A;
    mockSource();

    await request(app).post(`/api/workouts/plans/${PLAN}/duplicate`)
      .send({ name: '  Upper / Lower — Block 2  ' });

    const insert = pool.query.mock.calls.find(([s]) => /INSERT INTO workout_plans/.test(String(s)));
    expect(insert[1][1]).toBe('Upper / Lower — Block 2');
  });

  it('refuses another studio\'s plan and copies nothing', async () => {
    mockUser = TRAINER_A;
    pool.query.mockResolvedValue({ rows: [] });

    const res = await request(app).post(`/api/workouts/plans/${PLAN}/duplicate`).send({});

    expect(res.status).toBe(404);
    expect(sqls().some((s) => /INSERT INTO workout_plans/.test(s))).toBe(false);
    expect(sqls().some((s) => /INSERT INTO workout_exercises/.test(s))).toBe(false);
  });
});

