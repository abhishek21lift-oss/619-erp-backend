'use strict';
// The trainer's food library: the search, a studio-owned food, and a meal
// saved with food lines. The numbers on those lines come from the reference
// row, never from the browser.

process.env.JWT_SECRET = 'test-secret-at-least-32-characters-long!!';

const ORG_A = '11111111-1111-4111-8111-111111111111';

const mockQueries = [];
let mockHandler = null;

const mockClient = {
  query: jest.fn(async (sql, params) => {
    const flat = String(sql).replace(/\s+/g, ' ').trim();
    mockQueries.push({ sql: flat, params: params || [] });
    if (/^INSERT INTO meals\b/i.test(flat)) {
      return { rows: [{ id: params?.[0] ?? 'meal-1', name: 'Paneer meal' }], rowCount: 1 };
    }
    return { rows: [], rowCount: 1 };
  }),
  release: jest.fn(),
};

jest.mock('../db/pool', () => ({
  query: jest.fn(async (sql, params) => {
    const flat = String(sql).replace(/\s+/g, ' ').trim();
    mockQueries.push({ sql: flat, params: params || [] });
    if (mockHandler) return mockHandler(flat, params || []);
    return { rows: [], rowCount: 0 };
  }),
  connect: jest.fn(async () => mockClient),
}));

let mockCurrentUser = { id: 'usr-1', role: 'trainer', organization_id: ORG_A, trainer_id: null };
jest.mock('../middleware/auth', () => ({
  auth: (req, _res, next) => { req.user = mockCurrentUser; next(); },
  requireTrainer: (...a) => jest.requireActual('../middleware/rbac').requireTrainer(...a),
}));

const express = require('express');
const request = require('supertest');

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  req.branchScope = { appendTo: (p) => ({ sql: 'TRUE', params: p || [] }) };
  next();
});
app.use('/api/diet', require('../routes/diet'));

const PANEER = {
  id: 'food-paneer', name: 'Paneer (raw)', serving_unit: 'g', serving_grams: 100,
  calories: 265, protein_g: 18, carbs_g: 4, fats_g: 20, fiber_g: 0,
};

const MEAL = {
  name: 'Paneer meal', meal_type: 'lunch', calories: 398,
  protein_g: 27, carbs_g: 6, fats_g: 30,
};

beforeEach(() => {
  mockQueries.length = 0;
  mockHandler = null;
  mockClient.query.mockClear();
  mockClient.release.mockClear();
  mockCurrentUser = { id: 'usr-1', role: 'trainer', organization_id: ORG_A, trainer_id: null };
});

describe('GET /api/diet/foods', () => {
  it('reads global + own foods and binds the caller studio', async () => {
    mockHandler = (sql) => (/FROM foods f/i.test(sql)
      ? { rows: [PANEER], rowCount: 1 }
      : { rows: [], rowCount: 0 });

    const res = await request(app).get('/api/diet/foods?search=paneer').expect(200);

    expect(res.body).toHaveLength(1);
    const q = mockQueries.find((m) => /FROM foods f/i.test(m.sql));
    expect(q.sql).toMatch(/f\.organization_id IS NULL OR f\.organization_id = \$1/i);
    expect(q.params[0]).toBe(ORG_A);
    expect(q.params[1]).toBe('%paneer%');
  });
});

describe('POST /api/diet/foods', () => {
  it('stores the food against the caller studio with a normalised name', async () => {
    mockHandler = (sql) => (/INSERT INTO foods/i.test(sql)
      ? { rows: [{ id: 'food-new', name: 'Protein Shake', organization_id: ORG_A }], rowCount: 1 }
      : { rows: [], rowCount: 0 });

    const res = await request(app).post('/api/diet/foods').send({
      name: 'Protein Shake', serving_unit: 'scoop', serving_grams: 30,
      calories: 120, protein_g: 24, carbs_g: 3, fats_g: 1.5,
    }).expect(201);

    expect(res.body.food.id).toBe('food-new');
    const q = mockQueries.find((m) => /INSERT INTO foods/i.test(m.sql));
    expect(q.params).toContain(ORG_A);
    expect(q.params).toContain('protein shake');
  });

  it('refuses a duplicate name in the same studio with 409', async () => {
    mockHandler = () => { throw Object.assign(new Error('duplicate key'), { code: '23505' }); };

    await request(app).post('/api/diet/foods').send({
      name: 'Protein Shake', serving_unit: 'scoop', serving_grams: 30, calories: 120,
    }).expect(409);
  });

  it('rejects a serving unit the picker cannot scale', async () => {
    await request(app).post('/api/diet/foods').send({
      name: 'Mystery', serving_unit: 'handful', serving_grams: 30, calories: 100,
    }).expect(400);
  });
});

describe('POST /api/diet/meals with food lines', () => {
  it('derives the line macros from the reference row and saves them in one transaction', async () => {
    mockHandler = (sql) => (/FROM foods/i.test(sql)
      ? { rows: [PANEER], rowCount: 1 }
      : { rows: [], rowCount: 0 });

    await request(app).post('/api/diet/meals').send({
      ...MEAL,
      foods: [{ food_id: 'food-paneer', quantity: 150 }],
    }).expect(201);

    expect(mockClient.query).toHaveBeenCalledWith('BEGIN');
    expect(mockClient.query).toHaveBeenCalledWith('COMMIT');

    const insert = mockQueries.find((m) => /INSERT INTO diet_meal_foods/i.test(m.sql));
    const mealInsert = mockQueries.find((m) => /^INSERT INTO meals\b/i.test(m.sql));
    expect(insert).toBeDefined();
    // The line points at the meal this same transaction just created.
    expect(insert.params[1]).toBe(mealInsert.params[0]);
    // food, name, quantity, unit, grams, kcal, P, C, F, fibre, sort
    expect(insert.params.slice(2, 13)).toEqual([
      'food-paneer', 'Paneer (raw)', 150, 'g', 150,
      397.5, 27, 6, 30, 0, 0,
    ]);
  });

  it('refuses an unknown food before writing the meal', async () => {
    mockHandler = (sql) => (/FROM foods/i.test(sql)
      ? { rows: [], rowCount: 0 }
      : { rows: [], rowCount: 0 });

    await request(app).post('/api/diet/meals').send({
      ...MEAL,
      foods: [{ food_id: 'food-missing', quantity: 1 }],
    }).expect(400);

    expect(mockQueries.some((m) => /INSERT INTO meals/i.test(m.sql))).toBe(false);
    expect(mockClient.query).not.toHaveBeenCalled();
  });
});
