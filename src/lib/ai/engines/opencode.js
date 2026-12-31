'use strict';
// OpenCode engine adapter — official @opencode-ai/sdk against a managed or
// externally configured `opencode serve` runtime.
//
// ── Isolation ──────────────────────────────────────────────────────────────
// Managed runtime:
//   * spawned on 127.0.0.1 with a random port and random Basic-auth password;
//   * filtered child env (no host provider keys, no user HOME), isolated
//     HOME/XDG dirs and an empty per-process workspace;
//   * OPENCODE_CONFIG_CONTENT denies every tool by default; each request also
//     sends session-level permissions with only the configured safe allowlist
//     (read/glob/grep) on top of deny-all. Shell, edit/write, network tools,
//     subagents and external-directory access can never be allowed because
//     engineSettings only accepts names from SAFE_TOOL_ALLOWLIST.
//   * every model call gets its own session, deleted in a finally block.
//
// ── Protocol limits (honest parity notes) ──────────────────────────────────
// shortcut: OpenCode v2 session prompt accepts only {text, metadata} and sets
//   the model at session creation, so per-request temperature/max_tokens and
//   a separate system role cannot be passed; system/assistant history is
//   flattened into the prompt text and sampling params are omitted. Revisit
//   when the v2 session API accepts them (buildPromptBody is the single seam;
//   added 2026-12-18 after the dual-engine audit confirmed the schema).
// shortcut: OpenCode's own SDK model-catalog/session calls are low-level v2
//   client routes because the generated helper paths differ from opencode
//   2.6.3's session API; revisit when SDK and CLI versions align.

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const { spawn } = require('child_process');
const logger = require('../../logger');
const engineSettings = require('../engineSettings');

function defaultTimeoutMs(env = process.env) {
  const n = parseInt(env.AI_OPENCODE_TIMEOUT_MS, 10);
  // Free OpenCode models can take ~200s on a production-sized workout prompt
  // before finishing JSON; 90s aborted the call before any output.
  return Number.isInteger(n) && n >= 1000 ? n : 300_000;
}
const DEFAULT_TIMEOUT_MS = defaultTimeoutMs();
const CATALOG_TIMEOUT_MS = Math.max(1000, parseInt(process.env.AI_OPENCODE_CATALOG_TIMEOUT_MS, 10) || 20_000);
const START_TIMEOUT_MS = parseInt(process.env.AI_OPENCODE_START_TIMEOUT_MS, 10) || 15_000;
const MODEL_CACHE_MS = parseInt(process.env.AI_OPENCODE_MODEL_CACHE_MS, 10) || 60_000;
function maxFallbacks(raw) {
  const n = parseInt(raw, 10);
  return Number.isInteger(n) && n >= 0 ? n : 2;
}
const MAX_FALLBACKS = maxFallbacks(process.env.AI_OPENCODE_MAX_FALLBACKS);

let runtime = null;
let starting = null;
let pendingChild = null;
let pendingWorkspace = null;
let clientCache = null;
let sdkPromise = null;
let modelCache = { at: 0, rows: [] };
let runtimeGeneration = 0;

function engineError(message, { code = 'OPENCODE_ERROR', status = null } = {}) {
  const err = new Error(String(message || 'OpenCode request failed').slice(0, 300));
  err.code = code;
  if (status !== null && status !== undefined && Number.isFinite(Number(status))) {
    err.status = Number(status);
  }
  return err;
}

function abortedError() {
  return engineError('Model request cancelled', { code: 'AI_ABORTED' });
}

function timeoutError(ms) {
  return engineError(`OpenCode request timed out after ${ms}ms`, { code: 'TIMEOUT' });
}

function basicAuth(password) {
  return `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function numberOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function boundedCleanup(fn, ms = 1500) {
  const ctrl = new AbortController();
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(() => fn(ctrl.signal)).catch(() => {}),
      new Promise((resolve) => { timer = setTimeout(() => { ctrl.abort(); resolve(); }, ms); }),
    ]);
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
}

function firstExecutable(candidates) {
  for (const candidate of candidates) {
    try { fs.accessSync(candidate, fs.constants.X_OK); return candidate; } catch { /* next */ }
  }
  return null;
}

function resolveBinary(env = process.env) {
  const dirs = String(env.PATH || '').split(path.delimiter).filter(Boolean);
  const configured = String(env.OPENCODE_BIN || '').trim();
  if (configured) {
    const isPath = configured.includes('/') || configured.includes(path.sep);
    const found = firstExecutable(isPath
      ? [configured]
      : dirs.map((dir) => path.join(dir, configured)));
    if (found) return found;
    // A stale or host-specific override must not hide the managed runtime.
  }
  return firstExecutable([
    ...dirs.map((dir) => path.join(dir, 'opencode')),
    path.join(env.HOME || os.homedir(), '.opencode', 'bin', 'opencode'),
    '/usr/local/bin/opencode',
  ]);
}

function externalConfig(env = process.env) {
  const rawUrl = String(env.OPENCODE_BASE_URL || env.AI_OPENCODE_BASE_URL || '').trim();
  if (!rawUrl) return { set: false, configured: false, problem: null };
  const password = String(env.OPENCODE_PASSWORD || env.OPENCODE_SERVER_PASSWORD || '');
  if (!password) {
    return {
      set: true, configured: false,
      problem: 'OPENCODE_BASE_URL is set but OPENCODE_PASSWORD is missing. The external OpenCode server requires Basic auth.',
    };
  }
  let url;
  try { url = new URL(rawUrl); } catch {
    return { set: true, configured: false, problem: 'OPENCODE_BASE_URL is not a valid URL.' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { set: true, configured: false, problem: 'OPENCODE_BASE_URL must use http:// or https://.' };
  }
  return {
    set: true, configured: true, baseUrl: rawUrl.replace(/\/+$/, ''), password, problem: null,
  };
}

function isConfigured(env = process.env) {
  const ext = externalConfig(env);
  if (ext.set) return ext.configured;
  return Boolean(resolveBinary(env));
}

function configurationProblem(env = process.env) {
  const ext = externalConfig(env);
  if (ext.set) return ext.configured ? null : ext.problem;
  if (resolveBinary(env)) return null;
  if (String(env.OPENCODE_BIN || '').trim()) {
    return 'OpenCode runtime is not configured: the opencode binary was not found (OPENCODE_BIN is not executable). Install opencode or set OPENCODE_BIN / OPENCODE_BASE_URL.';
  }
  return 'OpenCode runtime is not configured: the opencode binary was not found. Install opencode or set OPENCODE_BIN / OPENCODE_BASE_URL.';
}

function buildConfigContent() {
  // Permanent signed-in-config deny-all. Session permissions add back only the
  // operator-approved safe tools, so a session that fails to send them still
  // gets zero tools (verified against opencode 2.6.3).
  return JSON.stringify({
    share: 'disabled',
    instructions: [],
    permissions: [{ action: '*', resource: '*', effect: 'deny' }],
  });
}

function buildChildEnv({ home, tmp, configContent, password, baseEnv = process.env }) {
  // Explicit allowlist only: no host provider keys, no user profile, no proxy
  // credentials. Provider access is limited to the runtime's own public
  // configuration in the isolated home.
  const env = {
    PATH: baseEnv.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    TMPDIR: tmp,
    LANG: baseEnv.LANG || 'C.UTF-8',
    LC_ALL: baseEnv.LC_ALL || baseEnv.LANG || 'C.UTF-8',
    TZ: baseEnv.TZ || 'UTC',
    TERM: 'dumb',
    OPENCODE_CONFIG_CONTENT: configContent,
    OPENCODE_DISABLE_PROJECT_CONFIG: '1',
    OPENCODE_PASSWORD: password,
  };
  return env;
}

function buildSessionPermissions(allowedTools) {
  const allowed = engineSettings.normalizeTools(allowedTools);
  return [
    { action: '*', resource: '*', effect: 'deny' },
    ...allowed.map((action) => ({ action, resource: '*', effect: 'allow' })),
  ];
}

function flattenMessages(messages) {
  const parts = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || !m.content) continue;
    const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
    if (!content) continue;
    if (m.role === 'system') parts.push(`System instructions:\n${content}`);
    else if (m.role === 'assistant') parts.push(`Assistant:\n${content}`);
    else parts.push(`User:\n${content}`);
  }
  return parts.join('\n\n');
}

// The OpenCode v2 prompt schema takes only text + metadata; sampling params
// and a separate system role are intentionally omitted. See protocol note above.
function buildPromptBody(args, snapshot) {
  return {
    text: flattenMessages(args.messages),
    metadata: {
      source: 'myptstudio',
      engine: 'opencode',
      config_version: snapshot?.config_version ?? null,
    },
  };
}

function resolveModelRef(input) {
  let providerID = 'opencode';
  let modelID = '';
  if (input && typeof input === 'object') {
    providerID = String(input.providerID || input.provider || 'opencode');
    modelID = String(input.modelID || input.id || '');
  } else {
    const text = String(input || '').trim();
    const slash = text.indexOf('/');
    if (slash > 0) {
      providerID = text.slice(0, slash);
      modelID = text.slice(slash + 1);
    } else {
      modelID = text;
    }
  }
  if (!providerID || !modelID) {
    throw engineError('OpenCode model is not specified', { code: 'INVALID_MODEL', status: 400 });
  }
  return { providerID, modelID, key: `${providerID}/${modelID}` };
}

function isFreeCost(cost) {
  if (!Array.isArray(cost) || cost.length === 0) return false;
  return cost.every((entry) => {
    if (!entry || typeof entry !== 'object') return false;
    const values = [entry.input, entry.output, entry.cache?.read, entry.cache?.write];
    return values.some((v) => v !== undefined) && values.every((v) => v === undefined || Number(v) === 0);
  });
}

function normalizeModel(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const providerID = String(raw.providerID || 'opencode').trim();
  const modelID = String(raw.modelID || raw.id || '').trim();
  if (!providerID || !modelID) return null;
  const type = raw.type ? String(raw.type) : 'chat';
  const status = raw.status ? String(raw.status) : 'active';
  const enabled = raw.enabled !== false && !['disabled', 'inactive'].includes(status);
  return {
    engine: 'opencode',
    // Canonical key: providerID/modelID. The usage-ledger provider stays the
    // engine name so ai_usage_log rows attributed to OpenCode never lie about
    // the gateway.
    id: `${providerID}/${modelID}`,
    providerID,
    modelID,
    provider: 'opencode',
    name: String(raw.name || modelID),
    type,
    free: isFreeCost(raw.cost),
    enabled,
    status,
    context_limit: numberOrNull(raw.limit?.context),
    output_limit: numberOrNull(raw.limit?.output),
    capabilities: raw.capabilities || null,
    cost: raw.cost ?? null,
  };
}

function eligibilityProblem(model, snapshot) {
  if (!model) return 'not in catalog';
  if (!model.enabled) return `model is ${model.status || 'disabled'}`;
  if (model.type !== 'chat') return `model type "${model.type}" is not chat`;
  if (model.free) return null;
  if (snapshot.opencode_allow_paid === true && snapshot.opencode_require_free === false) return null;
  return snapshot.opencode_allow_paid !== true
    ? 'paid model while paid access is disabled'
    : 'paid model while the free-only policy is enabled';
}

function isEligible(model, snapshot) {
  return eligibilityProblem(model, snapshot) === null;
}

function policyError(snapshot) {
  if (snapshot.opencode_policy_ack === true) return null;
  return engineError('OpenCode provider privacy/commercial policy has not been acknowledged by an operator', {
    code: 'OPENCODE_POLICY_NOT_ACKNOWLEDGED', status: 403,
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function rawProbe(baseUrl, password, timeoutMs = 1000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}/api/info`, {
      headers: { Authorization: basicAuth(password), Accept: 'application/json' },
      signal: controller.signal,
    });
    return res.status;
  } catch {
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

function killChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish();
    }, 1500);
    child.once('exit', finish);
    try { child.kill('SIGTERM'); } catch { finish(); }
  });
}

async function startManaged(bin) {
  const baseTmp = process.env.AI_OPENCODE_WORKSPACE_DIR || os.tmpdir();
  fs.mkdirSync(baseTmp, { recursive: true });
  const workspaceRoot = fs.mkdtempSync(path.join(baseTmp, 'mps-opencode-'));
  const workspace = path.join(workspaceRoot, 'workspace');
  const home = path.join(workspaceRoot, 'home');
  const tmp = path.join(workspaceRoot, 'tmp');
  for (const dir of [workspace, home, tmp]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const envPort = parseInt(process.env.AI_OPENCODE_PORT, 10);
  const port = Number.isInteger(envPort) && envPort > 0 && envPort < 65536
    ? envPort
    : await getFreePort();
  const password = crypto.randomBytes(32).toString('base64url');
  const baseUrl = `http://127.0.0.1:${port}`;
  const configContent = buildConfigContent();
  const childEnv = buildChildEnv({ home, tmp, configContent, password });
  const startTimeout = Math.max(1000, parseInt(process.env.AI_OPENCODE_START_TIMEOUT_MS, 10) || START_TIMEOUT_MS);

  const child = spawn(bin, ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
    cwd: workspace,
    env: childEnv,
    stdio: ['ignore', 'ignore', 'pipe'],
    shell: false,
  });
  pendingChild = child;
  pendingWorkspace = workspaceRoot;

  // Drain stderr so the child cannot block on a full pipe; keep the tail only
  // in memory and never log it (provider/runtime errors could echo prompt data).
  let stderrTail = '';
  if (child.stderr) {
    child.stderr.on('data', (chunk) => {
      stderrTail = (stderrTail + String(chunk)).slice(-2000);
    });
  }
  let spawnError = null;
  let exited = false;
  let exitCode = null;
  child.on('error', (err) => { spawnError = err; });
  child.on('exit', (code) => {
    exited = true;
    exitCode = code;
    if (runtime && runtime.child === child) logger.warn({ code }, 'opencode_runtime_exited');
  });

  const deadline = Date.now() + startTimeout;
  while (Date.now() < deadline) {
    if (spawnError || exited) break;
    const status = await rawProbe(baseUrl, password, 1000);
    if (status === 200) {
      pendingChild = null;
      pendingWorkspace = null;
      return { mode: 'managed', baseUrl, password, child, workspaceRoot, startedAt: Date.now() };
    }
    await sleep(150);
  }

  try { child.kill('SIGTERM'); } catch { /* ignore */ }
  try { fs.rmSync(workspaceRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  pendingChild = null;
  pendingWorkspace = null;
  const reason = spawnError
    ? 'binary could not be spawned'
    : exited
      ? `exited during startup (code ${exitCode})`
      : 'did not become ready before timeout';
  logger.warn({ reason, stderr_bytes: stderrTail.length }, 'opencode_runtime_start_failed');
  throw engineError(`OpenCode runtime failed to start: ${reason}`, { code: 'OPENCODE_START_FAILED' });
}

async function ensureRuntime() {
  if (runtime) {
    if (runtime.mode === 'external') return runtime;
    if (runtime.child && runtime.child.exitCode === null) return runtime;
    await stop();
  }
  if (starting) return starting;

  const ext = externalConfig();
  if (ext.set) {
    if (!ext.configured) throw engineError(ext.problem, { code: 'NOT_CONFIGURED' });
    runtime = { mode: 'external', baseUrl: ext.baseUrl, password: ext.password, child: null, workspaceRoot: null };
    return runtime;
  }
  const bin = resolveBinary();
  if (!bin) throw engineError(configurationProblem(), { code: 'NOT_CONFIGURED' });

  const generation = runtimeGeneration;
  starting = startManaged(bin);
  try {
    const rt = await starting;
    if (generation !== runtimeGeneration) {
      await killChild(rt.child);
      try { fs.rmSync(rt.workspaceRoot, { recursive: true, force: true }); } catch { /* ignore */ }
      throw engineError('OpenCode runtime was stopped during startup', { code: 'NOT_CONFIGURED' });
    }
    runtime = rt;
    return rt;
  } finally {
    starting = null;
  }
}

function loadSdk() {
  if (!sdkPromise) {
    sdkPromise = import('@opencode-ai/sdk/v2/client').catch((err) => {
      sdkPromise = null;
      throw err;
    });
  }
  return sdkPromise;
}

async function getClient(rt) {
  const key = `${rt.baseUrl}\0${rt.password}`;
  if (clientCache && clientCache.key === key) return clientCache.client;
  const mod = await loadSdk();
  if (!mod?.createOpencodeClient) throw engineError('OpenCode SDK could not be loaded', { code: 'OPENCODE_SDK_MISSING' });
  const client = mod.createOpencodeClient({
    baseUrl: rt.baseUrl,
    headers: { Authorization: basicAuth(rt.password) },
  });
  clientCache = { key, client };
  return client;
}

async function getSdkVersion() {
  try {
    const mod = await loadSdk();
    return Boolean(mod?.createOpencodeClient);
  } catch {
    return false;
  }
}

async function listModels({ fresh = false } = {}) {
  if (!fresh && modelCache.at && Date.now() - modelCache.at < MODEL_CACHE_MS) {
    return modelCache.rows;
  }
  const rt = await ensureRuntime();
  const client = await getClient(rt);
  // A freshly spawned managed runtime answers /api/info before its built-in
  // catalogue finishes loading (observed ~6-9s on opencode 2.6.3). Poll briefly
  // so the first "switch to OpenCode" does not fail with NO_ELIGIBLE_MODEL.
  const freshManaged = rt.mode === 'managed' && Date.now() - (rt.startedAt || 0) < 30_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CATALOG_TIMEOUT_MS);
  let rows = [];
  try {
    for (let attempt = 0; ; attempt += 1) {
      if (controller.signal.aborted) {
        throw engineError('OpenCode model catalogue could not be loaded', {
          code: 'OPENCODE_CATALOG_FAILED', status: 502,
        });
      }
      const res = await client.v2.client.get({ url: '/api/model', signal: controller.signal });
      const failure = sdkFailure(
        res, 'OpenCode model catalogue could not be loaded', 'OPENCODE_CATALOG_FAILED', 502
      );
      if (failure) throw failure;
      const body = res?.data;
      let raw;
      if (Array.isArray(body)) raw = body;
      else if (body && typeof body === 'object' && Array.isArray(body.data)) raw = body.data;
      else {
        throw engineError('OpenCode model catalogue returned an invalid response', {
          code: 'OPENCODE_CATALOG_FAILED', status: 502,
        });
      }
      rows = raw.map(normalizeModel).filter(Boolean);
      if (rows.length || !freshManaged || attempt >= 20) break;
      await sleep(750);
    }
  } catch (err) {
    if (err?.code === 'OPENCODE_CATALOG_FAILED') {
      logger.warn({ code: err.code, status: err.status ?? null }, 'opencode_catalog_failed');
      throw err;
    }
    const info = sdkErrorInfo(err);
    logger.warn({ code: 'OPENCODE_CATALOG_FAILED', status: info.status }, 'opencode_catalog_failed');
    throw engineError('OpenCode model catalogue could not be loaded', {
      code: 'OPENCODE_CATALOG_FAILED', status: info.status || 502,
    });
  } finally {
    clearTimeout(timer);
  }
  if (!rows.length) {
    logger.warn({ code: 'OPENCODE_CATALOG_FAILED', reason: 'empty_catalog' }, 'opencode_catalog_failed');
    throw engineError('OpenCode model catalogue is empty', { code: 'OPENCODE_CATALOG_FAILED', status: 502 });
  }
  modelCache = { at: Date.now(), rows };
  return rows;
}

function resolveChainFromCatalog(catalog, snapshotInput) {
  const snapshot = snapshotInput || engineSettings.snapshot();
  const denied = policyError(snapshot);
  if (denied) throw denied;
  const configured = snapshot.opencode_model || null;
  const models = Array.isArray(catalog) ? catalog : [];
  // Fail closed: an unavailable/malformed catalogue must never select the
  // configured model without confirming eligibility under the current policy.
  const eligible = models.filter((m) => isEligible(m, snapshot));
  const buildChain = (primary, rest) => [
    { model: primary, tier: 'primary' },
    ...rest.slice(0, MAX_FALLBACKS).map((m) => ({ model: m.id, tier: 'fallback' })),
  ];

  if (configured) {
    const match = eligible.find((m) => m.id === configured || m.modelID === configured);
    if (match) {
      return buildChain(match.id, eligible.filter((m) => m.id !== match.id));
    }
    const known = models.find((m) => m.id === configured || m.modelID === configured);
    logger.warn({
      configured,
      reason: known ? 'ineligible' : 'not_in_catalog',
      eligible_count: eligible.length,
    }, 'opencode_configured_model_unavailable');
    if (!eligible.length) {
      throw engineError('Configured OpenCode model is not eligible and no eligible fallback model is available', {
        code: 'NO_ELIGIBLE_MODEL', status: 503,
      });
    }
    return buildChain(eligible[0].id, eligible.slice(1));
  }

  if (!eligible.length) {
    throw engineError('No eligible OpenCode model is available under the current policy', {
      code: 'NO_ELIGIBLE_MODEL', status: 503,
    });
  }
  return buildChain(eligible[0].id, eligible.slice(1));
}

async function resolveChain(snapshotInput) {
  const snapshot = snapshotInput || engineSettings.snapshot();
  const denied = policyError(snapshot);
  if (denied) throw denied;
  const catalog = await listModels();
  return resolveChainFromCatalog(catalog, snapshot);
}

function createQueue() {
  const items = [];
  const waiters = [];
  let closed = false;
  return {
    push(value) {
      if (closed) return;
      if (waiters.length) waiters.shift().resolve({ done: false, value });
      else items.push(value);
    },
    close() {
      if (closed) return;
      closed = true;
      while (waiters.length) waiters.shift().resolve({ done: true });
    },
    next() {
      if (items.length) return Promise.resolve({ done: false, value: items.shift() });
      if (closed) return Promise.resolve({ done: true });
      return new Promise((resolve) => waiters.push({ resolve }));
    },
  };
}

function mapUsage(tokens, cost) {
  const numericCost = numberOrNull(cost);
  if (!tokens || typeof tokens !== 'object') {
    if (numericCost !== null) {
      return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost: numericCost };
    }
    return null;
  }
  const input = num(tokens.input);
  const output = num(tokens.output);
  const usage = {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: input + output,
  };
  const reasoning = numberOrNull(tokens.reasoning);
  if (reasoning !== null) usage.reasoning_tokens = reasoning;
  const cacheRead = numberOrNull(tokens.cache?.read);
  if (cacheRead !== null) usage.cache_read_tokens = cacheRead;
  const cacheWrite = numberOrNull(tokens.cache?.write);
  if (cacheWrite !== null) usage.cache_write_tokens = cacheWrite;
  if (numericCost !== null) usage.cost = numericCost;
  return usage;
}

function extractSessionId(res) {
  const body = res?.data;
  return body?.data?.id || body?.id || null;
}

function sdkErrorInfo(err) {
  if (err === null || err === undefined) return { status: null, message: 'OpenCode request failed' };
  if (typeof err === 'string') return { status: null, message: err.slice(0, 200) };
  if (typeof err !== 'object') return { status: null, message: String(err).slice(0, 200) };
  const response = err.response;
  const status = numberOrNull(response?.status)
    ?? numberOrNull(err.status)
    ?? numberOrNull(err.statusCode)
    ?? numberOrNull(err.error?.status);
  const error = err.error;
  const candidates = [
    error && typeof error === 'object' ? (error.message || error._tag) : null,
    typeof error === 'string' ? error : null,
    typeof err.message === 'string' ? err.message : null,
    typeof err._tag === 'string' ? err._tag : null,
    typeof err.name === 'string' ? err.name : null,
  ];
  const message = candidates.find((v) => typeof v === 'string' && v.length) || 'OpenCode request failed';
  return { status, message: message.slice(0, 200) };
}

// The low-level SDK resolves {error, response} on HTTP failures rather than
// throwing; normalize both rejected calls and resolved failure envelopes.
function sdkFailure(res, label, code, defaultStatus = 502) {
  if (!res || typeof res !== 'object') return null;
  const response = res.response;
  const status = numberOrNull(response?.status) ?? numberOrNull(res.status);
  const hasError = res.error !== undefined && res.error !== null;
  const notOk = response?.ok === false || (status !== null && status >= 400);
  if (!hasError && !notOk) return null;
  const info = sdkErrorInfo(hasError ? { error: res.error, response, status } : { response, status });
  return engineError(`${label}: ${info.message}`, {
    code,
    status: info.status ?? status ?? defaultStatus,
  });
}

async function interruptSession(client, sessionID, signal) {
  try {
    await client.v2.session.client.post({
      url: '/api/session/{sessionID}/interrupt',
      path: { sessionID },
      ...(signal ? { signal } : {}),
    });
  } catch { /* best effort */ }
}

async function deleteSession(client, sessionID, signal) {
  try {
    await client.v2.session.client.delete({
      url: '/api/session/{sessionID}',
      path: { sessionID },
      ...(signal ? { signal } : {}),
    });
  } catch { /* best effort */ }
}

async function* runSession(args, snapshot) {
  const signal = args.signal;
  if (signal?.aborted) throw abortedError();
  const denied = policyError(snapshot);
  if (denied) throw denied;

  const start = Date.now();
  const timeoutMs = Number.isFinite(Number(args.timeout)) && Number(args.timeout) > 0
    ? Number(args.timeout)
    : DEFAULT_TIMEOUT_MS;
  const model = resolveModelRef(args.model);

  const controller = new AbortController();
  let timedOut = false;
  let externalAborted = false;
  let abortReason = null;
  let rejectAbort = null;
  const abortPromise = new Promise((_, reject) => { rejectAbort = reject; });
  abortPromise.catch(() => {});
  const abortErrorForState = () => (timedOut ? timeoutError(timeoutMs) : abortedError());
  const triggerAbort = () => {
    if (!abortReason) {
      abortReason = abortErrorForState();
      rejectAbort(abortReason);
    }
    if (!controller.signal.aborted) controller.abort();
  };
  const onExternalAbort = () => {
    externalAborted = true;
    triggerAbort();
  };
  if (signal) {
    signal.addEventListener('abort', onExternalAbort, { once: true });
    if (signal.aborted) onExternalAbort();
  }
  const timer = setTimeout(() => {
    timedOut = true;
    triggerAbort();
  }, timeoutMs);
  const race = (promise) => Promise.race([promise, abortPromise]);

  let sessionID = null;
  let sse = null;
  let client = null;
  let completedCleanly = false;
  let sawConnected = false;
  let streamError = null;

  try {
    const rt = await race(ensureRuntime());
    client = await race(getClient(rt));
    const permissions = buildSessionPermissions(snapshot.opencode_allowed_tools);

    let created;
    const createPromise = Promise.resolve().then(() => client.v2.session.client.post({
      url: '/api/session',
      body: {
        title: `mps-${start}-${crypto.randomBytes(4).toString('hex')}`,
        agent: 'build',
        model: { id: model.modelID, providerID: model.providerID },
        permissions,
      },
      signal: controller.signal,
    }));
    createPromise.then((res) => {
      if (!controller.signal.aborted) return;
      const lateID = extractSessionId(res);
      if (lateID && lateID !== sessionID) boundedCleanup((sig) => deleteSession(client, lateID, sig));
    }).catch(() => {});
    try {
      created = await race(createPromise);
    } catch (err) {
      if (controller.signal.aborted) throw abortErrorForState();
      if (err?.code === 'AI_ABORTED' || err?.code === 'TIMEOUT') throw err;
      const info = sdkErrorInfo(err);
      throw engineError(`OpenCode session could not be created: ${info.message}`, {
        code: 'OPENCODE_SESSION_FAILED', status: info.status || 502,
      });
    }
    if (controller.signal.aborted) throw abortErrorForState();
    const createFailure = sdkFailure(
      created, 'OpenCode session could not be created', 'OPENCODE_SESSION_FAILED', 502
    );
    if (createFailure) throw createFailure;
    sessionID = extractSessionId(created);
    if (!sessionID) {
      throw engineError('OpenCode did not return a session id', { code: 'OPENCODE_SESSION_FAILED', status: 502 });
    }
    if (signal?.aborted) throw abortedError();

    let subscription;
    try {
      subscription = await race(Promise.resolve(client.v2.event.subscribe({
        signal: controller.signal,
        sseMaxRetryAttempts: 1,
        onSseError: (err) => {
          if (!controller.signal.aborted && !streamError) streamError = err;
        },
      })));
    } catch (err) {
      if (controller.signal.aborted) throw abortErrorForState();
      if (err?.code === 'AI_ABORTED' || err?.code === 'TIMEOUT') throw err;
      const info = sdkErrorInfo(err);
      throw engineError(`OpenCode event stream could not be opened: ${info.message}`, {
        code: 'OPENCODE_STREAM_FAILED', status: info.status || 502,
      });
    }
    if (controller.signal.aborted) throw abortErrorForState();
    const streamFailure = sdkFailure(
      subscription, 'OpenCode event stream could not be opened', 'OPENCODE_STREAM_FAILED', 502
    );
    if (streamFailure) throw streamFailure;
    if (!subscription?.stream || typeof subscription.stream[Symbol.asyncIterator] !== 'function') {
      throw engineError('OpenCode event stream could not be opened', {
        code: 'OPENCODE_STREAM_FAILED', status: 502,
      });
    }
    sse = subscription;

    const queue = createQueue();
    let connectedResolved = false;
    let markConnected = () => {};
    const connected = new Promise((resolve) => {
      markConnected = () => {
        if (!connectedResolved) {
          connectedResolved = true;
          resolve();
        }
      };
    });
    let sseEnded = false;

    (async () => {
      try {
        for await (const ev of sse.stream) {
          if (ev?.type === 'server.connected') {
            sawConnected = true;
            markConnected();
          }
          queue.push(ev);
        }
      } catch (err) {
        if (!controller.signal.aborted && !streamError) streamError = err;
      } finally {
        sseEnded = true;
        markConnected();
        queue.close();
      }
    })();

    // Wait briefly for the SSE handshake so the prompt's very first deltas
    // cannot race the event subscription. If it never connects, fall through
    // and let the request fail through its normal timeout/stream path.
    let connectTimer;
    try {
      await Promise.race([
        connected,
        abortPromise,
        new Promise((resolve) => { connectTimer = setTimeout(resolve, 1500); }),
      ]);
    } finally {
      clearTimeout(connectTimer);
    }
    if (controller.signal.aborted) throw abortErrorForState();
    if (externalAborted || signal?.aborted) throw abortedError();
    if (timedOut) throw timeoutError(timeoutMs);
    if (!sawConnected && sseEnded) {
      if (streamError) {
        const info = sdkErrorInfo(streamError);
        throw engineError(`OpenCode event stream could not be opened: ${info.message}`, {
          code: 'OPENCODE_STREAM_FAILED', status: info.status || 502,
        });
      }
      throw engineError('OpenCode event stream ended before connecting', {
        code: 'OPENCODE_STREAM_CLOSED', status: 502,
      });
    }

    try {
      const promptRes = await race(client.v2.session.client.post({
        url: '/api/session/{sessionID}/prompt',
        path: { sessionID },
        body: buildPromptBody(args, snapshot),
        signal: controller.signal,
      }));
      if (controller.signal.aborted) throw abortErrorForState();
      const promptFailure = sdkFailure(
        promptRes, 'OpenCode prompt could not be sent', 'OPENCODE_PROMPT_FAILED', 502
      );
      if (promptFailure) throw promptFailure;
    } catch (err) {
      if (controller.signal.aborted) throw abortErrorForState();
      if (err?.code === 'AI_ABORTED' || err?.code === 'TIMEOUT') throw err;
      if (err?.code === 'OPENCODE_PROMPT_FAILED') throw err;
      const info = sdkErrorInfo(err);
      throw engineError(`OpenCode prompt could not be sent: ${info.message}`, {
        code: 'OPENCODE_PROMPT_FAILED', status: info.status || 502,
      });
    }

    let usage = null;
    let cost = null;
    let finish = null;
    let servedModel = null;
    let failure = null;
    let terminal = false;

    while (!terminal) {
      const item = await Promise.race([queue.next(), abortPromise]);
      if (item.done) {
        if (externalAborted || signal?.aborted) throw abortedError();
        if (timedOut) throw timeoutError(timeoutMs);
        if (failure) throw failure;
        if (streamError) {
          const info = sdkErrorInfo(streamError);
          throw engineError(`OpenCode event stream ended before completion: ${info.message}`, {
            code: 'OPENCODE_STREAM_FAILED', status: info.status || 502,
          });
        }
        throw engineError('OpenCode event stream ended before completion', {
          code: 'OPENCODE_STREAM_CLOSED', status: 502,
        });
      }
      const ev = item.value;
      const evSession = ev?.data?.sessionID ?? ev?.durable?.aggregateID ?? null;
      if (evSession && evSession !== sessionID) continue;
      const type = ev?.type;
      if (type === 'session.step.started') {
        const m = ev.data?.model;
        if (m?.id) servedModel = `${m.providerID || model.providerID}/${m.id}`;
      } else if (type === 'session.text.delta') {
        const delta = typeof ev.data?.delta === 'string' ? ev.data.delta : '';
        if (delta) yield delta;
      } else if (type === 'session.step.ended') {
        const evCost = numberOrNull(ev.data?.cost);
        if (ev.data?.tokens) usage = mapUsage(ev.data.tokens, evCost);
        if (evCost !== null) cost = evCost;
        if (ev.data?.finish) finish = ev.data.finish;
      } else if (type === 'session.usage.updated') {
        const evCost = numberOrNull(ev.data?.cost);
        if (ev.data?.tokens) usage = mapUsage(ev.data.tokens, evCost !== null ? evCost : cost);
        if (evCost !== null) cost = evCost;
      } else if (type === 'session.execution.succeeded') {
        failure = null;
        terminal = true;
      } else if (type === 'session.retry.scheduled') {
        const info = ev.data?.error || {};
        failure = engineError(info.message || 'OpenCode provider request failed', {
          code: info.type || 'OPENCODE_PROVIDER_ERROR',
          status: numberOrNull(info.status) || 502,
        });
      } else if (type === 'session.execution.failed' || type === 'session.error') {
        const info = ev.data?.error || ev.data || {};
        failure = engineError(info.message || 'OpenCode execution failed', {
          code: info.type || 'OPENCODE_EXECUTION_FAILED',
          status: numberOrNull(info.status) || 502,
        });
        terminal = true;
      }
    }

    if (failure) throw failure;
    completedCleanly = true;
    const latency = Date.now() - start;
    return {
      usage: usage || mapUsage(null, cost),
      model: servedModel || model.key,
      requested_model: model.key,
      latency_ms: latency,
      finish,
      engine: 'opencode',
      provider: 'opencode',
    };
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
    controller.abort();
    if (sse?.stream?.return) {
      await boundedCleanup(() => sse.stream.return());
    }
    if (sessionID && client) {
      if (!completedCleanly) await boundedCleanup((sig) => interruptSession(client, sessionID, sig));
      await boundedCleanup((sig) => deleteSession(client, sessionID, sig));
    }
  }
}

async function* stream(args) {
  const snapshot = args.snapshot || engineSettings.snapshot();
  const gen = runSession(args, snapshot);
  const meta = yield* gen;
  return {
    ...meta,
    engine: 'opencode',
    provider: 'opencode',
  };
}

async function chat(args) {
  const snapshot = args.snapshot || engineSettings.snapshot();
  const gen = runSession(args, snapshot);
  let content = '';
  let meta = null;
  for (;;) {
    const step = await gen.next();
    if (step.done) { meta = step.value; break; }
    content += step.value;
  }
  return {
    content,
    usage: meta?.usage ?? null,
    model: meta?.model || meta?.requested_model || args.model,
    requested_model: meta?.requested_model || args.model,
    latency_ms: meta?.latency_ms ?? 0,
    routed_via: null,
    engine: 'opencode',
    provider: 'opencode',
    finish: meta?.finish ?? null,
  };
}

async function ping(model, snapshotInput) {
  const snapshot = snapshotInput || engineSettings.snapshot();
  const started = Date.now();
  try {
    const res = await chat({
      model,
      snapshot,
      messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
      max_tokens: 20,
      temperature: 0,
      timeout: 30_000,
    });
    return { model: res.model || model, status: 'ok', latency_ms: Date.now() - started };
  } catch (err) {
    return { model, status: 'error', error: String(err?.message || 'OpenCode request failed').slice(0, 200), latency_ms: Date.now() - started };
  }
}

async function health() {
  const started = Date.now();
  const checked_at = new Date().toISOString();
  if (!isConfigured()) {
    return {
      engine: 'opencode', ok: false, state: 'not_configured', configured: false,
      checks: { configured: false }, problem: configurationProblem(), latency_ms: 0, checked_at,
    };
  }
  let rt;
  try {
    rt = await ensureRuntime();
  } catch (err) {
    return {
      engine: 'opencode', ok: false, state: 'unavailable', configured: true,
      checks: { configured: true, reachable: false, authenticated: false },
      problem: String(err?.message || 'OpenCode runtime is unavailable').slice(0, 200),
      latency_ms: Date.now() - started, checked_at,
    };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${rt.baseUrl}/api/info`, {
      headers: { Authorization: basicAuth(rt.password), Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) {
      const authFail = res.status === 401 || res.status === 403;
      return {
        engine: 'opencode', ok: false, state: authFail ? 'unauthorized' : 'unavailable', configured: true,
        checks: { configured: true, reachable: true, authenticated: !authFail },
        problem: authFail ? 'OpenCode server rejected credentials' : `OpenCode server returned HTTP ${res.status}`,
        mode: rt.mode, latency_ms: Date.now() - started, checked_at,
      };
    }
    const info = await res.json().catch(() => ({}));
    const sdkLoaded = await getSdkVersion();
    return {
      engine: 'opencode', ok: sdkLoaded, state: sdkLoaded ? 'ready' : 'unavailable', configured: true,
      checks: { configured: true, reachable: true, authenticated: true, sdk_loaded: sdkLoaded },
      mode: rt.mode,
      version: typeof info?.version === 'string' ? info.version : null,
      sdk_loaded: sdkLoaded,
      problem: sdkLoaded ? null : 'OpenCode SDK could not be loaded',
      latency_ms: Date.now() - started, checked_at,
    };
  } catch (err) {
    const timed = err?.name === 'AbortError';
    return {
      engine: 'opencode', ok: false, state: 'unavailable', configured: true,
      checks: { configured: true, reachable: false, authenticated: false },
      problem: timed ? 'OpenCode health check timed out' : 'OpenCode server is unreachable',
      mode: rt.mode, latency_ms: Date.now() - started, checked_at,
    };
  } finally {
    clearTimeout(timer);
  }
}

async function start() {
  try {
    await ensureRuntime();
    return true;
  } catch (err) {
    logger.warn({ code: err?.code || null }, 'opencode_runtime_start_failed');
    return false;
  }
}

async function stop() {
  runtimeGeneration += 1;
  const rt = runtime;
  runtime = null;
  clientCache = null;
  modelCache = { at: 0, rows: [] };
  const pending = starting;
  starting = null;
  let pendingRt = null;
  if (pending) {
    try { pendingRt = await pending; } catch { /* failed start cleans itself */ }
  }
  const toStop = rt || pendingRt;
  if (toStop?.child) await killChild(toStop.child);
  if (pendingChild && pendingChild !== toStop?.child) await killChild(pendingChild);
  pendingChild = null;
  const roots = [toStop?.workspaceRoot, pendingWorkspace].filter(Boolean);
  pendingWorkspace = null;
  for (const root of new Set(roots)) {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/** Test seams. Not used in production code. */
const _test = {
  _reset() {
    runtime = null;
    starting = null;
    pendingChild = null;
    pendingWorkspace = null;
    clientCache = null;
    modelCache = { at: 0, rows: [] };
  },
  buildChildEnv,
  buildConfigContent,
  buildSessionPermissions,
  buildPromptBody,
  flattenMessages,
  normalizeModel,
  isFreeCost,
  isEligible,
  mapUsage,
  resolveModelRef,
  maxFallbacks,
  defaultTimeoutMs,
};

module.exports = {
  name: 'opencode',
  isConfigured,
  configurationProblem,
  listModels,
  resolveChain,
  resolveChainFromCatalog,
  isEligible,
  eligibilityProblem,
  health,
  chat,
  stream,
  ping,
  start,
  stop,
  _test,
};
