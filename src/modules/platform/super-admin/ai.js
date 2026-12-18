'use strict';
// AI usage, pricing and model routing — super-admin API.
//
// Extracted verbatim from the 4,248-line super-admin.routes.js (audit
// H-03). Route paths, order within this domain, and handler bodies are
// unchanged; super-admin.routes.js now mounts this router.

const router = require('express').Router();
const {
  audit, pool,
} = require('./shared');
const aiQuota = require('../../../lib/aiQuota');
const aiSettings = require('../../../lib/ai/settings');
const aiEngineSettings = require('../../../lib/ai/engineSettings');
const engines = require('../../../lib/ai/engines');
const { models: aiModels, DEFAULTS: AI_DEFAULTS } = require('../../../lib/ai/models');
const logger = require('../../../lib/logger');

const AI_MAX_DAYS = 365;
function aiDays(v, dflt = 30) {
  const n = Number(v);
  if (!Number.isFinite(n) || String(v ?? '').trim() === '') return dflt;
  return Math.min(Math.max(Math.trunc(n), 1), AI_MAX_DAYS);
}

// Cost in rupees for a row's tokens, given the rate table. LEFT JOIN so an
// unpriced model still contributes its tokens; COALESCE(...,0) on the rate
// means it contributes zero cost rather than dropping the row to NULL.
// What the provider actually charged when it said (cost_inr, recorded from
// OpenRouter's usage.cost since the AI audit of 2026-09-28), otherwise the
// operator's rate card. The rate card alone could only ever price the tokens
// the log recorded, and the streaming paths recorded no prompt tokens at all.
const COST_SQL = `
  COALESCE(l.cost_inr,
    COALESCE(r.prompt_per_1k_inr, 0)     * l.tokens_prompt     / 1000.0
  + COALESCE(r.completion_per_1k_inr, 0) * l.tokens_completion / 1000.0)`;

// ── GET /ai/overview ─────────────────────────────────────────────────────────
router.get('/ai/overview', async (req, res, next) => {
  try {
    const days = aiDays(req.query.days);
    const [totals, unpriced, settings] = await Promise.all([
      pool.query(
        `SELECT count(*)::int                                   AS requests,
                COALESCE(SUM(l.tokens_total), 0)::bigint         AS tokens,
                COALESCE(SUM(l.tokens_prompt), 0)::bigint        AS tokens_prompt,
                COALESCE(SUM(l.tokens_completion), 0)::bigint    AS tokens_completion,
                count(DISTINCT u.organization_id)::int           AS studios,
                count(DISTINCT l.user_id)::int                   AS users,
                COALESCE(ROUND(AVG(NULLIF(l.latency_ms, 0)))::int, 0) AS avg_latency_ms,
                -- A fallback means the primary provider failed. A rising rate
                -- is an availability problem, not a usage one, so it is
                -- surfaced next to the volume rather than buried.
                count(*) FILTER (WHERE l.used_fallback)::int     AS fallbacks,
                COALESCE(SUM(${COST_SQL}), 0)::numeric           AS cost_inr
           FROM ai_usage_log l
           LEFT JOIN users u ON u.id = l.user_id
           LEFT JOIN ai_model_rates r ON r.model = l.model
          WHERE l.created_at >= now() - ($1 || ' days')::interval`,
        [String(days)]
      ),
      pool.query(
        `SELECT DISTINCT l.model
           FROM ai_usage_log l
           LEFT JOIN ai_model_rates r ON r.model = l.model
          WHERE l.created_at >= now() - ($1 || ' days')::interval
            AND l.model IS NOT NULL
            AND l.cost_inr IS NULL -- the provider's own charge prices a call
            AND (r.model IS NULL OR (r.prompt_per_1k_inr = 0 AND r.completion_per_1k_inr = 0))
          ORDER BY 1`,
        [String(days)]
      ),
      aiQuota.loadSettings(),
    ]);

    const t = totals.rows[0];
    res.json({
      data: {
        window_days: days,
        ...t,
        tokens: Number(t.tokens),
        tokens_prompt: Number(t.tokens_prompt),
        tokens_completion: Number(t.tokens_completion),
        cost_inr: Number(t.cost_inr),
        fallback_pct: t.requests ? Math.round((t.fallbacks / t.requests) * 1000) / 10 : 0,
        // The honesty valve: a non-empty list means cost_inr is a floor, not a
        // total, and the UI is expected to say so.
        unpriced_models: unpriced.rows.map((r) => r.model),
        enforcement_enabled: settings.enforcement_enabled,
        default_monthly_tokens: settings.default_monthly_tokens === null
          ? null : Number(settings.default_monthly_tokens),
      },
    });
  } catch (err) { next(err); }
});

// ── GET /ai/by-studio ────────────────────────────────────────────────────────
// Ranked by tokens, with each studio's allowance beside its usage — the two
// numbers an operator compares are useless apart.
router.get('/ai/by-studio', async (req, res, next) => {
  try {
    const days = aiDays(req.query.days);
    const { rows } = await pool.query(
      `WITH usage AS (
         -- Prefer the organization_id stamped on the row (resolved from the
         -- authenticated user at write time); the join through users answers
         -- only for legacy rows written before 234, so a transferred
         -- trainer's new rows attribute to the org the row names, not to
         -- wherever that user sits today.
         SELECT COALESCE(l.organization_id, u.organization_id) AS organization_id,
                count(*)::int                                AS requests,
                COALESCE(SUM(l.tokens_total), 0)::bigint      AS tokens,
                COALESCE(SUM(${COST_SQL}), 0)::numeric        AS cost_inr,
                max(l.created_at)                             AS last_used_at,
                -- Usage inside the current calendar month is what a monthly
                -- allowance is measured against; the window above may be
                -- longer or shorter and must not be compared to the limit.
                COALESCE(SUM(l.tokens_total)
                  FILTER (WHERE l.created_at >= ${aiQuota.PERIOD_SQL}), 0)::bigint AS tokens_this_month
           FROM ai_usage_log l
           JOIN users u ON u.id = l.user_id
           LEFT JOIN ai_model_rates r ON r.model = l.model
          WHERE l.created_at >= now() - ($1 || ' days')::interval
            AND COALESCE(l.organization_id, u.organization_id) IS NOT NULL
          GROUP BY COALESCE(l.organization_id, u.organization_id)
       )
       SELECT o.id AS organization_id, o.name AS organization_name, o.plan_code,
              usage.requests, usage.tokens::bigint, usage.cost_inr,
              usage.tokens_this_month::bigint, usage.last_used_at,
              lim.monthly_tokens, (lim.organization_id IS NOT NULL) AS has_own_limit
         FROM usage
         JOIN organizations o ON o.id = usage.organization_id
         LEFT JOIN organization_ai_limits lim ON lim.organization_id = o.id
        WHERE o.status <> 'deleted'
        ORDER BY usage.tokens DESC
        LIMIT 200`,
      [String(days)]
    );

    const settings = await aiQuota.loadSettings();
    const dflt = settings.default_monthly_tokens === null ? null : Number(settings.default_monthly_tokens);

    res.json({
      data: rows.map((r) => {
        // Mirrors lib/aiQuota.limitFor: an existing row wins even when NULL,
        // because that is an operator exempting the studio.
        const limit = r.has_own_limit
          ? (r.monthly_tokens === null ? null : Number(r.monthly_tokens))
          : dflt;
        const used = Number(r.tokens_this_month);
        return {
          ...r,
          tokens: Number(r.tokens),
          tokens_this_month: used,
          cost_inr: Number(r.cost_inr),
          limit,
          limit_source: r.has_own_limit ? 'studio' : (dflt === null ? 'none' : 'default'),
          used_pct: limit ? Math.round((used / limit) * 1000) / 10 : null,
          over: limit !== null && used >= limit,
        };
      }),
    });
  } catch (err) { next(err); }
});

// ── GET /ai/by-model ─────────────────────────────────────────────────────────
router.get('/ai/by-model', async (req, res, next) => {
  try {
    const days = aiDays(req.query.days);
    const { rows } = await pool.query(
      `SELECT l.model, l.provider,
              count(*)::int                              AS requests,
              COALESCE(SUM(l.tokens_total), 0)::bigint    AS tokens,
              COALESCE(SUM(${COST_SQL}), 0)::numeric      AS cost_inr,
              COALESCE(ROUND(AVG(NULLIF(l.latency_ms, 0)))::int, 0) AS avg_latency_ms,
              count(*) FILTER (WHERE l.used_fallback)::int AS fallbacks,
              (r.model IS NOT NULL AND (r.prompt_per_1k_inr > 0 OR r.completion_per_1k_inr > 0)) AS priced
         FROM ai_usage_log l
         LEFT JOIN ai_model_rates r ON r.model = l.model
        WHERE l.created_at >= now() - ($1 || ' days')::interval
        GROUP BY l.model, l.provider, r.model, r.prompt_per_1k_inr, r.completion_per_1k_inr
        ORDER BY 4 DESC`,
      [String(days)]
    );
    res.json({
      data: rows.map((r) => ({ ...r, tokens: Number(r.tokens), cost_inr: Number(r.cost_inr) })),
    });
  } catch (err) { next(err); }
});

// ── GET /ai/trend ────────────────────────────────────────────────────────────
// Daily series on a continuous date spine, so a day with no AI use renders as
// a zero instead of vanishing and flattening the trend.
router.get('/ai/trend', async (req, res, next) => {
  try {
    const days = aiDays(req.query.days);
    const { rows } = await pool.query(
      `WITH spine AS (
         SELECT generate_series(
           date_trunc('day', now()) - (($1::int - 1) || ' days')::interval,
           date_trunc('day', now()), '1 day'
         )::date AS day
       ),
       u AS (
         SELECT date_trunc('day', l.created_at)::date AS day,
                count(*)::int AS requests,
                COALESCE(SUM(l.tokens_total), 0)::bigint AS tokens,
                COALESCE(SUM(${COST_SQL}), 0)::numeric AS cost_inr
           FROM ai_usage_log l
           LEFT JOIN ai_model_rates r ON r.model = l.model
          WHERE l.created_at >= date_trunc('day', now()) - (($1::int - 1) || ' days')::interval
          GROUP BY 1
       )
       SELECT to_char(s.day, 'YYYY-MM-DD') AS day,
              COALESCE(u.requests, 0) AS requests,
              COALESCE(u.tokens, 0)::bigint AS tokens,
              COALESCE(u.cost_inr, 0)::numeric AS cost_inr
         FROM spine s LEFT JOIN u ON u.day = s.day
        ORDER BY s.day`,
      [days]
    );
    res.json({ data: rows.map((r) => ({ ...r, tokens: Number(r.tokens), cost_inr: Number(r.cost_inr) })) });
  } catch (err) { next(err); }
});

// ── GET|PUT /ai/settings ─────────────────────────────────────────────────────
router.get('/ai/settings', async (req, res, next) => {
  try {
    const [settings, rates] = await Promise.all([
      aiQuota.loadSettings(),
      pool.query('SELECT * FROM ai_model_rates ORDER BY model'),
    ]);
    res.json({ data: { ...settings, rates: rates.rows } });
  } catch (err) { next(err); }
});

router.put('/ai/settings', async (req, res, next) => {
  try {
    const patch = {};
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'enforcement_enabled')) {
      patch.enforcement_enabled = Boolean(req.body.enforcement_enabled);
    }
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'default_monthly_tokens')) {
      const v = req.body.default_monthly_tokens;
      // null is meaningful — it clears the platform default back to unlimited.
      if (v === null || v === '') patch.default_monthly_tokens = null;
      else {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0) {
          return res.status(400).json({ error: { code: 'VALIDATION', message: 'default_monthly_tokens must be a non-negative number or null' } });
        }
        patch.default_monthly_tokens = Math.trunc(n);
      }
    }
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'monthly_cost_inr')) {
      const v = req.body.monthly_cost_inr;
      // null clears the budget. The Command Center card then reports spend
      // without grading it, which is different from a budget of zero.
      if (v === null || v === '') patch.monthly_cost_inr = null;
      else {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0) {
          return res.status(400).json({ error: { code: 'VALIDATION', message: 'monthly_cost_inr must be a non-negative number or null' } });
        }
        patch.monthly_cost_inr = Math.round(n * 100) / 100;
      }
    }
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'warn_at_pct')) {
      const n = Number(req.body.warn_at_pct);
      if (!Number.isFinite(n) || n <= 0 || n > 100) {
        return res.status(400).json({ error: { code: 'VALIDATION', message: 'warn_at_pct must be between 1 and 100' } });
      }
      patch.warn_at_pct = Math.trunc(n);
    }
    if (!Object.keys(patch).length) {
      return res.status(400).json({ error: { code: 'VALIDATION', message: 'No fields to update' } });
    }

    const before = await aiQuota.loadSettings();
    const cols = Object.keys(patch);
    const { rows } = await pool.query(
      `UPDATE ai_platform_settings
          SET ${cols.map((c, i) => `${c} = $${i + 1}`).join(', ')}, updated_at = now(), updated_by = $${cols.length + 1}
        WHERE id = TRUE RETURNING *`,
      [...cols.map((c) => patch[c]), req.user?.name || null]
    );

    // Switching enforcement on is the consequential one — it can start
    // refusing requests — so how many studios are already over is recorded
    // with it, not left to be reconstructed afterwards.
    let wouldBlock = null;
    if (patch.enforcement_enabled === true) {
      const { rows: over } = await pool.query(
        `SELECT count(*)::int AS n FROM (
           SELECT u.organization_id, SUM(l.tokens_total) AS used
             FROM ai_usage_log l JOIN users u ON u.id = l.user_id
            WHERE l.created_at >= ${aiQuota.PERIOD_SQL} AND u.organization_id IS NOT NULL
            GROUP BY u.organization_id
         ) s
         LEFT JOIN organization_ai_limits lim ON lim.organization_id = s.organization_id
        WHERE COALESCE(lim.monthly_tokens, $1::bigint) IS NOT NULL
          AND s.used >= COALESCE(lim.monthly_tokens, $1::bigint)`,
        [rows[0].default_monthly_tokens]
      );
      wouldBlock = over[0].n;
    }

    await pool.query(
      `INSERT INTO activity_log
         (user_id, user_name, action, entity_type, entity_id, old_data, new_data, ip_address, user_agent)
       VALUES ($1,$2,'ai_settings_updated','ai_platform',NULL,$3,$4,$5,$6)`,
      [req.user?.id || null, req.user?.name || null,
       { enforcement_enabled: before.enforcement_enabled, default_monthly_tokens: before.default_monthly_tokens,
         monthly_cost_inr: before.monthly_cost_inr ?? null },
       { ...patch, ...(wouldBlock !== null ? { studios_already_over: wouldBlock } : {}) },
       req.ip || null, req.get('user-agent') || null]
    );

    res.json({ data: rows[0], studios_already_over: wouldBlock });
  } catch (err) { next(err); }
});

// ── PUT /ai/rates/:model ─────────────────────────────────────────────────────
router.put('/ai/rates/:model', async (req, res, next) => {
  try {
    const prompt = Number(req.body?.prompt_per_1k_inr ?? 0);
    const completion = Number(req.body?.completion_per_1k_inr ?? 0);
    if (![prompt, completion].every((n) => Number.isFinite(n) && n >= 0)) {
      return res.status(400).json({ error: { code: 'VALIDATION', message: 'Rates must be non-negative numbers' } });
    }

    const { rows } = await pool.query(
      `INSERT INTO ai_model_rates (model, provider, prompt_per_1k_inr, completion_per_1k_inr, updated_by)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (model) DO UPDATE
         SET provider = EXCLUDED.provider, prompt_per_1k_inr = EXCLUDED.prompt_per_1k_inr,
             completion_per_1k_inr = EXCLUDED.completion_per_1k_inr,
             updated_at = now(), updated_by = EXCLUDED.updated_by
       RETURNING *`,
      [req.params.model, req.body?.provider || null, prompt, completion, req.user?.name || null]
    );

    await audit(req, 'ai_rate_updated', 'ai_model_rate', req.params.model,
      { prompt_per_1k_inr: prompt, completion_per_1k_inr: completion });
    res.json({ data: rows[0] });
  } catch (err) { next(err); }
});

// ── GET|PUT /ai/routing ──────────────────────────────────────────────────────
//
// Which MODEL each tier resolves to. Deliberately a separate endpoint from
// /ai/settings, which governs quota enforcement and cost rates: those decide
// how much a studio may spend, this decides what it spends it on. Folding them
// into one payload would mean an operator adjusting a token allowance and an
// operator swapping a deprecated model share a request shape, an audit action
// and a blast radius, when only one of them can take the whole platform down.
//
// Tiers come from environment variables today (AI_PRIMARY_MODEL and friends),
// which was right — it kept model names out of the source — but it makes
// changing one a Render edit plus a redeploy. When a provider deprecates a
// model mid-afternoon that is the wrong shape of operation.
//
// An empty override means "follow the environment variable", which is what
// every deploy starts as, so this endpoint existing changes nothing until an
// operator sets a value. See lib/ai/settings.js for why a database outage
// cannot alter routing either.

// A model id is an opaque provider string ("vendor/model:tag"). We cannot
// check that it exists — only the provider knows — but we can refuse the
// shapes that are certainly wrong, so a typo fails here rather than turning
// into a run of provider 400s on live traffic with no obvious cause.
const MODEL_ID_RE = /^[\w.-]+\/[\w.-]+(:[\w.-]+)?$/;

function readModelField(body, key) {
  const raw = body[key];
  // undefined = "leave this tier alone"; null or '' = "clear the override and
  // go back to the environment variable". Those are genuinely different
  // intents, and conflating them makes clearing an override impossible.
  if (raw === undefined) return { skip: true };
  if (raw === null || String(raw).trim() === '') return { value: null };
  const v = String(raw).trim();
  if (v.length > 200 || !MODEL_ID_RE.test(v)) {
    return { error: `${key} must look like "vendor/model" or "vendor/model:tag"` };
  }
  return { value: v };
}

router.get('/ai/routing', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT primary_model, secondary_model, fallback_model,
              updated_by_name, updated_at
         FROM platform_ai_settings WHERE id = 'singleton'`
    );
    const row = rows[0] || {};
    res.json({
      data: {
        override: {
          primary: row.primary_model ?? null,
          secondary: row.secondary_model ?? null,
          fallback: row.fallback_model ?? null,
        },
        // What a request would route to right now. Returned alongside the
        // override so an operator can see which tiers are following their
        // setting and which are still on the environment, rather than
        // inferring it from a blank field.
        effective: {
          primary: aiModels.primary,
          secondary: aiModels.secondary,
          fallback: aiModels.fallback,
        },
        from_env: {
          primary: process.env.AI_PRIMARY_MODEL || null,
          secondary: process.env.AI_SECONDARY_MODEL || null,
          fallback: process.env.AI_FALLBACK_MODEL || null,
        },
        defaults: AI_DEFAULTS,
        updated_by_name: row.updated_by_name ?? null,
        updated_at: row.updated_at ?? null,
      },
    });
  } catch (err) { next(err); }
});

router.put('/ai/routing', async (req, res, next) => {
  try {
    const body = req.body || {};
    const fields = {};
    for (const tier of ['primary', 'secondary', 'fallback']) {
      const r = readModelField(body, `${tier}_model`);
      if (r.error) return res.status(400).json({ error: { code: 'VALIDATION', message: r.error } });
      if (!r.skip) fields[`${tier}_model`] = r.value;
    }
    if (!Object.keys(fields).length) {
      return res.status(400).json({ error: { code: 'VALIDATION', message: 'No fields to update' } });
    }

    // The previous values go in the audit row. "Changed the primary model"
    // without the old value cannot be undone by whoever reads the log at 3am,
    // which is exactly when this entry gets read.
    const { rows: before } = await pool.query(
      `SELECT primary_model, secondary_model, fallback_model
         FROM platform_ai_settings WHERE id = 'singleton'`
    );

    const cols = Object.keys(fields);
    const { rows } = await pool.query(
      `UPDATE platform_ai_settings
          SET ${cols.map((c, i) => `${c} = $${i + 1}`).join(', ')},
              updated_by = $${cols.length + 1},
              updated_by_name = $${cols.length + 2},
              updated_at = now()
        WHERE id = 'singleton'
      RETURNING primary_model, secondary_model, fallback_model, updated_at`,
      [...cols.map((c) => fields[c]), req.user?.id || null, req.user?.name || null]
    );

    // Refresh this instance immediately so the operator sees their own change
    // take effect rather than waiting out the poll interval. Other instances
    // pick it up on their next refresh.
    await aiSettings.refresh();

    await pool.query(
      `INSERT INTO activity_log
         (user_id, user_name, action, entity_type, entity_id, old_data, new_data, ip_address, user_agent)
       VALUES ($1,$2,'ai_routing_updated','ai_platform','singleton',$3,$4,$5,$6)`,
      [req.user?.id || null, req.user?.name || null,
       before[0] || {}, rows[0] || {}, req.ip || null, req.get('user-agent') || null]
    );

    res.json({ data: rows[0] });
  } catch (err) { next(err); }
});
// ── GET|PUT /ai/engine — exclusive dual-engine global switch ─────────────────
//
// One row in ai_engine_settings decides which engine serves every NEW AI
// request. Writes carry config_version as an optimistic-concurrency token: a
// stale write is refused instead of silently overwriting another operator's
// change. Switching to OpenCode requires an explicit privacy/commercial policy
// acknowledgment, a reachable runtime, and at least one eligible model.
const AI_ENGINE_MODEL_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._:/-]+$/;

function serializeEngineRow(row) {
  const r = aiEngineSettings.normalizeRow(row);
  return {
    ...r,
    updated_by: row?.updated_by ?? null,
    updated_by_name: row?.updated_by_name ?? null,
    updated_at: row?.updated_at ?? null,
  };
}

function serializeEngineConfig(row) {
  const r = aiEngineSettings.normalizeRow(row);
  return {
    active_engine: r.active_engine,
    opencode_model: r.opencode_model,
    opencode_allowed_tools: r.opencode_allowed_tools,
    opencode_require_free: r.opencode_require_free,
    opencode_allow_paid: r.opencode_allow_paid,
    opencode_policy_ack: r.opencode_policy_ack,
  };
}

function engineModelEligible(model, snapshot) {
  if (!model || model.enabled === false) return false;
  if ((model.type || 'chat') !== 'chat') return false;
  if (model.free) return true;
  return snapshot.opencode_allow_paid === true && snapshot.opencode_require_free === false;
}

async function persistEngineModels(engine, models) {
  const rows = (Array.isArray(models) ? models : []).slice(0, 500)
    .filter((m) => m && m.id)
    .map((m) => ({
      provider: String(m.providerID || m.provider || engine).slice(0, 120),
      model_id: String(m.id).slice(0, 200),
      name: m.name ? String(m.name).slice(0, 200) : null,
      free: Boolean(m.free),
      enabled: m.enabled !== false,
      context_limit: Number.isFinite(Number(m.context_limit)) ? Number(m.context_limit) : null,
      output_limit: Number.isFinite(Number(m.output_limit)) ? Number(m.output_limit) : null,
      capabilities: m.capabilities ?? null,
      meta: { type: m.type || 'chat', status: m.status ?? null, cost: m.cost ?? null },
    }));
  if (!rows.length) return;
  let client = null;
  try {
    // Serialise whole-catalogue replacement per engine: under READ COMMITTED a
    // concurrent same-statement replace would otherwise leave both catalogues
    // mixed because its DELETE cannot see rows committed after its snapshot.
    // The lock statement runs first so the following DELETE takes a fresh
    // snapshot after any waiting writer commits. The CTE keeps the replace
    // all-or-nothing if the insert fails.
    client = await pool.connect();
    await client.query('BEGIN');
    await client.query(
      "SELECT pg_advisory_xact_lock(hashtext('ai_engine_model_cache'), hashtext($1))",
      [engine]
    );
    await client.query(
      `WITH removed AS (DELETE FROM ai_engine_model_cache WHERE engine = $1)
       INSERT INTO ai_engine_model_cache
         (engine, provider, model_id, name, free, enabled, context_limit, output_limit, capabilities, meta, fetched_at)
       SELECT $1, x.provider, x.model_id, x.name, x.free, x.enabled,
              x.context_limit, x.output_limit, x.capabilities, x.meta, now()
         FROM jsonb_to_recordset($2::jsonb) AS x(
           provider text, model_id text, name text, free boolean, enabled boolean,
           context_limit integer, output_limit integer, capabilities jsonb, meta jsonb
         )
       ON CONFLICT (engine, provider, model_id) DO UPDATE
         SET name = EXCLUDED.name, free = EXCLUDED.free, enabled = EXCLUDED.enabled,
             context_limit = EXCLUDED.context_limit, output_limit = EXCLUDED.output_limit,
             capabilities = EXCLUDED.capabilities, meta = EXCLUDED.meta, fetched_at = now()`,
      [engine, JSON.stringify(rows)]
    );
    await client.query('COMMIT');
  } catch (err) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    logger.warn({ err: err.message, engine }, 'ai_engine_model_cache_write_failed');
  } finally {
    if (client && typeof client.release === 'function') client.release();
  }
}

async function readCachedEngineModels(engine, snapshot) {
  try {
    const { rows } = await pool.query(
      `SELECT provider, model_id, name, free, enabled, context_limit, output_limit,
              capabilities, meta, fetched_at
         FROM ai_engine_model_cache
        WHERE engine = $1
        ORDER BY provider, model_id
        LIMIT 500`,
      [engine]
    );
    return rows.map((r) => {
      const model = {
        engine,
        id: r.model_id,
        providerID: r.provider,
        provider: engine,
        name: r.name || r.model_id,
        free: Boolean(r.free),
        enabled: r.enabled !== false,
        type: r.meta?.type || 'chat',
        status: r.meta?.status ?? null,
        context_limit: r.context_limit ?? null,
        output_limit: r.output_limit ?? null,
        capabilities: r.capabilities ?? null,
        cost: r.meta?.cost ?? null,
        fetched_at: r.fetched_at,
      };
      return { ...model, eligible: engine === 'opencode' ? engineModelEligible(model, snapshot) : model.free };
    });
  } catch (err) {
    logger.warn({ err: err.message, engine }, 'ai_engine_model_cache_read_failed');
    return [];
  }
}

router.get('/ai/engine', async (req, res, next) => {
  try {
    const { rows } = await pool.query('SELECT * FROM ai_engine_settings WHERE id = TRUE');
    const row = rows[0] || aiEngineSettings.DEFAULTS;
    res.json({
      data: {
        ...serializeEngineRow(row),
        engines: aiEngineSettings.ENGINES,
        allowed_tools: aiEngineSettings.ALLOWED_TOOL_OPTIONS,
      },
    });
  } catch (err) { next(err); }
});

router.get('/ai/engine/models', async (req, res, next) => {
  try {
    const engineName = req.query.engine ? String(req.query.engine) : aiEngineSettings.activeEngine();
    if (!aiEngineSettings.ENGINES.includes(engineName)) {
      return res.status(400).json({ error: { code: 'VALIDATION', message: 'Unknown engine.' } });
    }
    // Read the settings row so eligibility reflects the latest committed policy.
    const { rows: settingRows } = await pool.query('SELECT * FROM ai_engine_settings WHERE id = TRUE');
    const snapshot = aiEngineSettings.normalizeRow(settingRows[0]);
    const adapter = engines.engineFor(engineName);
    const fresh = req.query.refresh === '1' || req.query.fresh === 'true';
    try {
      const discovered = await adapter.listModels({ fresh });
      const models = discovered.map((m) => ({
        ...m,
        eligible: engineName === 'opencode' ? engineModelEligible(m, snapshot) : m.free,
      }));
      await persistEngineModels(engineName, discovered);
      res.json({ data: { engine: engineName, models, stale: false } });
    } catch (err) {
      const cached = await readCachedEngineModels(engineName, snapshot);
      res.json({
        data: {
          engine: engineName,
          models: cached,
          stale: true,
          problem: String(err?.message || 'Model catalogue could not be loaded').slice(0, 200),
        },
      });
    }
  } catch (err) { next(err); }
});

router.get('/ai/engine/health', async (req, res, next) => {
  try {
    const [settingRows, openrouterHealth, opencodeHealth] = await Promise.all([
      pool.query('SELECT active_engine, config_version FROM ai_engine_settings WHERE id = TRUE'),
      engines.engineFor('openrouter').health(),
      engines.engineFor('opencode').health(),
    ]);
    const snap = aiEngineSettings.snapshot();
    const row = settingRows.rows[0] || {};
    res.json({
      data: {
        active_engine: row.active_engine || snap.active_engine,
        config_version: Number(row.config_version) || snap.config_version,
        engines: { openrouter: openrouterHealth, opencode: opencodeHealth },
      },
    });
  } catch (err) { next(err); }
});

router.get('/ai/engine/audit', async (req, res, next) => {
  try {
    const rawLimit = Number(req.query.limit);
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 200) : 50;
    const rawBefore = req.query.before === undefined ? null : Number(req.query.before);
    if (rawBefore !== null && (!Number.isInteger(rawBefore) || rawBefore < 1)) {
      return res.status(400).json({ error: { code: 'VALIDATION', message: 'before must be a positive integer.' } });
    }
    const { rows } = await pool.query(
      `SELECT id, action, previous_engine, new_engine, config_version, old_config, new_config,
              actor_id, actor_name, ip_address, user_agent, created_at
         FROM ai_engine_audit_log
        WHERE ($1::bigint IS NULL OR id < $1::bigint)
        ORDER BY id DESC
        LIMIT $2`,
      [rawBefore, limit]
    );
    res.json({ data: rows.map((r) => ({ ...r, id: Number(r.id) })) });
  } catch (err) { next(err); }
});

router.put('/ai/engine', async (req, res, next) => {
  try {
    const body = req.body || {};
    const expectedVersion = Number(body.config_version);
    if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
      return res.status(400).json({ error: { code: 'VALIDATION', message: 'config_version must be a positive integer.' } });
    }

    const { rows: currentRows } = await pool.query('SELECT * FROM ai_engine_settings WHERE id = TRUE');
    const current = currentRows[0];
    if (!current) {
      return res.status(503).json({ error: { code: 'ENGINE_CONFIG_UNAVAILABLE', message: 'AI engine settings row is missing; run migrations.' } });
    }
    if (Number(current.config_version) !== expectedVersion) {
      return res.status(409).json({
        error: {
          code: 'VERSION_CONFLICT',
          message: `AI engine settings changed (current version ${Number(current.config_version)}). Reload and try again.`,
          config_version: Number(current.config_version),
        },
      });
    }

    const before = aiEngineSettings.normalizeRow(current);
    const next = { ...before };
    let sawField = false;
    const invalid = (message) => res.status(400).json({ error: { code: 'VALIDATION', message } });

    if (Object.prototype.hasOwnProperty.call(body, 'active_engine')) {
      sawField = true;
      if (!aiEngineSettings.ENGINES.includes(body.active_engine)) {
        return invalid(`active_engine must be one of: ${aiEngineSettings.ENGINES.join(', ')}.`);
      }
      next.active_engine = body.active_engine;
    }
    if (Object.prototype.hasOwnProperty.call(body, 'opencode_model')) {
      sawField = true;
      const raw = body.opencode_model;
      if (raw === null || raw === '') next.opencode_model = null;
      else if (typeof raw !== 'string') return invalid('opencode_model must be a string or null.');
      else {
        const model = raw.trim();
        if (model.length > 200 || !AI_ENGINE_MODEL_RE.test(model)) {
          return invalid('opencode_model must look like "provider/model".');
        }
        next.opencode_model = model;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, 'opencode_allowed_tools')) {
      sawField = true;
      const tools = body.opencode_allowed_tools;
      if (!Array.isArray(tools)) return invalid('opencode_allowed_tools must be an array.');
      const unknown = tools.filter((t) => typeof t !== 'string' || !aiEngineSettings.SAFE_TOOL_ALLOWLIST.includes(t));
      if (unknown.length) {
        return invalid(`Unknown or disallowed tool. Allowed: ${aiEngineSettings.SAFE_TOOL_ALLOWLIST.join(', ')}.`);
      }
      next.opencode_allowed_tools = aiEngineSettings.normalizeTools(tools);
    }
    for (const key of ['opencode_require_free', 'opencode_allow_paid', 'opencode_policy_ack']) {
      if (!Object.prototype.hasOwnProperty.call(body, key)) continue;
      sawField = true;
      if (typeof body[key] !== 'boolean') return invalid(`${key} must be a boolean.`);
      next[key] = body[key];
    }
    if (!sawField) {
      return res.status(400).json({ error: { code: 'VALIDATION', message: 'No fields to update' } });
    }
    if (next.opencode_require_free && next.opencode_allow_paid) {
      return invalid('opencode_allow_paid cannot be true while opencode_require_free is true.');
    }

    let effectiveModel = null;
    if (next.active_engine === 'opencode') {
      if (!next.opencode_policy_ack) {
        return res.status(409).json({
          error: {
            code: 'POLICY_NOT_ACKNOWLEDGED',
            message: 'Acknowledge the OpenCode provider privacy and commercial-usage terms before enabling OpenCode.',
          },
        });
      }
      const opencode = engines.engineFor('opencode');
      if (!opencode.isConfigured()) {
        return res.status(409).json({
          error: {
            code: 'ENGINE_NOT_READY',
            message: opencode.configurationProblem() || 'OpenCode runtime is not configured.',
          },
        });
      }
      const health = await opencode.health();
      if (!health.ok) {
        return res.status(409).json({
          error: {
            code: 'ENGINE_NOT_READY',
            message: String(health.problem || `OpenCode is ${health.state}.`).slice(0, 200),
            state: health.state,
          },
        });
      }
      try {
        const chain = await opencode.resolveChain(next);
        effectiveModel = chain[0]?.model ?? null;
      } catch (err) {
        return res.status(409).json({
          error: {
            code: err?.code || 'NO_ELIGIBLE_MODEL',
            message: String(err?.message || 'No eligible OpenCode model is available.').slice(0, 200),
          },
        });
      }
    }

    const action = before.active_engine !== next.active_engine ? 'engine_switched' : 'engine_config_updated';
    const oldConfig = serializeEngineConfig(current);
    const newConfig = { ...serializeEngineConfig(next) };
    const { rows: updatedRows } = await pool.query(
      `WITH updated AS (
         UPDATE ai_engine_settings
            SET active_engine = $1,
                opencode_model = $2,
                opencode_allowed_tools = $3::jsonb,
                opencode_require_free = $4,
                opencode_allow_paid = $5,
                opencode_policy_ack = $6,
                config_version = config_version + 1,
                updated_by = $7,
                updated_by_name = $8,
                updated_at = now()
          WHERE id = TRUE AND config_version = $9
         RETURNING *
       ), logged AS (
         INSERT INTO ai_engine_audit_log
           (action, previous_engine, new_engine, config_version, old_config, new_config,
            actor_id, actor_name, ip_address, user_agent)
         SELECT $10, $11, $12, updated.config_version, $13::jsonb, $14::jsonb,
                $7, $8, $15, $16
           FROM updated
       )
       SELECT * FROM updated`,
      [
        next.active_engine, next.opencode_model, JSON.stringify(next.opencode_allowed_tools),
        next.opencode_require_free, next.opencode_allow_paid, next.opencode_policy_ack,
        req.user?.id || null, req.user?.name || null, expectedVersion,
        action, before.active_engine, next.active_engine,
        JSON.stringify(oldConfig), JSON.stringify(newConfig),
        req.ip || null, req.get('user-agent') || null,
      ]
    );
    if (!updatedRows[0]) {
      const { rows: latest } = await pool.query('SELECT config_version FROM ai_engine_settings WHERE id = TRUE');
      return res.status(409).json({
        error: {
          code: 'VERSION_CONFLICT',
          message: 'AI engine settings changed concurrently. Reload and try again.',
          config_version: latest[0] ? Number(latest[0].config_version) : null,
        },
      });
    }

    // Refresh the writing instance immediately; other instances pick the
    // change up on their next poll, without a restart.
    aiEngineSettings.setFromRow(updatedRows[0]);

    await audit(req, action === 'engine_switched' ? 'ai_engine_switched' : 'ai_engine_updated',
      'ai_engine', null, {
        previous_engine: before.active_engine,
        new_engine: next.active_engine,
        config_version: Number(updatedRows[0].config_version),
      });

    res.json({ data: serializeEngineRow(updatedRows[0]), effective_model: effectiveModel });
  } catch (err) { next(err); }
});

// ── PUT|DELETE /organizations/:id/ai-limit ───────────────────────────────────
router.put('/organizations/:id/ai-limit', async (req, res, next) => {
  try {
    const { rows: org } = await pool.query('SELECT id, name FROM organizations WHERE id = $1', [req.params.id]);
    if (!org[0]) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Studio not found' } });

    const v = req.body?.monthly_tokens;
    let tokens;
    // null here is an explicit exemption, not "unset" — see lib/aiQuota.js.
    if (v === null || v === '') tokens = null;
    else {
      const n = Number(v);
      if (!Number.isFinite(n) || n < 0) {
        return res.status(400).json({ error: { code: 'VALIDATION', message: 'monthly_tokens must be a non-negative number or null' } });
      }
      tokens = Math.trunc(n);
    }

    const { rows } = await pool.query(
      `INSERT INTO organization_ai_limits (organization_id, monthly_tokens, reason, set_by, set_by_name)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (organization_id) DO UPDATE
         SET monthly_tokens = EXCLUDED.monthly_tokens, reason = EXCLUDED.reason,
             set_by = EXCLUDED.set_by, set_by_name = EXCLUDED.set_by_name, updated_at = now()
       RETURNING *`,
      [req.params.id, tokens, String(req.body?.reason || '').trim().slice(0, 500) || null,
       req.user?.id || null, req.user?.name || null]
    );

    await audit(req, 'ai_limit_set', 'organization', req.params.id,
      { monthly_tokens: tokens, studio: org[0].name, reason: rows[0].reason });
    res.json({ data: rows[0] });
  } catch (err) { next(err); }
});

router.delete('/organizations/:id/ai-limit', async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      'DELETE FROM organization_ai_limits WHERE organization_id = $1 RETURNING *', [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'No limit set' } });
    await audit(req, 'ai_limit_cleared', 'organization', req.params.id,
      { previous_monthly_tokens: rows[0].monthly_tokens });
    res.json({ data: { cleared: true } });
  } catch (err) { next(err); }
});

module.exports = router;
