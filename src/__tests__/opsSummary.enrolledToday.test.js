// Guards on the "clients enrolled to train today" query.
//
// Three properties of that SQL are load-bearing and all three fail SILENTLY if
// someone reformats the query and drops a clause:
//
//   1. the organization_id filter — without it one studio's dashboard lists
//      another studio's clients, which is the single worst bug this product
//      can have;
//   2. the two NOT EXISTS de-duplication clauses — without them a client with
//      a booked slot appears twice in a two-row panel, pushing out the person
//      who actually needs attention;
//   3. exact day matching — a naive LIKE '%Thu%' would match a
//      preferred_training_days of 'Thursday-ish' and roster somebody who does
//      not train today.
//
// None of these throw. None of them make a test fail elsewhere. The panel just
// quietly shows the wrong people, which is indistinguishable from showing the
// right ones unless you know the data. There is no database in this suite (see
// clientPhoto.exposure.test.js for the same constraint), so this reads the SQL
// out of the source and asserts the clauses are still present.
'use strict';

const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(
  path.join(__dirname, '..', 'modules', 'pt-os', 'pt-os.service.js'),
  'utf8',
);

/** Every SQL template literal passed to pool.query() in the source. */
function queries(src) {
  const out = [];
  const re = /pool\.query\(\s*`/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const open = m.index + m[0].length - 1;
    const close = src.indexOf('`', open + 1);
    if (close === -1) throw new Error('unterminated SQL template literal');
    out.push(src.slice(open + 1, close));
  }
  return out;
}

/** The one query containing all of `needles`. Throws unless exactly one
 *  matches — an ambiguous match means this guard has drifted off the query it
 *  was written to protect, which must fail loudly rather than pass against
 *  the wrong SQL. */
function queryWith(...needles) {
  const hits = queries(SRC).filter((q) => needles.every((n) => q.includes(n)));
  if (hits.length !== 1) {
    throw new Error(`expected 1 query matching ${JSON.stringify(needles)}, found ${hits.length}`);
  }
  return hits[0];
}

// 'c.preferred_training_days' — the ops summary's alias — rather than the bare
// column: the Today roster's query (alias c2) carries the same day-token match
// and is a different query.
const enrolledQuery = () => queryWith('replace(c.preferred_training_days', 'string_to_array');

describe('the enrolled-today query', () => {
  it('exists at all', () => {
    expect(enrolledQuery()).toContain('FROM pt_clients');
  });

  it('is scoped to one organization', () => {
    // The whole product promise. Asserted on the filtered branch specifically,
    // because the query interpolates it conditionally.
    expect(enrolledQuery()).toContain('c.organization_id = $3');
  });

  it('matches whole day tokens, not substrings', () => {
    // = ANY(string_to_array(...)) is exact. A LIKE would match 'Thursday-ish'
    // and roster a client who does not train today.
    expect(enrolledQuery()).toContain("$2 = ANY(string_to_array(replace(c.preferred_training_days, ' ', ''), ','))");
    expect(enrolledQuery()).not.toMatch(/LIKE/i);
  });

  it('tolerates both "Mon, Wed" and "Mon,Wed"', () => {
    // The form writes ', ' but the column is free text and has been edited by
    // hand; stripping spaces before the split makes both parse identically.
    expect(enrolledQuery()).toContain("replace(c.preferred_training_days, ' ', '')");
  });

  it('excludes clients who already have a booked session today', () => {
    // Otherwise the same person occupies two of the panel's two visible rows.
    const q = enrolledQuery();
    expect(q).toContain('NOT EXISTS');
    expect(q).toContain('FROM pt_sessions s');
    expect(q).toContain('s.session_date = $1');
  });

  it('excludes clients on a live programme that has exercises', () => {
    // Training audit T-2: a client on a programme trains on the programme's
    // days. Excluding them only when the programme covered TODAY put a
    // Saturday-only client on Monday's list from their enrolment days.
    const q = enrolledQuery().replace(/\s+/g, ' ');
    expect(q).toContain('FROM workout_assignments a');
    expect(q).toContain("a.status = 'active'");
    expect(q).toContain('a.start_date <= $1::date');
    expect(q).toContain('(a.end_date IS NULL OR a.end_date >= $1::date)');
    expect(q).toContain('EXISTS (SELECT 1 FROM workout_exercises we WHERE we.workout_plan_id = a.workout_plan_id)');
  });

  it('leaves out inactive and deleted clients', () => {
    const q = enrolledQuery();
    expect(q).toContain('c.deleted_at IS NULL');
    expect(q).toContain("c.status = 'active'");
  });

  it('orders by a PARSED time, never by the raw text', () => {
    // preferred_workout_time is free text holding two formats — the enrolment
    // dropdown writes '6:00 AM', its custom <input type="time"> writes '06:00'
    // — and as strings '1:00 PM' < '5:00 AM', so a text sort puts the
    // afternoon slot ahead of the dawn one. This shipped that way earlier
    // today; the ordering looked deliberate and was wrong.
    const q = enrolledQuery();
    expect(q).toContain("to_timestamp(trim(c.preferred_workout_time), 'HH12:MI AM')::time");
    expect(q).toContain("c.preferred_workout_time::time");
    expect(q).not.toMatch(/ORDER BY\s+c\.preferred_workout_time NULLS LAST/);
  });

  it('sorts an unparseable time last instead of corrupting the order', () => {
    // Somebody typing "Morning" into the column must not reorder the rows
    // around them.
    expect(enrolledQuery()).toMatch(/END NULLS LAST/);
  });
});

describe('getOpsSummary contract', () => {
  it('returns the new list alongside the two that already existed', () => {
    // The frontend merges all three into one queue; a rename here blanks the
    // panel for exactly the studios this was built for.
    expect(SRC).toContain('today_sessions, today_unscheduled, today_enrolled');
  });

  it('passes the org id as the third parameter, always', () => {
    // $1 today, $2 the day token, $3 the org — off-by-one here would compare
    // an org id against a weekday and silently return nothing. There is no
    // unfiltered variant any more.
    expect(SRC).toContain('[today, todayDay, scope.orgId]');
    expect(SRC).not.toContain('apply ? [today, todayDay, scope.orgId]');
  });
});

// ── Per-trainer session totals ─────────────────────────────────────────────
//
// This query took no parameters at all: it listed every active trainer on the
// PLATFORM, with their session counts, to every studio that loaded a
// dashboard. It sat in the middle of a function whose every other query was
// already scoped, which is exactly how it survived — nothing about the code
// around it looked wrong.
describe('the programme panel is derived, not a second query', () => {
  // This panel used to carry its own query over workout_assignments, and it
  // drifted from the roster that answers the same question on /pt-os/today:
  // the copy here was missing the assignment date window, the client-status
  // check and trainer ownership. Four of the six rows it returned in
  // production were clients whose status is not active.
  //
  // It is derived from getTodayRoster now, so those three rules cannot differ
  // between the two screens again — there is only one place they are written.

  it('calls the canonical rule instead of querying assignments itself', () => {
    expect(SRC).toContain('const roster = await getTodayRoster(');
    // The old duplicate is gone, not merely bypassed. Both markers were
    // unique to it: the DISTINCT ON it used to deduplicate, and the
    // assignment_id it selected as a row identity.
    expect(SRC).not.toContain('DISTINCT ON (a.client_id)');
    expect(SRC).not.toContain('a.id AS assignment_id');
    // Two reads of workout_assignments survive and both are wanted: the
    // roster's plan-resolving LATERAL and today_enrolled's NOT EXISTS.
    // Counting them pins that no THIRD appears — which is what a re-added
    // panel query would be. The old booked-session plan lookup went with the
    // slimmed today_sessions read; Today's Sessions renders roster rows now.
    expect(SRC.match(/FROM workout_assignments a\b/g) || []).toHaveLength(2);
  });

  it('keeps only programme days the plan actually prescribes', () => {
    // source_rank 2 is the roster's own "why is this client here" — and it
    // already means "not booked", because booked outranks programme in
    // MIN(source_rank). planned_exercises > 0 drops rest days, which is what
    // this panel has always meant by "says they train today".
    const block = SRC.slice(SRC.indexOf('const today_unscheduled = roster.rows'));
    expect(block.slice(0, 800)).toContain('r.source_rank === 2');
    expect(block.slice(0, 800)).toContain('Number(r.planned_exercises) > 0');
  });

  it('does not chase a client whose session today is already completed', () => {
    // A member self-workout writes workout_sessions only — never a
    // pt_sessions row — so source_rank stays 2 ("not booked") after the
    // client has trained. This panel then called them "unbooked" while
    // Today's Sessions said "All done" on the same screen.
    //
    // Today's card drops the completed row (buildTodayQueue); the panel must
    // apply the same rule. This is the regression guard for that.
    const block = SRC.slice(SRC.indexOf('const today_unscheduled = roster.rows'));
    expect(block.slice(0, 800)).toContain("r.session_status !== 'completed'");
  });

  it('lists a client once, because the roster groups by client', () => {
    const roster = SRC.slice(SRC.indexOf('async function getTodayRoster'));
    expect(roster).toContain('GROUP BY client_id');
    expect(roster).toContain('MIN(source_rank)');
  });

  it('derives the programme panel from the same roster, over the same studio', () => {
    // The trainer owns the studio, so the dashboard and /pt-os/today answer
    // the same question over the same rows: the whole studio, and no roster
    // narrowing on either side.
    expect(SRC).toMatch(/async function getOpsSummary\(scope = \{\}\)/);
    expect(SRC).toContain('getTodayRoster({ date: today, scope })');
  });

  it('carries the mobile, so the coach card can message rather than only link', () => {
    // The AI Coach card told the trainer "No mobile number on file for these
    // clients". Nobody had looked: this panel simply never selected the
    // column, and the card reported that absence as a fact about the client
    // record. The roster already joins pt_clients, so the number is one
    // column away, and the claim is now checkable rather than assumed.
    expect(SRC).toMatch(/c\.mobile\s+AS client_mobile/);
    const block = SRC.slice(SRC.indexOf('const today_unscheduled = roster.rows'));
    expect(block.slice(0, 1000)).toContain('client_mobile: r.client_mobile');
  });

  it('carries the saved usual time, so the coach card stops claiming no slot', () => {
    // The card's unbooked insight said "no slot on the calendar" for every
    // programmed client. Their saved preferred_workout_time was already on the
    // row; the panel simply did not publish it. Null is a real answer too —
    // no time was ever set — so the field is mapped, not defaulted.
    const block = SRC.slice(SRC.indexOf('const today_unscheduled = roster.rows'));
    expect(block.slice(0, 1000)).toContain('start_time: r.start_time');
    expect(block.slice(0, 1000)).toContain('slice(0, 5)');
  });

  it('still sorts by name and caps the list', () => {
    // The roster is in clock order; this panel reads in name order and shows
    // at most 25, as it always did.
    const block = SRC.slice(SRC.indexOf('const today_unscheduled = roster.rows'));
    expect(block.slice(0, 1000)).toMatch(/localeCompare/);
    expect(block.slice(0, 1000)).toMatch(/\.slice\(0, 25\)/);
  });
});

describe('the per-trainer totals query', () => {
  // `trainers`, not `pt_trainers`: the latter is empty in production and no
  // foreign key references it, so this panel listed nobody. See
  // ptOs.payouts.tenantIsolation.test.js for the verification.
  const trainerSessionsQuery = () => queryWith('FROM trainers t', 'LEFT JOIN done d');

  it('counts completed from the workout log, the same table as the Done tile', () => {
    // The breakdown used to read "0 done" beside a real Done figure because it
    // counted pt_sessions, where no code path ever writes 'completed'.
    const q = trainerSessionsQuery();
    const done = q.slice(q.indexOf('WITH done AS'), q.indexOf('booked AS'));
    expect(done).toMatch(/FROM\s+workout_sessions/);
    expect(done).not.toMatch(/FROM\s+pt_sessions/);
    expect(done).toMatch(/status\s*=\s*'completed'/);
  });

  it('keeps booked and missed on the diary, where they are actually written', () => {
    const q = trainerSessionsQuery();
    const booked = q.slice(q.indexOf('booked AS'));
    expect(booked).toMatch(/FROM\s+pt_sessions/);
    expect(booked).toMatch(/status\s*=\s*'scheduled'/);
    expect(booked).toMatch(/'cancelled','no_show'/);
  });

  it('lists only this organization\'s trainers and sessions', () => {
    const q = trainerSessionsQuery();
    expect(q).toContain('t.organization_id = $1');
    // Both CTEs carry the filter: without it a foreign session whose trainer_id
    // happens to match a local trainer is COUNTED against them.
    expect(q.match(/WHERE organization_id = \$1/g)).toHaveLength(2);
  });

  it('keeps trainers with no sessions this month', () => {
    // LEFT JOIN, not INNER: a manager scanning this list is looking for the
    // trainer with nothing on it as much as the busiest one.
    const q = trainerSessionsQuery();
    expect(q).toContain('LEFT JOIN done d   ON d.trainer_id = t.id');
    expect(q).toContain('LEFT JOIN booked b ON b.trainer_id = t.id');
    expect(q).toContain('COALESCE(d.completed, 0)');
    expect(q).toContain('COALESCE(b.scheduled, 0)');
  });

  it('gives workouts with no assigned trainer their own row', () => {
    // A client can train without a trainer assigned. Those completed workouts
    // still appear in Done, so dropping them here would make the breakdown
    // disagree with the tile above it.
    const q = trainerSessionsQuery();
    expect(q).toMatch(/UNION ALL/);
    expect(q).toContain("SELECT 'Unassigned'");
    expect(q).toContain('d.trainer_id IS NULL');
  });

  it('is actually given the org id — it used to take no parameters', () => {
    // pool.query(`…`) with no second argument is what the leak looked like.
    const at = SRC.indexOf('const { rows: trainer_sessions } = await pool.query(');
    expect(at).toBeGreaterThan(-1);
    const call = SRC.slice(at, SRC.indexOf(');', at) + 2);
    expect(call).toContain('`, bareParams);');
  });
});

// ── Session Activity's three numbers ───────────────────────────────────────
//
// The dashboard's Session Activity card reads Total / Done / Last month off
// session_stats. Those counted pt_sessions, which is the DIARY: booking a slot
// writes a row with status 'scheduled', and nothing in the product ever moves
// it on. Finishing a workout PATCHes workout_sessions.status on the workout
// log — a different table the booking never hears about.
//
// So Done and Last month were counting a status no code path writes. The card
// showed a real Total beside two zeros, and nothing about that looks broken:
// a studio that had not finished a workout all month would render identically.
//
// The table is the whole bug, so the table is what this asserts.

const statsQuery = () => queryWith('this_month_completed', 'last_month_completed');

describe('the session-stats query', () => {
  it('counts the workout log, not the booking diary', () => {
    const q = statsQuery();
    expect(q).toMatch(/FROM\s+workout_sessions/);
    expect(q).not.toMatch(/FROM\s+pt_sessions/);
  });

  it('takes Done from the status the workout log actually writes', () => {
    // workout_sessions.status is exactly 'in_progress' or 'completed'.
    expect(statsQuery()).toMatch(/status\s*=\s*'completed'/);
  });

  it('counts Total as every session started, finished or not — but not abandoned ones', () => {
    // Total is every session STARTED this month, in progress or finished.
    // Filtering it to completed would make Total equal Done and the card
    // would read 100% completion forever. The one exclusion is 'abandoned'
    // (migration 220): an empty log the sweep closed was never a session.
    const total = statsQuery().match(/COUNT\(\*\) FILTER \(([\s\S]*?)\)::INT AS this_month_total/);
    expect(total).not.toBeNull();
    expect(total[1]).not.toMatch(/status\s*=\s*'completed'/);
    expect(total[1]).not.toMatch(/'in_progress'/);
    expect(total[1]).toMatch(/status\s*<>\s*'abandoned'/);
  });

  it('reaches back exactly one month for Last month', () => {
    const q = statsQuery();
    expect(q).toMatch(/DATE_TRUNC\('month', CURRENT_DATE\) - INTERVAL '1 month'/);
  });

  it('compares this month against the same point last month, not the whole month', () => {
    // The badge compared a partial month with a finished one. On the 3rd that
    // produced a 450% swing in a studio that was simply three days in.
    const q = statsQuery();
    expect(q).toMatch(/last_month_completed_to_date/);
    expect(q).toMatch(/EXTRACT\(DAY FROM CURRENT_DATE\)/);
    // Capped at this month's start, so 31 March cannot count 1-3 March as
    // part of "last month up to the 31st".
    expect(q).toMatch(/LEAST\(/);
  });

  it('is scoped to the studio', () => {
    // Through the shared `orgBare1` fragment, which is
    // ' AND organization_id = $1' when a filter applies and '' when it does
    // not — the same way every bare-table query in this function scopes. A
    // count is exactly where another studio's rows would go unnoticed.
    expect(statsQuery()).toContain('${orgBare1}');
  });

  it('does not filter on a deleted_at the table does not have', () => {
    // workout_sessions hard-deletes; there is no deleted_at column. Carrying
    // the old clause across would have thrown on every dashboard load.
    expect(statsQuery()).not.toMatch(/deleted_at/);
  });
});
