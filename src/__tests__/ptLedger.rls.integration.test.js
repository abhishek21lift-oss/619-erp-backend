'use strict';
// Tenant isolation + immutability proof for the PT ledger tables, connected
// as the real non-BYPASSRLS app_tenant role (migration 311).

const { Pool } = require('pg');
const { randomUUID } = require('crypto');

const DB_URL = process.env.RLS_TEST_DATABASE_URL;
const describeIf = DB_URL ? describe : describe.skip;

if (process.env.CI && !DB_URL) {
  describe('PT ledger RLS, against a real database', () => {
    it('has a database to run against', () => {
      throw new Error('RLS_TEST_DATABASE_URL is not set in CI — the PT ledger RLS proof would skip.');
    });
  });
}

jest.setTimeout(30000);

const svc = require('../modules/pt-os/pt-ledger.service');
const { today: studioToday } = require('../lib/appTime');

const ORG_A = randomUUID();
const ORG_B = randomUUID();
const CLIENT_A = `rls-a-${randomUUID().slice(0, 8)}`;
const CLIENT_B = `rls-b-${randomUUID().slice(0, 8)}`;
const today = studioToday();

describeIf('PT ledger RLS, against a real database', () => {
  let owner;
  let tenant;

  async function ownerTx(fn) {
    const c = await owner.connect();
    try {
      await c.query('BEGIN');
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  }

  async function asOrg(orgId, fn) {
    const c = await tenant.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT set_config($1,$2,true)', ['app.org_id', orgId]);
      const out = await fn(c);
      await c.query('COMMIT');
      return out;
    } catch (err) {
      await c.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c.release();
    }
  }

  beforeAll(async () => {
    owner = new Pool({ connectionString: DB_URL, max: 4 });
    const tenantUrl = new URL(DB_URL);
    tenantUrl.username = 'app_tenant';
    tenantUrl.password = process.env.RLS_TEST_TENANT_PASSWORD || 'localproof';
    tenant = new Pool({ connectionString: tenantUrl.toString(), max: 4 });

    await owner.query(
      `INSERT INTO organizations (id, name, slug) VALUES
        ($1, 'RLS Ledger A', $3), ($2, 'RLS Ledger B', $4)`,
      [ORG_A, ORG_B, `rls-ledger-a-${ORG_A.slice(0, 8)}`, `rls-ledger-b-${ORG_B.slice(0, 8)}`]
    );
    await owner.query(
      `INSERT INTO pt_clients (id, name, organization_id, status) VALUES
        ($1, 'A Client', $3, 'active'), ($2, 'B Client', $4, 'active')`,
      [CLIENT_A, CLIENT_B, ORG_A, ORG_B]
    );
    await ownerTx((db) => svc.createEnrollmentTerm(db, {
      orgId: ORG_A, clientId: CLIENT_A, packageName: 'A term', sessionCount: 2,
      durationDays: 30, startDate: today, endDate: svc.addDaysIso(today, 29),
      idempotencyKey: `rls-a:${CLIENT_A}`,
    }));
    await ownerTx((db) => svc.createEnrollmentTerm(db, {
      orgId: ORG_B, clientId: CLIENT_B, packageName: 'B term', sessionCount: 5,
      durationDays: 30, startDate: today, endDate: svc.addDaysIso(today, 29),
      idempotencyKey: `rls-b:${CLIENT_B}`,
    }));
  });

  afterAll(async () => {
    await owner.query('DELETE FROM pt_balance_policies WHERE organization_id IN ($1,$2)', [ORG_A, ORG_B]);
    await owner.query('DELETE FROM pt_clients WHERE id IN ($1,$2)', [CLIENT_A, CLIENT_B]);
    await owner.query('DELETE FROM organizations WHERE id IN ($1,$2)', [ORG_A, ORG_B]);
    await owner?.end();
    await tenant?.end();
  });

  it('connects as app_tenant with NOBYPASSRLS and non-superuser', async () => {
    const { rows } = await tenant.query(
      `SELECT current_user AS who, rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`
    );
    expect(rows[0]).toEqual({ who: 'app_tenant', rolbypassrls: false, rolsuper: false });
  });

  it('sees only its own terms, ledger entries, policies and outbox rows', async () => {
    const own = await asOrg(ORG_A, async (c) => {
      const terms = (await c.query('SELECT organization_id FROM pt_terms')).rows;
      const ledger = (await c.query('SELECT organization_id FROM pt_session_ledger')).rows;
      const outbox = (await c.query('SELECT organization_id FROM automation_outbox')).rows;
      return { terms, ledger, outbox };
    });
    expect(own.terms.length).toBeGreaterThan(0);
    expect(own.terms.every((r) => r.organization_id === ORG_A)).toBe(true);
    expect(own.ledger.length).toBeGreaterThan(0);
    expect(own.ledger.every((r) => r.organization_id === ORG_A)).toBe(true);
    expect(own.outbox.length).toBeGreaterThan(0);
    expect(own.outbox.every((r) => r.organization_id === ORG_A)).toBe(true);

    const foreign = await asOrg(ORG_A, async (c) => {
      const terms = await c.query('SELECT id FROM pt_terms WHERE organization_id = $1', [ORG_B]);
      const ledger = await c.query('SELECT id FROM pt_session_ledger WHERE organization_id = $1', [ORG_B]);
      const upd = await c.query(
        `UPDATE pt_terms SET status = status WHERE organization_id = $1 RETURNING id`, [ORG_B]
      );
      return { terms: terms.rows.length, ledger: ledger.rows.length, upd: upd.rowCount };
    });
    expect(foreign).toEqual({ terms: 0, ledger: 0, upd: 0 });
  });

  it('cannot insert or mutate another studio\'s ledger data', async () => {
    await expect(asOrg(ORG_A, (c) => c.query(
      `INSERT INTO pt_terms
         (organization_id, client_id, source, idempotency_key, package_name,
          session_count, duration_days, final_amount, valid_from, valid_until, status)
       VALUES ($1,$2,'manual',$3,'Injected',1,1,0,$4::date,$4::date,'scheduled')`,
      [ORG_B, CLIENT_B, `inject-${randomUUID()}`, today]
    ))).rejects.toMatchObject({ code: '42501' });

    const { rows: ownGrant } = await owner.query(
      `SELECT id FROM pt_session_ledger WHERE organization_id = $1 AND client_id = $2 LIMIT 1`,
      [ORG_A, CLIENT_A]
    );
    await expect(asOrg(ORG_A, (c) => c.query(
      `UPDATE pt_session_ledger SET quantity = 99 WHERE id = $1`, [ownGrant[0].id]
    ))).rejects.toThrow(/append-only/);
    await expect(asOrg(ORG_A, (c) => c.query(
      `DELETE FROM pt_session_ledger WHERE id = $1`, [ownGrant[0].id]
    ))).rejects.toThrow(/append-only/);

    await expect(asOrg(ORG_A, (c) => c.query(
      `UPDATE pt_terms SET session_count = 99 WHERE id = (
         SELECT id FROM pt_terms WHERE organization_id = $1 LIMIT 1)`, [ORG_B]
    ))).resolves.toMatchObject({ rowCount: 0 });
  });

  it('a trainer/request scoped to studio A cannot consume studio B\'s client via the service', async () => {
    const result = await asOrg(ORG_A, async (c) => {
      const consumed = await svc.consumeEvent(c, {
        orgId: ORG_B, clientId: CLIENT_B, sourceType: 'pt_session',
        sourceId: `cross-tenant-${CLIENT_B}`, today,
      });
      const summary = await svc.getBalanceSummary(c, { orgId: ORG_B, clientId: CLIENT_B, today });
      return { consumed, summary };
    });
    expect(result.consumed).toMatchObject({ consumed: false, skipped: true });
    expect(result.summary).toMatchObject({ authority: 'unknown', term_balance: 0, manual_balance: 0 });
    expect(result.summary.terms).toEqual([]);

    // Owner verification: B's term still has all 5 credits and no cross claim.
    const bBal = await ownerTx((db) => svc.getBalanceSummary(db, { orgId: ORG_B, clientId: CLIENT_B, today }));
    expect(bBal.term_balance).toBe(5);
    const { rows } = await owner.query(
      `SELECT COUNT(*)::int AS n FROM session_balance_consumptions
        WHERE organization_id = $1 AND source_id = $2`,
      [ORG_B, `cross-tenant-${CLIENT_B}`]
    );
    expect(rows[0].n).toBe(0);
  });
});
