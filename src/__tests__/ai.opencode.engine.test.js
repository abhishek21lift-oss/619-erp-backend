'use strict';
// OpenCode adapter safety seams + managed runtime lifecycle against a fake
// local server (no real provider calls, no shell tools).

jest.mock('../db/pool', () => ({ query: jest.fn(async () => ({ rows: [] })) }));

const fs = require('fs');
const os = require('os');
const path = require('path');
const opencode = require('../lib/ai/engines/opencode');
const engineSettings = require('../lib/ai/engineSettings');
const { _test } = opencode;

describe('sandbox configuration', () => {
  it('config content denies every tool, disables sharing and instructions', () => {
    const cfg = JSON.parse(_test.buildConfigContent());
    expect(cfg.share).toBe('disabled');
    expect(cfg.instructions).toEqual([]);
    expect(cfg.permissions).toEqual([{ action: '*', resource: '*', effect: 'deny' }]);
  });

  it('child env is an allowlist with no host provider keys or user home', () => {
    const env = _test.buildChildEnv({
      home: '/tmp/iso/home', tmp: '/tmp/iso/tmp', configContent: '{}', password: 'pw',
      baseEnv: {
        PATH: '/usr/bin', LANG: 'en_IN',
        OPENROUTER_API_KEY: 'secret-or', AI_API_KEY: 'secret-ai',
        OPENAI_API_KEY: 'secret-openai', HOME: '/home/operator',
        AWS_SECRET_ACCESS_KEY: 'secret-aws',
      },
    });
    expect(env.OPENROUTER_API_KEY).toBeUndefined();
    expect(env.AI_API_KEY).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(env.HOME).toBe('/tmp/iso/home');
    expect(env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1');
    expect(env.OPENCODE_PASSWORD).toBe('pw');
    expect(env.XDG_CONFIG_HOME.startsWith('/tmp/iso/home/')).toBe(true);
    expect(env.TMPDIR).toBe('/tmp/iso/tmp');
  });

  it('session permissions deny all by default and only allow safe tools', () => {
    expect(_test.buildSessionPermissions([])).toEqual([{ action: '*', resource: '*', effect: 'deny' }]);
    expect(_test.buildSessionPermissions(['read', 'shell', 'edit', 'grep'])).toEqual([
      { action: '*', resource: '*', effect: 'deny' },
      { action: 'read', resource: '*', effect: 'allow' },
      { action: 'grep', resource: '*', effect: 'allow' },
    ]);
  });

  it('flattens system and assistant turns into a single prompt', () => {
    const text = _test.flattenMessages([
      { role: 'system', content: 'Be safe.' },
      { role: 'user', content: 'Hi' },
      { role: 'assistant', content: 'Hello' },
    ]);
    expect(text).toBe('System instructions:\nBe safe.\n\nUser:\nHi\n\nAssistant:\nHello');
  });
});

describe('model normalization and policy', () => {
  const freeCost = [{ input: 0, output: 0, cache: { read: 0, write: 0 } }];
  const paidCost = [{ input: 0.1, output: 0.2, cache: { read: 0, write: 0 } }];

  it('canonicalizes provider/model and derives free vs paid', () => {
    const free = _test.normalizeModel({ providerID: 'p', modelID: 'm', name: 'M', cost: freeCost });
    expect(free).toMatchObject({ id: 'p/m', providerID: 'p', modelID: 'm', free: true, enabled: true });
    const paid = _test.normalizeModel({ providerID: 'p', modelID: 'paid', cost: paidCost });
    expect(paid.free).toBe(false);
    expect(_test.normalizeModel({ providerID: 'p', modelID: 'x', cost: [] }).free).toBe(false);
    expect(_test.isFreeCost([{ input: 0, output: 0 }])).toBe(true);
    expect(_test.isFreeCost([{ input: 1 }])).toBe(false);
  });

  it('enforces the free/paid policy and inactive status', () => {
    const free = { id: 'p/free', free: true, enabled: true, type: 'chat' };
    const paid = { id: 'p/paid', free: false, enabled: true, type: 'chat' };
    const inactive = { id: 'p/x', free: true, enabled: false, type: 'chat' };
    const freeOnly = { opencode_require_free: true, opencode_allow_paid: false };
    const paidAllowed = { opencode_require_free: false, opencode_allow_paid: true };
    expect(_test.isEligible(free, freeOnly)).toBe(true);
    expect(_test.isEligible(paid, freeOnly)).toBe(false);
    expect(_test.isEligible(paid, paidAllowed)).toBe(true);
    expect(_test.isEligible(inactive, paidAllowed)).toBe(false);
    expect(_test.isEligible({ ...free, type: 'embedding' }, paidAllowed)).toBe(false);
  });

  it('maps OpenCode token/cost telemetry to the usage contract', () => {
    expect(_test.mapUsage({ input: 10, output: 5, reasoning: 2, cache: { read: 1, write: 0 } }, 0.25)).toEqual({
      prompt_tokens: 10, completion_tokens: 5, total_tokens: 15,
      reasoning_tokens: 2, cache_read_tokens: 1, cache_write_tokens: 0, cost: 0.25,
    });
    expect(_test.mapUsage(null, 0.5)).toEqual({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost: 0.5 });
    expect(_test.mapUsage(null, NaN)).toBeNull();
  });

  it('resolves model refs', () => {
    expect(_test.resolveModelRef('p/m')).toEqual({ providerID: 'p', modelID: 'm', key: 'p/m' });
    expect(_test.resolveModelRef({ providerID: 'p', modelID: 'm' }).key).toBe('p/m');
    expect(() => _test.resolveModelRef('')).toThrow(/not specified/);
  });

  it('treats AI_OPENCODE_MAX_FALLBACKS=0 as zero fallbacks, not the default 2', () => {
    expect(_test.maxFallbacks('0')).toBe(0);
    expect(_test.maxFallbacks('3')).toBe(3);
    expect(_test.maxFallbacks('')).toBe(2);
    expect(_test.maxFallbacks('abc')).toBe(2);
    expect(_test.maxFallbacks('-1')).toBe(2);
  });
});

describe('configuration status', () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const k of ['OPENCODE_BASE_URL', 'OPENCODE_PASSWORD', 'AI_OPENCODE_BASE_URL', 'OPENCODE_BIN']) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('requires a password whenever an external URL is configured', () => {
    process.env.OPENCODE_BASE_URL = 'http://127.0.0.1:9999';
    delete process.env.OPENCODE_PASSWORD;
    expect(opencode.isConfigured()).toBe(false);
    expect(opencode.configurationProblem()).toMatch(/OPENCODE_PASSWORD/);

    process.env.OPENCODE_PASSWORD = 'pw';
    expect(opencode.isConfigured()).toBe(true);
    expect(opencode.configurationProblem()).toBeNull();
  });

  it('rejects non-http external URLs', () => {
    process.env.OPENCODE_BASE_URL = 'file:///etc/passwd';
    process.env.OPENCODE_PASSWORD = 'pw';
    expect(opencode.isConfigured()).toBe(false);
    expect(opencode.configurationProblem()).toMatch(/http/);
  });
});

describe('managed runtime lifecycle against a local fake server', () => {
  let root;
  let bin;
  let workspaceDir;
  const saved = {};

  beforeAll(() => {
    for (const k of ['OPENCODE_BIN', 'OPENCODE_BASE_URL', 'OPENCODE_PASSWORD', 'AI_OPENCODE_WORKSPACE_DIR', 'PATH']) {
      saved[k] = process.env[k];
    }
  });

  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mps-oc-test-'));
    workspaceDir = path.join(root, 'work');
    fs.mkdirSync(workspaceDir);
    const serverScript = path.join(root, 'fake-opencode.js');
    fs.writeFileSync(serverScript, `#!/usr/bin/env node
const http = require('http');
const args = process.argv.slice(2);
const port = Number(args[args.indexOf('--port') + 1]);
const auth = 'Basic ' + Buffer.from('opencode:' + (process.env.OPENCODE_PASSWORD || '')).toString('base64');
const models = {
  location: 'test',
  data: [
    { providerID: 'mock', modelID: 'free-model', name: 'Free Model', type: 'chat', status: 'active', enabled: true, limit: { context: 8192, output: 1024 }, cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] },
    { providerID: 'mock', modelID: 'paid-model', name: 'Paid Model', type: 'chat', status: 'active', enabled: true, limit: { context: 8192, output: 1024 }, cost: [{ input: 0.1, output: 0.2, cache: { read: 0, write: 0 } }] },
    { providerID: 'mock', modelID: 'inactive-model', name: 'Inactive', type: 'chat', status: 'disabled', enabled: false, cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }] },
  ],
};
let modelCalls = 0;
http.createServer((req, res) => {
  if (req.headers.authorization !== auth) { res.writeHead(401, {'content-type':'application/json'}); res.end('{"_tag":"UnauthorizedError","message":"Authentication required"}'); return; }
  if (req.url === '/api/info') { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({ version: 'fake-1.0', pid: process.pid, hostname: 'local', urls: [], paths: {}, capabilities: {} })); return; }
  if (req.url === '/api/model') {
    modelCalls += 1;
    res.writeHead(200, {'content-type':'application/json'});
    res.end(JSON.stringify(modelCalls === 1 ? { location: 'test', data: [] } : models));
    return;
  }
  res.writeHead(404, {'content-type':'application/json'}); res.end('{"_tag":"NotFoundError"}');
}).listen(port, '127.0.0.1');
`);
    bin = path.join(root, 'fake-opencode');
    fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${serverScript}" "$@"\n`);
    fs.chmodSync(bin, 0o755);
    process.env.OPENCODE_BIN = bin;
    delete process.env.OPENCODE_BASE_URL;
    delete process.env.OPENCODE_PASSWORD;
    process.env.AI_OPENCODE_WORKSPACE_DIR = workspaceDir;
    engineSettings._setCache({ active_engine: 'opencode', opencode_policy_ack: true });
  });

  afterEach(async () => {
    await opencode.stop();
    _test._reset();
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    engineSettings._setCache(null);
  });

  it('starts isolated, authenticates, discovers the catalogue and cleans up on stop', async () => {
    expect(opencode.isConfigured()).toBe(true);
    const health = await opencode.health();
    expect(health).toMatchObject({ engine: 'opencode', ok: true, state: 'ready', mode: 'managed', version: 'fake-1.0' });
    expect(fs.readdirSync(workspaceDir).length).toBeGreaterThan(0);

    const models = await opencode.listModels({ fresh: true });
    expect(models.map((m) => m.id)).toEqual(['mock/free-model', 'mock/paid-model', 'mock/inactive-model']);
    expect(models[0].free).toBe(true);
    expect(models[1].free).toBe(false);

    const chain = await opencode.resolveChain({
      opencode_policy_ack: true, opencode_require_free: true, opencode_allow_paid: false,
    });
    expect(chain.map((c) => c.model)).toEqual(['mock/free-model']);

    await opencode.stop();
    expect(fs.readdirSync(workspaceDir)).toEqual([]);
  });

  it('resolveChain refuses when policy is not acknowledged', async () => {
    await expect(opencode.resolveChain({ opencode_policy_ack: false }))
      .rejects.toMatchObject({ code: 'OPENCODE_POLICY_NOT_ACKNOWLEDGED' });
  });
});
