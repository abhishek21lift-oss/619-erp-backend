'use strict';
// Operator-tunable Command Center settings: validation, cache, audit redaction.
//
// The webhook URL is a credential (Slack's incoming-webhook path IS the
// secret), so the tests pin that it never reaches the audit payload and that
// the cached defaults are what the host collector reads before the first load.

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://u:p@127.0.0.1:1/none';

jest.mock('../db/pool', () => ({ query: jest.fn() }));
jest.mock('../lib/tenant-context', () => ({ runAsPlatform: (fn) => fn() }));
jest.mock('../lib/activityLog', () => ({ logActivity: jest.fn(async () => {}) }));

const pool = require('../db/pool');
const { logActivity } = require('../lib/activityLog');
const settings = require('../modules/command-center/settings.service');

const req = { user: { id: 'u1', name: 'Ops One' } };
const row = (over = {}) => ({
  alert_webhook_url: null,
  host_thresholds: {},
  updated_at: null,
  ...over,
});

beforeEach(() => {
  pool.query.mockReset();
  logActivity.mockClear();
});

describe('defaults and cache', () => {
  it('serves the collector defaults before anything is read', () => {
    expect(settings.cachedHostThresholds()).toEqual(settings.DEFAULT_HOST_THRESHOLDS);
  });

  it('merges a partial override over the defaults', () => {
    expect(settings.mergeHostThresholds({ memory: { critical: 0.9 } })).toMatchObject({
      cpu: { warning: 0.9 },
      memory: { warning: 0.85, critical: 0.9 },
      disk: { warning: 0.85, critical: 0.95 },
    });
  });

  it('reads once and then answers from the cache', async () => {
    pool.query.mockResolvedValueOnce({
      rows: [row({ host_thresholds: { disk: { warning: 0.8 } } })],
    });
    await expect(settings.get()).resolves.toMatchObject({
      alert_webhook_url: null,
      host_thresholds: { disk: { warning: 0.8, critical: 0.95 } },
    });
    await settings.get();
    expect(pool.query).toHaveBeenCalledTimes(1);
  });
});

describe('update', () => {
  it('rejects a webhook that is not https', async () => {
    pool.query.mockResolvedValueOnce({ rows: [row()] });
    await expect(settings.update({ body: { alert_webhook_url: 'http://example.com/hook' }, req }))
      .rejects.toMatchObject({ status: 400, code: 'SETTINGS_INVALID' });
  });

  it('rejects a warning threshold at or above critical', async () => {
    pool.query.mockResolvedValueOnce({ rows: [row()] });
    await expect(settings.update({
      body: { host_thresholds: { memory: { warning: 0.99, critical: 0.9 } } }, req,
    })).rejects.toMatchObject({ status: 400, code: 'SETTINGS_INVALID' });
  });

  it('stores the webhook and thresholds, then serves them from the cache', async () => {
    const stored = row({
      alert_webhook_url: 'https://hooks.example.com/services/secret',
      host_thresholds: { cpu: { warning: 0.8 } },
    });
    pool.query
      .mockResolvedValueOnce({ rows: [row()] })   // read current
      .mockResolvedValueOnce({ rows: [stored] }); // upsert
    const out = await settings.update({
      body: {
        alert_webhook_url: 'https://hooks.example.com/services/secret',
        host_thresholds: { cpu: { warning: 0.8 } },
      },
      req,
    });
    expect(out.host_thresholds.cpu.warning).toBe(0.8);
    expect(settings.cachedHostThresholds().cpu.warning).toBe(0.8);
    // No second read: the cache was refreshed by the write.
    await settings.get();
    expect(pool.query).toHaveBeenCalledTimes(2);
  });

  it('never copies the webhook credential into the audit trail', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [row()] })
      .mockResolvedValueOnce({ rows: [row({ alert_webhook_url: 'https://hooks.example.com/services/secret' })] });
    await settings.update({
      body: { alert_webhook_url: 'https://hooks.example.com/services/secret' }, req,
    });
    const payload = logActivity.mock.calls[0][4];
    expect(payload).toEqual({
      alert_webhook_url: 'configured',
      alert_sms_numbers: 0,
      alert_whatsapp_numbers: 0,
      auto_approve_registrations: false,
      host_thresholds: expect.any(Object),
    });
    expect(JSON.stringify(payload)).not.toContain('secret');
  });

  it('toggles registration auto-approval and records it in the audit trail', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [row()] })
      .mockResolvedValueOnce({ rows: [row({ auto_approve_registrations: true })] });
    const out = await settings.update({
      body: { auto_approve_registrations: true }, req,
    });
    expect(out.auto_approve_registrations).toBe(true);
    expect(logActivity.mock.calls[0][4]).toMatchObject({ auto_approve_registrations: true });
  });

  it('rejects a non-boolean auto-approval value', async () => {
    pool.query.mockResolvedValueOnce({ rows: [row()] });
    await expect(settings.update({
      body: { auto_approve_registrations: 'yes' }, req,
    })).rejects.toMatchObject({ status: 400, code: 'SETTINGS_INVALID' });
  });

  it('clears the webhook with an empty string', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [row({ alert_webhook_url: 'https://hooks.example.com/x' })] })
      .mockResolvedValueOnce({ rows: [row({ alert_webhook_url: null })] });
    const out = await settings.update({ body: { alert_webhook_url: '' }, req });
    expect(out.alert_webhook_url).toBeNull();
  });

  it('trims and deduplicates operator contact numbers', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [row({ alert_sms_numbers: ['+919876543210'] })] })
      .mockResolvedValueOnce({ rows: [row({ alert_sms_numbers: ['+919876543210'] })] });
    const out = await settings.update({
      body: { alert_sms_numbers: [' +919876543210 ', '+919876543210'] }, req,
    });
    expect(out.alert_sms_numbers).toEqual(['+919876543210']);
  });

  it('rejects a number that is not E.164', async () => {
    pool.query.mockResolvedValueOnce({ rows: [row()] });
    await expect(settings.update({ body: { alert_sms_numbers: ['9876543210'] }, req }))
      .rejects.toMatchObject({ status: 400, code: 'SETTINGS_INVALID' });
  });

  it('never copies contact numbers into the audit trail', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [row()] })
      .mockResolvedValueOnce({ rows: [row({
        alert_sms_numbers: ['+919876543210'],
        alert_whatsapp_numbers: ['+919876543210'],
      })] });
    await settings.update({
      body: {
        alert_sms_numbers: ['+919876543210'],
        alert_whatsapp_numbers: ['+919876543210'],
      },
      req,
    });
    const payload = logActivity.mock.calls[0][4];
    expect(payload).toMatchObject({ alert_sms_numbers: 1, alert_whatsapp_numbers: 1 });
    expect(JSON.stringify(payload)).not.toContain('9876543210');
  });
});
