'use strict';
// OpenCode adapter safety seams + managed runtime lifecycle against a fake
// local server (no real provider calls, no shell tools).

jest.mock('../db/pool', () => ({ query: jest.fn(async () => ({ rows: [] })) }));

const fs = require('fs');
const http = require('http');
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

  it('reads the OpenCode request timeout from env with a 300s default', () => {
    expect(_test.defaultTimeoutMs({})).toBe(300000);
    expect(_test.defaultTimeoutMs({ AI_OPENCODE_TIMEOUT_MS: '240000' })).toBe(240000);
    expect(_test.defaultTimeoutMs({ AI_OPENCODE_TIMEOUT_MS: 'abc' })).toBe(300000);
    expect(_test.defaultTimeoutMs({ AI_OPENCODE_TIMEOUT_MS: '50' })).toBe(300000);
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

  it('falls back to PATH when OPENCODE_BIN is stale or a bare command name', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mps-oc-bin-'));
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(binDir);
    const bin = path.join(binDir, 'opencode');
    fs.writeFileSync(bin, '#!/bin/sh\nexit 0\n');
    fs.chmodSync(bin, 0o755);
    try {
      expect(opencode.configurationProblem({ OPENCODE_BIN: path.join(root, 'missing'), PATH: binDir })).toBeNull();
      expect(opencode.configurationProblem({ OPENCODE_BIN: 'opencode', PATH: binDir })).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('names a bad OPENCODE_BIN when no binary can be found', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mps-oc-empty-'));
    try {
      expect(opencode.configurationProblem({ OPENCODE_BIN: path.join(root, 'missing'), PATH: '', HOME: root }))
        .toMatch(/OPENCODE_BIN is not executable/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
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


describe('dual-engine audit regressions: F1/F2/F3/F6/F9', () => {
  const ENV_KEYS = ['OPENCODE_BASE_URL', 'OPENCODE_PASSWORD', 'OPENCODE_BIN'];
  const saved = {};
  let fake = null;

  beforeAll(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
  });

  afterAll(() => {
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  beforeEach(() => {
    fake = null;
    _test._reset();
    engineSettings._setCache({ active_engine: 'opencode', opencode_policy_ack: true });
  });

  afterEach(async () => {
    await opencode.stop();
    _test._reset();
    engineSettings._setCache(null);
    if (fake) {
      await fake.close();
      fake = null;
    }
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  async function useServer(handler) {
    const sockets = new Set();
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        Promise.resolve(handler(req, res, body, sockets)).catch(() => {
          if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
          if (!res.writableEnded) res.end('{"error":"test handler failed"}');
        });
      });
    });
    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    fake = {
      url: `http://127.0.0.1:${server.address().port}`,
      close: () => new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
    };
    process.env.OPENCODE_BASE_URL = fake.url;
    process.env.OPENCODE_PASSWORD = 'pw';
    delete process.env.OPENCODE_BIN;
    return fake;
  }

  function sendJson(res, status, payload) {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }

  function sseHeaders(res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
  }

  function writeEvent(res, event) {
    res.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  const modelsBody = {
    location: 'test',
    data: [{
      providerID: 'mock', modelID: 'free-model', name: 'Free', type: 'chat', status: 'active',
      enabled: true, cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
    }],
  };

  it('F1: catalogue HTTP error, malformed JSON and empty list fail closed and are never cached', async () => {
    let respond = () => ({ status: 500, body: { error: 'catalog down' } });
    let calls = 0;
    await useServer((req, res) => {
      if (req.url === '/api/model') {
        calls += 1;
        const out = respond();
        sendJson(res, out.status, out.body);
        return;
      }
      sendJson(res, 404, { _tag: 'NotFoundError' });
    });
    const snapshot = {
      opencode_policy_ack: true,
      opencode_require_free: true,
      opencode_allow_paid: false,
      opencode_model: 'mock/paid-model',
    };

    await expect(opencode.resolveChain(snapshot)).rejects.toMatchObject({
      code: 'OPENCODE_CATALOG_FAILED', status: 500,
    });
    respond = () => ({ status: 200, body: { location: 'test', unexpected: [] } });
    await expect(opencode.resolveChain(snapshot)).rejects.toMatchObject({ code: 'OPENCODE_CATALOG_FAILED' });
    respond = () => ({ status: 200, body: { location: 'test', data: [] } });
    await expect(opencode.resolveChain(snapshot)).rejects.toMatchObject({ code: 'OPENCODE_CATALOG_FAILED' });
    expect(calls).toBe(3);

    respond = () => ({ status: 200, body: modelsBody });
    const chain = await opencode.resolveChain(snapshot);
    expect(chain.map((c) => c.model)).toEqual(['mock/free-model']);
    expect(calls).toBe(4);
  });

  it('F1: a paid catalogue is ineligible under the free-only policy', async () => {
    await useServer((req, res) => {
      if (req.url === '/api/model') {
        sendJson(res, 200, {
          location: 'test',
          data: [{
            providerID: 'mock', modelID: 'paid-model', type: 'chat', status: 'active',
            cost: [{ input: 0.1, output: 0.2 }],
          }],
        });
        return;
      }
      sendJson(res, 404, { _tag: 'NotFoundError' });
    });
    await expect(opencode.resolveChain({
      opencode_policy_ack: true,
      opencode_require_free: true,
      opencode_allow_paid: false,
      opencode_model: 'mock/paid-model',
    })).rejects.toMatchObject({ code: 'NO_ELIGIBLE_MODEL', status: 503 });
  });

  it('F2: retry.scheduled is transient and a later success completes the request', async () => {
    let eventRes = null;
    await useServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/event') {
        sseHeaders(res);
        eventRes = res;
        writeEvent(res, { type: 'server.connected' });
        return;
      }
      if (req.method === 'POST' && req.url === '/api/session') {
        sendJson(res, 200, { id: 'sess-1' });
        return;
      }
      if (req.method === 'POST' && req.url === '/api/session/sess-1/prompt') {
        sendJson(res, 200, {});
        writeEvent(eventRes, {
          type: 'session.retry.scheduled',
          data: { sessionID: 'sess-1', error: { message: 'rate limited', type: 'RateLimit', status: 429 } },
        });
        writeEvent(eventRes, {
          type: 'session.step.started',
          data: { sessionID: 'sess-1', model: { providerID: 'mock', id: 'free-model' } },
        });
        writeEvent(eventRes, { type: 'session.text.delta', data: { sessionID: 'sess-1', delta: 'OK' } });
        writeEvent(eventRes, {
          type: 'session.step.ended',
          data: { sessionID: 'sess-1', tokens: { input: 5, output: 2 }, cost: 0, finish: 'stop' },
        });
        writeEvent(eventRes, { type: 'session.execution.succeeded', data: { sessionID: 'sess-1' } });
        return;
      }
      if (req.method === 'POST' && req.url.endsWith('/interrupt')) { sendJson(res, 200, {}); return; }
      if (req.method === 'DELETE' && req.url === '/api/session/sess-1') { sendJson(res, 200, {}); return; }
      sendJson(res, 404, { _tag: 'NotFoundError' });
    });

    const out = await opencode.chat({
      model: 'mock/free-model',
      messages: [{ role: 'user', content: 'hi' }],
      timeout: 5000,
    });
    expect(out.content).toBe('OK');
    expect(out.model).toBe('mock/free-model');
    expect(out.usage).toMatchObject({ prompt_tokens: 5, completion_tokens: 2, total_tokens: 7, cost: 0 });
  });

  it('F2: a pending retry failure is surfaced if the stream closes before recovery', async () => {
    let eventRes = null;
    await useServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/event') {
        sseHeaders(res);
        eventRes = res;
        writeEvent(res, { type: 'server.connected' });
        return;
      }
      if (req.method === 'POST' && req.url === '/api/session') {
        sendJson(res, 200, { id: 'sess-2' });
        return;
      }
      if (req.method === 'POST' && req.url === '/api/session/sess-2/prompt') {
        sendJson(res, 200, {});
        writeEvent(eventRes, {
          type: 'session.retry.scheduled',
          data: { sessionID: 'sess-2', error: { message: 'still rate limited', type: 'RateLimit', status: 429 } },
        });
        eventRes.end();
        return;
      }
      if (req.method === 'POST' && req.url.endsWith('/interrupt')) { sendJson(res, 200, {}); return; }
      if (req.method === 'DELETE' && req.url === '/api/session/sess-2') { sendJson(res, 200, {}); return; }
      sendJson(res, 404, { _tag: 'NotFoundError' });
    });

    await expect(opencode.chat({
      model: 'mock/free-model',
      messages: [{ role: 'user', content: 'hi' }],
      timeout: 5000,
    })).rejects.toMatchObject({ code: 'RateLimit', status: 429 });
  });

  it('F3: create/prompt/SSE HTTP failures are reported immediately with status and message', async () => {
    let mode = 'create';
    let promptCalls = 0;
    let deleteCalls = 0;
    await useServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/event') {
        if (mode === 'sse') {
          sendJson(res, 401, { _tag: 'UnauthorizedError', message: 'Authentication required' });
          return;
        }
        sseHeaders(res);
        writeEvent(res, { type: 'server.connected' });
        return;
      }
      if (req.method === 'POST' && req.url === '/api/session') {
        if (mode === 'create') {
          sendJson(res, 400, { _tag: 'BadRequest', message: 'bad model' });
          return;
        }
        sendJson(res, 200, { id: 'sess-3' });
        return;
      }
      if (req.method === 'POST' && req.url === '/api/session/sess-3/prompt') {
        promptCalls += 1;
        sendJson(res, 400, { _tag: 'BadRequest', message: 'bad prompt' });
        return;
      }
      if (req.method === 'POST' && req.url.endsWith('/interrupt')) { sendJson(res, 200, {}); return; }
      if (req.method === 'DELETE' && req.url === '/api/session/sess-3') {
        deleteCalls += 1;
        sendJson(res, 200, {});
        return;
      }
      sendJson(res, 404, { _tag: 'NotFoundError' });
    });

    await expect(opencode.chat({
      model: 'mock/free-model',
      messages: [{ role: 'user', content: 'hi' }],
      timeout: 5000,
    })).rejects.toMatchObject({
      code: 'OPENCODE_SESSION_FAILED', status: 400, message: expect.stringContaining('bad model'),
    });
    expect(promptCalls).toBe(0);

    mode = 'prompt';
    await expect(opencode.chat({
      model: 'mock/free-model',
      messages: [{ role: 'user', content: 'hi' }],
      timeout: 5000,
    })).rejects.toMatchObject({
      code: 'OPENCODE_PROMPT_FAILED', status: 400, message: expect.stringContaining('bad prompt'),
    });
    expect(promptCalls).toBe(1);
    expect(deleteCalls).toBe(1);

    mode = 'sse';
    await expect(opencode.chat({
      model: 'mock/free-model',
      messages: [{ role: 'user', content: 'hi' }],
      timeout: 5000,
    })).rejects.toMatchObject({
      code: 'OPENCODE_STREAM_FAILED', message: expect.stringContaining('401'),
    });
    expect(promptCalls).toBe(1);
  });

  it('F3: a hanging session create is bounded by the request deadline', async () => {
    await useServer((req, res) => {
      if (req.method === 'POST' && req.url === '/api/session') return; // never answers
      sendJson(res, 404, { _tag: 'NotFoundError' });
    });
    const started = Date.now();
    await expect(opencode.chat({
      model: 'mock/free-model',
      messages: [{ role: 'user', content: 'hi' }],
      timeout: 120,
    })).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('F3: a hanging prompt times out and aborting externally rejects as AI_ABORTED', async () => {
    await useServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/event') {
        sseHeaders(res);
        writeEvent(res, { type: 'server.connected' });
        return;
      }
      if (req.method === 'POST' && req.url === '/api/session') {
        sendJson(res, 200, { id: 'sess-4' });
        return;
      }
      if (req.method === 'POST' && req.url === '/api/session/sess-4/prompt') return; // never answers
      if (req.method === 'POST' && req.url.endsWith('/interrupt')) { sendJson(res, 200, {}); return; }
      if (req.method === 'DELETE' && req.url === '/api/session/sess-4') { sendJson(res, 200, {}); return; }
      sendJson(res, 404, { _tag: 'NotFoundError' });
    });

    let started = Date.now();
    await expect(opencode.chat({
      model: 'mock/free-model',
      messages: [{ role: 'user', content: 'hi' }],
      timeout: 120,
    })).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(Date.now() - started).toBeLessThan(1500);

    const controller = new AbortController();
    started = Date.now();
    const pending = opencode.chat({
      model: 'mock/free-model',
      messages: [{ role: 'user', content: 'hi' }],
      timeout: 5000,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(), 80);
    await expect(pending).rejects.toMatchObject({ code: 'AI_ABORTED' });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('F3: cleanup requests are time-bounded when session deletion hangs', async () => {
    let deleteCalls = 0;
    await useServer((req, res) => {
      if (req.method === 'GET' && req.url === '/api/event') {
        sseHeaders(res);
        writeEvent(res, { type: 'server.connected' });
        return;
      }
      if (req.method === 'POST' && req.url === '/api/session') {
        sendJson(res, 200, { id: 'sess-5' });
        return;
      }
      if (req.method === 'POST' && req.url === '/api/session/sess-5/prompt') {
        sendJson(res, 400, { _tag: 'BadRequest', message: 'bad prompt' });
        return;
      }
      if (req.method === 'POST' && req.url.endsWith('/interrupt')) { sendJson(res, 200, {}); return; }
      if (req.method === 'DELETE' && req.url === '/api/session/sess-5') {
        deleteCalls += 1;
        return; // never answers; boundedCleanup must release the caller
      }
      sendJson(res, 404, { _tag: 'NotFoundError' });
    });
    const started = Date.now();
    await expect(opencode.chat({
      model: 'mock/free-model',
      messages: [{ role: 'user', content: 'hi' }],
      timeout: 5000,
    })).rejects.toMatchObject({ code: 'OPENCODE_PROMPT_FAILED', status: 400 });
    const elapsed = Date.now() - started;
    expect(deleteCalls).toBe(1);
    expect(elapsed).toBeGreaterThanOrEqual(1300);
    expect(elapsed).toBeLessThan(3500);
  });

  it('F6: optional token fields are omitted when absent and zero is preserved when explicit', () => {
    expect(_test.mapUsage({ input: 10, output: 5 }, 0)).toEqual({
      prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost: 0,
    });
    expect(_test.mapUsage({ input: 10, output: 5, reasoning: null, cache: {} }, null)).toEqual({
      prompt_tokens: 10, completion_tokens: 5, total_tokens: 15,
    });
    const explicitZero = _test.mapUsage({ input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } }, null);
    expect(explicitZero).toEqual({
      prompt_tokens: 1, completion_tokens: 2, total_tokens: 3,
      reasoning_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0,
    });
    expect('cost' in explicitZero).toBe(false);
  });

  it('F9: prompt body carries only text + metadata and flattens system turns', () => {
    const body = _test.buildPromptBody({
      messages: [
        { role: 'system', content: 'Be safe.' },
        { role: 'user', content: 'Hi' },
        { role: 'assistant', content: 'Hello' },
      ],
      temperature: 0.4,
      max_tokens: 32,
    }, { config_version: 7 });
    expect(Object.keys(body).sort()).toEqual(['metadata', 'text']);
    expect(body.metadata).toEqual({ source: 'myptstudio', engine: 'opencode', config_version: 7 });
    expect(body.text).toBe('System instructions:\nBe safe.\n\nUser:\nHi\n\nAssistant:\nHello');
    expect(JSON.stringify(body)).not.toMatch(/temperature|max_tokens/);
    expect(body.system).toBeUndefined();
  });

  it('F9: the live prompt request omits sampling params and system role by protocol design', async () => {
    let capturedBody = null;
    let eventRes = null;
    await useServer((req, res, rawBody) => {
      if (req.method === 'GET' && req.url === '/api/event') {
        sseHeaders(res);
        eventRes = res;
        writeEvent(res, { type: 'server.connected' });
        return;
      }
      if (req.method === 'POST' && req.url === '/api/session') {
        sendJson(res, 200, { id: 'sess-6' });
        return;
      }
      if (req.method === 'POST' && req.url === '/api/session/sess-6/prompt') {
        capturedBody = JSON.parse(rawBody);
        sendJson(res, 200, {});
        writeEvent(eventRes, {
          type: 'session.step.started',
          data: { sessionID: 'sess-6', model: { providerID: 'mock', id: 'free-model' } },
        });
        writeEvent(eventRes, { type: 'session.text.delta', data: { sessionID: 'sess-6', delta: 'done' } });
        writeEvent(eventRes, { type: 'session.execution.succeeded', data: { sessionID: 'sess-6' } });
        return;
      }
      if (req.method === 'POST' && req.url.endsWith('/interrupt')) { sendJson(res, 200, {}); return; }
      if (req.method === 'DELETE' && req.url === '/api/session/sess-6') { sendJson(res, 200, {}); return; }
      sendJson(res, 404, { _tag: 'NotFoundError' });
    });
    engineSettings._setCache({ active_engine: 'opencode', opencode_policy_ack: true, config_version: 7 });

    const out = await opencode.chat({
      model: 'mock/free-model',
      messages: [
        { role: 'system', content: 'System rule' },
        { role: 'user', content: 'Question' },
      ],
      temperature: 0.4,
      max_tokens: 32,
      timeout: 5000,
    });
    expect(out.content).toBe('done');
    expect(Object.keys(capturedBody).sort()).toEqual(['metadata', 'text']);
    expect(capturedBody.metadata).toEqual({ source: 'myptstudio', engine: 'opencode', config_version: 7 });
    expect(capturedBody.text).toContain('System instructions:\nSystem rule');
    expect(capturedBody.temperature).toBeUndefined();
    expect(capturedBody.max_tokens).toBeUndefined();
    expect(capturedBody.system).toBeUndefined();
  });
});
