// GET /api/auth/me must not treat "never signed in" as "session expired".
//
// The web app answers any 401 with a refresh attempt, and a failed refresh
// fires its session-expired handler. For a visitor with no cookies at all
// that whole path is noise on every landing-page load — so /me answers 200
// with no user. A refresh cookie still present is the one case that needs the
// 401: that is what makes the app refresh an expired access token and retry.

process.env.JWT_SECRET = 'test-secret-at-least-32-characters-long!!';

jest.mock('otplib', () => ({
  verifySync: jest.fn(() => false),
  authenticator: { verify: jest.fn(() => false), generateSecret: jest.fn(() => 'S') },
}));

jest.mock('../db/pool', () => ({ query: jest.fn(), connect: jest.fn() }));

const request = require('supertest');
const express = require('express');
const cookieParser = require('cookie-parser');
const jwt = require('jsonwebtoken');
const pool = require('../db/pool');
const { invalidateUserCache } = require('../middleware/auth');

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use('/api/auth', require('../routes/auth'));

beforeEach(() => { pool.query.mockReset(); invalidateUserCache(); });

describe('GET /api/auth/me', () => {
  it('answers 200 with no user when the caller has neither cookie', async () => {
    const res = await request(app).get('/api/auth/me');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ user: null });
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('answers 401 when only the refresh cookie is left, so the app can refresh', async () => {
    const res = await request(app).get('/api/auth/me').set('Cookie', 'refresh_token=stale');

    expect(res.status).toBe(401);
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('resolves a Bearer impersonation session with no portal cookies at all', async () => {
    // The Command Center operator holds only platform cookies. Entering a
    // studio hands this tab a Bearer impersonation token, but the cookie gate
    // above must not mistake "no trainer cookie" for "visitor" — doing so
    // answered {user:null} and sent the operator to the trainer's login screen.
    const user = {
      id: 'usr-trainer', name: 'Coach', email: 'coach@x.com', role: 'trainer',
      trainer_id: null, member_id: null, pt_client_id: null,
      organization_id: 'org-a', organization_name: 'A Studio', organization_logo_url: null,
      is_founder: false, founder_number: null,
      organization_status: 'active', subscription_status: 'active', plan_code: 'solo',
      trial_ends_at: null, current_period_end: null, is_active: true,
      token_version: 3, avatar_url: null,
    };
    pool.query
      .mockResolvedValueOnce({ rows: [user] })
      .mockResolvedValueOnce({ rows: [{
        id: 'sid-1', mode: 'read_only', ended_at: null, revoked_at: null,
        expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      }] });
    const token = jwt.sign(
      {
        id: user.id, token_version: user.token_version, aud: 'tenant',
        imp: { by: 'operator-1', byName: 'Operator', ro: true, org: 'org-a', sid: 'sid-1' },
      },
      process.env.JWT_SECRET,
      { expiresIn: '30m' },
    );

    const res = await request(app)
      .get('/api/auth/me')
      .set('X-Portal', 'trainer')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ id: user.id, role: 'trainer', organization_id: 'org-a' });
  });
});
