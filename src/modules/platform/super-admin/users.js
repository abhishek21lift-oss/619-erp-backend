'use strict';
// The platform user directory — every account on the platform, in one place.
//
// The one module the console genuinely did not have. Users were reachable only
// through the studio that owns them: GET /organizations/:id returns its own
// users, and there are per-user actions (PATCH, DELETE, force-logout,
// reset-mfa, reset-password) that each take an id somebody must already know.
// There was no way to ask "which accounts exist", "who has not signed in since
// March", or "who holds platform access" without opening studios one at a time.
//
// ── Why this reads platform-wide explicitly ─────────────────────────────────
//
// runAsPlatform, not the ambient context, and that is a correctness
// requirement rather than a style choice.
//
// db/pool.js routes to the owner connection only when isPlatformWide() is
// true, and auth.js used to compute that as
// `role === 'super_admin' && orgId == null`. The frontend sent `x-org-id`
// from localStorage on every request, so an operator who once pinned the
// org-switcher made orgId non-null on every request thereafter — and a
// cross-tenant directory would quietly become a single-studio directory,
// showing a short list with no indication it had been filtered. Once
// DATABASE_URL points at app_tenant it would show nothing at all for most
// tables. The header and the switcher are gone (Trainer → Members, migration
// 208); the explicit runAsPlatform is what keeps that from mattering again.
//
// The same trap cost the platform grant lookup a lockout bug (see
// middleware/platformAuth.js). A directory that is meant to span tenants says
// so, and takes its scoping from an explicit parameter instead.

const router = require('express').Router();
const pool = require('../../../db/pool');
const { runAsPlatform } = require('../../../lib/tenant-context');
const { invalidatePlatformGrant } = require('../../../middleware/platformAuth');
const {
  EMAIL_RE, audit, bcrypt, crypto, invalidateUserCache, logger, sendPasswordReset, smtpConfigured,
} = require('./shared');

// Page size. Capped rather than unbounded: this table is every account on the
// platform, and an operator who fat-fingers a filter should get a slow page,
// not a slow platform.
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

function intParam(value, fallback, max) {
  const n = parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return max != null ? Math.min(n, max) : n;
}

// ── GET /users ───────────────────────────────────────────────────────────────
//
// The directory. Filters compose; every one of them is optional.
//
//   q          name or email, case-insensitive substring
//   role       exact role, or 'platform' for the operators
//   status     active | inactive | deleted
//   org        organization id — the ONLY way to scope to one studio here
//   limit/offset
//
// `deleted` is a status rather than a default exclusion. Soft-deleted accounts
// are exactly what somebody is looking for when they ask "what happened to this
// login", and hiding them by default with no way to ask is how an operator ends
// up querying the database by hand.
router.get('/users', async (req, res, next) => {
  try {
    const limit = intParam(req.query.limit, DEFAULT_LIMIT, MAX_LIMIT);
    const offset = intParam(req.query.offset, 0);
    const q = String(req.query.q || '').trim();
    const role = String(req.query.role || '').trim();
    const status = String(req.query.status || '').trim();
    const org = String(req.query.org || '').trim();

    // Filters are built as (fragment, bind) pairs. Every caller-supplied value
    // is a bind parameter — none of them is concatenated into SQL text, which
    // is the whole reason this is a builder rather than a template string.
    const where = [];
    const params = [];
    /** Push a value and return its placeholder, e.g. `$3`. */
    const bind = (value) => `$${params.push(value)}`;

    if (q) {
      const p = bind(`%${q}%`);
      where.push(`(u.name ILIKE ${p} OR u.email ILIKE ${p})`);
    }
    if (org) where.push(`u.organization_id = ${bind(org)}`);

    // Platform access is the live grant, not the role column: a super_admin
    // whose grant was revoked is not an operator.
    if (role === 'platform') where.push('EXISTS (SELECT 1 FROM platform_owners po WHERE po.user_id = u.id AND po.revoked_at IS NULL)');
    else if (role) where.push(`u.role = ${bind(role)}`);

    if (status === 'deleted') where.push('u.deleted_at IS NOT NULL');
    else if (status === 'inactive') where.push('u.deleted_at IS NULL AND u.is_active = false');
    else if (status === 'active') where.push('u.deleted_at IS NULL AND u.is_active = true');

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    // Two queries rather than a window function for the total: the count has no
    // LIMIT and would otherwise be recomputed per row.
    const [{ rows }, { rows: totals }] = await runAsPlatform(() => Promise.all([
      pool.query(
        `SELECT u.id, u.name, u.email, u.role, u.is_active, u.last_login,
                u.created_at, u.deleted_at, u.organization_id,
                o.name AS organization_name, o.status AS organization_status,
                -- Platform access is the grant, not the role. An account whose
                -- role says super_admin but which holds no live grant cannot
                -- reach the console (middleware/platformAuth.js), and the
                -- directory must show what is true rather than what the role
                -- column claims.
                (po.user_id IS NOT NULL) AS has_platform_grant,
                COALESCE(up.mfa_enabled, false) AS mfa_enabled,
                -- A deleted account has no live sessions, whatever rows the
                -- token table still holds.
                (CASE WHEN u.deleted_at IS NULL THEN (
                  SELECT count(*) FROM refresh_tokens rt
                   WHERE rt.user_id = u.id AND rt.revoked_at IS NULL
                     AND rt.expires_at > NOW()
                ) ELSE 0 END)::int AS active_sessions
           FROM users u
           LEFT JOIN organizations o ON o.id = u.organization_id
           LEFT JOIN user_profiles up ON up.user_id = u.id
           LEFT JOIN platform_owners po
                  ON po.user_id = u.id AND po.revoked_at IS NULL
           ${whereSql}
          ORDER BY u.created_at DESC
          -- Interpolated, not bound, and safe: both went through intParam(),
          -- which returns a finite non-negative integer or the fallback. They
          -- are the only two values in this file that are not bind parameters,
          -- and they are numbers by construction rather than by inspection.
          LIMIT ${limit} OFFSET ${offset}`,
        params
      ),
      pool.query(`SELECT count(*)::int AS total FROM users u ${whereSql}`, params),
    ]));

    res.json({ data: rows, total: totals[0]?.total ?? 0, limit, offset });
  } catch (err) { next(err); }
});

// ── GET /users/summary ───────────────────────────────────────────────────────
//
// The counts the directory's header shows, computed in one pass rather than by
// the client fetching every page and tallying.
//
// Declared BEFORE /users/:id would be, if one existed here — a literal segment
// after a :param route is unreachable. There is no /users/:id in this module
// today, but organizations.js already owns PATCH and DELETE on that path, and
// the next person to add a GET will add it there; this note is for whoever
// wonders why the order looks defensive.
router.get('/users/summary', async (req, res, next) => {
  try {
    const { rows } = await runAsPlatform(() => pool.query(`
      SELECT
        -- Every account, soft-deleted included: the same denominator the
        -- directory table's footer uses. Live = total - deleted.
        count(*)::int                                                                  AS total,
        count(*) FILTER (WHERE u.deleted_at IS NULL AND u.is_active)::int              AS active,
        count(*) FILTER (WHERE u.deleted_at IS NULL AND NOT u.is_active)::int          AS inactive,
        count(*) FILTER (WHERE u.deleted_at IS NOT NULL)::int                          AS deleted,
        count(*) FILTER (WHERE u.deleted_at IS NULL AND u.role = 'trainer')::int       AS owners,
        count(*) FILTER (WHERE u.deleted_at IS NULL AND u.role = 'member')::int        AS members,
        -- Platform operators are the live GRANT, not the role column.
        count(*) FILTER (WHERE u.deleted_at IS NULL AND po.user_id IS NOT NULL)::int   AS platform,
        -- "Never signed in" is a real operational category: an invitation that
        -- was accepted but never used looks identical to an active account in
        -- every other column.
        count(*) FILTER (WHERE u.deleted_at IS NULL AND u.last_login IS NULL)::int     AS never_signed_in,
        count(*) FILTER (WHERE u.deleted_at IS NULL AND u.last_login < NOW() - INTERVAL '90 days')::int AS dormant_90d
      FROM users u
      LEFT JOIN platform_owners po ON po.user_id = u.id AND po.revoked_at IS NULL`));
    res.json({ data: rows[0] });
  } catch (err) { next(err); }
});

// ── Operator accounts ────────────────────────────────────────────────────────
//
// A platform operator is TWO facts at once: users.role = 'super_admin' (the
// only role the platform door admits) and a live platform_owners grant (which
// sits on no tenant-writable path). Both routes below only ever touch accounts
// that already satisfy the first, so a studio login cannot be promoted into an
// operator by accident — it has to be a separate, org-less account.
//
// Why creating one is not "grant an existing user": organization_id is what
// makes a trainer's account theirs. Nulling it to mint an operator would take
// their studio, their clients and their history away in the same UPDATE. The
// operator team is its own set of accounts.

/** Mint a password-set link the recipient chooses their own password with. */
const PASSWORD_SETUP_EXPIRY_MINUTES = Math.min(
  Math.max(parseInt(process.env.PASSWORD_SETUP_EXPIRY_MINUTES, 10) || 120, 15), 1440
);

async function issuePasswordSetup(userId) {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const hashedToken = crypto.createHash('sha256').update(rawToken).digest('hex');
  await pool.query(
    `UPDATE users
        SET password_reset_token = $1,
            password_reset_expires = NOW() + ($2 || ' minutes')::interval
      WHERE id = $3`,
    [hashedToken, String(PASSWORD_SETUP_EXPIRY_MINUTES), userId]
  );
  return rawToken;
}

router.post('/users/operators', async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (name.length < 2 || name.length > 120) {
      return res.status(400).json({ error: { code: 'VALIDATION', message: 'A name between 2 and 120 characters is required' } });
    }
    if (email.length > 254 || !EMAIL_RE.test(email)) {
      return res.status(400).json({ error: { code: 'VALIDATION', message: 'A valid email address is required' } });
    }
    // Without SMTP the account could never set a password — reset-password and
    // reset-MFA both refuse platform accounts on purpose. Refuse before
    // creating a login nobody can ever use.
    if (!smtpConfigured()) {
      return res.status(503).json({
        error: {
          code: 'SMTP_NOT_CONFIGURED',
          message: 'Email is not configured on the server, so the setup link cannot be sent. Set SMTP_HOST, SMTP_USER and SMTP_PASS first.',
        },
      });
    }

    const id = crypto.randomUUID();
    // A hash of a value nobody holds: login is impossible until the setup link
    // replaces it. The operator never chooses a password for somebody else.
    const password = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 12);
    await pool.query(
      `WITH created AS (
         INSERT INTO users (id, name, email, password, role, is_active, organization_id)
         VALUES ($1, $2, $3, $4, 'super_admin', TRUE, NULL)
         RETURNING id
       )
       INSERT INTO platform_owners (user_id, granted_by, note)
       SELECT id, $5, 'Created in the operator console' FROM created`,
      [id, name, email, password, req.user?.id || null]
    );

    try {
      const rawToken = await issuePasswordSetup(id);
      await sendPasswordReset(email, rawToken);
    } catch (err) {
      // The account has no working password and no link, so it is not a usable
      // operator — remove it rather than leave a half-created login behind.
      await pool.query('DELETE FROM users WHERE id = $1', [id]).catch(() => {});
      logger.error({ err: err.message, userId: id }, 'operator setup email failed');
      return res.status(502).json({ error: { code: 'EMAIL_SEND_FAILED', message: `The setup email could not be sent: ${err.message}` } });
    }

    await audit(req, 'platform_operator_created', 'user', id, { email });
    res.status(201).json({
      data: { id, name, email, message: `Operator created. A password setup link was emailed to ${email}.` },
    });
  } catch (err) {
    if (err && err.code === '23505') {
      return res.status(409).json({ error: { code: 'EMAIL_TAKEN', message: 'An account with that email already exists' } });
    }
    next(err);
  }
});

// Grant (or restore) the cross-tenant grant. Only an org-less super_admin can
// hold it, which keeps the operator set separate from every studio's logins.
router.post('/users/:id/platform-access', async (req, res, next) => {
  try {
    const { rows } = await runAsPlatform(() => pool.query(
      'SELECT id, name, email, role, organization_id FROM users WHERE id = $1 AND deleted_at IS NULL',
      [req.params.id]
    ));
    const user = rows[0];
    if (!user) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'User not found' } });
    if (user.role !== 'super_admin' || user.organization_id) {
      return res.status(409).json({
        error: {
          code: 'NOT_A_PLATFORM_ACCOUNT',
          message: 'Platform access can only be granted to a separate operator account. Create one instead of promoting a studio login.',
        },
      });
    }

    const note = String(req.body?.note || '').trim().slice(0, 500) || null;
    await pool.query(
      `INSERT INTO platform_owners (user_id, granted_by, note)
       VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE
         SET revoked_at = NULL, granted_by = EXCLUDED.granted_by,
             granted_at = NOW(), note = EXCLUDED.note`,
      [user.id, req.user?.id || null, note]
    );
    invalidatePlatformGrant(user.id);
    await audit(req, 'platform_operator_granted', 'user', user.id, { email: user.email });
    res.json({ data: { id: user.id, message: 'Platform access granted' } });
  } catch (err) { next(err); }
});

// Revoke access AND end every session in one statement. A revoke that leaves a
// live JWT behind is a 15-minute grace period for a compromised account.
router.delete('/users/:id/platform-access', async (req, res, next) => {
  try {
    if (req.params.id === req.user?.id) {
      return res.status(409).json({
        error: { code: 'CANNOT_REVOKE_SELF', message: 'Another operator must revoke your access. Ask them to do it.' },
      });
    }

    const { rows } = await runAsPlatform(() => pool.query(
      `SELECT u.id, u.email, u.organization_id, (po.user_id IS NOT NULL) AS has_grant
         FROM users u
         LEFT JOIN platform_owners po
                ON po.user_id = u.id AND po.revoked_at IS NULL
        WHERE u.id = $1 AND u.deleted_at IS NULL`,
      [req.params.id]
    ));
    const user = rows[0];
    if (!user) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'User not found' } });
    if (!user.has_grant) {
      return res.status(409).json({ error: { code: 'NOT_AN_OPERATOR', message: 'That account does not have platform access' } });
    }

    await pool.query(
      `WITH revoked AS (
         UPDATE platform_owners SET revoked_at = NOW()
          WHERE user_id = $1 AND revoked_at IS NULL
          RETURNING user_id
       ), bumped AS (
         UPDATE users SET token_version = COALESCE(token_version, 0) + 1
          WHERE id IN (SELECT user_id FROM revoked)
          RETURNING id
       ), ended AS (
         UPDATE refresh_tokens SET revoked_at = NOW()
          WHERE user_id IN (SELECT id FROM bumped) AND revoked_at IS NULL
          RETURNING user_id
       )
       SELECT id FROM bumped`,
      [user.id]
    );
    invalidateUserCache(user.id);
    invalidatePlatformGrant(user.id);
    await audit(req, 'platform_operator_revoked', 'user', user.id,
      { email: user.email, organization_id: user.organization_id });
    res.json({ data: { id: user.id, message: 'Platform access revoked and all sessions ended' } });
  } catch (err) { next(err); }
});

module.exports = router;
