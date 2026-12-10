'use strict';
// SMS and WhatsApp alert channels: existing Twilio transports, operator-
// maintained recipient lists, best-effort like every other channel. A missing
// credential reports "not configured" instead of failing the alert.

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://u:p@127.0.0.1:1/none';

jest.mock('../db/pool', () => ({ query: jest.fn() }));
jest.mock('../lib/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));
jest.mock('../lib/email', () => ({ isConfigured: () => false }));
jest.mock('../modules/command-center/settings.service', () => ({ get: jest.fn() }));
jest.mock('../modules/notifications/notifications.service', () => ({ channels: { sms: jest.fn() } }));
jest.mock('../services/whatsappDelivery', () => ({ sendText: jest.fn() }));

const pool = require('../db/pool');
const settings = require('../modules/command-center/settings.service');
const notifications = require('../modules/notifications/notifications.service');
const whatsapp = require('../services/whatsappDelivery');
const alerts = require('../modules/command-center/alerts.service');

const alert = {
  id: 'al-2',
  source: 'redis',
  severity: 'critical',
  title: 'Redis down',
  reason: 'Redis is not answering',
};

beforeEach(() => {
  pool.query.mockReset();
  pool.query.mockResolvedValue({ rows: [{ id: 'u1' }] });
  settings.get.mockReset();
  notifications.channels.sms.mockReset();
  notifications.channels.sms.mockResolvedValue({ status: 'sent' });
  whatsapp.sendText.mockReset();
  whatsapp.sendText.mockResolvedValue({ status: 'sent' });
});

describe('SMS channel', () => {
  it('sends one line to every configured number', async () => {
    settings.get.mockResolvedValue({
      alert_webhook_url: null,
      alert_sms_numbers: ['+919876543210', '+919876543211'],
    });

    const out = await alerts.notify(alert);

    expect(out.sms).toBe('sent to 2');
    expect(notifications.channels.sms).toHaveBeenCalledTimes(2);
    expect(notifications.channels.sms.mock.calls[0][0]).toMatchObject({ to: '+919876543210' });
    expect(notifications.channels.sms.mock.calls[0][0].body).toContain('[CRITICAL] Redis down');
  });

  it('reports "not configured" without calling the adapter when the list is empty', async () => {
    settings.get.mockResolvedValue({ alert_webhook_url: null, alert_sms_numbers: [] });

    const out = await alerts.notify(alert);

    expect(out.sms).toBe('not configured');
    expect(notifications.channels.sms).not.toHaveBeenCalled();
  });

  it('keeps sending after one number fails and never throws', async () => {
    settings.get.mockResolvedValue({
      alert_webhook_url: null,
      alert_sms_numbers: ['+919876543210', '+919876543211'],
    });
    notifications.channels.sms
      .mockResolvedValueOnce({ status: 'sent' })
      .mockRejectedValueOnce(new Error('provider down'));

    const out = await alerts.notify(alert);

    expect(out.sms).toBe('sent to 1, 1 failed');
  });
});

describe('WhatsApp channel', () => {
  it('sends through the Twilio WhatsApp transport, no organization required', async () => {
    settings.get.mockResolvedValue({
      alert_webhook_url: null,
      alert_whatsapp_numbers: ['+919876543210'],
    });

    const out = await alerts.notify(alert);

    expect(out.whatsapp).toBe('sent to 1');
    expect(whatsapp.sendText).toHaveBeenCalledWith(
      expect.objectContaining({ to: '+919876543210' }),
    );
    expect(whatsapp.sendText.mock.calls[0][0].body).toContain('Redis down');
  });

  it('reports the credential gap when the transport is unconfigured', async () => {
    settings.get.mockResolvedValue({
      alert_webhook_url: null,
      alert_whatsapp_numbers: ['+919876543210'],
    });
    whatsapp.sendText.mockResolvedValue({ status: 'not_configured' });

    const out = await alerts.notify(alert);

    expect(out.whatsapp).toBe('not configured');
  });
});
