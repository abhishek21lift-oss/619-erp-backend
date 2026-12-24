'use strict';
// PT session ledger against a real migrated database (migration 311).
// Covers acceptance scenarios A–J and the core ledger invariants.

const { Pool } = require('pg');
const { randomUUID } = require('crypto');

const DB_URL = process.env.RLS_TEST_DATABASE_URL;
const describeIf = DB_URL ? describe : describe.skip;

if (process.env.CI && !DB_URL) {
  describe('PT session ledger, against a real database', () => {
    it('has a database to run against', () => {
      throw new Error('RLS_TEST_DATABASE_URL is not set in CI — the PT ledger proof would skip.');
    });
  });
}

jest.setTimeout(30000);

const svc = require('../modules/pt-os/pt-ledger.service');
const { today: studioToday } = require('../lib/appTime');
const { collectReconciliation } = require('../../scripts/pt-ledger-reconcile');

const ORG = randomUUID();
const ORG_OTHER = randomUUID();
const ALL_ORGS = [ORG, ORG_OTHER];
const ORGS = [{ id: ORG, name: 'Ledger Proof Studio', slug: `ledger-proof-${ORG.slice(0, 8)}` },
  { id: ORG_OTHER, name: 'Other Studio', slug: `ledger-other-${ORG_OTHER.slice(0, 8)}` }];

const today = studioToday();
const addDays = (d, n) => svc.addDaysIso(d, n);

describeIf('PT session ledger, against a real database', () => {
  let pool;

  async function tx(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function newClient(orgId = ORG) {
    const id = `pl-${randomUUID().slice(0, 12)}`;
    await pool.query(
      `INSERT INTO pt_clients (id, name, organization_id, status) VALUES ($1, 'Ledger Client', $2, 'active')`,
      [id, orgId]
    );
    return id;
  }

  async function createTerm(clientId, over = {}, db = pool) {
    const start = over.startDate || today;
    const days = over.durationDays ?? 30;
    return svc.createEnrollmentTerm(db, {
      orgId: ORG,
      clientId,
      packageName: 'PT catalogue',
      catalogueMode: true,
      sessionCount: over.sessionCount ?? 10,
      durationDays: days,
      startDate: start,
      endDate: over.endDate || addDays(start, days - 1),
      baseAmount: 9000,
      finalAmount: 9000,
      source: over.source || 'enrollment',
      idempotencyKey: over.idempotencyKey || `enrollment:${clientId}`,
      ...over,
    });
  }

  async function term(id) {
    const { rows } = await pool.query(
      `SELECT id, status, session_count, duration_days, catalogue_mode, source,
              to_char(valid_from, 'YYYY-MM-DD') AS valid_from,
              to_char(valid_until, 'YYYY-MM-DD') AS valid_until
         FROM pt_terms WHERE id = $1`, [id]);
    return rows[0];
  }

  async function ledgerRows(clientId, extraWhere = '') {
    const { rows } = await pool.query(
      `SELECT id, term_id, entry_type, quantity, source_type, source_id, idempotency_key,
              reverses_ledger_id
         FROM pt_session_ledger
        WHERE organization_id = $1 AND client_id = $2 ${extraWhere}
        ORDER BY created_at, id`, [ORG, clientId]);
    return rows;
  }

  async function balance(clientId, db = pool) {
    return svc.getBalanceSummary(db, { orgId: ORG, clientId });
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: DB_URL, max: 10 });
    for (const o of ORGS) {
      await pool.query(
        'INSERT INTO organizations (id, name, slug) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING',
        [o.id, o.name, o.slug]
      );
    }
  });

  beforeEach(async () => {
    await pool.query('DELETE FROM pt_balance_policies WHERE organization_id = ANY($1)', [ALL_ORGS]);
  });

  afterAll(async () => {
    // Throwaway test database cleanup: the append-only trigger allows only FK
    // cascades, and reversal FKs are RESTRICT, so clear test rows explicitly.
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
    await pool.query('DELETE FROM session_balance WHERE organization_id = ANY($1)', [ALL_ORGS]);
    await pool.query('DELETE FROM pt_clients WHERE organization_id = ANY($1)', [ALL_ORGS]);
    await pool.query('DELETE FROM organizations WHERE id = ANY($1)', [ALL_ORGS]);
    await pool.end();
  });

  it('A: catalogue enrolment grants exactly the snapshot and is idempotent', async () => {
    const c = await newClient();
    const first = await tx((_db) => createTerm(c, {
      packageId: 'pkg-36-90', sessionCount: 36, durationDays: 90,
      startDate: today, endDate: addDays(today, 89),
    }));
    expect(first.created).toBe(true);
    expect(first.term.session_count).toBe(36);
    expect(first.term.duration_days).toBe(90);

    const t = await term(first.term.id);
    expect(t.catalogue_mode).toBe(true);
    expect(t.valid_from).toBe(today);
    expect(t.valid_until).toBe(addDays(today, 89)); // 90 inclusive calendar days
    expect(t.session_count).toBe(36);

    const rows = await ledgerRows(c);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ entry_type: 'grant', quantity: 36, term_id: t.id });
    expect((await balance(c)).term_balance).toBe(36);

    // Retrying enrolment/approval/activation must not add a second grant.
    for (let i = 0; i < 5; i += 1) {
      const retry = await tx((_db) => createTerm(c, {
        sessionCount: 36, durationDays: 90, startDate: today, endDate: addDays(today, 89),
      }));
      expect(retry.duplicate).toBe(true);
    }
    expect(await ledgerRows(c)).toHaveLength(1);
    expect((await balance(c)).term_balance).toBe(36);
  });

  it('B/C/D: one eligible completion deducts once; retries and the linked workout do not', async () => {
    const c = await newClient();
    await tx((_db) => createTerm(c, { sessionCount: 36, durationDays: 90 }));

    const done = await tx((db) => svc.consumeEvent(db, {
      orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `sess-${c}`, today,
    }));
    expect(done).toMatchObject({ consumed: true, remaining: 35, duplicate: false });
    expect((await balance(c)).term_balance).toBe(35);

    const retries = await Promise.all(Array.from({ length: 5 }, () => tx((db) => svc.consumeEvent(db, {
      orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `sess-${c}`, today,
    }))));
    for (const r of retries) expect(r).toMatchObject({ consumed: false, duplicate: true });

    // The linked workout completion uses the appointment's canonical identity.
    const linked = await tx((db) => svc.consumeEvent(db, {
      orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `sess-${c}`, today,
    }));
    expect(linked).toMatchObject({ consumed: false, duplicate: true });
    expect(await ledgerRows(c, "AND entry_type = 'consumption'")).toHaveLength(1);
    expect((await balance(c)).term_balance).toBe(35);
  });

  it('E: reversing a completion restores the credit once with a reversal entry', async () => {
    const c = await newClient();
    await tx((_db) => createTerm(c, { sessionCount: 36, durationDays: 90 }));
    await tx((db) => svc.consumeEvent(db, {
      orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `rev-${c}`, today,
    }));
    expect((await balance(c)).term_balance).toBe(35);

    const rev = await tx((db) => svc.reverseEvent(db, {
      orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `rev-${c}`,
      reason: 'Trainer marked complete by mistake', actorId: 'trainer-1',
    }));
    expect(rev.reversed).toBe(true);
    expect((await balance(c)).term_balance).toBe(36);

    const again = await tx((db) => svc.reverseEvent(db, {
      orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `rev-${c}`,
    }));
    expect(again).toMatchObject({ reversed: false, duplicate: true });

    const rows = await ledgerRows(c);
    const consumption = rows.find((r) => r.entry_type === 'consumption');
    const reversal = rows.find((r) => r.entry_type === 'reversal');
    expect(consumption.quantity).toBe(-1);
    expect(reversal.quantity).toBe(1);
    expect(reversal.reverses_ledger_id).toBe(consumption.id);

    const { rows: claim } = await pool.query(
      `SELECT status, ledger_id, reversal_ledger_id FROM session_balance_consumptions
        WHERE organization_id = $1 AND source_type = 'pt_session' AND source_id = $2`,
      [ORG, `rev-${c}`]
    );
    expect(claim[0]).toMatchObject({ status: 'reversed', ledger_id: consumption.id, reversal_ledger_id: reversal.id });

    // The reversed event id is not consumed again by a retry.
    const retry = await tx((db) => svc.consumeEvent(db, {
      orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `rev-${c}`, today,
    }));
    expect(retry).toMatchObject({ consumed: false, duplicate: true, reversed: true });
    expect((await balance(c)).term_balance).toBe(36);
  });

  it('F: overlapping enrolments are rejected atomically, including concurrently', async () => {
    const c = await newClient();
    await tx((_db) => createTerm(c, { sessionCount: 10, durationDays: 30 }));

    await expect(tx((_db) => createTerm(c, {
      sessionCount: 10, durationDays: 10, idempotencyKey: `overlap:${c}`,
      startDate: today, endDate: addDays(today, 9),
    }))).rejects.toMatchObject({ code: 'PT_TERM_OVERLAP', status: 409 });
    expect((await ledgerRows(c))).toHaveLength(1);

    const c2 = await newClient();
    const results = await Promise.allSettled([
      tx((_db) => createTerm(c2, {
        sessionCount: 5, durationDays: 10, idempotencyKey: `race-a:${c2}`,
        startDate: today, endDate: addDays(today, 9),
      })),
      tx((_db) => createTerm(c2, {
        sessionCount: 5, durationDays: 10, idempotencyKey: `race-b:${c2}`,
        startDate: today, endDate: addDays(today, 9),
      })),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason.code).toBe('PT_TERM_OVERLAP');
    const { rows: count } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM pt_terms WHERE organization_id = $1 AND client_id = $2`,
      [ORG, c2]
    );
    expect(count[0].n).toBe(1);
  });

  it('G: renewal during an active term is scheduled and carry-forward happens once at activation', async () => {
    const c = await newClient();
    await tx((db) => svc.upsertPolicy(db, ORG, {
      carry_forward_mode: 'capped', carry_forward_cap_sessions: 5,
    }));
    const old = await tx((_db) => createTerm(c, { sessionCount: 10, durationDays: 30 }));
    expect(old.created).toBe(true);
    await tx((db) => svc.consumeEvent(db, { orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `old-${c}`, today }));
    await tx((db) => svc.consumeEvent(db, { orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `old2-${c}`, today }));
    expect(await svc.termBalance(pool, { orgId: ORG, clientId: c, termId: old.term.id })).toBe(8);

    const renewal = await tx((_db) => createTerm(c, {
      source: 'renewal', sessionCount: 12, durationDays: 10, startDate: today,
      endDate: addDays(today, 9), idempotencyKey: `renewal:${c}`,
    }));
    expect(renewal.created).toBe(true);
    expect(renewal.term.status).toBe('scheduled');
    const renewalStart = addDays(today, 30); // old valid_until + 1 day
    const renewalTerm = await term(renewal.term.id);
    expect(renewalTerm.valid_from).toBe(renewalStart);
    expect(renewalTerm.valid_until).toBe(addDays(renewalStart, 9));
    expect(await svc.termBalance(pool, { orgId: ORG, clientId: c, termId: renewal.term.id })).toBe(0);
    expect((await ledgerRows(c, `AND term_id = '${renewal.term.id}'`))).toHaveLength(0);

    // Duplicate background sweeps must not duplicate the grant/carry-forward.
    const [sweep1, sweep2] = await Promise.all([
      tx((db) => svc.runTermSweep(db, { orgId: ORG, today: renewalStart })),
      tx((db) => svc.runTermSweep(db, { orgId: ORG, today: renewalStart })),
    ]);
    expect(sweep1.activated + sweep2.activated).toBe(1);
    const anActivated = await term(renewal.term.id);
    expect(anActivated.status).toBe('active');

    const newRows = await ledgerRows(c, `AND term_id = '${renewal.term.id}'`);
    expect(newRows.filter((r) => r.entry_type === 'grant')).toHaveLength(1);
    expect(newRows.filter((r) => r.entry_type === 'grant')[0].quantity).toBe(12);
    expect(newRows.filter((r) => r.entry_type === 'carry_forward')).toHaveLength(1);
    expect(newRows.filter((r) => r.entry_type === 'carry_forward')[0].quantity).toBe(5);
    const oldRows = await ledgerRows(c, `AND term_id = '${old.term.id}'`);
    const carryOut = oldRows.filter((r) => r.entry_type === 'adjustment' && r.idempotency_key === `carry_out:${renewal.term.id}`);
    expect(carryOut).toHaveLength(1);
    expect(carryOut[0].quantity).toBe(-5);

    expect(await svc.termBalance(pool, { orgId: ORG, clientId: c, termId: old.term.id })).toBe(3);
    expect(await svc.termBalance(pool, { orgId: ORG, clientId: c, termId: renewal.term.id })).toBe(17);
    // Total effective credits = 10 granted - 2 consumed + 12 purchased = 20.
    expect(3 + 17).toBe(20);

    const extraSweep = await tx((db) => svc.runTermSweep(db, { orgId: ORG, today: renewalStart }));
    expect(extraSweep.activated).toBe(0);
    expect(await svc.termBalance(pool, { orgId: ORG, clientId: c, termId: renewal.term.id })).toBe(17);
  });

  it('I: two simultaneous completions cannot consume the last available session', async () => {
    const c = await newClient();
    await tx((_db) => createTerm(c, { sessionCount: 1, durationDays: 10 }));
    const results = await Promise.allSettled([
      tx((db) => svc.consumeEvent(db, { orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `race1-${c}`, today })),
      tx((db) => svc.consumeEvent(db, { orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `race2-${c}`, today })),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(fulfilled[0].value).toMatchObject({ consumed: true, remaining: 0 });
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({
      code: 'PT_SESSIONS_EXHAUSTED', status: 409, current_balance: 0, reason: 'zero_balance',
    });
    expect((await balance(c)).term_balance).toBe(0);
    expect(await ledgerRows(c, "AND entry_type = 'consumption'")).toHaveLength(1);

    // Concurrent duplicate completion of the same source deducts once, best effort.
    const c2 = await newClient();
    await tx((_db) => createTerm(c2, { sessionCount: 5, durationDays: 10 }));
    const dupes = await Promise.all(Array.from({ length: 5 }, () => tx((db) => svc.consumeEvent(db, {
      orgId: ORG, clientId: c2, sourceType: 'pt_session', sourceId: `dupe-${c2}`, today,
    }))));
    expect(dupes.filter((r) => r.consumed)).toHaveLength(1);
    expect(dupes.filter((r) => r.duplicate)).toHaveLength(4);
    expect((await balance(c2)).term_balance).toBe(4);
  });

  it('H: manual credits are a separate bucket and are never auto-consumed', async () => {
    const c = await newClient();
    const created = await tx((_db) => createTerm(c, { sessionCount: 2, durationDays: 30 }));
    await tx((db) => svc.grantManualCredit(db, {
      orgId: ORG, clientId: c, quantity: 3, validUntil: addDays(today, 30),
      idempotencyKey: `manual:${c}`, note: 'Goodwill', actorId: 'trainer-1',
    }));
    await tx((db) => svc.useManualCredit(db, {
      orgId: ORG, clientId: c, quantity: 1, idempotencyKey: `manual-use:${c}`, today,
    }));
    expect(await svc.manualBalance(pool, { orgId: ORG, clientId: c, today })).toBe(2);
    expect(await svc.termBalance(pool, { orgId: ORG, clientId: c, termId: created.term.id })).toBe(2);

    await tx((db) => svc.consumeEvent(db, { orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `h1-${c}`, today }));
    await tx((db) => svc.consumeEvent(db, { orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `h2-${c}`, today }));
    expect(await svc.manualBalance(pool, { orgId: ORG, clientId: c, today })).toBe(2);

    await expect(tx((db) => svc.consumeEvent(db, {
      orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `h3-${c}`, today,
    }))).rejects.toMatchObject({ code: 'PT_SESSIONS_EXHAUSTED', current_balance: 0, reason: 'zero_balance' });
    expect(await svc.manualBalance(pool, { orgId: ORG, clientId: c, today })).toBe(2);

    await expect(tx((db) => svc.adjustCredit(db, {
      orgId: ORG, clientId: c, quantity: -5, idempotencyKey: `adj-neg:${c}`, today,
    }))).rejects.toMatchObject({ code: 'NEGATIVE_BALANCE' });

    const expired = await newClient();
    await tx((db) => svc.grantManualCredit(db, {
      orgId: ORG, clientId: expired, quantity: 4, validUntil: addDays(today, -1),
      idempotencyKey: `manual-exp:${expired}`,
    }));
    expect(await svc.manualBalance(pool, { orgId: ORG, clientId: expired, today })).toBe(0);
  });

  it('expiry closes ended terms without grants; grace period is distinct and configurable', async () => {
    const c = await newClient();
    const oldStart = addDays(today, -20);
    const old = await tx((_db) => createTerm(c, {
      sessionCount: 2, durationDays: 10, startDate: oldStart, endDate: addDays(oldStart, 9),
    }));
    expect(old.term.status).toBe('expired'); // historical window: no grant
    expect(await svc.termBalance(pool, { orgId: ORG, clientId: c, termId: old.term.id })).toBe(0);

    const c2 = await newClient();
    const start = today;
    const end = addDays(start, 4);
    await tx((db) => svc.upsertPolicy(db, ORG, { grace_period_days: 3 }));
    const active = await tx((_db) => createTerm(c2, {
      sessionCount: 1, durationDays: 5, startDate: start, endDate: end,
    }));
    expect(active.term.status).toBe('active');
    expect(await svc.termBalance(pool, { orgId: ORG, clientId: c2, termId: active.term.id })).toBe(1);

    const afterEnd = addDays(start, 5);
    const expiredCount = await tx((db) => svc.expireEndedTerms(db, { orgId: ORG, today: afterEnd }));
    expect(expiredCount).toBeGreaterThanOrEqual(1);
    expect((await term(active.term.id)).status).toBe('expired');

    // 2 days after the final valid day: still inside the 3-day grace window.
    const consumed = await tx((db) => svc.consumeEvent(db, {
      orgId: ORG, clientId: c2, sourceType: 'pt_session', sourceId: `grace-${c2}`,
      today: addDays(end, 2),
    }));
    expect(consumed).toMatchObject({ consumed: true, remaining: 0 });

    // Without grace, the same expired term is not eligible.
    const c3 = await newClient();
    await tx((db) => db.query('DELETE FROM pt_balance_policies WHERE organization_id = $1', [ORG]));
    const noGrace = await tx((_db) => createTerm(c3, {
      sessionCount: 1, durationDays: 5, startDate: start, endDate: end,
    }));
    await tx((db) => svc.expireEndedTerms(db, { orgId: ORG, today: afterEnd }));
    await expect(tx((db) => svc.consumeEvent(db, {
      orgId: ORG, clientId: c3, sourceType: 'pt_session', sourceId: `nograce-${c3}`,
      today: addDays(end, 2),
    }))).rejects.toMatchObject({ code: 'PT_SESSIONS_EXHAUSTED', reason: 'no_active_term' });
    expect((await term(noGrace.term.id)).status).toBe('expired');
  });

  it('pause/resume extends validity only when the policy allows it and preserves snapshot immutability', async () => {
    const c = await newClient();
    await tx((db) => svc.upsertPolicy(db, ORG, { pause_extends_validity: true }));
    const created = await tx((_db) => createTerm(c, { sessionCount: 4, durationDays: 10 }));
    const t0 = await term(created.term.id);
    const paused = await tx((db) => svc.pauseTerm(db, {
      orgId: ORG, clientId: c, termId: created.term.id, actorId: 'trainer-1',
    }));
    expect(paused.status).toBe('paused');
    const resumed = await tx((db) => svc.resumeTerm(db, {
      orgId: ORG, clientId: c, termId: created.term.id, today: addDays(today, 2),
    }));
    expect(resumed.status).toBe('active');
    expect(resumed.pause_extended_days).toBe(2);
    expect((await term(created.term.id)).valid_until).toBe(addDays(t0.valid_until, 2));

    // Snapshot fields cannot be changed, by anyone.
    await expect(pool.query('UPDATE pt_terms SET session_count = 999 WHERE id = $1', [created.term.id]))
      .rejects.toThrow(/immutable/);
    // Ledger rows are append-only.
    const grant = (await ledgerRows(c))[0];
    await expect(pool.query('UPDATE pt_session_ledger SET quantity = 99 WHERE id = $1', [grant.id]))
      .rejects.toThrow(/append-only/);
    await expect(pool.query('DELETE FROM pt_session_ledger WHERE id = $1', [grant.id]))
      .rejects.toThrow(/append-only/);
  });

  it('G/H transition: terms with manual credits only never auto-consume and legacy authority stays legacy', async () => {
    const c = await newClient();
    // A legacy term-managed balance with no pt_terms is legacy-authoritative.
    await pool.query(
      `INSERT INTO session_balance (organization_id, client_id, total_sessions, used_sessions,
                                    package_name, start_date, end_date, status, term_managed)
       VALUES ($1,$2,5,1,'Legacy', $3::date, $4::date, 'active', TRUE)`,
      [ORG, c, today, addDays(today, 30)]
    );
    const authority = await svc.authorityFor(pool, { orgId: ORG, clientId: c });
    expect(authority).toBe('legacy');
    const skipped = await tx((db) => svc.consumeEvent(db, {
      orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `legacy-${c}`, today,
    }));
    expect(skipped).toMatchObject({ consumed: false, skipped: true, authority: 'legacy' });
    const { rows: sb } = await pool.query(
      'SELECT used_sessions FROM session_balance WHERE organization_id = $1 AND client_id = $2', [ORG, c]
    );
    expect(sb[0].used_sessions).toBe(1);
  });

  it('J: a service call scoped to another studio cannot read or change this client', async () => {
    const c = await newClient();
    await tx((_db) => createTerm(c, { sessionCount: 3, durationDays: 30 }));
    const other = await newClient(ORG_OTHER);
    const out = await tx((db) => svc.consumeEvent(db, {
      orgId: ORG_OTHER, clientId: c, sourceType: 'pt_session', sourceId: `cross-${c}`, today,
    }));
    expect(out).toMatchObject({ consumed: false, skipped: true });
    expect((await balance(c)).term_balance).toBe(3);
    // The other studio's client is untouched and separate.
    expect((await balance(other)).authority).toBe('unknown');
    const { rows } = await pool.query(
      `SELECT COUNT(*)::int AS n FROM pt_session_ledger WHERE organization_id = $1 AND source_id = $2`,
      [ORG_OTHER, `cross-${c}`]
    );
    expect(rows[0].n).toBe(0);
  });

  it('reservation lifecycle: reserve holds credit, release frees it, completion converts once', async () => {
    await tx((db) => svc.upsertPolicy(db, ORG, { booking_reservations_enabled: true }));
    const c = await newClient();
    const created = await tx((_db) => createTerm(c, { sessionCount: 1, durationDays: 10 }));

    const r1 = await tx((db) => svc.reserveForBooking(db, {
      orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `hold-${c}`, today,
    }));
    expect(r1).toMatchObject({ reserved: true, term_id: created.term.id, duplicate: false });
    // Reserved credit is not available to another booking or completion.
    await expect(tx((db) => svc.reserveForBooking(db, {
      orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `hold2-${c}`, today,
    }))).rejects.toMatchObject({ code: 'PT_SESSIONS_EXHAUSTED' });
    await expect(tx((db) => svc.consumeEvent(db, {
      orgId: ORG, clientId: c, sourceType: 'workout_session', sourceId: `other-${c}`, today,
    }))).rejects.toMatchObject({ code: 'PT_SESSIONS_EXHAUSTED' });

    expect(await tx((db) => svc.releaseReservation(db, {
      orgId: ORG, sourceType: 'pt_session', sourceId: `hold-${c}`,
    }))).toBe(true);
    expect(await tx((db) => svc.releaseReservation(db, {
      orgId: ORG, sourceType: 'pt_session', sourceId: `hold-${c}`,
    }))).toBe(false);

    const r2 = await tx((db) => svc.reserveForBooking(db, {
      orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `hold2-${c}`, today,
    }));
    expect(r2).toMatchObject({ reserved: true, duplicate: false });
    const converted = await tx((db) => svc.consumeEvent(db, {
      orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `hold2-${c}`, today,
    }));
    expect(converted).toMatchObject({ consumed: true, remaining: 0, duplicate: false });
    const retry = await tx((db) => svc.consumeEvent(db, {
      orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `hold2-${c}`, today,
    }));
    expect(retry).toMatchObject({ consumed: false, duplicate: true });
    expect(await ledgerRows(c, "AND entry_type = 'consumption'")).toHaveLength(1);
    const { rows: claim } = await pool.query(
      `SELECT status, term_id FROM session_balance_consumptions
        WHERE organization_id = $1 AND source_type = 'pt_session' AND source_id = $2`,
      [ORG, `hold2-${c}`]
    );
    expect(claim[0]).toMatchObject({ status: 'consumed', term_id: created.term.id });
  });

  it('manual credit use/adjust/reverse are idempotent on retry and isolated by key', async () => {
    const c = await newClient();
    const grant = await tx((db) => svc.grantManualCredit(db, {
      orgId: ORG, clientId: c, quantity: 1, idempotencyKey: `g1:${c}`,
    }));
    expect(grant.quantity).toBe(1);
    expect(await tx((db) => svc.grantManualCredit(db, {
      orgId: ORG, clientId: c, quantity: 1, idempotencyKey: `g1:${c}`,
    }))).toBeNull();

    const used = await tx((db) => svc.useManualCredit(db, {
      orgId: ORG, clientId: c, quantity: 1, idempotencyKey: `u1:${c}`, today,
    }));
    expect(used.quantity).toBe(-1);
    // Retrying after the balance reached zero is a duplicate, not an error.
    expect(await tx((db) => svc.useManualCredit(db, {
      orgId: ORG, clientId: c, quantity: 1, idempotencyKey: `u1:${c}`, today,
    }))).toBeNull();
    expect(await svc.manualBalance(pool, { orgId: ORG, clientId: c, today })).toBe(0);

    await tx((db) => svc.grantManualCredit(db, {
      orgId: ORG, clientId: c, quantity: 1, idempotencyKey: `g2:${c}`,
    }));
    const adj = await tx((db) => svc.adjustCredit(db, {
      orgId: ORG, clientId: c, quantity: -1, idempotencyKey: `adj1:${c}`, today,
    }));
    expect(adj.quantity).toBe(-1);
    expect(await tx((db) => svc.adjustCredit(db, {
      orgId: ORG, clientId: c, quantity: -1, idempotencyKey: `adj1:${c}`, today,
    }))).toBeNull();
    expect(await svc.manualBalance(pool, { orgId: ORG, clientId: c, today })).toBe(0);

    const g3 = await tx((db) => svc.grantManualCredit(db, {
      orgId: ORG, clientId: c, quantity: 2, idempotencyKey: `g3:${c}`,
    }));
    const rev = await tx((db) => svc.reverseLedgerEntry(db, {
      orgId: ORG, clientId: c, ledgerId: g3.id, reason: 'Keyed in by mistake',
    }));
    expect(rev.reversed).toBe(true);
    const revAgain = await tx((db) => svc.reverseLedgerEntry(db, {
      orgId: ORG, clientId: c, ledgerId: g3.id,
    }));
    expect(revAgain.reversed).toBe(false);
    expect(revAgain.duplicate).toBe(true);
    expect(await svc.manualBalance(pool, { orgId: ORG, clientId: c, today })).toBe(0);
  });

  it('reversing with the wrong source identity is refused, not applied to another event', async () => {
    const c = await newClient();
    await tx((_db) => createTerm(c, { sessionCount: 3, durationDays: 30 }));
    await tx((db) => svc.consumeEvent(db, {
      orgId: ORG, clientId: c, sourceType: 'pt_session', sourceId: `src-${c}`, today,
    }));
    await expect(tx((db) => svc.reverseEvent(db, {
      orgId: ORG, clientId: c, sourceType: 'workout_session', sourceId: `src-${c}`,
    }))).rejects.toMatchObject({ code: 'NOT_FOUND', status: 404 });
    expect(await svc.termBalance(pool, { orgId: ORG, clientId: c, termId: (await ledgerRows(c))[0].term_id })).toBe(2);
  });

  it('pause/resume extension that would overlap a scheduled term is rejected and rolled back', async () => {
    await tx((db) => svc.upsertPolicy(db, ORG, { pause_extends_validity: true }));
    const c = await newClient();
    const current = await tx((_db) => createTerm(c, { sessionCount: 5, durationDays: 10 }));
    const renewal = await tx((_db) => createTerm(c, {
      source: 'renewal', sessionCount: 5, durationDays: 5, idempotencyKey: `pause-renewal:${c}`,
    }));
    expect(renewal.term.status).toBe('scheduled');
    const scheduledStart = addDays(today, 10);
    expect((await term(renewal.term.id)).valid_from).toBe(scheduledStart);

    await tx((db) => svc.pauseTerm(db, { orgId: ORG, clientId: c, termId: current.term.id }));
    await expect(tx((db) => svc.resumeTerm(db, {
      orgId: ORG, clientId: c, termId: current.term.id, today: addDays(today, 5),
    }))).rejects.toMatchObject({ code: 'PT_TERM_OVERLAP', status: 409 });

    // Failed resume rolled back: term stays paused, scheduled term dates survive.
    expect((await term(current.term.id)).status).toBe('paused');
    const future = await term(renewal.term.id);
    expect(future.status).toBe('scheduled');
    expect(future.valid_from).toBe(scheduledStart);
  });

  it('historical overlapping expired terms are preserved and reported without blocking a new term', async () => {
    const c = await newClient();
    const first = await tx((_db) => createTerm(c, {
      sessionCount: 10, durationDays: 20, startDate: addDays(today, -40),
      endDate: addDays(today, -21), idempotencyKey: `hist-a:${c}`,
    }));
    const second = await tx((_db) => createTerm(c, {
      sessionCount: 8, durationDays: 20, startDate: addDays(today, -35),
      endDate: addDays(today, -16), idempotencyKey: `hist-b:${c}`,
    }));
    expect(first.term.status).toBe('expired');
    expect(second.term.status).toBe('expired');
    expect(await ledgerRows(c)).toHaveLength(0);

    const active = await tx((_db) => createTerm(c, { sessionCount: 4, durationDays: 10 }));
    expect(active.term.status).toBe('active');

    const { rows } = await pool.query(
      `SELECT id, status FROM pt_terms WHERE organization_id = $1 AND client_id = $2 ORDER BY valid_from`,
      [ORG, c]
    );
    expect(rows.filter((r) => r.status === 'expired')).toHaveLength(2);
    const report = await collectReconciliation(pool);
    expect(report.checks.historical_overlapping_terms).toBeGreaterThanOrEqual(1);
  });

  it('reconciliation report is read-only and consistent across the database', async () => {
    // Parallel Jest workers share this database; count only this suite's
    // random organization so another ledger suite's inserts cannot race us.
    const before = await pool.query(
      `SELECT (SELECT COUNT(*) FROM pt_terms WHERE organization_id = $1)::int AS terms,
              (SELECT COUNT(*) FROM pt_session_ledger WHERE organization_id = $1)::int AS ledger,
              (SELECT COUNT(*) FROM automation_outbox WHERE organization_id = $1)::int AS outbox`,
      [ORG]
    );
    const report = await collectReconciliation(pool);
    expect(report.read_only).toBe(true);
    expect(report.migration_311_applied).toBe(true);
    expect(report.organizations.find((o) => o.id === ORG)).toBeTruthy();
    expect(report.checks.negative_term_balances).toBe(0);
    expect(report.checks.ledger_shape_violations).toBe(0);
    expect(report.checks.consumed_claims_without_ledger).toBe(0);
    expect(report.checks.ledger_consumptions_without_claim).toBe(0);
    expect(report.notes.join(' ')).toMatch(/No rows were modified/);
    const after = await pool.query(
      `SELECT (SELECT COUNT(*) FROM pt_terms WHERE organization_id = $1)::int AS terms,
              (SELECT COUNT(*) FROM pt_session_ledger WHERE organization_id = $1)::int AS ledger,
              (SELECT COUNT(*) FROM automation_outbox WHERE organization_id = $1)::int AS outbox`,
      [ORG]
    );
    expect(after.rows).toEqual(before.rows);
  });
});
