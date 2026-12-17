#!/usr/bin/env node
'use strict';
/**
 * Read-only reconciliation report for the PT session ledger (migration 311).
 *
 *   node scripts/pt-ledger-reconcile.js
 *   node scripts/pt-ledger-reconcile.js --json
 *
 * This script never writes: no backfill, no grant, no rewrite of historical
 * terms. Historical entitlements need separate approval (rule D3). It reports
 * what exists, including dual-authority clients (both a legacy term-managed
 * session_balance and pt_terms), negative ledger balances, and active clients
 * with no authoritative balance.
 */

require('dotenv').config();

const LEDGER_TABLES = ['pt_terms', 'pt_session_ledger', 'pt_balance_policies', 'automation_outbox'];

async function tableExists(db, name) {
  const { rows } = await db.query('SELECT to_regclass($1) AS reg', [`public.${name}`]);
  return Boolean(rows[0] && rows[0].reg);
}

async function columnExists(db, table, column) {
  const { rows } = await db.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
    [table, column]
  );
  return rows.length > 0;
}

async function collectReconciliation(db) {
  const report = {
    generated_at: new Date().toISOString(),
    read_only: true,
    migration_311_applied: false,
    organizations: [],
    checks: {},
    notes: [],
  };

  const present = {};
  for (const t of LEDGER_TABLES) present[t] = await tableExists(db, t);
  report.migration_311_applied = LEDGER_TABLES.every((t) => present[t])
    && await columnExists(db, 'payment_orders', 'entitlement_mode')
    && await columnExists(db, 'session_balance_consumptions', 'ledger_id');

  if (!report.migration_311_applied) {
    report.notes.push('Migration 311 is not fully applied; ledger reconciliation is unavailable. No data was changed.');
    return report;
  }

  const { rows: orgs } = await db.query(
    `SELECT o.id, o.name, o.slug,
            COALESCE(lc.clients, 0)::int AS clients,
            COALESCE(ls.legacy_term_rows, 0)::int AS legacy_term_rows,
            COALESCE(ls.legacy_manual_rows, 0)::int AS legacy_manual_rows,
            COALESCE(t.terms, 0)::int AS ledger_terms,
            COALESCE(t.active_terms, 0)::int AS active_terms,
            COALESCE(t.scheduled_terms, 0)::int AS scheduled_terms,
            COALESCE(t.expired_terms, 0)::int AS expired_terms,
            COALESCE(t.paused_terms, 0)::int AS paused_terms,
            COALESCE(t.ledger_clients, 0)::int AS ledger_clients,
            COALESCE(le.entries, 0)::int AS ledger_entries,
            COALESCE(dual.dual_authority_clients, 0)::int AS dual_authority_clients
       FROM organizations o
       LEFT JOIN (
         SELECT organization_id, COUNT(*) AS clients FROM pt_clients GROUP BY 1
       ) lc ON lc.organization_id = o.id
       LEFT JOIN (
         SELECT organization_id,
                COUNT(*) FILTER (WHERE term_managed) AS legacy_term_rows,
                COUNT(*) FILTER (WHERE NOT term_managed) AS legacy_manual_rows
           FROM session_balance GROUP BY 1
       ) ls ON ls.organization_id = o.id
       LEFT JOIN (
         SELECT organization_id, COUNT(*) AS terms,
                COUNT(*) FILTER (WHERE status = 'active') AS active_terms,
                COUNT(*) FILTER (WHERE status = 'scheduled') AS scheduled_terms,
                COUNT(*) FILTER (WHERE status = 'expired') AS expired_terms,
                COUNT(*) FILTER (WHERE status = 'paused') AS paused_terms,
                COUNT(DISTINCT client_id) AS ledger_clients
           FROM pt_terms GROUP BY 1
       ) t ON t.organization_id = o.id
       LEFT JOIN (
         SELECT organization_id, COUNT(*) AS entries FROM pt_session_ledger GROUP BY 1
       ) le ON le.organization_id = o.id
       LEFT JOIN (
         SELECT pt.organization_id, COUNT(DISTINCT pt.client_id) AS dual_authority_clients
           FROM pt_terms pt
           JOIN session_balance sb
             ON sb.organization_id = pt.organization_id AND sb.client_id = pt.client_id
            AND sb.term_managed = TRUE
          GROUP BY 1
       ) dual ON dual.organization_id = o.id
      ORDER BY o.name`
  );
  report.organizations = orgs;

  const scalar = async (sql, params = []) => Number((await db.query(sql, params)).rows[0]?.n || 0);

  report.checks = {
    dual_authority_clients: await scalar(
      `SELECT COUNT(DISTINCT pt.client_id) AS n
         FROM pt_terms pt
         JOIN session_balance sb
           ON sb.organization_id = pt.organization_id AND sb.client_id = pt.client_id
          AND sb.term_managed = TRUE`
    ),
    negative_term_balances: await scalar(
      `SELECT COUNT(*) AS n FROM (
         SELECT organization_id, client_id, term_id
           FROM pt_session_ledger
          WHERE term_id IS NOT NULL
          GROUP BY 1,2,3
         HAVING SUM(quantity) < 0
       ) x`
    ),
    negative_manual_balances: await scalar(
      `SELECT COUNT(*) AS n FROM (
         SELECT organization_id, client_id
           FROM pt_session_ledger
          WHERE term_id IS NULL
          GROUP BY 1,2
         HAVING SUM(quantity) < 0
       ) x`
    ),
    historical_overlapping_terms: await scalar(
      `SELECT COUNT(*) AS n
         FROM pt_terms a
         JOIN pt_terms b
           ON a.organization_id = b.organization_id AND a.client_id = b.client_id
          AND a.id < b.id
          AND daterange(a.valid_from, a.valid_until, '[]')
              && daterange(b.valid_from, b.valid_until, '[]')
        WHERE a.status = 'expired' OR b.status = 'expired'`
    ),
    ledger_shape_violations: await scalar(
      `SELECT COUNT(*) AS n FROM pt_session_ledger
        WHERE (term_id IS NULL AND entry_type IN ('grant','consumption','carry_forward'))
           OR (term_id IS NOT NULL AND entry_type IN ('manual_credit','manual_use'))`
    ),
    consumed_claims_without_ledger: await scalar(
      `SELECT COUNT(*) AS n
         FROM session_balance_consumptions c
        WHERE c.status = 'consumed' AND c.term_id IS NOT NULL AND c.ledger_id IS NULL`
    ),
    ledger_consumptions_without_claim: await scalar(
      `SELECT COUNT(*) AS n
         FROM pt_session_ledger l
        WHERE l.entry_type = 'consumption'
          AND NOT EXISTS (
            SELECT 1 FROM session_balance_consumptions c
             WHERE c.organization_id = l.organization_id
               AND c.source_type = l.source_type
               AND c.source_id = l.source_id
          )`
    ),
    ledger_terms_without_grant: await scalar(
      `SELECT COUNT(*) AS n
         FROM pt_terms t
        WHERE t.status IN ('active','expired')
          AND t.session_count > 0
          AND NOT EXISTS (
            SELECT 1 FROM pt_session_ledger l
             WHERE l.term_id = t.id AND l.entry_type = 'grant'
          )`
    ),
    active_clients_without_authority: await scalar(
      `SELECT COUNT(*) AS n
         FROM pt_clients c
        WHERE c.status = 'active'
          AND c.pt_end_date IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM pt_terms t WHERE t.organization_id = c.organization_id AND t.client_id = c.id)
          AND NOT EXISTS (
            SELECT 1 FROM session_balance sb
             WHERE sb.organization_id = c.organization_id AND sb.client_id = c.id AND sb.term_managed = TRUE
          )`
    ),
    legacy_manual_rows_preserved: await scalar(
      `SELECT COUNT(*) AS n FROM session_balance WHERE term_managed = FALSE`
    ),
    legacy_term_rows_pending_decision: await scalar(
      `SELECT COUNT(*) AS n FROM session_balance WHERE term_managed = TRUE`
    ),
    outbox_pending: await scalar(
      `SELECT COUNT(*) AS n FROM automation_outbox WHERE status = 'pending'`
    ),
    outbox_failed: await scalar(
      `SELECT COUNT(*) AS n FROM automation_outbox WHERE status = 'failed'`
    ),
    expired_terms_without_activation: await scalar(
      `SELECT COUNT(*) AS n FROM pt_terms WHERE status = 'expired' AND activated_at IS NULL`
    ),
  };

  report.notes.push('No rows were modified. Dual-authority clients and legacy term-managed rows are transition risks requiring an explicit, approved backfill decision.');
  report.notes.push('expired_terms_without_activation is historical evidence, not a defect to auto-backfill: no automatic grant is made for past terms.');
  return report;
}

async function main() {
  const pool = require('../src/db/pool');
  const json = process.argv.includes('--json');
  try {
    const report = await collectReconciliation(pool);
    if (json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`PT ledger reconciliation (read-only) — ${report.generated_at}`);
      console.log(`Migration 311 applied: ${report.migration_311_applied}`);
      for (const o of report.organizations) {
        console.log(`  ${o.name || o.slug || o.id}: clients=${o.clients} legacy_term_rows=${o.legacy_term_rows} legacy_manual_rows=${o.legacy_manual_rows} terms=${o.ledger_terms} active=${o.active_terms} scheduled=${o.scheduled_terms} entries=${o.ledger_entries} dual_authority=${o.dual_authority_clients}`);
      }
      console.log('Checks:');
      for (const [k, v] of Object.entries(report.checks)) console.log(`  ${k}: ${v}`);
      for (const note of report.notes) console.log(`Note: ${note}`);
    }
    process.exitCode = 0;
  } catch (err) {
    console.error(`Reconciliation failed (no data was changed): ${err.message}`);
    process.exitCode = 1;
  } finally {
    if (pool.end) await pool.end().catch(() => {});
  }
}

if (require.main === module) main();

module.exports = { collectReconciliation };
