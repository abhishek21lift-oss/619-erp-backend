// A programme whose end date has passed is over.
//
// `workout_assignments.status` only moved when a client's status changed or a
// trainer retired the block. Nothing read end_date, so an eight-week plan
// assigned in October was still "active" in December: it stayed on the
// analytics screen as the current programme, and every missed day in a week
// the block no longer covered was reported as a missed session.

const mockQuery = jest.fn();

jest.mock('../db/pool', () => ({ query: (...a) => mockQuery(...a), connect: jest.fn() }));

const svc = require('../modules/pt-os/pt-os.service');

beforeEach(() => {
  jest.clearAllMocks();
  mockQuery.mockResolvedValue({ rowCount: 0, rows: [] });
});

describe('expireEndedAssignments', () => {
  it('completes active assignments whose last day has passed', async () => {
    mockQuery.mockResolvedValue({ rowCount: 3, rows: [] });

    const out = await svc.expireEndedAssignments({ today: '2026-11-29' });

    expect(out).toBe(3);
    const [sql, params] = mockQuery.mock.calls[0];
    expect(String(sql).replace(/\s+/g, ' ')).toMatch(
      /UPDATE workout_assignments[\s\S]*SET status = 'completed'/
    );
    expect(String(sql)).toMatch(/status = 'active'/);
    expect(String(sql)).toMatch(/end_date IS NOT NULL AND end_date < \$1::date/);
    expect(params).toEqual(['2026-11-29']);
  });

  it('leaves a block that ends today alone — the last day is still trainable', async () => {
    await svc.expireEndedAssignments({ today: '2026-11-29' });
    const [sql] = mockQuery.mock.calls[0];
    expect(String(sql)).not.toMatch(/end_date <=/);
  });

  it('is idempotent: a second pass finds nothing to change', async () => {
    mockQuery.mockResolvedValueOnce({ rowCount: 2, rows: [] })
      .mockResolvedValueOnce({ rowCount: 0, rows: [] });

    expect(await svc.expireEndedAssignments({ today: '2026-11-29' })).toBe(2);
    expect(await svc.expireEndedAssignments({ today: '2026-11-29' })).toBe(0);
  });
});
