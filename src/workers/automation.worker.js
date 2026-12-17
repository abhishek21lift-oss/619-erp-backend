// src/workers/automation.worker.js
// The clock behind the six date-driven automation events.
//
// Six of the twelve trigger events a studio can select — expiring and expired
// memberships, birthdays, joining anniversaries, missed attendance and overdue
// lead follow-ups — are not caused by anything a person does in the product.
// Nothing in an HTTP request will ever notice that today is somebody's
// birthday. This worker is what notices.
//
// It owns no logic: the sweep itself is
// src/modules/automation/automation.sweep.js, which decides which studios to
// visit and hands each row to the automation engine. This file is the cron
// registration and the BullMQ plumbing around it, kept separate so the rules
// can be exercised without running the worker.
//
// Standalone:   node src/workers/automation.worker.js   (one pass, then exit)
// In-process:   see src/workers/index.js
//
// ── Why its own queue ───────────────────────────────────────────────────────
//
// Rather than a third job name on one of the existing queues. Those are pinned
// to their own retry and schedule policies, which the jobs they carry need.
// This sweep charges nothing, is idempotent by construction (every message it
// produces carries a date-anchored dedupe key), and wants a different schedule
// and a different retry policy. Sharing a queue would mean one of those facts
// had to be wrong.

const { Worker } = require('bullmq');
const { withJobContext } = require('./jobContext');
const logger = require('../lib/logger');
const redis = require('../lib/redis');
const { runSweep } = require('../modules/automation/automation.sweep');
const { runRecovery } = require('../modules/automation/automation.recovery');
const { expireEndedTerms, expireEndedAssignments } = require('../modules/pt-os/pt-os.service');
const { runSessionReminders } = require('../modules/pt-os/session-reminders');
const { runWorkoutReminders } = require('../modules/pt-os/workout-reminders');
const { runFeedbackReminders } = require('../modules/session-feedback/feedback-reminders');
const { runAutoCheckout } = require('../modules/attendance/auto-checkout');
const { runLedgerSweep } = require('../modules/pt-os/pt-ledger.service');
const pool = require('../db/pool');

const SWEEP_JOB_ID = 'automation-daily-sweep';
const RECOVERY_JOB_ID = 'automation-orphan-recovery';
const TERM_EXPIRY_JOB_ID = 'pt-term-expiry';
const SESSION_REMINDERS_JOB_ID = 'pt-session-reminders';
const WORKOUT_REMINDERS_JOB_ID = 'pt-workout-reminders';
const FEEDBACK_REMINDERS_JOB_ID = 'pt-feedback-reminders';
const AUTO_CHECKOUT_JOB_ID = 'attendance-auto-checkout';

/**
 * How often open check-ins are closed.
 *
 * Five minutes, not hourly: the timestamp written is `check_in + the studio's
 * minutes`, which does not depend on when the sweep runs, so a slow schedule
 * would only delay how long the dashboard shows a client "still inside". The
 * pass is one indexed UPDATE and normally touches nothing.
 */
const DEFAULT_AUTO_CHECKOUT_CRON = '*/5 * * * *';

/**
 * When the sweep runs.
 *
 * 03:30 UTC = 09:00 IST, which is where this product's studios are. The
 * default matters more than it looks: these jobs produce messages to real
 * people's phones, and a default of midnight UTC would send birthday wishes at
 * half past five in the morning. A studio that wants a different hour sets
 * AUTOMATION_SWEEP_CRON; the per-rule delay_minutes still applies on top.
 */
const DEFAULT_SWEEP_CRON = '30 3 * * *';

/**
 * How often to look for queued rows whose BullMQ job never made it.
 *
 * Every fifteen minutes, not daily. This is a repair for an outage — a Redis
 * blip, a process killed mid-enqueue — and the row it repairs is a message a
 * studio believes it has sent. Waiting until tomorrow morning to notice would
 * make the repair useless for anything time-sensitive, which is most of what
 * automation sends. It is cheap: with nothing stranded it is one indexed query
 * per studio that has automation on.
 */
const DEFAULT_RECOVERY_CRON = '*/15 * * * *';

/**
 * How often PT terms that have ended are moved to 'expired'.
 *
 * Hourly rather than once at midnight. The pass is one idempotent UPDATE, so
 * running it again costs nothing, and hourly means a missed run (a deploy, a
 * Redis blip) is repaired within the hour instead of a day later. A term ends
 * on the studio's day boundary, so the first run after midnight IST expires it.
 */
const DEFAULT_TERM_EXPIRY_CRON = '5 * * * *';

/**
 * How often session reminders are checked.
 *
 * Every 15 minutes. The job itself looks 30 minutes ahead — two periods — so a
 * run that starts late or fails cannot leave a gap: the next run still covers
 * the target hour, and the notification dedupe absorbs the overlap.
 */
const DEFAULT_SESSION_REMINDERS_CRON = '*/15 * * * *';

/**
 * When the "workout today" nudge runs.
 *
 * 01:30 UTC = 07:00 IST, before the working day. One pass a day is enough
 * because the notification's ref_id is the date; a late run still lands the
 * same morning.
 */
const DEFAULT_WORKOUT_REMINDERS_CRON = '30 1 * * *';

/**
 * When the pending-feedback nudge runs.
 *
 * Once a day, after the automation sweep, so a client is never woken by it.
 * The sweep itself is idempotent per request; the daily schedule is about
 * being polite, not about correctness.
 */
const DEFAULT_FEEDBACK_REMINDERS_CRON = '45 3 * * *';

async function processSweepJob(job) {
  if (job.name === 'daily') return runSweep();
  if (job.name === 'recovery') return runRecovery();
  if (job.name === 'term-expiry') {
    const out = await expireEndedTerms();
    // A programme can end before the client's PT term does. Same daily pass:
    // both are "this stopped being live", and one scheduler is enough.
    const assignmentsEnded = await expireEndedAssignments();
    // Ledger terms activate/expire and the durable automation outbox drains
    // on the same hourly pass. A ledger failure must not stop the legacy
    // expiry above, so it is logged and reported alongside it.
    let ledger = null;
    let ledgerError = null;
    try {
      ledger = await runLedgerSweep(pool);
      logger.info(
        { activated: ledger?.activated, expired: ledger?.expired, outbox: ledger?.outbox },
        'pt ledger sweep completed'
      );
    } catch (err) {
      ledgerError = String(err.message || err).slice(0, 200);
      logger.error({ err: ledgerError }, 'pt ledger sweep failed');
    }
    logger.info(
      { expired: out.expired, paused: out.paused, assignmentsEnded },
      'pt term expiry completed'
    );
    return { ...out, assignmentsEnded, ledger, ...(ledgerError ? { ledgerError } : {}) };
  }
  if (job.name === 'session-reminders') {
    const out = await runSessionReminders();
    logger.info({ sent: out.sent, skipped: out.skipped }, 'pt session reminders completed');
    return out;
  }
  if (job.name === 'workout-reminders') {
    const out = await runWorkoutReminders();
    logger.info({ scanned: out.scanned, sent: out.sent, skipped: out.skipped }, 'workout reminders completed');
    return out;
  }
  if (job.name === 'feedback-reminders') {
    const out = await runFeedbackReminders();
    logger.info({ scanned: out.scanned, sent: out.sent, skipped: out.skipped }, 'feedback reminders completed');
    return out;
  }
  if (job.name === 'auto-checkout') {
    const out = await runAutoCheckout();
    logger.info({ closed: out.closed, orgs: out.orgs }, 'auto checkout completed');
    return out;
  }
  throw new Error(`Unknown automation job: ${job.name}`);
}

function createAutomationWorker() {
  const worker = new Worker('automation-sweep', withJobContext('automation-sweep', processSweepJob), {
    connection: redis.getWorkerConnection(),
    prefix: process.env.BULL_PREFIX || 'bull',
    // One at a time. A second concurrent pass would race the first on the same
    // rows; the dedupe index would refuse the duplicate messages, so nothing
    // would be sent twice — but it would be doing the whole scan twice to
    // discover that.
    concurrency: 1,
  });

  worker.on('completed', (job, result) =>
    logger.info({ jobId: job.id, orgs: result?.orgs, skipped: result?.skipped }, 'automation sweep completed'));
  worker.on('failed', (job, err) =>
    logger.error({ jobId: job?.id, err: err.message }, 'automation sweep failed'));
  worker.on('error', (err) => logger.error({ err: err.message }, 'automation sweep worker error'));

  return worker;
}

/**
 * Register the sweep's job scheduler (bullmq v6 Job Scheduler API).
 *
 * Idempotent — upserting the same schedulerId updates it rather than adding a
 * second — so every replica may call this on every boot, and BullMQ guarantees
 * a scheduled job fires on exactly one of them. Two replicas sweeping the same
 * studio would not send anything twice (the dedupe key is what makes that
 * true), but it would do the work twice.
 *
 * Bounded by a timeout for the same reason scheduleRenewalCron is: with Redis
 * unreachable the upsert would sit in ioredis's offline queue indefinitely and
 * take boot with it. It throws instead, the caller logs, and a later boot
 * registers the schedule.
 */
async function scheduleAutomationSweep() {
  const cron = process.env.AUTOMATION_SWEEP_CRON || DEFAULT_SWEEP_CRON;
  const recoveryCron = process.env.AUTOMATION_RECOVERY_CRON || DEFAULT_RECOVERY_CRON;
  const { automationSweepQueue } = require('../jobs/queue');

  const withTimeout = (p, ms) =>
    Promise.race([
      p,
      new Promise((_, reject) => {
        const t = setTimeout(() => reject(new Error('automation sweep schedule timeout')), ms);
        if (typeof t.unref === 'function') t.unref();
      }),
    ]);

  await withTimeout(automationSweepQueue.upsertJobScheduler(
    SWEEP_JOB_ID,
    { pattern: cron },
    {
      name: 'daily',
      data: {},
      opts: {
        // attempts: 1, for a reason worth stating: a retry is harmless here
        // (every write is idempotent) and also nearly useless, because the
        // failures this can have — Postgres unreachable, Redis unreachable —
        // are not the kind that clear inside a backoff.
        // The next day's pass is the retry, and missing a day is visible in
        // the logs rather than hidden behind three silent attempts.
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: true,
      },
    }
  ), 5000);

  await withTimeout(automationSweepQueue.upsertJobScheduler(
    RECOVERY_JOB_ID,
    { pattern: recoveryCron },
    {
      name: 'recovery',
      data: {},
      opts: {
        // attempts: 1 for the same reason the sweep uses it — this pass is
        // idempotent by construction (a job that exists is not re-added, and a
        // row that has left 'queued' is not a candidate), so the next interval
        // is a better retry than an immediate one.
        attempts: 1,
        removeOnComplete: true,
        removeOnFail: true,
      },
    }
  ), 5000);

  const termExpiryCron = process.env.PT_TERM_EXPIRY_CRON || DEFAULT_TERM_EXPIRY_CRON;
  await withTimeout(automationSweepQueue.upsertJobScheduler(
    TERM_EXPIRY_JOB_ID,
    { pattern: termExpiryCron },
    {
      name: 'term-expiry',
      data: {},
      // Idempotent, so the next hour is the retry.
      opts: { attempts: 1, removeOnComplete: true, removeOnFail: true },
    }
  ), 5000);

  const remindersCron = process.env.PT_SESSION_REMINDERS_CRON || DEFAULT_SESSION_REMINDERS_CRON;
  await withTimeout(automationSweepQueue.upsertJobScheduler(
    SESSION_REMINDERS_JOB_ID,
    { pattern: remindersCron },
    {
      name: 'session-reminders',
      data: {},
      // Idempotent per notification row and per event key, so the next quarter
      // hour is the retry.
      opts: { attempts: 1, removeOnComplete: true, removeOnFail: true },
    }
  ), 5000);

  const workoutRemindersCron = process.env.PT_WORKOUT_REMINDERS_CRON || DEFAULT_WORKOUT_REMINDERS_CRON;
  await withTimeout(automationSweepQueue.upsertJobScheduler(
    WORKOUT_REMINDERS_JOB_ID,
    { pattern: workoutRemindersCron },
    {
      name: 'workout-reminders',
      data: {},
      // One notification per member per date, so tomorrow is the retry.
      opts: { attempts: 1, removeOnComplete: true, removeOnFail: true },
    }
  ), 5000);

  const feedbackCron = process.env.PT_FEEDBACK_REMINDERS_CRON || DEFAULT_FEEDBACK_REMINDERS_CRON;
  await withTimeout(automationSweepQueue.upsertJobScheduler(
    FEEDBACK_REMINDERS_JOB_ID,
    { pattern: feedbackCron },
    {
      name: 'feedback-reminders',
      data: {},
      // One reminder per request is the notification's ref_id check, so the
      // next morning is the retry.
      opts: { attempts: 1, removeOnComplete: true, removeOnFail: true },
    }
  ), 5000);

  const autoCheckoutCron = process.env.AUTO_CHECKOUT_CRON || DEFAULT_AUTO_CHECKOUT_CRON;
  await withTimeout(automationSweepQueue.upsertJobScheduler(
    AUTO_CHECKOUT_JOB_ID,
    { pattern: autoCheckoutCron },
    {
      name: 'auto-checkout',
      data: {},
      // Idempotent: a closed row is no longer a candidate, so the next tick is
      // a better retry than an immediate one.
      opts: { attempts: 1, removeOnComplete: true, removeOnFail: true },
    }
  ), 5000);

  logger.info({ cron, recoveryCron, termExpiryCron, remindersCron, workoutRemindersCron, feedbackCron, autoCheckoutCron }, 'automation sweep cron scheduled');
  return {
    sweep: { jobSchedulerId: SWEEP_JOB_ID },
    recovery: { jobSchedulerId: RECOVERY_JOB_ID },
    termExpiry: { jobSchedulerId: TERM_EXPIRY_JOB_ID },
    sessionReminders: { jobSchedulerId: SESSION_REMINDERS_JOB_ID },
    workoutReminders: { jobSchedulerId: WORKOUT_REMINDERS_JOB_ID },
    feedbackReminders: { jobSchedulerId: FEEDBACK_REMINDERS_JOB_ID },
    autoCheckout: { jobSchedulerId: AUTO_CHECKOUT_JOB_ID },
    jobSchedulerId: SWEEP_JOB_ID,
  };
}

if (require.main === module) {
  // One pass of both, then exit — the shape an operator wants when re-driving
  // by hand. Recovery runs after the sweep so anything the sweep queues and
  // fails to enqueue in this same run is picked up before the process ends.
  runSweep()
    .then(async (summary) => ({ summary, recovery: await runRecovery() }))
    .then((summary) => {
      logger.info({ summary }, 'automation sweep run finished');
      process.exit(0);
    })
    .catch((err) => {
      logger.error({ err: err.message }, 'automation sweep run failed');
      process.exit(1);
    });
}

module.exports = {
  createAutomationWorker,
  scheduleAutomationSweep,
  processSweepJob,
  SWEEP_JOB_ID,
  RECOVERY_JOB_ID,
  TERM_EXPIRY_JOB_ID,
  SESSION_REMINDERS_JOB_ID,
  WORKOUT_REMINDERS_JOB_ID,
  FEEDBACK_REMINDERS_JOB_ID,
  AUTO_CHECKOUT_JOB_ID,
  DEFAULT_SWEEP_CRON,
  DEFAULT_RECOVERY_CRON,
  DEFAULT_TERM_EXPIRY_CRON,
  DEFAULT_SESSION_REMINDERS_CRON,
  DEFAULT_WORKOUT_REMINDERS_CRON,
  DEFAULT_FEEDBACK_REMINDERS_CRON,
  DEFAULT_AUTO_CHECKOUT_CRON,
};
