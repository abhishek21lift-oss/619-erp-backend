// Exercise demo media.
//
// The exercises table has carried video_url, image_url and gif_url for years,
// and the member's plan query reads them. The library API never selected them
// or accepted them, so the only rows with a demo were the ones seeded directly
// into the database. These tests pin the missing half: create, update and read.

process.env.JWT_SECRET = 'test-secret-at-least-32-characters-long!!';

jest.mock('../db/pool', () => {
  const query = jest.fn();
  return { query, connect: jest.fn(async () => ({ query, release: () => {} })) };
});

let mockUser;
jest.mock('../middleware/auth', () => ({
  auth: (req, _res, next) => { req.user = mockUser; next(); },
}));

const request = require('supertest');
const express = require('express');
const pool = require('../db/pool');

const app = express();
app.use(express.json());
app.use('/api/exercises', require('../routes/exercises'));

const ORG = '11111111-1111-1111-1111-111111111111';
const TRAINER = { id: 'u-1', role: 'trainer', organization_id: ORG };

const sqls = () => pool.query.mock.calls.map(([s]) => String(s).replace(/\s+/g, ' '));
const find = (re) => sqls().find((s) => re.test(s));
const paramsOf = (re) => {
  const call = pool.query.mock.calls.find(([s]) => re.test(String(s).replace(/\s+/g, ' ')));
  return call ? call[1] : null;
};

const EXERCISE = {
  id: 'ex-1', name: 'Squat', slug: 'squat', organization_id: ORG,
  is_custom: true, created_by: 'u-1', deleted_at: null,
};

beforeEach(() => {
  mockUser = TRAINER;
  pool.query.mockReset();
  pool.query.mockImplementation(async (sql) => {
    const s = String(sql).replace(/\s+/g, ' ');
    if (/SELECT e\.id, e\.name FROM exercises e/.test(s)) return { rows: [] };
    if (/SELECT e\.\* FROM exercises e/.test(s)) return { rows: [EXERCISE] };
    if (/SELECT .*FROM exercises e/.test(s)) return { rows: [EXERCISE] };
    return { rows: [{ id: 'ex-1', name: 'Squat' }], rowCount: 1 };
  });
});

describe('POST /api/exercises — demo media', () => {
  it('stores the three URLs', async () => {
    await request(app).post('/api/exercises').send({
      name: 'Goblet Squat',
      video_url: 'https://cdn.example.com/goblet.mp4',
      image_url: 'https://cdn.example.com/goblet.jpg',
      gif_url: 'https://cdn.example.com/goblet.gif',
    }).expect(201);

    const insert = find(/INSERT INTO exercises/);
    expect(insert).toMatch(/video_url, image_url, gif_url/);
    const params = paramsOf(/INSERT INTO exercises/);
    expect(params).toContain('https://cdn.example.com/goblet.mp4');
    expect(params).toContain('https://cdn.example.com/goblet.jpg');
    expect(params).toContain('https://cdn.example.com/goblet.gif');
  });

  it('refuses a non-http URL instead of storing javascript:', async () => {
    const res = await request(app).post('/api/exercises').send({
      name: 'Bad Demo',
      video_url: 'javascript:alert(1)',
    }).expect(400);
    expect(res.body.error).toMatch(/URL/i);
    expect(find(/INSERT INTO exercises/)).toBeUndefined();
  });

  it('treats an empty string as no demo', async () => {
    await request(app).post('/api/exercises').send({
      name: 'No Demo', image_url: '',
    }).expect(201);
    const params = paramsOf(/INSERT INTO exercises/);
    expect(params).toContain(null);
  });
});

describe('PUT /api/exercises/:id — demo media', () => {
  it('updates only the media fields that were sent', async () => {
    await request(app).put('/api/exercises/ex-1').send({
      image_url: 'https://cdn.example.com/new.jpg',
    }).expect(200);

    const update = find(/UPDATE exercises SET/);
    expect(update).toMatch(/image_url = \$/);
    expect(update).not.toMatch(/video_url = \$/);
  });

  it('rejects a bad gif URL', async () => {
    await request(app).put('/api/exercises/ex-1').send({
      gif_url: 'data:image/gif;base64,AAAA',
    }).expect(400);
  });
});

describe('GET /api/exercises/:id — demo media', () => {
  it('returns the columns the member app already reads', async () => {
    await request(app).get('/api/exercises/ex-1').expect(200);
    const select = find(/SELECT .*FROM exercises e/);
    expect(select).toMatch(/e\.video_url/);
    expect(select).toMatch(/e\.image_url/);
    expect(select).toMatch(/e\.gif_url/);
  });
});
