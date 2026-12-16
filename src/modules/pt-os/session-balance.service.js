'use strict';
// Term-driven PT session balance and automatic consumption.
//
// A PT term grants duration_months × 4 × sessions_per_week sessions. The one
// term-managed `session_balance` row per client follows the term's dates and
// is extended on renewal (used count carried forward, unused sessions kept).
// Manual session packages (`term_managed = false`) stay independent and are
// still decremented only from the session-balance screen.

const { today: studioToday } = require('../../lib/appTime');

const CONSUMPTION_SOURCES = new Set(['pt_session', 'workout_session']);

/** Sessions a term grants; 0 when either input is missing/invalid. */
function termGrant(months, sessionsPerWeek) {
  const m = Number(months);
  const spw = Number(sessionsPerWeek);
  if (!Number.isFinite(m) || m <= 0) return 0;
  if (!Number.isInteger(spw) || spw < 1 || spw > 7) return 0;
  return Math.round(m * 4 * spw);
}

function validTerm({ orgId, clientId, startDate, endDate }) {
  return Boolean(orgId && clientId && startDate && endDate);
}

/**
 * Enrolment (or an edit of the first term) sets the balance to the term's
 * grant, keeping what was already used. No-op when the term cannot produce a
 * grant or has no date window.
 */
async function reconcileEnrollment(db, {
  orgId, clientId, months, sessionsPerWeek, startDate, endDate, packageName,
}) {
  const grant = termGrant(months, sessionsPerWeek);
  if (!grant || !validTerm({ orgId, clientId, startDate, endDate })) return null;
  const { rows } = await db.query(
    `INSERT INTO session_balance
       (organization_id, client_id, total_sessions, used_sessions, package_name,
        start_date, end_date, status, term_managed)
     VALUES ($1,$2,$3,0,$4,$5::date,$6::date,'active',TRUE)
     ON CONFLICT (organization_id, client_id) WHERE term_managed
     DO UPDATE SET
       total_sessions = GREATEST(EXCLUDED.total_sessions, session_balance.used_sessions),
       package_name = EXCLUDED.package_name,
       start_date = EXCLUDED.start_date,
       end_date = EXCLUDED.end_date,
       status = 'active',
       updated_at = NOW()
     RETURNING *`,
    [orgId, clientId, grant, packageName || null, startDate, endDate],
  );
  return rows[0] || null;
}

/**
 * Renewal / paid plan order adds the new term's grant to the balance carried
 * forward and re-binds the active window to the new term.
 */
async function extendTerm(db, {
  orgId, clientId, months, sessionsPerWeek, startDate, endDate, packageName,
}) {
  const grant = termGrant(months, sessionsPerWeek);
  if (!grant || !validTerm({ orgId, clientId, startDate, endDate })) return null;
  const { rows } = await db.query(
    `INSERT INTO session_balance
       (organization_id, client_id, total_sessions, used_sessions, package_name,
        start_date, end_date, status, term_managed)
     VALUES ($1,$2,$3,0,$4,$5::date,$6::date,'active',TRUE)
     ON CONFLICT (organization_id, client_id) WHERE term_managed
     DO UPDATE SET
       total_sessions = session_balance.total_sessions + EXCLUDED.total_sessions,
       package_name = EXCLUDED.package_name,
       start_date = EXCLUDED.start_date,
       end_date = EXCLUDED.end_date,
       status = 'active',
       updated_at = NOW()
     RETURNING *`,
    [orgId, clientId, grant, packageName || null, startDate, endDate],
  );
  return rows[0] || null;
}

/**
 * Consume one session for a completed PT/workout session. The ledger claim is
 * written first so a retry, reopen-resubmit, or concurrent completion of the
 * same source never decrements twice. No active, unexpired term-managed
 * balance is a graceful no-op.
 */
async function consumeSession(db, {
  orgId, clientId, sourceType, sourceId, today = studioToday(),
}) {
  if (!orgId || !clientId || !sourceId || !CONSUMPTION_SOURCES.has(sourceType)) return false;
  const { rows: claimed } = await db.query(
    `INSERT INTO session_balance_consumptions
       (organization_id, client_id, source_type, source_id)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (organization_id, source_type, source_id) DO NOTHING
     RETURNING id`,
    [orgId, clientId, sourceType, sourceId],
  );
  if (!claimed[0]) return false;

  const { rows } = await db.query(
    `UPDATE session_balance
        SET used_sessions = used_sessions + 1, updated_at = NOW()
      WHERE organization_id = $1
        AND client_id = $2
        AND term_managed = TRUE
        AND status = 'active'
        AND used_sessions < total_sessions
        AND (end_date IS NULL OR end_date >= $3::date)
      RETURNING id`,
    [orgId, clientId, today],
  );
  return Boolean(rows[0]);
}

/** Expire term-managed balances whose PT term window has ended. */
async function expireTermBalances(db, { today = studioToday() } = {}) {
  const { rowCount } = await db.query(
    `UPDATE session_balance
        SET status = 'expired', updated_at = NOW()
      WHERE term_managed = TRUE
        AND status = 'active'
        AND end_date IS NOT NULL
        AND end_date < $1::date`,
    [today],
  );
  return rowCount || 0;
}

module.exports = {
  termGrant,
  reconcileEnrollment,
  extendTerm,
  consumeSession,
  expireTermBalances,
};
