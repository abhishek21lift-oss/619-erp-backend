// The operator team: creating a separate platform account, granting/revoking
// the cross-tenant grant, and ending a platform session. These are the only
// writes to platform_owners outside migration 161, so each rule is pinned.
jest.setTimeout(15000);
jest.mock('../db/pool', () => ({ query: jest.fn() }));
jest.mock('../lib/fileStorage', () => ({ saveFile: jest.fn() }));
jest.mock('../lib/tenant-context', () => ({ runAsPlatform: (fn) => fn() }));
jest.mock('../middleware/platformAuth', () => ({
  invalidatePlatformGrant: jest.fn(),
  requirePlatformOwner: (_req, _res, next) => next(),
}));
jest.mock('../lib/email', () => ({
  isConfigured: jest.fn(() => true),
  sendPasswordReset: jest.fn(async () => {}),
  sendAdminInvitation: jest.fn(),
  describeError: (e) => String(e),
}));
jest.mock('../middleware/auth', () => ({
  auth: (req, _res, next) => { req.user = { id: 'op-1', name: 'Owner', role: 'super_admin' }; next(); },
  requireTrainer: (...a) => jest.requireActual('../middleware/rbac').requireTrainer(...a),
  invalidateUserCache: jest.fn(),
}));

const request = require('supertest');
const express = require('express');
const pool = require('../db/pool');
const email = require('../lib/email');
const { invalidatePlatformGrant } = require('../middleware/platformAuth');
const { invalidateUserCache } = require('../middleware/auth');

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { req.user = { id: 'op-1', name: 'Owner', role: 'super_admin' }; next(); });
  a.use('/api/super-admin', require('../modules/platform/super-admin.routes'));
  a.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  return a;
}

const call = (re) => pool.query.mock.calls.find(([sql]) => re.test(sql));
const PLATFORM = { id: 'op-2', name: 'Ops Two', email: 'two@example.com', role: 'super_admin', organization_id: null };

beforeEach(() => {
  pool.query.mockReset();
  email.isConfigured.mockReturnValue(true);
  email.sendPasswordReset.mockReset();
  email.sendPasswordReset.mockResolvedValue();
  invalidatePlatformGrant.mockClear();
  invalidateUserCache.mockClear();
});

describe('create operator', () => {
  it('rejects a malformed email before touching the database', async () => {
    const res = await request(app()).post('/api/super-admin/users/operators')
      .send({ name: 'Ops Two', email: 'not-an-email' });
    expect(res.status).toBe(400);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('refuses to create an account nobody could set a password for', async () => {
    email.isConfigured.mockReturnValue(false);
    const res = await request(app()).post('/api/super-admin/users/operators')
      .send({ name: 'Ops Two', email: 'two@example.com' });
    expect(res.status).toBe(503);
    expect(call(/INSERT INTO users/)).toBeUndefined();
  });

  it('creates an org-less super_admin and its grant together, then emails the link', async () => {
    pool.query.mockResolvedValue({ rows: [] });

    const res = await request(app()).post('/api/super-admin/users/operators')
      .send({ name: ' Ops Two ', email: 'TWO@Example.com' });

    expect(res.status).toBe(201);
    expect(res.body.data.email).toBe('two@example.com');

    const insert = call(/INSERT INTO users/);
    expect(insert[0]).toMatch(/'super_admin'/);
    expect(insert[0]).toMatch(/NULL/); // organization_id — operators belong to no studio
    expect(insert[0]).toMatch(/INSERT INTO platform_owners/);
    expect(insert[1]).toEqual([
      expect.any(String), 'Ops Two', 'two@example.com', expect.any(String), 'op-1',
    ]);
    // The password is a random hash, never a value the creator chose or knows.
    expect(insert[1][3]).toMatch(/^\$2[aby]\$/);

    expect(call(/password_reset_token/)).toBeDefined();
    expect(email.sendPasswordReset).toHaveBeenCalledWith('two@example.com', expect.any(String));
  });

  it('removes the half-created account when the setup email fails', async () => {
    email.sendPasswordReset.mockRejectedValue(new Error('smtp refused'));
    pool.query.mockResolvedValue({ rows: [] });

    const res = await request(app()).post('/api/super-admin/users/operators')
      .send({ name: 'Ops Two', email: 'two@example.com' });

    expect(res.status).toBe(502);
    expect(call(/DELETE FROM users WHERE id/)).toBeDefined();
  });

  it('409s an email that already has an account', async () => {
    pool.query.mockRejectedValue(Object.assign(new Error('duplicate'), { code: '23505' }));
    const res = await request(app()).post('/api/super-admin/users/operators')
      .send({ name: 'Ops Two', email: 'two@example.com' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
  });
});

describe('grant platform access', () => {
  it('refuses to promote a studio login', async () => {
    pool.query.mockResolvedValueOnce({
      rows: [{ id: 'u9', email: 'a@studio.com', role: 'trainer', organization_id: 'org-1' }],
    });
    const res = await request(app()).post('/api/super-admin/users/u9/platform-access');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('NOT_A_PLATFORM_ACCOUNT');
    expect(call(/INSERT INTO platform_owners/)).toBeUndefined();
  });

  it('restores the grant for an org-less super_admin and drops the cache', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ ...PLATFORM, role: 'super_admin' }] })
      .mockResolvedValue({ rows: [] });

    const res = await request(app()).post('/api/super-admin/users/op-2/platform-access')
      .send({ note: 'Second operator' });

    expect(res.status).toBe(200);
    const upsert = call(/INSERT INTO platform_owners/);
    expect(upsert[0]).toMatch(/ON CONFLICT \(user_id\) DO UPDATE/);
    expect(upsert[0]).toMatch(/revoked_at = NULL/);
    expect(upsert[1]).toEqual(['op-2', 'op-1', 'Second operator']);
    expect(invalidatePlatformGrant).toHaveBeenCalledWith('op-2');
    expect(JSON.stringify(call(/INSERT INTO activity_log/)[1])).toContain('platform_operator_granted');
  });
});

describe('revoke platform access', () => {
  it('refuses self-revocation — another operator has to do it', async () => {
    const res = await request(app()).delete('/api/super-admin/users/op-1/platform-access');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CANNOT_REVOKE_SELF');
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('409s an account that has no live grant', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ ...PLATFORM, has_grant: false }] });
    const res = await request(app()).delete('/api/super-admin/users/op-2/platform-access');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('NOT_AN_OPERATOR');
  });

  it('revokes the grant and ends every session in one statement', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [{ ...PLATFORM, has_grant: true }] })
      .mockResolvedValueOnce({ rows: [{ id: 'op-2' }] })
      .mockResolvedValue({ rows: [] });

    const res = await request(app()).delete('/api/super-admin/users/op-2/platform-access');

    expect(res.status).toBe(200);
    const sql = call(/WITH revoked AS/)[0];
    expect(sql).toMatch(/UPDATE platform_owners SET revoked_at = NOW\(\)/);
    expect(sql).toMatch(/token_version = COALESCE\(token_version, 0\) \+ 1/);
    expect(sql).toMatch(/UPDATE refresh_tokens SET revoked_at = NOW\(\)/);
    expect(invalidatePlatformGrant).toHaveBeenCalledWith('op-2');
    expect(invalidateUserCache).toHaveBeenCalledWith('op-2');
    expect(JSON.stringify(call(/INSERT INTO activity_log/)[1])).toContain('platform_operator_revoked');
  });
});
