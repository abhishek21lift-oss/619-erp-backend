'use strict';
// Trainer personal workout log against a real migrated database: the routes
// that a mocked pool cannot prove — canonical tables/columns, owner-scoped PRs,
// resume after finish, cardio actuals, and isolation from other trainers, other
// studios and the client-facing workout log.

const { randomUUID } = require('crypto');

const DB_URL = process.env.RLS_TEST_DATABASE_URL;
const describeIf = DB_URL ? describe : describe.skip;

if (process.env.CI && !DB_URL) {
  describe('trainer personal workout log against a real database', () => {
    it('has a database to run against', () => {
      throw new Error('RLS_TEST_DATABASE_URL is not set in CI — the personal workout log suite would skip.');
    });
  });
}

jest.setTimeout(60000);

const mockDbUrl = DB_URL;
jest.mock('../db/pool', () => {
  if (!mockDbUrl) return { query: jest.fn(), connect: jest.fn() };
  const { Pool } = jest.requireActual('pg');
  return new Pool({ connectionString: mockDbUrl, max: 4 });
});

let mockSession;
jest.mock('../middleware/auth', () => ({
  auth: (req, _res, next) => { req.user = mockSession; next(); },
  requireTrainer: (req, res, next) => (req.user?.role === 'trainer'
    ? next() : res.status(403).json({ error: { code: 'FORBIDDEN' } })),
}));

const express = require('express');
const request = require('supertest');

const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const TAG = ORG.slice(0, 8);
const TRAINER = `mwl-trainer-${TAG}`;
const FOREIGN = `mwl-foreign-${TAG}`;
const STRENGTH = `mwl-squat-${TAG}`;
const CARDIO = `mwl-run-${TAG}`;

describeIf('trainer personal workout log against a real database', () => {
  let pool;
  let app;

  const trainer = (id = TRAINER, organization_id = ORG) => ({
    id, name: 'Personal Trainer', role: 'trainer', organization_id,
  });

  async function cleanup() {
    const orgs = [ORG, OTHER_ORG];
    await pool.query('DELETE FROM activity_log WHERE user_id = ANY($1)', [[TRAINER, FOREIGN]]);
    await pool.query('DELETE FROM workout_sessions WHERE organization_id = ANY($1::uuid[])', [orgs]);
    await pool.query('DELETE FROM exercises WHERE id = ANY($1)', [[STRENGTH, CARDIO]]);
    await pool.query('DELETE FROM users WHERE id = ANY($1)', [[TRAINER, FOREIGN]]);
    await pool.query('DELETE FROM organizations WHERE id = ANY($1::uuid[])', [orgs]);
  }

  beforeAll(async () => {
    pool = require('../db/pool');
    await cleanup();
    await pool.query(
      `INSERT INTO organizations (id, name, slug)
       VALUES ($1, 'Personal Log Studio', $2), ($3, 'Personal Log Other', $4)`,
      [ORG, `mwl-${TAG}`, OTHER_ORG, `mwl-other-${TAG}`]
    );
    await pool.query(
      `INSERT INTO users (id, name, email, password, role, organization_id, is_active)
       VALUES ($1, 'Trainer One', $2, '!', 'trainer', $3, TRUE),
              ($4, 'Foreign Trainer', $5, '!', 'trainer', $6, TRUE)`,
      [TRAINER, `${TRAINER}@test.invalid`, ORG,
        FOREIGN, `${FOREIGN}@test.invalid`, OTHER_ORG]
    );
    await pool.query(
      `INSERT INTO exercises (id, name, muscle_group, exercise_type,
                              prescription_mode_primary, prescription_mode_allowed)
       VALUES ($1, 'MWL Squat', 'Legs', 'Strength', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS']),
              ($2, 'MWL Run', 'Cardio', 'Cardio', 'TIME_DISTANCE', ARRAY['TIME','DISTANCE','RPE'])`,
      [STRENGTH, CARDIO]
    );

    app = express();
    app.use(express.json());
    app.use('/api/pt-os', require('../modules/pt-os/my-workout-log.routes'));
    app.use('/api/pt-os', require('../modules/pt-os/workout-log.routes'));
    app.use((err, _req, res, _next) => res.status(500).json({
      error: { code: 'TEST_500', message: err.message },
    }));
  });

  afterAll(async () => {
    await cleanup();
    await pool.end();
  });

  afterEach(async () => {
    await pool.query('DELETE FROM activity_log WHERE user_id = ANY($1)', [[TRAINER, FOREIGN]]);
    await pool.query('DELETE FROM workout_sessions WHERE organization_id = ANY($1::uuid[])', [[ORG, OTHER_ORG]]);
  });

  beforeEach(() => {
    mockSession = trainer();
  });

  async function start(over = {}) {
    const res = await request(app).post('/api/pt-os/my-workout-log/sessions')
      .send({ program_name: 'Push day', ...over });
    expect(res.status).toBe(201);
    return res.body.data;
  }

  async function addExercise(sessionId, exerciseId = STRENGTH, name = 'MWL Squat') {
    const res = await request(app)
      .post(`/api/pt-os/my-workout-log/sessions/${sessionId}/exercises`)
      .send({ exercise_id: exerciseId, exercise_name: name });
    expect(res.status).toBe(201);
    return res.body.data;
  }

  async function addSet(sessionExerciseId, body) {
    const res = await request(app)
      .post(`/api/pt-os/my-workout-log/exercises/${sessionExerciseId}/sets`)
      .send(body);
    expect(res.status).toBe(201);
    return res.body.data;
  }

  it('logs a personal workout, resumes it, records sets, and finishes it', async () => {
    const session = await start({ session_date: '2026-12-20' });
    expect(session).toMatchObject({
      source: 'personal',
      client_id: null,
      owner_user_id: TRAINER,
      status: 'in_progress',
    });
    const { rows: [stored] } = await pool.query(
      `SELECT to_char(session_date, 'YYYY-MM-DD') AS d FROM workout_sessions WHERE id = $1`,
      [session.id]
    );
    expect(stored.d).toBe('2026-12-20');

    const again = await request(app).post('/api/pt-os/my-workout-log/sessions')
      .send({ program_name: 'Push day' });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ resumed: true, data: { id: session.id } });

    const squat = await addExercise(session.id);
    const first = await addSet(squat.id, {
      set_number: 1, weight_kg: 60.5, reps: 8, rpe: 8, completed: true,
    });
    expect(first).toMatchObject({
      is_pr_weight: false, is_pr_reps: false, is_pr_volume: false,
    });

    const dup = await request(app)
      .post(`/api/pt-os/my-workout-log/exercises/${squat.id}/sets`)
      .send({ set_number: 1, weight_kg: 50, reps: 10, completed: true });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe('DUPLICATE_SET_NUMBER');

    // Editing the first-ever set in place is still a baseline, not a PR.
    const edited = await request(app)
      .patch(`/api/pt-os/my-workout-log/sets/${first.id}`)
      .send({ weight_kg: 70, reps: 5 });
    expect(edited.status).toBe(200);
    expect(edited.body.data).toMatchObject({
      is_pr_weight: false, is_pr_reps: false, is_pr_volume: false,
    });

    const run = await addExercise(session.id, CARDIO, 'MWL Run');
    const cardio = await addSet(run.id, {
      set_number: 1, completed: true, duration_seconds: 600, distance: 2.5,
      distance_unit: 'km', calories_burned: 210, average_heart_rate: 142,
      cadence: 170, steps_completed: 3200, floors_completed: 4,
    });
    expect(cardio).toMatchObject({
      duration_seconds: 600, distance_unit: 'km', calories_burned: 210,
      average_heart_rate: 142, steps_completed: 3200,
    });
    expect(Number(cardio.distance)).toBe(2.5);

    const detail = await request(app)
      .get(`/api/pt-os/my-workout-log/sessions/${session.id}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.exercises).toHaveLength(2);
    expect(detail.body.data.summary).toMatchObject({
      total_sets: 2,
      total_reps: 5,
      total_volume: 350,
      exercises_completed: 2,
      exercises_total: 2,
      avg_rpe: 8,
      planned_sets: 2,
      completion_pct: 100,
    });

    const finished = await request(app)
      .patch(`/api/pt-os/my-workout-log/sessions/${session.id}`)
      .send({ status: 'completed', notes: 'Felt strong', duration_minutes: 45 });
    expect(finished.status).toBe(200);
    expect(finished.body.data).toMatchObject({
      status: 'completed', notes: 'Felt strong', duration_minutes: 45,
    });
    expect(finished.body.data.completed_at).not.toBeNull();

    // A finished session is not reopened: the next start is a new workout.
    const next = await start();
    expect(next.id).not.toBe(session.id);

    const list = await request(app).get('/api/pt-os/my-workout-log/sessions');
    expect(list.status).toBe(200);
    expect(list.body.data.map((s) => s.id)).toEqual(expect.arrayContaining([session.id, next.id]));
    expect(list.body.data.find((s) => s.id === session.id)).toMatchObject({
      exercise_count: 2, completed_set_count: 2,
    });
  });

  it("computes PRs only against the trainer's own personal history", async () => {
    const day1 = await start({ session_date: '2026-12-18' });
    const squat1 = await addExercise(day1.id);
    await addSet(squat1.id, {
      set_number: 1, weight_kg: 60, reps: 8, completed: true,
    });
    await request(app).patch(`/api/pt-os/my-workout-log/sessions/${day1.id}`)
      .send({ status: 'completed' }).expect(200);

    // Another trainer's much heavier set must not become this trainer's PR bar.
    mockSession = trainer(FOREIGN, OTHER_ORG);
    const otherDay = await start({ session_date: '2026-12-19' });
    const otherSquat = await addExercise(otherDay.id);
    const otherSet = await addSet(otherSquat.id, {
      set_number: 1, weight_kg: 200, reps: 8, completed: true,
    });
    expect(otherSet.is_pr_weight).toBe(false);

    mockSession = trainer();
    const day2 = await start({ session_date: '2026-12-21' });
    const squat2 = await addExercise(day2.id);
    const heavier = await addSet(squat2.id, {
      set_number: 1, weight_kg: 65, reps: 8, completed: true,
    });
    expect(heavier).toMatchObject({
      is_pr_weight: true, is_pr_reps: false, is_pr_volume: true,
    });

    // A warm-up never becomes a record, however heavy.
    const warmup = await addSet(squat2.id, {
      set_number: 2, weight_kg: 300, reps: 1, completed: true, set_type: 'warmup',
    });
    expect(warmup).toMatchObject({
      is_pr_weight: false, is_pr_reps: false, is_pr_volume: false,
    });
  });

  it('isolates personal sessions by trainer and studio, and from client logging', async () => {
    const session = await start({ session_date: '2026-12-22' });
    const squat = await addExercise(session.id);
    const set = await addSet(squat.id, {
      set_number: 1, weight_kg: 50, reps: 10, completed: true,
    });

    const blocked = [
      ['get', `/api/pt-os/my-workout-log/sessions/${session.id}`],
      ['patch', `/api/pt-os/my-workout-log/sessions/${session.id}`, { notes: 'not mine' }],
      ['delete', `/api/pt-os/my-workout-log/sessions/${session.id}`],
      ['post', `/api/pt-os/my-workout-log/sessions/${session.id}/exercises`,
        { exercise_id: STRENGTH, exercise_name: 'MWL Squat' }],
      ['post', `/api/pt-os/my-workout-log/exercises/${squat.id}/sets`,
        { set_number: 2, weight_kg: 40, reps: 10, completed: true }],
      ['patch', `/api/pt-os/my-workout-log/sets/${set.id}`, { weight_kg: 80 }],
      ['delete', `/api/pt-os/my-workout-log/sets/${set.id}`],
    ];

    for (const who of [trainer(FOREIGN, OTHER_ORG)]) {
      mockSession = who;
      for (const [method, url, body] of blocked) {
        const req = request(app)[method](url);
        const res = body ? await req.send(body) : await req;
        expect(res.status).toBe(404);
      }
      const list = await request(app).get('/api/pt-os/my-workout-log/sessions');
      expect(list.body.data).toEqual([]);
    }

    mockSession = trainer();
    // The client-facing log does not show or mutate a personal row.
    expect((await request(app)
      .get(`/api/pt-os/workout-log/sessions/${session.id}`)).status).toBe(404);
    expect((await request(app)
      .patch(`/api/pt-os/workout-log/sessions/${session.id}`)
      .send({ notes: 'leak' })).status).toBe(404);
    expect((await request(app)
      .delete(`/api/pt-os/workout-log/sessions/${session.id}`)).status).toBe(404);

    mockSession = { id: TRAINER, name: 'Member', role: 'member', organization_id: ORG };
    expect((await request(app)
      .post('/api/pt-os/my-workout-log/sessions').send({})).status).toBe(403);
  });

  it('enforces the subject and one-open-personal constraints in the database', async () => {
    await expect(pool.query(
      `INSERT INTO workout_sessions (session_date, source, status, organization_id)
       VALUES (CURRENT_DATE, 'studio', 'in_progress', $1)`, [ORG]
    )).rejects.toMatchObject({ code: '23514' });

    await pool.query(
      `INSERT INTO workout_sessions (owner_user_id, session_date, source, status, organization_id)
       VALUES ($1, CURRENT_DATE, 'personal', 'in_progress', $2)`,
      [FOREIGN, OTHER_ORG]
    );
    await expect(pool.query(
      `INSERT INTO workout_sessions (owner_user_id, session_date, source, status, organization_id)
       VALUES ($1, CURRENT_DATE, 'personal', 'in_progress', $2)`,
      [FOREIGN, OTHER_ORG]
    )).rejects.toMatchObject({ code: '23505' });
  });
});
