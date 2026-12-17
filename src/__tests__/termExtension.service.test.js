'use strict';
// PT term extensions: closure days move the term window, never the grant.

const ORG = '11111111-1111-4111-8111-111111111111';
const CLIENT = 'client-1';
const TODAY = '2026-12-17';

let mockPoolQuery;
let handler = () => ({ rows: [], rowCount: 0 });
const queries = [];
const verbs = () => queries
  .map((q) => q.sql.split(' ')[0])
  .filter((v) => ['BEGIN', 'COMMIT', 'ROLLBACK'].includes(v));
const at = (re) => queries.filter((q) => re.test(q.sql));

jest.mock('../db/pool', () => ({
  connect: jest.fn(async () => mockTx),
  query: jest.fn(async (sql, params) => mockPoolQuery(sql, params)),
}));
jest.mock('../lib/appTime', () => ({ today: () => TODAY }));
jest.mock('../lib/activityLog', () => ({ logActivity: jest.fn() }));
jest.mock('../modules/pt-os/pt-os.service', () => ({ syncClientAssignments: jest.fn(async () => 1) }));

const mockTx = {
  query: jest.fn(async (sql, params) => {
    const text = String(sql).replace(/\s+/g, ' ').trim();
    queries.push({ sql: text, params });
    return handler(text, params);
  }),
  release: jest.fn(),
};

const { logActivity } = require('../lib/activityLog');
const { syncClientAssignments } = require('../modules/pt-os/pt-os.service');
const ext = require('../modules/pt-os/term-extension.service');

const req = { user: { id: 'u1', name: 'Trainer', organization_id: ORG } };

beforeEach(() => {
  queries.length = 0;
  handler = () => ({ rows: [], rowCount: 0 });
  mockPoolQuery = async () => ({ rows: [], rowCount: 0 });
  logActivity.mockClear();
  syncClientAssignments.mockClear();
});

describe('date arithmetic', () => {
  test.each([
    ['2026-12-01', 15, '2026-12-16'],
    ['2026-12-31', 1, '2027-01-01'],
    ['2028-02-28', 1, '2028-02-29'],
  ])('%s + %i days is %s', (start, days, end) => {
    expect(ext.addDaysIso(start, days)).toBe(end);
  });

  test.each([
    ['2026-12-01', '2026-12-01', 1],
    ['2026-12-01', '2026-12-15', 15],
    ['2026-12-01', '2027-01-01', 32],
  ])('%s..%s is %i days inclusive', (start, end, days) => {
    expect(ext.daysInclusive(start, end)).toBe(days);
  });

  test('overlap is the closure days inside the term, not the whole closure', () => {
    // Term starts inside the closure: only the days from the term start count.
    expect(ext.overlapDays('2026-12-10', '2027-01-10', '2026-12-01', '2026-12-20')).toBe(11);
    // Term ends inside the closure: only the days up to the term end count.
    expect(ext.overlapDays('2026-11-01', '2026-12-10', '2026-12-01', '2026-12-20')).toBe(10);
    // Closure wholly inside the term: the whole closure.
    expect(ext.overlapDays('2026-11-01', '2027-01-10', '2026-12-01', '2026-12-20')).toBe(20);
    // No meeting point.
    expect(ext.overlapDays('2026-11-01', '2026-11-30', '2026-12-01', '2026-12-20')).toBe(0);
  });
});

describe('extending one client', () => {
  const lockedClient = (extra = {}) => ({
    id: CLIENT, name: 'Mina', organization_id: ORG, status: 'active',
    pt_start_date: '2026-12-01', pt_start_date_iso: '2026-12-01',
    pt_end_date: '2026-12-10', pt_end_date_iso: '2026-12-10',
    ...extra,
  });

  test('moves the term, the term balance and the current subscription, then records it', async () => {
    const client = lockedClient();
    handler = (text, params) => {
      if (/FROM pt_clients/.test(text) && /FOR UPDATE/.test(text)) return { rows: [client] };
      if (/^UPDATE pt_clients/.test(text)) return { rows: [{ ...client, pt_end_date_iso: '2026-12-25' }] };
      if (/^INSERT INTO pt_term_extensions/.test(text)) {
        return { rows: [{ id: 'e1', days: params[3], old_end_date_iso: params[4], new_end_date_iso: params[5] }] };
      }
      return { rows: [], rowCount: 0 };
    };

    const out = await ext.extendClient(req, CLIENT, { days: 15, reason: 'Studio closed' });

    expect(out.extension.id).toBe('e1');
    expect(verbs()).toEqual(['BEGIN', 'COMMIT']);

    const [clientUpdate] = at(/^UPDATE pt_clients/);
    expect(clientUpdate.params).toEqual([15, TODAY, CLIENT, ORG]);
    expect(clientUpdate.sql).toMatch(/pt_end_date = pt_end_date \+ \$1::int/);

    const [balance] = at(/^UPDATE session_balance/);
    expect(balance.params).toEqual([15, TODAY, ORG, CLIENT]);
    expect(balance.sql).toMatch(/term_managed = TRUE/);
    expect(balance.sql).not.toMatch(/total_sessions/);

    const [subscription] = at(/^UPDATE pt_client_subscriptions/);
    expect(subscription.params).toEqual([15, CLIENT, '2026-12-10', '2026-12-01']);

    const [ledgerTerm] = at(/^UPDATE pt_terms/);
    expect(ledgerTerm.params).toEqual([15, TODAY, ORG, CLIENT, '2026-12-10']);
    expect(ledgerTerm.sql).toMatch(/valid_until = valid_until \+ \$1::int/);
    expect(ledgerTerm.sql).toMatch(/status = CASE WHEN status = 'expired'/);
    expect(ledgerTerm.sql).not.toMatch(/session_count/);

    const [insert] = at(/^INSERT INTO pt_term_extensions/);
    expect(insert.params).toEqual([ORG, CLIENT, null, 15, '2026-12-10', '2026-12-25', 'manual', 'Studio closed']);

    expect(logActivity).toHaveBeenCalledWith(req, 'client.pt_extend', 'pt_client', CLIENT, {
      days: 15, old_end_date: '2026-12-10', new_end_date: '2026-12-25', reason: 'Studio closed',
    });
    // Still active — nothing for the assignment sync to resume.
    expect(syncClientAssignments).not.toHaveBeenCalled();
  });

  test('an expired client whose new end reaches today is active again and their programmes resume', async () => {
    const client = lockedClient({ status: 'expired', pt_end_date: '2026-12-10', pt_end_date_iso: '2026-12-10' });
    handler = (text, params) => {
      if (/FROM pt_clients/.test(text) && /FOR UPDATE/.test(text)) return { rows: [client] };
      if (/^UPDATE pt_clients/.test(text)) return { rows: [{ ...client, status: 'active' }] };
      if (/^INSERT INTO pt_term_extensions/.test(text)) {
        return { rows: [{ id: 'e1', days: params[3], old_end_date_iso: params[4], new_end_date_iso: params[5] }] };
      }
      return { rows: [], rowCount: 0 };
    };

    await ext.extendClient(req, CLIENT, { days: 15, reason: 'Studio closed' });

    const [clientUpdate] = at(/^UPDATE pt_clients/);
    expect(clientUpdate.sql).toMatch(/status = CASE WHEN status = 'expired'/);
    expect(syncClientAssignments).toHaveBeenCalledWith(CLIENT);
  });

  test('an extension that still leaves the term in the past does not reactivate it', async () => {
    const client = lockedClient({ status: 'expired', pt_end_date: '2026-11-30', pt_end_date_iso: '2026-11-30' });
    handler = (text, params) => {
      if (/FROM pt_clients/.test(text) && /FOR UPDATE/.test(text)) return { rows: [client] };
      if (/^UPDATE pt_clients/.test(text)) return { rows: [{ ...client }] };
      if (/^INSERT INTO pt_term_extensions/.test(text)) {
        return { rows: [{ id: 'e1', days: params[3], old_end_date_iso: params[4], new_end_date_iso: params[5] }] };
      }
      return { rows: [], rowCount: 0 };
    };

    await ext.extendClient(req, CLIENT, { days: 1, reason: 'One day' });
    expect(syncClientAssignments).not.toHaveBeenCalled();
  });

  test('a client with no term is refused, and nothing is written', async () => {
    const client = lockedClient({ pt_end_date: null, pt_end_date_iso: null });
    handler = (text) => (/FROM pt_clients/.test(text) ? { rows: [client] } : { rows: [], rowCount: 0 });

    expect(await ext.extendClient(req, CLIENT, { days: 5, reason: 'x' })).toEqual({ notEnrolled: true });
    expect(verbs()).toEqual(['BEGIN', 'ROLLBACK']);
    expect(at(/^UPDATE|^INSERT/)).toHaveLength(0);
  });

  test('another studio\'s client is not found', async () => {
    handler = () => ({ rows: [], rowCount: 0 });
    expect(await ext.extendClient(req, CLIENT, { days: 5, reason: 'x' })).toEqual({ notFound: true });
    expect(verbs()).toEqual(['BEGIN', 'ROLLBACK']);
  });
});

describe('gym closures', () => {
  test('preview returns the overlap and the projected end date', async () => {
    mockPoolQuery = async (sql, params) => {
      expect(params).toEqual([ORG, '2026-12-01', '2026-12-15']);
      expect(String(sql)).toMatch(/LEAST\(c\.pt_end_date/);
      return {
        rows: [
          { id: 'c1', name: 'Mina', pt_start_date: '2026-11-01', pt_end_date: '2026-12-10', overlap_days: 10, status: 'active' },
          { id: 'c2', name: 'Ravi', pt_start_date: '2026-12-10', pt_end_date: '2027-01-10', overlap_days: 6, status: 'expired' },
        ],
      };
    };

    const out = await ext.previewClosure(ORG, '2026-12-01', '2026-12-15');
    expect(out.days).toBe(15);
    expect(out.clients.map((c) => [c.id, c.overlap_days, c.new_end_date])).toEqual([
      ['c1', 10, '2026-12-20'],
      ['c2', 6, '2027-01-16'],
    ]);
  });

  test('the same closure applied twice is refused before any client is extended', async () => {
    handler = (text) => (/^INSERT INTO pt_gym_closures/.test(text)
      ? { rows: [], rowCount: 0 }
      : { rows: [], rowCount: 0 });

    expect(await ext.applyGymClosure(req, {
      start_date: '2026-12-01', end_date: '2026-12-15', reason: 'Renovation',
    })).toEqual({ duplicate: true });

    expect(verbs()).toEqual(['BEGIN', 'ROLLBACK']);
    expect(at(/^SELECT.*FROM pt_clients/)).toHaveLength(0);
    expect(at(/^UPDATE pt_clients|^INSERT INTO pt_term_extensions/)).toHaveLength(0);
  });

  test('applies the overlap to every affected client and records one closure', async () => {
    const clients = [
      { id: 'c1', name: 'Mina', organization_id: ORG, status: 'active', pt_start_date_iso: '2026-11-01', pt_end_date_iso: '2026-12-10', overlap_days: 10 },
      { id: 'c2', name: 'Ravi', organization_id: ORG, status: 'expired', pt_start_date_iso: '2026-12-10', pt_end_date_iso: '2027-01-10', overlap_days: 6 },
    ];
    handler = (text, params) => {
      if (/^INSERT INTO pt_gym_closures/.test(text)) {
        return { rows: [{ id: 'g1', days: 15, start_date_iso: '2026-12-01', end_date_iso: '2026-12-15' }] };
      }
      if (/^SELECT.*FROM pt_clients/.test(text)) return { rows: clients };
      if (/^UPDATE pt_clients/.test(text)) return { rows: [{ id: params[2] }] };
      if (/^INSERT INTO pt_term_extensions/.test(text)) {
        return { rows: [{ id: `e-${params[1]}`, days: params[3], old_end_date_iso: params[4], new_end_date_iso: params[5] }] };
      }
      return { rows: [], rowCount: 0 };
    };

    const out = await ext.applyGymClosure(req, {
      start_date: '2026-12-01', end_date: '2026-12-15', reason: 'Renovation',
    });

    expect(out.closure.id).toBe('g1');
    expect(out.closure.start_date).toBe('2026-12-01');
    expect(out.clients.map((c) => [c.client_id, c.days])).toEqual([['c1', 10], ['c2', 6]]);
    expect(out.reactivated).toBe(1);
    expect(syncClientAssignments).toHaveBeenCalledTimes(1);
    expect(syncClientAssignments).toHaveBeenCalledWith('c2');

    const extensionInserts = at(/^INSERT INTO pt_term_extensions/);
    expect(extensionInserts).toHaveLength(2);
    expect(extensionInserts[0].params).toEqual([ORG, 'c1', 'g1', 10, '2026-12-10', '2026-12-20', 'gym_closure', 'Renovation']);

    const ledgerTermUpdates = at(/^UPDATE pt_terms/);
    expect(ledgerTermUpdates).toHaveLength(2);
    expect(ledgerTermUpdates[0].params).toEqual([10, TODAY, ORG, 'c1', '2026-12-10']);
    expect(ledgerTermUpdates[1].params).toEqual([6, TODAY, ORG, 'c2', '2027-01-10']);

    expect(logActivity).toHaveBeenCalledWith(req, 'gym_closure.pt_extend', 'pt_gym_closure', 'g1', {
      start_date: '2026-12-01', end_date: '2026-12-15', days: 15, reason: 'Renovation', clients: 2,
    });
    expect(verbs()).toEqual(['BEGIN', 'COMMIT']);
  });
});

describe('history reads are tenant-scoped', () => {
  test('client extensions carry the closure dates and the studio filter', async () => {
    mockPoolQuery = async (sql, params) => {
      expect(params).toEqual([ORG, CLIENT]);
      expect(String(sql)).toMatch(/e\.organization_id = \$1/);
      return { rows: [{ id: 'e1', days: 15 }] };
    };
    expect(await ext.listClientExtensions(ORG, CLIENT)).toEqual([{ id: 'e1', days: 15 }]);
  });

  test('closures list only the caller\'s studio, newest first', async () => {
    mockPoolQuery = async (sql, params) => {
      expect(params).toEqual([ORG]);
      expect(String(sql)).toMatch(/g\.organization_id = \$1/);
      expect(String(sql)).toMatch(/ORDER BY g\.start_date DESC/);
      return { rows: [{ id: 'g1', clients_extended: 2 }] };
    };
    expect(await ext.listGymClosures(ORG)).toEqual([{ id: 'g1', clients_extended: 2 }]);
  });
});
