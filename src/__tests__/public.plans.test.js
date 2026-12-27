'use strict';

// The public landing/Start Free pages must advertise the same trial a
// self-serve registration is actually granted, not the legacy 7-day TRIAL_DAYS.

jest.mock('../lib/subscription', () => ({
  TRIAL_DAYS: 7,
  SELF_SERVE_TRIAL_DAYS: 3,
  FOUNDER_LIMIT: 20,
  getPlans: jest.fn(async () => []),
  founderSlotsRemaining: jest.fn(async () => 0),
  effectivePrice: jest.fn(() => ({ amount: 0, isLaunch: false })),
}));

jest.mock('../db/pool', () => ({ query: jest.fn() }));

const request = require('supertest');
const express = require('express');

const app = express();
app.use('/api/public', require('../routes/public'));

it('advertises the self-serve trial length', async () => {
  const res = await request(app).get('/api/public/plans');
  expect(res.status).toBe(200);
  expect(res.body.data.trial_days).toBe(3);
});
