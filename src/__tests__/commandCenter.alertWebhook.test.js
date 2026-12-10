'use strict';
// The outbound alert webhook: one JSON POST, best-effort, never a reason for
// the alert row to fail. Email is deliberately mocked off so these pin the
// channel added beside it.

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://u:p@127.0.0.1:1/none';

jest.mock('../db/pool', () => ({ query: jest.fn() }));
jest.mock('../lib/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));
jest.mock('../lib/email', () => ({ isConfigured: () => false }));
jest.mock('../modules/command-center/settings.service', () => ({ get: jest.fn() }));

const pool = require('../db/pool');
const settings = require('../modules/command-center/settings.service');
const alerts = require('../modules/command-center/alerts.service');

const alert = {
  id: 'al-1',
  source: 'redis',
  severity: 'critical',
  title: 'Redis down',
  reason: 'Redis is not answering',
};

let fetchMock;

beforeEach(() => {
  pool.query.mockReset();
  pool.query.mockResolvedValue({ rows: [{ id: 'u1' }] });
  settings.get.mockReset();
  fetchMock = jest.fn(async () => ({ ok: true, status: 200 }));
  global.fetch = fetchMock;
});

afterEach(() => {
  delete global.fetch;
});

describe('webhook channel', () => {
  it('posts one JSON body with the alert identity', async () => {
    settings.get.mockResolvedValue({ alert_webhook_url: 'https://hooks.example.com/x' });

    const out = await alerts.notify(alert);

    expect(out.webhook).toBe('sent');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://hooks.example.com/x');
    expect(JSON.parse(init.body)).toMatchObject({
      severity: 'critical',
      source: 'redis',
      title: 'Redis down',
      alert_id: 'al-1',
    });
    expect(JSON.parse(init.body).text).toContain('[CRITICAL] Redis down');
  });

  it('skips the post when no webhook is configured', async () => {
    settings.get.mockResolvedValue({ alert_webhook_url: null });
    const out = await alerts.notify(alert);
    expect(out.webhook).toBe('not configured');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports a receiver failure without throwing', async () => {
    settings.get.mockResolvedValue({ alert_webhook_url: 'https://hooks.example.com/x' });
    fetchMock.mockResolvedValue({ ok: false, status: 500 });
    const out = await alerts.notify(alert);
    expect(out.webhook).toBe('failed: HTTP 500');
    // In-app still landed before the webhook attempt.
    expect(pool.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO notifications'))).toBe(true);
  });

  it('reports a network error without failing the alert', async () => {
    settings.get.mockResolvedValue({ alert_webhook_url: 'https://hooks.example.com/x' });
    fetchMock.mockRejectedValue(new Error('connect refused'));
    const out = await alerts.notify(alert);
    expect(out.webhook).toBe('failed: connect refused');
  });

  it('still posts when the alert is about email delivery', async () => {
    settings.get.mockResolvedValue({ alert_webhook_url: 'https://hooks.example.com/x' });
    const out = await alerts.notify({ ...alert, source: 'smtp', title: 'Email down' });
    expect(out.email).toContain('suppressed');
    expect(out.webhook).toBe('sent');
  });
});
