// src/modules/command-center/command-center.routes.js
//
// The console's HTTP surface: read-only snapshots (Phase 1–2) and the
// allow-listed operational commands (Phase 5).
//
// Mounted under /api/super-admin, so it inherits that mount's
// auth -> requireSuperAdmin -> requireSuperAdminMfa chain rather than declaring
// its own. This console has buttons that pause queues and delete failed jobs; it
// must never be reachable by a tenant admin, and the safest way to guarantee
// that is to not have a second door to guard.
'use strict';

const router = require('express').Router();
const { registerCollectors, registry, snapshot } = require('./index');
const commands = require('./commands.service');
const approvals = require('./approvals.service');
const settings = require('./settings.service');
const alerts = require('./alerts.service');
const silences = require('./silences.service');
const timeline = require('./timeline.service');
const availability = require('./availability.service');
const guardian = require('./guardian.service');
const logBuffer = require('./logBuffer');
const logCapture = require('./logCapture');
const logExport = require('./logExport');
const tickets = require('./tickets');
const stream = require('./stream');
const pool = require('../../db/pool');
const { runAsPlatform } = require('../../lib/tenant-context');
const { logActivity } = require('../../lib/activityLog');

registerCollectors();

// ── Every read here is platform-wide, and has to SAY so ─────────────────────
//
// db/pool.js picks the owner connection only when isPlatformWide() is true,
// and middleware/auth.js used to compute that as
//
//     req.user.role === 'super_admin' && orgId == null
//
// while the frontend sent `x-org-id` from localStorage on every request, so an
// operator who had ever pinned a studio in the org switcher arrived with
// orgId set. platformWide was then false, and every query below ran as
// app_tenant with RLS applied — on a console whose entire job is to report
// the state of the whole platform.
//
// The header and the switcher are gone (Trainer → Members, migration 208) and
// platform-wideness is now the role alone. These reads still say so
// explicitly: they must not depend on how the ambient context is derived.
//
// What that did, measured against the live policies:
//
//   ai_usage_log         tenant_isolation via users.organization_id
//                        -> AI telemetry for ONE studio, labelled platform-wide
//   login_events         tenant_isolation (plus org-less rows)
//                        -> the security card grades one studio's failed logins
//   refresh_tokens       tenant_isolation via users
//                        -> "active sessions" counts one studio
//   admin_invitations    tenant_isolation
//                        -> SMTP delivery history for one studio
//   system_alerts        no app_tenant policy at all -> ZERO ROWS
//   system_logs          no app_tenant policy at all -> ZERO ROWS
//   platform_ai_settings no app_tenant policy at all -> ZERO ROWS
//
// None of those raise an error. The Alert Center simply shows no alerts, the
// log history shows nothing, and the AI and security cards show a single
// tenant's numbers under a platform heading — which is worse than an outage,
// because an operator acts on it.
//
// This is not a new failure mode; it is the one middleware/platformAuth.js
// already documents for platform_owners and already fixes with runAsPlatform.
// The Command Center never got the same treatment. Fixed here, once, at the
// router rather than at ~30 call sites: runAsPlatform opens the
// AsyncLocalStorage context that db/pool.js reads, and next() runs inside it,
// so every handler below — and every async continuation it starts — resolves
// to the owner connection regardless of what the operator has pinned.
//
// Latent until TENANT_RLS_ENFORCE is on AND ADMIN_DATABASE_URL differs, which
// is precisely the deployment the RLS work exists for.
router.use((req, res, next) => runAsPlatform(() => next()));

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/**
 * GET /api/super-admin/command-center/snapshot
 *   ?cards=runtime,redis   subset
 *   ?fresh=1               bypass the per-collector TTL cache
 *
 * Always 200 when the process is alive. A card that failed reports its own
 * status inside the payload — an ops console that 500s during an incident is
 * an ops console that is useless during an incident.
 */
router.get('/command-center/snapshot', wrap(async (req, res) => {
  const only = String(req.query.cards || '')
    .split(',').map((s) => s.trim()).filter(Boolean);
  const data = await snapshot.collect({ only, fresh: req.query.fresh === '1' });
  res.json({ data });
}));

/**
 * POST /api/super-admin/command-center/stream-ticket
 *
 * Mints the single-use ticket that authenticates the realtime socket (Phase 3).
 * See tickets.js for why the socket cannot simply present the session cookie.
 *
 * A POST rather than a GET because minting a credential is a state change and
 * should look like one: a GET's full URL is the kind of thing that gets
 * prefetched, cached and pasted into a chat window.
 *
 * It returns the PATH, not a full URL. The origin is the client's to decide
 * (the frontend derives it from NEXT_PUBLIC_API_URL in `wsBase()`), and a
 * server that guesses its own public URL guesses wrong the first time it sits
 * behind a proxy — which it does here.
 */
router.post('/command-center/stream-ticket', wrap(async (req, res) => {
  const { ticket, expires_in_ms } = await tickets.issue(req.user);
  res.json({ data: { ticket, expires_in_ms, path: stream.PATH, tick_ms: stream.TICK_MS } });
}));

/**
 * The card names this build knows about, for the client to render a grid —
 * each with the SCOPE of what it measures.
 *
 * `runtime` and `http` describe the one API process that answered; everything
 * else describes the platform. An operator reading a wall of identical green
 * tiles cannot otherwise tell that two of them make a much weaker claim than
 * the rest, and behind a second replica that difference is the whole story.
 */
router.get('/command-center/cards', wrap(async (_req, res) => {
  res.json({
    data: {
      cards: registry.names(),
      statuses: Object.values(registry.STATUS),
      scopes: Object.fromEntries(
        registry.names().map((n) => [n, registry.get(n)?.scope ?? registry.SCOPE.PLATFORM]),
      ),
    },
  });
}));

/**
 * GET /api/super-admin/command-center/commands
 *
 * The whole allow-list, including entries that cannot run here — each carries
 * its own `unavailable_reason`. The console renders the full recovery ladder
 * with the missing rungs disabled and explained, rather than hiding them and
 * looking more complete than it is.
 */
router.get('/command-center/commands', wrap(async (_req, res) => {
  // The approval mode rides with the allow-list so the console can explain the
  // gate before a press instead of discovering it from a 202.
  res.json({ data: { commands: commands.list(), approvals: await approvals.mode() } });
}));

/**
 * GET /api/super-admin/command-center/approvals
 *   ?limit=   capped server-side
 *
 * The pending queue plus the caller's own recent requests. Expired rows are
 * marked on read; there is no background sweeper.
 */
router.get('/command-center/approvals', wrap(async (req, res) => {
  res.json({ data: {
    ...(await approvals.list({ userId: req.user.id, limit: req.query.limit })),
    mode: await approvals.mode(),
  } });
}));

/**
 * POST /api/super-admin/command-center/approvals/:id/approve
 * POST /api/super-admin/command-center/approvals/:id/deny
 * body: { note? }
 *
 * Any active platform operator except the requester may decide. Approval does
 * not execute anything; the requester re-sends the command with `approval_id`.
 */
function decide(handler) {
  return wrap(async (req, res, next) => {
    try {
      const data = await handler({
        id: req.params.id, req, note: typeof req.body?.note === 'string' ? req.body.note : undefined,
      });
      res.json({ data });
    } catch (err) {
      if (!err.status) return next(err);
      res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
  });
}

router.post('/command-center/approvals/:id/approve', decide(approvals.approve));
router.post('/command-center/approvals/:id/deny', decide(approvals.deny));

/**
 * POST /api/super-admin/command-center/approvals/:id/cancel
 *
 * The requester withdrawing their own request. Not a decision — the requester
 * is still not the second pair of eyes — and it frees the one-pending slot so
 * a corrected press can queue immediately.
 */
router.post('/command-center/approvals/:id/cancel', decide(approvals.cancel));

/**
 * GET  /api/super-admin/command-center/settings
 * PUT  /api/super-admin/command-center/settings
 * body: { alert_webhook_url?, alert_sms_numbers?, alert_whatsapp_numbers?,
 *         auto_approve_registrations?, host_thresholds? }
 *
 * Operator-tunable alert delivery, registration auto-approval and host thresholds. The webhook URL is a
 * credential: it is returned so the operator can see it is configured, but it
 * is never written to the audit log or a logger.
 */
router.get('/command-center/settings', wrap(async (_req, res) => {
  res.json({ data: await settings.get() });
}));

router.put('/command-center/settings', wrap(async (req, res, next) => {
  try {
    res.json({ data: await settings.update({ body: req.body || {}, req }) });
  } catch (err) {
    if (!err.status) return next(err);
    res.status(err.status).json({ error: { code: err.code, message: err.message } });
  }
}));

/**
 * GET /api/super-admin/command-center/ai/models
 *   ?fresh=1   re-read the gateway instead of the 10s memo
 *
 * The full model inventory, which is too large to ride the 1s snapshot tick:
 * every model FreeLLMAPI's catalog returns, each joined to the routing tier(s)
 * that name it and to when ai_usage_log last saw it serve a request.
 *
 * Takes no other input. Nothing here can choose a host, a path, a provider or
 * a model — it reads the configured gateway's catalog and this database.
 */
router.get('/command-center/ai/models', wrap(async (req, res) => {
  const { modelInventory } = require('./ai-inventory.service');
  res.json({ data: await modelInventory({ fresh: req.query.fresh === '1' }) });
}));

/**
 * POST /api/super-admin/command-center/commands/:name
 * body: { queue?, confirm?, dryRun? }
 *
 * `:name` is looked up in the allow-list — it is never interpolated into
 * anything — and an unknown name 404s before any work happens.
 *
 * The failure codes are distinct on purpose, because the client's response to
 * each differs: 428 means show the confirmation prompt, 429 means the button
 * is on cooldown, 503 means the capability is absent on this deployment.
 */
router.post('/command-center/commands/:name', wrap(async (req, res, next) => {
  const { queue, confirm, dryRun, approval_id } = req.body || {};
  try {
    const data = await commands.run(req.params.name, {
      req,
      queue: typeof queue === 'string' ? queue : undefined,
      confirm: typeof confirm === 'string' ? confirm : undefined,
      dryRun: dryRun === true,
      approvalId: typeof approval_id === 'string' ? approval_id : undefined,
    });
    // 202: the request is recorded and held. Nothing ran.
    if (data && data.approval_required) return res.status(202).json({ data });
    res.json({ data });
  } catch (err) {
    if (!err.status) return next(err);
    res.status(err.status).json({
      error: { code: err.code || 'COMMAND_FAILED', message: err.message },
      // What a failed recovery rung checked and found missing, when it has it.
      ...(err.output ? { data: { output: err.output } } : {}),
    });
  }
}));

/**
 * GET /api/super-admin/command-center/commands/container.restart/status/:requestId
 *
 * The API restart's result, as recorded by the NEW process once it booted and
 * read its own health. The process that ran the command could not see it.
 * `requestId` only selects which audit row to read; it is never used to pick
 * a container.
 */
router.get('/command-center/commands/container.restart/status/:requestId', wrap(async (req, res) => {
  const id = String(req.params.requestId || '');
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(id)) {
    return res.status(400).json({ error: { code: 'BAD_REQUEST_ID', message: 'Invalid request id' } });
  }
  const restartVerification = require('./restart-verification');
  res.json({ data: await restartVerification.apiRestartStatus(id) });
}));

// ── Alert Center ────────────────────────────────────────────────────────────
//
// There is no "evaluate now" route. Forcing an evaluation is an operator action
// with a cost, and the Command Center already has the machinery for those —
// allow-listed, audited, cooldown-guarded. It is `alerts.evaluate` in
// commands.service.js rather than a fourth door here.

/**
 * GET /api/super-admin/command-center/alerts
 *   ?scope=live|resolved|all   default live
 *   ?limit=                    capped server-side
 *
 * Returns the alerts plus the counts the badge needs, in one call — the console
 * would otherwise ask for both on every poll.
 */
router.get('/command-center/alerts', wrap(async (req, res) => {
  const scope = ['live', 'resolved', 'all'].includes(String(req.query.scope))
    ? String(req.query.scope) : 'live';
  res.json({ data: await alerts.list({ scope, limit: req.query.limit }) });
}));

/** Acknowledge: "seen, I am on it". Does not stop the alert tracking. */
router.post('/command-center/alerts/:id/ack', wrap(async (req, res, next) => {
  try {
    res.json({ data: await alerts.acknowledge(req.params.id, req) });
  } catch (err) {
    if (!err.status) return next(err);
    res.status(err.status).json({ error: { code: 'ALERT_NOT_OPEN', message: err.message } });
  }
}));

/** Close by hand. Recorded as `manual`, which is how bad detection stays visible. */
router.post('/command-center/alerts/:id/resolve', wrap(async (req, res, next) => {
  try {
    res.json({ data: await alerts.resolve(req.params.id, req) });
  } catch (err) {
    if (!err.status) return next(err);
    res.status(err.status).json({ error: { code: 'ALERT_NOT_LIVE', message: err.message } });
  }
}));

// ── Alert silences ──────────────────────────────────────────────────────────
//
// A silence suppresses notification, never detection. The alert still opens and
// still appears above; the window only decides whether anyone is paged. Create
// and cancel are audited like every other operator action on this console.

/** GET /command-center/silences — windows in force right now. */
router.get('/command-center/silences', wrap(async (_req, res) => {
  res.json({ data: { silences: await silences.active() } });
}));

/**
 * POST /command-center/silences
 *   { source?: card name | null, reason, minutes }
 *
 * `source` must be a registered collector name or null for everything. The
 * window is bounded server-side: 5 minutes to 30 days.
 */
router.post('/command-center/silences', wrap(async (req, res, next) => {
  const source = req.body?.source ? String(req.body.source) : null;
  if (source && !registry.names().includes(source)) {
    return res.status(400).json({ error: { code: 'BAD_SOURCE', message: 'Unknown card name' } });
  }
  const reason = String(req.body?.reason ?? '').trim();
  if (reason.length < 3 || reason.length > 200) {
    return res.status(400).json({ error: { code: 'BAD_REASON', message: 'Reason must be 3–200 characters' } });
  }
  const minutes = Number(req.body?.minutes);
  if (!Number.isInteger(minutes) || minutes < silences.MIN_MINUTES || minutes > silences.MAX_MINUTES) {
    return res.status(400).json({
      error: {
        code: 'BAD_WINDOW',
        message: `Window must be ${silences.MIN_MINUTES}–${silences.MAX_MINUTES} minutes`,
      },
    });
  }

  try {
    const row = await silences.create({
      source, reason, minutes, by: req.user?.name ?? null,
    });
    logActivity(req, 'command_center.silence.create', 'command_center', String(row.id), {
      title: 'Silence created', source, reason, minutes,
    }).catch(() => { /* auditing must not mask the result */ });
    res.status(201).json({ data: row });
  } catch (err) {
    next(err);
  }
}));

/** DELETE /command-center/silences/:id — keeps the planned window in history. */
router.delete('/command-center/silences/:id', wrap(async (req, res, next) => {
  if (!/^\d+$/.test(String(req.params.id))) {
    return res.status(400).json({ error: { code: 'BAD_ID', message: 'Invalid silence id' } });
  }
  try {
    const row = await silences.cancel(req.params.id, req.user?.name ?? null);
    if (!row) {
      return res.status(404).json({ error: { code: 'SILENCE_NOT_FOUND', message: 'Silence is not active' } });
    }
    logActivity(req, 'command_center.silence.cancel', 'command_center', String(row.id), {
      title: 'Silence cancelled', source: row.source, reason: row.reason,
    }).catch(() => { /* auditing must not mask the result */ });
    res.json({ data: row });
  } catch (err) {
    next(err);
  }
}));

// ── Incident timeline ───────────────────────────────────────────────────────

/**
 * GET /api/super-admin/command-center/timeline
 *   ?hours=   window, clamped 1..720 (default 24)
 *   ?limit=   events returned, clamped 1..200 (default 60)
 *
 * "What changed" for the operator arriving mid-incident, in one list: alert
 * lifecycle events and audited operator commands, newest first. Both reads are
 * windowed and capped, so this stays cheap on a screen that polls.
 */
router.get('/command-center/timeline', wrap(async (req, res) => {
  res.json({ data: await timeline.read({ hours: req.query.hours, limit: req.query.limit }) });
}));

// ── Persisted availability ──────────────────────────────────────────────────

/**
 * GET /api/super-admin/command-center/availability
 *   ?hours=  window, clamped 1..(retention days × 24), default 24
 *
 * Per-card status rails, bucketed so a week stays a few hundred points. This is
 * the console's memory: the live snapshot knows now, this answers "has it been
 * flapping".
 */
router.get('/command-center/availability', wrap(async (req, res) => {
  res.json({ data: await availability.history({ hours: req.query.hours }) });
}));

// ── AI Guardian ─────────────────────────────────────────────────────────────

/**
 * GET /api/super-admin/command-center/guardian
 *
 * Deterministic correlations across cards. No AI is called here — this is the
 * rules engine, and it answers in single-digit milliseconds off the cached
 * snapshot. An empty `findings` with a `note` means the rules RAN and matched
 * nothing, which is a different claim from the Guardian not having run.
 */
router.get('/command-center/guardian', wrap(async (req, res) => {
  res.json({ data: await guardian.analyse({ fresh: req.query.fresh === '1' }) });
}));

/**
 * POST /api/super-admin/command-center/guardian/:id/explain
 *
 * Narrates ONE finding. Separate from the read above, and a POST, because it
 * costs money: narrating on every poll would spend tokens restating text
 * already on screen. The model is given the finding and its evidence, never the
 * raw snapshot, and it cannot change the diagnosis, severity or confidence.
 */
router.post('/command-center/guardian/:id/explain', wrap(async (req, res, next) => {
  try {
    res.json({ data: await guardian.explain(req.params.id) });
  } catch (err) {
    if (!err.status) return next(err);
    res.status(err.status).json({ error: { code: 'FINDING_NOT_ACTIVE', message: err.message } });
  }
}));

// ── Live Logs (D4) ──────────────────────────────────────────────────────────
//
// Two reads, because the two halves of the hybrid answer different questions
// and merging them would misrepresent both.
//
//   /logs          the in-memory ring: everything recent, THIS process only,
//                  empty after a deploy. This is the live tail.
//   /logs/history  `system_logs`: errors and above, durable, and covering the
//                  worker container as well as this one.

const LEVELS = logBuffer.LEVELS;

/** Map a level name to its numeric floor. Unknown names mean "no floor". */
function minLevelOf(name) {
  const n = LEVELS[String(name || '').toLowerCase()];
  return typeof n === 'number' ? n : 0;
}

/**
 * GET /api/super-admin/command-center/logs
 *   ?level=warn   floor, inclusive
 *   ?q=           substring of the message
 *   ?since=       epoch ms — only lines strictly newer, for cheap polling
 *   ?limit=
 */
router.get('/command-center/logs', wrap(async (req, res) => {
  const lines = logBuffer.tail({
    minLevel: minLevelOf(req.query.level),
    q: req.query.q,
    since: Number(req.query.since) || 0,
    limit: Number(req.query.limit) || 200,
  });

  res.json({
    data: {
      lines,
      stats: logBuffer.stats(),
      capture: logCapture.stats(),
      // Said explicitly, because an operator who does not know this will look
      // at a tail with no worker lines and conclude the worker is not logging.
      scope_note: `In-memory ring for the '${logCapture.SOURCE}' process only, `
        + 'cleared on restart. Worker errors are under History.',
    },
  });
}));

/**
 * GET /api/super-admin/command-center/logs/history
 *   ?level=error  floor (defaults to error — nothing below it is persisted)
 *   ?source=api|worker
 *   ?q=
 *   ?limit=       page size, clamped 1..500
 *   ?before=      keyset cursor: return rows with id strictly below this one
 *   ?stats=0      skip the stats aggregate entirely
 *   ?stats_hours= window the stats cover, clamped 1..720 (default 24)
 *
 * ── Why the stats query is windowed ────────────────────────────────────────
 *
 * It used to be an unwindowed aggregate over the whole table:
 *
 *     SELECT COUNT(*), COUNT(*) FILTER (…), MIN(logged_at) FROM system_logs
 *
 * with no WHERE at all, so it could only ever be a sequential scan. The rows
 * beside it were capped at 500, which made the endpoint LOOK bounded; the cap
 * was on the list and never on the aggregate.
 *
 * Measured on production (56,874 rows, 20MB):
 *
 *     unwindowed   Seq Scan        1824 buffers   21.1 ms
 *     24h window   Index Scan         8 buffers    0.17 ms
 *
 * and the windowed form stays flat as the table grows, because the window is
 * fixed and `system_logs_time_idx` is ordered by exactly it.
 *
 * The 21ms is not, by itself, alarming. Three things make it worth fixing:
 *
 *   1. The History tab polls. Every tick paid for a full scan of the largest
 *      table on the box, evicting the product's own pages from a shared_buffers
 *      that is not large.
 *   2. The cost scales with the incident. This table is quiet when the platform
 *      is healthy and enormous when it is not — the Redis outage of 4–14 Aug
 *      put 55,584 rows in it, 97.7% of everything it holds. So the scan was
 *      cheapest when nobody was looking at it and dearest on the one screen an
 *      operator opens when the box is already in trouble.
 *   3. It had no ceiling. Retention caps the window at 30 days, not the row
 *      count, and 30 days of a bad week is what the number above is.
 *
 * `oldest` survives as a whole-table MIN because that one is an index-only
 * scan backward — 3 buffers — and it is the honest answer to "how far back
 * does this go", which a windowed count cannot give.
 */
router.get('/command-center/logs/history', wrap(async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);
  const minLevel = minLevelOf(req.query.level) || logCapture.PERSIST_FROM_LEVEL;

  const where = ['level >= $1'];
  const params = [minLevel];

  if (req.query.source === 'api' || req.query.source === 'worker') {
    params.push(req.query.source);
    where.push(`source = $${params.length}`);
  }
  if (req.query.q) {
    // Parameterised, never interpolated. These rows are read by a super admin
    // but the value still arrives from a query string.
    params.push(`%${String(req.query.q)}%`);
    where.push(`msg ILIKE $${params.length}`);
  }

  // Keyset, not OFFSET. `id` is BIGSERIAL and monotonic with insertion, so
  // "older than the last row you saw" is a single index seek regardless of how
  // deep the operator has paged — measured at 23 buffers for a 100-row page at
  // any depth. OFFSET would re-walk every skipped row, which is the same
  // unbounded scan in a different costume; worse, it double-counts and skips
  // lines when new errors arrive mid-page, which on a log viewer during an
  // incident is not a rare case but the normal one.
  //
  // The ordering key moved from `logged_at` to `id` to make this work: keyset
  // paging needs a UNIQUE key, and two lines can share a timestamp. The two
  // orders are not identical — lines are batched and flushed on a timer, and
  // the api and worker containers flush independently, so a line can be
  // written a few seconds after one it preceded. The skew is bounded by the
  // flush interval and the rows carry their own `logged_at`, which is what the
  // operator actually reads.
  const before = /^\d+$/.test(String(req.query.before || '')) ? String(req.query.before) : null;
  if (before) {
    params.push(before);
    where.push(`id < $${params.length}`);
  }

  params.push(limit);

  const { rows } = await pool.query(
    `SELECT id, level, level_label, logged_at, msg, source, pid, hostname, context
       FROM system_logs
      WHERE ${where.join(' AND ')}
      ORDER BY id DESC
      LIMIT $${params.length}`,
    params,
  );

  // A full page means there is probably more behind it. Handing back the
  // cursor rather than a total lets the client page without anyone counting
  // the table.
  const next_before = rows.length === limit ? String(rows[rows.length - 1].id) : null;

  // Skipped on poll ticks. The lines are what changes every few seconds; the
  // stats strip is not, and recomputing it on every tick was most of the cost
  // of having the tab open.
  let stats = null;
  if (req.query.stats !== '0') {
    const hours = Math.min(Math.max(Number(req.query.stats_hours) || 24, 1), 720);
    const { rows: counts } = await pool.query(
      `SELECT
         COUNT(*)::int                                   AS in_window,
         COUNT(*) FILTER (WHERE source = 'worker')::int  AS from_worker,
         COUNT(*) FILTER (WHERE level >= 60)::int        AS fatal,
         MIN(logged_at)                                  AS window_oldest
       FROM system_logs
       WHERE logged_at > NOW() - ($1 || ' hours')::interval`,
      [String(hours)],
    );
    // Separate statement so it can use the index-only scan backward; folding
    // it into the aggregate above would drag the whole table back in.
    const { rows: depth } = await pool.query('SELECT MIN(logged_at) AS oldest FROM system_logs');

    stats = {
      ...counts[0],
      oldest: depth[0].oldest,
      window_hours: hours,
      retention_days: logCapture.retentionDays(),
    };
  }

  res.json({
    data: {
      lines: rows,
      stats,
      next_before,
      // The counterpart to the note on /logs above. That one is this process's
      // ring buffer; this one is durable and spans both containers, and an
      // operator moving between the two tabs needs to know which they are
      // reading — the tabs otherwise look like the same data at two depths.
      scope_note: 'Persisted platform-wide: errors and above from every container '
        + `(api and worker), retained ${logCapture.retentionDays()} days.`,
    },
  });
}));

/**
 * GET /api/super-admin/command-center/logs/history/export
 *   ?level=error  floor (defaults to the persisted threshold)
 *   ?source=api|worker
 *   ?q=
 *   ?hours=       window, clamped 1..720 (default 24)
 *
 * The same filters as History, streamed as a CSV attachment capped at 20,000
 * rows. `X-Export-Truncated` says whether the cap was hit, so the operator is
 * never handed a silently partial incident.
 */
router.get('/command-center/logs/history/export', wrap(async (req, res) => {
  const file = await logExport.build({
    hours: req.query.hours,
    minLevel: minLevelOf(req.query.level) || logCapture.PERSIST_FROM_LEVEL,
    source: req.query.source,
    q: req.query.q,
  });

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Export-Truncated', String(file.truncated));
  res.send(file.csv);
}));

module.exports = router;
