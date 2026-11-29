'use strict';
// The passkey step-up token is minted by POST /api/auth/webauthn/action/verify
// and, until now, nothing on the server consumed it. Minting is not proof:
// these tests pin the verification contract before any sensitive write may
// rely on it.
//
// The token must be:
//   * signed with the session secret, HS256 only
//   * purpose = webauthn_action (a session token cannot step up)
//   * issued to the authenticated user making the request
//   * short-lived: no more than five minutes from iat to exp
//   * unexpired, and unmodified

const jwt = require('jsonwebtoken');

process.env.JWT_SECRET = 'step-up-test-secret';

const {
  verifyActionToken,
  requireStepUp,
  StepUpError,
} = require('../middleware/requireStepUp');

const NOW = Math.floor(Date.now() / 1000);

const sign = (claims, options = {}) => jwt.sign(claims, process.env.JWT_SECRET, {
  expiresIn: '5m',
  ...options,
});

describe('verifyActionToken', () => {
  test('accepts a fresh, correctly-scoped token for the same user', () => {
    const token = sign({ id: 'user-1', purpose: 'webauthn_action' });

    const out = verifyActionToken(token, { userId: 'user-1' });

    expect(out.userId).toBe('user-1');
    expect(out.expiresAt).toBeInstanceOf(Date);
    expect(out.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  test('refuses a missing token', () => {
    expect(() => verifyActionToken(null, { userId: 'user-1' })).toThrow(StepUpError);
    try {
      verifyActionToken(null, { userId: 'user-1' });
    } catch (err) {
      expect(err.code).toBe('STEP_UP_REQUIRED');
      expect(err.status).toBe(401);
    }
  });

  test('refuses a normal session token', () => {
    const session = sign({ id: 'user-1', token_version: 0 });

    expect(() => verifyActionToken(session, { userId: 'user-1' })).toThrow(/re-authentication/i);
  });

  test('refuses a token minted for another purpose', () => {
    const other = sign({ id: 'user-1', purpose: 'password_reset' });

    expect(() => verifyActionToken(other, { userId: 'user-1' })).toThrow(StepUpError);
  });

  test('refuses a token issued to another user', () => {
    const token = sign({ id: 'user-2', purpose: 'webauthn_action' });

    expect(() => verifyActionToken(token, { userId: 'user-1' })).toThrow(StepUpError);
  });

  test('refuses an expired token', () => {
    const token = jwt.sign(
      { id: 'user-1', purpose: 'webauthn_action', iat: NOW - 600, exp: NOW - 300 },
      process.env.JWT_SECRET
    );

    expect(() => verifyActionToken(token, { userId: 'user-1' })).toThrow(StepUpError);
  });

  test('refuses a token whose lifetime is longer than five minutes', () => {
    const token = jwt.sign(
      { id: 'user-1', purpose: 'webauthn_action', iat: NOW, exp: NOW + 3600 },
      process.env.JWT_SECRET
    );

    expect(() => verifyActionToken(token, { userId: 'user-1' })).toThrow(StepUpError);
  });

  test('refuses a tampered token', () => {
    const token = sign({ id: 'user-1', purpose: 'webauthn_action' });
    const tampered = `${token.slice(0, -2)}xx`;

    expect(() => verifyActionToken(tampered, { userId: 'user-1' })).toThrow(StepUpError);
  });

  test('refuses a token signed with another secret', () => {
    const token = jwt.sign(
      { id: 'user-1', purpose: 'webauthn_action' },
      'not-the-session-secret',
      { expiresIn: '5m' }
    );

    expect(() => verifyActionToken(token, { userId: 'user-1' })).toThrow(StepUpError);
  });
});

describe('requireStepUp middleware', () => {
  const res = () => {
    const out = { statusCode: 200, body: null };
    out.status = (code) => { out.statusCode = code; return out; };
    out.json = (body) => { out.body = body; return out; };
    return out;
  };

  test('accepts the action token from the header and records the verification', () => {
    const token = sign({ id: 'user-1', purpose: 'webauthn_action' });
    const req = { user: { id: 'user-1' }, headers: { 'x-action-token': token } };
    const next = jest.fn();

    requireStepUp()(req, res(), next);

    expect(next).toHaveBeenCalledWith();
    expect(req.stepUp.userId).toBe('user-1');
  });

  test('answers 401 and does not call next without a token', () => {
    const req = { user: { id: 'user-1' }, headers: {} };
    const response = res();
    const next = jest.fn();

    requireStepUp()(req, response, next);

    expect(next).not.toHaveBeenCalled();
    expect(response.statusCode).toBe(401);
    expect(response.body.error.code).toBe('STEP_UP_REQUIRED');
  });

  test('a session token cannot satisfy a step-up', () => {
    const session = sign({ id: 'user-1', token_version: 0 });
    const req = { user: { id: 'user-1' }, headers: { 'x-action-token': session } };
    const response = res();
    const next = jest.fn();

    requireStepUp()(req, response, next);

    expect(next).not.toHaveBeenCalled();
    expect(response.statusCode).toBe(401);
  });
});
