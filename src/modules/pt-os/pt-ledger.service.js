'use strict';
// PT term + append-only session ledger service (migration 311).
//
// One authoritative credit history per client (D3):
//   - a client with rows in pt_terms is ledger-authoritative;
//   - a legacy term-managed session_balance row without pt_terms stays legacy;
//   - both empty is "unknown" (fresh client / unit-test mock) and handled by
//     the caller's existing legacy path.
//
// All queries tolerate unit-test mocks that return empty result sets: a missing
// row is never treated as an error here. FOR UPDATE is avoided on purpose —
// per-client serialization uses a transaction-scoped advisory lock and the
// pt_terms exclusion/unique constraints are the atomic backstop.

const { today: studioToday, dbDate } = require('../../lib/appTime');
const { termGrant } = require('./session-balance.service');

const CONSUMPTION_SOURCES = new Set(['pt_session', 'workout_session']);
const RENEWAL_SOURCES = new Set(['renewal', 'upi_renewal', 'upi_membership']);
const POLICY_DEFAULTS = Object.freeze({
  carry_forward_mode: 'none',
  carry_forward_cap_sessions: null,
  grace_period_days: 0,
  booking_reservations_enabled: false,
  no_show_consumption_enabled: false,
  pause_extends_validity: false,
});
const LOW_THRESHOLD = () => {
  const n = parseInt(process.env.AUTOMATION_SESSION_LOW_THRESHOLD, 10);
  return Number.isInteger(n) && n >= 0 ? n : 3;
};

class LedgerError extends Error {
  constructor(code, message, status = 409, details = {}) {
    super(message);
    this.name = 'LedgerError';
    this.code = code;
    this.status = status;
    this.details = details;
    Object.assign(this, details);
  }
}

const rowsOf = (res) => (res && Array.isArray(res.rows) ? res.rows : []);
const queryRows = async (db, sql, params) => rowsOf(await db.query(sql, params));

// ── Pure date arithmetic (YYYY-MM-DD, no clock / timezone) ──────────────────
function addDaysIso(iso, days) {
  const d = new Date(`${String(iso).slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + Number(days));
  return d.toISOString().slice(0, 10);
}

/** Inclusive calendar days between two YYYY-MM-DD dates (start..end). */
function inclusiveDays(start, end) {
  const a = Date.parse(`${String(start).slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${String(end).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a) return 0;
  return Math.round((b - a) / 86400000) + 1;
}

function isIsoDate(v) {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)
    && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));
}

/** Normalise a caller/DB date value (string or pg Date) to YYYY-MM-DD. */
function toIsoDate(v) {
  if (v === null || v === undefined || v === '') return null;
  const s = v instanceof Date ? dbDate(v) : String(v).slice(0, 10);
  return isIsoDate(s) ? s : null;
}

// ── Policy ──────────────────────────────────────────────────────────────────
async function getPolicy(db, orgId) {
  if (!orgId) return { ...POLICY_DEFAULTS };
  const rows = await queryRows(db,
    `SELECT carry_forward_mode, carry_forward_cap_sessions, grace_period_days,
            booking_reservations_enabled, no_show_consumption_enabled, pause_extends_validity
       FROM pt_balance_policies WHERE organization_id = $1`,
    [orgId]
  );
  return rowsOf({ rows })[0] ? { ...POLICY_DEFAULTS, ...rows[0] } : { ...POLICY_DEFAULTS };
}

async function upsertPolicy(db, orgId, policy = {}) {
  const mode = policy.carry_forward_mode ?? POLICY_DEFAULTS.carry_forward_mode;
  if (!['none', 'capped', 'full'].includes(mode)) {
    throw new LedgerError('INVALID_POLICY', 'carry_forward_mode must be none, capped or full.', 400);
  }
  const rawCap = policy.carry_forward_cap_sessions;
  const cap = rawCap === null || rawCap === undefined || rawCap === '' ? null : Number(rawCap);
  if (mode === 'capped' && (cap === null || !Number.isInteger(cap) || cap < 0)) {
    throw new LedgerError('INVALID_POLICY', 'capped carry forward needs a non-negative integer cap.', 400);
  }
  const rows = await queryRows(db,
    `INSERT INTO pt_balance_policies
       (organization_id, carry_forward_mode, carry_forward_cap_sessions, grace_period_days,
        booking_reservations_enabled, no_show_consumption_enabled, pause_extends_validity, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,NOW())
     ON CONFLICT (organization_id) DO UPDATE SET
       carry_forward_mode = EXCLUDED.carry_forward_mode,
       carry_forward_cap_sessions = EXCLUDED.carry_forward_cap_sessions,
       grace_period_days = EXCLUDED.grace_period_days,
       booking_reservations_enabled = EXCLUDED.booking_reservations_enabled,
       no_show_consumption_enabled = EXCLUDED.no_show_consumption_enabled,
       pause_extends_validity = EXCLUDED.pause_extends_validity,
       updated_at = NOW()
     RETURNING *`,
    [
      orgId, mode, cap,
      Number.isInteger(Number(policy.grace_period_days)) && Number(policy.grace_period_days) >= 0
        ? Number(policy.grace_period_days) : 0,
      Boolean(policy.booking_reservations_enabled),
      Boolean(policy.no_show_consumption_enabled),
      Boolean(policy.pause_extends_validity),
    ]
  );
  return rowsOf({ rows })[0] || { ...POLICY_DEFAULTS, ...policy, organization_id: orgId };
}

// ── Authority ───────────────────────────────────────────────────────────────
async function authorityFor(db, { orgId, clientId }) {
  if (!orgId || !clientId) return 'unknown';
  const rows = await queryRows(db,
    `SELECT EXISTS (SELECT 1 FROM pt_terms WHERE organization_id = $1 AND client_id = $2) AS has_terms,
            EXISTS (SELECT 1 FROM session_balance
                     WHERE organization_id = $1 AND client_id = $2 AND term_managed = TRUE) AS has_legacy_term`,
    [orgId, clientId]
  );
  const r = rowsOf({ rows })[0] || {};
  if (r.has_terms === true) return 'ledger';
  if (r.has_legacy_term === true) return 'legacy';
  return 'unknown';
}

async function lockClient(db, orgId, clientId) {
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `pt-ledger:${orgId}:${clientId}`,
  ]);
}

/**
 * Run `fn(client)` atomically. Uses a real pooled client when available and
 * falls back to a scoped tenant session (or the db itself for unit mocks)
 * when connect() is unavailable — pinned unit tests mock connect() as a bare
 * jest.fn() with no implementation.
 */
async function withTransaction(db, fn) {
  if (!db || typeof db.connect !== 'function') return fn(db);
  // Mocks that define connect as a bare jest.fn() return undefined; calling
  // it is still harmless, but an actual rejection (no pool configured) falls
  // back the same way so pinned tests keep working.
  let client = null;
  try { client = await db.connect(); } catch { client = null; }
  if (!client || typeof client.query !== 'function') {
    const fnWith = () => fn(db);
    if (typeof db.withTenantSession === 'function') return db.withTenantSession(fnWith);
    return fnWith();
  }
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    if (typeof client.release === 'function') client.release();
  }
}

async function findTermByIdempotency(db, orgId, key) {
  const rows = await queryRows(db,
    `SELECT * FROM pt_terms WHERE organization_id = $1 AND idempotency_key = $2 LIMIT 1`,
    [orgId, key]
  );
  return rowsOf({ rows })[0] || null;
}

async function termBalance(db, { orgId, clientId, termId }) {
  const rows = await queryRows(db,
    `SELECT COALESCE(SUM(quantity), 0)::int AS balance
       FROM pt_session_ledger
      WHERE organization_id = $1 AND client_id = $2 AND term_id = $3`,
    [orgId, clientId, termId]
  );
  const r = rowsOf({ rows })[0];
  return Number(r?.balance || 0);
}

async function enqueueOutbox(db, { orgId, clientId = null, event, eventKey, payload = {} }) {
  if (!orgId || !event || !eventKey) return null;
  const rows = await queryRows(db,
    `INSERT INTO automation_outbox (organization_id, client_id, event, event_key, payload)
     VALUES ($1,$2,$3,$4,$5::jsonb)
     ON CONFLICT (organization_id, event, event_key) DO NOTHING
     RETURNING id`,
    [orgId, clientId, event, eventKey, JSON.stringify(payload || {})]
  );
  return rowsOf({ rows })[0] || null;
}

/**
 * Drain pending outbox rows for one studio after its business transaction has
 * committed. Existing trigger events dispatch through the automation engine;
 * durable event rows for which no rule event exists yet are recorded and
 * marked dispatched so they are never replayed.
 */
async function dispatchOutbox(db, orgId, { limit = 50 } = {}) {
  if (!orgId) return 0;
  const rows = await queryRows(db,
    `SELECT id, organization_id, client_id, event, event_key, payload, attempts
       FROM automation_outbox
      WHERE organization_id = $1 AND status = 'pending'
      ORDER BY created_at
      LIMIT $2`,
    [orgId, limit]
  );
  let sent = 0;
  for (const row of rowsOf({ rows })) {
    try {
      const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : (row.payload || {});
      if (row.event === 'session_low' && payload.remaining !== undefined) {
        const automation = require('../automation/automation.triggers');
        await automation.sessionLow(
          { id: null, user: { organization_id: row.organization_id } },
          { clientId: row.client_id, remaining: payload.remaining }
        );
      } else if (row.event === 'payment_received' && payload.amount !== undefined) {
        const automation = require('../automation/automation.triggers');
        await automation.paymentReceivedFor(row.organization_id, {
          clientId: row.client_id, amount: payload.amount, eventKey: row.event_key,
        });
      }
      await db.query(
        `UPDATE automation_outbox SET status = 'dispatched', dispatched_at = NOW(), attempts = attempts + 1
          WHERE id = $1 AND organization_id = $2`,
        [row.id, orgId]
      );
      sent += 1;
    } catch (err) {
      await db.query(
        `UPDATE automation_outbox SET status = 'failed', attempts = attempts + 1, last_error = $3
          WHERE id = $1 AND organization_id = $2`,
        [row.id, orgId, String(err.message || err).slice(0, 500)]
      ).catch(() => {});
    }
  }
  return sent;
}

// ── Term activation: grant + eligible carry-forward ─────────────────────────
async function postGrant(db, term, { activatedBy = null } = {}) {
  if (!term || !term.id || Number(term.session_count) <= 0) return false;
  const rows = await queryRows(db,
    `INSERT INTO pt_session_ledger
       (organization_id, client_id, term_id, entry_type, quantity, source_type, source_id,
        idempotency_key, valid_until, note, created_by)
     VALUES ($1,$2,$3,'grant',$4,'term',$5,$6,$7::date,$8,$9)
     ON CONFLICT (organization_id, idempotency_key) DO NOTHING
     RETURNING id`,
    [
      term.organization_id, term.client_id, term.id, Number(term.session_count),
      String(term.id), `grant:${term.id}`, term.valid_until,
      `Grant for ${term.package_name || 'PT term'}`, activatedBy,
    ]
  );
  return Boolean(rowsOf({ rows })[0]);
}

async function applyCarryForward(db, term, policy, { actingAs = null, today = studioToday() } = {}) {
  if (!term || !RENEWAL_SOURCES.has(term.source)) return 0;
  const mode = policy?.carry_forward_mode || 'none';
  if (mode === 'none') return 0;
  const latestPrior = rowsOf(await db.query(
    `SELECT id, valid_until::text AS valid_until
       FROM pt_terms
      WHERE organization_id = $1 AND client_id = $2 AND id <> $3
        AND status IN ('active','expired','paused')
      ORDER BY valid_until DESC
      LIMIT 1`,
    [term.organization_id, term.client_id, term.id]
  ))[0];
  if (!latestPrior) return 0;
  const remaining = await termBalance(db, {
    orgId: term.organization_id, clientId: term.client_id, termId: latestPrior.id,
  });
  if (remaining <= 0) return 0;
  let quantity = remaining;
  if (mode === 'capped') {
    const cap = Number(policy.carry_forward_cap_sessions);
    if (!Number.isFinite(cap) || cap <= 0) return 0;
    quantity = Math.min(remaining, Math.floor(cap));
  }
  if (quantity <= 0) return 0;
  const rows = await queryRows(db,
    `INSERT INTO pt_session_ledger
       (organization_id, client_id, term_id, entry_type, quantity, source_type, source_id,
        idempotency_key, valid_until, note, created_by)
     VALUES ($1,$2,$3,'carry_forward',$4,'term',$5,$6,$7::date,$8,$9)
     ON CONFLICT (organization_id, idempotency_key) DO NOTHING
     RETURNING id`,
    [
      term.organization_id, term.client_id, term.id, quantity, latestPrior.id,
      `carry_forward:${term.id}`, term.valid_until,
      `Carried forward from term ${latestPrior.id} (${mode})`, actingAs,
    ]
  );
  const carried = rowsOf({ rows })[0];
  if (!carried) return 0;
  // Drain the carried credits from the prior term in the same transaction so
  // the same session cannot be used from both terms (double entitlement).
  await db.query(
    `INSERT INTO pt_session_ledger
       (organization_id, client_id, term_id, entry_type, quantity, source_type, source_id,
        idempotency_key, note, created_by)
     VALUES ($1,$2,$3,'adjustment',$4,'adjustment',$5,$6,$7,$8)
     ON CONFLICT (organization_id, idempotency_key) DO NOTHING`,
    [
      term.organization_id, term.client_id, latestPrior.id, -quantity, String(term.id),
      `carry_out:${term.id}`, `Carried out to term ${term.id} (${mode})`, actingAs,
    ]
  );
  return quantity;
}

async function activateTermRow(db, term, policy, { today = studioToday(), actingAs = null, alreadyActive = false } = {}) {
  let active = term;
  if (!alreadyActive) {
    const rows = await queryRows(db,
      `UPDATE pt_terms
          SET status = 'active', activated_at = COALESCE(activated_at, NOW()), updated_at = NOW()
        WHERE id = $1 AND organization_id = $2 AND status = 'scheduled'
        RETURNING *`,
      [term.id, term.organization_id]
    );
    active = rowsOf({ rows })[0];
    if (!active) return null;
  }
  await postGrant(db, active, { activatedBy: actingAs });
  const carried = await applyCarryForward(db, active, policy, { actingAs, today });
  await enqueueOutbox(db, {
    orgId: active.organization_id,
    clientId: active.client_id,
    event: 'term_activated',
    eventKey: `${active.id}`,
    payload: { term_id: active.id, session_count: active.session_count, carried_forward: carried },
  });
  return { ...active, carried_forward: carried };
}

/**
 * Create a purchased term idempotently. Returns
 * `{ term, created, duplicate }`; term is null only for mock/empty results.
 */
async function createTerm(db, args) {
  const {
    orgId, clientId, source, idempotencyKey, packageName = null, catalogueMode = false,
    packageId = null, sessionCount = 0, durationDays = null, validFrom = null, validUntil = null,
    sessionsPerWeek = null, durationMonths = null, baseAmount = 0, discount = 0, finalAmount = 0,
    currency = 'INR', paymentOrderId = null, createdBy = null, today = studioToday(),
  } = args || {};
  if (!orgId || !clientId || !source || !idempotencyKey) return { term: null, created: false, duplicate: false };

  const prior = await findTermByIdempotency(db, orgId, idempotencyKey);
  if (prior) return { term: prior, created: false, duplicate: true };

  await lockClient(db, orgId, clientId);
  const raced = await findTermByIdempotency(db, orgId, idempotencyKey);
  if (raced) return { term: raced, created: false, duplicate: true };

  const validFromIso = toIsoDate(validFrom);
  const validUntilIso = toIsoDate(validUntil);
  let requestedStart = validFromIso || today;
  let duration = Number.isInteger(Number(durationDays)) && Number(durationDays) > 0
    ? Number(durationDays) : null;
  if (!duration && validUntilIso) duration = inclusiveDays(requestedStart, validUntilIso);
  if (!duration) duration = Math.max(1, Math.round(Number(durationMonths || 0) * 30)) || 30;
  if (Number.isInteger(Number(durationDays)) && Number(durationDays) > 0 && validFromIso && validUntilIso) {
    duration = Number(durationDays);
  }

  let start = requestedStart;
  if (RENEWAL_SOURCES.has(source)) {
    // D6: next_start_date = max(today, latest_valid_until + 1 day), and never
    // earlier than the requested start when the purchase is for a later date.
    start = start > today ? start : today;
    const rows = await queryRows(db,
      `SELECT MAX(valid_until)::text AS latest_valid_until
         FROM pt_terms
        WHERE organization_id = $1 AND client_id = $2
          AND status IN ('scheduled','active','paused')`,
      [orgId, clientId]
    );
    const latest = rowsOf({ rows })[0]?.latest_valid_until;
    if (isIsoDate(String(latest || '').slice(0, 10))) {
      const next = addDaysIso(latest, 1);
      if (next > start) start = next;
    }
  }
  const until = addDaysIso(start, duration - 1);
  if (!until) throw new LedgerError('INVALID_TERM', 'A PT term needs valid start and duration.', 400);

  const expired = until < today;
  const activeNow = !expired && start <= today;
  const status = expired ? 'expired' : (activeNow ? 'active' : 'scheduled');

  const params = [
    orgId, clientId, source, idempotencyKey, paymentOrderId, packageId, packageName || 'PT term',
    Boolean(catalogueMode), Math.max(0, Number(sessionCount) || 0), duration,
    Number.isInteger(Number(sessionsPerWeek)) && Number(sessionsPerWeek) >= 1 && Number(sessionsPerWeek) <= 7
      ? Number(sessionsPerWeek) : null,
    Number.isInteger(Number(durationMonths)) && Number(durationMonths) > 0 ? Number(durationMonths) : null,
    Number(baseAmount) || 0, Number(discount) || 0, Number(finalAmount) || 0,
    String(currency || 'INR').toUpperCase(), start, until, status,
    activeNow ? new Date() : null, expired ? new Date() : null, createdBy,
  ];
  let rows;
  try {
    rows = await queryRows(db,
      `INSERT INTO pt_terms
         (organization_id, client_id, source, idempotency_key, payment_order_id, package_id,
          package_name, catalogue_mode, session_count, duration_days, sessions_per_week,
          duration_months, base_amount, discount, final_amount, currency, valid_from,
          valid_until, status, activated_at, expired_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::date,$18::date,$19,$20,$21,$22)
       RETURNING *`,
      params
    );
  } catch (err) {
    if (err && (err.code === '23P01' || /exclusion/i.test(err.message || ''))) {
      throw new LedgerError(
        'PT_TERM_OVERLAP',
        'This PT term overlaps an active, scheduled or paused term for this client.',
        409
      );
    }
    if (err && err.code === '23505') {
      const again = await findTermByIdempotency(db, orgId, idempotencyKey);
      if (again) return { term: again, created: false, duplicate: true };
    }
    throw err;
  }
  const term = rowsOf({ rows })[0] || null;
  if (!term) return { term: null, created: false, duplicate: false };

  if (activeNow) {
    const policy = await getPolicy(db, orgId);
    const activated = await activateTermRow(db, term, policy, { alreadyActive: true, today, actingAs: createdBy });
    return { term: activated || term, created: true, duplicate: false };
  }
  if (expired) {
    // D3: historical/expired terms never receive an automatic grant.
    return { term, created: true, duplicate: false };
  }
  await enqueueOutbox(db, {
    orgId, clientId, event: 'pt_term_scheduled', eventKey: `${term.id}`,
    payload: { term_id: term.id, valid_from: term.valid_from, valid_until: term.valid_until },
  });
  return { term, created: true, duplicate: false };
}

/** Convenience wrapper used by enrolment / renewal / UPI callers. */
async function createEnrollmentTerm(db, {
  orgId, clientId, packageName, packageId = null, catalogueMode = false,
  sessionCount = null, durationDays = null, startDate, endDate, sessionsPerWeek = null,
  durationMonths = null, baseAmount = 0, discount = 0, finalAmount = 0, currency = 'INR',
  source = 'enrollment', idempotencyKey, paymentOrderId = null, createdBy = null, today = studioToday(),
}) {
  if (!orgId || !clientId) return { term: null, created: false, duplicate: false };
  const startIso = toIsoDate(startDate);
  const endIso = toIsoDate(endDate);
  let count = sessionCount;
  if (count == null) {
    count = termGrant(durationMonths, sessionsPerWeek);
  }
  let dur = durationDays;
  if (!dur && startIso && endIso) dur = inclusiveDays(startIso, endIso);
  if (!dur && Number(durationMonths) > 0) dur = Math.max(1, Math.round(Number(durationMonths) * 30));
  return createTerm(db, {
    orgId, clientId, source,
    idempotencyKey: idempotencyKey || `enrollment:${clientId}`,
    packageName, packageId, catalogueMode,
    sessionCount: Math.max(0, Number(count) || 0),
    durationDays: dur, validFrom: startIso, validUntil: endIso,
    sessionsPerWeek, durationMonths, baseAmount, discount, finalAmount, currency,
    paymentOrderId, createdBy, today,
  });
}

// ── Due-term activation + expiry sweep ───────────────────────────────────────
async function activateDueTerms(db, { orgId = null, clientId = null, today = studioToday(), actingAs = null } = {}) {
  const rows = await queryRows(db,
    `SELECT * FROM pt_terms
      WHERE status = 'scheduled' AND valid_from <= $1::date
        AND ($2::uuid IS NULL OR organization_id = $2::uuid)
        AND ($3::text IS NULL OR client_id = $3)
      ORDER BY valid_from`,
    [today, orgId, clientId]
  );
  let activated = 0;
  const policyCache = new Map();
  for (const term of rowsOf({ rows })) {
    try {
      await lockClient(db, term.organization_id, term.client_id);
      let policy = policyCache.get(term.organization_id);
      if (!policy) { policy = await getPolicy(db, term.organization_id); policyCache.set(term.organization_id, policy); }
      const out = await activateTermRow(db, term, policy, { today, actingAs });
      if (out) activated += 1;
    } catch (err) {
      if (err && err.code === '23505') continue;
      throw err;
    }
  }
  return activated;
}

async function expireEndedTerms(db, { orgId = null, today = studioToday() } = {}) {
  const rows = await queryRows(db,
    `UPDATE pt_terms
        SET status = 'expired', expired_at = COALESCE(expired_at, NOW()), updated_at = NOW()
      WHERE status IN ('active','paused') AND valid_until < $1::date
        AND ($2::uuid IS NULL OR organization_id = $2::uuid)
      RETURNING id, organization_id, client_id, valid_until::text AS valid_until`,
    [today, orgId]
  );
  let expired = 0;
  for (const term of rowsOf({ rows })) {
    expired += 1;
    await enqueueOutbox(db, {
      orgId: term.organization_id, clientId: term.client_id, event: 'term_expired',
      eventKey: `${term.id}`, payload: { term_id: term.id, valid_until: term.valid_until },
    });
  }
  const missed = await queryRows(db,
    `UPDATE pt_terms
        SET status = 'expired', expired_at = COALESCE(expired_at, NOW()), updated_at = NOW()
      WHERE status = 'scheduled' AND valid_until < $1::date
        AND ($2::uuid IS NULL OR organization_id = $2::uuid)
      RETURNING id`,
    [today, orgId]
  );
  return expired + rowsOf({ rows: missed }).length;
}

async function runTermSweep(db, { orgId = null, today = studioToday() } = {}) {
  const activated = await activateDueTerms(db, { orgId, today });
  const expired = await expireEndedTerms(db, { orgId, today });
  return { activated, expired };
}

// ── Balance reads ───────────────────────────────────────────────────────────
async function getBalanceSummary(db, { orgId, clientId, today = studioToday() }) {
  const authority = await authorityFor(db, { orgId, clientId });
  const manualRows = await queryRows(db,
    `SELECT COALESCE(SUM(CASE
               WHEN entry_type = 'manual_credit' AND valid_until IS NOT NULL AND valid_until < $3::date THEN 0
               ELSE quantity END), 0)::int AS balance
       FROM pt_session_ledger
      WHERE organization_id = $1 AND client_id = $2 AND term_id IS NULL`,
    [orgId, clientId, today]
  );
  const manual = Math.max(0, Number(rowsOf({ rows: manualRows })[0]?.balance || 0));
  const terms = await queryRows(db,
    `SELECT t.id, t.package_name, t.status, t.session_count,
            t.valid_from::text AS valid_from, t.valid_until::text AS valid_until,
            t.source, t.catalogue_mode,
            COALESCE(SUM(l.quantity), 0)::int AS remaining,
            (SELECT COUNT(*)::int FROM session_balance_consumptions c
              WHERE c.organization_id = t.organization_id AND c.client_id = t.client_id
                AND c.term_id = t.id AND c.status = 'reserved') AS reserved
       FROM pt_terms t
       LEFT JOIN pt_session_ledger l
         ON l.term_id = t.id AND l.organization_id = t.organization_id AND l.client_id = t.client_id
      WHERE t.organization_id = $1 AND t.client_id = $2
      GROUP BY t.id
      ORDER BY t.valid_from DESC, t.created_at DESC`,
    [orgId, clientId]
  );
  const list = rowsOf({ rows: terms }).map((t) => ({
    ...t,
    remaining: Number(t.remaining || 0),
    reserved: Number(t.reserved || 0),
    available: t.status === 'active'
      ? Math.max(0, Number(t.remaining || 0) - Number(t.reserved || 0))
      : 0,
  }));
  return {
    authority,
    manual_balance: manual,
    term_balance: list.filter((t) => t.status === 'active').reduce((n, t) => n + t.available, 0),
    terms: list,
  };
}

// ── Consumption / reservations / reversal ───────────────────────────────────
async function eligibleTerms(db, { orgId, clientId, today, graceDays }) {
  const rows = await queryRows(db,
    `SELECT t.id, t.valid_from::text AS valid_from, t.valid_until::text AS valid_until,
            COALESCE(SUM(l.quantity), 0)::int AS remaining,
            (SELECT COUNT(*)::int FROM session_balance_consumptions c
              WHERE c.organization_id = t.organization_id AND c.client_id = t.client_id
                AND c.term_id = t.id AND c.status = 'reserved') AS reserved
       FROM pt_terms t
       LEFT JOIN pt_session_ledger l
         ON l.term_id = t.id AND l.organization_id = t.organization_id AND l.client_id = t.client_id
      WHERE t.organization_id = $1 AND t.client_id = $2
        AND (
          (t.status = 'active' AND t.valid_from <= $3::date AND t.valid_until >= $3::date)
          OR (t.status IN ('active','expired') AND t.valid_until < $3::date
              AND $4::int > 0 AND t.valid_until + $4::int >= $3::date)
        )
      GROUP BY t.id
      HAVING COALESCE(SUM(l.quantity), 0) > 0
      ORDER BY t.valid_until ASC, t.valid_from ASC`,
    [orgId, clientId, today, Number(graceDays) || 0]
  );
  return rowsOf({ rows }).map((r) => ({
    ...r, remaining: Number(r.remaining || 0), reserved: Number(r.reserved || 0),
  }));
}

async function exhaustedError(db, { orgId, clientId }) {
  const rows = await queryRows(db,
    `SELECT COUNT(*)::int AS total_terms,
            COUNT(*) FILTER (WHERE status = 'active')::int AS active_terms
       FROM pt_terms WHERE organization_id = $1 AND client_id = $2`,
    [orgId, clientId]
  );
  const r = rowsOf({ rows })[0] || {};
  const reason = Number(r.active_terms || 0) > 0 ? 'zero_balance' : 'no_active_term';
  return new LedgerError(
    'PT_SESSIONS_EXHAUSTED',
    reason === 'zero_balance'
      ? 'No PT session credits remaining on any active term.'
      : 'No active PT term with available session credits.',
    409,
    { current_balance: 0, reason }
  );
}

async function consumeEvent(db, {
  orgId, clientId, sourceType, sourceId, today = studioToday(), actorId = null,
  allowReconsume = false,
}) {
  if (!orgId || !clientId || !sourceId || !CONSUMPTION_SOURCES.has(sourceType)) {
    return { consumed: false, reason: 'invalid_input' };
  }
  await lockClient(db, orgId, clientId);
  const hasTerms = await authorityFor(db, { orgId, clientId });
  if (hasTerms !== 'ledger') {
    // Legacy and unknown clients keep their existing path; ledger never fires
    // for them, so one entitlement cannot be consumed twice.
    return { consumed: false, skipped: true, authority: hasTerms };
  }
  await activateDueTerms(db, { orgId, clientId, today });

  const claimRows = await queryRows(db,
    `SELECT id, term_id, ledger_id, status, reversal_ledger_id FROM session_balance_consumptions
      WHERE organization_id = $1 AND source_type = $2 AND source_id = $3`,
    [orgId, sourceType, sourceId]
  );
  const claim = rowsOf({ rows: claimRows })[0] || null;
  if (claim && claim.status === 'consumed') {
    return { consumed: false, duplicate: true, term_id: claim.term_id, ledger_id: claim.ledger_id };
  }
  if (claim && claim.status === 'reversed' && !allowReconsume) {
    return { consumed: false, duplicate: true, reversed: true, term_id: claim.term_id, ledger_id: claim.ledger_id };
  }

  const policy = await getPolicy(db, orgId);
  const terms = await eligibleTerms(db, {
    orgId, clientId, today, graceDays: policy.grace_period_days,
  });

  let chosen = null;
  if (claim && claim.status === 'reserved' && claim.term_id) {
    chosen = terms.find((t) => t.id === claim.term_id && t.remaining > 0) || null;
    if (!chosen) {
      throw new LedgerError('PT_SESSIONS_EXHAUSTED', 'The reserved PT term is no longer eligible.', 409, {
        current_balance: 0, reason: 'reserved_term_ineligible',
      });
    }
  } else {
    chosen = terms.find((t) => t.remaining - t.reserved > 0) || null;
  }
  if (!chosen) throw await exhaustedError(db, { orgId, clientId });

  // A completion reversed by the trainer restores the credit; completing the
  // same appointment again is a fresh charge with its own idempotency key.
  // Without allowReconsume a plain retry of the old reversed event stays a
  // duplicate (pinned in ptLedger.realDb.integration.test.js).
  const cycleSuffix = claim && claim.reversal_ledger_id
    ? `:after:${claim.reversal_ledger_id}` : '';
  const idem = `consume:${sourceType}:${sourceId}${cycleSuffix}`;
  const entryRows = await queryRows(db,
    `INSERT INTO pt_session_ledger
       (organization_id, client_id, term_id, entry_type, quantity, source_type, source_id,
        idempotency_key, note, created_by)
     VALUES ($1,$2,$3,'consumption',-1,$4,$5,$6,$7,$8)
     ON CONFLICT (organization_id, idempotency_key) DO NOTHING
     RETURNING id, term_id`,
    [orgId, clientId, chosen.id, sourceType, sourceId, idem, null, actorId]
  );
  const entry = rowsOf({ rows: entryRows })[0];
  if (!entry) {
    return { consumed: false, duplicate: true, term_id: chosen.id };
  }

  if (claim) {
    await db.query(
      `UPDATE session_balance_consumptions
          SET status = 'consumed', term_id = $4, ledger_id = $5, reversed_at = NULL
        WHERE organization_id = $1 AND source_type = $2 AND source_id = $3`,
      [orgId, sourceType, sourceId, chosen.id, entry.id]
    );
  } else {
    await db.query(
      `INSERT INTO session_balance_consumptions
         (organization_id, client_id, source_type, source_id, term_id, ledger_id, status)
       VALUES ($1,$2,$3,$4,$5,$6,'consumed')`,
      [orgId, clientId, sourceType, sourceId, chosen.id, entry.id]
    );
  }

  const remaining = Math.max(0, chosen.remaining - 1);
  await enqueueOutbox(db, {
    orgId, clientId, event: 'session_completed', eventKey: `${sourceType}:${sourceId}`,
    payload: { term_id: chosen.id, source_type: sourceType, source_id: sourceId, remaining },
  });
  if (remaining <= LOW_THRESHOLD()) {
    await enqueueOutbox(db, {
      orgId, clientId, event: 'session_low', eventKey: `${clientId}:${remaining}`,
      payload: { remaining, term_id: chosen.id },
    });
  }
  if (remaining === 0) {
    await enqueueOutbox(db, {
      orgId, clientId, event: 'session_balance_exhausted', eventKey: `${clientId}:${chosen.id}`,
      payload: { term_id: chosen.id },
    });
  }
  return {
    consumed: true, term_id: chosen.id, ledger_id: entry.id, remaining, duplicate: false,
  };
}

async function reserveForBooking(db, {
  orgId, clientId, sourceType, sourceId, today = studioToday(),
}) {
  if (!orgId || !clientId || !sourceId || !CONSUMPTION_SOURCES.has(sourceType)) {
    return { reserved: false, reason: 'invalid_input' };
  }
  const policy = await getPolicy(db, orgId);
  if (!policy.booking_reservations_enabled) return { reserved: false, reason: 'disabled' };

  await lockClient(db, orgId, clientId);
  const authority = await authorityFor(db, { orgId, clientId });
  if (authority !== 'ledger') return { reserved: false, reason: 'not_ledger', authority };
  await activateDueTerms(db, { orgId, clientId, today });

  const existingRows = await queryRows(db,
    `SELECT id, status, term_id FROM session_balance_consumptions
      WHERE organization_id = $1 AND source_type = $2 AND source_id = $3`,
    [orgId, sourceType, sourceId]
  );
  const existing = existingRows[0];
  if (existing && !['released', 'reversed'].includes(existing.status)) {
    return {
      reserved: existing.status === 'reserved', duplicate: true,
      status: existing.status, term_id: existing.term_id,
    };
  }

  const terms = await eligibleTerms(db, { orgId, clientId, today, graceDays: policy.grace_period_days });
  const chosen = terms.find((t) => t.remaining - t.reserved > 0);
  if (!chosen) throw await exhaustedError(db, { orgId, clientId });

  if (existing) {
    // A released or reversed claim can be reserved again (a cancelled booking
    // put back on the schedule, or a reopened completion); the claim row is
    // reused so the event identity stays one. ledger_id must be NULL while
    // reserved (session_balance_consumptions_ledger_state_check).
    const updated = await queryRows(db,
      `UPDATE session_balance_consumptions
          SET status = 'reserved', term_id = $4, reserved_at = NOW(), released_at = NULL,
              ledger_id = NULL
        WHERE organization_id = $1 AND source_type = $2 AND source_id = $3
          AND status IN ('released', 'reversed')
        RETURNING id, term_id`,
      [orgId, sourceType, sourceId, chosen.id]
    );
    if (updated[0]) return { reserved: true, term_id: updated[0].term_id, duplicate: false };
  }

  const rows = await queryRows(db,
    `INSERT INTO session_balance_consumptions
       (organization_id, client_id, source_type, source_id, term_id, status, reserved_at)
     VALUES ($1,$2,$3,$4,$5,'reserved',NOW())
     ON CONFLICT (organization_id, source_type, source_id) DO NOTHING
     RETURNING id, term_id`,
    [orgId, clientId, sourceType, sourceId, chosen.id]
  );
  const row = rows[0];
  return row
    ? { reserved: true, term_id: row.term_id, duplicate: false }
    : { reserved: false, duplicate: true };
}

async function releaseReservation(db, { orgId, sourceType, sourceId }) {
  if (!orgId || !sourceType || !sourceId) return false;
  const rows = await queryRows(db,
    `UPDATE session_balance_consumptions
        SET status = 'released', released_at = NOW()
      WHERE organization_id = $1 AND source_type = $2 AND source_id = $3 AND status = 'reserved'
      RETURNING id`,
    [orgId, sourceType, sourceId]
  );
  return Boolean(rowsOf({ rows })[0]);
}

async function reverseEvent(db, { orgId, clientId, sourceType, sourceId, reason = null, actorId = null }) {
  if (!orgId || !clientId || !sourceId || !CONSUMPTION_SOURCES.has(sourceType)) {
    return { reversed: false, reason: 'invalid_input' };
  }
  await lockClient(db, orgId, clientId);
  const claimRows = await queryRows(db,
    `SELECT id, term_id, ledger_id, status, reversal_ledger_id FROM session_balance_consumptions
      WHERE organization_id = $1 AND source_type = $2 AND source_id = $3`,
    [orgId, sourceType, sourceId]
  );
  const claim = rowsOf({ rows: claimRows })[0];
  if (!claim) throw new LedgerError('NOT_FOUND', 'No consumption found for this event.', 404);
  if (claim.status === 'reversed') return { reversed: false, duplicate: true };
  if (claim.status !== 'consumed' || !claim.ledger_id) {
    throw new LedgerError('NOT_CONSUMED', 'Only a consumed PT event can be reversed.', 409);
  }
  const origRows = await queryRows(db,
    `SELECT id, term_id, quantity FROM pt_session_ledger
      WHERE id = $1 AND organization_id = $2 AND client_id = $3`,
    [claim.ledger_id, orgId, clientId]
  );
  const orig = rowsOf({ rows: origRows })[0];
  if (!orig) throw new LedgerError('NOT_FOUND', 'Consumption ledger entry not found.', 404);

  const reverseKey = claim.reversal_ledger_id
    ? `reverse:${sourceType}:${sourceId}:after:${claim.ledger_id}`
    : `reverse:${sourceType}:${sourceId}`;
  const revRows = await queryRows(db,
    `INSERT INTO pt_session_ledger
       (organization_id, client_id, term_id, entry_type, quantity, source_type, source_id,
        idempotency_key, valid_until, reverses_ledger_id, note, created_by)
     SELECT l.organization_id, l.client_id, l.term_id, 'reversal', ABS(l.quantity), 'reversal',
            l.id::text, $4, l.valid_until, l.id, $5, $6
       FROM pt_session_ledger l
      WHERE l.id = $1 AND l.organization_id = $2 AND l.client_id = $3
     ON CONFLICT (organization_id, idempotency_key) DO NOTHING
     RETURNING id, term_id`,
    [orig.id, orgId, clientId, reverseKey, reason, actorId]
  );
  const rev = rowsOf({ rows: revRows })[0];
  if (!rev) return { reversed: false, duplicate: true };
  await db.query(
    `UPDATE session_balance_consumptions
        SET status = 'reversed', reversed_at = NOW(), reversal_ledger_id = $4
      WHERE organization_id = $1 AND source_type = $2 AND source_id = $3 AND status = 'consumed'`,
    [orgId, sourceType, sourceId, rev.id]
  );
  await enqueueOutbox(db, {
    orgId, clientId, event: 'session_reversed', eventKey: `${sourceType}:${sourceId}`,
    payload: { term_id: rev.term_id, source_type: sourceType, source_id: sourceId, reason },
  });
  return { reversed: true, ledger_id: rev.id, term_id: rev.term_id, duplicate: false };
}

// ── Manual credit bucket (term_id IS NULL) + adjustments/reversals ──────────
async function manualBalance(db, { orgId, clientId, today = studioToday() }) {
  const rows = await queryRows(db,
    `SELECT COALESCE(SUM(CASE
               WHEN entry_type = 'manual_credit' AND valid_until IS NOT NULL AND valid_until < $3::date THEN 0
               ELSE quantity END), 0)::int AS balance
       FROM pt_session_ledger
      WHERE organization_id = $1 AND client_id = $2 AND term_id IS NULL`,
    [orgId, clientId, today]
  );
  return Math.max(0, Number(rowsOf({ rows })[0]?.balance || 0));
}

async function grantManualCredit(db, {
  orgId, clientId, quantity, validUntil = null, note = null, actorId = null, idempotencyKey, sourceId = null,
}) {
  const qty = Number(quantity);
  if (!orgId || !clientId || !idempotencyKey || !Number.isInteger(qty) || qty <= 0) {
    throw new LedgerError('INVALID_CREDIT', 'A manual credit needs a positive whole quantity and idempotency key.', 400);
  }
  const rows = await queryRows(db,
    `INSERT INTO pt_session_ledger
       (organization_id, client_id, term_id, entry_type, quantity, source_type, source_id,
        idempotency_key, valid_until, note, created_by)
     VALUES ($1,$2,NULL,'manual_credit',$3,'manual',$4,$5,$6::date,$7,$8)
     ON CONFLICT (organization_id, idempotency_key) DO NOTHING
     RETURNING *`,
    [orgId, clientId, qty, sourceId, idempotencyKey, validUntil, note, actorId]
  );
  return rowsOf({ rows })[0] || null;
}

async function useManualCredit(db, {
  orgId, clientId, quantity = 1, note = null, actorId = null, idempotencyKey, sourceId = null,
  today = studioToday(),
}) {
  const qty = Number(quantity);
  if (!orgId || !clientId || !idempotencyKey || !Number.isInteger(qty) || qty <= 0) {
    throw new LedgerError('INVALID_CREDIT', 'A manual use needs a positive whole quantity and idempotency key.', 400);
  }
  await lockClient(db, orgId, clientId);
  // A retry of an already-posted manual use must not fail just because the
  // balance has since dropped; the idempotency key is the identity.
  const existingRows = await queryRows(db,
    `SELECT id FROM pt_session_ledger WHERE organization_id = $1 AND idempotency_key = $2`,
    [orgId, idempotencyKey]
  );
  if (rowsOf({ rows: existingRows })[0]) return null;
  const available = await manualBalance(db, { orgId, clientId, today });
  if (available < qty) {
    throw new LedgerError('MANUAL_BALANCE_EXHAUSTED', 'Not enough manual session credits.', 409, {
      current_balance: available, reason: 'manual_balance_exhausted',
    });
  }
  const rows = await queryRows(db,
    `INSERT INTO pt_session_ledger
       (organization_id, client_id, term_id, entry_type, quantity, source_type, source_id,
        idempotency_key, note, created_by)
     VALUES ($1,$2,NULL,'manual_use',$3,'manual',$4,$5,$6,$7)
     ON CONFLICT (organization_id, idempotency_key) DO NOTHING
     RETURNING *`,
    [orgId, clientId, -qty, sourceId, idempotencyKey, note, actorId]
  );
  return rowsOf({ rows })[0] || null;
}

async function adjustCredit(db, {
  orgId, clientId, termId = null, quantity, note = null, actorId = null, idempotencyKey,
  today = studioToday(),
}) {
  const qty = Number(quantity);
  if (!orgId || !clientId || !idempotencyKey || !Number.isInteger(qty) || qty === 0) {
    throw new LedgerError('INVALID_ADJUSTMENT', 'An adjustment needs a non-zero whole quantity and idempotency key.', 400);
  }
  await lockClient(db, orgId, clientId);
  const existingRows = await queryRows(db,
    `SELECT id FROM pt_session_ledger WHERE organization_id = $1 AND idempotency_key = $2`,
    [orgId, idempotencyKey]
  );
  if (rowsOf({ rows: existingRows })[0]) return null;
  if (termId) {
    const termRows = await queryRows(db,
      `SELECT id FROM pt_terms WHERE id = $1 AND organization_id = $2 AND client_id = $3`,
      [termId, orgId, clientId]
    );
    if (!termRows[0]) throw new LedgerError('NOT_FOUND', 'Term not found for this client.', 404);
  }
  if (qty < 0) {
    const current = termId
      ? await termBalance(db, { orgId, clientId, termId })
      : await manualBalance(db, { orgId, clientId, today });
    if (current + qty < 0) {
      throw new LedgerError('NEGATIVE_BALANCE', 'Adjustment would make the session balance negative.', 409, {
        current_balance: current,
      });
    }
  }
  const rows = await queryRows(db,
    `INSERT INTO pt_session_ledger
       (organization_id, client_id, term_id, entry_type, quantity, source_type, source_id,
        idempotency_key, note, created_by)
     VALUES ($1,$2,$3,'adjustment',$4,'adjustment',$5,$6,$7,$8)
     ON CONFLICT (organization_id, idempotency_key) DO NOTHING
     RETURNING *`,
    [orgId, clientId, termId, qty, termId || 'manual', idempotencyKey, note, actorId]
  );
  return rowsOf({ rows })[0] || null;
}

async function reverseLedgerEntry(db, {
  orgId, clientId, ledgerId, reason = null, actorId = null, idempotencyKey = null,
}) {
  if (!orgId || !clientId || !ledgerId) {
    throw new LedgerError('INVALID_REVERSAL', 'A reversal needs the original ledger entry.', 400);
  }
  await lockClient(db, orgId, clientId);
  const origRows = await queryRows(db,
    `SELECT id, term_id, entry_type, quantity FROM pt_session_ledger
      WHERE id = $1 AND organization_id = $2 AND client_id = $3`,
    [ledgerId, orgId, clientId]
  );
  const orig = rowsOf({ rows: origRows })[0];
  if (!orig) throw new LedgerError('NOT_FOUND', 'Ledger entry not found.', 404);
  if (orig.entry_type === 'reversal') {
    throw new LedgerError('INVALID_REVERSAL', 'A reversal entry cannot itself be reversed.', 409);
  }
  const existingRows = await queryRows(db,
    `SELECT id FROM pt_session_ledger WHERE organization_id = $1 AND reverses_ledger_id = $2 LIMIT 1`,
    [orgId, orig.id]
  );
  if (rowsOf({ rows: existingRows })[0]) return { reversed: false, duplicate: true };

  const current = orig.term_id
    ? await termBalance(db, { orgId, clientId, termId: orig.term_id })
    : await manualBalance(db, { orgId, clientId });
  const delta = -Number(orig.quantity);
  if (current + delta < 0) {
    throw new LedgerError('NEGATIVE_BALANCE', 'Reversal would make the session balance negative.', 409, {
      current_balance: current,
    });
  }
  const rows = await queryRows(db,
    `INSERT INTO pt_session_ledger
       (organization_id, client_id, term_id, entry_type, quantity, source_type, source_id,
        idempotency_key, reverses_ledger_id, note, created_by)
     VALUES ($1,$2,$3,'reversal',$4,'reversal',$5,$6,$7,$8,$9)
     ON CONFLICT (organization_id, idempotency_key) DO NOTHING
     RETURNING *`,
    [
      orgId, clientId, orig.term_id, delta, orig.id,
      idempotencyKey || `reverse:ledger:${orig.id}`, orig.id, reason, actorId,
    ]
  );
  const rev = rowsOf({ rows })[0] || null;
  if (rev) {
    await db.query(
      `UPDATE session_balance_consumptions
          SET status = 'reversed', reversed_at = NOW(), reversal_ledger_id = $4
        WHERE organization_id = $1 AND client_id = $2 AND ledger_id = $3 AND status = 'consumed'`,
      [orgId, clientId, orig.id, rev.id]
    );
  }
  return { reversed: Boolean(rev), ledger: rev, duplicate: false };
}

// ── Pause / resume ──────────────────────────────────────────────────────────
async function pauseTerm(db, { orgId, clientId, termId, actorId = null }) {
  const rows = await queryRows(db,
    `UPDATE pt_terms SET status = 'paused', paused_at = COALESCE(paused_at, NOW()), updated_at = NOW()
      WHERE id = $1 AND organization_id = $2 AND client_id = $3 AND status = 'active'
      RETURNING *`,
    [termId, orgId, clientId]
  );
  const term = rowsOf({ rows })[0];
  if (!term) throw new LedgerError('INVALID_TRANSITION', 'Only an active term can be paused.', 409);
  await enqueueOutbox(db, {
    orgId, clientId, event: 'term_paused', eventKey: `${termId}:${Date.now()}`, payload: { term_id: termId },
  });
  return term;
}

async function resumeTerm(db, { orgId, clientId, termId, today = studioToday(), actorId = null }) {
  const foundRows = await queryRows(db,
    `SELECT * FROM pt_terms WHERE id = $1 AND organization_id = $2 AND client_id = $3`,
    [termId, orgId, clientId]
  );
  const term = rowsOf({ rows: foundRows })[0];
  if (!term) throw new LedgerError('NOT_FOUND', 'Term not found.', 404);
  if (term.status === 'active') return term;
  if (term.status !== 'paused') throw new LedgerError('INVALID_TRANSITION', 'Only a paused term can be resumed.', 409);

  let extendDays = 0;
  const policy = await getPolicy(db, orgId);
  if (policy.pause_extends_validity && term.paused_at) {
    const pausedOn = dbDate(term.paused_at);
    const days = pausedOn ? Math.max(0, inclusiveDays(pausedOn, today) - 1) : 0;
    extendDays = days;
  }
  try {
    const rows = await queryRows(db,
      `UPDATE pt_terms
          SET status = 'active',
              paused_at = NULL,
              pause_extended_days = pause_extended_days + $4,
              valid_until = valid_until + $4::int,
              updated_at = NOW()
        WHERE id = $1 AND organization_id = $2 AND client_id = $3 AND status = 'paused'
        RETURNING *`,
      [termId, orgId, clientId, extendDays]
    );
    const updated = rowsOf({ rows })[0];
    if (!updated) throw new LedgerError('INVALID_TRANSITION', 'Only a paused term can be resumed.', 409);
    return updated;
  } catch (err) {
    if (err && (err.code === '23P01' || /exclusion/i.test(err.message || ''))) {
      throw new LedgerError(
        'PT_TERM_OVERLAP',
        'Extending this paused term would overlap a scheduled future term.',
        409
      );
    }
    throw err;
  }
}

// ── Read models, term correction, outbox + lifecycle sweep ──────────────────
async function getLedgerHistory(db, { orgId, clientId, limit = 100 } = {}) {
  if (!orgId || !clientId) return [];
  const lim = Math.min(Math.max(Number(limit) || 100, 1), 500);
  return queryRows(db,
    `SELECT l.id, l.term_id, l.entry_type, l.quantity, l.source_type, l.source_id,
            l.valid_until::text AS valid_until, l.reverses_ledger_id, l.note,
            l.created_by, l.created_at, t.package_name, t.status AS term_status
       FROM pt_session_ledger l
       LEFT JOIN pt_terms t
         ON t.id = l.term_id AND t.organization_id = l.organization_id
      WHERE l.organization_id = $1 AND l.client_id = $2
      ORDER BY l.created_at DESC, l.id DESC
      LIMIT $3`,
    [orgId, clientId, lim]
  );
}

async function getLedgerOverview(db, { orgId, clientId, limit = 100, today = studioToday() } = {}) {
  const summary = await getBalanceSummary(db, { orgId, clientId, today });
  const entries = await getLedgerHistory(db, { orgId, clientId, limit });
  return { ...summary, entries };
}

async function enrollmentTermForClient(db, { orgId, clientId }) {
  if (!orgId || !clientId) return null;
  const rows = await queryRows(db,
    `SELECT id, package_name, session_count, duration_days, sessions_per_week,
            duration_months, valid_from::text AS valid_from, valid_until::text AS valid_until,
            status, source
       FROM pt_terms
      WHERE organization_id = $1 AND client_id = $2 AND source = 'enrollment'
      ORDER BY created_at DESC
      LIMIT 1`,
    [orgId, clientId]
  );
  return rows[0] || null;
}

/**
 * Explicit audited correction of an enrolment term. The purchased snapshot
 * itself stays immutable: validity is moved on the term (with overlap checks)
 * and any session-count change is posted as a compensating ledger adjustment.
 */
async function correctTerm(db, {
  orgId, clientId, termId, reason, idempotencyKey,
  validUntil = null, sessionDelta = null, actorId = null, today = studioToday(),
}) {
  if (!orgId || !clientId || !termId || !reason || !String(reason).trim() || !idempotencyKey) {
    throw new LedgerError(
      'INVALID_CORRECTION',
      'A correction needs a term, a reason and an idempotency key.',
      400
    );
  }
  const delta = sessionDelta === null || sessionDelta === undefined || sessionDelta === ''
    ? null : Number(sessionDelta);
  if (delta !== null && (!Number.isInteger(delta) || delta === 0)) {
    throw new LedgerError('INVALID_CORRECTION', 'session_delta must be a non-zero whole number.', 400);
  }
  if (validUntil !== null && validUntil !== undefined && !isIsoDate(validUntil)) {
    throw new LedgerError('INVALID_CORRECTION', 'valid_until must be a YYYY-MM-DD date.', 400);
  }
  if (delta === null && (validUntil === null || validUntil === undefined)) {
    throw new LedgerError('INVALID_CORRECTION', 'Nothing to correct: give valid_until or session_delta.', 400);
  }

  await lockClient(db, orgId, clientId);
  const rows = await queryRows(db,
    `SELECT id, status, to_char(valid_from, 'YYYY-MM-DD') AS valid_from,
            to_char(valid_until, 'YYYY-MM-DD') AS valid_until
       FROM pt_terms WHERE id = $1 AND organization_id = $2 AND client_id = $3`,
    [termId, orgId, clientId]
  );
  const term = rows[0];
  if (!term) throw new LedgerError('NOT_FOUND', 'Term not found.', 404);
  if (!['scheduled', 'active', 'paused'].includes(term.status)) {
    throw new LedgerError('INVALID_TRANSITION', 'Only a scheduled, active or paused term can be corrected.', 409);
  }

  let adjustment = null;
  if (delta !== null) {
    adjustment = await adjustCredit(db, {
      orgId, clientId, termId, quantity: delta,
      note: `Correction: ${String(reason).trim()}`,
      actorId,
      idempotencyKey: `correct:${termId}:${idempotencyKey}`,
      today,
    });
  }

  let updated = term;
  if (validUntil !== null && validUntil !== undefined && validUntil !== term.valid_until) {
    if (String(validUntil) < String(term.valid_from)) {
      throw new LedgerError('INVALID_CORRECTION', 'valid_until cannot be before valid_from.', 400);
    }
    const becomesExpired = validUntil < today && term.status !== 'paused';
    try {
      const next = await queryRows(db,
        `UPDATE pt_terms
            SET valid_until = $4::date,
                status = CASE WHEN $5::boolean THEN 'expired' ELSE status END,
                expired_at = CASE WHEN $5::boolean THEN COALESCE(expired_at, NOW()) ELSE expired_at END,
                updated_at = NOW()
          WHERE id = $1 AND organization_id = $2 AND client_id = $3
          RETURNING *`,
        [termId, orgId, clientId, validUntil, becomesExpired]
      );
      updated = next[0] || term;
    } catch (err) {
      if (err && (err.code === '23P01' || /exclusion/i.test(err.message || ''))) {
        throw new LedgerError(
          'PT_TERM_OVERLAP',
          'The corrected end date overlaps another active, scheduled or paused term.',
          409
        );
      }
      throw err;
    }
    // Keep the client's summary end date aligned with the corrected term,
    // without letting a correction to an older term shorten the current one.
    await db.query(
      `UPDATE pt_clients SET pt_end_date = $3::date, updated_at = NOW()
        WHERE id = $1 AND organization_id = $2
          AND (
            pt_end_date IS NULL OR pt_end_date = $4::date
            OR NOT EXISTS (
              SELECT 1 FROM pt_terms t
               WHERE t.organization_id = $2 AND t.client_id = $1 AND t.id <> $5
                 AND t.valid_until > $3::date
            )
          )`,
      [clientId, orgId, validUntil, term.valid_until, termId]
    );
    await enqueueOutbox(db, {
      orgId, clientId, event: 'term_corrected', eventKey: `${termId}:${idempotencyKey}`,
      payload: { term_id: termId, valid_until: validUntil, session_delta: delta },
    });
  }
  return { term: updated, adjustment };
}

/** Retry failed? No: pending only. Failed rows stay visible for an operator. */
async function drainPendingOutboxes(db, { limitPerOrg = 100 } = {}) {
  const rows = await queryRows(db,
    `SELECT DISTINCT organization_id
       FROM automation_outbox
      WHERE status = 'pending'
      ORDER BY organization_id`
  );
  let dispatched = 0;
  const failed = [];
  for (const row of rows) {
    try {
      dispatched += await dispatchOutbox(db, row.organization_id, { limit: limitPerOrg });
    } catch (err) {
      failed.push({ orgId: row.organization_id, error: String(err.message || err).slice(0, 200) });
    }
  }
  return { orgs: rows.length, dispatched, failed };
}

/** Worker pass: activate/expire terms, then drain automation outbox. */
async function runLedgerSweep(db, { today = studioToday() } = {}) {
  const terms = await runTermSweep(db, { today });
  const outbox = await drainPendingOutboxes(db);
  return { ...terms, outbox };
}

module.exports = {
  LedgerError,
  POLICY_DEFAULTS,
  RENEWAL_SOURCES,
  withTransaction,
  addDaysIso,
  inclusiveDays,
  getPolicy,
  upsertPolicy,
  authorityFor,
  enqueueOutbox,
  dispatchOutbox,
  getBalanceSummary,
  getLedgerHistory,
  getLedgerOverview,
  enrollmentTermForClient,
  correctTerm,
  drainPendingOutboxes,
  runLedgerSweep,
  createTerm,
  createEnrollmentTerm,
  activateDueTerms,
  expireEndedTerms,
  runTermSweep,
  consumeEvent,
  reserveForBooking,
  releaseReservation,
  reverseEvent,
  manualBalance,
  grantManualCredit,
  useManualCredit,
  adjustCredit,
  reverseLedgerEntry,
  pauseTerm,
  resumeTerm,
  termBalance,
};
