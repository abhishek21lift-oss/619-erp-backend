'use strict';
// The new leg-master filters and alias search.
//
// The rail only sends what the hook puts in the query string, so the thing
// worth pinning is the SQL the route builds: a family chip must narrow to that
// family, and a search for an old spelling must reach the alias table even
// when stemming would not.

const queries = [];

jest.mock('../db/pool', () => ({
  query: jest.fn(async (sql, params) => {
    const flat = String(sql).replace(/\s+/g, ' ').trim();
    queries.push({ sql: flat, params });
    if (/COUNT\(\*\)::int AS total,/i.test(flat)) {
      return { rows: [{ total: 0, custom: 0, compound: 0, isolation: 0 }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }),
  connect: jest.fn(async () => ({ query: jest.fn(async () => ({ rows: [], rowCount: 0 })), release: jest.fn() })),
}));

jest.mock('../lib/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const ORG_A = '11111111-1111-1111-1111-111111111111';
jest.mock('../middleware/auth', () => ({
  auth: (req, _res, next) => { req.user = { id: 'u1', role: 'trainer', organization_id: ORG_A }; next(); },
  requireTrainer: (...a) => jest.requireActual('../middleware/rbac').requireTrainer(...a),
  requireTrainerOrSelf: (...a) => jest.requireActual('../middleware/rbac').requireTrainerOrSelf(...a),
  computeAccess: () => ({ allowed: true, state: 'active' }),
}));

const express = require('express');
const request = require('supertest');

const app = () => {
  const a = express();
  a.use(express.json());
  a.use('/api/exercises', require('../routes/exercises'));
  return a;
};

const listSql = () => queries.find((q) => /FROM exercises e/i.test(q.sql) && /LIMIT/i.test(q.sql));

beforeEach(() => { queries.length = 0; });

describe('leg master filters', () => {
  it('passes family and training type through as SQL predicates', async () => {
    await request(app())
      .get('/api/exercises?family=Squat&training_type=Strength&sort=name')
      .expect(200);

    const q = listSql();
    expect(q.sql).toMatch(/\be\.family = \$\d+/);
    expect(q.sql).toMatch(/\be\.training_type = \$\d+/);
    expect(q.params).toEqual(expect.arrayContaining(['Squat', 'Strength']));
  });

  it('searches aliases as well as the name and vector', async () => {
    await request(app()).get('/api/exercises?q=Leg%20Extensions').expect(200);

    const q = listSql();
    expect(q.sql).toMatch(/FROM exercise_aliases a/);
    expect(q.sql).toMatch(/a\.alias ILIKE/);
    expect(q.params).toContain('Leg Extensions');
  });

  it('returns the leg facets the rail renders', async () => {
    const res = await request(app()).get('/api/exercises/meta').expect(200);
    expect(res.body).toHaveProperty('families');
    expect(res.body).toHaveProperty('training_types');
  });

  it('passes verification status through as a SQL predicate', async () => {
    await request(app())
      .get('/api/exercises?verification_status=needs_review&sort=name')
      .expect(200);

    const q = listSql();
    expect(q.sql).toMatch(/\be\.verification_status = \$\d+/);
    expect(q.params).toContain('needs_review');
  });

  it('passes the supplied body group through as a SQL predicate', async () => {
    await request(app())
      .get('/api/exercises?body_group=Power%20%26%20Athletic&sort=name')
      .expect(200);

    const q = listSql();
    expect(q.sql).toMatch(/COALESCE\(e\.body_group, e\.muscle_group\) = \$\d+/);
    expect(q.params).toContain('Power & Athletic');
  });

  it('returns the review-status and body-group facets the rail renders', async () => {
    const res = await request(app()).get('/api/exercises/meta').expect(200);
    expect(res.body).toHaveProperty('verification_statuses');
    expect(res.body).toHaveProperty('body_groups');
  });
});
