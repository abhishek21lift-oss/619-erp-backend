'use strict';
// Extending a PT term by calendar days — the studio was closed, so the client
// gets that time back.
//
// A PT term grants duration_months × 4 × sessions_per_week sessions inside a
// start/end window. Closing the gym removes days from the window, not sessions
// from the grant, so this module moves the window later:
//
//   pt_clients.pt_end_date              the term itself
//   session_balance.end_date            the term-managed balance follows it
//   pt_client_subscriptions.end_date    the current term's history snapshot
//
// A client whose term ran out during the closure is made active again when the
// new end date reaches today; their programmes are resumed through the same
// syncClientAssignments rule renewal uses. Sessions are never added.
//
// All date arithmetic is on YYYY-MM-DD strings (or SQL DATE arithmetic) so a
// term cannot shift by a timezone.

const pool = require('../../db/pool');
const { tenantScope } = require('../../lib/tenant-db');
const { today: studioToday } = require('../../lib/appTime');
const { logActivity } = require('../../lib/activityLog');
const { syncClientAssignments } = require('./pt-os.service');
const logger = require('../../lib/logger');

const DAY_MS = 24 * 60 * 60 * 1000;

function isoDate(value) {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

/** `iso` plus `days`, as YYYY-MM-DD. Pure UTC arithmetic; no clock. */
function addDaysIso(iso, days) {
  const d = new Date(`${isoDate(iso)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Number(days));
  return d.toISOString().slice(0, 10);
}

/** Inclusive day count between two YYYY-MM-DD dates. */
function daysInclusive(start, end) {
  return Math.round((Date.parse(`${isoDate(end)}T00:00:00Z`) - Date.parse(`${isoDate(start)}T00:00:00Z`)) / DAY_MS) + 1;
}

/**
 * Days of `[closureStart, closureEnd]` that fall inside
 * `[termStart, termEnd]`, inclusive. 0 when the two windows do not meet.
 */
function overlapDays(termStart, termEnd, closureStart, closureEnd) {
  const start = isoDate(termStart) > isoDate(closureStart) ? isoDate(termStart) : isoDate(closureStart);
  const end = isoDate(termEnd) < isoDate(closureEnd) ? isoDate(termEnd) : isoDate(closureEnd);
  return start > end ? 0 : daysInclusive(start, end);
}

/**
 * Move one locked client's term forward by `days` and record it.
 *
 * The caller owns the transaction and has already locked the client row, so
 * the old end date read here cannot change under us. Every statement is
 * scoped by the client's own organization_id, taken from the locked row.
 */
async function extendLocked(tx, client, days, { source, reason, gymClosureId = null, today }) {
  const oldEnd = isoDate(client.pt_end_date_iso ?? client.pt_end_date);
  const newEnd = addDaysIso(oldEnd, days);
  const reactivated = client.status === 'expired' && newEnd >= today;

  const { rows: updated } = await tx.query(
    `UPDATE pt_clients
        SET pt_end_date = pt_end_date + $1::int,
            status = CASE WHEN status = 'expired' AND pt_end_date + $1::int >= $2::date
                          THEN 'active' ELSE status END,
            updated_at = NOW()
      WHERE id = $3 AND organization_id = $4
      RETURNING *, pt_end_date::TEXT AS pt_end_date_iso`,
    [days, today, client.id, client.organization_id]
  );

  // The term-managed balance follows the term. Manual packages (term_managed
  // = FALSE) are sold with their own expiry and are not the studio's closure
  // to move.
  await tx.query(
    `UPDATE session_balance
        SET end_date = CASE WHEN end_date IS NULL THEN NULL ELSE end_date + $1::int END,
            status = CASE WHEN status = 'expired'
                           AND end_date IS NOT NULL
                           AND end_date + $1::int >= $2::date
                          THEN 'active' ELSE status END,
            updated_at = NOW()
      WHERE organization_id = $3 AND client_id = $4 AND term_managed = TRUE`,
    [days, today, client.organization_id, client.id]
  );

  // Ledger-authoritative clients (migration 311): availability is read from
  // pt_terms.valid_until, not session_balance, so the matching term must move
  // too or the extra days would never be usable. The ledger itself is
  // append-only; no entry is rewritten. `oldEnd` is the client's current term
  // end, so a later term cannot be overlapped in the normal flow.
  await tx.query(
    `UPDATE pt_terms
        SET valid_until = valid_until + $1::int,
            status = CASE WHEN status = 'expired'
                           AND valid_until + $1::int >= $2::date
                          THEN 'active' ELSE status END,
            expired_at = CASE WHEN status = 'expired'
                               AND valid_until + $1::int >= $2::date
                              THEN NULL ELSE expired_at END,
            updated_at = NOW()
      WHERE organization_id = $3 AND client_id = $4
        AND status <> 'cancelled'
        AND valid_until = $5::date`,
    [days, today, client.organization_id, client.id, oldEnd]
  );

  // The current term's history snapshot. Renewal rows are keyed by the term
  // they started, so this touches exactly the row that ends on the old date.
  await tx.query(
    `UPDATE pt_client_subscriptions
        SET end_date = end_date + $1::int, updated_at = NOW()
      WHERE id = (
        SELECT id FROM pt_client_subscriptions
         WHERE client_id = $2
           AND end_date = $3::date
           AND ($4::date IS NULL OR start_date = $4::date)
         ORDER BY created_at DESC
         LIMIT 1
      )`,
    [days, client.id, oldEnd, isoDate(client.pt_start_date_iso ?? client.pt_start_date)]
  );

  const { rows: extension } = await tx.query(
    `INSERT INTO pt_term_extensions
       (organization_id, client_id, gym_closure_id, days, old_end_date, new_end_date, source, reason)
     VALUES ($1,$2,$3,$4,$5::date,$6::date,$7,$8)
     RETURNING *, old_end_date::TEXT AS old_end_date_iso, new_end_date::TEXT AS new_end_date_iso`,
    [client.organization_id, client.id, gymClosureId, days, oldEnd, newEnd, source, reason || null]
  );
  const row = extension[0];
  const normalized = row ? {
    ...row,
    old_end_date: row.old_end_date_iso ?? isoDate(row.old_end_date),
    new_end_date: row.new_end_date_iso ?? isoDate(row.new_end_date),
  } : null;

  return { client: updated[0], extension: normalized, reactivated };
}

/** Resume programmes paused by the expiry sweep. Never fails the write. */
async function resumeAssignments(clientIds) {
  for (const clientId of clientIds) {
    await syncClientAssignments(clientId).catch((err) => logger.warn(
      { err: err.message, client_id: clientId }, 'term extension assignment sync failed'
    ));
  }
}

/** Extension history for one client, newest first. */
async function listClientExtensions(orgId, clientId) {
  const { rows } = await pool.query(
    `SELECT e.id, e.days, e.old_end_date::TEXT AS old_end_date,
            e.new_end_date::TEXT AS new_end_date, e.source, e.reason,
            e.gym_closure_id, e.created_at,
            g.start_date::TEXT AS closure_start_date,
            g.end_date::TEXT AS closure_end_date
       FROM pt_term_extensions e
       LEFT JOIN pt_gym_closures g
              ON g.id = e.gym_closure_id AND g.organization_id = e.organization_id
      WHERE e.organization_id = $1 AND e.client_id = $2
      ORDER BY e.created_at DESC`,
    [orgId, clientId]
  );
  return rows;
}

/** Extend one client's current term by `days`. */
async function extendClient(req, clientId, { days, reason }) {
  const orgId = tenantScope(req).orgId;
  const today = studioToday();
  const tx = await pool.connect();
  let result;
  try {
    await tx.query('BEGIN');
    const { rows } = await tx.query(
      `SELECT *, pt_start_date::TEXT AS pt_start_date_iso, pt_end_date::TEXT AS pt_end_date_iso
         FROM pt_clients
        WHERE id = $1 AND deleted_at IS NULL AND organization_id = $2
        FOR UPDATE`,
      [clientId, orgId]
    );
    const client = rows[0];
    if (!client) { await tx.query('ROLLBACK'); return { notFound: true }; }
    if (!client.pt_end_date) { await tx.query('ROLLBACK'); return { notEnrolled: true }; }
    result = await extendLocked(tx, client, days, { source: 'manual', reason, today });
    await tx.query('COMMIT');
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    tx.release();
  }

  if (result.reactivated) await resumeAssignments([clientId]);
  await logActivity(req, 'client.pt_extend', 'pt_client', clientId, {
    days,
    old_end_date: result.extension.old_end_date,
    new_end_date: result.extension.new_end_date,
    reason,
  });
  return { extension: result.extension, client: result.client };
}

/**
 * Who a closure would affect, and by how many days.
 *
 * A term is affected when its window overlaps the closure at all. The days
 * given back are the overlap, not the whole closure: a term that started in
 * the middle of a 15-day closure lost only the days after it started.
 */
async function previewClosure(orgId, startDate, endDate) {
  const { rows } = await pool.query(
    `SELECT c.id, c.name, c.client_id, c.unique_id, c.status,
            c.pt_start_date::TEXT AS pt_start_date,
            c.pt_end_date::TEXT AS pt_end_date,
            (LEAST(c.pt_end_date, $3::date) - GREATEST(c.pt_start_date, $2::date) + 1)::INT AS overlap_days
       FROM pt_clients c
      WHERE c.organization_id = $1
        AND c.deleted_at IS NULL
        AND c.pt_start_date IS NOT NULL
        AND c.pt_end_date IS NOT NULL
        AND c.pt_start_date <= $3::date
        AND c.pt_end_date >= $2::date
      ORDER BY c.pt_end_date, c.name`,
    [orgId, startDate, endDate]
  );
  const clients = rows.map((row) => ({
    ...row,
    new_end_date: addDaysIso(row.pt_end_date, row.overlap_days),
  }));
  return { start_date: startDate, end_date: endDate, days: daysInclusive(startDate, endDate), clients };
}

/**
 * Record a closure and extend every client whose term overlaps it, in one
 * transaction. The unique (organization, start, end) constraint makes a
 * repeated Apply a refusal rather than a second extension.
 */
async function applyGymClosure(req, { start_date, end_date, reason }) {
  const orgId = tenantScope(req).orgId;
  const today = studioToday();
  const tx = await pool.connect();
  let closure;
  const extended = [];
  const reactivated = [];
  try {
    await tx.query('BEGIN');

    const { rows: inserted } = await tx.query(
      `INSERT INTO pt_gym_closures (organization_id, start_date, end_date, reason)
       VALUES ($1,$2::date,$3::date,$4)
       ON CONFLICT (organization_id, start_date, end_date) DO NOTHING
       RETURNING *, start_date::TEXT AS start_date_iso, end_date::TEXT AS end_date_iso`,
      [orgId, start_date, end_date, reason || null]
    );
    closure = inserted[0];
    if (!closure) { await tx.query('ROLLBACK'); return { duplicate: true }; }

    const { rows: clients } = await tx.query(
      `SELECT id, name, status, organization_id,
              pt_start_date::TEXT AS pt_start_date_iso,
              pt_end_date::TEXT AS pt_end_date_iso,
              (LEAST(pt_end_date, $3::date) - GREATEST(pt_start_date, $2::date) + 1)::INT AS overlap_days
         FROM pt_clients
        WHERE organization_id = $1
          AND deleted_at IS NULL
          AND pt_start_date IS NOT NULL
          AND pt_end_date IS NOT NULL
          AND pt_start_date <= $3::date
          AND pt_end_date >= $2::date
        ORDER BY pt_end_date, name
        FOR UPDATE`,
      [orgId, start_date, end_date]
    );

    for (const client of clients) {
      const result = await extendLocked(tx, client, client.overlap_days, {
        source: 'gym_closure', reason, gymClosureId: closure.id, today,
      });
      extended.push({
        client_id: client.id,
        name: client.name,
        days: client.overlap_days,
        old_end_date: result.extension.old_end_date,
        new_end_date: result.extension.new_end_date,
      });
      if (result.reactivated) reactivated.push(client.id);
    }

    await tx.query('COMMIT');
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    tx.release();
  }

  await resumeAssignments(reactivated);
  await logActivity(req, 'gym_closure.pt_extend', 'pt_gym_closure', closure.id, {
    start_date, end_date, days: closure.days, reason: reason || null, clients: extended.length,
  });
  return {
    closure: {
      ...closure,
      start_date: closure.start_date_iso,
      end_date: closure.end_date_iso,
    },
    clients: extended,
    reactivated: reactivated.length,
  };
}

/** The studio's closures, newest first, with what each one did. */
async function listGymClosures(orgId) {
  const { rows } = await pool.query(
    `SELECT g.id, g.start_date::TEXT AS start_date, g.end_date::TEXT AS end_date,
            g.days, g.reason, g.created_at,
            COUNT(e.id)::INT AS clients_extended,
            COALESCE(SUM(e.days), 0)::INT AS total_days
       FROM pt_gym_closures g
       LEFT JOIN pt_term_extensions e
              ON e.gym_closure_id = g.id AND e.organization_id = g.organization_id
      WHERE g.organization_id = $1
      GROUP BY g.id
      ORDER BY g.start_date DESC, g.created_at DESC`,
    [orgId]
  );
  return rows;
}

module.exports = {
  addDaysIso, daysInclusive, overlapDays,
  listClientExtensions, extendClient, previewClosure, applyGymClosure, listGymClosures,
};
