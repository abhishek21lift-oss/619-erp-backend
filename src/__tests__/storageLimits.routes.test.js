// Storage entitlements over the platform API: the by-studio allowance fields,
// the studio override, and the plan default. NULL (unlimited) and 0 (zero) are
// different answers and each is asserted.
'use strict';

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://u:p@127.0.0.1:1/none';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-at-least-32-characters-long!!';

jest.mock('../db/pool', () => ({ query: jest.fn() }));
jest.mock('../lib/fileStorage', () => ({ saveFile: jest.fn() }));
jest.mock('../middleware/auth', () => ({
  auth: (req, _res, next) => { req.user = { id: 'op-1', name: 'Owner', role: 'super_admin' }; next(); },
  requireTrainer: (...a) => jest.requireActual('../middleware/rbac').requireTrainer(...a),
  invalidateUserCache: jest.fn(),
}));

const request = require('supertest');
const express = require('express');
const pool = require('../db/pool');
const platformRoutes = require('../modules/platform/super-admin.routes');

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { req.user = { id: 'op-1', name: 'Owner', role: 'super_admin' }; next(); });
  a.use('/api/super-admin', platformRoutes);
  a.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  return a;
}

const calls = () => pool.query.mock.calls.map(([sql, params]) => ({ sql: String(sql).replace(/\s+/g, ' ').trim(), params }));
const call = (re) => calls().find((c) => re.test(c.sql));

beforeEach(() => {
  pool.query.mockReset();
  pool.query.mockResolvedValue({ rows: [] });
});

describe('GET /storage/by-studio allowances', () => {
  it('resolves studio override, plan fallback and unlimited, and marks at_limit', async () => {
    pool.query.mockImplementation((sql) => {
      if (/storage_accounting_meta/.test(sql)) return Promise.resolve({ rows: [{ measuring_since: null }] });
      if (/FROM storage_objects s/.test(sql)) {
        return Promise.resolve({
          rows: [
            { organization_id: 'org-1', organization_name: 'Override', plan_code: 'starter', org_limit_mb: 100, plan_limit_mb: 50, bytes: '1048576', objects: 1, deleted_bytes: '0', categories: 1, last_upload_at: null },
            { organization_id: 'org-2', organization_name: 'Plan', plan_code: 'growth', org_limit_mb: null, plan_limit_mb: 100, bytes: String(100 * 1024 * 1024), objects: 4, deleted_bytes: '0', categories: 2, last_upload_at: null },
            { organization_id: 'org-3', organization_name: 'Free', plan_code: null, org_limit_mb: null, plan_limit_mb: null, bytes: '5', objects: 1, deleted_bytes: '0', categories: 1, last_upload_at: null },
          ],
        });
      }
      return Promise.resolve({ rows: [] });
    });

    const res = await request(app()).get('/api/super-admin/storage/by-studio');

    expect(res.status).toBe(200);
    expect(res.body.data[0]).toMatchObject({ limit_mb: 100, limit_source: 'studio', at_limit: false });
    expect(res.body.data[1]).toMatchObject({ limit_mb: 100, limit_source: 'plan', at_limit: true });
    expect(res.body.data[2]).toMatchObject({ limit_mb: null, limit_source: 'unlimited', at_limit: false });
  });
});

describe('PATCH /organizations/:id storage_limit_mb', () => {
  it('saves a zero override and audits it', async () => {
    pool.query.mockImplementation((sql) => {
      if (/UPDATE organizations SET/.test(sql)) return Promise.resolve({ rows: [{ id: 'org-1', storage_limit_mb: 0 }] });
      return Promise.resolve({ rows: [] });
    });

    const res = await request(app())
      .patch('/api/super-admin/organizations/org-1')
      .send({ storage_limit_mb: 0 });

    expect(res.status).toBe(200);
    expect(res.body.data.storage_limit_mb).toBe(0);
    expect(call(/UPDATE organizations SET/).params).toContain(0);
    expect(call(/INSERT INTO activity_log/)).toBeDefined();
  });

  it('accepts null as unlimited', async () => {
    pool.query.mockImplementation((sql) => {
      if (/UPDATE organizations SET/.test(sql)) return Promise.resolve({ rows: [{ id: 'org-1', storage_limit_mb: null }] });
      return Promise.resolve({ rows: [] });
    });

    const res = await request(app())
      .patch('/api/super-admin/organizations/org-1')
      .send({ storage_limit_mb: null });

    expect(res.status).toBe(200);
    expect(call(/UPDATE organizations SET/).params).toContain(null);
  });

  it('rejects a negative limit before updating', async () => {
    const res = await request(app())
      .patch('/api/super-admin/organizations/org-1')
      .send({ storage_limit_mb: -1 });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION');
    expect(call(/UPDATE organizations SET/)).toBeUndefined();
  });

  it('rejects a fractional limit', async () => {
    const res = await request(app())
      .patch('/api/super-admin/organizations/org-1')
      .send({ storage_limit_mb: 1.5 });

    expect(res.status).toBe(400);
  });
});

describe('PATCH /plans/:code storage_limit_mb', () => {
  it('saves a plan default and audits the change', async () => {
    pool.query.mockImplementation((sql) => {
      if (/SELECT \* FROM subscription_plans WHERE code/.test(sql)) {
        return Promise.resolve({ rows: [{ code: 'starter', storage_limit_mb: null }] });
      }
      if (/UPDATE subscription_plans SET storage_limit_mb/.test(sql)) {
        return Promise.resolve({ rows: [{ code: 'starter', storage_limit_mb: 200 }] });
      }
      return Promise.resolve({ rows: [] });
    });

    const res = await request(app())
      .patch('/api/super-admin/plans/starter')
      .send({ storage_limit_mb: 200 });

    expect(res.status).toBe(200);
    expect(res.body.data.storage_limit_mb).toBe(200);
    expect(call(/INSERT INTO activity_log/)).toBeDefined();
  });

  it('404s an unknown plan', async () => {
    const res = await request(app())
      .patch('/api/super-admin/plans/nope')
      .send({ storage_limit_mb: 200 });

    expect(res.status).toBe(404);
    expect(call(/UPDATE subscription_plans SET storage_limit_mb/)).toBeUndefined();
  });
});
