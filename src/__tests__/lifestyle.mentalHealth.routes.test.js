'use strict';
// The two Lifestyle mental-health fields, end to end over HTTP.
//
// The fields travel through the same positional INSERT parameter list as the
// rest of the row, so a regex that only finds the column name in the handler
// would pass even if the value were never bound. These tests post and patch
// real requests through the router and assert on the SQL parameters.

const express = require('express');
const request = require('supertest');

const ORG = '11111111-1111-4111-8111-111111111111';
const CLIENT = '44444444-4444-4444-8444-444444444444';

let mockQueries = [];

const mockQuery = jest.fn(async (sql, params = []) => {
  const text = String(sql).replace(/\s+/g, ' ').trim();
  mockQueries.push({ text, params });
  if (/^SELECT 1 FROM pt_clients/i.test(text)) return { rows: [{ ok: 1 }], rowCount: 1 };
  if (/^SELECT water_intake_liters/i.test(text)) return { rows: [{}], rowCount: 1 };
  if (/^SELECT \* FROM pt_lifestyle_assessments/i.test(text)) {
    return { rows: [{ id: 'l1', client_id: CLIENT, assessment_date: '2026-12-01' }], rowCount: 1 };
  }
  if (/^INSERT INTO pt_lifestyle_assessments/i.test(text)) return { rows: [{ id: 'l1' }], rowCount: 1 };
  if (/^UPDATE pt_lifestyle_assessments SET/i.test(text)) return { rows: [{ id: 'l1' }], rowCount: 1 };
  return { rows: [], rowCount: 0 };
});

jest.mock('../db/pool', () => ({
  query: (...args) => mockQuery(...args),
  connect: jest.fn(async () => ({ query: (...args) => mockQuery(...args), release: jest.fn() })),
}));
jest.mock('../middleware/auth', () => ({
  auth: (req, _res, next) => { req.user = { id: 'u1', role: 'trainer', organization_id: ORG }; next(); },
  requireTrainer: (_req, _res, next) => next(),
}));
jest.mock('../lib/activityLog', () => ({ logActivity: jest.fn(async () => {}) }));
jest.mock('../lib/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), fatal: jest.fn() }));

const app = express();
app.use(express.json());
app.use('/api/progress', require('../modules/progress/progress.routes'));
app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));

const insert = () => mockQueries.find((q) => /^INSERT INTO pt_lifestyle_assessments/i.test(q.text));
const update = () => mockQueries.find((q) => /^UPDATE pt_lifestyle_assessments SET/i.test(q.text));

const post = (body = {}) => request(app)
  .post('/api/progress/lifestyle-assessments')
  .send({ client_id: CLIENT, ...body });

beforeEach(() => { mockQueries = []; mockQuery.mockClear(); });

describe('the Lifestyle mental-health fields', () => {
  it('stores both fields and the exact technique keys', async () => {
    const res = await post({ mental_health_perception: 7, stress_management_techniques: ['exercise', 'therapy'] });
    expect(res.status).toBe(201);
    expect(insert().text).toMatch(/mental_health_perception/);
    expect(insert().text).toMatch(/stress_management_techniques/);
    expect(insert().params).toContain(7);
    expect(insert().params).toContainEqual(['exercise', 'therapy']);
  });

  it('rejects a rating outside 1–10', async () => {
    expect((await post({ mental_health_perception: 11 })).status).toBe(400);
  });

  it('rejects an unknown technique key', async () => {
    expect((await post({ stress_management_techniques: ['shouting'] })).status).toBe(400);
  });

  it('rejects None combined with another technique', async () => {
    expect((await post({ stress_management_techniques: ['none', 'exercise'] })).status).toBe(400);
  });

  it('rejects duplicate technique keys', async () => {
    expect((await post({ stress_management_techniques: ['exercise', 'exercise'] })).status).toBe(400);
  });

  it('stores skipped answers as null, not as none', async () => {
    expect((await post({})).status).toBe(201);
    // The two new columns are appended last, after organization_id.
    expect(insert().params.slice(-2)).toEqual([null, null]);
  });

  it('updates both fields', async () => {
    const res = await request(app).patch('/api/progress/lifestyle-assessments/l1')
      .send({ mental_health_perception: 8, stress_management_techniques: ['nature'] });
    expect(res.status).toBe(200);
    expect(update().text).toMatch(/mental_health_perception = \$/);
    expect(update().text).toMatch(/stress_management_techniques = \$/);
  });
});
