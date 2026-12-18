'use strict';
// Persistence and cache reads for the engine model catalogue.
//
// Kept out of the super-admin domain router so the route file stays readable;
// the atomic replacement contract is exercised by superAdmin.aiEngine.test.js
// and ai.dualEngine.realDb.integration.test.js.

const pool = require('../../db/pool');
const logger = require('../logger');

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

module.exports = { engineModelEligible, persistEngineModels, readCachedEngineModels };
