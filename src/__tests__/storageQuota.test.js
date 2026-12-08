// Storage quota: resolve a studio's allowance, measure usage, guard writes.
//
// The one distinction that must never collapse: NULL means unlimited and 0
// means zero bytes. A truthiness check anywhere here swaps those two.
'use strict';

const quota = require('../lib/storageQuota');

function fakeClient(responses) {
  const queries = [];
  return {
    queries,
    query: jest.fn((sql, params) => {
      queries.push({ sql: String(sql), params });
      const next = responses.shift();
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve(next ?? { rows: [] });
    }),
  };
}

describe('resolveLimit', () => {
  it('prefers the studio override over the plan', () => {
    expect(quota.resolveLimit(100, 50)).toEqual({ limitMb: 100, source: 'studio' });
  });

  it('falls back to the plan', () => {
    expect(quota.resolveLimit(null, 50)).toEqual({ limitMb: 50, source: 'plan' });
  });

  it('treats two nulls as unlimited', () => {
    expect(quota.resolveLimit(null, null)).toEqual({ limitMb: null, source: 'unlimited' });
  });

  it('keeps zero as zero, not unlimited', () => {
    expect(quota.resolveLimit(0, 50)).toEqual({ limitMb: 0, source: 'studio' });
  });
});

describe('statusFor', () => {
  it('computes used, remaining and at_limit from the resolved limit', async () => {
    const client = fakeClient([
      { rows: [{ org_limit_mb: 50, plan_limit_mb: null }] },
      { rows: [{ bytes: String(20 * quota.MB) }] },
    ]);
    const status = await quota.statusFor('org-1', client);
    expect(status).toMatchObject({
      limit_mb: 50,
      used_bytes: 20 * quota.MB,
      remaining_bytes: 30 * quota.MB,
      at_limit: false,
      source: 'studio',
    });
  });

  it('reports unlimited with null remaining', async () => {
    const client = fakeClient([
      { rows: [{ org_limit_mb: null, plan_limit_mb: null }] },
      { rows: [{ bytes: '123' }] },
    ]);
    const status = await quota.statusFor('org-1', client);
    expect(status).toMatchObject({
      limit_mb: null,
      limit_bytes: null,
      remaining_bytes: null,
      at_limit: false,
      source: 'unlimited',
    });
  });
});

describe('assertCanWrite', () => {
  it('allows a write under the limit', async () => {
    const client = fakeClient([
      { rows: [{ org_limit_mb: 10, plan_limit_mb: null }] },
      { rows: [{ bytes: String(5 * quota.MB) }] },
    ]);
    await expect(quota.assertCanWrite({ organizationId: 'org-1', key: 'a/b.pdf', bytes: 1024, client }))
      .resolves.toBeUndefined();
  });

  it('rejects a write that would exceed the limit', async () => {
    const client = fakeClient([
      { rows: [{ org_limit_mb: 10, plan_limit_mb: null }] },
      { rows: [{ bytes: String(10 * quota.MB - 1) }] },
    ]);
    await expect(quota.assertCanWrite({ organizationId: 'org-1', key: 'a/b.pdf', bytes: 2, client }))
      .rejects.toMatchObject({ status: 413, code: 'STORAGE_LIMIT_REACHED', limitMb: 10 });
  });

  it('excludes the key being overwritten from usage', async () => {
    const client = fakeClient([
      { rows: [{ org_limit_mb: 10, plan_limit_mb: null }] },
      { rows: [{ bytes: String(4 * quota.MB) }] },
    ]);
    await quota.assertCanWrite({ organizationId: 'org-1', key: 'a/b.pdf', bytes: 1024, client });
    expect(client.queries[1].params).toEqual(['org-1', 'a/b.pdf']);
  });

  it('allows a zero-byte replacement at a zero limit', async () => {
    const client = fakeClient([
      { rows: [{ org_limit_mb: 0, plan_limit_mb: null }] },
      { rows: [{ bytes: '0' }] },
    ]);
    await expect(quota.assertCanWrite({ organizationId: 'org-1', key: 'a/b.pdf', bytes: 0, client }))
      .resolves.toBeUndefined();
  });

  it('fails open when the limit lookup throws', async () => {
    const client = fakeClient([new Error('db down')]);
    await expect(quota.assertCanWrite({ organizationId: 'org-1', key: 'a/b.pdf', bytes: 1024, client }))
      .resolves.toBeUndefined();
  });

  it('skips the check with no studio in scope', async () => {
    const client = fakeClient([]);
    await quota.assertCanWrite({ organizationId: null, key: 'knowledge/a.pdf', bytes: 1024, client });
    expect(client.query).not.toHaveBeenCalled();
  });
});
