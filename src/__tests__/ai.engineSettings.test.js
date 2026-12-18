'use strict';
// Exclusive global engine switch cache: defaults, validation and fail-safe
// refresh behaviour. Mirrors ai.settings.test.js.

jest.mock('../db/pool', () => ({ query: jest.fn() }));

const pool = require('../db/pool');
const engineSettings = require('../lib/ai/engineSettings');

beforeEach(() => {
  pool.query.mockReset();
  engineSettings._setCache(null);
  engineSettings.stop();
});
afterEach(() => { engineSettings.stop(); });

describe('engineSettings', () => {
  it('defaults to openrouter before any row is loaded', () => {
    expect(engineSettings.snapshot()).toMatchObject({
      active_engine: 'openrouter',
      config_version: 1,
      opencode_allowed_tools: [],
      opencode_require_free: true,
      opencode_allow_paid: false,
      opencode_policy_ack: false,
    });
    expect(engineSettings.activeEngine()).toBe('openrouter');
  });

  it('normalizes an invalid engine back to the safe default', () => {
    expect(engineSettings.normalizeRow({ active_engine: 'evil' }).active_engine).toBe('openrouter');
  });

  it('only accepts tools from the fixed safe allowlist', () => {
    expect(engineSettings.normalizeTools(['read', 'shell', 'edit', 'glob', 'read', 'write']))
      .toEqual(['read', 'glob']);
    expect(engineSettings.SAFE_TOOL_ALLOWLIST).toEqual(['read', 'glob', 'grep']);
  });

  it('preserves persisted opencode policy fields', () => {
    const snap = engineSettings.setFromRow({
      active_engine: 'opencode',
      config_version: 4,
      opencode_model: 'p/m',
      opencode_allowed_tools: ['grep'],
      opencode_require_free: false,
      opencode_allow_paid: true,
      opencode_policy_ack: true,
    });
    expect(snap).toMatchObject({
      active_engine: 'opencode',
      config_version: 4,
      opencode_model: 'p/m',
      opencode_allowed_tools: ['grep'],
      opencode_require_free: false,
      opencode_allow_paid: true,
      opencode_policy_ack: true,
    });
  });

  it('refresh loads a row and never throws on failure', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ active_engine: 'opencode', config_version: 2, opencode_policy_ack: true }] });
    expect((await engineSettings.refresh()).active_engine).toBe('opencode');

    pool.query.mockRejectedValueOnce(new Error('connection lost'));
    const snap = await engineSettings.refresh();
    expect(snap.active_engine).toBe('opencode');
  });

  it('start polls without keeping the event loop alive and stop clears it', () => {
    pool.query.mockResolvedValue({ rows: [] });
    engineSettings.start();
    engineSettings.start();
    expect(engineSettings._timer()).toBeTruthy();
    engineSettings.stop();
    expect(engineSettings._timer()).toBeNull();
  });
});
