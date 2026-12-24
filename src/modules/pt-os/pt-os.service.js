const pool = require('../../db/pool');
const { today: studioToday, todayShortDay: studioShortDay } = require('../../lib/appTime');
const { hasPtTermSql } = require('../../lib/ptTerm');
const sessionBalance = require('./session-balance.service');

async function getBalanceSheet(scope = {}) {
  const params = [scope.orgId];
  const whereSql = 'AND c.organization_id = $1';
  const { rows } = await pool.query(`
    SELECT c.id, c.client_id, c.unique_id, c.name, c.mobile, c.email, c.photo_url,
           c.weight, c.emergency_contact,
           c.trainer_name,
           c.package_type, c.final_amount, c.paid_amount, c.balance_amount,
           c.pt_end_date, (c.pt_end_date - CURRENT_DATE) AS days_left,
           c.status,
           CASE
             WHEN c.balance_amount > 0 AND c.pt_end_date < CURRENT_DATE THEN 'OVERDUE'
             WHEN c.balance_amount > 0 THEN 'DUE'
             ELSE 'CLEAR'
           END AS due_status,
           c.monthly_pt_amount, c.trainer_commission,
           COALESCE(pp.total_incentives, 0) AS total_earned_commission
    FROM pt_clients c
    LEFT JOIN (
      SELECT client_id, SUM(incentive_amt) AS total_incentives
      FROM pt_payments
      WHERE deleted_at IS NULL
        AND organization_id = $1
      GROUP BY client_id
    ) pp ON pp.client_id = c.id
    WHERE c.deleted_at IS NULL
      ${whereSql}
    ORDER BY c.balance_amount DESC NULLS LAST
  `, params);
  return rows;
}

/**
 * The studio's PT clients, optionally filtered.
 *
 * ── Why the filters exist ───────────────────────────────────────────────────
 *
 * `search`, `status`, `dues`, `limit`, `offset` and `includeDeleted` are
 * inherited from GET /api/clients, the retired second surface over this same
 * table. Its callers pass them today — the command palette searches, the
 * finance pages ask for 2000 rows, several pages ask for status 'active' — so
 * dropping them on the way across would have been a silent functional
 * regression dressed up as a consolidation. They are applied here rather than
 * left to the frontend because "fetch everything and filter in the browser" is
 * what the limit exists to prevent.
 *
 * Unfiltered behaviour is unchanged: no options still returns every
 * non-deleted client, which is what the All Clients page relies on.
 */
function clientFilters(scope = {}, opts = {}) {
  const where = ['TRUE'];
  const params = [];

  // Soft-deleted rows stay hidden unless explicitly asked for, which only an
  // operator view does.
  if (!opts.includeDeleted) where.push('c.deleted_at IS NULL');

  params.push(scope.orgId);
  where.push(`c.organization_id = $${params.length}`);
  if (opts.search && String(opts.search).trim()) {
    params.push(`%${String(opts.search).trim()}%`);
    const p = params.length;
    where.push(`(c.name ILIKE $${p} OR c.trainer_name ILIKE $${p} OR c.unique_id ILIKE $${p}
      OR c.mobile ILIKE $${p} OR c.client_id ILIKE $${p} OR c.email ILIKE $${p})`);
  }
  if (opts.status) {
    params.push(opts.status);
    where.push(`c.status = $${params.length}`);
  }
  if (opts.dues === '1' || opts.dues === true) {
    where.push('c.balance_amount > 0');
  }
  // The list's Expired pill means "the term has ended", which is the status
  // OR a past end date — the sweep that flips status runs later. Expressed as
  // an explicit option rather than folded into `status` so existing callers
  // of status=expired keep their exact meaning.
  if (opts.expired === true) {
    where.push(`(c.status = 'expired' OR COALESCE(CASE
      WHEN c.pt_end_date IS NULL OR c.pt_end_date::TEXT = '' THEN NULL
      ELSE c.pt_end_date::DATE
    END, CURRENT_DATE) < CURRENT_DATE)`);
  }

  return { where, params };
}

async function getActiveClients(scope = {}, opts = {}) {
  const { where, params } = clientFilters(scope, opts);
  const page = pageClause(opts.limit, opts.offset, params.length);
  const { rows } = await pool.query(`
    SELECT c.id, c.unique_id, c.client_id, c.name, c.gender, c.mobile, c.email,
           c.photo_url, c.dob, c.weight, c.notes, c.address, c.emergency_contact,
           c.trainer_id, c.trainer_name,
           c.sessions_per_week, c.preferred_training_days,
           c.package_type, c.base_amount, c.discount, c.final_amount,
           c.paid_amount, c.balance_amount, c.joining_date,
           c.duration_months, c.pt_start_date, c.pt_end_date,
           -- Term-aware balance, same definition as GET /clients/:id (see the
           -- canonical comment there): fee is current-term, paid is lifetime
           -- minus closed terms. Stored balance_amount mixes the two and
           -- understates renewed clients — the list must not read it.
           GREATEST(COALESCE(c.final_amount, 0) - GREATEST(COALESCE(c.paid_amount, 0) - COALESCE(prior.paid, 0), 0), 0) AS current_term_balance,
           CASE
             WHEN c.pt_end_date IS NOT NULL AND c.pt_end_date::TEXT != ''
             THEN c.pt_end_date::DATE - CURRENT_DATE
             ELSE NULL
           END AS days_left,
           c.status, ${hasPtTermSql('c')} AS has_pt_term,
           c.monthly_pt_amount, c.trainer_commission,
           COALESCE(pp.total_incentives, 0) AS total_earned_commission
    FROM pt_clients c
    LEFT JOIN (
      SELECT client_id, SUM(incentive_amt) AS total_incentives
      FROM pt_payments
      WHERE deleted_at IS NULL
        AND organization_id = $1
      GROUP BY client_id
    ) pp ON pp.client_id = c.id
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(s.amount_paid), 0) AS paid
      FROM pt_client_subscriptions s
      WHERE s.client_id = c.id
        AND s.start_date IS NOT NULL
        AND c.pt_start_date IS NOT NULL
        AND s.start_date < c.pt_start_date
    ) prior ON TRUE
    WHERE ${where.join(' AND ')}
    ORDER BY c.name, c.id${page.sql}
  `, [...params, ...page.params]);
  return rows;
}

/**
 * How many rows the same filters match, ignoring LIMIT/OFFSET.
 *
 * The list response used to report `total: rows.length`, which is only the
 * truth when nothing was paged. A paginated list needs the count the page is
 * a slice of.
 */
async function countActiveClients(scope = {}, opts = {}) {
  const { where, params } = clientFilters(scope, opts);
  const { rows } = await pool.query(
    `SELECT COUNT(*)::INT AS total FROM pt_clients c WHERE ${where.join(' AND ')}`,
    params
  );
  return rows[0]?.total ?? 0;
}

/**
 * The roster KPIs the list header shows, over the WHOLE studio.
 *
 * They were computed in the browser from the full client array. Once the list
 * is paged, that array is one page, so the totals would silently become
 * "totals of the first fifty". Same definitions as the list (term-aware
 * balance) and as the old client-side reduce (lifetime paid_amount), scoped
 * to one organization.
 */
async function getClientSummary(scope = {}) {
  const { rows: [row] } = await pool.query(`
    SELECT
      COUNT(*)::INT AS total,
      COALESCE(SUM(c.final_amount), 0) AS revenue,
      COALESCE(SUM(c.paid_amount), 0) AS paid,
      COALESCE(SUM(GREATEST(
        COALESCE(c.final_amount, 0)
          - GREATEST(COALESCE(c.paid_amount, 0) - COALESCE(prior.paid, 0), 0), 0)), 0) AS balance,
      -- Same "active" the row badge shows: status active AND the term has not
      -- ended. The CASE keeps an empty end date from being cast to DATE.
      COUNT(*) FILTER (
        WHERE c.status = 'active'
          AND COALESCE(CASE
            WHEN c.pt_end_date IS NULL OR c.pt_end_date::TEXT = '' THEN NULL
            ELSE c.pt_end_date::DATE - CURRENT_DATE
          END, 0) >= 0
      )::INT AS active_count
    FROM pt_clients c
    LEFT JOIN LATERAL (
      SELECT COALESCE(SUM(s.amount_paid), 0) AS paid
      FROM pt_client_subscriptions s
      WHERE s.client_id = c.id
        AND s.start_date IS NOT NULL
        AND c.pt_start_date IS NOT NULL
        AND s.start_date < c.pt_start_date
    ) prior ON TRUE
    WHERE c.deleted_at IS NULL
      AND c.organization_id = $1
  `, [scope.orgId]);

  return {
    total: row?.total ?? 0,
    revenue: Number(row?.revenue ?? 0),
    paid: Number(row?.paid ?? 0),
    balance: Number(row?.balance ?? 0),
    active_count: row?.active_count ?? 0,
  };
}

/**
 * LIMIT/OFFSET, applied only when the caller actually asked for a page.
 *
 * Absent means NO limit, which is what this function has always done and what
 * the All Clients page depends on — a studio with 600 clients must not
 * silently see 500. The retired endpoint defaulted to 500 whether or not
 * anyone asked, and that implicit truncation is not worth inheriting.
 *
 * The ceiling is 2000 rather than the old 1000 because the finance pages ask
 * for exactly 2000 today; clamping them to 1000 would have been the same
 * silent truncation from the other direction.
 */
function pageClause(limit, offset, alreadyBound) {
  if (limit === undefined || limit === null || limit === '') return { sql: '', params: [] };
  const capped = Math.min(Math.max(parseInt(limit, 10) || 500, 1), 2000);
  return {
    sql: ` LIMIT $${alreadyBound + 1} OFFSET $${alreadyBound + 2}`,
    params: [capped, clampOffset(offset)],
  };
}

async function getDashboardStats(scope = {}) {
  // Tenant scope: filter every aggregate to the caller's org. $1 is the org
  // id; bare `organization_id` for single-table queries, aliased
  // `c.organization_id` for the trainer/client join.
  const orgParams = [scope.orgId];
  const orgBare = ' AND organization_id = $1';

  const { rows: [totals] } = await pool.query(`
    SELECT
      COUNT(*) FILTER (WHERE status = 'active' AND pt_start_date IS NOT NULL)::INT AS active_pt_clients,
      COUNT(*) FILTER (WHERE status = 'expired')::INT AS expired_clients,
      COUNT(*) FILTER (WHERE balance_amount > 0)::INT AS clients_with_balance,
      -- Owed AND past the end of the package they owe it for. "Pending" and
      -- "overdue" are different sentences to say to somebody on the phone.
      COUNT(*) FILTER (
        WHERE balance_amount > 0
          AND pt_end_date IS NOT NULL
          AND pt_end_date::DATE < CURRENT_DATE
      )::INT AS overdue_clients,
      COALESCE(SUM(trainer_commission) FILTER (WHERE status = 'active' AND pt_start_date IS NOT NULL), 0) AS total_monthly_commission,
      COALESCE(SUM(balance_amount), 0) AS total_outstanding
    FROM pt_clients
    WHERE deleted_at IS NULL${orgBare}
  `, orgParams);

  // ISSUE-005: use actual collected payments (pt_payments) for current-month
  // revenue, not the contracted monthly_pt_amount from pt_clients.
  const { rows: [revenueRow] } = await pool.query(`
    SELECT COALESCE(SUM(amount), 0) AS total_monthly_pt_revenue
    FROM pt_payments
    WHERE date >= date_trunc('month', CURRENT_DATE)
      AND date < date_trunc('month', CURRENT_DATE) + INTERVAL '1 month'
      AND deleted_at IS NULL${orgBare}
  `, orgParams);
  totals.total_monthly_pt_revenue = revenueRow.total_monthly_pt_revenue;

  // What actually came in today. Same source as the monthly figure above —
  // pt_payments, the money that was collected — rather than the contracted
  // amounts on pt_clients, which are what was promised.
  const { rows: [todayRow] } = await pool.query(`
    SELECT COALESCE(SUM(amount), 0) AS collected, COUNT(*)::INT AS payments
    FROM pt_payments
    WHERE date = CURRENT_DATE AND deleted_at IS NULL${orgBare}
  `, orgParams);
  totals.today_collected = todayRow.collected;
  totals.today_payments = todayRow.payments;

  // The per-coach breakdown (active clients / revenue / commission per
  // trainer profile) went with the multi-coach model. It was also unscoped:
  // the org filter sat only in the LEFT JOIN, so the WHERE clause listed every
  // active trainer on the platform, by name, to every studio.

  const { rows: revenueTrend } = await pool.query(`
    SELECT
      TO_CHAR(DATE_TRUNC('month', date), 'Mon YYYY') AS label,
      DATE_TRUNC('month', date)::DATE AS month,
      COALESCE(SUM(amount), 0) AS revenue,
      COALESCE(SUM(incentive_amt), 0) AS incentives
    FROM pt_payments
    WHERE date >= DATE_TRUNC('month', CURRENT_DATE - INTERVAL '5 months')
      AND deleted_at IS NULL${orgBare}
    GROUP BY DATE_TRUNC('month', date)
    ORDER BY month ASC
  `, orgParams);

  // A studio with no active or expired terms is either brand new or still
  // enrolling its first client. Only then does the setup checklist need a
  // count of what is already done; an established studio pays nothing for it.
  const setup = totals.active_pt_clients === 0 && totals.expired_clients === 0
    ? await getSetupProgress(scope)
    : null;

  return { ...totals, revenueTrend, setup };
}

/**
 * First-run setup progress, one row.
 *
 * The dashboard's setup card used to be three static instructions. It can now
 * say which of them the studio has already finished:
 *
 *   clients_added    every non-deleted client, enrolled or not
 *   intake_complete  a client with a completed Informed Consent AND a
 *                    submitted/reviewed PAR-Q (drafts do not count)
 *   plan_assigned    a client with an active workout assignment
 *
 * Deliberately a count, not a boolean: a studio with two clients may have
 * finished intake for one of them, and the card should still show that step
 * as done. `intake_complete` means the paperwork was submitted, not that the
 * PAR-Q cleared — a blocked PAR-Q is a medical-clearance task, not missing
 * intake, and the Screening gaps card already names it.
 *
 * Set-based rather than a per-client loop: the same definitions the client
 * journey uses (completed consent, non-draft PAR-Q, active assignment), so
 * the checklist and the client record cannot disagree about "done".
 */
async function getSetupProgress(scope = {}) {
  const { rows: [setup] } = await pool.query(`
    SELECT
      COUNT(*)::INT AS clients_added,
      COUNT(*) FILTER (
        WHERE EXISTS (
          SELECT 1 FROM pt_informed_consents ic
           WHERE ic.client_id = c.id
             AND ic.organization_id = c.organization_id
             AND ic.status = 'completed'
        )
        AND EXISTS (
          SELECT 1 FROM pt_parq_forms f
           WHERE f.client_id = c.id
             AND f.organization_id = c.organization_id
             AND f.deleted_at IS NULL
             AND COALESCE(f.status, 'submitted') <> 'draft'
        )
      )::INT AS intake_complete,
      COUNT(*) FILTER (
        WHERE EXISTS (
          SELECT 1 FROM workout_assignments wa
           WHERE wa.client_id = c.id
             AND wa.organization_id = c.organization_id
             AND wa.status = 'active'
        )
      )::INT AS plan_assigned
    FROM pt_clients c
    WHERE c.deleted_at IS NULL
      AND c.organization_id = $1
  `, [scope.orgId]);
  return setup;
}

/**
 * syncClientAssignments — keep a client's programmes in step with the client.
 *
 * `workout_assignments.status` was write-once until migration 197: the INSERT
 * set 'active' and nothing ever moved it, so 28 of production's 53 active
 * assignments belonged to somebody who was expired, pending or soft-deleted.
 * A client kept being rostered by the programme they were last on, and every
 * read filtering `status = 'active'` was filtering on a constant.
 *
 * Called wherever a client's status changes. Derives the target state from
 * the client row rather than from the caller's intent, so it is idempotent
 * and cannot disagree with 197's backfill — the rule is written once, here.
 *
 *   client soft-deleted        → cancelled
 *   client not active          → paused    (from active only)
 *   client active              → active    (from paused only)
 *
 * Only active ↔ paused moves automatically. 'completed' and 'cancelled' are
 * terminal: a programme somebody finished or a deleted client's plan is not
 * resurrected by a status edit. The one way out of a terminal state is an
 * explicit re-assignment, which the upsert in routes/workouts.js handles.
 *
 * Safe to call when nothing changes — it rewrites no row whose status is
 * already right, so it costs one statement and no writes in the common case.
 */
async function syncClientAssignments(clientId) {
  if (!clientId) return 0;
  const { rowCount } = await pool.query(
    `UPDATE workout_assignments a
        SET status = CASE
              WHEN c.deleted_at IS NOT NULL          THEN 'cancelled'
              WHEN c.status IS DISTINCT FROM 'active' THEN 'paused'
              ELSE 'active'
            END,
            updated_at = NOW()
       FROM pt_clients c
      WHERE c.id = a.client_id
        AND a.client_id = $1
        AND (
          (c.deleted_at IS NOT NULL AND a.status IN ('active', 'paused'))
          OR (c.deleted_at IS NULL AND c.status IS DISTINCT FROM 'active' AND a.status = 'active')
          OR (c.deleted_at IS NULL AND c.status = 'active' AND a.status = 'paused')
        )`,
    [clientId]
  );
  return rowCount;
}

/**
 * expireEndedTerms — move every client whose PT term has ended to 'expired'.
 *
 * Nothing did this. The daily automation sweep sends the "membership expired"
 * message the day after a term ends, but it never changed the client, so a
 * client whose last day had passed stayed 'active' indefinitely: counted as
 * active on the dashboard and in campaign audiences, and — because
 * syncClientAssignments only runs when something edits the client — still on
 * their programme. Production had five such clients when this was written.
 *
 * The rule, in one statement so it is atomic and idempotent:
 *   active AND not deleted AND pt_end_date < the studio's today → expired.
 * The end date is the term's LAST day, so a term ending today is still live
 * today (the same reading membershipExpiredYesterday uses for its message).
 * 'pending', 'frozen' and anything else is left alone: only a running term
 * can run out. Money, dates and history are not touched — this writes status
 * and updated_at only, and renewing or re-enrolling makes the client active
 * again.
 *
 * Then every expired client's active programmes are paused through the same
 * rule syncClientAssignments applies — including any left active by an earlier
 * path that changed status without syncing. Renew and UPI renewal resume them.
 *
 * Platform-wide by design (a worker job with no request): it returns ids
 * only, reads nothing back to anyone, and each row's change depends on that
 * row alone, so no studio can affect another's.
 *
 * @param {object} [opts]
 * @param {string} [opts.today] 'YYYY-MM-DD'; defaults to the studio's today
 * @returns {Promise<{ expired: number, paused: number, clientIds: string[] }>}
 */
async function expireEndedTerms({ today = studioToday() } = {}) {
  const { rows } = await pool.query(
    `UPDATE pt_clients
        SET status = 'expired', updated_at = NOW()
      WHERE deleted_at IS NULL
        AND status = 'active'
        AND pt_end_date IS NOT NULL
        AND pt_end_date < $1::date
      RETURNING id`,
    [today]
  );
  const { rowCount: paused } = await pool.query(
    `UPDATE workout_assignments a
        SET status = 'paused', updated_at = NOW()
       FROM pt_clients c
      WHERE c.id = a.client_id
        AND c.deleted_at IS NULL
        AND c.status = 'expired'
        AND a.status = 'active'`
  );
  await sessionBalance.expireTermBalances(pool, { today });
  await require('./pt-ledger.service').runTermSweep(pool, { today });
  return { expired: rows.length, paused, clientIds: rows.map((r) => r.id) };
}

/**
 * expireEndedAssignments — close a programme whose end date has passed.
 *
 * end_date was written when the block was assigned and never read again. An
 * eight-week plan assigned in October stayed `active` in December, so the
 * trainer's analytics screen kept reporting it as the current programme and
 * counted every day after the block as a missed session. The member app was
 * already right (it checks isLive); the trainer-side reads were not.
 *
 * The end date is the LAST day of the block, so a block ending today is still
 * live today. Only `active` rows move; paused, completed and cancelled are
 * left alone, and the row keeps its history.
 *
 * @param {object} [opts]
 * @param {string} [opts.today] 'YYYY-MM-DD'; defaults to the studio's today
 * @returns {Promise<number>} assignments completed
 */
async function expireEndedAssignments({ today = studioToday() } = {}) {
  const { rowCount } = await pool.query(
    `UPDATE workout_assignments
        SET status = 'completed',
            retired_at = COALESCE(retired_at, NOW()),
            retire_reason = COALESCE(retire_reason, 'plan ended'),
            updated_at = NOW()
      WHERE status = 'active'
        AND end_date IS NOT NULL AND end_date < $1::date`,
    [today]
  );
  return rowCount || 0;
}

/**
 * getTodayRoster — THE canonical answer to "who is training today".
 *
 * One rule, one query, two callers: GET /workout-log/today serialises it
 * directly, and getOpsSummary's programme panel is derived from it.
 *
 * It used to be two. This query lived in workout-log.routes.js while
 * getOpsSummary carried its own today_unscheduled query next door, and the two
 * encoded the same business rule differently — which is not a hypothetical
 * risk, it is what had already happened. Measured against production before
 * merging them, the ops copy was missing three predicates this one has:
 *
 *   assignment date window   start_date <= today <= end_date
 *   client status            c.status = 'active'
 *   trainer ownership        a non-admin sees only their own clients
 *
 * Four of the six rows that panel returned were clients whose status is not
 * active. The other two gaps were latent rather than live, which is worse: a
 * dated assignment or a trainer login would have exposed them with no warning.
 *
 * Lives in the service rather than the adapter because that is where SQL
 * belongs — see architecture.layering.convention.test.js, whose budget for
 * workout-log.routes.js drops by one with this move.
 *
 * Returns { date, dow, dayToken, rows }. Callers shape their own response.
 */
/**
 * Parse pt_clients.preferred_workout_time in whichever format the enrolment
 * form wrote it. `alias` is the pt_clients alias in the calling query.
 *
 * The dropdown writes '6:00 AM' while its custom field is an <input
 * type="time"> that writes '06:00'. As strings, '1:00 PM' < '5:00 AM' — the
 * afternoon slot sorts before the dawn one — and slicing five characters off
 * '5:00 AM' yields '5:00 '. Anything matching neither shape — including an
 * out-of-range hour or minute — becomes NULL so it sorts last rather than
 * corrupting the order of the rows around it or failing the whole read.
 */
function preferredWorkoutTime(alias) {
  return `
    CASE
      WHEN ${alias}.preferred_workout_time ~* '^(0?[1-9]|1[0-2]):[0-5][0-9]\\s*(AM|PM)$'
        THEN to_timestamp(trim(${alias}.preferred_workout_time), 'HH12:MI AM')::time
      WHEN ${alias}.preferred_workout_time ~ '^([01]?[0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9])?$'
        THEN ${alias}.preferred_workout_time::time
      ELSE NULL
    END`;
}

async function getTodayRoster({ date, scope = {} } = {}) {
  const d = (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) ? date : studioToday();
  // ISO weekday: Postgres ISODOW gives Monday=1, matching
  // workout_exercises.day_of_week and the WEEKDAYS array above.
  const { rows: dowRows } = await pool.query('SELECT EXTRACT(ISODOW FROM $1::date)::int AS dow', [d]);
  const dow = dowRows[0].dow;

  // 'Mon' … 'Sun', the literal tokens the enrolment form stores in
  // preferred_training_days. Derived from the requested date rather than from
  // "now", so ?date= still works.
  const dayToken = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][dow - 1];

  const params = [d, dow, dayToken];
  // $4 is the org. Each source carries its own org column, so the filter is
  // applied per-source inside the union rather than once at the end —
  // otherwise a foreign row could enter the candidate set and be deduplicated
  // against a local one.
  params.push(scope.orgId);

  // The same parser, now for the outer client row. The programme arm names a
  // weekday and carries no hour, so a programmed client fell out of clock order
  // and "Today's Session" had no time to show even when the client's saved
  // preferred_workout_time said exactly when they arrive. Booked time still
  // wins; the saved preference is only a fallback.
  const PREFERRED_TIME = preferredWorkoutTime('c2');
  const ROSTER_PREFERRED_TIME = preferredWorkoutTime('c');

  const { rows } = await pool.query(
    `WITH candidates AS (
       -- Booked: a real appointment, already a TIME column.
       SELECT s.client_id,
              s.start_time       AS start_time,
              1                  AS source_rank
         FROM pt_sessions s
        WHERE s.session_date = $1::date
          AND s.deleted_at IS NULL
          AND s.status <> 'cancelled'
          AND s.organization_id = $4

       UNION ALL

       -- Programme: the plan prescribes this weekday. No time — a plan says
       -- which day, never which hour.
       SELECT wa.client_id, NULL::time, 2
         FROM workout_assignments wa
         JOIN workout_plans wp ON wp.id = wa.workout_plan_id
         -- The client has to be live too, not just the assignment.
         --
         -- This arm checked the ASSIGNMENT's status and dates and nothing
         -- about the person it belongs to, so a client whose package expired
         -- kept being rostered by the programme they were last on. Eleven of
         -- production's twenty-two non-active clients hold an active
         -- assignment — nothing retires the assignment when the package ends —
         -- so this was most of them.
         --
         -- Same rule the enrolment arm below already applies: both are the
         -- system INFERRING that someone is coming in, and an inference about
         -- a client who is no longer active is just wrong. A booked slot is
         -- deliberately exempt — somebody scheduled that appointment on
         -- purpose, and making a real booking vanish because a package lapsed
         -- mid-renewal is the worse failure.
         JOIN pt_clients wc ON wc.id = wa.client_id
                           AND wc.deleted_at IS NULL
                           AND wc.status = 'active'
                           -- The term's last day is a training day; the day
                           -- after is not, even in the hour before the
                           -- term-expiry pass has moved the client to expired.
                           AND (wc.pt_end_date IS NULL OR wc.pt_end_date >= $1::date)
        WHERE wa.status = 'active'
          AND wa.start_date <= $1::date
          AND (wa.end_date IS NULL OR wa.end_date >= $1::date)
          AND wa.organization_id = $4

       UNION ALL

       -- Enrolment: the day picker on the enrolment form, which is required,
       -- so every enrolled client has one. Whole-token match — a LIKE would
       -- let 'Thursday-ish' match 'Thu'.
       SELECT c2.id, ${PREFERRED_TIME}, 3
         FROM pt_clients c2
        WHERE c2.deleted_at IS NULL
          AND c2.status = 'active'
          AND (c2.pt_end_date IS NULL OR c2.pt_end_date >= $1::date)
          AND c2.preferred_training_days IS NOT NULL
          AND $3 = ANY(string_to_array(replace(c2.preferred_training_days, ' ', ''), ','))
          AND c2.organization_id = $4
          -- A client on a programme trains on the programme's days, not the
          -- ones ticked at enrolment. The two disagreed (training audit T-2):
          -- Ajeet enrolled for Mon/Wed/Fri on a Saturday-only plan was listed
          -- on Monday, and Start could offer only Saturday's workout. The
          -- enrolment days now speak only for clients with no programme — or
          -- one with nothing in it yet, which cannot say when they train.
          AND NOT EXISTS (
            SELECT 1 FROM workout_assignments ea
             WHERE ea.client_id = c2.id
               AND ea.organization_id = $4
               AND ea.status = 'active'
               AND ea.start_date <= $1::date
               AND (ea.end_date IS NULL OR ea.end_date >= $1::date)
               AND EXISTS (SELECT 1 FROM workout_exercises ee
                            WHERE ee.workout_plan_id = ea.workout_plan_id))
     ),
     -- One row per client. MIN(source_rank) keeps the most specific reason
     -- they are on the list; MIN(start_time) keeps the earliest time any
     -- source gave, and stays NULL when none did.
     roster AS (
       SELECT client_id,
              MIN(start_time)  AS start_time,
              MIN(source_rank) AS source_rank
         FROM candidates
        GROUP BY client_id
     )
     SELECT r.client_id,
            COALESCE(r.start_time, ${ROSTER_PREFERRED_TIME}) AS start_time,
            r.source_rank,
            c.name               AS client_name,
            -- Carried so the AI Coach card can MESSAGE an unbooked client
            -- rather than only link to a list. The roster already joins the
            -- client row, so this costs a column, not a query.
            c.mobile             AS client_mobile,
            c.photo_url          AS client_photo,
            wa.id                AS assignment_id,
            wp.id                AS plan_id,
            wp.name              AS plan_name,
            wa.progress_pct,
            ws.id                AS session_id,
            ws.status            AS session_status,
            -- week 1 only, like every other count of a plan's exercises.
            -- Weeks a trainer has edited have rows of their own, so without
            -- the filter a plan whose week 6 was edited reports Monday twice
            -- over: "8 exercises planned" for a four-exercise day.
            -- The client's CURRENT programme week (training audit T-3): a
            -- week the trainer edited has rows of its own, any other week is
            -- week 1's rows. Counting week 1 regardless showed one number on
            -- the card and logged another. plan_effective_week (migration
            -- 220) is the same rule the lateral pick and the sort below use.
            COALESCE((SELECT COUNT(*) FROM workout_exercises we
                       WHERE we.workout_plan_id = wp.id AND we.day_of_week = $2
                         AND we.week_number = plan_effective_week(wp.id, wa.start_date, $1::date, $2)), 0) AS planned_exercises,
            -- Everything in the programme, any day: 0 is a programme with no
            -- exercises (audit T-9), which the card names rather than
            -- showing an unexplained rest day every day.
            (SELECT COUNT(*) FROM workout_exercises we2 WHERE we2.workout_plan_id = wp.id) AS plan_exercise_total,
            -- Where the client is in the block, NOT held to its length, so a
            -- programme that ran past its last week can say so (audit T-6).
            CASE WHEN wa.start_date IS NULL THEN NULL
                 ELSE (($1::date - wa.start_date) / 7) + 1 END AS programme_week,
            wp.duration_weeks
       FROM roster r
       -- Org-bound again here: the candidate ids are already scoped per source,
       -- and this keeps the outer read from ever resolving a foreign client.
       JOIN pt_clients c ON c.id = r.client_id AND c.deleted_at IS NULL AND c.organization_id = $4
       -- LEFT, not INNER: a client can be on today's roster with no programme
       -- at all, which is the state this endpoint used to make invisible.
       -- LATERAL with LIMIT 1 because two active assignments would otherwise
       -- fan one client into two rows.
       LEFT JOIN LATERAL (
         SELECT a.id, a.workout_plan_id, a.progress_pct, a.start_date
           FROM workout_assignments a
          WHERE a.client_id = r.client_id
            AND a.status = 'active'
            AND a.start_date <= $1::date
            AND (a.end_date IS NULL OR a.end_date >= $1::date)
          -- An assignment that actually prescribes THIS weekday wins, and only
          -- then the most recent one.
          --
          -- Ordering by start_date alone is what made an assigned programme
          -- invisible. A client here commonly holds several active assignments
          -- — an upper/lower split is two, and nothing retires the old plan
          -- when a new one is written — so this LIMIT 1 was choosing between
          -- them on recency, a property that has nothing to do with whether
          -- the chosen plan says anything about today. Pick the one that is
          -- silent on this weekday and the client renders as a rest day while
          -- their actual workout sits in the assignment next to it.
          --
          -- Measured against production before changing it: 26 of 55
          -- programmed client-days across the week resolved to the wrong
          -- assignment and showed as rest days — 8 of 14 on a Tuesday.
          --
          -- The client's current programme week, to match planned_exercises
          -- below, so the row this picks and the count it then displays
          -- cannot disagree.
          ORDER BY (EXISTS (
                     SELECT 1 FROM workout_exercises we
                      WHERE we.workout_plan_id = a.workout_plan_id
                        AND we.day_of_week = $2
                        AND we.week_number = plan_effective_week(a.workout_plan_id, a.start_date, $1::date, $2))) DESC,
                   a.start_date DESC
          LIMIT 1
       ) wa ON TRUE
       LEFT JOIN workout_plans wp ON wp.id = wa.workout_plan_id
       -- Nothing stops a client having two logs on one date, and a plain join
       -- fans them into two rows. Tested against live data, where one client
       -- already has two. An in-progress session wins, so "Resume" points at
       -- the live one.
       LEFT JOIN LATERAL (
         SELECT s.id, s.status
           FROM workout_sessions s
          WHERE s.client_id = r.client_id AND s.session_date = $1::date
            AND s.status <> 'voided'
          ORDER BY (s.status = 'in_progress') DESC, s.created_at DESC
          LIMIT 1
       ) ws ON TRUE
      WHERE TRUE
      -- Clock order. Rest days (nothing prescribed and no booking) sink to the
      -- bottom; among the rest, timed before untimed, then by name so the list
      -- is stable between refreshes.
      ORDER BY
        -- The same programme week here too: otherwise a plan whose current
        -- week alone touches this weekday sorted as a training day while
        -- displaying "0 exercises" — the same disagreement elsewhere.
        (r.source_rank = 2 AND wp.id IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM workout_exercises we
            WHERE we.workout_plan_id = wp.id AND we.day_of_week = $2
              AND we.week_number = plan_effective_week(wp.id, wa.start_date, $1::date, $2))),
        (COALESCE(r.start_time, ${ROSTER_PREFERRED_TIME}) IS NULL),
        COALESCE(r.start_time, ${ROSTER_PREFERRED_TIME}),
        c.name`,
    params
  );
  return { date: d, dow, dayToken, rows };
}

/**
 * The trainer's schedule — the studio's sessions, ascending, in a window.
 *
 * Extracted from GET /pt-os/sessions/my so the Copilot's get_trainer_schedule
 * runs the same read the page runs, not a second query that could drift. The
 * route and the tool differ only in shape and in the `limit` the tool adds.
 */
async function getTrainerSchedule(orgId, { from, to, limit } = {}) {
  const params = [orgId];
  const where = ['s.deleted_at IS NULL', 's.organization_id = $1'];
  if (from) { params.push(from); where.push(`s.session_date >= $${params.length}`); }
  if (to) { params.push(to); where.push(`s.session_date <= $${params.length}`); }

  // A bound is only appended when the caller asks for one, so the page's
  // emitted SQL and parameters stay exactly what they were.
  let limitClause = '';
  if (limit) {
    params.push(Math.min(Math.max(Number(limit) || 1, 1), 100));
    limitClause = `\n    LIMIT $${params.length}`;
  }

  const { rows } = await pool.query(`
    SELECT s.*, c.name AS client_name, c.mobile AS client_mobile
    FROM pt_sessions s
    LEFT JOIN pt_clients c ON c.id = s.client_id AND c.organization_id = s.organization_id
    WHERE ${where.join(' AND ')}
    ORDER BY s.session_date ASC, s.start_time ASC${limitClause}
  `, params);
  return rows;
}

/**
 * Per-trainer session totals for the current month, org-scoped.
 *
 * The definitions (and why completed comes from workout_sessions while booked
 * and missed stay on pt_sessions) are documented at the call site below, where
 * they are returned; this function exists so the Copilot's
 * get_trainer_workload reports the same numbers as the dashboard.
 */
async function getTrainerWorkload(orgId) {
  // The org filter is applied in BOTH CTEs, not only on `t`. Without it a
  // foreign session whose trainer_id happens to match a local trainer is
  // COUNTED against them.
  const bareParams = [orgId];
  const { rows: trainer_sessions } = await pool.query(`
    WITH done AS (
      SELECT trainer_id, COUNT(*)::INT AS completed
        FROM workout_sessions
       WHERE organization_id = $1
         AND client_id IS NOT NULL
         AND status = 'completed'
         AND session_date >= DATE_TRUNC('month', CURRENT_DATE)
         AND session_date <  DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '1 month'
       GROUP BY trainer_id
    ),
    booked AS (
      SELECT
        trainer_id,
        COUNT(*) FILTER (WHERE status = 'scheduled')::INT AS scheduled,
        COUNT(*) FILTER (WHERE status IN ('cancelled','no_show'))::INT AS missed
        FROM pt_sessions
       WHERE organization_id = $1
         AND deleted_at IS NULL
         AND session_date >= DATE_TRUNC('month', CURRENT_DATE)
         AND session_date <  DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '1 month'
       GROUP BY trainer_id
    )
    SELECT
      t.name AS trainer_name,
      COALESCE(d.completed, 0)::INT AS completed,
      COALESCE(b.scheduled, 0)::INT AS scheduled,
      COALESCE(b.missed, 0)::INT AS missed
    FROM trainers t
    LEFT JOIN done d   ON d.trainer_id = t.id
    LEFT JOIN booked b ON b.trainer_id = t.id
    WHERE t.organization_id = $1
      -- Active trainers stay on the list even with nothing to show. A trainer
      -- who has since left still appears if they own sessions this month.
      AND (
        (t.deleted_at IS NULL AND t.status = 'active')
        OR COALESCE(d.completed, 0) > 0
        OR COALESCE(b.scheduled, 0) > 0
        OR COALESCE(b.missed, 0) > 0
      )
    UNION ALL
    SELECT 'Unassigned', COALESCE(d.completed, 0), COALESCE(b.scheduled, 0), COALESCE(b.missed, 0)
      FROM (SELECT 1) one
      LEFT JOIN done d   ON d.trainer_id IS NULL
      LEFT JOIN booked b ON b.trainer_id IS NULL
     WHERE COALESCE(d.completed, 0) + COALESCE(b.scheduled, 0) + COALESCE(b.missed, 0) > 0
    ORDER BY completed DESC, trainer_name
  `, bareParams);
  return trainer_sessions;
}

/**
 * getOpsSummary — powers the "Today's Operations" and "Session Activity"
 * dashboard sections.  Returns:
 *   today_sessions   — id + status for the PT slots booked today
 *   today_unscheduled— clients whose PROGRAMME prescribes today's weekday
 *   today_enrolled   — clients whose ENROLMENT says they train today
 *   renewals_due     — active clients whose pt_end_date is within 7 days
 *   top_dues         — up to 5 clients with the highest outstanding balance
 *   session_stats    — this-month vs last-month completed session counts
 *   trainer_sessions — per-trainer session totals this month
 */
async function getOpsSummary(scope = {}) {
  // Studio-local, not UTC. `toISOString()` here meant the panel showed
  // yesterday's sessions between midnight and 05:30 IST — see src/lib/appTime.js.
  const today = studioToday();
  const todayDay = studioShortDay();   // 'Mon' … 'Sun', matching the enrolment format
  // Tenant scope: $1 is `today` and $2 the org id.
  const orgS = ' AND s.organization_id = $2';   // aliased pt_sessions
  const sessParams = [today, scope.orgId];
  // For queries whose only param is the org id (bare table, $1).
  const orgBare1 = ' AND organization_id = $1';
  const bareParams = [scope.orgId];

  // Today's booked slots, reduced to what the dashboard reads: presence and
  // status. Today's Sessions renders the rows from the roster, which already
  // carries the client, trainer and programme names; joining them again here
  // was a second read of the same day. (`today_unscheduled` still comes from
  // the roster for the same reason.)
  const { rows: today_sessions } = await pool.query(`
    SELECT s.id, s.status
    FROM pt_sessions s
    WHERE s.session_date = $1 AND s.deleted_at IS NULL${orgS}
    ORDER BY COALESCE(s.start_time, '00:00'::TIME)
  `, sessParams);

  // Clients whose PROGRAMME says they train today but who have no booked slot.
  //
  // Derived from getTodayRoster — the SAME rule GET /workout-log/today
  // serialises — rather than from a query of its own. This panel used to carry
  // that second query, and the two drifted exactly as you would expect: the
  // copy here was missing the assignment date window, the client-status check
  // and trainer ownership. Four of the six rows it returned in production were
  // clients whose status is not active.
  //
  // source === 'programme' is the roster's own answer to "why is this client
  // on today's list", and it already means "not booked" — booked outranks
  // programme in the roster's MIN(source_rank). !is_rest_day keeps only the
  // days the plan actually prescribes, which is what this panel has always
  // meant by "says they train today".
  //
  // Shape is unchanged: the roster returns a superset of the fields this panel
  // published, so its consumer (the AI Coach card) sees exactly what it did.
  const roster = await getTodayRoster({ date: today, scope });
  // A completed session today is not "unbooked". A member self-workout writes
  // only workout_sessions — never a pt_sessions row — so source_rank 2
  // ("not booked") stays true after the client has trained, and this panel
  // used to chase them anyway while Today's Sessions said "All done".
  // buildTodayQueue drops completed rows on the client; apply the same rule
  // here so the two cards cannot contradict each other.
  //
  // in_progress still counts as due: getTodayRoster's lateral prefers it over
  // a completed log, so a client mid-session stays on the list.
  const today_unscheduled = roster.rows
    .filter((r) => r.source_rank === 2
      && Number(r.planned_exercises) > 0
      && r.session_status !== 'completed')
    .map((r) => ({
      assignment_id: r.assignment_id,
      client_id: r.client_id,
      client_name: r.client_name,
      client_mobile: r.client_mobile,
      client_photo: r.client_photo,
      plan_id: r.plan_id,
      plan_name: r.plan_name,
      planned_exercises: Number(r.planned_exercises),
      // The saved usual training time, so the coach card can say when this
      // client arrives instead of claiming there is no calendar slot. Null
      // means none was ever set, which is a different answer.
      start_time: r.start_time ? String(r.start_time).slice(0, 5) : null,
    }))
    .sort((a, b) => String(a.client_name || '').localeCompare(String(b.client_name || '')))
    .slice(0, 25);

  // Clients whose ENROLMENT says they train today.
  //
  // The two lists above both assume the studio records its work somewhere the
  // dashboard already looks: an appointment booked into pt_sessions, or a
  // workout plan whose exercises name a weekday. A studio that does neither
  // got "Nothing on today — no booked slots, and no client's programme falls
  // on today" every single day, under a heading naming a day its clients were
  // in fact training on. The panel was not wrong about its own two sources; it
  // was blind to where the answer actually lived.
  //
  // It lives on the client. pt_clients.preferred_training_days is filled at
  // enrolment, where the day picker is a REQUIRED, validated field — so every
  // enrolled client has it — and it is written as the literal string
  // "Mon, Wed, Fri" (the form's `trainingDays.join(', ')`). Until now nothing
  // read it back except the enrolment PDF: the studio was asked which days its
  // client trains, answered, and was then told nobody trains today.
  //
  // Matching strips spaces before splitting so "Mon,Wed" and "Mon, Wed" behave
  // the same, and compares against a three-letter day produced in the studio's
  // own zone (appTime.todayShortDay) rather than the database's locale.
  //
  // The two NOT EXISTS clauses keep a client from appearing twice. A booked
  // slot is more specific than "they usually train Thursdays", and a programme
  // day is more specific than an enrolment preference, so whichever of those
  // exists wins and this list stays the fallback it is meant to be.
  const { rows: today_enrolled } = await pool.query(`
    SELECT
      c.id AS client_id, c.name AS client_name, c.photo_url AS client_photo,
      c.preferred_workout_time, c.preferred_training_days, c.trainer_name
    FROM pt_clients c
   WHERE c.deleted_at IS NULL
     AND c.status = 'active'
     AND c.preferred_training_days IS NOT NULL
     AND $2 = ANY(string_to_array(replace(c.preferred_training_days, ' ', ''), ','))
     AND NOT EXISTS (
       SELECT 1 FROM pt_sessions s
        WHERE s.client_id = c.id AND s.session_date = $1 AND s.deleted_at IS NULL
     )
     -- Same rule as the Today roster (training audit T-2): a client on a
     -- programme with exercises trains on the programme's days, so their
     -- enrolment days no longer put them on today's list.
     AND NOT EXISTS (
       SELECT 1
         FROM workout_assignments a
        WHERE a.client_id = c.id AND a.status = 'active'
          AND a.start_date <= $1::date
          AND (a.end_date IS NULL OR a.end_date >= $1::date)
          AND EXISTS (SELECT 1 FROM workout_exercises we
                       WHERE we.workout_plan_id = a.workout_plan_id)
     )
     AND c.organization_id = $3
   -- Parsed to a real TIME, not sorted as text. The column is free text
   -- holding two formats: the enrolment dropdown writes '6:00 AM' and its
   -- custom field, an <input type="time">, writes '06:00'. As strings
   -- '1:00 PM' < '5:00 AM', so the afternoon slot sorted before the dawn one.
   -- Anything matching neither shape sorts last rather than corrupting the
   -- order of the rows around it.
   ORDER BY
     CASE
       WHEN c.preferred_workout_time ~* '^[0-9]{1,2}:[0-9]{2}\\s*(AM|PM)$'
         THEN to_timestamp(trim(c.preferred_workout_time), 'HH12:MI AM')::time
       WHEN c.preferred_workout_time ~ '^[0-9]{1,2}:[0-9]{2}(:[0-9]{2})?$'
         THEN c.preferred_workout_time::time
       ELSE NULL
     END NULLS LAST,
     c.name
   LIMIT 25
  `, [today, todayDay, scope.orgId]);

  const { rows: renewals_due } = await pool.query(`
    SELECT
      id, name, mobile, trainer_name, package_type, photo_url,
      pt_end_date::TEXT,
      (pt_end_date::DATE - CURRENT_DATE)::INT AS days_left,
      balance_amount,
      monthly_pt_amount
    FROM pt_clients
    WHERE deleted_at IS NULL
      AND status = 'active'
      AND pt_end_date IS NOT NULL
      AND pt_end_date::DATE BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '7 days'${orgBare1}
    ORDER BY pt_end_date ASC
    LIMIT 15
  `, bareParams);

  const { rows: top_dues } = await pool.query(`
    SELECT
      id, name, mobile, trainer_name, balance_amount, photo_url,
      pt_end_date::TEXT,
      CASE WHEN pt_end_date IS NOT NULL AND pt_end_date::DATE < CURRENT_DATE THEN 'overdue' ELSE 'due' END AS due_status
    FROM pt_clients
    WHERE deleted_at IS NULL AND balance_amount > 0${orgBare1}
    ORDER BY balance_amount DESC
    LIMIT 5
  `, bareParams);

  // Sessions TRAINED, not sessions BOOKED.
  //
  // This counted pt_sessions, which is the diary: a trainer books a slot and a
  // row appears with status 'scheduled'. Nothing in the product ever moves
  // that row to 'completed' — finishing a workout PATCHes
  // workout_sessions.status on the workout log, a different table the booking
  // never learns about. So "Done" and "Last month" were counting a status no
  // code path writes, and the card read 0 / 0 next to a real Total no matter
  // how many workouts the studio actually ran.
  //
  // workout_sessions is where the work lands, so that is what is counted. It
  // has no deleted_at — a log is hard-deleted or it exists — and its status is
  // exactly 'in_progress' or 'completed', so Total is genuinely "started this
  // month" and Done is the subset that was finished.
  const { rows: [session_stats] } = await pool.query(`
    SELECT
      -- Abandoned logs (migration 220) were never workouts: an empty log
      -- closed by the sweep must not count as a session this month.
      COUNT(*) FILTER (
        WHERE session_date >= DATE_TRUNC('month', CURRENT_DATE)
          AND session_date <  DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '1 month'
          AND status <> 'abandoned'
      )::INT AS this_month_total,
      COUNT(*) FILTER (
        WHERE session_date >= DATE_TRUNC('month', CURRENT_DATE)
          AND session_date <  DATE_TRUNC('month', CURRENT_DATE) + INTERVAL '1 month'
          AND status = 'completed'
      )::INT AS this_month_completed,
      COUNT(*) FILTER (
        WHERE session_date >= DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '1 month'
          AND session_date <  DATE_TRUNC('month', CURRENT_DATE)
          AND status = 'completed'
      )::INT AS last_month_completed,
      -- Last month up to the SAME day-of-month as today. The dashboard's
      -- month-on-month badge used to compare this month's partial total with
      -- last month's full total, which on the 3rd of a month produced a 450%
      -- swing in a studio that was simply three days in. LEAST caps the
      -- window at the start of this month, so comparing on the 31st of March
      -- against February cannot spill into March.
      COUNT(*) FILTER (
        WHERE session_date >= DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '1 month'
          AND session_date <  LEAST(
            DATE_TRUNC('month', CURRENT_DATE),
            DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '1 month'
              + (EXTRACT(DAY FROM CURRENT_DATE) * INTERVAL '1 day')
          )
          AND status = 'completed'
      )::INT AS last_month_completed_to_date
    FROM workout_sessions
    WHERE TRUE AND client_id IS NOT NULL${orgBare1}
  `, bareParams);

  // Per-trainer totals for the month. The definitions and the reason both
  // CTEs carry the org filter live on getTrainerWorkload, which the Copilot
  // calls too, so the dashboard and the tool cannot report different numbers.
  const trainer_sessions = await getTrainerWorkload(scope.orgId);

  return {
    today_sessions, today_unscheduled, today_enrolled,
    renewals_due, top_dues, session_stats, trainer_sessions,
  };
}

// ── The three endpoints inherited from routes/clients.js ────────────────────
//
// /api/clients and /api/pt-os/clients were two HTTP surfaces over one table.
// Both read pt_clients; the legacy `clients` table they were named after was
// dropped by migration 170 and no code has touched it since. Four of the seven
// endpoints on the old mount duplicated a pt-os one outright (list, get,
// update, delete); these three were the only behaviour that existed nowhere
// else, so they move here and the old mount goes.
//
// They land in the SERVICE rather than in pt-os.routes.js deliberately. That
// adapter carries a SQL-literal budget in architecture.layering.convention.test.js
// which may only ever shrink, and the target architecture puts SQL behind the
// adapter regardless. Three new statements in the handler would have raised the
// debt to move code that already existed.
//
// Every security property of the originals is preserved below rather than
// re-derived — see each function.

/**
 * Resolve a client for an access check, org-scoped.
 *
 * The port of findClientForRequest(). It returns the two fields the callers
 * actually need — existence and whose trainer's client this is — rather than
 * `SELECT *`, because the callers only ever used it to decide 404 vs 403.
 *
 * Null covers both "no such client" and "another studio's client", which is
 * the same answer on purpose: an id belonging to a studio you are not in must
 * be indistinguishable from one that was never there.
 */
async function findClientForAccess(clientId, scope = {}) {
  const params = [clientId];
  let orgClause = '';
  params.push(scope.orgId);
  orgClause = ` AND organization_id = $${params.length}`;
  const { rows } = await pool.query(
    `SELECT id, trainer_id FROM pt_clients WHERE id = $1${orgClause}`,
    params
  );
  return rows[0] || null;
}

/**
 * Search this studio's clients by name, mobile, client id or email.
 *
 * The organization is the only filter and it is always applied: the trainer
 * owns the whole studio, so there is no narrower roster to restrict to, and a
 * request with no organization binds NULL and matches nothing.
 */
async function searchClients({ q, limit = 20, scope = {} }) {
  const term = String(q || '').trim();
  if (!term) return [];

  const capped = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
  const { rows } = await pool.query(
    `SELECT c.*, t.name AS computed_trainer_name
       FROM pt_clients c
       LEFT JOIN trainers t ON t.id = c.trainer_id AND t.organization_id = c.organization_id
      WHERE c.deleted_at IS NULL
        AND c.organization_id = $2
        AND (c.name ILIKE $1 OR c.mobile ILIKE $1 OR c.client_id ILIKE $1 OR c.email ILIKE $1)
      ORDER BY c.created_at DESC
      LIMIT $3`,
    [`%${term}%`, scope.orgId, capped]
  );
  return rows;
}

/**
 * One client's check-in history.
 *
 * No org predicate on attendance_logs, and that is not an omission: the caller
 * has already resolved the client through findClientForAccess, which IS
 * org-scoped, and ref_id is a pt_clients primary key. The tenant boundary is
 * the client, and it is enforced one step earlier — adding
 * `organization_id = $n` here would additionally drop legacy attendance rows
 * whose org was never backfilled, hiding real visits.
 */
async function getClientAttendance(clientId, { limit = 200, offset = 0 } = {}) {
  const { rows } = await pool.query(
    `SELECT id, date, check_in_time, check_out_time, method, status, notes
       FROM attendance_logs
      WHERE ref_id = $1 AND ref_type = 'client'
      ORDER BY date DESC, check_in_time DESC
      LIMIT $2 OFFSET $3`,
    [clientId, clampPage(limit, 200), clampOffset(offset)]
  );
  return rows;
}

/**
 * One client's payment history.
 *
 * pt_payments, not `payments` — the latter is the gym-era ledger and is empty.
 * The column aliases are kept exactly as the old endpoint returned them
 * (method ← payment_method, receipt_no ← payment_ref) because a profile page
 * renders these keys; `plan` stays dropped rather than faked, as there is no
 * package on a pt_payments row. Org scoping is the caller's, as above.
 */
async function getClientPayments(clientId, { limit = 200, offset = 0 } = {}) {
  const { rows } = await pool.query(
    `SELECT id, amount, payment_method AS method, date,
            payment_ref AS receipt_no, notes
       FROM pt_payments
      WHERE client_id = $1 AND deleted_at IS NULL
      ORDER BY date DESC, created_at DESC
      LIMIT $2 OFFSET $3`,
    [clientId, clampPage(limit, 200), clampOffset(offset)]
  );
  return rows;
}

/** Page size, bounded the same way the old endpoints bounded it. */
function clampPage(value, fallback) {
  return Math.min(Math.max(parseInt(value, 10) || fallback, 1), 500);
}

function clampOffset(value) {
  return Math.max(parseInt(value, 10) || 0, 0);
}

/**
 * The check-ins the weekly-insight prompt is built from, for one client.
 *
 * Returns null when the client is not this caller's to read — the route turns
 * that into a 404 before any check-in is fetched, so a trainer cannot probe
 * another studio's client ids and cannot learn that one exists.
 *
 * The check-in read is scoped AGAIN on its own organization_id rather than
 * trusting the client lookup to have covered it. weekly_checkins carries its
 * own column, and a row whose owner disagrees with its client's is exactly the
 * drift a second predicate costs nothing to refuse.
 */
async function getCheckinInsightInputs(clientId, scope = {}, limit = 12) {
  const cParams = [clientId];
  let cOrg = '';
  cParams.push(scope.orgId);
  cOrg = ` AND organization_id = $${cParams.length}`;
  const { rows: clientRows } = await pool.query(
    `SELECT id FROM pt_clients WHERE id = $1 AND deleted_at IS NULL${cOrg}`,
    cParams
  );
  if (!clientRows[0]) return null;

  const wParams = [clientId];
  let wOrg = '';
  wParams.push(scope.orgId);
  wOrg = ` AND organization_id = $${wParams.length}`;
  wParams.push(limit);
  const { rows } = await pool.query(
    `SELECT week_start_date, weight, mood, sleep_hours, water_glasses, workout_count,
            calories_avg, adherence_pct, stress_level, energy_level, soreness_level,
            trainer_notes, client_notes
       FROM weekly_checkins
      WHERE client_id = $1${wOrg}
      ORDER BY week_start_date DESC
      LIMIT $${wParams.length}`,
    wParams
  );
  return rows;
}

/**
 * Every active client's weight journey, from their own recorded measurements.
 *
 * ── Why this reads pt_os_measurements and not pt_clients ───────────────────
 *
 * The Transformations screen used to derive all of this from the client list
 * alone, comparing `weight` against `initial_weight`/`start_weight`. Neither
 * of those columns exists — not on pt_clients, not in any migration — so the
 * comparison was always 0 against 0. "Goal Completion Rate" read 0%
 * permanently, the Start Weight column was permanently "—", and "Top
 * Performer" reduced over a difference that was always zero, which means it
 * returned the FIRST client in the array and printed an arbitrary member's
 * name under a trophy.
 *
 * The real series is pt_assessments — Fitness Testing owns the live body —
 * with pt_os_measurements kept as a legacy fallback for a studio whose
 * history only exists there. One row per test or measuring session, carrying
 * a date and a weight. First and latest of those is a transformation; a
 * single current weight never was.
 *
 * ── Tenancy ────────────────────────────────────────────────────────────────
 *
 * pt_os_measurements deliberately has no organization_id — migration 177
 * records it as a child row reached only through its parent. So the tenant
 * predicate lives on the JOIN to pt_clients, which also scopes the assessment
 * branch, and no reading can be read through a client this caller does not
 * own. There is no path here that touches a reading without that filter.
 */
async function getTransformations(scope = {}) {
  const params = [];
  let orgClause = '';
  params.push(scope.orgId);
  orgClause = ` AND c.organization_id = $${params.length}`;

  const { rows } = await pool.query(
    `WITH readings AS (
       SELECT m.client_id,
              m.weight      AS weight_kg,
              m.assessment_date::timestamptz AS measured_at,
              0 AS src
         FROM pt_assessments m
        WHERE m.weight IS NOT NULL
       UNION ALL
       SELECT m.client_id,
              m.weight_kg,
              m.measured_at,
              1 AS src
         FROM pt_os_measurements m
        WHERE m.weight_kg IS NOT NULL
     ),
     ranked AS (
       SELECT m.client_id,
              m.weight_kg,
              m.measured_at,
              ROW_NUMBER() OVER (PARTITION BY m.client_id
                                 ORDER BY m.measured_at ASC, m.src ASC)  AS first_rn,
              ROW_NUMBER() OVER (PARTITION BY m.client_id
                                 ORDER BY m.measured_at DESC, m.src ASC) AS last_rn,
              COUNT(*)    OVER (PARTITION BY m.client_id)                    AS n
         FROM readings m
         JOIN pt_clients c ON c.id = m.client_id
        WHERE c.deleted_at IS NULL
          AND c.status = 'active'${orgClause}
     )
     SELECT c.id,
            c.client_id,
            c.name,
            c.photo_url,
            c.trainer_name,
            c.created_at,
            f.weight_kg   AS start_weight,
            f.measured_at AS start_measured_at,
            l.weight_kg   AS current_weight,
            l.measured_at AS current_measured_at,
            COALESCE(l.n, 0)::int AS measurement_count
       FROM pt_clients c
       LEFT JOIN ranked f ON f.client_id = c.id AND f.first_rn = 1
       LEFT JOIN ranked l ON l.client_id = c.id AND l.last_rn  = 1
      WHERE c.deleted_at IS NULL AND c.status = 'active'${orgClause}
      ORDER BY c.name ASC`,
    params
  );

  return rows.map((r) => {
    // Two measurements at the same instant are one reading, not a change. A
    // client with a single session has a start and a current that are the same
    // row, and reporting that as "0 kg lost" would put them in the same bucket
    // as somebody who genuinely held their weight for six months.
    const hasSeries = r.measurement_count >= 2
      && r.start_measured_at && r.current_measured_at
      && String(r.start_measured_at) !== String(r.current_measured_at);

    const start = r.start_weight === null ? null : Number(r.start_weight);
    const current = r.current_weight === null ? null : Number(r.current_weight);

    return {
      id: r.id,
      client_id: r.client_id,
      name: r.name,
      photo_url: r.photo_url,
      trainer_name: r.trainer_name,
      created_at: r.created_at,
      measurement_count: r.measurement_count,
      start_weight: hasSeries ? start : null,
      current_weight: current,
      start_measured_at: hasSeries ? r.start_measured_at : null,
      current_measured_at: r.current_measured_at,
      // null, not 0, when there is no series to compare. The screen must be
      // able to tell "no data yet" from "no change", because they mean
      // opposite things to a coach.
      weight_change: hasSeries && start !== null && current !== null
        ? Number((current - start).toFixed(2))
        : null,
    };
  });
}

/**
 * Reopen a completed PT appointment: reverse its ledger consumption (when the
 * client is ledger-authoritative) and return the appointment to scheduled.
 */
async function reopenCompletedSession(db, { orgId, sessionId, actorId = null, reason = null }) {
  const ptLedger = require('./pt-ledger.service');
  const { rows } = await db.query(
    `SELECT id, client_id, status, trainer_id
       FROM pt_sessions
      WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL
      FOR UPDATE`,
    [sessionId, orgId]
  );
  const session = rows[0];
  if (!session) return { notFound: true };
  if (session.status !== 'completed') {
    throw new ptLedger.LedgerError(
      'INVALID_TRANSITION',
      'Only a completed session can be reopened.',
      409
    );
  }
  const authority = await ptLedger.authorityFor(db, { orgId, clientId: session.client_id });
  if (authority === 'ledger') {
    try {
      await ptLedger.reverseEvent(db, {
        orgId, clientId: session.client_id, sourceType: 'pt_session', sourceId: sessionId,
        reason: reason || 'Session completion reopened', actorId,
      });
    } catch (err) {
      if (!(err instanceof ptLedger.LedgerError) || !['NOT_FOUND', 'NOT_CONSUMED'].includes(err.code)) {
        throw err;
      }
    }
  }
  const { rows: updated } = await db.query(
    `UPDATE pt_sessions
        SET status = 'scheduled', completed_at = NULL, updated_at = NOW()
      WHERE id = $1 AND organization_id = $2 AND status = 'completed' AND deleted_at IS NULL
      RETURNING *`,
    [sessionId, orgId]
  );
  return { session: updated[0] || null };
}

module.exports = {
  syncClientAssignments,
  expireEndedTerms,
  expireEndedAssignments,
  reopenCompletedSession,
  getTodayRoster,
  getBalanceSheet,
  getActiveClients,
  countActiveClients,
  getClientSummary,
  findClientForAccess,
  searchClients,
  getClientAttendance,
  getClientPayments,
  getDashboardStats,
  getSetupProgress,
  getOpsSummary,
  getTrainerSchedule,
  getTrainerWorkload,
  getCheckinInsightInputs,
  getTransformations,
};
