'use strict';
// OpenRouter engine adapter — wraps the existing OpenAI-compatible provider
// client without changing its wire contract.

const aiConfig = require('../config');
const logger = require('../../logger');

function client() {
  // Required lazily so Jest mocks of ../lib/ai/openrouter are respected and so
  // this adapter only touches the two request-path exports it needs.
  return require('../openrouter');
}

function modelShape(m, provider) {
  const pricing = m && typeof m.pricing === 'object' ? m.pricing : {};
  const prompt = pricing.prompt === undefined ? null : Number(pricing.prompt);
  const completion = pricing.completion === undefined ? null : Number(pricing.completion);
  const request = pricing.request === undefined ? 0 : Number(pricing.request);
  const free = Number.isFinite(prompt) && Number.isFinite(completion) && prompt === 0 && completion === 0
    && (!Number.isFinite(request) || request === 0);
  return {
    engine: 'openrouter',
    provider,
    providerID: m?.owned_by || provider,
    id: String(m?.id || '').trim(),
    name: m?.name || m?.id || '',
    free,
    enabled: true,
    type: 'chat',
    context_limit: Number.isFinite(Number(m?.context_length)) ? Number(m.context_length) : null,
    output_limit: null,
    capabilities: m?.architecture ? { modality: m.architecture.modality, input: m.architecture.input_modalities, output: m.architecture.output_modalities } : null,
  };
}

async function listModels() {
  const key = aiConfig.apiKey();
  if (!key) {
    const err = new Error('OpenRouter provider key is not configured');
    err.code = 'NOT_CONFIGURED';
    throw err;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(`${aiConfig.baseUrl()}/models`, {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      signal: controller.signal,
    });
    if (!res.ok) {
      const err = new Error(`OpenRouter model catalogue returned ${res.status}`);
      err.status = res.status;
      throw err;
    }
    const json = await res.json();
    const rows = Array.isArray(json?.data) ? json.data : [];
    const provider = aiConfig.providerFromBase();
    return rows
      .map((m) => modelShape(m, provider))
      .filter((m) => m.id);
  } finally {
    clearTimeout(timer);
  }
}

async function health() {
  const started = Date.now();
  const configured = aiConfig.isConfigured();
  if (!configured) {
    return {
      engine: 'openrouter', ok: false, state: 'not_configured', configured: false,
      checks: { configured: false }, latency_ms: 0,
      problem: aiConfig.configurationProblem(),
      checked_at: new Date().toISOString(),
    };
  }
  let reachable = false;
  let problem = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const res = await fetch(`${aiConfig.baseUrl()}/models`, {
      headers: { Authorization: `Bearer ${aiConfig.apiKey()}`, Accept: 'application/json' },
      signal: controller.signal,
    });
    reachable = res.ok;
    if (!res.ok) problem = `Provider catalogue returned HTTP ${res.status}`;
  } catch (err) {
    problem = err.name === 'AbortError' ? 'Provider catalogue check timed out' : 'Provider catalogue is unreachable';
    logger.warn({ err: err.message }, 'openrouter_engine_health_failed');
  } finally {
    clearTimeout(timer);
  }
  return {
    engine: 'openrouter',
    ok: reachable,
    state: reachable ? 'ready' : 'unavailable',
    configured: true,
    checks: { configured: true, reachable },
    problem,
    latency_ms: Date.now() - started,
    checked_at: new Date().toISOString(),
  };
}

async function chat(args) {
  const result = await client().chatCompletion({
    model: args.model,
    messages: args.messages,
    temperature: args.temperature,
    max_tokens: args.max_tokens,
    timeout: args.timeout,
  });
  return {
    ...result,
    engine: 'openrouter',
    provider: aiConfig.providerFromBase(),
  };
}

async function* stream(args) {
  const gen = client().streamCompletion({
    model: args.model,
    messages: args.messages,
    temperature: args.temperature,
    max_tokens: args.max_tokens,
    timeout: args.timeout,
    signal: args.signal,
  });
  const meta = yield* gen;
  return {
    ...(meta || {}),
    engine: 'openrouter',
    provider: aiConfig.providerFromBase(),
  };
}

async function ping(model) {
  const started = Date.now();
  try {
    await chat({
      model,
      messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
      max_tokens: 20,
      temperature: 0,
      timeout: 30_000,
    });
    return { model, status: 'ok', latency_ms: Date.now() - started };
  } catch (err) {
    return { model, status: 'error', error: err.message, latency_ms: Date.now() - started };
  }
}

module.exports = {
  name: 'openrouter',
  isConfigured: () => aiConfig.isConfigured(),
  configurationProblem: () => aiConfig.configurationProblem(),
  listModels,
  health,
  chat,
  stream,
  ping,
};
