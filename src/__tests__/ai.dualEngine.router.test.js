'use strict';
// The exclusive global engine switch at the router. One snapshot per request,
// same-engine fallback only, no cross-engine fallback ever.

jest.mock('../db/pool', () => ({ query: jest.fn() }));
jest.mock('../lib/ai/openrouter', () => ({
  chatCompletion: jest.fn(),
  streamCompletion: jest.fn(),
}));
jest.mock('../lib/ai/models', () => ({
  resolveModel: jest.fn(() => ({ model: 'vendor/p', tier: 'primary' })),
  getFallbackChain: jest.fn(() => [{ model: 'vendor/s', tier: 'secondary' }]),
}));
jest.mock('../lib/ai/engines/opencode', () => ({
  name: 'opencode',
  isConfigured: jest.fn(() => true),
  configurationProblem: jest.fn(() => null),
  resolveChain: jest.fn(),
  chat: jest.fn(),
  stream: jest.fn(),
  ping: jest.fn(),
  health: jest.fn(),
  start: jest.fn(),
  stop: jest.fn(),
}));

const { chatCompletion, streamCompletion } = require('../lib/ai/openrouter');
const opencode = require('../lib/ai/engines/opencode');
const engineSettings = require('../lib/ai/engineSettings');
const { routedChat, routedStream } = require('../lib/ai/router');

async function drain(gen) {
  const chunks = [];
  let meta;
  for (;;) {
    const step = await gen.next();
    if (step.done) { meta = step.value; break; }
    chunks.push(step.value);
  }
  return { chunks, meta };
}

function failingGen(err) {
  // eslint-disable-next-line require-yield -- the point is to reject before yielding
  return (async function* () { throw err; })();
}

function okGen(chunks, meta) {
  return (async function* () {
    for (const c of chunks) yield c;
    return meta;
  })();
}

beforeEach(() => {
  jest.clearAllMocks();
  opencode.isConfigured.mockReturnValue(true);
  opencode.configurationProblem.mockReturnValue(null);
  engineSettings._setCache(null);
});

describe('OpenRouter path', () => {
  it('serves the request and never touches OpenCode', async () => {
    chatCompletion.mockResolvedValueOnce({ content: 'hi', model: 'vendor/p', usage: {}, latency_ms: 5 });
    const res = await routedChat({ intent: 'chat', messages: [] });
    expect(res).toMatchObject({ content: 'hi', engine: 'openrouter', used_fallback: false });
    expect(opencode.chat).not.toHaveBeenCalled();
  });

  it('keeps the engine snapshot when cache switches mid-request (chat)', async () => {
    chatCompletion.mockImplementationOnce(async () => {
      engineSettings._setCache({ active_engine: 'opencode', opencode_policy_ack: true });
      throw Object.assign(new Error('upstream down'), { status: 500 });
    }).mockResolvedValueOnce({ content: 'from-same-engine', model: 'vendor/s' });

    opencode.resolveChain.mockResolvedValue([{ model: 'oc/1', tier: 'primary' }]);
    opencode.chat.mockResolvedValue({ content: 'WRONG', model: 'oc/1' });

    const res = await routedChat({ intent: 'chat', messages: [] });
    expect(res).toMatchObject({ content: 'from-same-engine', engine: 'openrouter', used_fallback: true });
    expect(opencode.chat).not.toHaveBeenCalled();
    expect(chatCompletion.mock.calls.map((c) => c[0].model)).toEqual(['vendor/p', 'vendor/s']);
  });

  it('keeps the engine snapshot when cache switches mid-stream', async () => {
    streamCompletion.mockImplementationOnce(() => {
      engineSettings._setCache({ active_engine: 'opencode', opencode_policy_ack: true });
      return failingGen(Object.assign(new Error('stream down'), { status: 502 }));
    }).mockImplementationOnce(() => okGen(['ok'], { model: 'vendor/s', usage: {} }));
    opencode.stream.mockReturnValue(okGen(['WRONG'], { model: 'oc/1' }));

    const { chunks, meta } = await drain(routedStream({ intent: 'chat', messages: [], fallbackNotice: false }));
    expect(chunks).toEqual(['ok']);
    expect(meta).toMatchObject({ engine: 'openrouter', used_fallback: true });
    expect(opencode.stream).not.toHaveBeenCalled();
  });
});

describe('OpenCode path', () => {
  beforeEach(() => {
    engineSettings._setCache({
      active_engine: 'opencode',
      config_version: 5,
      opencode_policy_ack: true,
      opencode_allowed_tools: [],
    });
  });

  it('serves chat through OpenCode with honest provider attribution', async () => {
    opencode.resolveChain.mockResolvedValue([{ model: 'oc/1', tier: 'primary' }, { model: 'oc/2', tier: 'fallback' }]);
    opencode.chat.mockResolvedValueOnce({ content: 'from-oc', model: 'oc/1', usage: {}, latency_ms: 7 });

    const res = await routedChat({ intent: 'chat', messages: [] });
    expect(res).toMatchObject({
      content: 'from-oc', engine: 'opencode', provider: 'opencode', used_fallback: false, tier: 'primary',
    });
    expect(chatCompletion).not.toHaveBeenCalled();
    expect(opencode.chat).toHaveBeenCalledWith(expect.objectContaining({ model: 'oc/1' }));
  });

  it('falls back only to another OpenCode model on a retryable failure', async () => {
    opencode.resolveChain.mockResolvedValue([{ model: 'oc/1', tier: 'primary' }, { model: 'oc/2', tier: 'fallback' }]);
    opencode.chat
      .mockRejectedValueOnce(Object.assign(new Error('rate limited'), { status: 429 }))
      .mockResolvedValueOnce({ content: 'fallback-oc', model: 'oc/2' });

    const res = await routedChat({ intent: 'chat', messages: [] });
    expect(res).toMatchObject({ content: 'fallback-oc', engine: 'opencode', used_fallback: true });
    expect(chatCompletion).not.toHaveBeenCalled();
    expect(opencode.chat.mock.calls.map((c) => c[0].model)).toEqual(['oc/1', 'oc/2']);
  });

  it('never falls back to OpenRouter when every OpenCode model fails', async () => {
    opencode.resolveChain.mockResolvedValue([{ model: 'oc/1', tier: 'primary' }, { model: 'oc/2', tier: 'fallback' }]);
    opencode.chat.mockRejectedValue(Object.assign(new Error('down'), { status: 503 }));

    await expect(routedChat({ intent: 'chat', messages: [] })).rejects.toMatchObject({ code: 'ALL_MODELS_FAILED' });
    expect(chatCompletion).not.toHaveBeenCalled();
  });

  it('never falls back to OpenRouter when OpenCode rejects the request (400)', async () => {
    opencode.resolveChain.mockResolvedValue([{ model: 'oc/1', tier: 'primary' }]);
    const err = Object.assign(new Error('bad request'), { status: 400 });
    opencode.chat.mockRejectedValue(err);

    await expect(routedChat({ intent: 'chat', messages: [] })).rejects.toBe(err);
    expect(chatCompletion).not.toHaveBeenCalled();
  });

  it('reports NO_ELIGIBLE_MODEL without calling any provider', async () => {
    opencode.resolveChain.mockResolvedValue([]);
    await expect(routedChat({ intent: 'chat', messages: [] })).rejects.toMatchObject({ code: 'NO_ELIGIBLE_MODEL', status: 503 });
    expect(opencode.chat).not.toHaveBeenCalled();
    expect(chatCompletion).not.toHaveBeenCalled();
  });

  it('streams OpenCode chunks and metadata without touching OpenRouter', async () => {
    opencode.resolveChain.mockResolvedValue([{ model: 'oc/1', tier: 'primary' }]);
    opencode.stream.mockReturnValueOnce(okGen(['a', 'b'], {
      model: 'oc/1', requested_model: 'oc/1', usage: { total_tokens: 3 }, latency_ms: 4, finish: 'stop',
    }));

    const { chunks, meta } = await drain(routedStream({ intent: 'chat', messages: [] }));
    expect(chunks).toEqual(['a', 'b']);
    expect(meta).toMatchObject({
      model: 'oc/1', engine: 'opencode', provider: 'opencode', used_fallback: false, finish: 'stop',
    });
    expect(streamCompletion).not.toHaveBeenCalled();
  });

  it('stream fallback stays inside OpenCode and respects an abort signal', async () => {
    opencode.resolveChain.mockResolvedValue([{ model: 'oc/1', tier: 'primary' }, { model: 'oc/2', tier: 'fallback' }]);
    const controller = new AbortController();
    opencode.stream
      .mockImplementationOnce(() => {
        controller.abort();
        return failingGen(Object.assign(new Error('down'), { status: 500 }));
      })
      .mockImplementationOnce(() => okGen(['WRONG'], {}));

    await expect(drain(routedStream({ intent: 'chat', messages: [], signal: controller.signal })))
      .rejects.toMatchObject({ code: 'AI_ABORTED' });
    expect(opencode.stream).toHaveBeenCalledTimes(1);
    expect(streamCompletion).not.toHaveBeenCalled();
  });
});

describe('operation-scoped snapshot argument', () => {
  it('uses an explicit operation snapshot instead of re-reading the cache', async () => {
    engineSettings._setCache({ active_engine: 'opencode', opencode_policy_ack: true });
    const operationSnapshot = Object.freeze({
      active_engine: 'openrouter', config_version: 2,
      opencode_model: null, opencode_allowed_tools: [],
      opencode_require_free: true, opencode_allow_paid: false,
      opencode_policy_ack: false,
    });
    chatCompletion.mockResolvedValueOnce({ content: 'ok', model: 'vendor/p', usage: {}, latency_ms: 1 });

    const res = await routedChat({ intent: 'chat', messages: [], snapshot: operationSnapshot });

    expect(res).toMatchObject({ content: 'ok', engine: 'openrouter' });
    expect(chatCompletion).toHaveBeenCalledTimes(1);
    expect(opencode.chat).not.toHaveBeenCalled();
  });

  it('streams with an explicit operation snapshot instead of re-reading the cache', async () => {
    engineSettings._setCache({ active_engine: 'opencode', opencode_policy_ack: true });
    const operationSnapshot = Object.freeze({
      active_engine: 'openrouter', config_version: 2,
      opencode_model: null, opencode_allowed_tools: [],
      opencode_require_free: true, opencode_allow_paid: false,
      opencode_policy_ack: false,
    });
    streamCompletion.mockReturnValueOnce(okGen(['x'], { model: 'vendor/p', usage: {} }));

    const { chunks, meta } = await drain(routedStream({
      intent: 'chat', messages: [], snapshot: operationSnapshot, fallbackNotice: false,
    }));

    expect(chunks).toEqual(['x']);
    expect(meta).toMatchObject({ engine: 'openrouter' });
    expect(opencode.stream).not.toHaveBeenCalled();
  });
});
