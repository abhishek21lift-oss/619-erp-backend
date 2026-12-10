'use strict';
// The destructive-command gate.
//
// The approval service itself is covered in commandCenter.approvals.test.js.
// Here it is a double, so these tests are about the question the command path
// must answer: may this press touch production at all?

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://u:p@127.0.0.1:1/none';

const mockQueue = {
  pause: jest.fn(async () => {}),
  resume: jest.fn(async () => {}),
  getActiveCount: jest.fn(async () => 0),
  getWaitingCount: jest.fn(async () => 0),
  getFailedCount: jest.fn(async () => 3),
  getFailed: jest.fn(async () => []),
  clean: jest.fn(async () => []),
};
const mockGetQueue = jest.fn(() => mockQueue);
const mockLogActivity = jest.fn(async () => {});
const mockPoolQuery = jest.fn(async () => ({ rows: [] }));
const mockSnapshotCollect = jest.fn(async () => ({ cards: {} }));

jest.mock('../lib/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../lib/redis', () => ({
  isConfigured: () => true, isReady: () => false, ping: async () => 'PONG',
  getClient: () => { throw new Error('commands must not take a raw Redis client'); },
  flushdb: jest.fn(), flushall: jest.fn(),
}));
jest.mock('../jobs/queue', () => ({
  QUEUE_NAMES: ['email', 'whatsapp', 'ai', 'notifications'],
  getQueue: mockGetQueue,
}));
jest.mock('../lib/activityLog', () => ({ logActivity: mockLogActivity }));
jest.mock('../db/pool', () => ({ query: mockPoolQuery }));
jest.mock('../modules/command-center/snapshot.service', () => ({
  collect: mockSnapshotCollect, invalidate: jest.fn(),
}));
jest.mock('../modules/command-center/collectors/queue.collector', () => ({
  ...jest.requireActual('../modules/command-center/collectors/queue.collector'),
  collect: jest.fn(async () => ({ name: 'queues', status: 'healthy', data: { queues: [] } })),
}));
jest.mock('../modules/command-center/approvals.service', () => ({
  TTL_MS: 900_000,
  mode: jest.fn(),
  request: jest.fn(),
  validateForRun: jest.fn(),
  consume: jest.fn(),
  recordResult: jest.fn(async () => {}),
  publicApproval: jest.fn((row) => row),
}));

const approvals = require('../modules/command-center/approvals.service');
const commands = require('../modules/command-center/commands.service');

const req = { id: 'req-1', user: { id: 'u1', name: 'Ops One' }, headers: {} };
const pendingRow = {
  id: 'a1', command: 'queue.clearFailed', queue: 'email',
  requested_by: 'u1', requested_by_name: 'Ops One', status: 'pending',
  expires_at: new Date(Date.now() + 60_000).toISOString(),
};
const approvedRow = {
  ...pendingRow, status: 'approved', decided_by: 'u2', decided_by_name: 'Ops Two',
  decided_at: new Date().toISOString(),
};
const consumedRow = { ...approvedRow, status: 'consumed', consumed_at: new Date().toISOString() };

const auditFor = (name) => mockLogActivity.mock.calls.find((c) => c[1] === `command_center.${name}`);

beforeEach(async () => {
  jest.clearAllMocks();
  commands._resetCooldowns();
  approvals.mode.mockResolvedValue({ required: false, operators: 1, ttl_ms: 900_000 });
});

describe('multi-operator mode', () => {
  it('creates a request and returns 202 without running anything', async () => {
    approvals.mode.mockResolvedValue({ required: true, operators: 2, ttl_ms: 900_000 });
    approvals.request.mockResolvedValue(pendingRow);

    const out = await commands.run('queue.clearFailed', {
      req, queue: 'email', confirm: 'queue.clearFailed',
    });

    expect(out).toMatchObject({ approval_required: true, approval: { id: 'a1' } });
    expect(approvals.request).toHaveBeenCalledWith({
      command: 'queue.clearFailed', queue: 'email', req, label: 'Clear failed jobs',
    });
    expect(mockQueue.clean).not.toHaveBeenCalled();
    expect(approvals.consume).not.toHaveBeenCalled();
    // Nothing executed, so nothing is audited as an execution.
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it('still refuses a destructive press with no typed confirmation', async () => {
    approvals.mode.mockResolvedValue({ required: true, operators: 2, ttl_ms: 900_000 });
    await expect(commands.run('queue.clearFailed', { req, queue: 'email' }))
      .rejects.toMatchObject({ status: 428 });
    expect(approvals.request).not.toHaveBeenCalled();
  });

  it('refuses a run whose approval does not validate', async () => {
    approvals.validateForRun.mockRejectedValue(
      Object.assign(new Error('Approval has already been used'), {
        status: 409, code: 'APPROVAL_ALREADY_CONSUMED',
      }),
    );

    await expect(commands.run('queue.clearFailed', {
      req, queue: 'email', confirm: 'queue.clearFailed', approvalId: 'a1',
    })).rejects.toMatchObject({ status: 409, code: 'APPROVAL_ALREADY_CONSUMED' });

    expect(mockQueue.clean).not.toHaveBeenCalled();
    expect(approvals.consume).not.toHaveBeenCalled();
  });
});

describe('solo mode', () => {
  it('runs after the typed confirmation and records that it was not dual-controlled', async () => {
    const out = await commands.run('queue.clearFailed', {
      req, queue: 'email', confirm: 'queue.clearFailed',
    });

    expect(out.outcome).toBe('ok');
    expect(mockQueue.clean).toHaveBeenCalled();
    const [, , , , data] = auditFor('queue.clearFailed');
    expect(data.dual_control).toBe('solo');
    expect(data.approval).toBeNull();
  });
});

describe('an approved run', () => {
  it('claims the approval, executes, audits both operators and stores the result', async () => {
    approvals.validateForRun.mockResolvedValue(approvedRow);
    approvals.consume.mockResolvedValue(consumedRow);

    const out = await commands.run('queue.clearFailed', {
      req, queue: 'email', confirm: 'queue.clearFailed', approvalId: 'a1',
    });

    expect(out.outcome).toBe('ok');
    expect(mockQueue.clean).toHaveBeenCalled();
    expect(approvals.consume).toHaveBeenCalledWith({
      id: 'a1', command: 'queue.clearFailed', queue: 'email', userId: 'u1',
    });
    const [, , , , data] = auditFor('queue.clearFailed');
    expect(data.dual_control).toBe('approved');
    expect(data.approval).toMatchObject({
      id: 'a1', requested_by: 'u1', approved_by: 'u2', approved_by_name: 'Ops Two',
    });
    expect(approvals.recordResult).toHaveBeenCalledWith({
      id: 'a1',
      result: expect.objectContaining({ outcome: 'ok', request_id: 'req-1' }),
    });
  });

  it('leaves the approval approved when the cooldown refuses the run', async () => {
    approvals.validateForRun.mockResolvedValue(approvedRow);
    approvals.consume.mockResolvedValue(consumedRow);

    await commands.run('queue.clearFailed', {
      req, queue: 'email', confirm: 'queue.clearFailed', approvalId: 'a1',
    });
    approvals.consume.mockClear();

    await expect(commands.run('queue.clearFailed', {
      req, queue: 'email', confirm: 'queue.clearFailed', approvalId: 'a1',
    })).rejects.toMatchObject({ status: 429, code: 'COOLDOWN' });

    // The cooldown is checked before the claim, so the operator can use the
    // same approval once the cooldown clears.
    expect(approvals.consume).not.toHaveBeenCalled();
  });
});

describe('commands outside the gate', () => {
  it('never consults approval mode for a non-destructive command', async () => {
    const out = await commands.run('queue.pause', { req, queue: 'email' });
    expect(out.outcome).toBe('ok');
    expect(approvals.mode).not.toHaveBeenCalled();
    expect(approvals.request).not.toHaveBeenCalled();
  });

  it('never creates an approval for a dry run', async () => {
    const out = await commands.run('queue.clearFailed', {
      req, queue: 'email', confirm: 'queue.clearFailed', dryRun: true,
    });
    expect(out.dry_run).toBe(true);
    expect(approvals.mode).not.toHaveBeenCalled();
    expect(approvals.request).not.toHaveBeenCalled();
    expect(mockQueue.clean).not.toHaveBeenCalled();
  });
});
