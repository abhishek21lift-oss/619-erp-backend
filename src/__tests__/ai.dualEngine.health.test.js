'use strict';
// GET /api/ai/health and /provider-settings must report the engine that
// actually serves requests — never the dormant one.

process.env.JWT_SECRET = 'test-secret-at-least-32-characters-long!!';
process.env.AI_API_KEY = 'sk-test-health';

jest.mock('../db/pool', () => ({ query: jest.fn(async () => ({ rows: [], rowCount: 0 })) }));
jest.mock('../lib/ai/router', () => ({ routedChat: jest.fn(), routedStream: jest.fn() }));
jest.mock('../lib/ai/knowledgeBase', () => ({ retrieveContext: jest.fn(async () => []) }));
jest.mock('../lib/ai/tools', () => ({ runTools: jest.fn(async () => ({ contextText: '', toolNames: [] })) }));
jest.mock('../lib/ai/usage', () => ({
  logUsage: jest.fn().mockResolvedValue({ inserted: true }),
  getUserUsage: jest.fn(),
  getModelStats: jest.fn(),
}));
jest.mock('../middleware/auth', () => ({
  auth: (req, _res, next) => { req.user = { id: 'usr-1', role: 'trainer', organization_id: 'org-1' }; next(); },
  requireTrainer: (...a) => jest.requireActual('../middleware/rbac').requireTrainer(...a),
}));
jest.mock('../lib/ai/engines', () => ({
  active: jest.fn(),
  engineFor: jest.fn(),
  isConfigured: jest.fn(),
  configurationProblem: jest.fn(),
  stop: jest.fn(),
}));

const request = require('supertest');
const express = require('express');
const engines = require('../lib/ai/engines');

const opencodeAdapter = {
  health: jest.fn(),
  resolveChain: jest.fn(),
  isConfigured: jest.fn(),
  configurationProblem: jest.fn(),
};

const SNAP_OPENCODE = {
  active_engine: 'opencode',
  config_version: 6,
  opencode_model: null,
  opencode_allowed_tools: [],
  opencode_require_free: true,
  opencode_allow_paid: false,
  opencode_policy_ack: true,
};
const SNAP_OPENROUTER = { ...SNAP_OPENCODE, active_engine: 'openrouter', config_version: 2, opencode_policy_ack: false };

let app;
beforeAll(() => {
  const a = express();
  a.use(express.json());
  a.use('/api/ai', require('../routes/ai'));
  app = a;
});

beforeEach(() => {
  jest.clearAllMocks();
  opencodeAdapter.health.mockResolvedValue({
    engine: 'opencode', ok: true, state: 'ready', configured: true, latency_ms: 42,
  });
  opencodeAdapter.resolveChain.mockResolvedValue([{ model: 'opencode/free', tier: 'primary' }]);
  engines.isConfigured.mockImplementation((snap) => (snap || SNAP_OPENCODE).active_engine === 'opencode' ? true : true);
  engines.configurationProblem.mockReturnValue(null);
  engines.active.mockReturnValue({ snapshot: SNAP_OPENCODE, engine: opencodeAdapter });
});

describe('active OpenCode engine', () => {
  it('health reports the active engine, runtime state and resolved primary model', async () => {
    const res = await request(app).get('/api/ai/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      configured: true,
      engine: 'opencode',
      active_engine: 'opencode',
      state: 'ready',
      overall: 'ok',
      models: { primary: { model: 'opencode/free', status: 'ok', latency_ms: 42 } },
    });
    expect(opencodeAdapter.resolveChain).toHaveBeenCalledWith(SNAP_OPENCODE);
  });

  it('health reports degraded when no eligible model is available', async () => {
    opencodeAdapter.resolveChain.mockRejectedValue(new Error('No eligible OpenCode model'));
    const res = await request(app).get('/api/ai/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ overall: 'degraded', reason: 'No eligible OpenCode model' });
    expect(res.body.models.primary.status).toBe('error');
  });

  it('health reports not_configured with the adapter problem', async () => {
    opencodeAdapter.health.mockResolvedValue({
      engine: 'opencode', ok: false, state: 'not_configured', configured: false,
      problem: 'OPENCODE_BASE_URL is set but OPENCODE_PASSWORD is missing.',
    });
    const res = await request(app).get('/api/ai/health');
    expect(res.body).toMatchObject({
      configured: false, overall: 'not_configured',
      reason: 'OPENCODE_BASE_URL is set but OPENCODE_PASSWORD is missing.',
    });
  });

  it('provider-settings describes OpenCode without leaking secrets', async () => {
    const res = await request(app).get('/api/ai/provider-settings');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      engine: 'opencode',
      active_engine: 'opencode',
      provider: 'opencode',
      configured: true,
      key_source: null,
      base_url: null,
      models: { primary: 'auto', secondary: null, fallback: null },
      problem: null,
    });
  });

  it('provider-settings surfaces a configuration problem', async () => {
    engines.isConfigured.mockReturnValue(false);
    engines.configurationProblem.mockReturnValue('OpenCode binary not found.');
    const res = await request(app).get('/api/ai/provider-settings');
    expect(res.body.data).toMatchObject({ configured: false, problem: 'OpenCode binary not found.' });
  });
});

describe('active OpenRouter engine', () => {
  it('provider-settings still reports the gateway shape with engine and active_engine', async () => {
    engines.active.mockReturnValue({ snapshot: SNAP_OPENROUTER, engine: {} });
    const res = await request(app).get('/api/ai/provider-settings');
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      engine: 'openrouter',
      active_engine: 'openrouter',
      configured: true,
      key_source: 'AI_API_KEY',
    });
    expect(res.body.data.models.primary).toBeTruthy();
  });

  it('health pings all three gateway tiers via the adapter', async () => {
    const ping = jest.fn(async (m) => ({ model: m, status: 'ok', latency_ms: 3 }));
    const openrouter = require('../lib/ai/engines/openrouter');
    const spy = jest.spyOn(openrouter, 'ping').mockImplementation(ping);
    const spyH = jest.spyOn(openrouter, 'health').mockResolvedValue({ ok: true });
    engines.active.mockReturnValue({ snapshot: SNAP_OPENROUTER, engine: openrouter });
    engines.engineFor.mockReturnValue(openrouter);
    try {
      const res = await request(app).get('/api/ai/health');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ engine: 'openrouter', active_engine: 'openrouter', configured: true, overall: 'ok' });
      expect(ping).toHaveBeenCalledTimes(3);
    } finally {
      spy.mockRestore();
      spyH.mockRestore();
    }
  });
});
