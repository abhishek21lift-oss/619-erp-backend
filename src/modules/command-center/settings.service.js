'use strict';
// Operator-tunable Command Center settings.
//
// One platform-only row: alert delivery, registration auto-approval and host thresholds.
// The cache exists because the host collector runs on the one-second snapshot
// tick and a settings read on that tick would be one query per second for a
// value that changes maybe monthly. A PUT refreshes this process immediately;
// the TTL covers a second API process or a restart.
//
// The webhook URL is a credential (Slack's incoming-webhook path is the
// secret). It is never logged and never copied into the audit trail — the
// audit records only whether one is configured.

const pool = require('../../db/pool');
const { runAsPlatform } = require('../../lib/tenant-context');
const { logActivity } = require('../../lib/activityLog');

const DEFAULT_HOST_THRESHOLDS = Object.freeze({
  cpu: { warning: 0.9 },
  memory: { warning: 0.85, critical: 0.95 },
  disk: { warning: 0.85, critical: 0.95 },
  load: { warning: 2 },
});

const TTL_MS = 60_000;
let cache = null;
let cachedAt = 0;

const q = (sql, params) => runAsPlatform(() => pool.query(sql, params));

function invalid(message) {
  const err = new Error(message);
  err.status = 400;
  err.code = 'SETTINGS_INVALID';
  return err;
}

/** Merge a partial override over the defaults, ignoring unknown keys. */
function mergeHostThresholds(raw) {
  const out = {
    cpu: { ...DEFAULT_HOST_THRESHOLDS.cpu },
    memory: { ...DEFAULT_HOST_THRESHOLDS.memory },
    disk: { ...DEFAULT_HOST_THRESHOLDS.disk },
    load: { ...DEFAULT_HOST_THRESHOLDS.load },
  };
  if (!raw || typeof raw !== 'object') return out;
  for (const group of Object.keys(out)) {
    const src = raw[group];
    if (!src || typeof src !== 'object') continue;
    for (const key of Object.keys(out[group])) {
      if (typeof src[key] === 'number' && Number.isFinite(src[key])) out[group][key] = src[key];
    }
  }
  return out;
}

function publicSettings(row) {
  return {
    alert_webhook_url: row?.alert_webhook_url ?? null,
    alert_sms_numbers: row?.alert_sms_numbers ?? [],
    alert_whatsapp_numbers: row?.alert_whatsapp_numbers ?? [],
    auto_approve_registrations: row?.auto_approve_registrations === true,
    host_thresholds: mergeHostThresholds(row?.host_thresholds),
    updated_at: row?.updated_at ?? null,
  };
}

async function get({ fresh = false } = {}) {
  if (!fresh && cache && Date.now() - cachedAt < TTL_MS) return cache;
  const { rows } = await q(
    `SELECT alert_webhook_url, alert_sms_numbers, alert_whatsapp_numbers,
            auto_approve_registrations, host_thresholds, updated_at
       FROM platform_command_center_settings WHERE id = TRUE`,
  );
  cache = publicSettings(rows[0]);
  cachedAt = Date.now();
  return cache;
}

/** The host collector's live thresholds, defaults included. */
async function hostThresholds() {
  return (await get()).host_thresholds;
}

/**
 * The same values without touching the database.
 *
 * The host collector runs on the one-second snapshot tick and must not await a
 * query (or fail) there. `prime()` warms this at boot; until it succeeds the
 * defaults are the honest answer, because they are what the collector used
 * before this setting existed.
 */
function cachedHostThresholds() {
  return cache ? cache.host_thresholds : mergeHostThresholds(null);
}
/** Warm the cache once at boot. A failure leaves the defaults in place. */
function prime() {
  void get().catch(() => {});
}

function validWebhook(value) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || value.length > 2048) {
    throw invalid('The webhook must be a single https URL under 2048 characters');
  }
  let url;
  try { url = new URL(value); } catch { throw invalid('The webhook is not a valid URL'); }
  // https only: the alert body names the platform and the failing condition,
  // and a webhook token in a plaintext hop is the whole credential.
  if (url.protocol !== 'https:') throw invalid('The webhook must use https');
  return url.toString();
}

/**
 * An operator-maintained list of E.164 numbers. Deduplicated so the same phone
 * in both channels is one send per channel, and never echoed in an error — the
 * invalid value is personal data, the rule is not.
 */
function validNumbers(value, label) {
  if (!Array.isArray(value)) throw invalid(`${label} must be a list of phone numbers`);
  if (value.length > 10) throw invalid(`${label} accepts at most 10 numbers`);
  const out = [];
  for (const raw of value) {
    if (typeof raw !== 'string') throw invalid(`${label} must contain phone numbers`);
    const number = raw.trim();
    if (!/^\+[1-9]\d{6,14}$/.test(number)) {
      throw invalid(`${label} entries must be E.164 (+country code, digits only)`);
    }
    if (!out.includes(number)) out.push(number);
  }
  return out;
}

function validThresholds(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalid('host_thresholds must be an object');
  }
  const merged = mergeHostThresholds(value);
  const groups = ['cpu', 'memory', 'disk', 'load'];
  for (const group of groups) {
    const src = value[group];
    if (src === undefined) continue;
    if (!src || typeof src !== 'object' || Array.isArray(src)) {
      throw invalid(`${group} must be an object`);
    }
    for (const [key, n] of Object.entries(src)) {
      if (!(key in merged[group])) throw invalid(`Unknown threshold ${group}.${key}`);
      if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) {
        throw invalid(`${group}.${key} must be a positive number`);
      }
      // cpu/memory/disk are fractions of the whole; load is jobs per core.
      if (group !== 'load' && n >= 1) throw invalid(`${group}.${key} must be below 1 (it is a fraction)`);
    }
  }
  for (const group of ['memory', 'disk']) {
    if (merged[group].warning >= merged[group].critical) {
      throw invalid(`${group}.warning must be lower than ${group}.critical`);
    }
  }
  return merged;
}

async function update({ body = {}, req }) {
  const current = await get({ fresh: true });
  const next = {
    alert_webhook_url: current.alert_webhook_url,
    alert_sms_numbers: current.alert_sms_numbers,
    alert_whatsapp_numbers: current.alert_whatsapp_numbers,
    auto_approve_registrations: current.auto_approve_registrations,
    host_thresholds: current.host_thresholds,
  };
  let changed = false;
  if (Object.prototype.hasOwnProperty.call(body, 'alert_webhook_url')) {
    next.alert_webhook_url = validWebhook(body.alert_webhook_url);
    changed = true;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'alert_sms_numbers')) {
    next.alert_sms_numbers = validNumbers(body.alert_sms_numbers, 'alert_sms_numbers');
    changed = true;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'alert_whatsapp_numbers')) {
    next.alert_whatsapp_numbers = validNumbers(body.alert_whatsapp_numbers, 'alert_whatsapp_numbers');
    changed = true;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'auto_approve_registrations')) {
    if (typeof body.auto_approve_registrations !== 'boolean') {
      throw invalid('auto_approve_registrations must be true or false');
    }
    next.auto_approve_registrations = body.auto_approve_registrations;
    changed = true;
  }
  if (Object.prototype.hasOwnProperty.call(body, 'host_thresholds')) {
    next.host_thresholds = validThresholds(body.host_thresholds);
    changed = true;
  }
  if (!changed) throw invalid('Nothing to update');

  const { rows } = await q(
    `INSERT INTO platform_command_center_settings
       (id, alert_webhook_url, alert_sms_numbers, alert_whatsapp_numbers,
        auto_approve_registrations, host_thresholds, updated_by, updated_at)
     VALUES (TRUE, $1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (id) DO UPDATE
       SET alert_webhook_url = EXCLUDED.alert_webhook_url,
           alert_sms_numbers = EXCLUDED.alert_sms_numbers,
           alert_whatsapp_numbers = EXCLUDED.alert_whatsapp_numbers,
           auto_approve_registrations = EXCLUDED.auto_approve_registrations,
           host_thresholds = EXCLUDED.host_thresholds,
           updated_by = EXCLUDED.updated_by,
           updated_at = now()
     RETURNING alert_webhook_url, alert_sms_numbers, alert_whatsapp_numbers,
               auto_approve_registrations, host_thresholds, updated_at`,
    [
      next.alert_webhook_url,
      next.alert_sms_numbers,
      next.alert_whatsapp_numbers,
      next.auto_approve_registrations,
      JSON.stringify(next.host_thresholds),
      req?.user?.id ?? null,
    ],
  );

  cache = publicSettings(rows[0]);
  cachedAt = Date.now();

  // Counts, never the numbers: the audit trail is not a contact book.
  await logActivity(req, 'command_center.settings.update', 'command_center_settings', 'global', {
    alert_webhook_url: cache.alert_webhook_url ? 'configured' : null,
    alert_sms_numbers: cache.alert_sms_numbers.length,
    alert_whatsapp_numbers: cache.alert_whatsapp_numbers.length,
    auto_approve_registrations: cache.auto_approve_registrations,
    host_thresholds: cache.host_thresholds,
  });

  return cache;
}

module.exports = {
  DEFAULT_HOST_THRESHOLDS,
  mergeHostThresholds,
  get,
  hostThresholds,
  cachedHostThresholds,
  prime,
  update,
};
