// Time-based escalation: an alert nobody acknowledges gets louder on a timer,
// then stops. The cap lives in the claim SQL so two API instances cannot both
// re-announce the same attempt.
'use strict';

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://u:p@127.0.0.1:1/none';

jest.mock('../lib/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../lib/email', () => ({ isConfigured: () => false }));
jest.mock('../lib/activityLog', () => ({ logActivity: jest.fn(async () => {}) }));

const MIN = 60_000;
const now = Date.now();

const db = { alerts: new Map(), notifications: [] };

const mockQuery = jest.fn(async (sql, params = []) => {
  const q = String(sql).replace(/\s+/g, ' ').trim();

  // Selection in escalateStale.
  if (/^SELECT id, source, severity, title, reason, notified_at FROM system_alerts/.test(q)) {
    const [warnMinutes, critMinutes, maxAttempts] = params.map(Number);
    const due = [...db.alerts.values()].filter((a) => {
      if (a.status !== 'open' || a.escalation_attempts >= maxAttempts) return false;
      const since = a.severity === 'critical'
        ? new Date(a.notified_at || a.first_seen_at).getTime()
        : new Date(a.first_seen_at).getTime();
      const window = a.severity === 'critical' ? critMinutes : warnMinutes;
      return now - since > window * MIN;
    });
    return { rows: due.map((a) => ({ ...a })), rowCount: due.length };
  }

  // The claim: compare-and-swap on notified_at, cap re-checked.
  if (/^UPDATE system_alerts SET severity = 'critical'/.test(q)) {
    const [id, maxAttempts, seenNotifiedAt] = params;
    const a = db.alerts.get(id);
    if (!a || a.status !== 'open' || a.escalation_attempts >= maxAttempts) return { rows: [], rowCount: 0 };
    if ((a.notified_at || null) !== (seenNotifiedAt || null)) return { rows: [], rowCount: 0 };
    if (a.claimLost) return { rows: [], rowCount: 0 };
    a.severity = 'critical';
    a.escalation_attempts += 1;
    a.last_escalated_at = new Date(now).toISOString();
    a.notified_at = new Date(now).toISOString();
    return { rows: [{ ...a }], rowCount: 1 };
  }

  // The per-tick upsert being checked for the preservation clause.
  if (/^UPDATE system_alerts SET last_seen_at/.test(q)) {
    return { rows: [{ id: params[0], severity: 'critical', escalation_attempts: 1 }], rowCount: 1 };
  }

  if (/FROM users/.test(q)) return { rows: [{ id: 'op1', email: null }], rowCount: 1 };
  if (/^INSERT INTO notifications/.test(q)) {
    db.notifications.push(params[0]);
    return { rows: [], rowCount: 1 };
  }
  return { rows: [], rowCount: 1 };
});

jest.mock('../db/pool', () => ({ query: (...a) => mockQuery(...a) }));

const alerts = require('../modules/command-center/alerts.service');

function seed(over = {}) {
  const row = {
    id: `alert-${db.alerts.size + 1}`,
    fingerprint: 'redis',
    source: 'redis',
    severity: 'warning',
    title: 'Redis',
    reason: 'down',
    status: 'open',
    occurrences: 2,
    escalation_attempts: 0,
    last_escalated_at: null,
    notified_at: new Date(now).toISOString(),
    first_seen_at: new Date(now - 31 * MIN).toISOString(),
    ...over,
  };
  db.alerts.set(row.id, row);
  return row;
}

const calls = () => mockQuery.mock.calls.map(([sql, params]) => ({ sql: String(sql).replace(/\s+/g, ' ').trim(), params }));

beforeEach(() => {
  db.alerts.clear();
  db.notifications = [];
  mockQuery.mockClear();
});

describe('escalateStale', () => {
  it('lifts an unacknowledged warning to critical, counts the attempt and notifies', async () => {
    const row = seed();

    const claimed = await alerts.escalateStale({
      muted: [], warningMinutes: 30, criticalMinutes: 15, maxAttempts: 3,
    });

    expect(claimed).toHaveLength(1);
    expect(row.severity).toBe('critical');
    expect(row.escalation_attempts).toBe(1);
    expect(row.last_escalated_at).toBeTruthy();
    expect(db.notifications).toContain('op1');
    expect(calls().find((c) => /^INSERT INTO activity_log/.test(c.sql))).toBeDefined();
  });

  it('does not escalate a fresh alert', async () => {
    seed({ first_seen_at: new Date(now - 5 * MIN).toISOString() });
    const claimed = await alerts.escalateStale({
      muted: [], warningMinutes: 30, criticalMinutes: 15, maxAttempts: 3,
    });
    expect(claimed).toHaveLength(0);
  });

  it('stops at the cap', async () => {
    seed({ escalation_attempts: 3, severity: 'critical' });
    const claimed = await alerts.escalateStale({
      muted: [], warningMinutes: 30, criticalMinutes: 15, maxAttempts: 3,
    });
    expect(claimed).toHaveLength(0);
  });

  it('skips a silenced source without consuming an attempt', async () => {
    const row = seed();
    const claimed = await alerts.escalateStale({
      muted: [{ source: 'redis' }], warningMinutes: 30, criticalMinutes: 15, maxAttempts: 3,
    });
    expect(claimed).toHaveLength(0);
    expect(row.escalation_attempts).toBe(0);
    expect(db.notifications).toHaveLength(0);
  });

  it('does not notify when the claim loses the race', async () => {
    const row = seed({ claimLost: true });
    const claimed = await alerts.escalateStale({
      muted: [], warningMinutes: 30, criticalMinutes: 15, maxAttempts: 3,
    });
    expect(claimed).toHaveLength(0);
    expect(row.escalation_attempts).toBe(0);
    expect(db.notifications).toHaveLength(0);
  });

  it('re-notifies an unacknowledged critical after its own window', async () => {
    const row = seed({
      severity: 'critical',
      first_seen_at: new Date(now - 20 * MIN).toISOString(),
      notified_at: new Date(now - 16 * MIN).toISOString(),
    });
    const claimed = await alerts.escalateStale({
      muted: [], warningMinutes: 30, criticalMinutes: 15, maxAttempts: 3,
    });
    expect(claimed).toHaveLength(1);
    expect(row.escalation_attempts).toBe(1);
  });

  it('keeps a time-elevated alert critical on the next observation', async () => {
    await alerts._upsertObservation(
      { name: 'redis', status: 'warning', reason: 'still warning' },
      { id: 'alert-1', severity: 'critical', escalation_attempts: 1 },
      false,
    );
    const update = calls().find((c) => /^UPDATE system_alerts SET last_seen_at/.test(c.sql));
    expect(update.sql).toMatch(/CASE WHEN escalation_attempts > 0 THEN 'critical'/);
  });
});
