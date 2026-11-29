# Workout System Implementation Plan

**Status:** Complete 2026-11-04. Verification evidence is recorded in `docs/audits/WORKOUT_SYSTEM_FULL_AUDIT.md` §20.

**Goal:** Close all 25 audit findings in the approved order without rewriting working architecture.

**Architecture:** Extend existing routes/modules; add engines as pure modules behind the current API shapes. All schema changes are additive. The AI recommends; deterministic validation enforces; the trainer approves.

**Spec:** `docs/audits/WORKOUT_SYSTEM_FULL_AUDIT.md`

## Global constraints

- No breaking API change without a compatibility path.
- No destructive migration. Add columns/tables; widen CHECK constraints; backfill separately.
- Preserve every item in audit §14.
- Every new branch/loop/parser gets a test.
- Real-DB, authorization and regression verification before closure.
- Powerlifting is a first-class goal: Base → Strength → Intensification → Peaking → Taper, % training max, RPE/RIR autoregulation, e1RM tracking, trainer-controlled progression.

## Phases

| # | Scope | Acceptance |
|---|---|---|
| 1 | W-01 authz | Member gets 403 on `GET /api/workouts/plans`; trainer still reads; authz matrix updated |
| 2 | W-05 clearance | `cleared`/`conditional`/`blocked`/`unknown` state machine; unknown requires explicit trainer override; restrictions enforced; tests for each state |
| 3 | W-02 lifecycle | Retire/patch routes; assign retires other active rows by default; one current assignment resolver; member portal returns one |
| 4 | W-03/W-04 preservation | Member log persists RPE/RIR/tempo/rest/notes; AI save persists warm-up sets, target weight, supersets, RIR, alternatives, cues, warm-up/cool-down blocks |
| 5 | W-06 goals | Canonical 9-goal module + 14→9 map; DB enum widened; AI save no longer nulls known goals |
| 6 | W-07/W-08 generation | Client facts read session minutes + equipment; prompt carries duration/goals/RIR/blocks; deterministic generator produces N days; save sends full draft and assigns |
| 7 | P2 advanced | Alternatives, mobility, volume/deload progression, split/volume/intensity/recovery engines, strict validation, capacity, warm-up visibility, powerlifting periodization |
| 8 | P3 + verification | Comments, middleware consistency, naming, flake; real-DB + authz + regression runs; audit closure evidence |

## Task detail

### Phase 1 — W-01

- Modify `src/routes/workouts.js:152` → `auth, requireTrainer`.
- Modify `src/__tests__/memberAuthzMatrix.authz.test.js` → drop the `GET /api/workouts/plans` exemption.
- Test `src/__tests__/workouts.plans.test.js` → member 403, trainer 200.

### Phase 2 — W-05

- New `src/modules/pt-os/clearance.js` → `normaliseClearance(form)`, `clearanceDecision({ status, risk_level, restrictions })` returning `{ status, may_program, requires_ack, restrictions, reason }`.
- Widen `pt_parq_forms.workout_gate_status` CHECK to `blocked|cleared|conditional` (additive migration).
- `programming-rules.js` gate exposes `conditional` and `may_program` true only for `cleared`/`conditional`.
- `routes/ai.js` blocks `unknown` with `CLEARANCE_REQUIRED` unless `body.acknowledge_unscreened === true`; conditional proceeds with restrictions and a persisted warning.
- `checkScreeningGate` returns `conditional` instead of blocking.
- Tests: each status, override, restriction injection.

### Phase 3 — W-02

- Migration: `workout_assignments.retired_at`, `retire_reason`.
- New `src/modules/pt-os/assignment-lifecycle.js` → `retireOtherActive(client, org, exceptId)`, `resolveCurrentAssignment(rows)`.
- Routes: `POST /assignments/:id/retire`, `PATCH /assignments/:id`.
- `/assign` and `acceptGeneration` retire others unless `keep_existing === true`.
- Member `/api/me/workout` returns the resolved current assignment only; add `/workout/current`.
- Tests: retire, one-current, assign-retires, member one.

### Phase 4 — W-03/W-04

- Migration: `workout_exercises.rir numeric`, `alternatives jsonb`, `cues jsonb`; `workout_plans.warmup_protocol jsonb`, `mobility_protocol jsonb`, `cooldown_protocol jsonb`.
- `member-training.service.js` accepts and writes `rpe`, `rir`, `tempo`, `rest_seconds`, `notes` (confirm columns; add `tempo`/`notes` if absent).
- `plan-materialise.js` maps `rir` separately, keeps `target_weight`, `warmup_sets`, `superset_group`, writes alternatives/cues/protocols.
- `workouts.js` select/insert/update includes new fields.
- Tests: round-trip member set fields; materialise round-trip.

### Phase 5 — W-06

- New `src/modules/pt-os/goal-classification.js` → `CANONICAL_GOALS` (9), `classifyGoal(raw)`, `LEGACY_MAP`.
- Migration: widen `workout_plans.goal` CHECK to canonical + legacy values.
- `plan-materialise.js` uses `classifyGoal`.
- `client-facts.js` emits canonical goal with source.
- Frontend goal lists use canonical values.
- Tests: 14→9 map, unknown → null, legacy accepted.

### Phase 6 — W-07/W-08

- `client-facts.js` reads `pt_clients.equipment` and `session_minutes`; add `session_minutes` to FIELDS.
- `client-context.js` includes capacity block.
- `prompts/system.js` adds duration, RIR, warm-up, mobility, alternatives, cool-down, stretching.
- `workout-generator.js` accepts `daysPerWeek`, `sessionMinutes`, `clearance`, `history`; emits N sessions.
- `workout-generator.routes.js` uses screening gate.
- Frontend mirror + save sends full draft, real weeks/days, assigns.
- Tests: N-day output, duration constraint, save payload.

### Phase 7 — P2

- `exercise-selection.js`, `workout-split.js`, `training-volume.js`, `intensity-prescription.js`, `recovery-management.js`, `workout-validation.js`.
- `progression.js` volume/block/deload.
- `powerlifting.js`: block templates, %TM, RPE/RIR, e1RM, trainer progression; `workout_training_maxes` table; plan periodization fields.
- UI: alternatives/cues/RIR/warm-up visible; one generator entry.
- Tests per engine, plus powerlifting block sequence.

### Phase 8 — P3 + verification

- Fix comments, redundant middleware, `rpe`/`rir` naming.
- Run backend pure + route + authz suites; frontend suites.
- Start local Postgres and run `RLS_TEST_DATABASE_URL` suites.
- Update `WORKOUT_SYSTEM_FULL_AUDIT.md` with closure evidence and remaining limits.
