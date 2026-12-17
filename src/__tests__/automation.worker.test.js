'use strict';
// The automation worker's job routing and cron registration.
//
// Small, but the thing it guards is not: a job name this processor does not
// recognise throws, and a scheduler that was never registered means a sweep
// that silently never runs. Both are invisible in production — the symptom of
// each is an absence of messages.

const mockRunSweep = jest.fn();
const mockRunRecovery = jest.fn();
jest.mock('../modules/automation/automation.sweep', () => ({ runSweep: (...a) => mockRunSweep(...a) }));
jest.mock('../modules/automation/automation.recovery', () => ({ runRecovery: (...a) => mockRunRecovery(...a) }));
const mockExpire = jest.fn();
const mockExpireAssignments = jest.fn();
jest.mock('../modules/pt-os/pt-os.service', () => ({
  expireEndedTerms: (...a) => mockExpire(...a),
  expireEndedAssignments: (...a) => mockExpireAssignments(...a),
}));
const mockRunReminders = jest.fn();
jest.mock('../modules/pt-os/session-reminders', () => ({
  runSessionReminders: (...a) => mockRunReminders(...a),
}));
const mockRunWorkoutReminders = jest.fn();
jest.mock('../modules/pt-os/workout-reminders', () => ({
  runWorkoutReminders: (...a) => mockRunWorkoutReminders(...a),
}));
const mockRunFeedbackReminders = jest.fn();
jest.mock('../modules/session-feedback/feedback-reminders', () => ({
  runFeedbackReminders: (...a) => mockRunFeedbackReminders(...a),
}));
const mockRunAutoCheckout = jest.fn();
jest.mock('../modules/attendance/auto-checkout', () => ({
  runAutoCheckout: (...a) => mockRunAutoCheckout(...a),
}));
const mockRunLedgerSweep = jest.fn();
jest.mock('../modules/pt-os/pt-ledger.service', () => ({
  runLedgerSweep: (...a) => mockRunLedgerSweep(...a),
}));
jest.mock('../db/pool', () => ({ query: jest.fn() }));
jest.mock('../lib/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const mockUpsert = jest.fn();
jest.mock('../jobs/queue', () => ({
  automationSweepQueue: { upsertJobScheduler: (...a) => mockUpsert(...a) },
}));

const worker = require('../workers/automation.worker');

beforeEach(() => {
  jest.clearAllMocks();
  mockRunSweep.mockResolvedValue({ orgs: 1 });
  mockRunRecovery.mockResolvedValue({ orgs: 1, requeued: 2 });
  mockUpsert.mockResolvedValue({});
  mockExpire.mockResolvedValue({ expired: 0, paused: 0, clientIds: [] });
  mockExpireAssignments.mockResolvedValue(0);
  mockRunWorkoutReminders.mockResolvedValue({ scanned: 0, sent: 0, skipped: 0 });
  mockRunReminders.mockResolvedValue({ sent: 0, skipped: 0 });
  mockRunFeedbackReminders.mockResolvedValue({ scanned: 0, sent: 0, skipped: 0 });
  mockRunAutoCheckout.mockResolvedValue({ closed: 0, orgs: 0 });
  mockRunLedgerSweep.mockResolvedValue({ activated: 0, expired: 0, outbox: { orgs: 0, dispatched: 0 } });
  delete process.env.AUTOMATION_SWEEP_CRON;
  delete process.env.AUTOMATION_RECOVERY_CRON;
  delete process.env.PT_TERM_EXPIRY_CRON;
  delete process.env.PT_SESSION_REMINDERS_CRON;
  delete process.env.PT_FEEDBACK_REMINDERS_CRON;
  delete process.env.AUTO_CHECKOUT_CRON;
});

describe('job routing', () => {
  test('the daily job runs the sweep and nothing else', async () => {
    await worker.processSweepJob({ name: 'daily' });
    expect(mockRunSweep).toHaveBeenCalledTimes(1);
    expect(mockRunRecovery).not.toHaveBeenCalled();
  });

  test('the recovery job runs the recovery and nothing else', async () => {
    await worker.processSweepJob({ name: 'recovery' });
    expect(mockRunRecovery).toHaveBeenCalledTimes(1);
    expect(mockRunSweep).not.toHaveBeenCalled();
  });

  test('an unknown job name throws rather than silently succeeding', async () => {
    // A job that returns quietly for a name nobody handles is a scheduler
    // firing into nothing, which looks healthy from every angle.
    await expect(worker.processSweepJob({ name: 'whatever' })).rejects.toThrow(/Unknown automation job/);
  });

  test('the auto-checkout job closes open sessions and nothing else', async () => {
    mockRunAutoCheckout.mockResolvedValue({ closed: 3, orgs: 2 });
    const out = await worker.processSweepJob({ name: 'auto-checkout' });
    expect(mockRunAutoCheckout).toHaveBeenCalledTimes(1);
    expect(mockRunAutoCheckout).toHaveBeenCalledWith();
    expect(out).toEqual({ closed: 3, orgs: 2 });
    expect(mockRunSweep).not.toHaveBeenCalled();
    expect(mockRunRecovery).not.toHaveBeenCalled();
  });
});

describe('cron registration', () => {
  test('every scheduler is registered, each with its own id', async () => {
    await worker.scheduleAutomationSweep();

    const ids = mockUpsert.mock.calls.map(([id]) => id);
    expect(ids).toEqual([
      worker.SWEEP_JOB_ID, worker.RECOVERY_JOB_ID,
      worker.TERM_EXPIRY_JOB_ID, worker.SESSION_REMINDERS_JOB_ID,
      worker.WORKOUT_REMINDERS_JOB_ID,
      worker.FEEDBACK_REMINDERS_JOB_ID, worker.AUTO_CHECKOUT_JOB_ID,
    ]);
    expect(new Set(ids).size).toBe(7);
    // Distinct ids, or the second upsert would overwrite the first and one of
    // the two passes would simply stop existing.
    expect(worker.SWEEP_JOB_ID).not.toBe(worker.RECOVERY_JOB_ID);
  });

  test('the job names match what the processor routes on', async () => {
    // The one way these two halves can drift apart: a scheduler registered
    // under a name processSweepJob does not handle throws on every fire.
    await worker.scheduleAutomationSweep();
    const names = mockUpsert.mock.calls.map(([, , opts]) => opts.name);
    expect(names).toEqual(['daily', 'recovery', 'term-expiry', 'session-reminders', 'workout-reminders', 'feedback-reminders', 'auto-checkout']);
    for (const name of names) {
      await expect(worker.processSweepJob({ name })).resolves.toBeDefined();
    }
  });

  test('recovery runs far more often than the daily sweep', async () => {
    // It repairs an outage. Waiting until tomorrow morning to notice a
    // stranded message would make the repair useless for anything
    // time-sensitive, which is most of what automation sends.
    await worker.scheduleAutomationSweep();
    const [[, sweepRepeat], [, recoveryRepeat]] = mockUpsert.mock.calls;
    expect(sweepRepeat.pattern).toBe(worker.DEFAULT_SWEEP_CRON);
    expect(recoveryRepeat.pattern).toBe(worker.DEFAULT_RECOVERY_CRON);
    expect(worker.DEFAULT_RECOVERY_CRON).toMatch(/^\*\/\d+ \* \* \* \*$/);
  });

  test('both crons are configurable', async () => {
    process.env.AUTOMATION_SWEEP_CRON = '0 4 * * *';
    process.env.AUTOMATION_RECOVERY_CRON = '*/5 * * * *';
    await worker.scheduleAutomationSweep();
    expect(mockUpsert.mock.calls[0][1].pattern).toBe('0 4 * * *');
    expect(mockUpsert.mock.calls[1][1].pattern).toBe('*/5 * * * *');
  });

  test('auto checkout runs every five minutes by default and is configurable', async () => {
    await worker.scheduleAutomationSweep();
    const call = mockUpsert.mock.calls.find(([id]) => id === worker.AUTO_CHECKOUT_JOB_ID);
    expect(call[1].pattern).toBe('*/5 * * * *');

    process.env.AUTO_CHECKOUT_CRON = '*/10 * * * *';
    await worker.scheduleAutomationSweep();
    const tuned = mockUpsert.mock.calls.filter(([id]) => id === worker.AUTO_CHECKOUT_JOB_ID).pop();
    expect(tuned[1].pattern).toBe('*/10 * * * *');
  });

  test('neither pass retries inside itself', async () => {
    // Both are idempotent by construction and both fail for reasons a backoff
    // cannot clear — Postgres unreachable, Redis unreachable. The next
    // interval is the retry, and a missed pass is visible in the logs rather
    // than hidden behind three silent attempts.
    await worker.scheduleAutomationSweep();
    for (const [, , opts] of mockUpsert.mock.calls) {
      expect(opts.opts.attempts).toBe(1);
    }
  });
});

// active → expired. Nothing moved a client whose term had ended; this job is
// the transition (pt-os.service expireEndedTerms), so it has to be both
// registered and routed, or ended clients stay active forever again.
describe('PT term expiry', () => {
  test('the term-expiry job closes ended programmes too', async () => {
    mockExpire.mockResolvedValue({ expired: 2, paused: 1, clientIds: ['a', 'b'] });
    mockExpireAssignments.mockResolvedValue(4);
    const out = await worker.processSweepJob({ name: 'term-expiry' });
    expect(mockExpire).toHaveBeenCalledTimes(1);
    expect(mockExpireAssignments).toHaveBeenCalledTimes(1);
    expect(mockRunLedgerSweep).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ expired: 2, assignmentsEnded: 4 });
    expect(mockRunSweep).not.toHaveBeenCalled();
    expect(mockRunRecovery).not.toHaveBeenCalled();
  });

  test('a ledger sweep failure does not stop term expiry', async () => {
    mockExpire.mockResolvedValue({ expired: 1, paused: 0, clientIds: [] });
    mockRunLedgerSweep.mockRejectedValue(new Error('ledger unavailable'));
    const out = await worker.processSweepJob({ name: 'term-expiry' });
    expect(mockExpire).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ expired: 1, ledgerError: 'ledger unavailable' });
  });

  test('it runs hourly by default, so a missed run is repaired within the hour', async () => {
    await worker.scheduleAutomationSweep();
    const call = mockUpsert.mock.calls.find(([id]) => id === worker.TERM_EXPIRY_JOB_ID);
    expect(call[1].pattern).toBe(worker.DEFAULT_TERM_EXPIRY_CRON);
    expect(worker.DEFAULT_TERM_EXPIRY_CRON).toMatch(/^\d+ \* \* \* \*$/);
    expect(call[2].opts.attempts).toBe(1);
  });

  test('its cron is configurable', async () => {
    process.env.PT_TERM_EXPIRY_CRON = '10 */2 * * *';
    await worker.scheduleAutomationSweep();
    const call = mockUpsert.mock.calls.find(([id]) => id === worker.TERM_EXPIRY_JOB_ID);
    expect(call[1].pattern).toBe('10 */2 * * *');
  });
});
