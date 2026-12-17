'use strict';
// Pure/unit checks for the PT session ledger service.

const svc = require('../modules/pt-os/pt-ledger.service');

const ORG = '11111111-1111-4111-8111-111111111111';
const CLIENT = 'client-1';

const dbOf = (...results) => {
  const calls = [];
  const db = {
    query: jest.fn(async (sql, params) => {
      calls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
      return results.shift() || { rows: [], rowCount: 0 };
    }),
  };
  return { db, calls };
};

describe('PT ledger date arithmetic (D2a inclusive calendar days)', () => {
  test('addDaysIso crosses month/year/leap boundaries', () => {
    expect(svc.addDaysIso('2026-12-31', 1)).toBe('2027-01-01');
    expect(svc.addDaysIso('2028-02-28', 1)).toBe('2028-02-29');
    expect(svc.addDaysIso('2027-02-28', 1)).toBe('2027-03-01');
    expect(svc.addDaysIso('bad', 1)).toBeNull();
  });

  test('inclusiveDays counts both start and end', () => {
    expect(svc.inclusiveDays('2026-12-17', '2026-12-17')).toBe(1);
    expect(svc.inclusiveDays('2026-12-17', '2026-12-26')).toBe(10);
    expect(svc.inclusiveDays('2026-12-17', '2027-03-16')).toBe(90);
    expect(svc.inclusiveDays('2026-12-26', '2026-12-17')).toBe(0);
  });

  test('90-day catalogue window ends on start + 89 days', () => {
    const start = '2026-12-17';
    const end = svc.addDaysIso(start, 90 - 1);
    expect(end).toBe('2027-03-16');
    expect(svc.inclusiveDays(start, end)).toBe(90);
  });
});

describe('PT balance policy validation', () => {
  test('default policy is conservative (D1/D5/D6 defaults off)', () => {
    expect(svc.POLICY_DEFAULTS).toEqual({
      carry_forward_mode: 'none',
      carry_forward_cap_sessions: null,
      grace_period_days: 0,
      booking_reservations_enabled: false,
      no_show_consumption_enabled: false,
      pause_extends_validity: false,
    });
  });

  test('rejects an unknown carry-forward mode without writing', async () => {
    const { db, calls } = dbOf();
    await expect(svc.upsertPolicy(db, ORG, { carry_forward_mode: 'always' }))
      .rejects.toMatchObject({ code: 'INVALID_POLICY', status: 400 });
    expect(calls).toHaveLength(0);
  });

  test('capped carry-forward requires a non-negative integer cap', async () => {
    const { db, calls } = dbOf();
    await expect(svc.upsertPolicy(db, ORG, { carry_forward_mode: 'capped' }))
      .rejects.toMatchObject({ code: 'INVALID_POLICY', status: 400 });
    await expect(svc.upsertPolicy(db, ORG, { carry_forward_mode: 'capped', carry_forward_cap_sessions: -1 }))
      .rejects.toMatchObject({ code: 'INVALID_POLICY', status: 400 });
    expect(calls).toHaveLength(0);
  });
});

describe('authority resolution (D3 transition)', () => {
  test('pt_terms makes the client ledger-authoritative', async () => {
    const { db } = dbOf({ rows: [{ has_terms: true, has_legacy_term: true }] });
    expect(await svc.authorityFor(db, { orgId: ORG, clientId: CLIENT })).toBe('ledger');
  });

  test('a legacy term-managed balance without pt_terms stays legacy', async () => {
    const { db } = dbOf({ rows: [{ has_terms: false, has_legacy_term: true }] });
    expect(await svc.authorityFor(db, { orgId: ORG, clientId: CLIENT })).toBe('legacy');
  });

  test('an empty or mocked result is unknown', async () => {
    const { db } = dbOf();
    expect(await svc.authorityFor(db, { orgId: ORG, clientId: CLIENT })).toBe('unknown');
    expect(await svc.authorityFor(db, { orgId: null, clientId: CLIENT })).toBe('unknown');
  });
});

describe('invalid inputs do not write', () => {
  test('createTerm without required identity is a no-op', async () => {
    const { db, calls } = dbOf();
    expect(await svc.createTerm(db, { orgId: ORG, clientId: CLIENT })).toEqual({
      term: null, created: false, duplicate: false,
    });
    expect(calls).toHaveLength(0);
  });

  test('consumeEvent rejects an invalid source without locking or querying', async () => {
    const { db, calls } = dbOf();
    expect(await svc.consumeEvent(db, {
      orgId: ORG, clientId: CLIENT, sourceType: 'gym_entry', sourceId: 'x',
    })).toEqual({ consumed: false, reason: 'invalid_input' });
    expect(calls).toHaveLength(0);
  });

  test('useManualCredit rejects non-positive quantity', async () => {
    const { db, calls } = dbOf();
    await expect(svc.useManualCredit(db, {
      orgId: ORG, clientId: CLIENT, quantity: 0, idempotencyKey: 'u1',
    })).rejects.toMatchObject({ code: 'INVALID_CREDIT', status: 400 });
    expect(calls).toHaveLength(0);
  });
});

describe('reservations are default-off (D5a)', () => {
  test('reserveForBooking does nothing when the studio has not enabled reservations', async () => {
    const { db, calls } = dbOf(); // getPolicy returns empty -> defaults
    const out = await svc.reserveForBooking(db, {
      orgId: ORG, clientId: CLIENT, sourceType: 'pt_session', sourceId: 's1',
    });
    expect(out).toEqual({ reserved: false, reason: 'disabled' });
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toMatch(/FROM pt_balance_policies/);
  });
});
