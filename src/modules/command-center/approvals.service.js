'use strict';
// Two-person approval for destructive Command Center commands.
//
// The service stores REQUESTS, not executions. An approval that is granted
// still does nothing on its own: the requester re-sends the command with the
// approval id, and `commands.service` claims the row atomically before it
// touches production. That keeps the actor who reads the live conditions the
// same actor who presses the button, and it means an approval can never
// execute against a platform that changed after it was granted.
//
// Every query runs on the platform owner connection. The table has RLS forced
// with no tenant policy; a query that slipped onto app_tenant would see zero
// rows and read as "not found" rather than leaking another studio's request.

const pool = require('../../db/pool');
const { runAsPlatform } = require('../../lib/tenant-context');
const logger = require('../../lib/logger');

const TTL_MS = 15 * 60 * 1000;

function fail(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

const q = (sql, params) => runAsPlatform(() => pool.query(sql, params));

/** The fields a client may see. Internal columns stay in the row. */
function publicApproval(row) {
  if (!row) return null;
  return {
    id: row.id,
    command: row.command,
    queue: row.queue,
    requested_by: row.requested_by,
    requested_by_name: row.requested_by_name,
    requested_at: row.requested_at,
    status: row.status,
    decided_by: row.decided_by,
    decided_by_name: row.decided_by_name,
    decided_at: row.decided_at,
    decision_note: row.decision_note,
    expires_at: row.expires_at,
    consumed_at: row.consumed_at,
    result: row.result,
  };
}

/**
 * How many operators can provide a second pair of eyes.
 *
 * A real COUNT always returns one row with `n`. A test double or an older
 * database that does not model this query reads as zero other operators,
 * which preserves the pre-approval behaviour in tests. A READ ERROR is
 * different and fails closed: the command is held for approval rather than
 * running un-reviewed because the count could not be taken.
 */
async function mode() {
  try {
    const { rows } = await q(
      `SELECT count(*)::int AS n
         FROM platform_owners o
         JOIN users u ON u.id = o.user_id
        WHERE o.revoked_at IS NULL
          AND u.deleted_at IS NULL
          AND u.is_active = TRUE`,
    );
    const raw = rows[0]?.n;
    const operators = Number.isInteger(raw) ? raw : 0;
    return { required: operators >= 2, operators, ttl_ms: TTL_MS };
  } catch (err) {
    logger.error({ err: err.message }, 'command approval operator count failed - requiring approval');
    return { required: true, operators: 0, ttl_ms: TTL_MS, error: true };
  }
}

async function expireStale(where = '', params = []) {
  await q(
    `UPDATE platform_command_approvals
        SET status = 'expired'
      WHERE status = 'pending' AND expires_at <= now() ${where}`,
    params,
  );
}

/**
 * Open a request, or return the one this operator already has open for the
 * same command and queue. The partial unique index makes the duplicate path a
 * real race rather than a check-then-insert.
 */
async function request({ command, queue = null, req }) {
  const userId = req?.user?.id;
  if (!userId) throw fail(400, 'APPROVAL_NO_ACTOR', 'An approval needs an identified operator');

  const queueValue = queue ?? null;
  await expireStale(
    'AND requested_by = $1 AND command = $2 AND COALESCE(queue, \'\') = COALESCE($3, \'\')',
    [userId, command, queueValue],
  );

  const existing = await q(
    `SELECT * FROM platform_command_approvals
      WHERE requested_by = $1 AND command = $2
        AND queue IS NOT DISTINCT FROM $3
        AND status = 'pending' AND expires_at > now()
      LIMIT 1`,
    [userId, command, queueValue],
  );
  if (existing.rows[0]) return existing.rows[0];

  const expiresAt = new Date(Date.now() + TTL_MS);
  try {
    const { rows } = await q(
      `INSERT INTO platform_command_approvals
         (command, queue, requested_by, requested_by_name, expires_at)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [command, queueValue, userId, req?.user?.name ?? null, expiresAt],
    );
    return rows[0];
  } catch (err) {
    // Another press landed between the SELECT and the INSERT. Return its row.
    if (err.code === '23505') {
      const raced = await q(
        `SELECT * FROM platform_command_approvals
          WHERE requested_by = $1 AND command = $2
            AND queue IS NOT DISTINCT FROM $3
            AND status = 'pending' AND expires_at > now()
          LIMIT 1`,
        [userId, command, queueValue],
      );
      if (raced.rows[0]) return raced.rows[0];
    }
    throw err;
  }
}

/** The approval queue plus the caller's own recent requests. */
async function list({ userId, limit = 30 } = {}) {
  const capped = Math.min(Math.max(Number(limit) || 30, 1), 100);
  await expireStale();
  const [pending, mine] = await Promise.all([
    q(
      `SELECT * FROM platform_command_approvals
        WHERE status = 'pending' AND expires_at > now()
        ORDER BY requested_at ASC
        LIMIT $1`,
      [capped],
    ),
    q(
      `SELECT * FROM platform_command_approvals
        WHERE requested_by = $1
        ORDER BY requested_at DESC
        LIMIT $2`,
      [userId, capped],
    ),
  ]);
  return { pending: pending.rows.map(publicApproval), mine: mine.rows.map(publicApproval) };
}

/**
 * Read the row and classify why a decision is or is not possible. Any decision
 * path uses this so the caller always gets the specific reason.
 */
async function requireDecidable(id, userId) {
  const { rows } = await q('SELECT * FROM platform_command_approvals WHERE id = $1', [id]);
  const row = rows[0];
  if (!row) throw fail(404, 'APPROVAL_NOT_FOUND', 'Approval not found');
  if (row.requested_by === userId) {
    throw fail(403, 'APPROVAL_SELF', 'The operator who requested this cannot approve it');
  }
  if (row.status !== 'pending') {
    throw fail(409, 'APPROVAL_NOT_PENDING', `Approval is already ${row.status}`);
  }
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    await q("UPDATE platform_command_approvals SET status = 'expired' WHERE id = $1 AND status = 'pending'", [id]);
    throw fail(409, 'APPROVAL_EXPIRED', 'Approval has expired; request it again');
  }
  return row;
}

async function decide(id, req, note, status) {
  const userId = req?.user?.id;
  if (!userId) throw fail(400, 'APPROVAL_NO_ACTOR', 'An approval needs an identified operator');
  await requireDecidable(id, userId);

  const { rows } = await q(
    `UPDATE platform_command_approvals
        SET status = $3, decided_by = $2, decided_by_name = $4,
            decided_at = now(), decision_note = $5
      WHERE id = $1 AND status = 'pending' AND expires_at > now()
        AND requested_by <> $2
      RETURNING *`,
    [id, userId, status, req?.user?.name ?? null, note ?? null],
  );
  if (!rows[0]) {
    // The row moved between the read and the write: expired, decided, or the
    // requester raced a self-approval. Classify against the current row.
    await requireDecidable(id, userId);
    throw fail(409, 'APPROVAL_NOT_PENDING', 'Approval changed; reload the queue');
  }
  return publicApproval(rows[0]);
}

const approve = ({ id, req, note }) => decide(id, req, note, 'approved');
const deny = ({ id, req, note }) => decide(id, req, note, 'denied');

/**
 * Check that an approved request may be used for THIS run, without claiming
 * it. The claim is separate so a cooldown refusal does not consume an
 * approval the operator can still use when the cooldown clears.
 */
async function validateForRun({ id, command, queue = null, userId }) {
  if (!userId) throw fail(403, 'APPROVAL_NOT_YOURS', 'This approval belongs to another operator');
  const { rows } = await q('SELECT * FROM platform_command_approvals WHERE id = $1', [id]);
  const row = rows[0];
  if (!row) throw fail(404, 'APPROVAL_NOT_FOUND', 'Approval not found');
  if (row.requested_by !== userId) {
    throw fail(403, 'APPROVAL_NOT_YOURS', 'Only the operator who requested it may execute this approval');
  }
  if (row.command !== command || (row.queue ?? null) !== (queue ?? null)) {
    throw fail(409, 'APPROVAL_MISMATCH', 'Approval is for a different command or queue');
  }
  if (row.status === 'consumed') {
    throw fail(409, 'APPROVAL_ALREADY_CONSUMED', 'Approval has already been used');
  }
  if (row.status !== 'approved') {
    throw fail(409, 'APPROVAL_NOT_PENDING', `Approval is ${row.status}; it must be approved before running`);
  }
  if (row.decided_by === userId) {
    throw fail(403, 'APPROVAL_SELF', 'The operator who requested this cannot approve it');
  }
  if (new Date(row.expires_at).getTime() <= Date.now()) {
    await q("UPDATE platform_command_approvals SET status = 'expired' WHERE id = $1 AND status = 'approved'", [id]);
    throw fail(409, 'APPROVAL_EXPIRED', 'Approval has expired; request it again');
  }
  return publicApproval(row);
}

/**
 * Claim the approval for this execution. Single-use and atomic: two concurrent
 * presses cannot both win, and the WHERE clause repeats every check rather
 * than trusting the earlier read.
 */
async function consume({ id, command, queue = null, userId }) {
  const { rows } = await q(
    `UPDATE platform_command_approvals
        SET status = 'consumed', consumed_at = now()
      WHERE id = $1 AND status = 'approved' AND requested_by = $2
        AND command = $3 AND queue IS NOT DISTINCT FROM $4
        AND expires_at > now()
        AND decided_by IS NOT NULL AND decided_by <> $2
      RETURNING *`,
    [id, userId, command, queue ?? null],
  );
  if (!rows[0]) {
    throw fail(409, 'APPROVAL_ALREADY_CONSUMED',
      'Approval is not usable: it expired, was denied, or has already been used');
  }
  return rows[0];
}

/** Keep the outcome with the approval that authorised it. */
async function recordResult({ id, result }) {
  await q('UPDATE platform_command_approvals SET result = $2 WHERE id = $1', [id, result ?? null]);
}

module.exports = {
  TTL_MS,
  mode,
  request,
  list,
  approve,
  deny,
  validateForRun,
  consume,
  recordResult,
  publicApproval,
};
