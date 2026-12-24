'use strict';
// DSAR export, erasure, and legal hold — platform plane only.
//
// An operator records a request, then acts on it. The export is assembled on
// demand and returned as a download; only a manifest is stored, so member data
// is not duplicated at rest. Erasure anonymises the member profile, revokes the
// login through the existing soft-delete + token_version pattern, removes AI
// conversations, and retains financial rows for their legal retention period.
//
// Every query carries organization_id, and a client id only narrows within the
// studio. The platform context is opened by the super-admin mount.

const pool = require('../../../db/pool');
const logger = require('../../../lib/logger');
const fileStorage = require('../../../lib/fileStorage');
const { HttpError } = require('../../../middleware/errorHandler');

const RETENTION_TABLES = ['membership_payments', 'invoices'];
// Legal records stay, but the person in them does not: identity snapshots and
// signatures are scrubbed while the acknowledgement/timestamps remain.
const SCRUBBED_RECORD_TABLES = ['pt_informed_consents', 'pt_parq_forms'];

function fail(status, code, message, details) {
  return new HttpError(status, code, message, details);
}

async function audit(actor, action, entityType, entityId, data) {
  try {
    await pool.query(
      `INSERT INTO activity_log
         (user_id, user_name, action, entity_type, entity_id, new_data)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [actor?.id ?? null, actor?.name ?? null, action, entityType, entityId, data ?? {}],
    );
  } catch (err) {
    logger.warn({ err: err.message, action }, 'privacy audit write failed');
  }
}

// ── Requests ────────────────────────────────────────────────────────────────

async function createRequest({ organization_id, pt_client_id = null, type, reason, actor }) {
  if (!['export', 'erasure'].includes(type)) throw fail(400, 'VALIDATION', 'type must be export or erasure');
  if (!reason || !String(reason).trim()) throw fail(400, 'VALIDATION', 'reason is required');

  const { rowCount: orgFound } = await pool.query('SELECT 1 FROM organizations WHERE id = $1', [organization_id]);
  if (!orgFound) throw fail(404, 'NOT_FOUND', 'Unknown studio');

  if (pt_client_id) {
    const { rowCount } = await pool.query(
      'SELECT 1 FROM pt_clients WHERE id = $1 AND organization_id = $2',
      [pt_client_id, organization_id],
    );
    if (!rowCount) throw fail(404, 'NOT_FOUND', 'Unknown member in this studio');
  }
  if (type === 'erasure' && !pt_client_id) {
    // A studio-wide erasure is not a member DSAR and is too destructive to
    // offer behind one click. A studio that closes is handled by the studio
    // lifecycle, not by this screen.
    throw fail(400, 'VALIDATION', 'Erasure requires a specific member');
  }

  const { rows } = await pool.query(
    `INSERT INTO data_requests
       (organization_id, pt_client_id, type, reason, requested_by, requested_by_name)
     VALUES ($1,$2,$3,$4,$5,$6)
     RETURNING *`,
    [organization_id, pt_client_id, type, String(reason).trim(), actor?.id ?? null, actor?.name ?? null],
  );
  await audit(actor, 'privacy.request_created', 'data_request', rows[0].id, {
    organization_id, pt_client_id, type,
  });
  return rows[0];
}

async function listRequests({ organization_id = null, status = null, limit = 100 } = {}) {
  const capped = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const { rows } = await pool.query(
    `SELECT * FROM data_requests
      WHERE ($1::uuid IS NULL OR organization_id = $1)
        AND ($2::text IS NULL OR status = $2)
      ORDER BY requested_at DESC
      LIMIT $3`,
    [organization_id, status, capped],
  );
  return rows;
}

async function rejectRequest(id, { reason, actor }) {
  if (!reason || !String(reason).trim()) throw fail(400, 'VALIDATION', 'reason is required');
  const { rows } = await pool.query(
    `UPDATE data_requests
        SET status = 'rejected', error = $4, decided_by = $2, decided_by_name = $3,
            decided_at = now()
      WHERE id = $1 AND status = 'pending'
      RETURNING *`,
    [id, actor?.id ?? null, actor?.name ?? null, String(reason).trim()],
  );
  if (!rows[0]) {
    const { rows: existing } = await pool.query('SELECT * FROM data_requests WHERE id = $1', [id]);
    if (!existing[0]) throw fail(404, 'NOT_FOUND', 'Unknown request');
    throw fail(409, 'ALREADY_DECIDED', `Request is already ${existing[0].status}`);
  }
  await audit(actor, 'privacy.request_rejected', 'data_request', id, { reason });
  return rows[0];
}

async function loadRequest(id) {
  const { rows } = await pool.query('SELECT * FROM data_requests WHERE id = $1', [id]);
  if (!rows[0]) throw fail(404, 'NOT_FOUND', 'Unknown request');
  return rows[0];
}

// ── Export ──────────────────────────────────────────────────────────────────

const EXPORT_SOURCES = [
  ['membership_payments',
    `SELECT * FROM membership_payments WHERE organization_id = $1 AND ($2::text IS NULL OR client_id = $2)`],
  ['invoices',
    `SELECT * FROM invoices WHERE organization_id = $1 AND ($2::text IS NULL OR client_id = $2)`],
  ['pt_sessions',
    `SELECT * FROM pt_sessions WHERE organization_id = $1 AND ($2::text IS NULL OR client_id = $2)`],
  ['attendance_logs',
    // Legacy check-ins may carry a NULL organization_id; a named member's
    // ref_id is the tenant boundary the studio itself uses for attendance.
    `SELECT * FROM attendance_logs
       WHERE ref_type = 'client'
         AND (($2::text IS NOT NULL AND ref_id = $2)
              OR ($2::text IS NULL AND organization_id = $1))`],
  // This table predates organization_id; the join is the tenant filter.
  ['pt_os_measurements',
    `SELECT m.* FROM pt_os_measurements m
       JOIN pt_clients c ON c.id = m.client_id
      WHERE c.organization_id = $1 AND ($2::text IS NULL OR m.client_id = $2)`],
  ['pt_mobility_performance_assessments',
    `SELECT * FROM pt_mobility_performance_assessments WHERE organization_id = $1
       AND ($2::text IS NULL OR client_id = $2)`],
  ['pt_posture_assessments',
    `SELECT * FROM pt_posture_assessments WHERE organization_id = $1
       AND ($2::text IS NULL OR client_id = $2)`],
  ['workout_sessions',
    `SELECT * FROM workout_sessions WHERE organization_id = $1 AND client_id IS NOT NULL
       AND ($2::text IS NULL OR client_id = $2)`],
  // Owned assessment records: a DSAR must include the canonical rows, not
  // only the legacy tables the studio once wrote.
  ['pt_assessments',
    `SELECT * FROM pt_assessments WHERE organization_id = $1 AND ($2::text IS NULL OR client_id = $2)`],
  ['pt_goals',
    `SELECT * FROM pt_goals WHERE organization_id = $1 AND ($2::text IS NULL OR client_id = $2)`],
  ['pt_client_interviews',
    `SELECT * FROM pt_client_interviews WHERE organization_id = $1 AND ($2::text IS NULL OR client_id = $2)`],
  ['pt_lifestyle_assessments',
    `SELECT * FROM pt_lifestyle_assessments WHERE organization_id = $1 AND ($2::text IS NULL OR client_id = $2)`],
  ['pt_nutrition_assessments',
    `SELECT * FROM pt_nutrition_assessments WHERE organization_id = $1 AND ($2::text IS NULL OR client_id = $2)`],
  ['pt_informed_consents',
    `SELECT * FROM pt_informed_consents WHERE organization_id = $1 AND ($2::text IS NULL OR client_id = $2)`],
  ['pt_parq_forms',
    `SELECT * FROM pt_parq_forms WHERE organization_id = $1 AND ($2::text IS NULL OR client_id = $2)`],
  ['pt_consent_records',
    `SELECT * FROM pt_consent_records WHERE organization_id = $1 AND ($2::text IS NULL OR client_id = $2)`],
  ['pt_parq_documents',
    `SELECT * FROM pt_parq_documents WHERE organization_id = $1 AND ($2::text IS NULL OR client_id = $2)`],
  ['pt_medical_clearances',
    `SELECT * FROM pt_medical_clearances WHERE organization_id = $1 AND ($2::text IS NULL OR client_id = $2)`],
  ['pt_family_medical_history',
    `SELECT f.* FROM pt_family_medical_history f
       JOIN pt_parq_forms p ON p.id = f.parq_form_id
      WHERE p.organization_id = $1 AND ($2::text IS NULL OR p.client_id = $2)`],
  // Metadata only: the bytes are not bundled, the manifest states the URLs.
  ['progress_photos',
    `SELECT id, client_id, photo_url, photo_type, taken_at, notes, created_at
       FROM progress_photos WHERE organization_id = $1 AND ($2::text IS NULL OR client_id = $2)`],
];

async function buildExport(id, { actor } = {}) {
  const request = await loadRequest(id);
  if (request.type !== 'export') throw fail(400, 'WRONG_TYPE', 'This request is not an export');
  if (request.status !== 'pending') throw fail(409, 'ALREADY_DECIDED', `Request is already ${request.status}`);

  const org = request.organization_id;
  const client = request.pt_client_id;

  const payload = {
    generated_at: new Date().toISOString(),
    organization_id: org,
    pt_client_id: client,
    note: 'Uploaded file bytes are not bundled. Photo and consent URLs are listed in the manifest; '
      + 'download them from the studio before erasure.',
    retained_for_legal_retention: RETENTION_TABLES,
  };

  const { rows: members } = await pool.query(
    `SELECT * FROM pt_clients WHERE organization_id = $1 AND ($2::text IS NULL OR id = $2)`,
    [org, client],
  );
  if (client) {
    payload.member = members[0] ?? null;
    if (!payload.member) throw fail(404, 'NOT_FOUND', 'Unknown member in this studio');
  } else {
    // A studio-wide export has no single member; name the collection so a
    // consumer can tell the two shapes apart without guessing.
    payload.members = members;
  }

  for (const [key, sql] of EXPORT_SOURCES) {
    const { rows } = await pool.query(sql, [org, client]);
    payload[key] = rows;
  }

  // Session exercises and sets are reached through this member's sessions.
  const sessionIds = payload.workout_sessions.map((s) => s.id);
  if (sessionIds.length) {
    const { rows: exercises } = await pool.query(
      'SELECT * FROM workout_session_exercises WHERE session_id = ANY($1::text[])', [sessionIds],
    );
    const { rows: sets } = await pool.query(
      'SELECT * FROM workout_sets WHERE session_exercise_id = ANY($1::text[])',
      [exercises.map((e) => e.id)],
    );
    payload.workout_session_exercises = exercises;
    payload.workout_sets = sets;
  } else {
    payload.workout_session_exercises = [];
    payload.workout_sets = [];
  }

  // AI chats belong to the member's login account, not the PT client row.
  const { rows: users } = await pool.query(
    `SELECT id FROM users
      WHERE organization_id = $1 AND pt_client_id IS NOT NULL
        AND ($2::text IS NULL OR pt_client_id = $2)`,
    [org, client],
  );
  const userIds = users.map((u) => u.id);
  if (userIds.length) {
    const { rows: conversations } = await pool.query(
      'SELECT * FROM ai_conversations WHERE user_id = ANY($1::text[])', [userIds],
    );
    payload.ai_conversations = conversations;
    payload.ai_messages = conversations.length
      ? (await pool.query(
        'SELECT * FROM ai_messages WHERE conversation_id = ANY($1::text[])',
        [conversations.map((c) => c.id)],
      )).rows
      : [];
  } else {
    payload.ai_conversations = [];
    payload.ai_messages = [];
  }

  const counts = Object.fromEntries(
    Object.entries(payload)
      .filter(([, v]) => Array.isArray(v))
      .map(([k, v]) => [k, v.length]),
  );
  const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  const manifest = {
    generated_at: payload.generated_at,
    counts,
    bytes,
    file_bytes_bundled: false,
    retained_for_legal_retention: RETENTION_TABLES,
  };

  const { rows: [updated] } = await pool.query(
    `UPDATE data_requests
        SET status = 'completed', completed_at = now(), result = $2
      WHERE id = $1
      RETURNING *`,
    [id, JSON.stringify(manifest)],
  );

  await audit(actor, 'privacy.export_generated', 'data_request', id, manifest);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `dsar-${org}-${client ?? 'studio'}-${stamp}.json`;
  return { request: updated, filename, payload };
}

// ── Legal hold ──────────────────────────────────────────────────────────────

async function listHolds({ organization_id = null, active = false, limit = 100 } = {}) {
  const capped = Math.min(Math.max(Number(limit) || 100, 1), 500);
  const { rows } = await pool.query(
    `SELECT * FROM legal_holds
      WHERE ($1::uuid IS NULL OR organization_id = $1)
        AND ($2::boolean = false OR released_at IS NULL)
      ORDER BY placed_at DESC
      LIMIT $3`,
    [organization_id, Boolean(active), capped],
  );
  return rows;
}

async function placeHold({ organization_id, pt_client_id = null, reason, actor }) {
  if (!reason || !String(reason).trim()) throw fail(400, 'VALIDATION', 'reason is required');
  const { rowCount: orgFound } = await pool.query('SELECT 1 FROM organizations WHERE id = $1', [organization_id]);
  if (!orgFound) throw fail(404, 'NOT_FOUND', 'Unknown studio');
  if (pt_client_id) {
    const { rowCount } = await pool.query(
      'SELECT 1 FROM pt_clients WHERE id = $1 AND organization_id = $2',
      [pt_client_id, organization_id],
    );
    if (!rowCount) throw fail(404, 'NOT_FOUND', 'Unknown member in this studio');
  }

  try {
    const { rows } = await pool.query(
      `INSERT INTO legal_holds
         (organization_id, pt_client_id, reason, placed_by, placed_by_name)
       VALUES ($1,$2,$3,$4,$5)
       RETURNING *`,
      [organization_id, pt_client_id, String(reason).trim(), actor?.id ?? null, actor?.name ?? null],
    );
    await audit(actor, 'privacy.legal_hold_placed', 'legal_hold', rows[0].id, {
      organization_id, pt_client_id,
    });
    return rows[0];
  } catch (err) {
    if (err.code === '23505') throw fail(409, 'HOLD_EXISTS', 'An active hold already covers this scope');
    throw err;
  }
}

async function releaseHold(id, { reason, actor }) {
  if (!reason || !String(reason).trim()) throw fail(400, 'VALIDATION', 'reason is required');
  const { rows: existing } = await pool.query('SELECT * FROM legal_holds WHERE id = $1', [id]);
  if (!existing[0]) throw fail(404, 'NOT_FOUND', 'Unknown hold');
  if (existing[0].released_at) throw fail(409, 'ALREADY_RELEASED', 'Hold is already released');

  const { rows } = await pool.query(
    `UPDATE legal_holds
        SET released_by = $2, released_by_name = $3, released_at = now()
      WHERE id = $1 AND released_at IS NULL
      RETURNING *`,
    [id, actor?.id ?? null, actor?.name ?? null],
  );
  if (!rows[0]) throw fail(409, 'ALREADY_RELEASED', 'Hold was released by another operator');
  await audit(actor, 'privacy.legal_hold_released', 'legal_hold', id, { reason });
  return rows[0];
}

async function activeHoldsFor({ organization_id, pt_client_id }, client = pool) {
  const { rows } = await client.query(
    `SELECT id, pt_client_id, reason, placed_by_name, placed_at
       FROM legal_holds
      WHERE organization_id = $1 AND released_at IS NULL
        AND (pt_client_id IS NULL OR pt_client_id = $2)`,
    [organization_id, pt_client_id],
  );
  return rows;
}

// ── Erasure ─────────────────────────────────────────────────────────────────

function uploadKey(url) {
  return typeof url === 'string' && url.startsWith('/uploads/') ? url.slice('/uploads/'.length) : null;
}

async function erase(id, { actor, reason }) {
  if (!reason || !String(reason).trim()) throw fail(400, 'VALIDATION', 'reason is required');

  const client = await pool.connect();
  let pendingFiles = [];
  let request;
  let revokedUsers = 0;
  let aiDeleted = 0;
  try {
    await client.query('BEGIN');

    const { rows: requests } = await client.query(
      'SELECT * FROM data_requests WHERE id = $1 FOR UPDATE', [id],
    );
    request = requests[0];
    if (!request) throw fail(404, 'NOT_FOUND', 'Unknown request');
    if (request.type !== 'erasure') throw fail(400, 'WRONG_TYPE', 'This request is not an erasure');
    if (request.status !== 'pending') throw fail(409, 'ALREADY_COMPLETED', `Request is already ${request.status}`);
    if (!request.pt_client_id) throw fail(400, 'VALIDATION', 'Erasure requires a specific member');

    const holds = await activeHoldsFor(
      { organization_id: request.organization_id, pt_client_id: request.pt_client_id }, client,
    );
    if (holds.length) {
      throw fail(409, 'LEGAL_HOLD', 'An active legal hold blocks this erasure', {
        holds: holds.map((h) => ({ id: h.id, scope: h.pt_client_id ? 'member' : 'studio', reason: h.reason })),
      });
    }

    const { rows: clients } = await client.query(
      'SELECT id, user_id FROM pt_clients WHERE id = $1 AND organization_id = $2 FOR UPDATE',
      [request.pt_client_id, request.organization_id],
    );
    if (!clients[0]) throw fail(404, 'NOT_FOUND', 'Member no longer exists in this studio');
    const clientId = clients[0].id;
    const org = request.organization_id;

    await client.query(
      `UPDATE pt_clients
          SET name = '[erased]', email = NULL, mobile = NULL, dob = NULL, address = NULL,
              whatsapp = NULL, emergency_contact = NULL, emergency_phone = NULL,
              emergency_contact_relationship = NULL, photo_url = NULL, biometric_code = NULL,
              face_descriptor = NULL, face_enrolled = FALSE, health_conditions = NULL,
              injuries = NULL, notes = NULL, deleted_at = now(), updated_at = now()
        WHERE id = $1 AND organization_id = $2`,
      [clientId, org],
    );

    const { rows: users } = await client.query(
      'SELECT id FROM users WHERE pt_client_id = $1 AND organization_id = $2',
      [clientId, org],
    );
    for (const u of users) {
      // The address is a tombstone, not a delivery target: users.email is
      // NOT NULL UNIQUE and the row survives for audit/FK integrity.
      await client.query(
        `UPDATE users
            SET name = '[erased]', email = $2, is_active = false, deleted_at = now(),
                token_version = token_version + 1, password_reset_token = NULL,
                password_reset_expires = NULL, google_sub = NULL, updated_at = now()
          WHERE id = $1`,
        [u.id, `erased+${u.id}@removed.invalid`],
      );
    }

    const userIds = users.map((u) => u.id);
    revokedUsers = userIds.length;
    if (userIds.length) {
      const { rowCount } = await client.query(
        'DELETE FROM ai_conversations WHERE user_id = ANY($1::text[])', [userIds],
      );
      aiDeleted = rowCount;
    }

    const fileKeys = [];
    const { rows: photos } = await client.query(
      'SELECT photo_url FROM progress_photos WHERE client_id = $1 AND organization_id = $2',
      [clientId, org],
    );
    for (const p of photos) {
      const key = uploadKey(p.photo_url);
      if (key) fileKeys.push({ key, source: 'progress_photos' });
    }
    await client.query(
      'DELETE FROM progress_photos WHERE client_id = $1 AND organization_id = $2',
      [clientId, org],
    );

    // Legal records stay as evidence, but the person named in them is erased:
    // identity snapshots, signatures, device/IP data and file pointers go;
    // acknowledgements, dates and status remain.
    const { rows: consents } = await client.query(
      `SELECT pdf_url, medical_clearance_file_url FROM pt_informed_consents
        WHERE client_id = $1 AND organization_id = $2`,
      [clientId, org],
    );
    for (const row of consents) {
      for (const url of [row.pdf_url, row.medical_clearance_file_url]) {
        const key = uploadKey(url);
        if (key) fileKeys.push({ key, source: 'pt_informed_consents' });
      }
    }
    await client.query(
      `UPDATE pt_informed_consents
          SET full_name = '[erased]', gender = NULL, dob = NULL, mobile = NULL,
              email = NULL, emergency_contact = NULL, emergency_phone = NULL,
              address = NULL, occupation = NULL, physician_name = NULL,
              hospital = NULL, medical_condition = NULL,
              client_signature = NULL, trainer_signature = NULL,
              witness_signature = NULL, witness_name = NULL,
              ip_address = NULL, device = NULL, browser = NULL,
              medical_clearance_file_url = NULL, pdf_url = NULL, updated_at = now()
        WHERE client_id = $1 AND organization_id = $2`,
      [clientId, org],
    );

    const { rows: parqs } = await client.query(
      'SELECT id FROM pt_parq_forms WHERE client_id = $1 AND organization_id = $2',
      [clientId, org],
    );
    if (parqs.length) {
      // The PAR-Q answers are health data; the retained row records that a
      // screening happened, not what it said.
      await client.query(
        `UPDATE pt_parq_forms
            SET full_name = '[erased]', gender = NULL, dob = NULL, mobile = NULL,
                email = NULL, emergency_contact = NULL, emergency_phone = NULL,
                trainer_name = NULL, current_health = NULL, past_history = NULL,
                parq_answers = NULL, trainer_notes = NULL, updated_at = now()
          WHERE client_id = $1 AND organization_id = $2`,
        [clientId, org],
      );
      const { rows: docs } = await client.query(
        'SELECT file_url FROM pt_parq_documents WHERE client_id = $1 AND organization_id = $2',
        [clientId, org],
      );
      for (const d of docs) {
        const key = uploadKey(d.file_url);
        if (key) fileKeys.push({ key, source: 'pt_parq_documents' });
      }
      await client.query(
        'DELETE FROM pt_parq_documents WHERE client_id = $1 AND organization_id = $2',
        [clientId, org],
      );
      await client.query(
        'DELETE FROM pt_family_medical_history WHERE parq_form_id = ANY($1::text[])',
        [parqs.map((p) => p.id)],
      );
      const { rows: clearances } = await client.query(
        'SELECT certificate_url FROM pt_medical_clearances WHERE client_id = $1 AND organization_id = $2',
        [clientId, org],
      );
      for (const c of clearances) {
        const key = uploadKey(c.certificate_url);
        if (key) fileKeys.push({ key, source: 'pt_medical_clearances' });
      }
      await client.query(
        'DELETE FROM pt_medical_clearances WHERE client_id = $1 AND organization_id = $2',
        [clientId, org],
      );
    }

    const { rows: consentPdfs } = await client.query(
      'SELECT pdf_url FROM pt_consent_records WHERE client_id = $1 AND organization_id = $2',
      [clientId, org],
    );
    for (const c of consentPdfs) {
      const key = uploadKey(c.pdf_url);
      if (key) fileKeys.push({ key, source: 'pt_consent_records' });
    }
    // Signatures and device fingerprints are personal data; the checkbox
    // answers and signing timestamps are the evidence that stays.
    await client.query(
      `UPDATE pt_consent_records
          SET client_signature = NULL, trainer_signature = NULL,
              ip_address = NULL, device = NULL, browser = NULL, location = NULL,
              pdf_url = NULL
        WHERE client_id = $1 AND organization_id = $2`,
      [clientId, org],
    );

    // One PDF key can be recorded by several rows (consent versions); delete
    // each object once.
    pendingFiles = [...new Map(fileKeys.map((f) => [f.key, f])).values()];
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  // Files are not transactional. The erasure is committed first, so a failed
  // delete is reported rather than rolled back into a half-erased member.
  const deleted = [];
  const failed = [];
  for (const file of pendingFiles) {
    try {
      await fileStorage.deleteFile(file.key);
      deleted.push({ key: file.key, source: file.source });
    } catch (err) {
      failed.push({ key: file.key, source: file.source, error: err.message });
      logger.warn({ err: err.message, key: file.key }, 'DSAR file deletion failed');
    }
  }

  const result = {
    erased_at: new Date().toISOString(),
    member_anonymised: true,
    users_revoked: revokedUsers,
    ai_conversations_deleted: aiDeleted,
    files_deleted: deleted.length,
    files_failed: failed,
    retained: RETENTION_TABLES,
    records_scrubbed: SCRUBBED_RECORD_TABLES,
  };

  const { rows: [updated] } = await pool.query(
    `UPDATE data_requests
        SET status = 'completed', completed_at = now(), result = $2
      WHERE id = $1
      RETURNING *`,
    [id, JSON.stringify(result)],
  );

  await audit(actor, 'privacy.erasure_completed', 'data_request', id, {
    reason, ...result,
  });
  return { request: updated, result };
}

module.exports = {
  createRequest, listRequests, rejectRequest, buildExport,
  listHolds, placeHold, releaseHold, activeHoldsFor,
  erase,
};
