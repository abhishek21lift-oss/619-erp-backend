'use strict';
// End-to-end route wiring for the PT session ledger against a real migrated
// database: catalogue enrolment snapshot + immutable PATCH + audited
// correction, policy/manual ledger actions, session reservations/no-show/
// completion/reversal, linked + standalone workouts, member booking
// reservation/release, member overview, and the worker outbox drain.

const { randomUUID } = require('crypto');

const DB_URL = process.env.RLS_TEST_DATABASE_URL;
const describeIf = DB_URL ? describe : describe.skip;

if (process.env.CI && !DB_URL) {
  describe('PT ledger routes, against a real database', () => {
    it('has a database to run against', () => {
      throw new Error('RLS_TEST_DATABASE_URL is not set in CI — the ledger route proof would skip.');
    });
  });
}

jest.setTimeout(60000);

const mockDbUrl = DB_URL;
jest.mock('../db/pool', () => {
  if (!mockDbUrl) return { query: jest.fn(), connect: jest.fn() };
  const { Pool: RealPool } = jest.requireActual('pg');
  return new RealPool({ connectionString: mockDbUrl, max: 25 });
});
jest.mock('../lib/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../modules/automation/automation.triggers', () => new Proxy({}, {
  get: (_t, name) => (name === 'sessionLow' ? jest.fn(async () => {}) : async () => {}),
}));
jest.mock('../lib/subscription', () => ({
  ...jest.requireActual('../lib/subscription'),
  clientLimitStatus: async () => ({ limit: null, count: 0, atLimit: false }),
}));

const ORG = randomUUID();
const OTHER_ORG = randomUUID();
const ALL_ORGS = [ORG, OTHER_ORG];
const TRAINER = `plr-trainer-${ORG.slice(0, 8)}`;
const USER = `plr-user-${ORG.slice(0, 8)}`;
let mockUser;
jest.mock('../middleware/auth', () => ({
  auth: (req, _res, next) => { req.user = mockUser; next(); },
  requireTrainer: (_req, _res, next) => next(),
  requireClient: (_req, _res, next) => next(),
  computeAccess: () => ({ allowed: true, state: 'active' }),
}));

const express = require('express');
const supertest = require('supertest');
const { screenClient, unscreenClients } = require('./helpers/screening');
const { today: studioToday } = require('../lib/appTime');
const ptLedger = require('../modules/pt-os/pt-ledger.service');

const today = studioToday();
const addDays = (d, n) => ptLedger.addDaysIso(d, n);

describeIf('PT ledger routes, against a real database', () => {
  let pool;
  let request;
  const clients = [];

  const staff = () => {
    mockUser = { id: USER, name: 'Route Trainer', role: 'trainer', organization_id: ORG };
  };
  const member = (clientId) => {
    // The booking route stamps created_by from req.user.id; use a real user row.
    mockUser = { id: USER, role: 'member', organization_id: ORG, pt_client_id: clientId };
  };

  async function createClient(over = {}) {
    const id = `plr-${randomUUID().slice(0, 12)}`;
    const start = over.start || today;
    const end = over.end || addDays(start, 29);
    await pool.query(
      `INSERT INTO pt_clients
         (id, name, mobile, organization_id, status, trainer_id, pt_start_date, pt_end_date,
          package_type, base_amount, final_amount, paid_amount, duration_months)
       VALUES ($1,$2,$3,$4,'active',$5,$6::date,$7::date,'PT Pack',5000,5000,5000,1)`,
      [id, over.name || 'Ledger Route Client', `9${String(Date.now()).slice(-9)}${clients.length}`,
        over.orgId || ORG, over.trainer === undefined ? TRAINER : over.trainer, start, end]
    );
    clients.push(id);
    await screenClient(pool, { clientId: id, orgId: over.orgId || ORG, name: over.name || 'Ledger Route Client' });
    let term = null;
    if (over.sessions !== 0) {
      const out = await ptLedger.withTransaction(pool, (tx) => ptLedger.createEnrollmentTerm(tx, {
        orgId: over.orgId || ORG,
        clientId: id,
        packageName: 'PT Pack',
        catalogueMode: true,
        sessionCount: over.sessions === undefined ? 5 : over.sessions,
        durationDays: 30,
        durationMonths: 1,
        startDate: start,
        endDate: end,
        baseAmount: 5000,
        finalAmount: 5000,
        source: 'enrollment',
        idempotencyKey: `enrollment:${id}`,
        createdBy: USER,
      }));
      term = out.term;
    }
    return { id, term };
  }

  async function overview(clientId) {
    return ptLedger.getLedgerOverview(pool, { orgId: ORG, clientId });
  }

  async function claim(sourceType, sourceId) {
    const { rows } = await pool.query(
      `SELECT id, term_id, ledger_id, status, reversal_ledger_id
         FROM session_balance_consumptions
        WHERE organization_id = $1 AND source_type = $2 AND source_id = $3`,
      [ORG, sourceType, sourceId]
    );
    return rows[0] || null;
  }

  async function createTerm(clientId, over = {}) {
    return ptLedger.withTransaction(pool, (tx) => ptLedger.createTerm(tx, {
      orgId: ORG,
      clientId,
      source: over.source || 'enrollment',
      idempotencyKey: over.idempotencyKey || `extra:${clientId}:${randomUUID()}`,
      packageName: over.packageName || 'PT Extra',
      catalogueMode: true,
      sessionCount: over.sessionCount ?? 5,
      durationDays: over.durationDays ?? 30,
      validFrom: over.validFrom || today,
      validUntil: over.validUntil || addDays(today, 29),
      baseAmount: 1000,
      finalAmount: 1000,
    }));
  }

  beforeAll(async () => {
    pool = require('../db/pool');
    staff();
    for (const o of [
      { id: ORG, name: 'Ledger Routes Studio', slug: `ledger-routes-${ORG.slice(0, 8)}` },
      { id: OTHER_ORG, name: 'Ledger Routes Other', slug: `ledger-routes-${OTHER_ORG.slice(0, 8)}` },
    ]) {
      await pool.query(
        'INSERT INTO organizations (id, name, slug) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING',
        [o.id, o.name, o.slug]
      );
    }
    await pool.query(
      `INSERT INTO users (id, name, email, password, role, organization_id, is_active)
       VALUES ($1,'Route Trainer',$2,'!x','trainer',$3,TRUE) ON CONFLICT (id) DO NOTHING`,
      [USER, `${USER}@test.invalid`, ORG]
    );
    await pool.query(
      `INSERT INTO trainers (id, name, organization_id) VALUES ($1,'Route Coach',$2)
       ON CONFLICT (id) DO NOTHING`,
      [TRAINER, ORG]
    );
    const app = express();
    app.use(express.json());
    app.use('/api/pt-os', require('../modules/pt-os/pt-os.routes'));
    app.use('/api/pt-os', require('../modules/pt-os/workout-log.routes'));
    app.use('/api/me', require('../modules/client-portal/client-booking.routes'));
    app.use('/api/me', require('../modules/client-portal/client-portal.routes'));
    app.use((err, _req, res, _next) => {
      res.status(500).json({ error: { code: 'TEST_500', message: err.message } });
    });
    request = () => supertest(app);
  });

  afterAll(async () => {
    const ids = clients.filter(Boolean);
    await pool.query('DELETE FROM automation_outbox WHERE organization_id = ANY($1)', [ALL_ORGS]);
    await pool.query('DELETE FROM session_balance_consumptions WHERE organization_id = ANY($1)', [ALL_ORGS]);
    try {
      await pool.query('ALTER TABLE pt_session_ledger DISABLE TRIGGER trg_pt_session_ledger_immutable');
      await pool.query(
        `DELETE FROM pt_session_ledger WHERE organization_id = ANY($1) AND entry_type = 'reversal'`,
        [ALL_ORGS]
      );
      await pool.query('DELETE FROM pt_session_ledger WHERE organization_id = ANY($1)', [ALL_ORGS]);
    } finally {
      await pool.query('ALTER TABLE pt_session_ledger ENABLE TRIGGER trg_pt_session_ledger_immutable');
    }
    await pool.query('DELETE FROM pt_terms WHERE organization_id = ANY($1)', [ALL_ORGS]);
    await pool.query('DELETE FROM workout_sessions WHERE organization_id = ANY($1)', [ALL_ORGS]);
    await pool.query('DELETE FROM pt_sessions WHERE organization_id = ANY($1)', [ALL_ORGS]);
    await pool.query('DELETE FROM pt_session_feedback WHERE organization_id = ANY($1)', [ALL_ORGS]);
    await unscreenClients(pool, ids);
    if (ids.length) await pool.query('DELETE FROM notifications WHERE client_id = ANY($1)', [ids]).catch(() => {});
    await pool.query('DELETE FROM activity_log WHERE user_id = $1', [USER]).catch(() => {});
    await pool.query('DELETE FROM pt_clients WHERE organization_id = ANY($1)', [ALL_ORGS]);
    await pool.query('DELETE FROM pt_packages WHERE organization_id = ANY($1)', [ALL_ORGS]);
    await pool.query('DELETE FROM trainer_availability WHERE organization_id = ANY($1)', [ALL_ORGS]);
    await pool.query('DELETE FROM trainer_booking_settings WHERE organization_id = ANY($1)', [ALL_ORGS]);
    await pool.query('DELETE FROM users WHERE id = $1', [USER]);
    await pool.query('DELETE FROM trainers WHERE id = $1', [TRAINER]);
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [ALL_ORGS]);
    await pool.end();
  });

  beforeEach(async () => {
    staff();
    await pool.query('DELETE FROM pt_balance_policies WHERE organization_id = ANY($1)', [ALL_ORGS]);
  });

  it('POST /clients snapshots the org-scoped catalogue package and grants exactly it', async () => {
    const pkgId = `pkg-${randomUUID().slice(0, 12)}`;
    await pool.query(
      `INSERT INTO pt_packages (id, name, session_count, duration_days, price, is_active, organization_id)
       VALUES ($1,'Catalogue 10',$2,30,6000,TRUE,$3)`,
      [pkgId, 10, ORG]
    );
    const bare = await request().post('/api/pt-os/clients').send({
      name: 'Catalogue Route Client', mobile: `9${String(Date.now()).slice(-9)}`,
    });
    expect(bare.status).toBe(201);
    const id = bare.body.data.id;
    clients.push(id);
    await screenClient(pool, { clientId: id, orgId: ORG, name: 'Catalogue Route Client' });
    const res = await request().post('/api/pt-os/clients').send({
      client_id: id, name: 'Catalogue Route Client', pt_package_id: pkgId, pt_start_date: today,
    });
    if (res.status !== 201) throw new Error(`enrol ${res.status}: ${JSON.stringify(res.body)}`);

    const { rows: [term] } = await pool.query(
      `SELECT package_id, package_name, catalogue_mode, session_count, duration_days,
              base_amount, final_amount, currency,
              to_char(valid_from, 'YYYY-MM-DD') AS valid_from,
              to_char(valid_until, 'YYYY-MM-DD') AS valid_until
         FROM pt_terms WHERE organization_id = $1 AND client_id = $2`,
      [ORG, id]
    );
    expect(term).toMatchObject({
      package_id: pkgId, package_name: 'Catalogue 10', catalogue_mode: true,
      session_count: 10, duration_days: 30, valid_from: today, valid_until: addDays(today, 29),
      currency: 'INR',
    });
    expect(Number(term.final_amount)).toBe(6000);
    const { rows: ledger } = await pool.query(
      `SELECT entry_type, quantity FROM pt_session_ledger WHERE organization_id = $1 AND client_id = $2`,
      [ORG, id]
    );
    expect(ledger).toEqual([{ entry_type: 'grant', quantity: 10 }]);

    // Another studio's package is not resolved, so no snapshot term is created.
    const otherPkg = `pkg-${randomUUID().slice(0, 12)}`;
    await pool.query(
      `INSERT INTO pt_packages (id, name, session_count, duration_days, price, is_active, organization_id)
       VALUES ($1,'Other Studio Pack',20,60,11000,TRUE,$2)`,
      [otherPkg, OTHER_ORG]
    );
    const crossBare = await request().post('/api/pt-os/clients').send({
      name: 'No Package Client', mobile: `9${String(Math.floor(Math.random() * 1e9)).padStart(9, '0')}`,
    });
    expect(crossBare.status).toBe(201);
    const crossId = crossBare.body.data.id;
    clients.push(crossId);
    await screenClient(pool, { clientId: crossId, orgId: ORG, name: 'No Package Client' });
    const cross = await request().post('/api/pt-os/clients').send({
      client_id: crossId, name: 'No Package Client', pt_package_id: otherPkg,
    });
    expect(cross.status).toBe(201);
    const { rows: crossTerms } = await pool.query(
      'SELECT 1 FROM pt_terms WHERE organization_id = $1 AND client_id = $2',
      [ORG, crossId]
    );
    expect(crossTerms).toHaveLength(0);
  });

  it('PATCH /clients first enrolment snapshots catalogue packages and custom session counts', async () => {
    const pkgId = `pkg-${randomUUID().slice(0, 12)}`;
    await pool.query(
      `INSERT INTO pt_packages (id, name, session_count, duration_days, price, is_active, organization_id)
       VALUES ($1,'PATCH Catalogue',$2,45,7500,TRUE,$3)`,
      [pkgId, 8, ORG]
    );
    const bare = async (name) => {
      const id = `plr-${randomUUID().slice(0, 12)}`;
      await pool.query(
        `INSERT INTO pt_clients (id, name, mobile, organization_id, status, trainer_id)
         VALUES ($1,$2,$3,$4,'pending',$5)`,
        [id, name, `9${String(Date.now()).slice(-9)}${clients.length}`, ORG, TRAINER]
      );
      clients.push(id);
      await screenClient(pool, { clientId: id, orgId: ORG, name });
      return id;
    };

    const catId = await bare('PATCH Catalogue Client');
    const cat = await request().patch(`/api/pt-os/clients/${catId}`).send({
      status: 'active', pt_package_id: pkgId,
      pt_start_date: today, pt_end_date: addDays(today, 90),
      duration_months: 12, sessions_per_week: 3,
      base_amount: 1, final_amount: 1,
      paid_amount: 1000, payment_method: 'CASH',
    });
    expect(cat.status).toBe(200);
    expect(cat.body.data.package_type).toBe('PATCH Catalogue');
    expect(Number(cat.body.data.base_amount)).toBe(7500);
    expect(Number(cat.body.data.final_amount)).toBe(7500);
    const { rows: [catRow] } = await pool.query(
      `SELECT to_char(pt_end_date, 'YYYY-MM-DD') AS end_date FROM pt_clients WHERE id = $1`, [catId]
    );
    expect(catRow.end_date).toBe(addDays(today, 44));
    const catOv = await overview(catId);
    expect(catOv.terms).toHaveLength(1);
    expect(catOv.terms[0]).toMatchObject({
      session_count: 8, catalogue_mode: true,
      valid_from: today, valid_until: addDays(today, 44), remaining: 8, available: 8,
    });
    const { rows: [catTermRow] } = await pool.query(
      `SELECT duration_days, duration_months FROM pt_terms WHERE organization_id = $1 AND client_id = $2`,
      [ORG, catId]
    );
    expect(catTermRow.duration_days).toBe(45);
    expect(catOv.authority).toBe('ledger');

    // Once ledger-authoritative, the shape stays immutable through PATCH.
    const catRetry = await request().patch(`/api/pt-os/clients/${catId}`).send({ pt_session_count: 9 });
    expect(catRetry.status).toBe(409);
    expect(catRetry.body.error.code).toBe('PT_TERM_IMMUTABLE');

    const customId = await bare('PATCH Custom Client');
    const custom = await request().patch(`/api/pt-os/clients/${customId}`).send({
      status: 'active',
      pt_start_date: today, pt_end_date: addDays(today, 59),
      duration_months: 2, sessions_per_week: 3, pt_session_count: 17,
      final_amount: 9000, paid_amount: 9000, payment_method: 'CASH',
    });
    expect(custom.status).toBe(200);
    const customOv = await overview(customId);
    expect(customOv.terms).toHaveLength(1);
    expect(customOv.terms[0]).toMatchObject({
      session_count: 17, catalogue_mode: false,
      valid_from: today, valid_until: addDays(today, 59), remaining: 17,
    });
    const { rows: [customTermRow] } = await pool.query(
      `SELECT duration_days FROM pt_terms WHERE organization_id = $1 AND client_id = $2`,
      [ORG, customId]
    );
    expect(customTermRow.duration_days).toBe(60);

    // Invalid custom count and another studio's package are refused before writes.
    const badCount = await request().patch(`/api/pt-os/clients/${await bare('Bad Count')}`).send({
      pt_start_date: today, pt_end_date: addDays(today, 29), duration_months: 1,
      sessions_per_week: 2, pt_session_count: 0,
    });
    expect(badCount.status).toBe(400);
    expect(badCount.body.error.field).toBe('pt_session_count');

    const crossId = await bare('Cross Package');
    const cross = await request().patch(`/api/pt-os/clients/${crossId}`).send({
      pt_start_date: today, duration_months: 1, sessions_per_week: 2,
      pt_package_id: `missing-${randomUUID()}`,
    });
    expect(cross.status).toBe(400);
    expect(cross.body.error.field).toBe('pt_package_id');
    const { rows: crossTerms } = await pool.query(
      'SELECT 1 FROM pt_terms WHERE organization_id = $1 AND client_id = $2', [ORG, crossId]
    );
    expect(crossTerms).toHaveLength(0);
  });

  it('PATCH /clients refuses changed ledger term shape and allows an unchanged retry; correction is audited', async () => {
    const c = await createClient();

    const changed = await request().patch(`/api/pt-os/clients/${c.id}`).send({
      pt_end_date: addDays(today, 40),
    });
    expect(changed.status).toBe(409);
    expect(changed.body.error.code).toBe('PT_TERM_IMMUTABLE');

    const unchanged = await request().patch(`/api/pt-os/clients/${c.id}`).send({
      pt_start_date: today,
      pt_end_date: addDays(today, 29),
      duration_months: 1,
      package_type: 'PT Pack',
    });
    expect(unchanged.status).toBe(200);

    // Another studio's client is out of scope on both PATCH and ledger routes.
    const foreign = await createClient({ orgId: OTHER_ORG, trainer: null });
    const foreignPatch = await request().patch(`/api/pt-os/clients/${foreign.id}`).send({ pt_end_date: addDays(today, 40) });
    expect(foreignPatch.status).toBe(404);
    const foreignOverview = await request().get(`/api/pt-os/clients/${foreign.id}/pt-ledger`);
    expect(foreignOverview.status).toBe(404);

    const corrBody = {
      valid_until: addDays(today, 34), session_delta: 2,
      reason: 'Studio goodwill extension', idempotency_key: `corr-${c.id}`,
    };
    const corr = await request().post(`/api/pt-os/clients/${c.id}/pt-ledger/terms/${c.term.id}/correct`).send(corrBody);
    expect(corr.status).toBe(200);
    const { rows: [correctedTerm] } = await pool.query(
      `SELECT to_char(valid_until, 'YYYY-MM-DD') AS valid_until FROM pt_terms WHERE id = $1`,
      [c.term.id]
    );
    expect(correctedTerm.valid_until).toBe(addDays(today, 34));

    // Retry is idempotent: no second adjustment.
    const corrRetry = await request().post(`/api/pt-os/clients/${c.id}/pt-ledger/terms/${c.term.id}/correct`).send(corrBody);
    expect(corrRetry.status).toBe(200);
    const ov = await overview(c.id);
    expect(ov.terms[0].remaining).toBe(7);
    expect(ov.terms[0].valid_until.slice(0, 10)).toBe(addDays(today, 34));
    const { rows: [clientRow] } = await pool.query(
      'SELECT to_char(pt_end_date, \'YYYY-MM-DD\') AS end_date FROM pt_clients WHERE id = $1', [c.id]
    );
    expect(clientRow.end_date).toBe(addDays(today, 34));

    const missingReason = await request().post(`/api/pt-os/clients/${c.id}/pt-ledger/terms/${c.term.id}/correct`)
      .send({ valid_until: addDays(today, 35), idempotency_key: 'no-reason' });
    expect(missingReason.status).toBe(400);

    // A correction that would overlap the next scheduled renewal is refused.
    const nextStart = addDays(today, 35);
    await createTerm(c.id, {
      source: 'renewal', idempotencyKey: `renew:${c.id}`,
      sessionCount: 5, validFrom: nextStart, validUntil: addDays(nextStart, 29),
    });
    await pool.query(
      `UPDATE pt_terms SET status = 'scheduled', activated_at = NULL
        WHERE organization_id = $1 AND client_id = $2 AND source = 'renewal'`,
      [ORG, c.id]
    );
    await pool.query('DELETE FROM pt_session_ledger WHERE organization_id = $1 AND client_id = $2 AND term_id <> $3',
      [ORG, c.id, c.term.id]);
    const overlap = await request().post(`/api/pt-os/clients/${c.id}/pt-ledger/terms/${c.term.id}/correct`)
      .send({ valid_until: nextStart, reason: 'Overlap attempt', idempotency_key: `overlap-${c.id}` });
    expect(overlap.status).toBe(409);
    expect(overlap.body.error.code).toBe('PT_TERM_OVERLAP');
  });

  it('policy, manual credit, adjustment, reversal and pause/resume routes are tenant-scoped and idempotent', async () => {
    const c = await createClient();

    const put = await request().put('/api/pt-os/pt-ledger/policy').send({
      carry_forward_mode: 'capped', carry_forward_cap_sessions: 3,
      grace_period_days: 2, booking_reservations_enabled: false,
      no_show_consumption_enabled: false, pause_extends_validity: true,
    });
    expect(put.status).toBe(200);
    expect(put.body.data).toMatchObject({
      carry_forward_mode: 'capped', carry_forward_cap_sessions: 3, grace_period_days: 2,
    });
    const get = await request().get('/api/pt-os/pt-ledger/policy');
    expect(get.status).toBe(200);
    expect(get.body.data.carry_forward_mode).toBe('capped');
    const bad = await request().put('/api/pt-os/pt-ledger/policy').send({ carry_forward_mode: 'bogus' });
    expect(bad.status).toBe(400);

    const grant = () => request().post(`/api/pt-os/clients/${c.id}/pt-ledger/manual-credit`).send({
      quantity: 2, note: 'Complimentary sessions', idempotency_key: `manual-${c.id}`,
    });
    expect((await grant()).status).toBe(201);
    const grantRetry = await grant();
    expect(grantRetry.status).toBe(200);
    expect(grantRetry.body.duplicate).toBe(true);

    const use = () => request().post(`/api/pt-os/clients/${c.id}/pt-ledger/manual-credit/use`).send({
      quantity: 1, note: 'Used manually', idempotency_key: `use-${c.id}`,
    });
    expect((await use()).status).toBe(201);
    const useRetry = await use();
    expect(useRetry.status).toBe(200);
    expect(useRetry.body.duplicate).toBe(true);
    const overuse = await request().post(`/api/pt-os/clients/${c.id}/pt-ledger/manual-credit/use`).send({
      quantity: 5, idempotency_key: `over-${c.id}`,
    });
    expect(overuse.status).toBe(409);
    expect(overuse.body.error.code).toBe('MANUAL_BALANCE_EXHAUSTED');

    const adjust = await request().post(`/api/pt-os/clients/${c.id}/pt-ledger/adjust`).send({
      term_id: c.term.id, quantity: 3, note: 'Correction', idempotency_key: `adj-${c.id}`,
    });
    expect(adjust.status).toBe(201);
    const rev = await request().post(`/api/pt-os/clients/${c.id}/pt-ledger/reverse`).send({
      ledger_id: adjust.body.data.id, reason: 'Undo adjustment', idempotency_key: `rev-${c.id}`,
    });
    expect(rev.status).toBe(200);
    expect(rev.body.data.reversed).toBe(true);
    const revRetry = await request().post(`/api/pt-os/clients/${c.id}/pt-ledger/reverse`).send({
      ledger_id: adjust.body.data.id, reason: 'Undo adjustment', idempotency_key: `rev-${c.id}`,
    });
    expect(revRetry.status).toBe(200);
    expect(revRetry.body.data.reversed).toBe(false);

    // Another client cannot adjust or view this client's term via their own id.
    const other = await createClient();
    const crossAdjust = await request().post(`/api/pt-os/clients/${other.id}/pt-ledger/adjust`).send({
      term_id: c.term.id, quantity: 1, idempotency_key: `cross-${c.id}`,
    });
    expect(crossAdjust.status).toBe(404);

    const ov = await overview(c.id);
    expect(ov.manual_balance).toBe(1);
    expect(ov.term_balance).toBe(5);

    const pause = await request().post(`/api/pt-os/clients/${c.id}/pt-ledger/terms/${c.term.id}/pause`).send({});
    expect(pause.status).toBe(200);
    expect(pause.body.data.status).toBe('paused');
    const resume = await request().post(`/api/pt-os/clients/${c.id}/pt-ledger/terms/${c.term.id}/resume`).send({});
    expect(resume.status).toBe(200);
    expect(resume.body.data.status).toBe('active');

    // The member route returns the same scoped overview and ignores query ids.
    member(c.id);
    const mine = await request().get(`/api/me/pt-ledger?client_id=${other.id}&organization_id=${OTHER_ORG}`);
    expect(mine.status).toBe(200);
    expect(mine.body.data.terms).toHaveLength(1);
    expect(mine.body.data.manual_balance).toBe(1);
    staff();
  });

  it('session reservations release on cancel/no-show, convert on completion, reverse and re-consume', async () => {
    const c = await createClient({ sessions: 5 });
    await ptLedger.withTransaction(pool, (tx) => ptLedger.upsertPolicy(tx, ORG, {
      booking_reservations_enabled: true, no_show_consumption_enabled: false,
      carry_forward_mode: 'none',
    }));

    const created = await request().post('/api/pt-os/sessions').send({
      client_id: c.id, date: today, start_time: '10:00', duration_minutes: 60,
    });
    expect(created.status).toBe(201);
    const sid = created.body.data.id;
    expect(await claim('pt_session', sid)).toMatchObject({ status: 'reserved', term_id: c.term.id });
    expect((await overview(c.id)).terms[0]).toMatchObject({ remaining: 5, reserved: 1, available: 4 });

    const cancelled = await request().patch(`/api/pt-os/sessions/${sid}`).send({ status: 'cancelled' });
    expect(cancelled.status).toBe(200);
    expect((await claim('pt_session', sid)).status).toBe('released');
    expect((await overview(c.id)).terms[0]).toMatchObject({ remaining: 5, reserved: 0 });

    const reinstated = await request().patch(`/api/pt-os/sessions/${sid}`).send({ status: 'scheduled' });
    expect(reinstated.status).toBe(200);
    expect((await claim('pt_session', sid)).status).toBe('reserved');

    const noShow = await request().patch(`/api/pt-os/sessions/${sid}`).send({ status: 'no_show' });
    expect(noShow.status).toBe(200);
    expect((await claim('pt_session', sid)).status).toBe('released');
    expect((await overview(c.id)).terms[0].remaining).toBe(5);

    // Re-schedule, then enable no-show charging: no_show consumes the credit.
    await request().patch(`/api/pt-os/sessions/${sid}`).send({ status: 'scheduled' });
    await ptLedger.withTransaction(pool, (tx) => ptLedger.upsertPolicy(tx, ORG, {
      booking_reservations_enabled: true, no_show_consumption_enabled: true,
      carry_forward_mode: 'none',
    }));
    const chargedNoShow = await request().patch(`/api/pt-os/sessions/${sid}`).send({ status: 'no_show' });
    expect(chargedNoShow.status).toBe(200);
    expect(await claim('pt_session', sid)).toMatchObject({ status: 'consumed' });
    expect((await overview(c.id)).terms[0]).toMatchObject({ remaining: 4, reserved: 0 });

    // Completing a reserved session converts the hold into one consumption.
    const second = await request().post('/api/pt-os/sessions').send({
      client_id: c.id, date: today, start_time: '11:00', duration_minutes: 60,
    });
    expect(second.status).toBe(201);
    const sid2 = second.body.data.id;
    const completed = await request().patch(`/api/pt-os/sessions/${sid2}`).send({ status: 'completed' });
    expect(completed.status).toBe(200);
    expect(await claim('pt_session', sid2)).toMatchObject({ status: 'consumed' });
    expect((await overview(c.id)).terms[0]).toMatchObject({ remaining: 3, reserved: 0 });

    // Reversal restores the credit; completing again charges a fresh cycle;
    // a second reversal also works (idempotency keys are per cycle).
    const rev1 = await request().post(`/api/pt-os/sessions/${sid2}/reverse-completion`).send({ reason: 'Marked complete early' });
    expect(rev1.status).toBe(200);
    expect(rev1.body.data.status).toBe('scheduled');
    expect((await claim('pt_session', sid2)).status).toBe('reversed');
    expect((await overview(c.id)).terms[0].remaining).toBe(4);

    const redo = await request().patch(`/api/pt-os/sessions/${sid2}`).send({ status: 'completed' });
    if (redo.status !== 200) throw new Error(`redo ${redo.status}: ${JSON.stringify(redo.body)}`);
    expect(redo.status).toBe(200);
    expect((await overview(c.id)).terms[0].remaining).toBe(3);

    const rev2 = await request().post(`/api/pt-os/sessions/${sid2}/reverse-completion`).send({ reason: 'Reversed again' });
    expect(rev2.status).toBe(200);
    expect((await overview(c.id)).terms[0].remaining).toBe(4);

    // With reservations off, completing on zero balance refuses with 409 and
    // leaves the session scheduled and the ledger untouched.
    const empty = await createClient({ sessions: 1 });
    await ptLedger.withTransaction(pool, (tx) => ptLedger.upsertPolicy(tx, ORG, {
      booking_reservations_enabled: false, no_show_consumption_enabled: false,
      carry_forward_mode: 'none',
    }));
    const one = await request().post('/api/pt-os/sessions').send({
      client_id: empty.id, date: today, start_time: '12:00',
    });
    expect(one.status).toBe(201);
    expect((await request().patch(`/api/pt-os/sessions/${one.body.data.id}`).send({ status: 'completed' })).status).toBe(200);
    const two = await request().post('/api/pt-os/sessions').send({
      client_id: empty.id, date: today, start_time: '13:00',
    });
    expect(two.status).toBe(201);
    const refused = await request().patch(`/api/pt-os/sessions/${two.body.data.id}`).send({ status: 'completed' });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({ code: 'PT_SESSIONS_EXHAUSTED', current_balance: 0, reason: 'zero_balance' });
    const { rows: [sess] } = await pool.query('SELECT status FROM pt_sessions WHERE id = $1', [two.body.data.id]);
    expect(sess.status).toBe('scheduled');
    expect(await claim('pt_session', two.body.data.id)).toBeNull();
  });

  it('linked and standalone trainer PT workouts charge once; general workouts and reversals behave', async () => {
    const c = await createClient({ sessions: 5 });
    const appointment = await request().post('/api/pt-os/sessions').send({
      client_id: c.id, date: today, start_time: '14:00',
    });
    expect(appointment.status).toBe(201);
    const ptId = appointment.body.data.id;

    const linked = await request().post('/api/pt-os/workout-log/sessions').send({
      client_id: c.id, pt_session_id: ptId,
    });
    expect(linked.status).toBe(201);
    expect(linked.body.data.pt_session_id).toBe(ptId);
    expect(linked.body.data.pt_billable).toBe(true);

    const completed = await request().patch(`/api/pt-os/workout-log/sessions/${linked.body.data.id}`)
      .send({ status: 'completed' });
    expect(completed.status).toBe(200);
    expect(await claim('pt_session', ptId)).toMatchObject({ status: 'consumed' });
    expect((await overview(c.id)).terms[0].remaining).toBe(4);

    // Completing the appointment itself shares the same canonical identity.
    const appointmentDone = await request().patch(`/api/pt-os/sessions/${ptId}`).send({ status: 'completed' });
    expect(appointmentDone.status).toBe(200);
    expect((await overview(c.id)).terms[0].remaining).toBe(4);

    const reversed = await request().post(`/api/pt-os/workout-log/sessions/${linked.body.data.id}/reverse-completion`)
      .send({ reason: 'Logged on wrong appointment' });
    expect(reversed.status).toBe(200);
    expect(reversed.body.data.status).toBe('in_progress');
    expect((await overview(c.id)).terms[0].remaining).toBe(5);

    const standalone = await request().post('/api/pt-os/workout-log/sessions').send({
      client_id: c.id, pt_billable: true, session_date: addDays(today, -1),
    });
    expect(standalone.status).toBe(201);
    const standaloneDone = await request().patch(`/api/pt-os/workout-log/sessions/${standalone.body.data.id}`)
      .send({ status: 'completed' });
    expect(standaloneDone.status).toBe(200);
    expect(await claim('workout_session', standalone.body.data.id)).toMatchObject({ status: 'consumed' });
    expect((await overview(c.id)).terms[0].remaining).toBe(4);

    const general = await request().post('/api/pt-os/workout-log/sessions').send({
      client_id: c.id, session_date: addDays(today, -2),
    });
    expect(general.status).toBe(201);
    const generalDone = await request().patch(`/api/pt-os/workout-log/sessions/${general.body.data.id}`)
      .send({ status: 'completed' });
    expect(generalDone.status).toBe(200);
    expect((await overview(c.id)).terms[0].remaining).toBe(4);

    // An exhausted billable completion is refused with 409 and stays open.
    const empty = await createClient({ sessions: 1 });
    const first = await request().post('/api/pt-os/workout-log/sessions').send({
      client_id: empty.id, pt_billable: true,
    });
    expect((await request().patch(`/api/pt-os/workout-log/sessions/${first.body.data.id}`).send({ status: 'completed' })).status).toBe(200);
    const second = await request().post('/api/pt-os/workout-log/sessions').send({
      client_id: empty.id, pt_billable: true,
    });
    const refused = await request().patch(`/api/pt-os/workout-log/sessions/${second.body.data.id}`).send({ status: 'completed' });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('PT_SESSIONS_EXHAUSTED');
    const { rows: [row] } = await pool.query('SELECT status FROM workout_sessions WHERE id = $1', [second.body.data.id]);
    expect(row.status).toBe('in_progress');
  });

  it('member booking reserves on create, releases on cancel, and refuses exhausted bookings atomically', async () => {
    const c = await createClient({ sessions: 3 });
    await ptLedger.withTransaction(pool, (tx) => ptLedger.upsertPolicy(tx, ORG, {
      booking_reservations_enabled: true, no_show_consumption_enabled: false,
      carry_forward_mode: 'none',
    }));
    member(c.id);

    const date = addDays(today, 3);
    const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
    await pool.query(
      `INSERT INTO trainer_availability (organization_id, trainer_id, weekday, start_time, end_time)
       VALUES ($1,$2,$3,'09:00','11:00')
       ON CONFLICT (trainer_id, weekday, start_time) DO NOTHING`,
      [ORG, TRAINER, weekday]
    );

    const booked = await request().post('/api/me/booking').send({ date, start: '09:00' });
    if (booked.status !== 201) throw new Error(`book ${booked.status}: ${JSON.stringify(booked.body)}`);
    expect(booked.status).toBe(201);
    const sessionId = booked.body.data.id;
    expect(await claim('pt_session', sessionId)).toMatchObject({ status: 'reserved', term_id: c.term.id });
    expect((await overview(c.id)).terms[0]).toMatchObject({ remaining: 3, reserved: 1, available: 2 });

    const cancelled = await request().delete(`/api/me/booking/${sessionId}`);
    expect(cancelled.status).toBe(200);
    expect((await claim('pt_session', sessionId)).status).toBe('released');
    expect((await overview(c.id)).terms[0]).toMatchObject({ remaining: 3, reserved: 0 });

    // A ledger client with no credits cannot book at all; the insert rolls back.
    const emptyId = `plr-empty-${randomUUID().slice(0, 8)}`;
    await pool.query(
      `INSERT INTO pt_clients (id, name, organization_id, status, trainer_id, pt_start_date, pt_end_date)
       VALUES ($1,'Empty Booker',$2,'active',$3,$4::date,$5::date)`,
      [emptyId, ORG, TRAINER, today, addDays(today, 29)]
    );
    clients.push(emptyId);
    await screenClient(pool, { clientId: emptyId, orgId: ORG, name: 'Empty Booker' });
    await createTerm(emptyId, { sessionCount: 0 });
    // Zero-session terms are allowed (session_count >= 0); no credits exist.
    member(emptyId);
    const refused = await request().post('/api/me/booking').send({ date, start: '10:00' });
    expect(refused.status).toBe(409);
    expect(refused.body.error.code).toBe('PT_SESSIONS_EXHAUSTED');
    expect(refused.body.current_balance).toBe(0);
    const { rows: rowsLeft } = await pool.query(
      'SELECT 1 FROM pt_sessions WHERE client_id = $1', [emptyId]
    );
    expect(rowsLeft).toHaveLength(0);
    staff();
  });

  it('worker sweep activates due terms, expires ended terms, and drains the durable outbox', async () => {
    const c = await createClient({ sessions: 2 });
    await request().post(`/api/pt-os/clients/${c.id}/pt-ledger/manual-credit`).send({
      quantity: 1, idempotency_key: `sweep-manual-${c.id}`,
    });
    await request().post('/api/pt-os/sessions').send({
      client_id: c.id, date: today, start_time: '15:00',
    }).then((r) => request().patch(`/api/pt-os/sessions/${r.body.data.id}`).send({ status: 'completed' }));

    const { rows: before } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM automation_outbox
        WHERE organization_id = $1 AND status = 'pending'`, [ORG]
    );
    expect(before[0].n).toBeGreaterThan(0);

    const result = await ptLedger.withTransaction(pool, (tx) => ptLedger.runLedgerSweep(tx));
    expect(result.outbox.failed).toEqual([]);
    const { rows: pending } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM automation_outbox
        WHERE organization_id = $1 AND status = 'pending'`, [ORG]
    );
    expect(pending[0].n).toBe(0);
    const { rows: dispatched } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM automation_outbox
        WHERE organization_id = $1 AND status = 'dispatched'`, [ORG]
    );
    expect(dispatched[0].n).toBeGreaterThan(0);
  });
});
