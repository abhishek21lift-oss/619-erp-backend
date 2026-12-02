'use strict';
// Relative dates for the real-database fixtures.
//
// A fixture that describes a term still running must not be pinned to a
// calendar date: the suite turns red the day that date passes. These helpers
// keep the fixture relative to the day the test runs.
const iso = (d) => d.toISOString().slice(0, 10);

/** Today, as YYYY-MM-DD. */
const today = () => iso(new Date());

/** First day of the month `months` away from today (negative = past). */
function addMonths(months) {
  const d = new Date();
  d.setUTCDate(1); // month-end rollover would otherwise skip a month
  d.setUTCMonth(d.getUTCMonth() + months);
  return iso(d);
}

module.exports = { today, addMonths };
