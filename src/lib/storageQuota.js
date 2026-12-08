// src/lib/storageQuota.js
//
// Per-studio object-storage allowance: what a studio may store, what it has
// stored, and whether the next write fits.
//
// ── NULL is unlimited, 0 is zero ─────────────────────────────────────────────
//
// The same distinction aiQuota.js documents: a NULL limit means nobody has set
// one, and 0 means "this studio may not store another byte". Any truthiness
// test here collapses those two into each other, which reads as either an
// accidental lockout or an accidental bypass.
//
// ── Fail open, unlike the command gate ───────────────────────────────────────
//
// If the limit lookup fails, the upload is allowed and a warning is logged.
// Refusing writes because a metrics table is unreachable would turn a storage
// outage into an upload outage. The command gate fails closed because running
// a destructive command wrongly cannot be undone; writing a consent PDF can.
'use strict';

const logger = require('./logger');
const { HttpError } = require('../middleware/errorHandler');

const MB = 1024 * 1024;

/** A refusal a route can render, rather than a 500. */
class StorageQuotaError extends HttpError {
  constructor(limitMb, usedBytes) {
    super(
      413,
      'STORAGE_LIMIT_REACHED',
      `This studio has reached its ${limitMb} MB storage allowance. Delete files or raise the limit to upload more.`,
      { limit_mb: limitMb, used_bytes: usedBytes }
    );
    this.limitMb = limitMb;
    this.usedBytes = usedBytes;
  }
}

/** Most specific wins. Pure so the two callers cannot disagree. */
function resolveLimit(orgLimitMb, planLimitMb) {
  if (orgLimitMb !== null && orgLimitMb !== undefined) {
    return { limitMb: Number(orgLimitMb), source: 'studio' };
  }
  if (planLimitMb !== null && planLimitMb !== undefined) {
    return { limitMb: Number(planLimitMb), source: 'plan' };
  }
  return { limitMb: null, source: 'unlimited' };
}

function db(client) {
  return client || require('../db/pool');
}

/** The studio's allowance and where it came from. */
async function limitFor(orgId, client) {
  const { rows } = await db(client).query(
    `SELECT o.storage_limit_mb AS org_limit_mb, p.storage_limit_mb AS plan_limit_mb
       FROM organizations o
       LEFT JOIN subscription_plans p ON p.code = o.plan_code
      WHERE o.id = $1`,
    [orgId]
  );
  if (!rows[0]) return { limitMb: null, source: 'unlimited' };
  return resolveLimit(rows[0].org_limit_mb, rows[0].plan_limit_mb);
}

/**
 * Live bytes. `excludeKey` removes the object being replaced, so overwriting a
 * file is measured as a delta rather than as a second copy.
 */
async function usedBytes(orgId, opts = {}, client) {
  const { rows } = await db(client).query(
    `SELECT COALESCE(SUM(bytes), 0)::bigint AS bytes
       FROM storage_objects
      WHERE organization_id = $1
        AND deleted_at IS NULL
        AND ($2::text IS NULL OR key <> $2)`,
    [orgId, opts.excludeKey || null]
  );
  return Number(rows[0]?.bytes || 0);
}

async function statusFor(orgId, client) {
  const { limitMb, source } = await limitFor(orgId, client);
  const used = await usedBytes(orgId, {}, client);
  const limitBytes = limitMb === null ? null : limitMb * MB;
  return {
    limit_mb: limitMb,
    limit_bytes: limitBytes,
    used_bytes: used,
    remaining_bytes: limitBytes === null ? null : Math.max(0, limitBytes - used),
    at_limit: limitBytes !== null && used >= limitBytes,
    source,
  };
}

/**
 * Called by fileStorage before a write. Resolves when the write fits, throws
 * StorageQuotaError when it does not, and fails open on any other error.
 *
 * shortcut: check-then-write is not atomic; two simultaneous uploads can both
 * pass the last free bytes. Upgrade to an advisory lock if a studio is ever
 * seen abusing it.
 */
async function assertCanWrite({ organizationId, key, bytes, client }) {
  if (!organizationId) return;
  let limitMb;
  let used;
  try {
    ({ limitMb } = await limitFor(organizationId, client));
    if (limitMb === null) return;
    used = await usedBytes(organizationId, { excludeKey: key }, client);
  } catch (err) {
    logger.warn({ err: err.message, organizationId }, 'storage quota check failed — allowing write');
    return;
  }
  if (used + Math.max(0, Number(bytes) || 0) > limitMb * MB) {
    throw new StorageQuotaError(limitMb, used);
  }
}

module.exports = {
  MB, StorageQuotaError, resolveLimit, limitFor, usedBytes, statusFor, assertCanWrite,
};
