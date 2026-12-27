'use strict';

// The public Start Free endpoint is unauthenticated. Applicant-supplied role
// fields are never read, and provisioning only happens when the operator has
// switched on registration auto-approval.

jest.mock('../modules/platform/super-admin/shared', () => ({
  EMAIL_RE: /^[^@\s]+@[^@\s]+\.[^@\s]+$/,
  pool: { query: jest.fn(), connect: jest.fn() },
  logger: { info: jest.fn(), warn: jest.fn() },
  bcrypt: { hash: jest.fn(async () => 'hashed') },
  crypto: require('crypto'),
  audit: jest.fn(async () => {}),
  slugify: jest.fn((s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-')),
  uniqueSlug: jest.fn(async () => 'asha-strength'),
  SELF_SERVE_TRIAL_DAYS: 3,
}));
jest.mock('../modules/command-center/settings.service', () => ({ get: jest.fn() }));
jest.mock('../lib/email', () => ({ sendWelcome: jest.fn(async () => ({ sent: true })) }));

const request = require('supertest');
const express = require('express');
const shared = require('../modules/platform/super-admin/shared');
const pool = shared.pool;
const settings = require('../modules/command-center/settings.service');
const { sendWelcome } = require('../lib/email');

const app = express();
app.use(express.json());
app.use('/api/registrations', require('../routes/registrations'));

const BODY = {
  full_name: 'Asha Rao',
  business_name: 'Asha Strength',
  mobile: '9876543210',
  email: 'asha@example.com',
  password: 'Str0ng!pass',
  role: 'trainer',
  account_type: 'member',
  user_role: 'super_admin',
};

const registrationRow = (id = 'reg-1') => ({
  id,
  full_name: 'Asha Rao',
  business_name: 'Asha Strength',
  mobile: '919876543210',
  email: 'asha@example.com',
  status: 'pending',
  organization_id: null,
  reviewed_at: null,
  reviewed_by: null,
  review_note: null,
  created_at: '2026-12-28T00:00:00.000Z',
  updated_at: '2026-12-28T00:00:00.000Z',
});

beforeEach(() => {
  pool.query.mockReset();
  pool.connect.mockReset();
  settings.get.mockReset().mockResolvedValue({ auto_approve_registrations: false });
  shared.bcrypt.hash.mockClear();
  shared.audit.mockClear();
  shared.logger.info.mockClear();
  shared.logger.warn.mockClear();
  shared.uniqueSlug.mockClear();
  sendWelcome.mockClear();
});

it('ignores role fields and writes only a studio_registrations row when auto-approve is off', async () => {
  pool.query
    .mockResolvedValueOnce({ rows: [] }) // duplicate check
    .mockResolvedValueOnce({ rows: [] }) // existing user check
    .mockResolvedValueOnce({ rows: [registrationRow()] });

  const res = await request(app).post('/api/registrations').send(BODY);

  expect(res.status).toBe(201);
  expect(res.body.data.status).toBe('pending');
  expect(settings.get).toHaveBeenCalledWith({ fresh: true });
  const sql = pool.query.mock.calls.map(([text]) => text.replace(/\s+/g, ' '));
  expect(sql.filter((text) => /INSERT INTO users/i.test(text))).toEqual([]);
  expect(sql.filter((text) => /INSERT INTO trainers/i.test(text))).toEqual([]);
  expect(sql.filter((text) => /INSERT INTO studio_registrations/i.test(text))).toHaveLength(1);
  expect(pool.query.mock.calls.at(-1)[1]).not.toContain('trainer');
  expect(pool.query.mock.calls.at(-1)[1]).not.toContain('member');
  expect(pool.query.mock.calls.at(-1)[1]).not.toContain('super_admin');
  expect(pool.connect).not.toHaveBeenCalled();
});

it('provisions the studio immediately when auto-approve is on', async () => {
  settings.get.mockResolvedValue({ auto_approve_registrations: true });
  pool.query
    .mockResolvedValueOnce({ rows: [] }) // duplicate check
    .mockResolvedValueOnce({ rows: [] }) // existing user check
    .mockResolvedValueOnce({ rows: [registrationRow('reg-2')] });

  const client = {
    query: jest.fn(async (sql) => {
      const flat = String(sql).replace(/\s+/g, ' ').trim();
      if (/^SELECT \* FROM studio_registrations/i.test(flat)) {
        return { rows: [{ ...registrationRow('reg-2'), password_hash: 'hashed' }] };
      }
      if (/^SELECT id FROM users/i.test(flat)) return { rows: [] };
      if (/^INSERT INTO organizations/i.test(flat)) return { rows: [{ id: 'org-1' }] };
      if (/^INSERT INTO trainers/i.test(flat)) return { rows: [{ id: 'trainer-1' }] };
      return { rows: [] };
    }),
    release: jest.fn(),
  };
  pool.connect.mockResolvedValue(client);

  const res = await request(app).post('/api/registrations').send(BODY);

  expect(res.status).toBe(201);
  expect(res.body.data.status).toBe('approved');
  expect(res.body.data.organization_id).toBe('org-1');

  const calls = client.query.mock.calls.map(([text, params]) => ({
    sql: String(text).replace(/\s+/g, ' ').trim(),
    params,
  }));
  const orgInsert = calls.find((c) => /^INSERT INTO organizations/i.test(c.sql));
  expect(orgInsert.params).toEqual(['Asha Strength', 'asha-strength', '3']);
  const userInsert = calls.find((c) => /^INSERT INTO users/i.test(c.sql));
  expect(userInsert.params).toEqual([
    expect.any(String), 'Asha Rao', 'asha@example.com', 'hashed', 'trainer-1', 'org-1',
  ]);
  expect(userInsert.sql).toContain("'trainer'");
  const eventInsert = calls.find((c) => /^INSERT INTO subscription_events/i.test(c.sql));
  expect(JSON.parse(eventInsert.params[1])).toMatchObject({ days: 3, source: 'self_serve_registration' });
  const markApproved = calls.find((c) => /^UPDATE studio_registrations/i.test(c.sql));
  expect(markApproved.params[0]).toBe('reg-2');
  expect(markApproved.params[1]).toBe('org-1');
  expect(calls.some((c) => c.sql === 'COMMIT')).toBe(true);
  expect(shared.audit).toHaveBeenCalledWith(
    expect.anything(),
    'registration_auto_approved',
    'studio_registration',
    'reg-2',
    expect.objectContaining({ organization_id: 'org-1', auto_approved: true }),
  );
  expect(sendWelcome).toHaveBeenCalledWith({
    to: 'asha@example.com', name: 'Asha Rao', studioName: 'Asha Strength', trialDays: 3,
  });
});

it('keeps the application pending when auto-approval fails', async () => {
  settings.get.mockResolvedValue({ auto_approve_registrations: true });
  pool.query
    .mockResolvedValueOnce({ rows: [] }) // duplicate check
    .mockResolvedValueOnce({ rows: [] }) // existing user check
    .mockResolvedValueOnce({ rows: [registrationRow('reg-3')] });

  const client = {
    query: jest.fn(async () => ({ rows: [] })), // the application row is missing
    release: jest.fn(),
  };
  pool.connect.mockResolvedValue(client);

  const res = await request(app).post('/api/registrations').send(BODY);

  expect(res.status).toBe(201);
  expect(res.body.data.status).toBe('pending');
  expect(res.body.data.organization_id).toBeNull();
  expect(shared.logger.warn).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'reg-3' }),
    'registration_auto_approve_failed',
  );
  expect(client.release).toHaveBeenCalled();
  expect(sendWelcome).not.toHaveBeenCalled();
});
