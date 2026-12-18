'use strict';
// Dual AI engine (migration 315) against a real PostgreSQL: RLS/deny-all
// access, append-only audit, optimistic concurrency and atomic model-cache
// replacement. Mocked tests cannot prove SQL atomicity or race behaviour.
//
// Gated on RLS_TEST_DATABASE_URL like the other real-DB suites; stand one up
// with scripts/rls-proof-setup.sh (isolated throwaway database).

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

jest.setTimeout(60000);

const DB_URL = process.env.RLS_TEST_DATABASE_URL;
const describeIf = DB_URL ? describe : describe.skip;

if (process.env.CI && !DB_URL) {
  describe('dual AI engine, against a real database', () => {
    it('has a database to run against', () => {
      throw new Error(
        'RLS_TEST_DATABASE_URL is not set in CI, so the dual-AI-engine real-DB '
        + 'proofs would silently skip.'
      );
    });
  });
}

const MIGRATION_315 = fs.readFileSync(
  path.join(__dirname, '..', 'db', 'migrations', '315_dual_ai_engine.sql'),
  'utf8'
);

// Matches persistEngineModels() in modules/platform/super-admin/ai.js.
const CACHE_REPLACE_SQL = `
  WITH removed AS (DELETE FROM ai_engine_model_cache WHERE engine = $1)
  INSERT INTO ai_engine_model_cache
    (engine, provider, model_id, name, free, enabled, context_limit, output_limit, capabilities, meta, fetched_at)
  SELECT $1, x.provider, x.model_id, x.name, x.free, x.enabled,
         x.context_limit, x.output_limit, x.capabilities, x.meta, now()
    FROM jsonb_to_recordset($2::jsonb) AS x(
      provider text, model_id text, name text, free boolean, enabled boolean,
      context_limit integer, output_limit integer, capabilities jsonb, meta jsonb
    )
  ON CONFLICT (engine, provider, model_id) DO UPDATE
    SET name = EXCLUDED.name, free = EXCLUDED.free, enabled = EXCLUDED.enabled,
        context_limit = EXCLUDED.context_limit, output_limit = EXCLUDED.output_limit,
        capabilities = EXCLUDED.capabilities, meta = EXCLUDED.meta, fetched_at = now()`;

// Matches the conditional update + audit insert in PUT /ai/engine
// (modules/platform/super-admin/ai.js).
const UPDATE_WITH_VERSION_SQL = `
  WITH updated AS (
    UPDATE ai_engine_settings
       SET active_engine = $1,
           opencode_model = $2,
           opencode_allowed_tools = $3::jsonb,
           opencode_require_free = $4,
           opencode_allow_paid = $5,
           opencode_policy_ack = $6,
           config_version = config_version + 1,
           updated_by = $7,
           updated_by_name = $8,
           updated_at = now()
     WHERE id = TRUE AND config_version = $9
    RETURNING *
  ), logged AS (
    INSERT INTO ai_engine_audit_log
      (action, previous_engine, new_engine, config_version, old_config, new_config,
       actor_id, actor_name, ip_address, user_agent)
    SELECT $10, $11, $12, updated.config_version, $13::jsonb, $14::jsonb,
           $7, $8, $15, $16
      FROM updated
  )
  SELECT * FROM updated`;

const CACHE_ROWS = [
  { provider: 'p', model_id: 'p/free', name: 'Free', free: true, enabled: true, context_limit: 8192, output_limit: 1024, capabilities: null, meta: { type: 'chat' } },
  { provider: 'p', model_id: 'p/paid', name: 'Paid', free: false, enabled: true, context_limit: 8192, output_limit: 1024, capabilities: null, meta: { type: 'chat' } },
];

describeIf('dual AI engine, against a real database', () => {
  let owner;

  const resetEngine = async () => {
    await owner.query(
      `UPDATE ai_engine_settings
          SET active_engine = 'openrouter', config_version = 1,
              opencode_model = NULL, opencode_allowed_tools = '[]'::jsonb,
              opencode_require_free = TRUE, opencode_allow_paid = FALSE,
              opencode_policy_ack = FALSE, updated_by = NULL,
              updated_by_name = NULL, updated_at = now()
        WHERE id = TRUE`
    );
    await owner.query("DELETE FROM ai_engine_model_cache WHERE engine = 'opencode'");
  };

  const updateEngine = (client, expectedVersion, over = {}) => {
    const next = {
      active_engine: 'openrouter',
      opencode_model: null,
      opencode_allowed_tools: [],
      opencode_require_free: true,
      opencode_allow_paid: false,
      opencode_policy_ack: false,
      ...over,
    };
    return client.query(UPDATE_WITH_VERSION_SQL, [
      next.active_engine, next.opencode_model, JSON.stringify(next.opencode_allowed_tools),
      next.opencode_require_free, next.opencode_allow_paid, next.opencode_policy_ack,
      'integration-op', 'Integration Op', expectedVersion,
      next.active_engine === 'opencode' ? 'engine_switched' : 'engine_config_updated',
      'openrouter', next.active_engine,
      JSON.stringify({ active_engine: 'openrouter' }), JSON.stringify(next),
      '127.0.0.1', 'jest-real-db',
    ]);
  };

  // Matches persistEngineModels(): advisory-locked transaction + atomic CTE.
  const replaceCache = async (engine, rows) => {
    const client = await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        "SELECT pg_advisory_xact_lock(hashtext('ai_engine_model_cache'), hashtext($1))",
        [engine]
      );
      await client.query(CACHE_REPLACE_SQL, [engine, JSON.stringify(rows)]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  };

  const inRole = async (role, fn) => {
    const client = await owner.connect();
    try {
      await client.query('BEGIN');
      await client.query(`SET LOCAL ROLE ${role}`);
      await client.query("SELECT set_config('app.org_id', gen_random_uuid()::text, true)");
      return await fn(client);
    } finally {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
  };

  beforeAll(async () => {
    owner = new Pool({ connectionString: DB_URL, max: 4 });
    await resetEngine();
  });

  afterAll(async () => {
    await owner.query('DROP TRIGGER IF EXISTS audit_reject_test ON ai_engine_model_cache');
    await owner.query('DROP FUNCTION IF EXISTS audit_reject_test_fn()');
    await resetEngine();
    await owner?.end();
  });

  it('migration 315 is idempotent and leaves one settings row with the expected guardrails', async () => {
    await owner.query(MIGRATION_315);
    await owner.query(MIGRATION_315);

    const { rows: settings } = await owner.query('SELECT count(*)::int AS n FROM ai_engine_settings');
    expect(settings[0].n).toBe(1);

    const { rows: rls } = await owner.query(
      `SELECT c.relname, c.relrowsecurity,
              (SELECT count(*)::int FROM pg_policies p
                WHERE p.schemaname = 'public' AND p.tablename = c.relname
                  AND p.policyname = 'deny_all_direct_access') AS deny_policies
         FROM pg_class c
        WHERE c.relnamespace = 'public'::regnamespace
          AND c.relname IN ('ai_engine_settings', 'ai_engine_audit_log', 'ai_engine_model_cache')
        ORDER BY c.relname`
    );
    expect(rls).toHaveLength(3);
    for (const row of rls) {
      expect(row.relrowsecurity).toBe(true);
      expect(row.deny_policies).toBe(1);
    }

    const { rows: triggers } = await owner.query(
      `SELECT count(*)::int AS n FROM pg_trigger
        WHERE tgrelid = 'ai_engine_audit_log'::regclass
          AND tgname = 'ai_engine_audit_log_no_mutate' AND NOT tgisinternal`
    );
    expect(triggers[0].n).toBe(1);

    await expect(
      owner.query("INSERT INTO ai_engine_settings (id, active_engine) VALUES (FALSE, 'openrouter')")
    ).rejects.toThrow(/check constraint|duplicate key/i);
    await expect(
      owner.query("UPDATE ai_engine_settings SET active_engine = 'evil' WHERE id = TRUE")
    ).rejects.toThrow(/check constraint/i);
  });

  it('denies anon, authenticated and tenant roles direct access to the engine tables', async () => {
    for (const role of ['anon', 'authenticated', 'app_tenant']) {
      const read = await inRole(role, async (client) => {
        try {
          const res = await client.query('SELECT * FROM ai_engine_settings');
          return res.rows.length;
        } catch (err) {
          expect(err.message).toMatch(/permission denied/i);
          return 0;
        }
      });
      expect(read).toBe(0);

      const write = await inRole(role, async (client) => {
        try {
          const res = await client.query(
            "UPDATE ai_engine_settings SET active_engine = 'opencode' WHERE id = TRUE"
          );
          return res.rowCount;
        } catch (err) {
          expect(err.message).toMatch(/permission denied|row-level security/i);
          return 0;
        }
      });
      expect(write).toBe(0);

      await inRole(role, async (client) => {
        await expect(client.query(
          `INSERT INTO ai_engine_settings (id, active_engine) VALUES (TRUE, 'opencode')`
        )).rejects.toThrow(/permission denied|row-level security|duplicate key/i);
      });
    }
    const { rows } = await owner.query(
      'SELECT active_engine, config_version, opencode_policy_ack FROM ai_engine_settings WHERE id = TRUE'
    );
    expect(rows[0]).toEqual({ active_engine: 'openrouter', config_version: 1, opencode_policy_ack: false });
  });

  it('audit log is append-only at the database level', async () => {
    const client = await owner.connect();
    try {
      const { rows } = await client.query(
        `INSERT INTO ai_engine_audit_log
           (action, previous_engine, new_engine, config_version, actor_id)
         VALUES ('engine_config_updated', 'openrouter', 'openrouter', 1, 'integration-op')
         RETURNING id`
      );
      const id = rows[0].id;
      await expect(
        client.query('UPDATE ai_engine_audit_log SET actor_name = $1 WHERE id = $2', ['tampered', id])
      ).rejects.toThrow(/append-only/i);
      await expect(client.query('DELETE FROM ai_engine_audit_log WHERE id = $1', [id]))
        .rejects.toThrow(/append-only/i);
    } finally {
      client.release();
    }
  });

  it('two concurrent writes carrying the same version: exactly one wins and one audit row is written', async () => {
    await resetEngine();
    const { rows: before } = await owner.query(
      `SELECT count(*)::int AS n FROM ai_engine_audit_log
        WHERE actor_id = 'integration-op' AND user_agent = 'jest-real-db'`
    );

    const c1 = await owner.connect();
    const c2 = await owner.connect();
    try {
      // c1 holds the row lock inside its transaction while c2 (auto-commit)
      // attempts the same-version update and waits; once c1 commits, c2's
      // UPDATE rechecks WHERE config_version = 1 and returns zero rows.
      await c1.query('BEGIN');
      const p1 = updateEngine(c1, 1, { opencode_allowed_tools: ['read'] });
      await new Promise((r) => setTimeout(r, 150));
      const p2 = updateEngine(c2, 1, { opencode_allowed_tools: ['glob'] });
      await new Promise((r) => setTimeout(r, 150));
      const r1 = await p1;
      await c1.query('COMMIT');
      const r2 = await p2;
      // Only the first statement can satisfy WHERE config_version = 1.
      const winners = [r1, r2].filter((r) => r.rows.length === 1);
      const losers = [r1, r2].filter((r) => r.rows.length === 0);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);
      expect(Number(winners[0].rows[0].config_version)).toBe(2);
    } catch (err) {
      await c1.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      c1.release();
      c2.release();
    }

    const { rows: after } = await owner.query(
      `SELECT count(*)::int AS n FROM ai_engine_audit_log
        WHERE actor_id = 'integration-op' AND user_agent = 'jest-real-db'`
    );
    expect(after[0].n - before[0].n).toBe(1);
    const { rows: settings } = await owner.query(
      'SELECT config_version FROM ai_engine_settings WHERE id = TRUE'
    );
    expect(settings[0].config_version).toBe(2);
  });

  it('cache replacement is atomic: a failed insert keeps the previous rows', async () => {
    await resetEngine();
    await replaceCache('opencode', CACHE_ROWS);
    const initial = await owner.query(
      `SELECT model_id FROM ai_engine_model_cache WHERE engine = 'opencode' ORDER BY model_id`
    );
    expect(initial.rows.map((r) => r.model_id)).toEqual(['p/free', 'p/paid']);

    const client = await owner.connect();
    try {
      await client.query(`
        CREATE OR REPLACE FUNCTION audit_reject_test_fn() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.model_id = 'p/boom' THEN
            RAISE EXCEPTION 'simulated cache write failure';
          END IF;
          RETURN NEW;
        END $$`);
      await client.query(`
        DROP TRIGGER IF EXISTS audit_reject_test ON ai_engine_model_cache`);
      await client.query(`
        CREATE TRIGGER audit_reject_test BEFORE INSERT ON ai_engine_model_cache
        FOR EACH ROW EXECUTE FUNCTION audit_reject_test_fn()`);
    } finally {
      client.release();
    }

    try {
      await expect(replaceCache('opencode', [
        CACHE_ROWS[0], { ...CACHE_ROWS[1], model_id: 'p/boom' },
      ])).rejects.toThrow(/simulated cache write failure/);
    } finally {
      await owner.query('DROP TRIGGER IF EXISTS audit_reject_test ON ai_engine_model_cache');
      await owner.query('DROP FUNCTION IF EXISTS audit_reject_test_fn()');
    }

    const kept = await owner.query(
      `SELECT model_id FROM ai_engine_model_cache WHERE engine = 'opencode' ORDER BY model_id`
    );
    expect(kept.rows.map((r) => r.model_id)).toEqual(['p/free', 'p/paid']);

    // A later successful replace still swaps the whole set.
    await replaceCache('opencode', [{ ...CACHE_ROWS[0], model_id: 'p/new' }]);
    const replaced = await owner.query(
      `SELECT model_id FROM ai_engine_model_cache WHERE engine = 'opencode' ORDER BY model_id`
    );
    expect(replaced.rows.map((r) => r.model_id)).toEqual(['p/new']);
  });

  it('concurrent cache replacements never mix rows from two catalogues', async () => {
    await resetEngine();
    const a = [CACHE_ROWS[0], CACHE_ROWS[1]];
    const b = [
      { ...CACHE_ROWS[0], model_id: 'p/a1' },
      { ...CACHE_ROWS[0], model_id: 'p/a2' },
      { ...CACHE_ROWS[0], model_id: 'p/a3' },
    ];
    await Promise.all(Array.from({ length: 8 }, (_, i) => (
      replaceCache('opencode', i % 2 === 0 ? a : b)
    )));
    const { rows } = await owner.query(
      `SELECT model_id FROM ai_engine_model_cache WHERE engine = 'opencode' ORDER BY model_id`
    );
    const ids = rows.map((r) => r.model_id);
    expect([
      ['p/free', 'p/paid'],
      ['p/a1', 'p/a2', 'p/a3'],
    ]).toContainEqual(ids);
    // The other engine's cache is untouched.
    const other = await owner.query(
      `SELECT count(*)::int AS n FROM ai_engine_model_cache WHERE engine = 'openrouter'`
    );
    expect(other.rows[0].n).toBe(0);
  });
});
