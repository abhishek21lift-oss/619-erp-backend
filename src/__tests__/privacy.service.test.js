// DSAR export / erasure / legal hold.
//
// The fake pool filters the way the SQL claims to: an org predicate that is
// absent from the statement means rows from other studios come back, so a
// missing tenant filter fails the test instead of being hidden by the fake.
'use strict';

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://u:p@127.0.0.1:1/none';

jest.mock('../lib/logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
}));
jest.mock('../lib/fileStorage', () => ({
  deleteFile: jest.fn(async () => {}),
}));

const db = {
  orgs: new Set(['org-1', 'org-2']),
  clients: new Map(),
  users: new Map(),
  requests: new Map(),
  holds: new Map(),
  membership_payments: [],
  invoices: [],
  pt_sessions: [],
  attendance_logs: [],
  pt_os_measurements: [],
  pt_mobility_performance_assessments: [],
  pt_posture_assessments: [],
  workout_sessions: [],
  pt_assessments: [],
  pt_goals: [],
  pt_client_interviews: [],
  pt_lifestyle_assessments: [],
  pt_nutrition_assessments: [],
  workout_session_exercises: [],
  workout_sets: [],
  pt_informed_consents: [],
  pt_parq_forms: [],
  pt_consent_records: [],
  pt_parq_documents: [],
  pt_medical_clearances: [],
  pt_family_medical_history: [],
  progress_photos: [],
  ai_conversations: new Map(),
  ai_messages: [],
  activity: [],
};

let seq = 0;

function seedClient(id, organization_id, over = {}) {
  const row = {
    id, organization_id, name: `Member ${id}`, email: `${id}@example.test`,
    mobile: '9999999999', dob: '1990-01-01', address: 'Somewhere',
    whatsapp: '9999999999', emergency_contact: 'Kin', emergency_phone: '8888888888',
    emergency_contact_relationship: 'Sibling', photo_url: '/uploads/progress/a.jpg',
    biometric_code: 'BIO', face_descriptor: { v: 1 }, face_enrolled: true,
    health_conditions: 'asthma', injuries: 'knee', notes: 'private',
    user_id: `user-${id}`, deleted_at: null, ...over,
  };
  db.clients.set(id, row);
  db.users.set(row.user_id, {
    id: row.user_id, organization_id, pt_client_id: id, name: `Member ${id}`,
    email: `${id}@example.test`, is_active: true, deleted_at: null, token_version: 0,
  });
  return row;
}

function rowsFor(table, sql, params) {
  let rows = [...(db[table] ?? [])];
  if (table === 'pt_clients') rows = [...db.clients.values()];
  if (table === 'users') rows = [...db.users.values()];
  if (table === 'ai_conversations') rows = [...db.ai_conversations.values()];

  // Organization predicate: tables without their own column are joined to
  // pt_clients; the fake resolves the join the same way.
  if (/organization_id = \$1/.test(sql)) {
    rows = rows.filter((r) => r.organization_id === params[0]);
  } else if (/c\.organization_id = \$1/.test(sql)) {
    rows = rows.filter((r) => db.clients.get(r.client_id)?.organization_id === params[0]);
  }

  const client = params[1];
  if (client !== undefined && client !== null && /\$2/.test(sql)) {
    if (/\bid = \$2/.test(sql)) rows = rows.filter((r) => r.id === client);
    else if (/ref_id = \$2/.test(sql)) rows = rows.filter((r) => r.ref_id === client);
    else if (/m\.client_id = \$2/.test(sql) || /client_id = \$2/.test(sql)) {
      rows = rows.filter((r) => r.client_id === client);
    }
  }
  return rows.map((r) => ({ ...r }));
}

function mockQuery(sql, params = []) {
  const q = String(sql).replace(/\s+/g, ' ').trim();
  const p = params;

  if (/^BEGIN$|^COMMIT$|^ROLLBACK$/.test(q)) return { rows: [], rowCount: 0 };

  if (/^INSERT INTO data_requests/.test(q)) {
    const id = `req-${++seq}`;
    const row = {
      id, organization_id: p[0], pt_client_id: p[1], type: p[2], reason: p[3],
      requested_by: p[4], requested_by_name: p[5], status: 'pending',
      requested_at: new Date().toISOString(), result: null, error: null,
    };
    db.requests.set(id, row);
    return { rows: [{ ...row }], rowCount: 1 };
  }
  if (/^SELECT \* FROM data_requests WHERE id = \$1/.test(q)) {
    const row = db.requests.get(p[0]);
    return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
  }
  if (/^SELECT \* FROM data_requests WHERE/.test(q)) {
    let rows = [...db.requests.values()];
    if (p[0]) rows = rows.filter((r) => r.organization_id === p[0]);
    if (p[1]) rows = rows.filter((r) => r.status === p[1]);
    return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
  }
  if (/^UPDATE data_requests SET status = 'rejected'/.test(q)) {
    const row = db.requests.get(p[0]);
    if (!row || row.status !== 'pending') return { rows: [], rowCount: 0 };
    Object.assign(row, {
      status: 'rejected', error: p[3], decided_by: p[1], decided_by_name: p[2],
      decided_at: new Date().toISOString(),
    });
    return { rows: [{ ...row }], rowCount: 1 };
  }
  if (/^UPDATE data_requests SET status = 'completed'/.test(q)) {
    const row = db.requests.get(p[0]);
    if (!row) return { rows: [], rowCount: 0 };
    Object.assign(row, {
      status: 'completed', result: JSON.parse(p[1]), completed_at: new Date().toISOString(),
    });
    return { rows: [{ ...row }], rowCount: 1 };
  }
  if (/^INSERT INTO legal_holds/.test(q)) {
    const clash = [...db.holds.values()].some((h) => h.organization_id === p[0]
      && (h.pt_client_id ?? '') === (p[1] ?? '') && !h.released_at);
    if (clash) {
      const err = new Error('duplicate');
      err.code = '23505';
      throw err;
    }
    const id = `hold-${++seq}`;
    const row = {
      id, organization_id: p[0], pt_client_id: p[1], reason: p[2],
      placed_by: p[3], placed_by_name: p[4], placed_at: new Date().toISOString(), released_at: null,
    };
    db.holds.set(id, row);
    return { rows: [{ ...row }], rowCount: 1 };
  }
  if (/^SELECT \* FROM legal_holds WHERE id = \$1/.test(q)) {
    const row = db.holds.get(p[0]);
    return { rows: row ? [{ ...row }] : [], rowCount: row ? 1 : 0 };
  }
  if (/^SELECT .* FROM legal_holds WHERE organization_id = \$1 AND released_at IS NULL/.test(q)) {
    const rows = [...db.holds.values()].filter((h) => h.organization_id === p[0]
      && !h.released_at && (h.pt_client_id == null || h.pt_client_id === p[1]));
    return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
  }
  if (/^SELECT .* FROM legal_holds WHERE/.test(q)) {
    let rows = [...db.holds.values()];
    if (p[0]) rows = rows.filter((r) => r.organization_id === p[0]);
    if (q.includes('released_at IS NULL')) rows = rows.filter((r) => !r.released_at);
    return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
  }
  if (/^UPDATE legal_holds SET released_by/.test(q)) {
    const row = db.holds.get(p[0]);
    if (!row || row.released_at) return { rows: [], rowCount: 0 };
    Object.assign(row, {
      released_by: p[1], released_by_name: p[2], released_at: new Date().toISOString(),
    });
    return { rows: [{ ...row }], rowCount: 1 };
  }

  if (/^SELECT 1 FROM organizations WHERE id = \$1/.test(q)) {
    return { rows: db.orgs.has(p[0]) ? [{ '?column?': 1 }] : [], rowCount: db.orgs.has(p[0]) ? 1 : 0 };
  }
  if (/^SELECT 1 FROM pt_clients WHERE id = \$1 AND organization_id = \$2/.test(q)) {
    const ok = db.clients.get(p[0])?.organization_id === p[1];
    return { rows: ok ? [{ '?column?': 1 }] : [], rowCount: ok ? 1 : 0 };
  }
  if (/^SELECT id, user_id FROM pt_clients WHERE id = \$1 AND organization_id = \$2/.test(q)) {
    const row = db.clients.get(p[0]);
    return { rows: row && row.organization_id === p[1] ? [{ id: row.id, user_id: row.user_id }] : [], rowCount: 1 };
  }  if (/^UPDATE pt_clients SET name = '\[erased\]'/.test(q)) {
    const row = db.clients.get(p[0]);
    if (!row || row.organization_id !== p[1]) return { rows: [], rowCount: 0 };
    Object.assign(row, {
      name: '[erased]', email: null, mobile: null, dob: null, address: null,
      whatsapp: null, emergency_contact: null, emergency_phone: null,
      emergency_contact_relationship: null, photo_url: null, biometric_code: null,
      face_descriptor: null, face_enrolled: false, health_conditions: null,
      injuries: null, notes: null, deleted_at: new Date().toISOString(),
    });
    return { rows: [{ ...row }], rowCount: 1 };
  }
  if (/^SELECT id FROM users WHERE pt_client_id = \$1 AND organization_id = \$2/.test(q)) {
    const rows = [...db.users.values()].filter((u) => u.pt_client_id === p[0] && u.organization_id === p[1]);
    return { rows: rows.map((u) => ({ id: u.id })), rowCount: rows.length };
  }
  if (/^SELECT id FROM users WHERE organization_id = \$1/.test(q)) {
    let rows = [...db.users.values()].filter((u) => u.organization_id === p[0] && u.pt_client_id);
    if (p[1] != null) rows = rows.filter((u) => u.pt_client_id === p[1]);
    return { rows: rows.map((u) => ({ id: u.id })), rowCount: rows.length };
  }
  if (/^UPDATE users SET name = '\[erased\]'/.test(q)) {
    const u = db.users.get(p[0]);
    if (!u) return { rows: [], rowCount: 0 };
    Object.assign(u, {
      name: '[erased]', email: p[1], is_active: false, deleted_at: new Date().toISOString(),
      token_version: (u.token_version ?? 0) + 1,
    });
    return { rows: [{ ...u }], rowCount: 1 };
  }
  if (/^DELETE FROM ai_conversations WHERE user_id = ANY/.test(q)) {
    const ids = new Set(p[0]);
    let n = 0;
    for (const [id, c] of db.ai_conversations) if (ids.has(c.user_id)) { db.ai_conversations.delete(id); n += 1; }
    return { rows: [], rowCount: n };
  }
  if (/^SELECT photo_url FROM progress_photos/.test(q)) {
    const rows = db.progress_photos.filter((r) => r.client_id === p[0] && r.organization_id === p[1]);
    return { rows: rows.map((r) => ({ photo_url: r.photo_url })), rowCount: rows.length };
  }
  if (/^DELETE FROM progress_photos/.test(q)) {
    const before = db.progress_photos.length;
    db.progress_photos = db.progress_photos.filter((r) => !(r.client_id === p[0] && r.organization_id === p[1]));
    return { rows: [], rowCount: before - db.progress_photos.length };
  }
  if (/^SELECT pdf_url, medical_clearance_file_url FROM pt_informed_consents/.test(q)) {
    const rows = db.pt_informed_consents.filter((r) => r.client_id === p[0]
      && r.organization_id === p[1]);
    return {
      rows: rows.map((r) => ({
        pdf_url: r.pdf_url ?? null,
        medical_clearance_file_url: r.medical_clearance_file_url ?? null,
      })),
      rowCount: rows.length,
    };
  }
  if (/^UPDATE pt_informed_consents SET full_name = '\[erased\]'/.test(q)) {
    db.pt_informed_consents.forEach((r) => {
      if (r.client_id !== p[0] || r.organization_id !== p[1]) return;
      Object.assign(r, {
        full_name: '[erased]', gender: null, dob: null, mobile: null, email: null,
        emergency_contact: null, emergency_phone: null, address: null, occupation: null,
        physician_name: null, hospital: null, medical_condition: null,
        client_signature: null, trainer_signature: null, witness_signature: null,
        witness_name: null, ip_address: null, device: null, browser: null,
        medical_clearance_file_url: null, pdf_url: null,
      });
    });
    return { rows: [], rowCount: 1 };
  }
  if (/^SELECT id FROM pt_parq_forms WHERE client_id = \$1 AND organization_id = \$2/.test(q)) {
    const rows = db.pt_parq_forms.filter((r) => r.client_id === p[0]
      && r.organization_id === p[1]);
    return { rows: rows.map((r) => ({ id: r.id })), rowCount: rows.length };
  }
  if (/^UPDATE pt_parq_forms SET full_name = '\[erased\]'/.test(q)) {
    db.pt_parq_forms.forEach((r) => {
      if (r.client_id !== p[0] || r.organization_id !== p[1]) return;
      Object.assign(r, {
        full_name: '[erased]', gender: null, dob: null, mobile: null, email: null,
        emergency_contact: null, emergency_phone: null, trainer_name: null,
        current_health: null, past_history: null, parq_answers: null, trainer_notes: null,
      });
    });
    return { rows: [], rowCount: 1 };
  }
  if (/^SELECT file_url FROM pt_parq_documents/.test(q)) {
    const rows = db.pt_parq_documents.filter((r) => r.client_id === p[0]
      && r.organization_id === p[1]);
    return { rows: rows.map((r) => ({ file_url: r.file_url })), rowCount: rows.length };
  }
  if (/^DELETE FROM pt_parq_documents/.test(q)) {
    const before = db.pt_parq_documents.length;
    db.pt_parq_documents = db.pt_parq_documents.filter(
      (r) => !(r.client_id === p[0] && r.organization_id === p[1]),
    );
    return { rows: [], rowCount: before - db.pt_parq_documents.length };
  }
  if (/^DELETE FROM pt_family_medical_history/.test(q)) {
    const ids = new Set(p[0]);
    const before = db.pt_family_medical_history.length;
    db.pt_family_medical_history = db.pt_family_medical_history.filter((r) => !ids.has(r.parq_form_id));
    return { rows: [], rowCount: before - db.pt_family_medical_history.length };
  }
  if (/^SELECT certificate_url FROM pt_medical_clearances/.test(q)) {
    const rows = db.pt_medical_clearances.filter((r) => r.client_id === p[0]
      && r.organization_id === p[1]);
    return { rows: rows.map((r) => ({ certificate_url: r.certificate_url ?? null })), rowCount: rows.length };
  }
  if (/^DELETE FROM pt_medical_clearances/.test(q)) {
    const before = db.pt_medical_clearances.length;
    db.pt_medical_clearances = db.pt_medical_clearances.filter(
      (r) => !(r.client_id === p[0] && r.organization_id === p[1]),
    );
    return { rows: [], rowCount: before - db.pt_medical_clearances.length };
  }
  if (/^SELECT pdf_url FROM pt_consent_records/.test(q)) {
    const rows = db.pt_consent_records.filter((r) => r.client_id === p[0]
      && r.organization_id === p[1]);
    return { rows: rows.map((r) => ({ pdf_url: r.pdf_url ?? null })), rowCount: rows.length };
  }
  if (/^UPDATE pt_consent_records SET client_signature = NULL/.test(q)) {
    db.pt_consent_records.forEach((r) => {
      if (r.client_id !== p[0] || r.organization_id !== p[1]) return;
      Object.assign(r, {
        client_signature: null, trainer_signature: null, ip_address: null,
        device: null, browser: null, location: null, pdf_url: null,
      });
    });
    return { rows: [], rowCount: 1 };
  }

  if (/^INSERT INTO activity_log/.test(q)) {
    db.activity.push({ user_id: p[0], user_name: p[1], action: p[2], entity_type: p[3], entity_id: p[4], data: p[5] });
    return { rows: [], rowCount: 1 };
  }

  if (/^SELECT \* FROM attendance_logs/.test(q)) {
    const rows = db.attendance_logs.filter((r) => r.ref_type === 'client'
      && (p[1] != null ? r.ref_id === p[1] : r.organization_id === p[0]));
    return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
  }

  // Export sources.
  const m = q.match(/FROM (pt_clients|membership_payments|invoices|pt_sessions|attendance_logs|pt_os_measurements|pt_mobility_performance_assessments|pt_posture_assessments|workout_sessions|pt_assessments|pt_goals|pt_client_interviews|pt_lifestyle_assessments|pt_nutrition_assessments|pt_informed_consents|pt_parq_forms|pt_consent_records|pt_parq_documents|pt_medical_clearances|pt_family_medical_history|progress_photos|ai_conversations|ai_messages)\b/);
  if (m && /^SELECT/.test(q)) {
    if (m[1] === 'pt_family_medical_history') {
      const rows = db.pt_family_medical_history.filter((r) => {
        const form = db.pt_parq_forms.find((f) => f.id === r.parq_form_id);
        return form?.organization_id === p[0] && (p[1] == null || form.client_id === p[1]);
      });
      return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
    }
    if (m[1] === 'ai_messages') {
      const conv = new Set(p[0]);
      const rows = db.ai_messages.filter((r) => conv.has(r.conversation_id));
      return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
    }
    if (m[1] === 'ai_conversations' && /user_id = ANY/.test(q)) {
      const ids = new Set(p[0]);
      const rows = [...db.ai_conversations.values()].filter((r) => ids.has(r.user_id));
      return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
    }
    const rows = rowsFor(m[1], q, p);
    return { rows, rowCount: rows.length };
  }
  if (/^SELECT \* FROM workout_session_exercises WHERE session_id = ANY/.test(q)) {
    const ids = new Set(p[0]);
    const rows = db.workout_session_exercises.filter((r) => ids.has(r.session_id));
    return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
  }
  if (/^SELECT \* FROM workout_sets WHERE session_exercise_id = ANY/.test(q)) {
    const ids = new Set(p[0]);
    const rows = db.workout_sets.filter((r) => ids.has(r.session_exercise_id));
    return { rows: rows.map((r) => ({ ...r })), rowCount: rows.length };
  }

  throw new Error(`unexpected SQL: ${q}`);
}

jest.mock('../db/pool', () => ({
  query: (sql, params) => Promise.resolve(mockQuery(sql, params)),
  connect: async () => ({
    query: (sql, params) => Promise.resolve(mockQuery(sql, params)),
    release: () => {},
  }),
}));

const fileStorage = require('../lib/fileStorage');
const privacy = require('../modules/platform/privacy/service');

const actor = { id: 'op-1', name: 'Operator' };

beforeEach(() => {
  seq = 0;
  db.clients.clear(); db.users.clear(); db.requests.clear(); db.holds.clear();
  for (const k of ['membership_payments', 'invoices', 'pt_sessions', 'attendance_logs',
    'pt_os_measurements', 'pt_mobility_performance_assessments', 'pt_posture_assessments',
    'workout_sessions', 'pt_assessments', 'pt_goals', 'pt_client_interviews',
    'pt_lifestyle_assessments', 'pt_nutrition_assessments',
    'workout_session_exercises', 'workout_sets',
    'pt_informed_consents', 'pt_parq_forms', 'pt_consent_records', 'pt_parq_documents',
    'pt_medical_clearances', 'pt_family_medical_history',
    'progress_photos', 'ai_messages', 'activity']) db[k] = [];
  db.ai_conversations.clear();
  fileStorage.deleteFile.mockReset();
  fileStorage.deleteFile.mockResolvedValue(undefined);
  db.orgs = new Set(['org-1', 'org-2']);
});

describe('export', () => {
  it('returns only the requested studio and client', async () => {
    seedClient('c1', 'org-1');
    seedClient('c2', 'org-1');
    seedClient('c3', 'org-2');

    db.membership_payments.push(
      { id: 'pay-1', organization_id: 'org-1', client_id: 'c1', amount: 1000 },
      { id: 'pay-2', organization_id: 'org-1', client_id: 'c2', amount: 2000 },
      { id: 'pay-3', organization_id: 'org-2', client_id: 'c3', amount: 3000 },
    );
    db.progress_photos.push(
      { client_id: 'c1', organization_id: 'org-1', photo_url: '/uploads/progress/1.jpg' },
      { client_id: 'c2', organization_id: 'org-1', photo_url: '/uploads/progress/2.jpg' },
    );
    db.attendance_logs.push(
      // Legacy row with no org: the member's own history must still export.
      { id: 'att-1', organization_id: null, ref_id: 'c1', ref_type: 'client' },
      { id: 'att-2', organization_id: 'org-1', ref_id: 'c2', ref_type: 'client' },
    );
    db.ai_conversations.set('conv-1', { id: 'conv-1', user_id: 'user-c1', title: 'diet' });
    db.ai_conversations.set('conv-2', { id: 'conv-2', user_id: 'user-c2', title: 'bulk' });
    db.ai_messages.push(
      { id: 'm1', conversation_id: 'conv-1', content: 'c1 message' },
      { id: 'm2', conversation_id: 'conv-2', content: 'c2 message' },
    );

    const req = await privacy.createRequest({
      organization_id: 'org-1', pt_client_id: 'c1', type: 'export',
      reason: 'Member asked', actor,
    });
    const { payload, filename } = await privacy.buildExport(req.id);

    expect(filename).toMatch(/^dsar-org-1-c1-.*\.json$/);
    expect(payload.member.id).toBe('c1');
    expect(payload.membership_payments.map((r) => r.id)).toEqual(['pay-1']);
    expect(payload.attendance_logs.map((r) => r.id)).toEqual(['att-1']);
    expect(payload.progress_photos).toHaveLength(1);
    expect(payload.ai_conversations.map((r) => r.id)).toEqual(['conv-1']);
    expect(payload.ai_messages.map((r) => r.id)).toEqual(['m1']);
    expect(JSON.stringify(payload)).not.toContain('c2 message');
    expect(JSON.stringify(payload)).not.toContain('org-2');
    expect(db.activity.some((a) => a.action === 'privacy.export_generated')).toBe(true);
  });

  it('a studio-wide export names the collection instead of one member', async () => {
    seedClient('c1', 'org-1');
    seedClient('c2', 'org-1');
    seedClient('c3', 'org-2');

    const req = await privacy.createRequest({
      organization_id: 'org-1', pt_client_id: null, type: 'export',
      reason: 'Studio-wide audit', actor,
    });
    const { payload } = await privacy.buildExport(req.id);

    expect(payload.members.map((m) => m.id).sort()).toEqual(['c1', 'c2']);
    expect(payload.member).toBeUndefined();
  });
});

describe('legal hold', () => {
  it('blocks erasure while a studio-wide hold is active', async () => {
    seedClient('c1', 'org-1');
    await privacy.placeHold({ organization_id: 'org-1', pt_client_id: null, reason: 'Litigation', actor });
    const req = await privacy.createRequest({
      organization_id: 'org-1', pt_client_id: 'c1', type: 'erasure', reason: 'Requested', actor,
    });

    await expect(privacy.erase(req.id, { actor, reason: 'Requested' }))
      .rejects.toMatchObject({ status: 409, code: 'LEGAL_HOLD' });
    expect(db.clients.get('c1').name).toBe('Member c1');
  });

  it('blocks erasure while a client hold is active, then allows it after release', async () => {
    seedClient('c1', 'org-1');
    const hold = await privacy.placeHold({
      organization_id: 'org-1', pt_client_id: 'c1', reason: 'Litigation', actor,
    });
    const req = await privacy.createRequest({
      organization_id: 'org-1', pt_client_id: 'c1', type: 'erasure', reason: 'Requested', actor,
    });

    await expect(privacy.erase(req.id, { actor, reason: 'Requested' }))
      .rejects.toMatchObject({ status: 409 });

    await privacy.releaseHold(hold.id, { reason: 'Matter closed', actor });
    const out = await privacy.erase(req.id, { actor, reason: 'Requested' });
    expect(out.result.users_revoked).toBe(1);
    expect(db.activity.some((a) => a.action === 'privacy.legal_hold_released')).toBe(true);
  });

  it('refuses a second active hold for the same scope', async () => {
    seedClient('c1', 'org-1');
    await privacy.placeHold({ organization_id: 'org-1', pt_client_id: 'c1', reason: 'A', actor });
    await expect(privacy.placeHold({
      organization_id: 'org-1', pt_client_id: 'c1', reason: 'B', actor,
    })).rejects.toMatchObject({ status: 409, code: 'HOLD_EXISTS' });
  });
});

describe('erasure', () => {
  it('anonymises the profile, revokes login, deletes AI chats and retains money', async () => {
    seedClient('c1', 'org-1');
    db.membership_payments.push({ id: 'pay-1', organization_id: 'org-1', client_id: 'c1' });
    db.invoices.push({ id: 'inv-1', organization_id: 'org-1', client_id: 'c1' });
    db.ai_conversations.set('conv-1', { id: 'conv-1', user_id: 'user-c1', title: 'diet' });
    db.progress_photos.push({ client_id: 'c1', organization_id: 'org-1', photo_url: '/uploads/progress/1.jpg' });
    db.pt_informed_consents.push({
      id: 'ic-1', client_id: 'c1', organization_id: 'org-1', full_name: 'Member c1',
      pdf_url: '/uploads/informed-consent/pdf/ic-1.pdf',
    });
    db.pt_parq_forms.push({
      id: 'pq-1', client_id: 'c1', organization_id: 'org-1', full_name: 'Member c1',
      parq_answers: { q1: 'no' },
    });
    db.pt_consent_records.push({
      id: 'cr-1', client_id: 'c1', organization_id: 'org-1', client_signature: 'sig',
      pdf_url: '/uploads/parq/pdf/pq-1.pdf',
    });
    db.pt_parq_documents.push({
      id: 'doc-1', client_id: 'c1', organization_id: 'org-1', file_url: '/uploads/parq/doc.pdf',
    });
    db.pt_medical_clearances.push({
      id: 'mc-1', client_id: 'c1', organization_id: 'org-1',
      certificate_url: '/uploads/parq/cert.pdf',
    });
    db.pt_family_medical_history.push({ id: 'fm-1', parq_form_id: 'pq-1' });

    const req = await privacy.createRequest({
      organization_id: 'org-1', pt_client_id: 'c1', type: 'erasure', reason: 'Requested', actor,
    });
    const out = await privacy.erase(req.id, { actor, reason: 'Requested' });

    const client = db.clients.get('c1');
    expect(client.name).toBe('[erased]');
    expect(client.email).toBeNull();
    expect(client.mobile).toBeNull();
    expect(client.dob).toBeNull();
    expect(client.face_descriptor).toBeNull();
    expect(client.deleted_at).toBeTruthy();

    const user = db.users.get('user-c1');
    expect(user.deleted_at).toBeTruthy();
    expect(user.is_active).toBe(false);
    expect(user.token_version).toBe(1);
    expect(user.email).not.toContain('c1@example');

    expect(db.ai_conversations.size).toBe(0);
    expect(db.membership_payments).toHaveLength(1);
    expect(db.invoices).toHaveLength(1);
    expect(out.result.retained).toEqual(['membership_payments', 'invoices']);

    // Legal records stay, the person in them does not.
    expect(db.pt_informed_consents[0].full_name).toBe('[erased]');
    expect(db.pt_informed_consents[0].pdf_url).toBeNull();
    expect(db.pt_parq_forms[0].full_name).toBe('[erased]');
    expect(db.pt_parq_forms[0].parq_answers).toBeNull();
    expect(db.pt_consent_records[0].client_signature).toBeNull();
    expect(db.pt_consent_records[0].pdf_url).toBeNull();
    expect(db.pt_parq_documents).toHaveLength(0);
    expect(db.pt_medical_clearances).toHaveLength(0);
    expect(db.pt_family_medical_history).toHaveLength(0);

    expect(fileStorage.deleteFile).toHaveBeenCalledTimes(5);
    expect(out.result.files_failed).toEqual([]);
    expect(db.activity.some((a) => a.action === 'privacy.erasure_completed')).toBe(true);
  });

  it('is not run twice on a completed request', async () => {
    seedClient('c1', 'org-1');
    const req = await privacy.createRequest({
      organization_id: 'org-1', pt_client_id: 'c1', type: 'erasure', reason: 'Requested', actor,
    });
    await privacy.erase(req.id, { actor, reason: 'Requested' });
    await expect(privacy.erase(req.id, { actor, reason: 'Requested' }))
      .rejects.toMatchObject({ status: 409, code: 'ALREADY_COMPLETED' });
  });

  it('records file deletion failures without failing the erasure', async () => {
    seedClient('c1', 'org-1');
    db.progress_photos.push({ client_id: 'c1', organization_id: 'org-1', photo_url: '/uploads/progress/1.jpg' });
    fileStorage.deleteFile.mockRejectedValue(new Error('storage down'));

    const req = await privacy.createRequest({
      organization_id: 'org-1', pt_client_id: 'c1', type: 'erasure', reason: 'Requested', actor,
    });
    const out = await privacy.erase(req.id, { actor, reason: 'Requested' });

    expect(out.request.status).toBe('completed');
    expect(out.result.files_failed).toHaveLength(1);
    expect(out.result.files_failed[0].error).toContain('storage down');
  });

  it('refuses a studio-wide erasure; a member must be named', async () => {
    await expect(privacy.createRequest({
      organization_id: 'org-1', pt_client_id: null, type: 'erasure', reason: 'Requested', actor,
    })).rejects.toMatchObject({ status: 400 });
  });
});
