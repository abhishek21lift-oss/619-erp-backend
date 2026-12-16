'use strict';
// Term-driven session balance rules, without a database.

const ORG = '11111111-1111-4111-8111-111111111111';
const CLIENT = 'client-1';
const TODAY = '2026-12-16';

const {
  termGrant, reconcileEnrollment, extendTerm, consumeSession, expireTermBalances,
} = require('../modules/pt-os/session-balance.service');

const dbOf = (...results) => {
  const calls = [];
  const db = {
    query: jest.fn(async (sql, params) => {
      const flat = String(sql).replace(/\s+/g, ' ').trim();
      calls.push({ sql: flat, params });
      return results.shift() || { rows: [], rowCount: 0 };
    }),
  };
  return { db, calls };
};

describe('termGrant', () => {
  test.each([
    [3, 3, 36],
    [1, 2, 8],
    [1.5, 2, 12],
  ])('%s months × %s/week grants %i sessions', (months, spw, expected) => {
    expect(termGrant(months, spw)).toBe(expected);
  });

  test.each([
    [0, 3], [3, 0], [3, null], [3, undefined], [null, 3], [3, 8],
  ])('missing or invalid input (%s, %s) grants nothing', (months, spw) => {
    expect(termGrant(months, spw)).toBe(0);
  });
});

describe('term balance writes', () => {
  test('enrolment sets the grant, preserves used count and binds term dates', async () => {
    const { db, calls } = dbOf({ rows: [{ id: 'sb1', total_sessions: 36 }] });
    const out = await reconcileEnrollment(db, {
      orgId: ORG, clientId: CLIENT, months: 3, sessionsPerWeek: 3,
      startDate: '2026-12-01', endDate: '2027-03-01', packageName: 'Gold',
    });

    expect(out.id).toBe('sb1');
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toMatch(/INSERT INTO session_balance/);
    expect(calls[0].sql).toMatch(/ON CONFLICT \(organization_id, client_id\) WHERE term_managed/);
    expect(calls[0].sql).toMatch(/GREATEST\(EXCLUDED\.total_sessions, session_balance\.used_sessions\)/);
    expect(calls[0].sql).toMatch(/start_date = EXCLUDED\.start_date/);
    expect(calls[0].sql).toMatch(/end_date = EXCLUDED\.end_date/);
    expect(calls[0].params).toEqual([ORG, CLIENT, 36, 'Gold', '2026-12-01', '2027-03-01']);
  });

  test('enrolment without a computed grant writes nothing', async () => {
    const { db, calls } = dbOf();
    expect(await reconcileEnrollment(db, {
      orgId: ORG, clientId: CLIENT, months: 3, sessionsPerWeek: null,
      startDate: '2026-12-01', endDate: '2027-03-01',
    })).toBeNull();
    expect(calls).toHaveLength(0);
  });

  test('renewal adds the new grant and re-binds the window', async () => {
    const { db, calls } = dbOf({ rows: [{ id: 'sb1', total_sessions: 72 }] });
    await extendTerm(db, {
      orgId: ORG, clientId: CLIENT, months: 3, sessionsPerWeek: 3,
      startDate: '2027-03-01', endDate: '2027-06-01', packageName: 'Gold',
    });

    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toMatch(/INSERT INTO session_balance/);
    expect(calls[0].sql).toMatch(/ON CONFLICT \(organization_id, client_id\) WHERE term_managed/);
    expect(calls[0].sql).toMatch(/total_sessions = session_balance\.total_sessions \+ EXCLUDED\.total_sessions/);
    expect(calls[0].params).toEqual([ORG, CLIENT, 36, 'Gold', '2027-03-01', '2027-06-01']);
  });
});

describe('automatic consumption', () => {
  test('claims the source once, then decrements only the active unexpired term row', async () => {
    const { db, calls } = dbOf(
      { rows: [{ id: 'consumption-1' }] },
      { rows: [{ id: 'sb1' }] },
    );
    const used = await consumeSession(db, {
      orgId: ORG, clientId: CLIENT, sourceType: 'pt_session', sourceId: 'sess-1', today: TODAY,
    });

    expect(used).toBe(true);
    expect(calls).toHaveLength(2);
    expect(calls[0].sql).toMatch(/INSERT INTO session_balance_consumptions/);
    expect(calls[0].sql).toMatch(/ON CONFLICT \(organization_id, source_type, source_id\) DO NOTHING/);
    expect(calls[0].params).toEqual([ORG, CLIENT, 'pt_session', 'sess-1']);

    expect(calls[1].sql).toMatch(/UPDATE session_balance/);
    expect(calls[1].sql).toMatch(/organization_id = \$1/);
    expect(calls[1].sql).toMatch(/client_id = \$2/);
    expect(calls[1].sql).toMatch(/term_managed = TRUE/);
    expect(calls[1].sql).toMatch(/status = 'active'/);
    expect(calls[1].sql).toMatch(/used_sessions < total_sessions/);
    expect(calls[1].sql).toMatch(/end_date >= \$3::date/);
    expect(calls[1].params).toEqual([ORG, CLIENT, TODAY]);
  });

  test('a duplicate completion does not decrement again', async () => {
    const { db, calls } = dbOf({ rows: [] });
    const used = await consumeSession(db, {
      orgId: ORG, clientId: CLIENT, sourceType: 'workout_session', sourceId: 'ws-1', today: TODAY,
    });

    expect(used).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toMatch(/INSERT INTO session_balance_consumptions/);
  });

  test('no eligible term balance is a graceful no-op after the claim', async () => {
    const { db, calls } = dbOf(
      { rows: [{ id: 'consumption-1' }] },
      { rows: [] },
    );
    expect(await consumeSession(db, {
      orgId: ORG, clientId: CLIENT, sourceType: 'workout_session', sourceId: 'ws-2', today: TODAY,
    })).toBe(false);
    expect(calls).toHaveLength(2);
  });

  test('an unknown source type is ignored without a query', async () => {
    const { db, calls } = dbOf();
    expect(await consumeSession(db, {
      orgId: ORG, clientId: CLIENT, sourceType: 'manual', sourceId: 'x', today: TODAY,
    })).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

test('expiry sweep expires only ended term-managed balances', async () => {
  const { db, calls } = dbOf({ rows: [], rowCount: 2 });
  expect(await expireTermBalances(db, { today: TODAY })).toBe(2);
  expect(calls).toHaveLength(1);
  expect(calls[0].sql).toMatch(/UPDATE session_balance/);
  expect(calls[0].sql).toMatch(/term_managed = TRUE/);
  expect(calls[0].sql).toMatch(/status = 'active'/);
  expect(calls[0].sql).toMatch(/end_date IS NOT NULL/);
  expect(calls[0].sql).toMatch(/end_date < \$1::date/);
  expect(calls[0].params).toEqual([TODAY]);
});
