// "You have a workout today" — the reminder a programme-following member
// never got, because session reminders only cover booked PT slots.
//
// Pinned here: only live assignments, only a day the programme actually
// prescribes, never someone who already started or finished, and one
// notification per member per date.

const mockQuery = jest.fn();

jest.mock('../db/pool', () => ({ query: (...a) => mockQuery(...a) }));

const { runWorkoutReminders } = require('../modules/pt-os/workout-reminders');

const flat = (s) => String(s).replace(/\s+/g, ' ');

beforeEach(() => {
  jest.clearAllMocks();
  mockQuery.mockResolvedValue({ rows: [], rowCount: 0 });
});

test('selects only a live programme day the member has not started', async () => {
  await runWorkoutReminders({ today: '2026-11-30' });

  const [sql, params] = mockQuery.mock.calls[0];
  const q = flat(sql);
  expect(q).toMatch(/wa\.status = 'active'/);
  expect(q).toMatch(/wa\.end_date IS NULL OR wa\.end_date >= \$1::date/);
  expect(q).toMatch(/we\.day_of_week = EXTRACT\(ISODOW FROM \$1::date\)::int/);
  expect(q).toMatch(/ws\.status IN \('in_progress', 'completed'\)/);
  expect(params).toEqual(['2026-11-30']);
});

test('writes one dated notification per member', async () => {
  mockQuery
    .mockResolvedValueOnce({
      rows: [{ user_id: 'u-1', organization_id: 'org-1', client_id: 'c-1', plan_name: 'Upper/Lower' }],
    })
    .mockResolvedValueOnce({ rowCount: 1, rows: [] });

  const out = await runWorkoutReminders({ today: '2026-11-30' });

  expect(out).toEqual({ scanned: 1, sent: 1, skipped: 0 });
  const [sql, params] = mockQuery.mock.calls[1];
  expect(flat(sql)).toMatch(/type, title, body, link, ref_id/);
  expect(params).toEqual(['u-1', 'Your programme Upper/Lower has a workout for you today.', 'workout:2026-11-30']);
});

test('a second run the same day sends nothing', async () => {
  mockQuery
    .mockResolvedValueOnce({
      rows: [{ user_id: 'u-1', organization_id: 'org-1', client_id: 'c-1', plan_name: 'Upper/Lower' }],
    })
    .mockResolvedValueOnce({ rowCount: 0, rows: [] });

  const out = await runWorkoutReminders({ today: '2026-11-30' });
  expect(out).toEqual({ scanned: 1, sent: 0, skipped: 1 });
});
