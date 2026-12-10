// src/modules/command-center/alerts.service.js
//
// Turns a stream of collector observations into a small number of alerts with
// a lifetime.
//
// ── The problem this solves is noise, not detection ─────────────────────────
//
// The collectors already detect. Each grades itself and writes a sentence
// explaining any non-green status, and Phase 2 spent its effort on making those
// grades honest. So the tempting version of this file is four lines: on every
// tick, insert a row for every card that is not healthy.
//
// That version is worse than nothing. SMTP on this platform has been broken
// continuously since launch. At a 60s tick it would produce 1,440 identical
// rows a day, the Alert Center would open on a wall of them, and an operator
// would stop reading it inside a week — taking the genuine alerts with it.
//
// So everything here is about the LIFECYCLE:
//
//   dedup      one live alert per condition, enforced by a partial unique index
//              rather than by remembering to check first (migration 150)
//   damping    a condition must persist before it opens, and clear before it
//              closes, so a metric sitting on a threshold does not flap
//   escalation warning -> critical updates the alert and re-announces; the
//              reverse updates quietly
//   auto-close a condition that fixes itself closes itself, marked `auto`
//   notify-once  a column, not a promise
//
// ── unavailable is not an alert ─────────────────────────────────────────────
//
// Same rule the console renders by: `unavailable` means the probe could not run
// (Redis not configured, no Docker socket), which is a gap in observability,
// not an outage. Alerting on it would page someone about a box that was never
// wired up. Only warning, timeout and critical open alerts.
'use strict';

const pool = require('../../db/pool');
const logger = require('../../lib/logger');
const { logActivity } = require('../../lib/activityLog');
const { STATUS } = require('./registry');
const snapshot = require('./snapshot.service');
const silences = require('./silences.service');

/** Statuses that constitute a problem. Deliberately excludes UNAVAILABLE. */
const ALERTING = new Set([STATUS.WARNING, STATUS.TIMEOUT, STATUS.CRITICAL]);

/** Ranked so an escalation can be told from a de-escalation. */
const SEVERITY_RANK = { warning: 1, timeout: 2, critical: 3 };

/**
 * Flap damping.
 *
 * Asymmetric on purpose. Opening is cheap to delay by one tick and expensive to
 * get wrong (a 3s probe timeout during a deploy is not an incident). Closing
 * wants more evidence than opening, because an alert that closes on the first
 * green reading and reopens on the next is worse than one that lingers a
 * minute — it re-notifies each time.
 */
const CONSECUTIVE_TO_OPEN = 2;
const CONSECUTIVE_TO_CLEAR = 3;

/**
 * How long a silent fingerprint keeps its counters.
 *
 * Long enough to span several 60s ticks and a rolling deploy; short enough that
 * a collector that is removed does not leave a key behind forever. Transient
 * observation state, not history — history is the alert rows in Postgres.
 */
const STREAK_TTL_MS = 15 * 60 * 1000;

/**
 * Consecutive-observation counters, per fingerprint.
 *
 * Shared across processes via coordination.js rather than held in a Map here.
 * With one counter per instance the damping window silently multiplied by the
 * number of instances — and, worse, `streaks.delete(fingerprint)` after a
 * manual resolve cleared only the memory of the process that served the
 * request, so another instance still holding `bad: 2` would re-open the alert
 * an operator had just closed by hand, on its very next tick.
 *
 * Falls back to in-process counters when Redis is unreachable. Damping is a
 * noise control: losing it costs an early alert, never a missed one.
 */
const streaks = require('./coordination');

/** Human titles. Falls back to the collector name for one registered later. */
const TITLES = {
  runtime: 'Runtime under pressure',
  database: 'Database problem',
  redis: 'Redis problem',
  queues: 'Job queue problem',
  http: 'API requests degraded',
  ai: 'AI routing problem',
  freellmapi: 'FreeLLMAPI gateway problem',
  security: 'Security posture problem',
  smtp: 'Email delivery problem',
};

function titleFor(source) {
  return TITLES[source] ?? `${source} problem`;
}

// ── Channels ────────────────────────────────────────────────────────────────

/** One line, identical on every outbound channel. */
function alertLine(alert) {
  return `[${alert.severity.toUpperCase()}] ${alert.title}`
    + (alert.reason ? ` — ${alert.reason}` : '')
    + ` (${alert.source})`;
}

/**
 * Send the same line to every configured number and report what happened.
 * Each adapter is bounded (providerTimeout) and returns a status rather than
 * throwing; one bad number must not stop the others.
 */
async function sendToNumbers(numbers, text, send) {
  const outcomes = await Promise.allSettled(numbers.map((to) => send({ to, body: text })));
  const statuses = outcomes.map((o) => (o.status === 'fulfilled' ? o.value?.status : 'failed'));
  const sent = statuses.filter((s) => s === 'sent').length;
  if (sent === numbers.length) return `sent to ${sent}`;
  if (sent > 0) return `sent to ${sent}, ${numbers.length - sent} failed`;
  return statuses.every((s) => s === 'not_configured') ? 'not configured' : 'failed';
}

/**
 * Announce an alert.
 *
 * ── The rule that shapes this function ──────────────────────────────────────
 *
 * A channel must never be used to deliver an alert about that channel's own
 * subsystem. Emailing "SMTP is down" is not merely futile — the send fails, and
 * on a platform where a failed send is itself observable it can feed the very
 * condition it was reporting.
 *
 * So in-app is the primary channel and is always attempted: it is a single
 * INSERT on the same pool everything else already needs, so it works whenever
 * anything works, and if Postgres is gone no alerting mechanism would have
 * helped. Email is best-effort on top, and is skipped for smtp alerts.
 *
 * Never throws. A channel failure must not roll back the alert — the row in the
 * table is the durable record, and the console reads it regardless.
 */
async function notify(alert) {
  const results = { inapp: 0, email: 'skipped' };

  try {
    // Every active platform operator. Same lookup the subscription paths use.
    const { rows } = await pool.query(
      `SELECT id FROM users
        WHERE role = 'super_admin' AND is_active = TRUE AND deleted_at IS NULL`,
    );
    for (const u of rows) {
      await pool.query(
        `INSERT INTO notifications (user_id, type, title, body, ref_id, link)
         VALUES ($1, 'system_alert', $2, $3, $4, '/platform')`,
        [u.id, alert.title, alert.reason, alert.id],
      );
      results.inapp += 1;
    }
  } catch (err) {
    logger.warn({ err: err.message, alert: alert.id }, 'alert in-app notify failed');
  }

  // The self-reference guard. An alert ABOUT mail does not go BY mail.
  // It still goes by webhook: if SMTP is the broken thing, the other channel
  // is the one that can still tell somebody.
  if (alert.source === 'smtp') {
    results.email = 'suppressed: the alert is about email delivery';
  } else {
    try {
      const email = require('../../lib/email');
      if (!email.isConfigured()) {
        results.email = 'not configured';
      } else {
        const { rows } = await pool.query(
          `SELECT email FROM users
            WHERE role = 'super_admin' AND is_active = TRUE AND deleted_at IS NULL
              AND email IS NOT NULL`,
        );
        for (const u of rows) {
          await email.sendRaw(
            {
              to: u.email,
              subject: `[${alert.severity.toUpperCase()}] ${alert.title}`,
              html: `<p><strong>${alert.title}</strong></p><p>${alert.reason ?? ''}</p>`
                + `<p>Source: ${alert.source}</p>`,
            },
            { to: u.email, subject: alert.title, kind: 'system_alert' },
          );
        }
        results.email = `sent to ${rows.length}`;
      }
    } catch (err) {
      // Expected on this deployment today — SMTP has never delivered. Warn, do
      // not fail: the in-app notification already landed.
      logger.warn({ err: err.message, alert: alert.id }, 'alert email notify failed');
      results.email = `failed: ${err.message}`;
    }
  }

  // SMS and WhatsApp use the existing Twilio transports, so no credential or
  // gateway is duplicated here: an unset TWILIO_* environment reports
  // "not configured" and the alert row still exists. Push is deliberately not
  // an operator channel — device_tokens are tenant-scoped and the platform
  // console has no mobile shell to receive one.
  results.sms = 'skipped';
  try {
    const { alert_sms_numbers: numbers = [] } = await require('./settings.service').get();
    if (!numbers.length) {
      results.sms = 'not configured';
    } else {
      const { channels } = require('../notifications/notifications.service');
      results.sms = await sendToNumbers(numbers, alertLine(alert), channels.sms);
    }
  } catch (err) {
    logger.warn({ err: err.message, alert: alert.id }, 'alert sms notify failed');
    results.sms = `failed: ${err.message}`;
  }

  results.whatsapp = 'skipped';
  try {
    const { alert_whatsapp_numbers: numbers = [] } = await require('./settings.service').get();
    if (!numbers.length) {
      results.whatsapp = 'not configured';
    } else {
      const { sendText } = require('../../services/whatsappDelivery');
      results.whatsapp = await sendToNumbers(numbers, alertLine(alert), sendText);
    }
  } catch (err) {
    logger.warn({ err: err.message, alert: alert.id }, 'alert whatsapp notify failed');
    results.whatsapp = `failed: ${err.message}`;
  }

  // Outbound webhook (Slack incoming webhook or any compatible receiver).
  // Same rule as email: best-effort, never throws, and the alert row is the
  // durable record regardless of whether this lands.
  results.webhook = 'skipped';
  try {
    const { alert_webhook_url: url } = await require('./settings.service').get();
    if (!url) {
      results.webhook = 'not configured';
    } else {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          // `text` is what Slack renders; the structured fields are there for
          // any receiver that wants to route on severity or source.
          text: alertLine(alert),
          severity: alert.severity,
          source: alert.source,
          title: alert.title,
          reason: alert.reason ?? null,
          alert_id: alert.id,
          at: new Date().toISOString(),
        }),
        signal: AbortSignal.timeout(5_000),
      });
      results.webhook = res.ok ? 'sent' : `failed: HTTP ${res.status}`;
    }
  } catch (err) {
    logger.warn({ err: err.message, alert: alert.id }, 'alert webhook notify failed');
    results.webhook = `failed: ${err.message}`;
  }

  return results;
}

// ── Evaluation ──────────────────────────────────────────────────────────────

/**
 * Resolve the live alert for a fingerprint, if there is one.
 * @returns the resolved row, or null when there was nothing open.
 */
async function autoResolve(fingerprint) {
  const { rows } = await pool.query(
    `UPDATE system_alerts
        SET status = 'resolved', resolved_at = NOW(), resolution = 'auto'
      WHERE fingerprint = $1 AND status <> 'resolved'
      RETURNING *`,
    [fingerprint],
  );
  return rows[0] ?? null;
}

/**
 * Claim the right to announce an alert, atomically.
 *
 * ── The race this closes ───────────────────────────────────────────────────
 *
 * The old sequence was read, act, stamp:
 *
 *     SELECT notified_at ...            -- both passes see NULL
 *     await notify(row)                 -- both email every super admin
 *     UPDATE SET notified_at = NOW()    -- both stamp it, second is a no-op
 *
 * and there are three callers who can be in it at once: the 60s interval in
 * server.js, an operator pressing "Evaluate alerts now", and — once a second
 * API instance exists — the other container's interval. The window is not
 * narrow, either: `notify` writes one row per super admin and then opens an
 * SMTP connection per super admin, so the read-to-stamp gap is however long
 * the mail provider takes.
 *
 * The comment in server.js says overlapping ticks are safe because migration
 * 150's partial unique index cannot double-OPEN an alert. That is true, and it
 * is about a different column. Nothing made the ANNOUNCEMENT once-only.
 *
 * A conditional UPDATE is the fix, and it is the whole fix: Postgres takes a
 * row lock, so exactly one of any number of concurrent passes sees
 * `notified_at IS NULL` still true and gets a row back. The losers get zero
 * rows and say nothing.
 *
 * ── Claim-then-send, deliberately ──────────────────────────────────────────
 *
 * The stamp is written BEFORE the channels are attempted, which makes this
 * at-most-once rather than at-least-once. If the process dies between the
 * claim and the send, that alert is never announced.
 *
 * That is the right way round for this system. `notify` never throws — a
 * failed channel is already logged and recorded — and the alert row itself is
 * durable and on screen in the Alert Center regardless. So the cost of a lost
 * announcement is one missed email about a condition the console is already
 * showing; the cost of a duplicate is every platform operator being paged
 * twice for one incident, which is how people start filtering the alerts.
 *
 * @returns {Promise<boolean>} true when THIS caller may announce.
 */
async function claimNotification(alertId) {
  try {
    const { rows } = await pool.query(
      `UPDATE system_alerts
          SET notified_at = NOW()
        WHERE id = $1 AND notified_at IS NULL
        RETURNING id`,
      [alertId],
    );
    return rows.length > 0;
  } catch (err) {
    // Failing to claim means NOT announcing. An alert that cannot be stamped
    // would otherwise be announced on every tick for the life of the incident.
    logger.warn({ err: err.message, alert: alertId }, 'alert notification claim failed');
    return false;
  }
}

// ── Time-based escalation ───────────────────────────────────────────────────

/** A positive whole number of minutes, clamped to a day; bad values use the default. */
function minutesEnv(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.trunc(n), 1440) : fallback;
}

/** The attempt cap, clamped to 10; 0 disables time escalation. */
function maxAttemptsEnv(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? Math.min(Math.trunc(n), 10) : fallback;
}

/**
 * Re-announce alerts nobody has acknowledged.
 *
 * A warning that has sat open for `warningMinutes` is lifted to critical — a
 * second operator who missed the first page is not going to read a warning
 * badge twice as attentively. A critical alert re-announces every
 * `criticalMinutes` until it is acknowledged or resolved, up to `maxAttempts`.
 *
 * The claim is a conditional UPDATE keyed on the `notified_at` we read, so two
 * API instances evaluating together produce one announcement. The cap is
 * re-checked in that statement too: the SELECT is a hint, not the authority.
 *
 * `muted` is the same silence list the pass already read. A silenced alert is
 * skipped and NOT claimed, so it still escalates after the window closes if the
 * condition is still open — the same rule the first announcement follows.
 *
 * @param {object} [opts]
 * @param {Array<{source: string|null}>} [opts.muted]
 * @param {number} [opts.warningMinutes]
 * @param {number} [opts.criticalMinutes]
 * @param {number} [opts.maxAttempts]
 * @returns {Promise<Array<object>>} rows this caller claimed and announced.
 */
async function escalateStale({
  muted = [],
  warningMinutes = minutesEnv('ALERT_ESCALATE_WARNING_MINUTES', 30),
  criticalMinutes = minutesEnv('ALERT_ESCALATE_CRITICAL_MINUTES', 15),
  maxAttempts = maxAttemptsEnv('ALERT_ESCALATION_MAX', 3),
} = {}) {
  if (maxAttempts <= 0) return [];

  const { rows: due } = await pool.query(
    `SELECT id, source, severity, title, reason, notified_at
       FROM system_alerts
      WHERE status = 'open'
        AND escalation_attempts < $3
        AND (
          (severity IN ('warning','timeout')
             AND first_seen_at < NOW() - ($1 || ' minutes')::interval)
          OR (severity = 'critical'
             AND COALESCE(notified_at, first_seen_at) < NOW() - ($2 || ' minutes')::interval)
        )`,
    [String(warningMinutes), String(criticalMinutes), maxAttempts],
  );

  const claimed = [];
  for (const candidate of due) {
    if (silences.covers(muted, candidate.source)) continue;

    let row;
    try {
      const { rows } = await pool.query(
        `UPDATE system_alerts
            SET severity = 'critical',
                escalation_attempts = escalation_attempts + 1,
                last_escalated_at = NOW(),
                notified_at = NOW()
          WHERE id = $1
            AND status = 'open'
            AND escalation_attempts < $2
            AND notified_at IS NOT DISTINCT FROM $3
          RETURNING *`,
        [candidate.id, maxAttempts, candidate.notified_at ?? null],
      );
      row = rows[0];
    } catch (err) {
      logger.warn({ err: err.message, alert: candidate.id }, 'alert escalation claim failed');
      continue;
    }
    if (!row) continue; // another pass won, or it was acknowledged in between

    claimed.push(row);
    logger.info({
      alert: row.id, source: row.source, severity: row.severity,
      attempt: row.escalation_attempts,
    }, 'system alert escalated by age');

    await pool.query(
      `INSERT INTO activity_log
         (user_id, user_name, action, entity_type, entity_id, new_data)
       VALUES (NULL, 'system', 'system_alert_escalated', 'system_alert', $1, $2)`,
      [row.id, JSON.stringify({
        source: row.source,
        severity_before: candidate.severity,
        severity_after: row.severity,
        attempt: row.escalation_attempts,
      })],
    ).catch((err) => logger.warn({ err: err.message, alert: row.id }, 'alert escalation audit failed'));

    await notify(row);
  }
  return claimed;
}

/**
 * The evaluation currently in flight, if any.
 *
 * Same reasoning as the collector registry: the interval and the operator's
 * "Evaluate alerts now" button can land together, and two passes over the same
 * cards do no useful work the first was not already doing. The claim above
 * makes a concurrent pass SAFE; this makes it unnecessary.
 */
let inflightEvaluation = null;

/**
 * One evaluation pass.
 *
 * Reads the snapshot the console already reads — no second set of probes, and
 * therefore no way for the Alert Center and the cards to disagree about what is
 * happening. Uses the cached snapshot deliberately: TTLs top out at 30s and the
 * tick is 60s, so this costs at most one extra probe per collector per minute.
 *
 * Never throws. It runs on an interval; a rejection would be an unhandled
 * rejection every minute for the life of the process.
 *
 * @returns {Promise<{opened, escalated, ongoing, resolved, silenced, evaluated}>}
 */
async function evaluate({ fresh = false } = {}) {
  // A `fresh` caller may not ride a non-fresh pass: "evaluate now" is an
  // operator asking for current readings, and handing them the tick's cached
  // ones would be answering a different question.
  if (inflightEvaluation && !fresh) return inflightEvaluation;

  const run = evaluateOnce({ fresh });
  if (!inflightEvaluation) {
    inflightEvaluation = run;
    const clear = () => { if (inflightEvaluation === run) inflightEvaluation = null; };
    run.then(clear, clear);
  }
  return run;
}

async function evaluateOnce({ fresh = false } = {}) {
  const out = { opened: [], escalated: [], ongoing: 0, resolved: [], silenced: 0, evaluated: 0 };

  let snap;
  try {
    snap = await snapshot.collect({ fresh });
  } catch (err) {
    logger.error({ err: err.message }, 'alert evaluation could not collect');
    return out;
  }

  // Read once per pass, not once per alert: one tick is one instant, and an
  // operator creating a window mid-sweep should see the whole sweep agree.
  // A lookup failure fails OPEN (notify) rather than quietly silencing the
  // platform — the console already renders the same silence list.
  const muted = await silences.active().catch((err) => {
    logger.warn({ err: err.message }, 'alert silences could not be read — announcing anyway');
    return [];
  });

  for (const card of Object.values(snap.cards)) {
    out.evaluated += 1;
    const fp = card.name;

    if (ALERTING.has(card.status)) {
      // One indivisible move: increment `bad` and zero `good`. A process that
      // did those as two writes and died between them would leave a
      // fingerprint two observations from opening and one from closing.
      const bad = await streaks.bumpStreak(fp, 'bad', STREAK_TTL_MS);
      if (bad < CONSECUTIVE_TO_OPEN) continue;

      try {
        const before = await pool.query(
          `SELECT id, severity, notified_at FROM system_alerts
            WHERE fingerprint = $1 AND status <> 'resolved'`,
          [fp],
        );
        const prior = before.rows[0] ?? null;
        const escalated = prior
          && (SEVERITY_RANK[card.status] ?? 0) > (SEVERITY_RANK[prior.severity] ?? 0);

        const row = await upsertObservation(card, prior, escalated);

        if (!prior) out.opened.push(row);
        else if (escalated) out.escalated.push(row);
        else out.ongoing += 1;

        // Notify only when the row has never been announced, or an escalation
        // cleared the stamp — and CLAIM the right to do so before doing it.
        //
        // A silenced alert is NOT claimed: `notified_at` stays null, so the
        // announcement happens after the window closes if the condition is
        // still open. Claiming and skipping would turn a planned maintenance
        // window into a permanently missed incident.
        const isSilenced = silences.covers(muted, row.source);
        if (isSilenced) out.silenced += 1;
        if (!row.notified_at && !isSilenced && await claimNotification(row.id)) {
          const channels = await notify(row);
          logger.info({ alert: row.id, source: row.source, severity: row.severity, channels },
            'system alert announced');
        }
      } catch (err) {
        logger.error({ err: err.message, source: fp }, 'alert upsert failed');
      }
      continue;
    }

    // Healthy, or unavailable — neither is a problem to alert on.
    const good = await streaks.bumpStreak(fp, 'good', STREAK_TTL_MS);
    if (good < CONSECUTIVE_TO_CLEAR) continue;

    try {
      const closed = await autoResolve(fp);
      if (closed) {
        out.resolved.push(closed);
        logger.info({ alert: closed.id, source: fp }, 'system alert auto-resolved');
      }
    } catch (err) {
      logger.error({ err: err.message, source: fp }, 'alert auto-resolve failed');
    }
  }

  // Time-based escalation runs last so it sees the state this pass settled on,
  // and its own failure never fails the evaluation.
  out.timeEscalated = await escalateStale({ muted }).catch((err) => {
    logger.warn({ err: err.message }, 'alert escalation sweep failed');
    return [];
  });

  return out;
}

/**
 * The upsert, split out so `evaluate` can pass the prior severity it just read.
 *
 * Two statements rather than one because "did this escalate" needs the old
 * severity, and the upsert has already overwritten it by the time RETURNING
 * runs. The partial unique index still does the dedup work: the INSERT path
 * cannot double-insert, and the UPDATE path is idempotent.
 */
async function upsertObservation(card, prior, escalated) {
  if (!prior) {
    const { rows } = await pool.query(
      `INSERT INTO system_alerts (fingerprint, source, severity, title, reason, snapshot)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (fingerprint) WHERE status <> 'resolved'
       DO UPDATE SET last_seen_at = NOW(),
                     occurrences  = system_alerts.occurrences + 1,
                     reason       = EXCLUDED.reason
       RETURNING *`,
      [card.name, card.name, card.status, titleFor(card.name), card.reason, JSON.stringify(card)],
    );
    return rows[0];
  }

  const { rows } = await pool.query(
    `UPDATE system_alerts
        SET last_seen_at = NOW(),
            occurrences  = occurrences + 1,
            reason       = $2,
            severity     = CASE WHEN escalation_attempts > 0 THEN 'critical' ELSE $3 END,
            notified_at  = CASE WHEN $4::boolean THEN NULL ELSE notified_at END
      WHERE id = $1
      RETURNING *`,
    [prior.id, card.reason, card.status, Boolean(escalated)],
  );
  return rows[0];
}

// ── Reads and the human lifecycle ───────────────────────────────────────────

/**
 * @param {object} [opts]
 * @param {'live'|'resolved'|'all'} [opts.scope='live']
 * @param {number} [opts.limit=100]
 */
async function list({ scope = 'live', limit = 100 } = {}) {
  const where = scope === 'live' ? "WHERE status <> 'resolved'"
    : scope === 'resolved' ? "WHERE status = 'resolved'"
      : '';
  const capped = Math.min(Math.max(Number(limit) || 100, 1), 500);

  const { rows } = await pool.query(
    `SELECT * FROM system_alerts
       ${where}
     ORDER BY
       CASE severity WHEN 'critical' THEN 0 WHEN 'timeout' THEN 1 ELSE 2 END,
       last_seen_at DESC
     LIMIT $1`,
    [capped],
  );

  // ::int on every count, deliberately. COUNT() is bigint, and node-postgres
  // hands bigint back as a STRING to avoid silent precision loss. Without the
  // cast the badge renders "0" as truthy-looking text and every numeric
  // comparison in the client is a string comparison. There will never be two
  // billion open alerts.
  //
  // TWO statements, not one. The counters split cleanly into "alerts that are
  // not resolved" and "alerts resolved in the last day", and each half has an
  // index that answers it outright:
  //
  //     live      system_alerts_live_fingerprint_unique      5 buffers  0.2 ms
  //     resolved  system_alerts_resolved_recent_idx (178)
  //
  // Written as ONE query with `status <> 'resolved' OR resolved_at > …` it is
  // worse than either half and worse than the bug: an OR across two columns
  // cannot use either index, so the planner falls back to the sequential scan
  // the bound was meant to remove. That was measured at 194ms against 2,360
  // rows, versus 388 buffers for the unbounded original. The bound has to be
  // one the index can express, or it is just a slower way to read everything.
  //
  // What was wrong: this aggregate had no WHERE clause at all. Three of its
  // four counters describe live alerts and the fourth says "24 hours" in its
  // own name, yet the scan behind them walked every alert ever raised. The
  // LIMIT above bounds the ROWS; it never bounded this.
  //
  // `status <> 'resolved'` is deliberately left unqualified by time. An alert
  // open for six months is exactly the one an operator must still see counted,
  // so that arm is bounded by the workflow — someone resolves it — rather than
  // by the clock.
  const { rows: live } = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'open')::int              AS open,
       COUNT(*) FILTER (WHERE status = 'acknowledged')::int      AS acknowledged,
       COUNT(*) FILTER (WHERE severity = 'critical')::int        AS critical
     FROM system_alerts
     WHERE status <> 'resolved'`,
  );

  const { rows: recent } = await pool.query(
    `SELECT COUNT(*)::int AS resolved_24h
       FROM system_alerts
      WHERE status = 'resolved'
        AND resolved_at > NOW() - INTERVAL '24 hours'`,
  );

  return { alerts: rows, stats: { ...live[0], ...recent[0] } };
}

/**
 * Acknowledge: a human has seen it and is dealing with it.
 *
 * Deliberately does NOT stop the alert tracking the condition. Acknowledging is
 * a statement about the operator, not about the system — occurrences keep
 * counting and auto-resolve still applies, so an acknowledged alert that fixes
 * itself still closes itself.
 */
async function acknowledge(id, req) {
  const { rows } = await pool.query(
    `UPDATE system_alerts
        SET status = 'acknowledged',
            acknowledged_at = NOW(),
            acknowledged_by = $2,
            acknowledged_by_name = $3
      WHERE id = $1 AND status = 'open'
      RETURNING *`,
    [id, req.user?.id ?? null, req.user?.name ?? null],
  );
  if (!rows[0]) {
    const err = new Error('No open alert with that id');
    err.status = 404;
    throw err;
  }
  await logActivity(req, 'command_center.alert.acknowledge', 'system_alert', id, {
    source: rows[0].source, severity: rows[0].severity,
  }).catch(() => {});
  return rows[0];
}

/** Close by hand. Recorded as `manual` so it can be told from a self-fix. */
async function resolve(id, req) {
  const { rows } = await pool.query(
    `UPDATE system_alerts
        SET status = 'resolved', resolved_at = NOW(), resolution = 'manual'
      WHERE id = $1 AND status <> 'resolved'
      RETURNING *`,
    [id],
  );
  if (!rows[0]) {
    const err = new Error('No live alert with that id');
    err.status = 404;
    throw err;
  }
  // The condition may still be true — a manual resolve does not fix anything.
  // Clearing the streak means the next bad observation starts counting from
  // zero and re-opens honestly, rather than the alert springing back instantly.
  // Shared, so it clears for every instance rather than only the one that
  // happened to serve this request.
  await streaks.clearStreak(rows[0].fingerprint);

  await logActivity(req, 'command_center.alert.resolve', 'system_alert', id, {
    source: rows[0].source, severity: rows[0].severity, occurrences: rows[0].occurrences,
  }).catch(() => {});
  return rows[0];
}

/** Tests only. */
function _resetStreaks() { streaks._reset(); }

module.exports = {
  evaluate, escalateStale, list, acknowledge, resolve, notify, claimNotification,
  ALERTING, CONSECUTIVE_TO_OPEN, CONSECUTIVE_TO_CLEAR, SEVERITY_RANK, titleFor,
  STREAK_TTL_MS,
  _resetStreaks,
  _upsertObservation: upsertObservation,
};
