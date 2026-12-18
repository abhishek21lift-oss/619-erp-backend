'use strict';
// Exclusive global AI engine switch + OpenCode policy, cached in-process.
//
// One row in ai_engine_settings decides which engine serves every NEW AI
// request. Requests read snapshot() ONCE at entry and finish on that engine,
// so a switch never changes the engine under an in-flight request.
//
// Same failure argument as lib/ai/settings.js: the cache starts on the
// conservative default (openrouter, the existing provider path), and a failed
// refresh keeps the last known row instead of silently changing live traffic.

const pool = require('../../db/pool');
const logger = require('../logger');

const ENGINES = Object.freeze(['openrouter', 'opencode']);

// The ONLY tools an operator may ever enable inside the OpenCode runtime.
// Read-only tools inside the empty per-request workspace. Shell, edit/write,
// network, subagents and external-directory access are permanently denied.
const ALLOWED_TOOL_OPTIONS = Object.freeze([
  Object.freeze({ name: 'read', label: 'Read file', description: 'Read a file inside the isolated workspace' }),
  Object.freeze({ name: 'glob', label: 'Glob', description: 'Find files by pattern in the isolated workspace' }),
  Object.freeze({ name: 'grep', label: 'Grep', description: 'Search text inside isolated workspace files' }),
]);
const SAFE_TOOL_ALLOWLIST = Object.freeze(ALLOWED_TOOL_OPTIONS.map((t) => t.name));

const DEFAULTS = Object.freeze({
  active_engine: 'openrouter',
  config_version: 1,
  opencode_model: null,
  opencode_allowed_tools: Object.freeze([]),
  opencode_require_free: true,
  opencode_allow_paid: false,
  opencode_policy_ack: false,
});

const REFRESH_MS = parseInt(process.env.AI_ENGINE_REFRESH_MS, 10) || 15_000;

let cache = null;
let timer = null;

function normalizeTools(value) {
  const out = [];
  for (const raw of Array.isArray(value) ? value : []) {
    const name = String(raw || '').trim();
    if (SAFE_TOOL_ALLOWLIST.includes(name) && !out.includes(name)) out.push(name);
  }
  return out;
}

function normalizeRow(row) {
  if (!row) return { ...DEFAULTS };
  const engine = ENGINES.includes(row.active_engine) ? row.active_engine : DEFAULTS.active_engine;
  const version = Number(row.config_version);
  const model = typeof row.opencode_model === 'string' && row.opencode_model.trim()
    ? row.opencode_model.trim().slice(0, 200)
    : null;
  return {
    active_engine: engine,
    config_version: Number.isInteger(version) && version >= 1 ? version : DEFAULTS.config_version,
    opencode_model: model,
    opencode_allowed_tools: normalizeTools(row.opencode_allowed_tools),
    opencode_require_free: row.opencode_require_free !== false,
    opencode_allow_paid: row.opencode_allow_paid === true,
    opencode_policy_ack: row.opencode_policy_ack === true,
  };
}

function snapshot() {
  return Object.freeze(normalizeRow(cache));
}

function activeEngine() {
  return snapshot().active_engine;
}

function setFromRow(row) {
  cache = normalizeRow(row);
  return snapshot();
}

async function refresh() {
  try {
    const { rows } = await pool.query(
      `SELECT active_engine, config_version, opencode_model, opencode_allowed_tools,
              opencode_require_free, opencode_allow_paid, opencode_policy_ack
         FROM ai_engine_settings WHERE id = TRUE`
    );
    if (rows && rows[0]) setFromRow(rows[0]);
  } catch (err) {
    // Keep last known engine/policy. Never throw on the boot/background path.
    logger.warn({ err: err.message }, 'ai engine settings refresh failed — keeping last known values');
  }
  return snapshot();
}

function start() {
  if (timer) return;
  refresh().catch(() => {});
  timer = setInterval(() => { refresh().catch(() => {}); }, REFRESH_MS);
  if (typeof timer.unref === 'function') timer.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

/** Test seams. Not used in production code. */
function _setCache(v) { cache = v ? normalizeRow(v) : null; }
function _timer() { return timer; }

module.exports = {
  ENGINES,
  SAFE_TOOL_ALLOWLIST,
  ALLOWED_TOOL_OPTIONS,
  DEFAULTS,
  snapshot,
  activeEngine,
  setFromRow,
  normalizeRow,
  normalizeTools,
  refresh,
  start,
  stop,
  _setCache,
  _timer,
};
