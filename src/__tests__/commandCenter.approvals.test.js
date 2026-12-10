'use strict';
// Two-person approval storage and decisions.
//
// The destructive path is the one that matters: a request must not be
// approvable by its requester, must not survive expiry, and must be claimable
// exactly once. These tests script the database rather than reaching for one.

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://u:p@127.0.0.1:1/none';

jest.mock('../db/pool', () => ({ query: jest.fn() }));
jest.mock('../lib/tenant-context', () => ({ runAsPlatform: (fn) => fn() }));
jest.mock('../lib/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));
jest.mock('../lib/email', () => ({ isConfigured: () => false, sendRaw: jest.fn() }));

const pool = require('../db/pool');
const approvals = require('../modules/command-center/approvals.service');

const req = { user: { id: 'u1', name: 'Ops One' } };
const other = { user: { id: 'u2', name: 'Ops Two' } };
const future = new Date(Date.now() + 60_000).toISOString();
const past = new Date(Date.now() - 60_000).toISOString();

const row = (over = {}) => ({
  id: 'a1', command: 'queue.clearFailed', queue: 'email',
  requested_by: 'u1', requested_by_name: 'Ops One', requested_at: future,
  status: 'pending', decided_by: null, decided_by_name: null, decided_at: null,
  decision_note: null, expires_at: future, consumed_at: null, result: null,
  ...over,
});

beforeEach(() => {
  pool.query.mockReset();
});

describe('mode', () => {
  it('requires a second operator when two active owners exist', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ n: 2 }] });
    await expect(approvals.mode()).resolves.toMatchObject({
      required: true, operators: 2, ttl_ms: approvals.TTL_MS,
    });
  });

  it('leaves a solo operator on the typed confirmation', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ n: 1 }] });
    await expect(approvals.mode()).resolves.toMatchObject({ required: false, operators: 1 });
  });

  it('fails closed when the count cannot be read', async () => {
    pool.query.mockRejectedValueOnce(new Error('connection refused'));
    await expect(approvals.mode()).resolves.toMatchObject({ required: true, error: true });
  });
});

describe('request', () => {
  it('inserts a pending request that expires', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [] })      // expire stale
      .mockResolvedValueOnce({ rows: [] })      // no existing
      .mockResolvedValueOnce({ rows: [row()] }); // insert
    const out = await approvals.request({ command: 'queue.clearFailed', queue: 'email', req });
    expect(out).toMatchObject({ id: 'a1', status: 'pending' });
    const insert = pool.query.mock.calls.find(([sql]) => sql.includes('INSERT'));
    expect(insert[1]).toEqual(['queue.clearFailed', 'email', 'u1', 'Ops One', expect.any(Date)]);
  });

  it('returns the existing live request instead of queueing a second one', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [row()] });
    const out = await approvals.request({ command: 'queue.clearFailed', queue: 'email', req });
    expect(out.id).toBe('a1');
    expect(pool.query.mock.calls.some(([sql]) => sql.includes('INSERT'))).toBe(false);
  });

  it('does not mistreat a null queue as a different request', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [row({ queue: null })] });
    const out = await approvals.request({ command: 'container.restart', queue: null, req });
    expect(out.queue).toBeNull();
    expect(pool.query.mock.calls.some(([sql]) => sql.includes('INSERT'))).toBe(false);
  });
});

describe('approve and deny', () => {
  it('refuses self-approval', async () => {
    pool.query.mockResolvedValueOnce({ rows: [row()] });
    await expect(approvals.approve({ id: 'a1', req, note: null }))
      .rejects.toMatchObject({ status: 403, code: 'APPROVAL_SELF' });
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  it('another operator can approve', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [row()] })
      .mockResolvedValueOnce({ rows: [row({
        status: 'approved', decided_by: 'u2', decided_by_name: 'Ops Two', decided_at: future,
      })] });
    const out = await approvals.approve({ id: 'a1', req: other });
    expect(out).toMatchObject({ status: 'approved', decided_by: 'u2' });
    const update = pool.query.mock.calls.find(([sql]) => sql.includes('UPDATE'));
    expect(update[1]).toEqual(['a1', 'u2', 'approved', 'Ops Two', null]);
  });

  it('denies with a note', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [row()] })
      .mockResolvedValueOnce({ rows: [row({
        status: 'denied', decided_by: 'u2', decision_note: 'not now', decided_at: future,
      })] });
    const out = await approvals.deny({ id: 'a1', req: other, note: 'not now' });
    expect(out).toMatchObject({ status: 'denied', decision_note: 'not now' });
  });

  it('marks an expired request and refuses it', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [row({ expires_at: past })] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(approvals.approve({ id: 'a1', req: other }))
      .rejects.toMatchObject({ status: 409, code: 'APPROVAL_EXPIRED' });
    expect(pool.query.mock.calls[1][0]).toContain("SET status = 'expired'");
  });

  it('refuses a request already decided', async () => {
    pool.query.mockResolvedValueOnce({ rows: [row({ status: 'denied' })] });
    await expect(approvals.approve({ id: 'a1', req: other }))
      .rejects.toMatchObject({ status: 409, code: 'APPROVAL_NOT_PENDING' });
  });

  it('404s an unknown request', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });
    await expect(approvals.approve({ id: 'missing', req: other }))
      .rejects.toMatchObject({ status: 404, code: 'APPROVAL_NOT_FOUND' });
  });
});

describe('cancel', () => {
  it('lets the requester pull back their own pending request', async () => {
    pool.query.mockResolvedValueOnce({ rows: [row({ status: 'cancelled', decision_note: 'Cancelled by the requester' })] });
    const out = await approvals.cancel({ id: 'a1', req });
    expect(out.status).toBe('cancelled');
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toContain("SET status = 'cancelled'");
    expect(params).toEqual(['a1', 'u1']);
  });

  it('refuses to cancel another operator’s request', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [row()] });
    await expect(approvals.cancel({ id: 'a1', req: other }))
      .rejects.toMatchObject({ status: 403, code: 'APPROVAL_NOT_YOURS' });
  });

  it('refuses a request that is already decided', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [row({ status: 'denied' })] });
    await expect(approvals.cancel({ id: 'a1', req }))
      .rejects.toMatchObject({ status: 409, code: 'APPROVAL_NOT_PENDING' });
  });

  it('refuses an expired request', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [row({ expires_at: past })] });
    await expect(approvals.cancel({ id: 'a1', req }))
      .rejects.toMatchObject({ status: 409, code: 'APPROVAL_EXPIRED' });
  });

  it('404s an unknown request', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(approvals.cancel({ id: 'missing', req }))
      .rejects.toMatchObject({ status: 404, code: 'APPROVAL_NOT_FOUND' });
  });
});

describe('notify other operators', () => {
  it('writes one in-app notification per other operator when a request is opened', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [] })                         // expire
      .mockResolvedValueOnce({ rows: [] })                         // no existing
      .mockResolvedValueOnce({ rows: [row()] })                    // insert
      .mockResolvedValueOnce({ rows: [{ id: 'u2', email: null }] }) // operators
      .mockResolvedValueOnce({ rows: [] });                        // notification insert

    await approvals.request({ command: 'queue.clearFailed', queue: 'email', req, label: 'Clear failed jobs' });
    await new Promise((resolve) => setImmediate(resolve));

    const notice = pool.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO notifications'));
    expect(notice[1]).toEqual([
      'u2',
      'Approval needed: Clear failed jobs (email)',
      'Ops One requested Clear failed jobs (email). Another operator must approve it within 15 minutes.',
      'a1',
      '/platform?tab=health',
    ]);
  });

  it('does not notify on a request that already existed', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [row()] });
    await approvals.request({ command: 'queue.clearFailed', queue: 'email', req });
    await new Promise((resolve) => setImmediate(resolve));
    expect(pool.query.mock.calls.some(([sql]) => sql.includes('INSERT INTO notifications'))).toBe(false);
  });
});

describe('validateForRun', () => {
  it('accepts an approved request for its requester, command and queue', async () => {
    pool.query.mockResolvedValueOnce({ rows: [row({
      status: 'approved', decided_by: 'u2', decided_at: future,
    })] });
    await expect(approvals.validateForRun({
      id: 'a1', command: 'queue.clearFailed', queue: 'email', userId: 'u1',
    })).resolves.toMatchObject({ id: 'a1', status: 'approved' });
  });

  it('refuses another operator’s approval', async () => {
    pool.query.mockResolvedValueOnce({ rows: [row({ status: 'approved', decided_by: 'u2' })] });
    await expect(approvals.validateForRun({
      id: 'a1', command: 'queue.clearFailed', queue: 'email', userId: 'u2',
    })).rejects.toMatchObject({ status: 403, code: 'APPROVAL_NOT_YOURS' });
  });

  it('refuses a different command or queue', async () => {
    pool.query.mockResolvedValueOnce({ rows: [row({ status: 'approved', decided_by: 'u2' })] });
    await expect(approvals.validateForRun({
      id: 'a1', command: 'queue.retryFailed', queue: 'email', userId: 'u1',
    })).rejects.toMatchObject({ status: 409, code: 'APPROVAL_MISMATCH' });

    pool.query.mockResolvedValueOnce({ rows: [row({ status: 'approved', decided_by: 'u2' })] });
    await expect(approvals.validateForRun({
      id: 'a1', command: 'queue.clearFailed', queue: 'ai', userId: 'u1',
    })).rejects.toMatchObject({ status: 409, code: 'APPROVAL_MISMATCH' });
  });

  it('refuses a request that was never approved', async () => {
    pool.query.mockResolvedValueOnce({ rows: [row()] });
    await expect(approvals.validateForRun({
      id: 'a1', command: 'queue.clearFailed', queue: 'email', userId: 'u1',
    })).rejects.toMatchObject({ status: 409, code: 'APPROVAL_NOT_PENDING' });
  });

  it('refuses an expired approval and marks it', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [row({ status: 'approved', decided_by: 'u2', expires_at: past })] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(approvals.validateForRun({
      id: 'a1', command: 'queue.clearFailed', queue: 'email', userId: 'u1',
    })).rejects.toMatchObject({ status: 409, code: 'APPROVAL_EXPIRED' });
  });

  it('refuses a used approval', async () => {
    pool.query.mockResolvedValueOnce({ rows: [row({ status: 'consumed', decided_by: 'u2' })] });
    await expect(approvals.validateForRun({
      id: 'a1', command: 'queue.clearFailed', queue: 'email', userId: 'u1',
    })).rejects.toMatchObject({ status: 409, code: 'APPROVAL_ALREADY_CONSUMED' });
  });
});

describe('consume', () => {
  it('claims an approved request once', async () => {
    pool.query.mockResolvedValueOnce({ rows: [row({ status: 'consumed', consumed_at: future })] });
    const out = await approvals.consume({
      id: 'a1', command: 'queue.clearFailed', queue: 'email', userId: 'u1',
    });
    expect(out.status).toBe('consumed');
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toContain("SET status = 'consumed'");
    expect(params).toEqual(['a1', 'u1', 'queue.clearFailed', 'email']);
  });

  it('refuses a second claim', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });
    await expect(approvals.consume({
      id: 'a1', command: 'queue.clearFailed', queue: 'email', userId: 'u1',
    })).rejects.toMatchObject({ status: 409, code: 'APPROVAL_ALREADY_CONSUMED' });
  });
});

describe('list and result', () => {
  it('returns pending and own requests, clamping the limit', async () => {
    pool.query
      .mockResolvedValueOnce({ rows: [] })    // expire
      .mockResolvedValueOnce({ rows: [row()] })
      .mockResolvedValueOnce({ rows: [row({ status: 'approved' })] });
    const out = await approvals.list({ userId: 'u1', limit: 500 });
    expect(out.pending).toHaveLength(1);
    expect(out.mine[0].status).toBe('approved');
    expect(pool.query.mock.calls[1][1]).toEqual([100]);
  });

  it('stores the execution result against the approval', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });
    await approvals.recordResult({ id: 'a1', result: { outcome: 'ok' } });
    expect(pool.query).toHaveBeenCalledWith(
      'UPDATE platform_command_approvals SET result = $2 WHERE id = $1',
      ['a1', { outcome: 'ok' }],
    );
  });

  it('exposes only the public fields', () => {
    expect(approvals.publicApproval(row())).toEqual({
      id: 'a1', command: 'queue.clearFailed', queue: 'email',
      requested_by: 'u1', requested_by_name: 'Ops One', requested_at: future,
      status: 'pending', decided_by: null, decided_by_name: null, decided_at: null,
      decision_note: null, expires_at: future, consumed_at: null, result: null,
    });
  });
});
