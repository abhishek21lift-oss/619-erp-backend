'use strict';
// Exclusive dual-engine platform endpoints: optimistic concurrency, policy
// acknowledgment, readiness gating, audit trail and stale-cache fallback.

jest.mock('../db/pool', () => {
  const query = jest.fn();
  const client = { query: (...args) => query(...args), release: jest.fn() };
  return { query, connect: jest.fn(async () => client) };
});
jest.mock('../lib/fileStorage', () => ({ saveFile: jest.fn() }));
jest.mock('../middleware/auth', () => ({
  auth: (req, _res, next) => { req.user = { id: 'op-1', name: 'Owner', role: 'super_admin' }; next(); },
  requireTrainer: (...a) => jest.requireActual('../middleware/rbac').requireTrainer(...a),
  invalidateUserCache: jest.fn(),
}));
jest.mock('../lib/ai/engines', () => ({
  engineFor: jest.fn(),
  active: jest.fn(),
  isConfigured: jest.fn(),
  configurationProblem: jest.fn(),
  stop: jest.fn(),
}));

const request = require('supertest');
const express = require('express');
const pool = require('../db/pool');
const engines = require('../lib/ai/engines');
const engineSettings = require('../lib/ai/engineSettings');

const openrouter = { name: 'openrouter', health: jest.fn(), listModels: jest.fn() };
const opencode = {
  name: 'opencode',
  isConfigured: jest.fn(() => true),
  configurationProblem: jest.fn(() => null),
  health: jest.fn(),
  listModels: jest.fn(),
  resolveChain: jest.fn(),
};

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { req.user = { id: 'op-1', name: 'Owner', role: 'super_admin' }; next(); });
  a.use('/api/super-admin', require('../modules/platform/super-admin.routes'));
  a.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  return a;
}

const calls = () => pool.query.mock.calls.map(([sql, params]) => ({ sql: String(sql).replace(/\s+/g, ' ').trim(), params }));
const call = (re) => calls().find((c) => re.test(c.sql));

const ROW = {
  active_engine: 'openrouter',
  config_version: 3,
  opencode_model: null,
  opencode_allowed_tools: [],
  opencode_require_free: true,
  opencode_allow_paid: false,
  opencode_policy_ack: false,
  updated_by: null,
  updated_by_name: null,
  updated_at: null,
};

beforeEach(() => {
  pool.query.mockReset();
  engineSettings._setCache(null);
  engineSettings.stop();
  openrouter.health.mockReset().mockResolvedValue({ engine: 'openrouter', ok: true, state: 'ready' });
  openrouter.listModels.mockReset().mockResolvedValue([]);
  opencode.isConfigured.mockReset().mockReturnValue(true);
  opencode.configurationProblem.mockReset().mockReturnValue(null);
  opencode.health.mockReset().mockResolvedValue({ engine: 'opencode', ok: true, state: 'ready', mode: 'external' });
  opencode.listModels.mockReset().mockResolvedValue([]);
  opencode.resolveChain.mockReset().mockResolvedValue([{ model: 'opencode/free', tier: 'primary' }]);
  engines.engineFor.mockReset().mockImplementation((name) => (name === 'opencode' ? opencode : openrouter));
});

describe('GET /ai/engine', () => {
  it('returns defaults and the safe allowlist before any row exists', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });
    const res = await request(app()).get('/api/super-admin/ai/engine');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      active_engine: 'openrouter',
      config_version: 1,
      opencode_require_free: true,
      opencode_allow_paid: false,
      opencode_policy_ack: false,
    });
    expect(res.body.data.engines).toEqual(['openrouter', 'opencode']);
    expect(res.body.data.allowed_tools.map((t) => t.name)).toEqual(['read', 'glob', 'grep']);
  });
});

describe('PUT /ai/engine validation and concurrency', () => {
  it('requires a positive integer config_version', async () => {
    for (const body of [{}, { config_version: 0 }, { config_version: 'x' }]) {
      const res = await request(app()).put('/api/super-admin/ai/engine').send(body);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION');
    }
    expect(pool.query).not.toHaveBeenCalled();
  });

  it('rejects stale writes with 409 VERSION_CONFLICT and the current version', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ ...ROW, config_version: 7 }] });
    const res = await request(app()).put('/api/super-admin/ai/engine')
      .send({ config_version: 3, active_engine: 'openrouter' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'VERSION_CONFLICT', config_version: 7 });
    expect(call(/UPDATE ai_engine_settings/)).toBeUndefined();
  });

  it('validates engine, model format, allowlisted tools and boolean fields', async () => {
    const cases = [
      [{ active_engine: 'evil' }, /active_engine/],
      [{ opencode_model: 'not-a-model' }, /provider\/model/],
      [{ opencode_model: 42 }, /string or null/],
      [{ opencode_allowed_tools: 'read' }, /array/],
      [{ opencode_allowed_tools: ['shell'] }, /disallowed tool/],
      [{ opencode_require_free: 'yes' }, /boolean/],
      [{ opencode_allow_paid: 'no' }, /boolean/],
      [{ opencode_require_free: true, opencode_allow_paid: true }, /cannot be true/],
    ];
    for (const [patch, re] of cases) {
      pool.query.mockReset().mockResolvedValueOnce({ rows: [ROW] });
      const res = await request(app()).put('/api/super-admin/ai/engine')
        .send({ config_version: 3, ...patch });
      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(re);
      expect(call(/UPDATE ai_engine_settings/)).toBeUndefined();
    }
  });

  it('rejects an empty patch', async () => {
    pool.query.mockResolvedValueOnce({ rows: [ROW] });
    const res = await request(app()).put('/api/super-admin/ai/engine').send({ config_version: 3 });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/No fields/);
  });

  it('returns 503 when the singleton row is missing', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });
    const res = await request(app()).put('/api/super-admin/ai/engine')
      .send({ config_version: 1, active_engine: 'openrouter' });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('ENGINE_CONFIG_UNAVAILABLE');
  });

  it('turns a lost optimistic-concurrency race into 409 with the latest version', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [ROW] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ config_version: 5 }] });
    const res = await request(app()).put('/api/super-admin/ai/engine')
      .send({ config_version: 3, opencode_allowed_tools: ['read'] });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'VERSION_CONFLICT', config_version: 5 });
  });
});

describe('PUT /ai/engine switching to OpenCode', () => {
  const switchBody = { config_version: 3, active_engine: 'opencode', opencode_policy_ack: true };

  it('requires explicit policy acknowledgment', async () => {
    pool.query.mockResolvedValueOnce({ rows: [ROW] });
    const res = await request(app()).put('/api/super-admin/ai/engine')
      .send({ config_version: 3, active_engine: 'opencode' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('POLICY_NOT_ACKNOWLEDGED');
    expect(opencode.health).not.toHaveBeenCalled();
  });

  it('requires a configured runtime', async () => {
    pool.query.mockResolvedValueOnce({ rows: [ROW] });
    opencode.isConfigured.mockReturnValue(false);
    opencode.configurationProblem.mockReturnValue('OPENCODE_PASSWORD is missing.');
    const res = await request(app()).put('/api/super-admin/ai/engine').send(switchBody);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'ENGINE_NOT_READY', message: 'OPENCODE_PASSWORD is missing.' });
  });

  it('requires a healthy runtime', async () => {
    pool.query.mockResolvedValueOnce({ rows: [ROW] });
    opencode.health.mockResolvedValue({ engine: 'opencode', ok: false, state: 'unavailable', problem: 'connection refused' });
    const res = await request(app()).put('/api/super-admin/ai/engine').send(switchBody);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'ENGINE_NOT_READY', state: 'unavailable', message: 'connection refused' });
  });

  it('refuses when no eligible model exists under the current policy', async () => {
    pool.query.mockResolvedValueOnce({ rows: [ROW] });
    opencode.resolveChain.mockRejectedValue(Object.assign(new Error('No eligible OpenCode model'), {
      code: 'NO_ELIGIBLE_MODEL', status: 503,
    }));
    const res = await request(app()).put('/api/super-admin/ai/engine').send(switchBody);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({ code: 'NO_ELIGIBLE_MODEL' });
  });

  it('switches, persists version increment + append-only audit, and refreshes this instance immediately', async () => {
    const updated = {
      ...ROW, active_engine: 'opencode', config_version: 4, opencode_policy_ack: true,
      opencode_model: 'opencode/free', updated_by: 'op-1', updated_by_name: 'Owner',
    };
    pool.query
      .mockResolvedValueOnce({ rows: [ROW] })
      .mockResolvedValueOnce({ rows: [updated] })
      .mockResolvedValueOnce({ rows: [] });

    const res = await request(app()).put('/api/super-admin/ai/engine')
      .send({ ...switchBody, opencode_model: 'opencode/free' });

    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ active_engine: 'opencode', config_version: 4 });
    expect(res.body.effective_model).toBe('opencode/free');
    expect(engineSettings.activeEngine()).toBe('opencode');

    const update = call(/WITH updated AS/);
    expect(update.sql).toMatch(/INSERT INTO ai_engine_audit_log/);
    expect(update.sql).toMatch(/WHERE id = TRUE AND config_version = \$9/);
    expect(update.params[0]).toBe('opencode');
    expect(update.params[8]).toBe(3);
    expect(update.params[9]).toBe('engine_switched');
    expect(update.params[10]).toBe('openrouter');
    expect(update.params[11]).toBe('opencode');
    const activity = call(/INSERT INTO activity_log/);
    expect(activity.params).toEqual(expect.arrayContaining(['ai_engine_switched', 'ai_engine']));
  });

  it('records a settings update (not a switch) when the active engine stays the same', async () => {
    const activeRow = { ...ROW, active_engine: 'openrouter', opencode_allow_paid: false };
    const updated = { ...activeRow, opencode_allowed_tools: ['read', 'grep'], config_version: 4 };
    pool.query
      .mockResolvedValueOnce({ rows: [activeRow] })
      .mockResolvedValueOnce({ rows: [updated] })
      .mockResolvedValueOnce({ rows: [] });

    const res = await request(app()).put('/api/super-admin/ai/engine')
      .send({ config_version: 3, opencode_allowed_tools: ['grep', 'read'] });
    expect(res.status).toBe(200);
    const update = call(/WITH updated AS/);
    expect(update.params[9]).toBe('engine_config_updated');
    expect(update.params[10]).toBe('openrouter');
    expect(update.params[11]).toBe('openrouter');
  });
});

describe('GET /ai/engine/models', () => {
  it('rejects an unknown engine', async () => {
    const res = await request(app()).get('/api/super-admin/ai/engine/models?engine=evil');
    expect(res.status).toBe(400);
  });

  it('returns discovered OpenCode models with policy eligibility and persists the cache', async () => {
    opencode.listModels.mockResolvedValue([
      { engine: 'opencode', id: 'p/free', providerID: 'p', modelID: 'free', provider: 'opencode', name: 'Free', free: true, enabled: true, type: 'chat', context_limit: 8192, output_limit: 1024 },
      { engine: 'opencode', id: 'p/paid', providerID: 'p', modelID: 'paid', provider: 'opencode', name: 'Paid', free: false, enabled: true, type: 'chat' },
    ]);
    pool.query
      .mockResolvedValueOnce({ rows: [ROW] }) // settings read
      .mockResolvedValueOnce({}) // BEGIN
      .mockResolvedValueOnce({ rows: [{}] }) // per-engine advisory lock
      .mockResolvedValueOnce({ rowCount: 2 }) // atomic cache replace
      .mockResolvedValueOnce({}); // COMMIT

    const res = await request(app()).get('/api/super-admin/ai/engine/models?engine=opencode&refresh=1');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ engine: 'opencode', stale: false });
    expect(res.body.data.models.map((m) => [m.id, m.eligible])).toEqual([['p/free', true], ['p/paid', false]]);
    expect(opencode.listModels).toHaveBeenCalledWith({ fresh: true });
    const writes = calls();
    const write = writes.find((c) => /INSERT INTO ai_engine_model_cache/.test(c.sql));
    expect(write).toBeTruthy();
    // F8: replace is one data-modifying CTE statement inside a per-engine
    // advisory-locked transaction, so concurrent refreshes cannot mix
    // catalogues and a failed insert still keeps the previous rows.
    const cacheWrites = writes.filter((c) => /ai_engine_model_cache/.test(c.sql) && /^(WITH|DELETE|INSERT)/.test(c.sql));
    expect(cacheWrites).toHaveLength(1);
    expect(write.sql).toMatch(/^WITH removed AS \(DELETE FROM ai_engine_model_cache WHERE engine = \$1\) INSERT INTO ai_engine_model_cache/);
    expect(write.sql).toMatch(/ON CONFLICT \(engine, provider, model_id\) DO UPDATE/);
    expect(write.sql).not.toMatch(/;\s*(BEGIN|COMMIT|DELETE|INSERT)/i);
    const sqls = writes.map((c) => c.sql);
    const replaceAt = sqls.findIndex((s) => /^WITH removed AS/.test(s));
    expect(sqls.indexOf('BEGIN')).toBeLessThan(replaceAt);
    expect(sqls.findIndex((s) => /pg_advisory_xact_lock/.test(s))).toBeLessThan(replaceAt);
    expect(replaceAt).toBeLessThan(sqls.indexOf('COMMIT'));
  });

  it('still returns discovered models when the cache write fails', async () => {
    opencode.listModels.mockResolvedValue([
      { engine: 'opencode', id: 'p/free', providerID: 'p', modelID: 'free', provider: 'opencode', name: 'Free', free: true, enabled: true, type: 'chat' },
    ]);
    pool.query
      .mockResolvedValueOnce({ rows: [ROW] })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ rows: [{}] })
      .mockRejectedValueOnce(new Error('cache write failed'))
      .mockResolvedValueOnce({}); // ROLLBACK

    const res = await request(app()).get('/api/super-admin/ai/engine/models?engine=opencode');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ stale: false });
    expect(res.body.data.models.map((m) => m.id)).toEqual(['p/free']);
    expect(calls().some((c) => c.sql === 'ROLLBACK')).toBe(true);
  });

  it('still returns a stale response when both discovery and the cache read fail', async () => {
    opencode.listModels.mockRejectedValue(new Error('server unreachable'));
    pool.query
      .mockResolvedValueOnce({ rows: [ROW] })
      .mockRejectedValueOnce(new Error('cache read failed'));

    const res = await request(app()).get('/api/super-admin/ai/engine/models?engine=opencode');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ stale: true, problem: 'server unreachable', models: [] });
  });

  it('falls back to the cached catalogue when discovery fails', async () => {
    opencode.listModels.mockRejectedValue(new Error('server unreachable'));
    pool.query
      .mockResolvedValueOnce({ rows: [{ ...ROW, opencode_allow_paid: true, opencode_require_free: false }] })
      .mockResolvedValueOnce({
        rows: [
          { provider: 'p', model_id: 'p/free', name: 'Free', free: true, enabled: true, context_limit: 8192, output_limit: 1024, capabilities: null, meta: { type: 'chat', status: 'active' }, fetched_at: '2026-12-18T00:00:00Z' },
          { provider: 'p', model_id: 'p/paid', name: 'Paid', free: false, enabled: true, context_limit: 8192, output_limit: 1024, capabilities: null, meta: { type: 'chat', status: 'active' }, fetched_at: '2026-12-18T00:00:00Z' },
        ],
      });

    const res = await request(app()).get('/api/super-admin/ai/engine/models?engine=opencode');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ stale: true, problem: 'server unreachable' });
    expect(res.body.data.models.map((m) => [m.id, m.eligible])).toEqual([['p/free', true], ['p/paid', true]]);
  });
});

describe('GET /ai/engine/health and audit', () => {
  it('reports both engines and the active row version', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ active_engine: 'openrouter', config_version: 3 }] });
    const res = await request(app()).get('/api/super-admin/ai/engine/health');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      active_engine: 'openrouter',
      config_version: 3,
      engines: { openrouter: { state: 'ready' }, opencode: { state: 'ready' } },
    });
    expect(engines.engineFor).toHaveBeenCalledWith('openrouter');
    expect(engines.engineFor).toHaveBeenCalledWith('opencode');
  });

  it('validates the before cursor and returns numeric ids', async () => {
    const bad = await request(app()).get('/api/super-admin/ai/engine/audit?before=abc');
    expect(bad.status).toBe(400);

    pool.query.mockResolvedValueOnce({
      rows: [{ id: '12', action: 'engine_switched', previous_engine: 'openrouter', new_engine: 'opencode', config_version: 4 }],
    });
    const res = await request(app()).get('/api/super-admin/ai/engine/audit?limit=10');
    expect(res.status).toBe(200);
    expect(res.body.data[0].id).toBe(12);
    const q = call(/FROM ai_engine_audit_log/);
    expect(q.params).toEqual([null, 10]);
  });
});
