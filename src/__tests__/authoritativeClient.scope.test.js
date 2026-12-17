'use strict';
// The shared loader owns the sessions read for both the Client 360 dashboard
// and the training brief. Sessions (and the last-session row) must belong to
// the active assignment, not to the client's previous programme.
jest.mock('../db/pool', () => ({ query: jest.fn() }));

const pool = require('../db/pool');
const { loadClientSources } = require('../modules/pt-os/authoritative-client');

describe('authoritative client sources — session scope', () => {
  it('bounds sessions and lastSession by the active assignment start', async () => {
    pool.query.mockResolvedValue({ rows: [] });
    await loadClientSources('client-1', 'org-1', {
      client: { id: 'client-1', organization_id: 'org-1' },
      clinical: false,
      snapshot: true,
      training: true,
      sessionDays: 28,
    });

    const sqls = pool.query.mock.calls.map(([sql]) => sql);
    const sessionsSql = sqls.find((sql) => sql.includes('SELECT status, session_date FROM workout_sessions'));
    const lastSessionSql = sqls.find((sql) => sql.includes('SELECT session_date, status FROM workout_sessions'));
    expect(sessionsSql).toContain("wa.status = 'active'");
    expect(sessionsSql).toContain('session_date >= (SELECT wa.start_date FROM workout_assignments wa');
    expect(lastSessionSql).toContain("wa.status = 'active'");
    expect(lastSessionSql).toContain('session_date >= (SELECT wa.start_date FROM workout_assignments wa');
  });
});
