# Client Interview redesign — implementation report

Date: 2026-11-01
Scope: `619-erp-frontend`, `619-erp-backend`
Status: implemented and verified; CI green on both PRs. Migration verified on a throwaway database, not yet applied to a real one.

## What the screen is now

Four sections, in the order a trainer has the conversation:

1. **Work & lifestyle** — job details, sitting hours, meal regularity. Occupation
   type, screen time and activity level are shown read-only from the Lifestyle
   Assessment, with an edit link. Sitting hours, meal regularity and training
   days stay here (the target architecture assigns them to this step).
2. **Training background** — previous experience (history at intake), training
   history, days a week they can train, availability, preferences.
3. **Training challenges** — canonical multi-select barriers plus a conditional
   "what else" free text.
4. **Interview summary** — the client's own words, why now, and the trainer's
   summary (`notes`).

Behaviour:

- Progress is completed fields out of the fields **currently visible**; a
  conditional field that is hidden does not count.
- Anchor navigation between sections, a sticky action bar, loading skeleton.
- A completed interview opens as a record that labels client-stated answers and
  the trainer's summary apart, and can be edited in place.
- "Start new interview" creates a second record and leaves the completed one
  untouched.
- Drafts autosave locally under `client-interview-draft.v2:<clientId>` (matches
  the logout purge pattern) and are restored only when newer than the server
  row.
- Saves are diffs: only changed columns are sent, so legacy columns this form
  does not ask survive. A conditional answer the trainer switched off is sent
  as `''` (cleared), not orphaned.
- The Documents tab of the client profile now carries an interview snapshot
  (status, training history, barriers, trainer summary) above the screening
  links.

## Ownership decisions

| Fact | Owner |
|---|---|
| Occupation type, screen time, activity level | Lifestyle Assessment (read-only here) |
| Job details, sitting hours, meal regularity, training days | Interview |
| Previous workout experience (history at intake) | Interview (`previous_workout_experience`) |
| Current programme level | `pt_clients.workout_experience_level` (unchanged) |
| Prescribed training days | Goals |
| Training challenges, client's words | Interview (client-stated) |
| Trainer summary | Interview `notes` (trainer-written) |

## Backend changes

- `src/db/migrations/254_interview_assessment_fields.sql` — additive, idempotent:
  `job_details`, `occupation_other_details`, `previous_workout_experience`,
  `training_challenges TEXT[]`, `challenge_other`, `important_client_statements`,
  plus a CHECK on the challenge vocabulary and column comments. Existing rows are
  untouched.
- `src/modules/pt-os/client-journey.service.js` — extended allow-list, enum
  validation for experience, array validation/dedupe for challenges, `[] → NULL`,
  and one completion check that accepts text, numbers and chosen challenges.
- `src/modules/pt-os/client-facts.js` — new `describeInterview()`: a
  CLIENT-STATED block, a separate TRAINER'S NOTES block, explicit NOT RECORDED,
  and a closing line that PAR-Q / medical clearance remain authoritative.
  The context key was renamed `interviewLifestyle → interview`.
- `src/routes/ai.js` — the workout prompt now includes `describeInterview()`;
  `WORKOUT_PROMPT_VERSION` is `2026-11-01.interview`.

## Frontend changes

- `src/components/pt-os/interview/questions.ts` — the four-section model, canonical
  option values, conditional visibility, progress helpers, `answersFrom()`
  (trims Postgres numeric scale).
- `src/components/pt-os/interview/InterviewSection.tsx` — section renderer with
  textareas, selects and the shared `MultiSelectChips`; `SourceFactsCard` for the
  read-only lifestyle facts. A failed lifestyle read is shown as "Unavailable",
  not as "no assessment".
- `src/app/(chrome)/pt-os/interview/page.tsx` — hero/progress, anchor nav,
  edit/view modes, diff save, completion summary, start-new, draft restore.
- `src/components/pt-os/client/InterviewSnapshotCard.tsx` — self-fetching
  snapshot for the profile's Documents tab.
- `src/lib/journey.ts` — `ClientInterview` extended with the new nullable fields.
- `src/components/pt-os/MultiSelectChips.tsx` — accepts a readonly options array
  (type-level only).

## Verification actually executed

| Check | Command | Result |
|---|---|---|
| Backend tests | `npx jest --runTestsByPath src/__tests__/clientJourney.service.test.js src/__tests__/clientFacts.test.js --silent` | 2 suites, **63 tests passed** |
| Backend lint | `npx eslint` on the five changed JS files | no output (clean) |
| Frontend typecheck | `npm run typecheck` | clean |
| Interview page tests | `npx vitest run src/__tests__/interview-page.test.tsx` | **16 passed** |
| Snapshot card tests | `npx vitest run src/__tests__/interview-snapshot-card.test.tsx` | **3 passed** |
| Journey / ratchet / page | `npx vitest run src/__tests__/interview-page.test.tsx src/__tests__/silent-catch-ratchet.test.ts src/__tests__/client-journey.test.tsx` | 3 files, **38 passed** |
| Profile / intake regressions | `npx vitest run client-profile-render client-profile-wiring client-intake-fields client-tab-links goal-icons` | 5 files, **58 passed** |
| Frontend lint | `npx eslint` on every changed TS/TSX file | 0 errors; 16 pre-existing warnings in `clients/[id]/page.tsx` |
| API contract | `npm run api-contract` | 825 backend routes, 475 frontend call sites; every call resolves |
| Production build | `rm -rf .next && NEXT_PUBLIC_API_URL=… npm run build` | succeeded (Next.js 16.4.3); first run crashed inside Next with a stale `.next` cache |
| CI — backend | ESLint, Jest, WhatsApp seam, dependency audit | all green |
| CI — frontend | ESLint, TypeScript, Vitest, E2E (real Postgres + browser), dependency audit, production build | all green |
| Migration on throwaway PostgreSQL 16 | `psql -f 254…sql` twice | applies fresh; re-applies cleanly, constraint present once; rejects an unknown challenge key and an unknown experience level |

Two defects were caught by CI on the first run and fixed: a duplicated closing
paren in migration 254's challenge CHECK (it did not parse on any fresh database),
and an ambiguous E2E locator — `getByText('Interview completed')` matched both the
completed banner and the toast ("Interview completed.") under strict mode. The spec
now matches exactly, and both workflows are green.

Regression found and fixed during this work: completing a draft that already had
answers did nothing unless a field was also edited (the status-only save was
treated as "nothing to save"). The page now always sends a completion.

`vitest.config.ts` now excludes `.worktrees/**`, so the nested checkouts under the
repo are not run as duplicate copies of the suite.

## Not done / limitations

- **Migration not applied to a real environment.** It was verified on a throwaway
  PostgreSQL 16 (fresh and re-run); `npm run migrate` still has to run on the
  target database before the new fields are usable there.
- **No manual browser pass.** The E2E suite now runs the interview flow against a
  real app and Postgres in CI, so the flow is exercised; layout at phone/desktop
  widths has not been looked at by a person.
- **AI prompt not exercised against a live model.** The prompt text is unit-tested
  through `describeInterview()`; no generation was run.
- **Client 360 context endpoint** (`GET /api/ai/workout/context/:id`) still returns
  the fact set it returned before; the new interview fields reach the model through
  the generation prompt and are shown on the profile card, not through that
  endpoint's response.
- The production build needed `NEXT_PUBLIC_API_URL` only because `next.config.js`
  throws without it in production mode; the value used was the public example, and
  no deploy was performed.
