'use strict';
// Server-side verification for the WebAuthn step-up action token.
//
// ── The gap this closes ────────────────────────────────────────────────────
//
// POST /api/auth/webauthn/action/verify does the hard part correctly: it
// verifies the assertion, consumes the challenge, updates the counter and only
// then signs a five-minute JWT with purpose=webauthn_action. But no server
// code consumed that token, so a sensitive action could not actually require
// re-authentication — it could only be told the token existed.
//
// ── Where it must not be used ──────────────────────────────────────────────
//
// This verifier is for a confirmed, sensitive action. It is NOT a login: the
// action token carries no token_version and cannot revoke a session, which is
// exactly why auth.js refuses any token with a `purpose`. A caller must still
// be authenticated as the same user before calling this.
//
// ── Lifetime ───────────────────────────────────────────────────────────────
//
// The mint site issues exactly five minutes. Verification enforces that bound
// rather than trusting `exp`, so a future mint site cannot quietly extend a
// step-up to an hour and have every caller accept it.

const jwt = require('jsonwebtoken');

class StepUpError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = 'StepUpError';
    this.code = code;
    this.status = status;
  }
}

const TOKEN_PURPOSE = 'webauthn_action';
const MAX_LIFETIME_SECONDS = 300;

function invalid() {
  // One message for bad signature, wrong purpose, wrong user, expiry and
  // over-long lifetime: the caller learns only that re-authentication is
  // needed, not which check failed.
  return new StepUpError('STEP_UP_INVALID', 401, 'Re-authentication is invalid or expired');
}

/**
 * Verify an action token for one authenticated user.
 *
 * @param {string} token
 * @param {{ userId: string }} options
 * @returns {{ userId: string, issuedAt: Date, expiresAt: Date }}
 */
function verifyActionToken(token, { userId } = {}) {
  if (!token || typeof token !== 'string') {
    throw new StepUpError('STEP_UP_REQUIRED', 401, 'Re-authentication required');
  }

  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
  } catch {
    throw invalid();
  }

  if (decoded?.purpose !== TOKEN_PURPOSE || !decoded.id || !userId) throw invalid();
  if (decoded.id !== userId) throw invalid();

  if (!Number.isInteger(decoded.iat) || !Number.isInteger(decoded.exp)) throw invalid();
  if (decoded.exp - decoded.iat > MAX_LIFETIME_SECONDS) throw invalid();

  return {
    userId: decoded.id,
    issuedAt: new Date(decoded.iat * 1000),
    expiresAt: new Date(decoded.exp * 1000),
  };
}

/**
 * Express guard for an action that must be confirmed by a fresh passkey
 * assertion. Mount it AFTER auth, so `req.user.id` is the identity the token
 * must belong to.
 */
function requireStepUp({ header = 'x-action-token' } = {}) {
  return function stepUpGuard(req, res, next) {
    const token = req.headers?.[header.toLowerCase()] || req.body?.action_token;
    try {
      req.stepUp = verifyActionToken(token, { userId: req.user?.id });
      return next();
    } catch (err) {
      if (err instanceof StepUpError) {
        return res.status(err.status).json({ error: { code: err.code, message: err.message } });
      }
      return next(err);
    }
  };
}

module.exports = { StepUpError, verifyActionToken, requireStepUp, TOKEN_PURPOSE };
