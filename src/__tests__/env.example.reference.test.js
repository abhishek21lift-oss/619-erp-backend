'use strict';
// Every environment variable the service reads must appear in .env.example.
//
// ── Why ─────────────────────────────────────────────────────────────────────
//
// `.env.example` is the only file an operator reads before a deploy. On
// 2026-11-10 an audit found 73 variables that production code reads and the
// template never named: the whole Command Center threshold set, every cron
// switch, the trial/founder limits, `SUPER_ADMIN_REQUIRE_MFA`. None of them
// produce an error when missing — they silently take a default — so the gap
// was invisible from the running system. The same failure mode is documented
// in `rls.configDrift.test.js` for `ADMIN_DATABASE_URL`.
//
// A missing name in a doc is not a bug in the code. It is a bug in the thing
// that tells a human the code exists.
//
// ── What this does not check ────────────────────────────────────────────────
//
// That the default written in the comment is the default in the code. Parsing
// `Number(x) || 500` reliably across 180 files is not worth the fragility; the
// names are checked here, and `rls.configDrift.test.js` asserts the semantics
// of the variables where getting them wrong would be dangerous.
//
// Runtime variables (PATH, CI, the build SHA) are exempt: they are set by the
// platform, not chosen by an operator.

const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..');
const ENV_EXAMPLE = fs.readFileSync(path.join(SRC, '..', '.env.example'), 'utf8');

/**
 * Variables the platform or the build sets. An operator never assigns these,
 * so documenting them would be noise in a file meant to be edited.
 */
const RUNTIME = new Set([
  'PATH',
  'CI',
  'NODE_ENV',
  'JEST_WORKER_ID',
  'GIT_SHA',
  'SOURCE_COMMIT',
  'BUILD_TIME',
]);

/** Every `process.env.X` in production source, excluding tests and scripts. */
function usedVariables(dir = SRC, found = new Set()) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      usedVariables(full, found);
      continue;
    }
    if (!full.endsWith('.js')) continue;
    const source = fs.readFileSync(full, 'utf8');
    for (const match of source.matchAll(/process\.env\.([A-Z0-9_]+)/g)) {
      found.add(match[1]);
    }
  }
  return found;
}

describe('.env.example documents every variable the service reads', () => {
  it('finds a real set of variables', () => {
    // A path change that matched nothing would make the assertion below
    // vacuously true — the failure mode of every source-reading guard.
    expect(usedVariables().size).toBeGreaterThan(100);
  });

  it('names every one of them', () => {
    const undocumented = [...usedVariables()]
      .filter((name) => !RUNTIME.has(name))
      // A real declaration, not a substring: `AI_BASE_URL` must have its own
      // `# AI_BASE_URL=` line, which a mention inside `AI_BASE_URLS` does not
      // satisfy.
      .filter((name) => !new RegExp(`^[#\\s]*${name}\\s*=`, 'm').test(ENV_EXAMPLE))
      .sort();

    // Fix: add the name to .env.example, with its default, in the section it
    // belongs to. Do not add it to RUNTIME unless the platform really sets it.
    expect(undocumented).toEqual([]);
  });
});
