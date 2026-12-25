const router = require('express').Router();
const pool = require('../../db/pool');
const { auth, requireTrainer } = require('../../middleware/auth');
const { requireFeature } = require('../../lib/features');
const { validate } = require('../../middleware/validate');
const { z } = require('../../lib/validation');
const { tenantScope, orgIdOf, orgWhere } = require('../../lib/tenant-db');
const { clientInOrg } = require('../../lib/orgGuard');
const scoring = require('./fitness-scoring');
const flexibilityProtocol = require('./flexibility-protocol');
const goalScoring = require('./goal-scoring');
const lifestyleScoring = require('./lifestyle-scoring');
const nutritionScoring = require('./nutrition-scoring');
const mobilityScoring = require('./mobility-scoring');
const postureScoring = require('./posture-scoring');
const strengthLogs = require('./strength-logs.repo');
const assessmentsRepo = require('./assessments.repo');
const assessmentFacts = require('./assessment-facts');
const retests = require('./retests.service');
const logger = require('../../lib/logger');
const { logActivity } = require('../../lib/activityLog');
const { today: studioToday, mondayOf, dbDate } = require('../../lib/appTime');
const { optionalNumber } = require('../../lib/zodNumbers');
const { rejectMovedFieldsMiddleware } = require('../../lib/fieldOwnership');
const { parseClientPhoto, PhotoInputError } = require('../../lib/clientPhoto');

// Facts these forms used to write that another module owns. The columns stay
// readable as legacy fallbacks; a supplied value is a 422 naming the owner.
const MOVED_LIFESTYLE_FIELDS = {
  occupation_type: { owner: 'Client Interview', endpoint: 'POST /api/pt-os/clients/:id/interviews' },
  sitting_hours: { owner: 'Client Interview', endpoint: 'POST /api/pt-os/clients/:id/interviews' },
  meal_regularity: { owner: 'Client Interview', endpoint: 'POST /api/pt-os/clients/:id/interviews' },
  workout_experience_level: { owner: 'Client enrolment', endpoint: 'POST/PATCH /api/pt-os/clients' },
  food_preferences: { owner: 'Nutrition', endpoint: 'POST/PATCH /api/progress/nutrition-assessments' },
  water_intake_liters: { owner: 'Nutrition', endpoint: 'POST/PATCH /api/progress/nutrition-assessments' },
  meal_frequency: { owner: 'Nutrition', endpoint: 'POST/PATCH /api/progress/nutrition-assessments' },
  breakfast_habit: { owner: 'Nutrition', endpoint: 'POST/PATCH /api/progress/nutrition-assessments' },
  late_night_eating: { owner: 'Nutrition', endpoint: 'POST/PATCH /api/progress/nutrition-assessments' },
  motivation_to_exercise: { owner: 'Goal', endpoint: 'POST/PATCH /api/progress/goals' },
};

const MOVED_NUTRITION_FIELDS = {
  alcoholic_drinks_per_week: { owner: 'Lifestyle', endpoint: 'POST/PATCH /api/progress/lifestyle-assessments' },
  meal_timing_consistency: { owner: 'Client Interview', endpoint: 'POST /api/pt-os/clients/:id/interviews' },
  medical_conditions: { owner: 'PAR-Q', endpoint: 'POST/PATCH /api/pt-os/parq/forms' },
};

const MOVED_MOBILITY_FIELDS = {
  sit_reach_cm: { owner: 'Fitness Testing', endpoint: 'POST/PATCH /api/progress/assessments' },
};

// The starting baseline and the Interview-derived barriers/motivation reason
// are write-once evidence: the create route snapshots them, and an edit may
// not rewrite history.
const MOVED_GOAL_STARTING_FIELDS = {
  starting_weight: { owner: 'Goal baseline (create only)', endpoint: 'POST /api/progress/goals' },
  starting_body_fat_pct: { owner: 'Goal baseline (create only)', endpoint: 'POST /api/progress/goals' },
  motivation_reason: { owner: 'Goal snapshot (create only)', endpoint: 'POST /api/progress/goals' },
  biggest_challenges: { owner: 'Goal snapshot (create only)', endpoint: 'POST /api/progress/goals' },
};

// The studio trainer only. server.js mounts this router behind requireTrainer
// too; declaring it here as well means the guard travels with the router and
// cannot be lost if the mount is edited or the router is mounted again.
router.use(auth, requireTrainer);

// The assessment suite is the 'screening' capability in the feature registry
// (PAR-Q/consent are legal onboarding and live under /api/pt-os, not here).
// The nav has no separate page for these forms yet, but the API has to agree
// with the operator's toggle either way.
router.use([
  '/assessments',
  '/lifestyle-assessments',
  '/nutrition-assessments',
  '/mobility-performance-assessments',
  '/posture-assessments',
], requireFeature('screening'));

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/**
 * Runs `fn` with the per-client assessment-number lock held.
 *
 * The forms used `(SELECT COUNT(*)+1 ...)` inside their INSERT, so two saves
 * for one client at the same moment both read the same count and both became
 * "Assessment 3" — the history then shows two third assessments and no
 * second. A transaction-scoped advisory lock keyed per form and client makes
 * the read and the insert one step. The lock is released by COMMIT/ROLLBACK,
 * and the connection in every case.
 */
async function withNumberLock(key, fn) {
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN');
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`assessment:${key}`]);
    const out = await fn(tx);
    await tx.query('COMMIT');
    return out;
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    tx.release();
  }
}

function num(v, fallback = 0) {
  if (v === null || v === undefined || v === '') return fallback;
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : fallback;
}

// Below any plausible adult waist/iliac/hip measurement in centimetres; values
// in this range are almost always inches entered without converting.
const MIN_GIRTH_CM = 50;


// A number with a plausible range. Nothing on these forms was range-checked
// on either side: a stress level of 55 on a 1-10 scale, -3 hours of sleep and
// a 150% body-fat target were all stored, and the scores built on them.
const numIn = (min, max) => z.coerce.number().min(min).max(max).optional().nullable();
const intIn = (min, max) => z.coerce.number().int().min(min).max(max).optional().nullable();

// Free text: bounded here, and the same bound is the field's maxLength on the
// page, so a long note is stopped as it is typed rather than at the last Save.
const text = (max) => z.string().max(max).optional().nullable();
const textList = (item = 200, count = 40) => z.array(z.string().max(item)).max(count).optional().nullable();
const coachNotesSchema = z.record(z.string().max(60), z.string().max(2000)).optional().nullable();

// An assessment is of something that has happened. The screening gate and
// every "latest" read order by this date, so a future-dated one would sit on
// top of today's. One day of slack for a device clock ahead of the server's.
const pastDate = () => z.string().optional().nullable().refine(
  (v) => !v || (!Number.isNaN(Date.parse(v)) && Date.parse(v) <= Date.now() + 86400000),
  { message: 'Date must be a valid date, not in the future' }
);

const assessmentCreateSchema = {
  body: z.object({
    client_id: z.string(),
    trainer_id: z.string().optional().nullable(),
    assessment_date: pastDate(),
    assessment_type: z.enum(['initial', 'week_4', 'week_8', 'week_12', 'monthly', 'quarterly', 'follow_up', 'custom']).optional(),
    assessment_notes: text(2000),
    age: intIn(5, 110), gender: z.enum(['Male', 'Female', 'Other']).optional().nullable(),

    // Step 1 — Blood Pressure
    // Outside these a reading is a typo, not a patient: 900/60 used to be
    // stored with no category, which also switched the safety stop off.
    bp_systolic: numIn(60, 260), bp_diastolic: numIn(30, 160), resting_heart_rate: numIn(25, 220), resting_spo2: numIn(50, 100),

    // Step 2 — Anthropometric
    weight: numIn(20, 350), height_cm: numIn(80, 250), waist_cm: numIn(30, 250), waist_iliac_cm: numIn(30, 250), hips_cm: numIn(30, 250), neck_cm: numIn(15, 80), chest_cm: numIn(40, 250),
    arm_right_cm: numIn(10, 100), arm_left_cm: numIn(10, 100), thigh_right_cm: numIn(20, 150), thigh_left_cm: numIn(20, 150),
    calf_right_cm: numIn(15, 100), calf_left_cm: numIn(15, 100),

    // Step 3 — Body Composition
    body_comp_method: z.enum(['BIA Machine', 'Skinfold', 'DEXA', 'Manual', 'Other']).optional().nullable(),
    body_fat_pct: numIn(2, 75), muscle_mass_pct: numIn(5, 80), visceral_fat: numIn(1, 60), subcutaneous_fat_pct: numIn(1, 70),
    body_water_pct: numIn(20, 80), bone_mass_kg: numIn(0.5, 10), bmr: numIn(500, 5000), bmr_auto_suggested: z.boolean().optional(),
    metabolic_age: intIn(10, 110),

    // Step 4 — Cardiorespiratory Endurance
    cardio_test_type: z.enum(['YMCA 3-Minute Step Test', 'Rockport 1-Mile Walk', 'Cooper 12-Minute Run', 'Bruce Protocol', 'Harvard Step Test', 'Custom']).optional().nullable(),
    cardio_test_data: z.record(z.string(), z.unknown()).optional().nullable(),

    // Step 5 — Muscular Strength (two distinct tests required, same battery
    // pattern as Endurance below — any exercise can be tested, but exactly
    // two are needed to complete the step)
    strength_exercise: z.string().max(100).optional().nullable(),
    strength_exercise_2: z.string().max(100).optional().nullable(),
    strength_test_data: z.record(z.string(), z.unknown()).optional().nullable(),

    // Step 6 — Muscular Endurance (two distinct tests required)
    endurance_test_type: z.enum(['Push Up Test', 'Curl Up Test', 'Wall Sit', 'Plank', 'Bodyweight Squat', 'Custom']).optional().nullable(),
    endurance_test_type_2: z.enum(['Push Up Test', 'Curl Up Test', 'Wall Sit', 'Plank', 'Bodyweight Squat', 'Custom']).optional().nullable(),
    endurance_test_data: z.record(z.string(), z.unknown()).optional().nullable(),

    // Step 7 — Flexibility. The K11 four-test battery (v3 payload, shape and
    // rules in flexibility-protocol.js) or a legacy {test1, test2} blob —
    // legacy payloads stay readable and round-trip unchanged forever.
    flexibility_test_data: z.record(z.string(), z.unknown()).optional().nullable(),

    posture_notes: text(2000),
    health_notes: text(2000),
    trainer_notes: text(2000),
    testing_conditions: text(2000),
    // An acknowledged skip of the blood-pressure reading (see BP_REQUIRED).
    bp_not_measured: z.boolean().optional(),
  }),
};

// Edit: the same rules, every field optional, the client not movable.
const assessmentUpdateSchema = {
  body: assessmentCreateSchema.body.omit({ client_id: true }).partial(),
};

router.get('/assessments', auth, wrap(async (req, res) => {
  const { client_id, limit, offset } = req.query;
  const where = []; const params = [];
  if (client_id) { params.push(client_id); where.push(`client_id = $${params.length}`); }
  // Multi-tenant isolation (Phase 1): only the caller's org's assessments.
  // Qualify with the pa alias — this query joins `trainers`, which also has an
  // organization_id column, so an unqualified reference is ambiguous.
  const scope = tenantScope(req);
  params.push(scope.orgId); where.push(`pa.organization_id = $${params.length}`);
  const lim = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 200);
  const off = Math.max(parseInt(offset, 10) || 0, 0);
  params.push(lim); const limIdx = params.length;
  params.push(off); const offIdx = params.length;
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { rows } = await pool.query(
    `SELECT pa.*, t.name AS trainer_name FROM pt_assessments pa
     LEFT JOIN trainers t ON t.id = pa.trainer_id AND t.organization_id = pa.organization_id ${whereSql}
     ORDER BY assessment_date DESC, created_at DESC, id DESC LIMIT $${limIdx} OFFSET $${offIdx}`, params
  );
  res.json({ data: rows });
}));

// Numeric columns come back from pg as strings; the scoring wants numbers.
const ASSESSMENT_NUMERIC = [
  'bp_systolic', 'bp_diastolic', 'resting_heart_rate', 'resting_spo2',
  'weight', 'height_cm', 'waist_cm', 'waist_iliac_cm', 'hips_cm', 'neck_cm', 'chest_cm',
  'arm_right_cm', 'arm_left_cm', 'thigh_right_cm', 'thigh_left_cm', 'calf_right_cm', 'calf_left_cm',
  'body_fat_pct', 'muscle_mass_pct', 'visceral_fat', 'subcutaneous_fat_pct', 'body_water_pct',
  'bone_mass_kg', 'bmr', 'metabolic_age',
];
const ASSESSMENT_INPUTS = [
  ...ASSESSMENT_NUMERIC, 'assessment_type', 'assessment_date', 'body_comp_method',
  'cardio_test_type', 'cardio_test_data', 'strength_exercise', 'strength_exercise_2', 'strength_test_data',
  'endurance_test_type', 'endurance_test_type_2', 'endurance_test_data', 'flexibility_test_data',
  'posture_notes', 'health_notes', 'trainer_notes', 'testing_conditions',
];

/** A stored test, read back as the request body that would have produced it. */
function assessmentAsBody(row) {
  const out = {};
  for (const k of ASSESSMENT_INPUTS) {
    const v = row[k];
    out[k] = ASSESSMENT_NUMERIC.includes(k) && v != null ? Number(v) : v;
  }
  // dbDate, not toISOString(): a DATE is studio-local midnight, so in IST the
  // ISO instant is the previous day and every edit silently re-dated the test.
  if (row.assessment_date) out.assessment_date = dbDate(row.assessment_date);
  // A BMR the server suggested is re-derived from the new weight, not frozen.
  if (row.bmr_auto_suggested) out.bmr = null;
  return out;
}

/** A JSONB column as an object, whichever form the driver or a mock returns it in. */
function asObject(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return null; }
}

async function demographics(req, clientId, b) {
  // Age and gender pick the norm band every result is graded against, so the
  // client record decides them. They used to come from the request first,
  // which let a stale or wrong value on the page grade a 45-year-old woman
  // against 25-year-old male norms. The request is only a fallback for a
  // record that has no date of birth or gender yet.
  const { rows: [c] } = await pool.query(
    'SELECT dob, gender, workout_experience_level FROM pt_clients WHERE id = $1 AND organization_id = $2',
    [clientId, tenantScope(req).orgId],
  );
  let age = null;
  if (c && c.dob) {
    const dob = new Date(c.dob);
    const today = new Date();
    age = today.getFullYear() - dob.getFullYear() - (today < new Date(today.getFullYear(), dob.getMonth(), dob.getDate()) ? 1 : 0);
  }
  const experienceLevel = c && typeof c.workout_experience_level === 'string'
    ? c.workout_experience_level.trim() : '';
  return {
    age: age ?? b.age ?? null,
    gender: (c && c.gender) || b.gender || null,
    // The recorded training level is the context that keeps a trained
    // athlete's 40–50 bpm resting rate from being flagged as bradycardia.
    athlete: experienceLevel === 'athlete',
    // K11's beginner rule reads the same recorded field; it is not inferred
    // from age, body weight or any other measurement.
    beginner: experienceLevel === 'beginner',
    // A blank field is not proof the client is trained; the strength warning
    // still asks the trainer to confirm before a maximal 1RM test.
    experienceMissing: !experienceLevel,
  };
}

/**
 * Every derived column of a fitness test, from its inputs. Shared by create
 * and edit so the two can never score the same numbers differently.
 * Returns `{ error }` when the safety rules refuse the test.
 */
function computeAssessment(b, age, gender, opts = {}) {
  // ── Step 1: Vitals ──
  const bpCategory = scoring.classifyBp(b.bp_systolic ?? null, b.bp_diastolic ?? null);
  const rhrCategory = scoring.classifyRhr(b.resting_heart_rate ?? null);
  const spo2Category = scoring.classifySpo2(b.resting_spo2 ?? null);
  // Clinical labels above; this is the exercise-safety decision that uses
  // them. It is deliberately not the same thing as a diagnosis.
  const vitalsSafety = scoring.assessVitalsSafety({
    systolic: b.bp_systolic ?? null,
    diastolic: b.bp_diastolic ?? null,
    restingHeartRate: b.resting_heart_rate ?? null,
    restingSpo2: b.resting_spo2 ?? null,
    athlete: Boolean(opts.athlete),
  });
  const exertion = [b.cardio_test_type, b.strength_exercise, b.strength_exercise_2, b.endurance_test_type, b.endurance_test_type_2]
    .some((v) => v != null && v !== '');
  // An unsafe resting reading stops the exertion tests: a step test, a 1RM or
  // an endurance set to failure on top of it is the risk the reading exists to
  // catch. The reading itself, the measurements and flexibility are still
  // recorded.
  if (vitalsSafety.level === 'stop' && exertion) {
    const code = bpCategory === 'Hypertensive Crisis' || bpCategory === 'Hypertension Stage 2'
      ? 'BP_UNSAFE'
      : spo2Category === 'Moderate Hypoxia' || spo2Category === 'Severe Hypoxia' ? 'SPO2_UNSAFE'
        : rhrCategory === 'High' ? 'RHR_UNSAFE' : 'VITALS_UNSAFE';
    return { error: { status: 400, code,
      message: `${vitalsSafety.reasons[0]} Cardio, strength and endurance tests cannot be recorded. Refer for medical clearance where indicated.` } };
  }
  // No reading at all used to pass the same check: a 1RM and a step test
  // were recorded with blood pressure never taken. The trainer may still
  // skip it, but must say so.
  const hasBp = b.bp_systolic != null || b.bp_diastolic != null;
  if (exertion && !hasBp && !b.bp_not_measured) {
    return { error: { status: 400, code: 'BP_REQUIRED',
      message: 'Take a resting blood pressure before recording cardio, strength or endurance tests — or confirm it was not measured.' } };
  }

  // ── Step 2: Anthropometric ──
  // A 40 cm adult waist is almost always inches entered in a cm field. Refuse
  // girths below any plausible adult measurement so the stored risk is not nonsense.
  const smallGirths = [['waist_cm', 'Waist'], ['waist_iliac_cm', 'Waist (iliac)'], ['hips_cm', 'Hips']]
    .filter(([key]) => b[key] != null && Number(b[key]) > 0 && Number(b[key]) < MIN_GIRTH_CM)
    .map(([key, label]) => `${label} ${Number(b[key])} cm (${Math.round(Number(b[key]) * 2.54 * 10) / 10} cm if inches)`);
  if (smallGirths.length) {
    return { error: { status: 400, code: 'ANTHROPOMETRIC_UNIT',
      message: `These girth values look like inches, not cm: ${smallGirths.join(', ')}. Convert to cm (× 2.54) before saving.` } };
  }
  const bmi = scoring.calcBmi(b.weight, b.height_cm);
  const waistHipRatio = scoring.calcWhr(b.waist_cm, b.hips_cm);
  // Norms only where the recorded sex supports them. Waist risk comes from
  // waist_iliac_cm, the umbilicus/iliac landmark the supplied table names,
  // never the narrowest-waist reading used by WHR.
  const bmiCategory = scoring.classifyBmi(bmi);
  const waistRisk = scoring.classifyWaistRisk(b.waist_iliac_cm ?? null, gender);
  const whrRisk = scoring.classifyWhrRisk(waistHipRatio, gender);
  const bodyFatCategory = scoring.classifyBodyFat(b.body_fat_pct ?? null, gender);

  // ── Step 3: Body Composition ──
  const leanBodyMass = scoring.calcLeanBodyMass(b.weight, b.body_fat_pct);
  const fatMass = scoring.calcFatMass(b.weight, b.body_fat_pct);
  let bmr = b.bmr ?? null;
  let bmrAutoSuggested = false;
  if (bmr == null) {
    bmr = scoring.calcBmr(b.weight, b.height_cm, age, gender);
    bmrAutoSuggested = bmr != null;
  }

  // ── Step 4: Cardio ── (formula depends on the selected test)
  const cd = { ...(b.cardio_test_data || {}) };
  let vo2Max = null;
  let cardioCategory = null;
  if (b.cardio_test_type === 'Rockport 1-Mile Walk') {
    vo2Max = scoring.calcVo2MaxRockport(b.weight, age, gender, num(cd.timeMin, null), num(cd.heartRate, null));
  } else if (b.cardio_test_type === 'Cooper 12-Minute Run') {
    vo2Max = scoring.calcVo2MaxCooper(num(cd.distanceMeters, null));
  } else if (b.cardio_test_type === 'Bruce Protocol') {
    vo2Max = scoring.calcVo2MaxBruce(num(cd.treadmillMinutes, null));
  } else if (b.cardio_test_type === 'Harvard Step Test') {
    const pei = scoring.calcHarvardPei(num(cd.durationSec, null), num(cd.pulse1, null), num(cd.pulse2, null), num(cd.pulse3, null));
    cardioCategory = scoring.classifyHarvardPei(pei);
    cd.pei = pei;
  } else if (b.cardio_test_type === 'YMCA 3-Minute Step Test') {
    cardioCategory = scoring.classifyStepTestRecovery(num(cd.recoveryHr, null), age, gender);
  }
  if (vo2Max != null && !cardioCategory) cardioCategory = scoring.classifyVo2Max(vo2Max, age, gender);

  // ── Step 5: Strength (two-test battery; the combined score averages both) ──
  const sd = b.strength_test_data && typeof b.strength_test_data === 'object' && !Array.isArray(b.strength_test_data)
    ? { ...b.strength_test_data } : {};
  const lifts = [];
  const oneRmFor = (t, exercise) => {
    const formula = t.formula === 'brzycki' ? 'brzycki' : 'epley';
    const oneRm = t.isDirect ? num(t.direct1RM, null) : scoring.calc1RM(num(t.weightKg, null), num(t.reps, null), formula);
    if (oneRm != null && exercise) {
      lifts.push({
        exerciseName: exercise, oneRm, formula, direct: Boolean(t.isDirect),
        weightKg: t.isDirect ? oneRm : num(t.weightKg), reps: t.isDirect ? 1 : num(t.reps),
      });
    }
    return oneRm;
  };
  const strengthOneRm1 = oneRmFor(sd.test1 || {}, b.strength_exercise);
  const strengthOneRm2 = oneRmFor(sd.test2 || {}, b.strength_exercise_2);
  // K11 norms need the sex- and age-specific table. K11 tables exist only for
  // Bench Press and Leg Press; every other lift (including Squat, which K11
  // names without supplying percentiles) returns no category.
  const strengthDetail1 = scoring.classifyStrengthDetail(strengthOneRm1, b.weight ?? null, b.strength_exercise || null, gender, age);
  const strengthDetail2 = scoring.classifyStrengthDetail(strengthOneRm2, b.weight ?? null, b.strength_exercise_2 || null, gender, age);
  const strengthCategory = strengthDetail1 ? strengthDetail1.category : null;
  const strengthCategory2 = strengthDetail2 ? strengthDetail2.category : null;
  // Percentile detail belongs to the test it was computed from. It rides in
  // the existing JSONB (no migration); the category columns stay the source
  // for the dashboard, score and historical rows. Explicit nulls on every
  // recompute, so editing a lift to an unsupported one cannot leave stale
  // K11 detail behind.
  const withK11Detail = (test, detail) => (test && typeof test === 'object' && !Array.isArray(test)
    ? {
      ...test,
      k11_percentile: detail ? detail.percentile : null,
      k11_age_band: detail ? detail.ageBand : null,
      strength_ratio: detail ? detail.ratio : null,
    }
    : test);
  if (sd.test1 != null) sd.test1 = withK11Detail(sd.test1, strengthDetail1);
  if (sd.test2 != null) sd.test2 = withK11Detail(sd.test2, strengthDetail2);
  // K11: beginners should not undergo an initial maximal 1RM test — their
  // priority is technique. A missing experience level is also flagged: a blank
  // field cannot be read as "trained". This is a warning, not a new safety
  // gate; existing vitals/medical stops remain the only blockers.
  const hasStrengthTest = Boolean(b.strength_exercise || b.strength_exercise_2);
  const strengthWarning = hasStrengthTest && opts.beginner
    ? 'K11 guidance: beginners should not perform an initial maximal 1RM test — prioritise movement technique. Record a comfortable submaximal set (8–12 reps) in Strength Tracking instead.'
    : hasStrengthTest && opts.experienceMissing
      ? 'Workout experience level is not recorded. K11 guidance is that beginners should not perform an initial maximal 1RM test — record the client\'s experience level and confirm a maximal test is appropriate before relying on this result.'
      : null;

  // ── Step 6: Endurance (two tests, combined into one averaged score) ──
  const ed = b.endurance_test_data || {};
  const t1 = ed.test1 || {};
  const t2 = ed.test2 || {};
  // Interpret by the test's own protocol: rep-based tests use repetitions,
  // time-based tests use duration. A stray value in the other field is ignored
  // rather than reinterpreted (F7).
  const isRepBasedEndurance = (t) => t === 'Push Up Test' || t === 'Curl Up Test';
  const enduranceValue1 = isRepBasedEndurance(b.endurance_test_type) ? num(t1.reps, null) : num(t1.durationSec, null);
  const enduranceValue2 = isRepBasedEndurance(b.endurance_test_type_2) ? num(t2.reps, null) : num(t2.durationSec, null);
  const enduranceCategory = scoring.classifyEndurance(b.endurance_test_type, enduranceValue1, gender, age);
  const enduranceCategory2 = scoring.classifyEndurance(b.endurance_test_type_2, enduranceValue2, gender, age);

  // ── Step 7: Flexibility (K11 four-test battery or legacy two-slot blob) ──
  // A v3 payload is validated and re-derived here — the single writer of the
  // stored form — and its derived score columns stay null on purpose: four
  // tests in centimetres, degrees and inches have no honest common 0-100
  // score. Legacy blobs keep the original two-slot scoring, so old rows read
  // exactly as they always did.
  const fd = b.flexibility_test_data || {};
  let flexibilityCell;
  let flexibilityCategory = null;
  let flexibilityCategory2 = null;
  let mobilityScore = null;
  let hasAsymmetry;
  let flexibilityDerived = null;
  if (flexibilityProtocol.isRecordedBattery(fd)) {
    const parsed = flexibilityProtocol.parseRecorded(fd);
    if (!parsed.ok) return { error: { status: 400, code: 'FLEXIBILITY_INVALID', message: parsed.message } };
    const incomplete = flexibilityProtocol.validateForStorage(parsed.recorded);
    if (incomplete) return { error: { status: 400, code: 'FLEXIBILITY_INCOMPLETE', message: incomplete } };
    flexibilityDerived = flexibilityProtocol.deriveFlexibility(parsed.recorded, { age, gender });
    hasAsymmetry = flexibilityDerived.has_asymmetry;
    flexibilityCell = JSON.stringify(flexibilityProtocol.assembleStored(parsed.recorded, {
      userId: opts.userId,
      prev: opts.existingFlexibility,
      age,
      gender,
    }));
  } else {
    const ft1 = fd.test1 || {};
    const ft2 = fd.test2 || {};
    hasAsymmetry = scoring.checkAsymmetry(num(ft1.left, null), num(ft1.right, null))
      || scoring.checkAsymmetry(num(ft2.left, null), num(ft2.right, null));
    flexibilityCategory = scoring.classifyFlexibilityScore(num(ft1.score, null));
    flexibilityCategory2 = scoring.classifyFlexibilityScore(num(ft2.score, null));
    mobilityScore = scoring.scoreEnduranceBattery(scoring.scoreCategory(flexibilityCategory), scoring.scoreCategory(flexibilityCategory2));
    flexibilityCell = JSON.stringify(fd);
  }

  // ── Dashboard scores: the 100-point framework's seven steps ──
  const bpStep = scoring.scoreBpPoints(bpCategory);
  const anthropometricStep = scoring.scoreAnthropometricPoints({
    bmi,
    waistIliacCm: b.waist_iliac_cm ?? null,
    waistCm: b.waist_cm ?? null,
    waistHipRatio,
  }, gender);
  const bodyCompositionStep = scoring.scoreBodyCompositionPoints(b.body_fat_pct ?? null, gender);
  const cardioStep = scoring.scoreCardioPoints(cardioCategory);
  const strengthStep = scoring.scoreStrengthBattery(strengthDetail1, strengthDetail2);
  const enduranceStep = scoring.scoreEnduranceBatteryPoints(enduranceCategory, enduranceCategory2);
  const flexibilityStep = scoring.scoreFlexibilityPoints(flexibilityDerived, mobilityScore);
  const total = scoring.computeTotalScore({
    bp: bpStep,
    anthropometric: anthropometricStep,
    bodyComposition: bodyCompositionStep,
    cardio: cardioStep,
    strength: strengthStep,
    endurance: enduranceStep,
    flexibility: flexibilityStep,
  });

  const NOT_MEASURED = 'Resting blood pressure not measured (confirmed by trainer).';
  const priorNotes = String(b.health_notes || '').split('\n').filter((l) => l && l !== NOT_MEASURED).join('\n');
  const healthNotes = (!hasBp && exertion && b.bp_not_measured
    ? [priorNotes, NOT_MEASURED].filter(Boolean).join('\n')
    : priorNotes) || null;

  return {
    bpUnsafe: bpCategory === 'Hypertensive Crisis' || bpCategory === 'Hypertension Stage 2',
    vitalsSafety,
    strengthWarning,
    lifts,
    bodyFatCategory,
    cols: {
      assessment_type: b.assessment_type || 'initial',
      assessment_date: b.assessment_date || studioToday(),
      trainer_notes: b.trainer_notes || b.assessment_notes || null,
      bp_systolic: b.bp_systolic ?? null, bp_diastolic: b.bp_diastolic ?? null,
      resting_heart_rate: b.resting_heart_rate ?? null, resting_spo2: b.resting_spo2 ?? null,
      bp_category: bpCategory, rhr_category: rhrCategory, spo2_category: spo2Category,
      vitals_safety: vitalsSafety.level,
      weight: b.weight ?? null, height_cm: b.height_cm ?? null, bmi, bmi_category: bmiCategory,
      waist_cm: b.waist_cm ?? null, waist_iliac_cm: b.waist_iliac_cm ?? null, hips_cm: b.hips_cm ?? null, waist_hip_ratio: waistHipRatio,
      waist_risk: waistRisk, whr_risk: whrRisk,
      neck_cm: b.neck_cm ?? null, chest_cm: b.chest_cm ?? null,
      arm_right_cm: b.arm_right_cm ?? null, arm_left_cm: b.arm_left_cm ?? null,
      thigh_right_cm: b.thigh_right_cm ?? null, thigh_left_cm: b.thigh_left_cm ?? null,
      calf_right_cm: b.calf_right_cm ?? null, calf_left_cm: b.calf_left_cm ?? null,
      body_comp_method: b.body_comp_method || null, body_fat_pct: b.body_fat_pct ?? null, muscle_mass_pct: b.muscle_mass_pct ?? null,
      lean_body_mass_kg: leanBodyMass, fat_mass_kg: fatMass,
      visceral_fat: b.visceral_fat ?? null, subcutaneous_fat_pct: b.subcutaneous_fat_pct ?? null, body_water_pct: b.body_water_pct ?? null,
      bone_mass_kg: b.bone_mass_kg ?? null, bmr, bmr_auto_suggested: bmrAutoSuggested, metabolic_age: b.metabolic_age ?? null,
      cardio_test_type: b.cardio_test_type || null, cardio_test_data: JSON.stringify(cd), vo2_max: vo2Max,
      cardio_category: cardioCategory, cardio_score_computed: cardioStep.points,
      strength_exercise: b.strength_exercise || null, strength_exercise_2: b.strength_exercise_2 || null,
      strength_category: strengthCategory, strength_category_2: strengthCategory2,
      strength_test_data: JSON.stringify(sd), strength_score_computed: strengthStep.points,
      endurance_test_type: b.endurance_test_type || null, endurance_test_type_2: b.endurance_test_type_2 || null,
      endurance_test_data: JSON.stringify(ed), endurance_category: enduranceCategory, endurance_category_2: enduranceCategory2,
      endurance_score_computed: enduranceStep.points,
      flexibility_test_data: flexibilityCell, flexibility_category: flexibilityCategory, flexibility_category_2: flexibilityCategory2,
      has_asymmetry: hasAsymmetry, mobility_score_computed: flexibilityStep.points,
      bp_points: bpStep.points, anthropometric_points: anthropometricStep.points,
      body_composition_score: bodyCompositionStep.points, health_risk_score: null,
      overall_points: total.points, overall_max: total.max, overall_fitness_score: total.score,
      scoring_formula_version: 2,
      posture_notes: b.posture_notes || null, health_notes: healthNotes,
      testing_conditions: b.testing_conditions || null,
    },
  };
}

router.post('/assessments', auth, requireTrainer, validate(assessmentCreateSchema), wrap(async (req, res) => {
  const b = req.body;
  if (!await clientInOrg(req, b.client_id)) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Client not found' } });
  // Fitness testing is an assessment, not a training start: it is not gated
  // by enrolment, Informed Consent, PAR-Q, interview or any other module.
  const { age, gender, athlete, beginner, experienceMissing } = await demographics(req, b.client_id, b);
  const result = computeAssessment(b, age, gender, { userId: req.user.id, athlete, beginner, experienceMissing });
  if (result.error) return res.status(result.error.status).json({ error: { code: result.error.code, message: result.error.message } });

  // The assessor is the studio's trainer profile, from the session. A
  // trainer_id in the body is ignored: it is a foreign key, and taking it
  // from the request would let a row point at another studio's trainer.
  // All three writes (assessment row, lift sync, client body data) must succeed
  // or fail together (F6). The re-test scheduling side effect stays outside
  // the transaction: it is not a data write that must roll back.
  const tx = await pool.connect();
  let row;
  try {
    await tx.query('BEGIN');
    row = await assessmentsRepo.insertAssessment({
      client_id: b.client_id, trainer_id: req.user.trainer_id || null,
      ...result.cols, created_by: req.user.id, organization_id: orgIdOf(req),
    }, tx);
    await assessmentsRepo.replaceAssessmentLifts(row, result.lifts, tx);
    await assessmentsRepo.syncClientBodyFromLatest(row.client_id, row.organization_id, tx);
    await tx.query('COMMIT');
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => {});
    tx.release();
    throw err;
  }
  tx.release();
  let retest = null;
  let retestError = null;
  try {
    retest = await retests.syncAfterAssessment({
      orgId: orgIdOf(req), clientId: row.client_id, assessment: row, userId: req.user.id,
    });
  } catch (err) {
    retestError = 'Re-test schedule could not be updated.';
    logger.error({ err: err.message, assessmentId: row.id, clientId: row.client_id }, 'assessment re-test sync failed');
  }
  res.status(201).json({
    data: { ...row, bp_unsafe: result.bpUnsafe, vitals_safety: result.vitalsSafety, body_fat_category: result.bodyFatCategory },
    screening_warnings: result.strengthWarning ? [result.strengthWarning] : [],
    retest,
    ...(retestError ? { retest_error: retestError } : {}),
  });
}));

// A test used to be permanent: a typo in the weight fed the goal's starting
// weight and the strength badges for good. Edit re-scores the merged test
// with the same function create uses.
router.patch('/assessments/:id', auth, requireTrainer, validate(assessmentUpdateSchema), wrap(async (req, res) => {
  const existing = await assessmentsRepo.findAssessment(req, req.params.id);
  if (!existing) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  const merged = { ...assessmentAsBody(existing), ...req.body };
  const { age, gender, athlete, beginner, experienceMissing } = await demographics(req, existing.client_id, merged);
  // The row's stored v3 battery travels beside the merged body: provenance
  // (recorded_at, assessor, override stamp) is write-once, so an edit that
  // does not change the battery round-trips it byte-identically.
  const result = computeAssessment(merged, age, gender, {
    userId: req.user.id,
    athlete,
    beginner,
    experienceMissing,
    existingFlexibility: asObject(existing.flexibility_test_data),
  });
  if (result.error) return res.status(result.error.status).json({ error: { code: result.error.code, message: result.error.message } });
  const tx = await pool.connect();
  let row;
  try {
    await tx.query('BEGIN');
    row = await assessmentsRepo.updateAssessment(existing.id, orgIdOf(req), result.cols, tx);
    await assessmentsRepo.replaceAssessmentLifts(row, result.lifts, tx);
    await assessmentsRepo.syncClientBodyFromLatest(row.client_id, row.organization_id, tx);
    await tx.query('COMMIT');
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => {});
    tx.release();
    throw err;
  }
  tx.release();
  res.json({ data: { ...row, bp_unsafe: result.bpUnsafe, vitals_safety: result.vitalsSafety, body_fat_category: result.bodyFatCategory, ...(result.strengthWarning ? { strength_warning: result.strengthWarning } : {}) } });
}));

// Deleting a test used to be a hard, unlogged delete: the baseline and its
// comparison history vanished with no actor trail, and the client's body cache
// and re-test cycle kept pointing at the row that no longer existed. The audit
// event is written after the delete commits (the row is gone, so the event is
// the only evidence), then the cache and cycle are re-derived.
router.delete('/assessments/:id', auth, requireTrainer, wrap(async (req, res) => {
  const tx = await pool.connect();
  let deleted;
  try {
    await tx.query('BEGIN');
    deleted = await assessmentsRepo.deleteAssessment(req, req.params.id, tx);
    if (!deleted) {
      await tx.query('ROLLBACK');
      return res.status(404).json({ error: { code: 'NOT_FOUND' } });
    }
    await assessmentsRepo.syncClientBodyFromLatest(deleted.client_id, deleted.organization_id, tx);
    await tx.query('COMMIT');
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    tx.release();
  }

  const assessmentDate = dbDate(deleted.assessment_date);
  await logActivity(req, 'assessment.delete', 'pt_assessment', deleted.id, {
    client_id: deleted.client_id,
    assessment_number: deleted.assessment_number,
    assessment_type: deleted.assessment_type,
    assessment_date: assessmentDate,
  });

  try {
    await retests.refreshAfterAssessmentDelete({
      orgId: orgIdOf(req), clientId: deleted.client_id, userId: req.user.id,
    });
  } catch (err) {
    // The delete is already committed; an unrepaired cycle must not turn a
    // successful delete into a 500 the caller would retry.
    logger.error({ err: err.message, assessmentId: deleted.id, clientId: deleted.client_id }, 'assessment re-test refresh failed');
  }

  res.status(204).end();
}));

const GOAL_TYPES = [
  'fat_loss', 'muscle_gain', 'body_recomposition', 'strength_gain', 'powerlifting',
  'endurance', 'general_fitness', 'mobility', 'marathon_prep', 'wedding_transformation',
  'medical_fitness', 'senior_fitness', 'athletic_performance', 'custom',
];

// A target date is ahead of the client, not behind: a past date used to be
// accepted and every derived figure (weekly rate, difficulty, weeks) came
// back blank without saying why.
const futureDate = () => z.string().optional().nullable().refine(
  (v) => !v || (!Number.isNaN(Date.parse(v)) && Date.parse(v) >= Date.now() - 86400000),
  { message: 'Target date must be today or later' }
);

const goalFields = {
  goal_type: z.enum(GOAL_TYPES),
  goal_other: text(200),
  goal_description: text(2000),
  target_weight: numIn(25, 300), target_body_fat: numIn(3, 60),
  target_date: futureDate(),
  priority_goal: text(50),
  motivation_reason: text(2000),
  motivation_level: intIn(1, 10), commitment_level: intIn(1, 10),
  biggest_challenges: textList(200, 20),
  lifestyle_readiness: z.record(z.string().max(60), z.boolean()).optional().nullable(),
  starting_weight: numIn(25, 350), starting_body_fat_pct: numIn(2, 75),
  notes: text(2000),
  status: z.enum(['active','paused','completed','archived']).optional(),
  training_days_per_week: intIn(1, 7).optional().nullable(),
  preferred_training_days: textList(20, 7).optional().nullable(),
  training_split: text(100).optional().nullable(),
  routine_blueprint: z.any().optional().nullable(),
  milestones: z.any().optional().nullable(),
  review_date: futureDate().optional().nullable(),
  short_term_weeks: intIn(1, 52).optional().nullable(),
  medium_term_weeks: intIn(1, 52).optional().nullable(),
};

const goalCreateSchema = {
  body: z.object({ client_id: z.string(), ...goalFields }),
};

// PATCH took any body at all: `target_weight: "abc"` reached the database and
// came back as a 500 carrying the raw error. Same rules as create, except the
// create-only snapshots (refused by the moved-field guard).
const goalUpdateFields = { ...goalFields };
delete goalUpdateFields.motivation_reason;
delete goalUpdateFields.biggest_challenges;
const goalUpdateSchema = {
  body: z.object({ ...goalUpdateFields, is_active: z.boolean().optional() }).partial(),
};

// Shared by POST (create) and PATCH (update) so the Smart Goal Analysis
// columns never drift out of sync between the two write paths.
//
// The measured value is the K11 block when the goal has one, else the legacy
// weight/body-fat columns. K11 data lives in routine_blueprint (no
// migration); the stored kg/week columns hold the metric's own unit.
function effectiveMeasure({ startingWeight, targetWeight, startingBodyFat, targetBodyFat, routineBlueprint }) {
  const k11 = asObject(routineBlueprint)?.k11;
  const m = k11 && typeof k11 === 'object' ? k11.measure : null;
  if (m && typeof m === 'object' && m.metric) {
    if (m.metric === 'weight') {
      return { metric: 'weight', current: startingWeight ?? m.current ?? null, target: targetWeight ?? m.target ?? null };
    }
    if (m.metric === 'body_fat') {
      return { metric: 'body_fat', current: startingBodyFat ?? m.current ?? null, target: targetBodyFat ?? m.target ?? null };
    }
    return { metric: m.metric, current: m.current ?? null, target: m.target ?? null };
  }
  if (targetWeight != null) return { metric: 'weight', current: startingWeight, target: targetWeight };
  if (targetBodyFat != null) return { metric: 'body_fat', current: startingBodyFat, target: targetBodyFat };
  return null;
}

function computeGoalAnalysis({ startingWeight, targetWeight, startingBodyFat, targetBodyFat, targetDate, lifestyleReadiness, motivationLevel, commitmentLevel, routineBlueprint }) {
  const daysRemaining = targetDate ? Math.ceil((new Date(targetDate).getTime() - Date.now()) / 86400000) : null;
  const measure = effectiveMeasure({ startingWeight, targetWeight, startingBodyFat, targetBodyFat, routineBlueprint });
  const direction = measure ? goalScoring.goalDirection(measure.current, measure.target) : null;
  const requiredRate = measure ? goalScoring.calcRequiredWeeklyRate(measure.current, measure.target, daysRemaining) : null;
  const safeRate = measure ? goalScoring.calcSafeWeeklyRateFor(measure.metric, measure.current, direction) : null;
  const lifestyleScore = goalScoring.calcLifestyleReadinessScore(lifestyleReadiness || null);
  const difficulty = goalScoring.classifyGoalDifficulty(requiredRate, safeRate, lifestyleScore, motivationLevel, commitmentLevel);
  const estimatedWeeks = measure ? goalScoring.calcEstimatedDurationWeeks(measure.current, measure.target, safeRate) : null;
  const recommendedMonths = goalScoring.recommendPtDurationMonths(estimatedWeeks);
  const riskFactors = goalScoring.buildRiskFactors({
    requiredRate, safeRate, lifestyleReadinessScore: lifestyleScore,
    medicalRestrictions: lifestyleReadiness ? lifestyleReadiness.medical_restrictions === true : null,
    daysRemaining, motivationLevel, commitmentLevel, metric: measure?.metric ?? null,
  });
  return { lifestyleScore, difficulty, estimatedWeeks, recommendedMonths, requiredRate, safeRate, riskFactors };
}

/** Validate and normalise the K11 block on a write. undefined = invalid. */
function cleanK11(routineBlueprint) {
  const rb = asObject(routineBlueprint);
  if (!rb || rb.k11 == null) return { rb, k11: null };
  const k11 = goalScoring.sanitizeK11(rb.k11);
  if (k11 === undefined) return { rb, k11: undefined };
  return { rb: { ...rb, k11 }, k11 };
}

router.get('/goals', auth, wrap(async (req, res) => {
  const { client_id } = req.query;
  const where = []; const params = [];
  const scope = tenantScope(req);
  params.push(scope.orgId); where.push(`organization_id = $${params.length}`);
  if (client_id) { params.push(client_id); where.push(`client_id = $${params.length}`); }
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { rows } = await pool.query(
    `SELECT * FROM pt_goals ${whereSql} ORDER BY is_active DESC, created_at DESC`, params
  );
  res.json({ data: rows });
}));

router.post('/goals', auth, validate(goalCreateSchema), wrap(async (req, res) => {
  const b = req.body;
  if (!await clientInOrg(req, b.client_id)) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Client not found' } });

  // Barriers and the free-text motivation reason are snapshotted from the
  // Interview (completed preferred); the body only fills a missing answer.
  const { rows: [interview] } = await pool.query(
    `SELECT training_challenges, motivation FROM pt_client_interviews
      WHERE client_id = $1 AND organization_id = $2
        AND (training_challenges IS NOT NULL OR motivation IS NOT NULL)
      ORDER BY (status = 'completed') DESC, created_at DESC LIMIT 1`,
    [b.client_id, orgIdOf(req)],
  );
  const biggestChallenges = interview?.training_challenges?.length
    ? interview.training_challenges
    : (b.biggest_challenges && b.biggest_challenges.length ? b.biggest_challenges : null);
  const motivationReason = interview?.motivation || b.motivation_reason || null;

  // K11 block is stored in routine_blueprint; validate it here so a typo in
  // a measurement cannot reach the JSONB and silently break analysis.
  const cleaned = cleanK11(b.routine_blueprint);
  if (cleaned.k11 === undefined) {
    return res.status(400).json({ error: { code: 'INVALID_K11', message: 'The goal measurement is invalid.' } });
  }
  if (cleaned.rb && b.routine_blueprint != null) b.routine_blueprint = cleaned.rb;

  // Starting weight/body-fat are write-once evidence: the latest Fitness test
  // is the baseline. A manual value fills only a measure the assessments do
  // not have, and an edit may never rewrite the snapshot (PATCH refuses it).
  const { rows: [latest] } = await pool.query(
    `SELECT
       (SELECT weight FROM pt_assessments
         WHERE client_id = $1 AND weight IS NOT NULL
         ORDER BY assessment_date DESC, created_at DESC LIMIT 1) AS weight,
       (SELECT body_fat_pct FROM pt_assessments
         WHERE client_id = $1 AND body_fat_pct IS NOT NULL
         ORDER BY assessment_date DESC, created_at DESC LIMIT 1) AS body_fat_pct`,
    [b.client_id]
  );
  const startingWeight = latest?.weight != null ? parseFloat(latest.weight) : (b.starting_weight ?? null);
  const startingBodyFat = latest?.body_fat_pct != null ? parseFloat(latest.body_fat_pct) : (b.starting_body_fat_pct ?? null);

  const analysis = computeGoalAnalysis({
    startingWeight, targetWeight: b.target_weight ?? null,
    startingBodyFat, targetBodyFat: b.target_body_fat ?? null,
    targetDate: b.target_date || null,
    lifestyleReadiness: b.lifestyle_readiness || null, motivationLevel: b.motivation_level ?? null, commitmentLevel: b.commitment_level ?? null,
    routineBlueprint: b.routine_blueprint ?? null,
  });

  const { rows } = await pool.query(
    `INSERT INTO pt_goals (
       client_id, goal_type, goal_other, goal_description, target_weight, target_body_fat, target_date, notes,
       motivation_reason, priority_goal, motivation_level, commitment_level, biggest_challenges,
       lifestyle_readiness, lifestyle_readiness_score,
       starting_weight, starting_body_fat_pct,
       goal_difficulty, estimated_duration_weeks, recommended_pt_duration_months,
       estimated_weekly_rate_kg, safe_weekly_rate_kg, risk_factors,
       status, training_days_per_week, preferred_training_days, training_split, routine_blueprint, milestones, review_date, short_term_weeks, medium_term_weeks,
       created_by, organization_id
     ) VALUES (
       $1,$2,$3,$4,$5,$6,$7,$8,
       $9,$10,$11,$12,$13,
       $14::jsonb,$15,
       $16,$17,
       $18,$19,$20,
       $21,$22,$23,
       $24,$25,$26::text[],$27,$28::jsonb,$29::jsonb,$30,$31,$32,
       $33,$34
     ) RETURNING *`,
    [
      b.client_id, b.goal_type, b.goal_other || null, b.goal_description || null,
      b.target_weight ?? null, b.target_body_fat ?? null, b.target_date || null, b.notes || null,
      motivationReason, b.priority_goal || null, b.motivation_level ?? null, b.commitment_level ?? null,
      biggestChallenges,
      b.lifestyle_readiness ? JSON.stringify(b.lifestyle_readiness) : null, analysis.lifestyleScore,
      startingWeight, startingBodyFat,
      analysis.difficulty, analysis.estimatedWeeks, analysis.recommendedMonths,
      analysis.requiredRate, analysis.safeRate, analysis.riskFactors.length ? analysis.riskFactors : null,
      b.status || 'active',
      b.training_days_per_week ?? null,
      b.preferred_training_days && b.preferred_training_days.length ? b.preferred_training_days : null,
      b.training_split || null,
      b.routine_blueprint ? JSON.stringify(b.routine_blueprint) : null,
      b.milestones ? JSON.stringify(b.milestones) : null,
      b.review_date || null,
      b.short_term_weeks ?? 8,
      b.medium_term_weeks ?? 12,
      req.user.id, orgIdOf(req),
    ]
  );
  // Keep is_active in sync with status for backward compat.
  const newStatus = rows[0].status || 'active';
  if (newStatus !== 'active') {
    await pool.query('UPDATE pt_goals SET is_active = false WHERE id = $1', [rows[0].id]);
    rows[0].is_active = false;
  }
  // The new goal replaces the old one only when active.
  if (newStatus === 'active') await assessmentsRepo.deactivateOtherGoals(b.client_id, rows[0].organization_id, rows[0].id);
  res.status(201).json({ data: rows[0] });
}));

router.patch('/goals/:id', auth, rejectMovedFieldsMiddleware('PATCH /goals/:id', MOVED_GOAL_STARTING_FIELDS), validate(goalUpdateSchema), wrap(async (req, res) => {
  const allowed = [
    'goal_type', 'goal_other', 'goal_description', 'target_weight', 'target_body_fat', 'target_date', 'notes', 'is_active',
    // motivation_reason and biggest_challenges are create-only Interview snapshots.
    'priority_goal', 'motivation_level', 'commitment_level',
    'lifestyle_readiness',
    'status', 'training_days_per_week', 'preferred_training_days', 'training_split', 'routine_blueprint',
    'milestones', 'review_date', 'short_term_weeks', 'medium_term_weeks',
  ];

  const scope = tenantScope(req);
  const guard = ' AND organization_id = $2';
  const { rows: existingRows } = await pool.query(
    `SELECT * FROM pt_goals WHERE id = $1${guard}`,
    [req.params.id, scope.orgId]
  );
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: { code: 'NOT_FOUND' } });

  const cleaned = cleanK11(req.body.routine_blueprint !== undefined ? req.body.routine_blueprint : existing.routine_blueprint);
  if (cleaned.k11 === undefined) {
    return res.status(400).json({ error: { code: 'INVALID_K11', message: 'The goal measurement is invalid.' } });
  }
  if (req.body.routine_blueprint !== undefined) req.body.routine_blueprint = cleaned.rb;

  const sets = []; const params = [req.params.id];
  for (const key of allowed) {
    if (req.body[key] !== undefined) {
      let val = req.body[key];
      if ((key === 'lifestyle_readiness' || key === 'routine_blueprint' || key === 'milestones') && val != null) val = JSON.stringify(val);
      params.push(val); sets.push(`${key} = $${params.length}`);
    }
  }
  if (sets.length === 0) return res.status(400).json({ error: { code: 'NO_FIELDS' } });

  const merged = { ...existing, ...req.body };
  const analysis = computeGoalAnalysis({
    startingWeight: merged.starting_weight != null ? parseFloat(merged.starting_weight) : null,
    targetWeight: merged.target_weight != null ? parseFloat(merged.target_weight) : null,
    startingBodyFat: merged.starting_body_fat_pct != null ? parseFloat(merged.starting_body_fat_pct) : null,
    targetBodyFat: merged.target_body_fat != null ? parseFloat(merged.target_body_fat) : null,
    targetDate: merged.target_date || null,
    lifestyleReadiness: merged.lifestyle_readiness || null,
    motivationLevel: merged.motivation_level != null ? parseInt(merged.motivation_level, 10) : null,
    commitmentLevel: merged.commitment_level != null ? parseInt(merged.commitment_level, 10) : null,
    routineBlueprint: merged.routine_blueprint ?? null,
  });

  for (const [col, val] of Object.entries({
    lifestyle_readiness_score: analysis.lifestyleScore,
    goal_difficulty: analysis.difficulty,
    estimated_duration_weeks: analysis.estimatedWeeks,
    recommended_pt_duration_months: analysis.recommendedMonths,
    estimated_weekly_rate_kg: analysis.requiredRate,
    safe_weekly_rate_kg: analysis.safeRate,
    risk_factors: analysis.riskFactors.length ? analysis.riskFactors : null,
  })) {
    params.push(val); sets.push(`${col} = $${params.length}`);
  }

  sets.push('updated_at = NOW()');
  const { rows } = await pool.query(`UPDATE pt_goals SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, params);
  // Keep is_active in sync with status.
  if (req.body.status !== undefined) {
    const isActive = req.body.status === 'active';
    await pool.query('UPDATE pt_goals SET is_active = $2 WHERE id = $1', [rows[0].id, isActive]);
    rows[0].is_active = isActive;
  }
  // Re-opening an archived goal makes it THE goal again.
  if (req.body.is_active === true || req.body.status === 'active') await assessmentsRepo.deactivateOtherGoals(rows[0].client_id, rows[0].organization_id, rows[0].id);
  res.json({ data: rows[0] });
}));

// Schedule recommendation endpoint (SMART Goal Builder).
router.post('/goals/recommend-schedule', auth, wrap(async (req, res) => {
  const sched = require('./goal-scheduling');
  const { training_days, goal_type, experience_level } = req.body || {};
  const result = sched.recommendTrainingSplit(training_days, { goal: goal_type || '', experience: experience_level || 'beginner' });
  res.json({ data: result });
}));

router.post('/goals/routine-blueprint', auth, wrap(async (req, res) => {
  const sched = require('./goal-scheduling');
  const b = req.body || {};
  const blueprint = sched.buildRoutineBlueprint({
    goal: b.goal_type || b.goal || '',
    experience: b.experience_level || b.experience || 'beginner',
    equipment: b.equipment || 'full_gym',
    trainingDays: b.training_days || b.training_days_per_week || 3,
    split: b.training_split || undefined,
  });
  const milestones = sched.generateMilestones(b.start_date || null, b.target_date || null, b.short_term_weeks || 8, b.medium_term_weeks || 12);
  res.json({ data: { blueprint, milestones } });
}));

router.get('/weekly-checkins', auth, wrap(async (req, res) => {
  const { client_id, limit } = req.query;
  const where = []; const params = [];
  const scope = tenantScope(req);
  params.push(scope.orgId); where.push(`organization_id = $${params.length}`);
  if (client_id) { params.push(client_id); where.push(`client_id = $${params.length}`); }
  const lim = Math.min(Math.max(parseInt(limit, 10) || 12, 1), 52);
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  params.push(lim);
  const { rows } = await pool.query(
    `SELECT * FROM weekly_checkins ${whereSql} ORDER BY week_start_date DESC LIMIT $${params.length}`, params
  );
  res.json({ data: rows });
}));

// ── Weekly check-ins (trainer side) ──
//
// One row per client per week, shared with the member app (/api/me), which
// writes the member's own sleep, stress, energy, soreness, mood, weight and
// notes into the same row. So this route:
//   · snaps the date to that week's Monday, as the member app does — the
//     trainer page used to default to Sunday, splitting one week into two rows;
//   · never writes client_notes (they are the member's words);
//   · keeps a member-reported value when the trainer leaves that field blank,
//     instead of overwriting it with null.
// Ranges match the member app's (client-portal.service normaliseCheckin).
const scale10 = (label) => optionalNumber({ label, min: 1, max: 10, int: true });
const weeklyCheckinSchema = {
  body: z.object({
    // Shape only, not version: a malformed id would otherwise reach Postgres
    // as a uuid cast error and answer 500.
    client_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, 'Invalid client id'),
    week_start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'week_start_date must be YYYY-MM-DD')
      .refine((v) => { const t = Date.parse(`${v}T00:00:00Z`); return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === v; }, 'week_start_date is not a valid date'),
    weight: optionalNumber({ label: 'weight', min: 20, max: 400 }),
    mood: z.enum(['great', 'good', 'okay', 'tired', 'stressed']).optional().nullable(),
    sleep_hours: optionalNumber({ label: 'sleep_hours', min: 0, max: 24 }),
    water_glasses: optionalNumber({ label: 'water_glasses', min: 0, max: 40, int: true }),
    workout_count: optionalNumber({ label: 'workout_count', min: 0, max: 21, int: true }),
    calories_avg: optionalNumber({ label: 'calories_avg', min: 0, max: 10000 }),
    adherence_pct: optionalNumber({ label: 'adherence_pct', min: 0, max: 100 }),
    trainer_notes: z.string().max(2000).optional().nullable(),
    stress_level: scale10('stress_level'),
    energy_level: scale10('energy_level'),
    soreness_level: scale10('soreness_level'),
  }),
};

router.post('/weekly-checkins', auth, validate(weeklyCheckinSchema), wrap(async (req, res) => {
  const b = req.body;
  if (!await clientInOrg(req, b.client_id)) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Client not found' } });
  const week = mondayOf(b.week_start_date);
  const val = (v) => (v === undefined ? null : v);

  const { rows } = await pool.query(
    `INSERT INTO weekly_checkins (client_id, week_start_date, weight, mood, sleep_hours, water_glasses,
      workout_count, calories_avg, adherence_pct, trainer_notes, created_by, organization_id,
      stress_level, energy_level, soreness_level)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (client_id, week_start_date) DO UPDATE SET
       -- What the member also reports: the trainer's value wins when given,
       -- the member's stays when the trainer left the field blank.
       weight = COALESCE(EXCLUDED.weight, weekly_checkins.weight),
       mood = COALESCE(EXCLUDED.mood, weekly_checkins.mood),
       sleep_hours = COALESCE(EXCLUDED.sleep_hours, weekly_checkins.sleep_hours),
       water_glasses = COALESCE(EXCLUDED.water_glasses, weekly_checkins.water_glasses),
       stress_level = COALESCE(EXCLUDED.stress_level, weekly_checkins.stress_level),
       energy_level = COALESCE(EXCLUDED.energy_level, weekly_checkins.energy_level),
       soreness_level = COALESCE(EXCLUDED.soreness_level, weekly_checkins.soreness_level),
       -- The trainer's own fields.
       workout_count = EXCLUDED.workout_count,
       calories_avg = EXCLUDED.calories_avg,
       adherence_pct = EXCLUDED.adherence_pct,
       trainer_notes = EXCLUDED.trainer_notes,
       updated_at = NOW()
     -- (client_id, week_start_date) says nothing about the studio. The client
     -- was verified in the caller's organization above, so this can only ever
     -- exclude a row that could not legitimately be the target.
     WHERE weekly_checkins.organization_id IS NULL
        OR weekly_checkins.organization_id = EXCLUDED.organization_id
     RETURNING *`,
    [b.client_id, week, val(b.weight), val(b.mood), val(b.sleep_hours), val(b.water_glasses),
     b.workout_count ?? 0, val(b.calories_avg), val(b.adherence_pct), b.trainer_notes || null,
     req.user.id, orgIdOf(req),
     val(b.stress_level), val(b.energy_level), val(b.soreness_level)]
  );
  res.status(201).json({ data: rows[0] });
}));

router.get('/strength-logs', auth, wrap(async (req, res) => {
  const { client_id, exercise_name, limit } = req.query;
  const where = []; const params = [];
  const scope = tenantScope(req);
  params.push(scope.orgId); where.push(`organization_id = $${params.length}`);
  if (client_id) { params.push(client_id); where.push(`client_id = $${params.length}`); }
  if (exercise_name) { params.push(exercise_name); where.push(`exercise_name = $${params.length}`); }
  const lim = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  params.push(lim);
  const { rows } = await pool.query(
    `SELECT * FROM strength_logs ${whereSql} ORDER BY log_date DESC LIMIT $${params.length}`, params
  );
  res.json({ data: rows });
}));

// Bounded because a strength log is permanent — there is no edit or delete —
// and a typo (2000 kg, -60 kg, 0 reps) would otherwise become the client's
// "latest" lift and a spike on their trend for good. The ceilings sit well
// above any human lift (the heaviest raw deadlift is ~500 kg). Reps are
// required for an estimated 1RM: defaulting a missing count to 10 invented a
// 1RM from a set nobody performed.
const strengthLogCreateSchema = {
  body: z.object({
    client_id: z.string(),
    exercise_name: z.string().trim().min(1).max(100),
    weight_kg: z.coerce.number().positive().max(1000),
    sets_done: z.coerce.number().int().min(1).max(50).optional().nullable(),
    reps_done: z.coerce.number().int().min(1).max(100).optional().nullable(),
    notes: z.string().max(1000).optional().nullable(),
    assessment_id: z.string().optional().nullable(),
    one_rm_formula: z.enum(['epley', 'brzycki']).optional(),
    is_direct_1rm: z.boolean().optional(),
    one_rm_estimate: z.coerce.number().positive().max(1000).optional().nullable(),
    log_date: z.string().optional().nullable().refine(
      (v) => !v || (!Number.isNaN(Date.parse(v)) && Date.parse(v) <= Date.now() + 86400000),
      { message: 'log_date must be a valid date, not in the future' }
    ),
  }).refine((b) => b.is_direct_1rm || b.reps_done != null, {
    message: 'reps_done is required unless the lift is a direct 1RM', path: ['reps_done'],
  }),
};

router.post('/strength-logs', auth, requireTrainer, validate(strengthLogCreateSchema), wrap(async (req, res) => {
  const { client_id, exercise_name, weight_kg, sets_done, reps_done, notes,
    assessment_id, one_rm_formula, is_direct_1rm, one_rm_estimate, log_date } = req.body;
  if (!await clientInOrg(req, client_id)) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Client not found' } });
  // An assessment link is a foreign key into another table; it must be one
  // of this studio's assessments for this client, or none.
  if (assessment_id && !await strengthLogs.assessmentBelongs(req, assessment_id, client_id)) {
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Assessment not found' } });
  }
  const formula = one_rm_formula === 'brzycki' ? 'brzycki' : 'epley';
  const direct = Boolean(is_direct_1rm);
  // A direct 1RM is one rep at the weight lifted; the estimate, if sent,
  // is the same number.
  const reps = direct ? 1 : num(reps_done);
  const oneRm = direct
    ? num(one_rm_estimate, num(weight_kg))
    : scoring.calc1RM(num(weight_kg), reps, formula);
  const row = await strengthLogs.insertLog({
    clientId: client_id, exerciseName: exercise_name, weightKg: num(weight_kg), setsDone: num(sets_done, direct ? 1 : 3),
    repsDone: reps, oneRm, notes: notes || null, assessmentId: assessment_id || null, formula, direct,
    organizationId: orgIdOf(req), logDate: log_date || null,
  });
  res.status(201).json({ data: row });
}));

// PATCH / DELETE /strength-logs/:id — a strength log used to be permanent,
// so a 2000 kg typo stayed the client's "latest" lift and a spike on their
// trend for good. Same bounds as create; the 1RM is recomputed from the
// merged row, never taken from the body for an estimated lift.
const strengthLogUpdateSchema = {
  body: z.object({
    exercise_name: z.string().trim().min(1).max(100).optional(),
    weight_kg: z.coerce.number().positive().max(1000).optional(),
    sets_done: z.coerce.number().int().min(1).max(50).optional().nullable(),
    reps_done: z.coerce.number().int().min(1).max(100).optional(),
    notes: z.string().max(1000).optional().nullable(),
    one_rm_formula: z.enum(['epley', 'brzycki']).optional(),
    is_direct_1rm: z.boolean().optional(),
    one_rm_estimate: z.coerce.number().positive().max(1000).optional().nullable(),
    log_date: z.string().optional().refine(
      (v) => !v || (!Number.isNaN(Date.parse(v)) && Date.parse(v) <= Date.now() + 86400000),
      { message: 'log_date must be a valid date, not in the future' }
    ),
  }),
};

router.patch('/strength-logs/:id', auth, requireTrainer, validate(strengthLogUpdateSchema), wrap(async (req, res) => {
  const existing = await strengthLogs.findLog(req, req.params.id);
  if (!existing) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  // The fitness test is the source; this row is its read projection.
  if (existing.assessment_id) {
    return res.status(409).json({ error: { code: 'ASSESSMENT_LOG', message: 'This lift was recorded by a fitness test — edit the test instead.' } });
  }

  const b = req.body;
  const m = { ...existing, ...Object.fromEntries(Object.entries(b).filter(([, v]) => v !== undefined)) };
  const direct = Boolean(m.is_direct_1rm);
  const formula = m.one_rm_formula === 'brzycki' ? 'brzycki' : 'epley';
  const weight = num(m.weight_kg);
  const reps = direct ? 1 : num(m.reps_done);
  const oneRm = direct
    ? num(b.one_rm_estimate, weight)
    : scoring.calc1RM(weight, reps, formula);

  const row = await strengthLogs.updateLog(existing.id, {
    exerciseName: m.exercise_name, weightKg: weight, setsDone: m.sets_done ?? null, repsDone: reps, oneRm,
    notes: m.notes ?? null, formula, direct, logDate: m.log_date,
  });
  res.json({ data: row });
}));

router.delete('/strength-logs/:id', auth, requireTrainer, wrap(async (req, res) => {
  const existing = await strengthLogs.findLog(req, req.params.id);
  if (!existing) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  if (existing.assessment_id) {
    return res.status(409).json({ error: { code: 'ASSESSMENT_LOG', message: 'This lift was recorded by a fitness test — edit the test instead.' } });
  }
  if (!await strengthLogs.deleteLog(req, req.params.id)) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  res.status(204).end();
}));

router.get('/progress-photos', auth, requireFeature('progress_photos'), wrap(async (req, res) => {
  const { client_id, limit } = req.query;
  const where = []; const params = [];
  const scope = tenantScope(req);
  params.push(scope.orgId); where.push(`organization_id = $${params.length}`);
  if (client_id) { params.push(client_id); where.push(`client_id = $${params.length}`); }
  const lim = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  params.push(lim);
  const { rows } = await pool.query(
    `SELECT * FROM progress_photos ${whereSql} ORDER BY taken_at DESC LIMIT $${params.length}`, params
  );
  res.json({ data: rows });
}));

const progressPhotoCreateSchema = {
  body: z.object({
    client_id: z.string(),
    photo_url: z.string().min(1),
    photo_type: z.enum(['front', 'side', 'back', 'flexed', 'full_body', 'other']).optional(),
    taken_at: z.string().optional().nullable(),
    notes: z.string().max(1000).optional().nullable(),
  }),
};

router.post('/progress-photos', auth, requireTrainer, requireFeature('progress_photos'), validate(progressPhotoCreateSchema), wrap(async (req, res) => {
  const { client_id, photo_url, photo_type, taken_at, notes } = req.body;
  if (!await clientInOrg(req, client_id)) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Client not found' } });
  const { rows } = await pool.query(
    `INSERT INTO progress_photos (client_id, photo_url, photo_type, taken_at, notes, uploaded_by, organization_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [client_id, photo_url, photo_type || 'front', taken_at || studioToday(),
     notes || null, req.user.id, orgIdOf(req)]
  );
  res.status(201).json({ data: rows[0] });
}));

router.delete('/progress-photos/:id', auth, requireFeature('progress_photos'), wrap(async (req, res) => {
  const scope = tenantScope(req);
  await pool.query('DELETE FROM progress_photos WHERE id = $1 AND organization_id = $2', [req.params.id, scope.orgId]);
  res.status(204).end();
}));

/** Latest Interview occupation (completed beats draft) for the scoring snapshot. */
async function latestInterviewOccupation(orgId, clientId) {
  const { rows } = await pool.query(
    `SELECT occupation_type FROM pt_client_interviews
      WHERE client_id = $1 AND organization_id = $2 AND occupation_type IS NOT NULL
      ORDER BY (status = 'completed') DESC, created_at DESC LIMIT 1`,
    [clientId, orgId],
  );
  return rows[0]?.occupation_type || null;
}

const LIFESTYLE_STRESS_MANAGEMENT_TECHNIQUES = [
  'exercise', 'meditation', 'breathing', 'social_support', 'journaling', 'therapy',
  'hobbies', 'spirituality', 'medication', 'nature', 'none', 'other',
];

const lifestyleAssessmentCreateSchema = {
  body: z.object({
    client_id: z.string(),
    assessment_date: pastDate(),

    sleep_duration_hours: numIn(0, 16), bed_time: text(8), wake_time: text(8),
    sleep_quality: intIn(1, 10),

    stress_level: intIn(1, 10),
    mental_health_perception: intIn(1, 10),
    stress_management_techniques: z.array(z.enum(LIFESTYLE_STRESS_MANAGEMENT_TECHNIQUES)).max(12)
      .refine((v) => !v || !(v.includes('none') && v.length > 1), {
        message: "'none' cannot be combined with another technique",
      })
      .refine((v) => !v || new Set(v).size === v.length, {
        message: 'duplicate technique keys are not allowed',
      })
      .optional().nullable(),

    daily_steps_bracket: z.enum(['<3000', '3000_5000', '5000_8000', '8000_10000', '10000_plus']).optional().nullable(),

    years_of_experience: numIn(0, 80),

    smoking_status: z.enum(['never', 'occasionally', 'daily', 'former']).optional().nullable(),
    cigarettes_per_day: intIn(0, 100), years_smoking: intIn(0, 80),
    alcohol_status: z.enum(['never', 'occasionally', 'weekly', 'frequently']).optional().nullable(),
    drinks_per_week: intIn(0, 100),

    screen_time_bracket: z.enum(['<2', '2_4', '4_6', '6_8', '8_plus']).optional().nullable(),
    travel_frequency: z.enum(['rarely', 'monthly', 'weekly', 'daily']).optional().nullable(),
    energy_level: intIn(1, 10),
    recovery_quality: z.enum(['poor', 'average', 'good', 'excellent']).optional().nullable(),

    coach_notes: coachNotesSchema,
  }),
};

const lifestyleAssessmentUpdateSchema = {
  body: lifestyleAssessmentCreateSchema.body.omit({ client_id: true }).partial(),
};

// A count for a habit the client does not have is left over from an earlier
// answer: choose Daily, type 10 cigarettes, switch to Never — the 10 used to
// be stored beside "never".
function clearHabitCounts(b) {
  const out = { ...b };
  if (out.smoking_status === 'never') { out.cigarettes_per_day = null; out.years_smoking = null; }
  if (out.alcohol_status === 'never') out.drinks_per_week = null;
  return out;
}

// Water and meals are asked in Nutrition, not here (they used to be asked in
// both, or scored here without being asked). The latest Nutrition answers
// fill them in when this assessment has none of its own.
async function withNutritionHabits(clientId, b) {
  const n = await assessmentsRepo.latestNutritionHabits(clientId);
  return { ...b, ...assessmentFacts.resolveNutritionHabits(b, n, { client_id: clientId }) };
}

// Shared by POST (create) and PATCH (update) so the Smart Lifestyle
// Analysis columns never drift out of sync between the two write paths.
function computeLifestyleAnalysis(b) {
  const sleep = lifestyleScoring.classifySleep(b.sleep_duration_hours ?? null, b.sleep_quality ?? null);
  const stressScore = lifestyleScoring.calcStressScore(b.stress_level ?? null);
  const hydration = lifestyleScoring.classifyHydration(b.water_intake_liters ?? null);
  const activity = lifestyleScoring.classifyActivity(b.daily_steps_bracket || null, b.occupation_type || null);
  const nutritionScore = lifestyleScoring.calcNutritionScore(b.meal_frequency ?? null, b.breakfast_habit || null, b.late_night_eating ?? null);
  const recoveryScore = lifestyleScoring.calcRecoveryScore(sleep.score, stressScore, b.energy_level ?? null, b.recovery_quality || null);
  const sedentaryRisk = lifestyleScoring.classifyRisk(activity.score);
  const recoveryRisk = lifestyleScoring.classifyRisk(recoveryScore);

  const habitInputs = {
    smokingStatus: b.smoking_status || null, alcoholStatus: b.alcohol_status || null,
    sleepScore: sleep.score, stressScore, hydrationScore: hydration.score, activityScore: activity.score, nutritionScore,
  };
  const habitRiskScore = lifestyleScoring.calcHabitRiskScore(habitInputs);
  const riskFactors = lifestyleScoring.buildLifestyleRiskFactors(habitInputs);

  const lifestyleScoreVal = lifestyleScoring.calcLifestyleScore(
    { sleep: sleep.score, stress: stressScore, hydration: hydration.score, activity: activity.score, nutrition: nutritionScore, recovery: recoveryScore },
    habitRiskScore
  );
  const lifestyleReadiness = lifestyleScoring.classifyLifestyleReadiness(lifestyleScoreVal);

  return {
    sleepCategory: sleep.category, sleepScore: sleep.score,
    stressScore,
    hydrationCategory: hydration.category, hydrationScore: hydration.score,
    activityLevel: activity.level, activityScore: activity.score,
    nutritionScore,
    recoveryScore,
    sedentaryRisk, recoveryRisk,
    habitRiskScore, riskFactors,
    lifestyleScore: lifestyleScoreVal, lifestyleReadiness,
  };
}

// The analysis reads a stored row, or the merged row of an update. Both go
// through here so a value parsed one way on save is not parsed another way on
// read.
function lifestyleAnalysisInput(row) {
  return {
    sleep_duration_hours: row.sleep_duration_hours != null ? parseFloat(row.sleep_duration_hours) : null,
    sleep_quality: row.sleep_quality != null ? parseInt(row.sleep_quality, 10) : null,
    stress_level: row.stress_level != null ? parseInt(row.stress_level, 10) : null,
    water_intake_liters: row.water_intake_liters != null ? parseFloat(row.water_intake_liters) : null,
    occupation_type: row.occupation_type || null,
    daily_steps_bracket: row.daily_steps_bracket || null,
    meal_frequency: row.meal_frequency != null ? parseInt(row.meal_frequency, 10) : null,
    breakfast_habit: row.breakfast_habit || null,
    late_night_eating: row.late_night_eating,
    energy_level: row.energy_level != null ? parseInt(row.energy_level, 10) : null,
    recovery_quality: row.recovery_quality || null,
    smoking_status: row.smoking_status || null,
    alcohol_status: row.alcohol_status || null,
  };
}

function lifestyleAnalysisColumns(analysis) {
  return {
    sleep_category: analysis.sleepCategory, sleep_score: analysis.sleepScore,
    stress_score: analysis.stressScore,
    hydration_category: analysis.hydrationCategory, hydration_score: analysis.hydrationScore,
    activity_level: analysis.activityLevel, activity_score: analysis.activityScore,
    nutrition_score: analysis.nutritionScore,
    recovery_score: analysis.recoveryScore,
    sedentary_risk: analysis.sedentaryRisk, recovery_risk: analysis.recoveryRisk,
    habit_risk_score: analysis.habitRiskScore, risk_factors: analysis.riskFactors.length ? analysis.riskFactors : null,
    lifestyle_score: analysis.lifestyleScore, lifestyle_readiness: analysis.lifestyleReadiness,
  };
}

// pg returns NUMERIC as a string; a computed 85 and a stored '85' are the same
// answer and must not cause a write on every read.
function sameStored(stored, computed) {
  if (stored == null || computed == null) return stored == null && computed == null;
  if (Array.isArray(stored) || Array.isArray(computed)) return JSON.stringify(stored) === JSON.stringify(computed);
  if (typeof stored === 'number' || typeof computed === 'number') return Number(stored) === Number(computed);
  return stored === computed;
}

// A stored score is only as fresh as the other module's last answer. Water and
// meals are asked in Nutrition but scored here, so the latest row is rescored
// when it is read. Only that row: the page shows the latest, and rewriting
// history would change what a past assessment said. updated_at is left alone —
// this is the same assessment, freshly scored.
async function refreshLifestyleAnalysis(req, row) {
  const interviewOccupation = await latestInterviewOccupation(row.organization_id || orgIdOf(req), row.client_id);
  const occupationType = interviewOccupation ?? row.occupation_type ?? null;
  const analysis = computeLifestyleAnalysis(await withNutritionHabits(row.client_id, {
    ...lifestyleAnalysisInput(row), occupation_type: occupationType,
  }));
  const next = { ...lifestyleAnalysisColumns(analysis), occupation_type: occupationType };
  const changed = Object.entries(next).filter(([col, val]) => !sameStored(row[col], val));
  if (!changed.length) return row;

  await assessmentsRepo.updateLifestyleScores(req, row.id, Object.fromEntries(changed));
  return { ...row, ...Object.fromEntries(changed) };
}

// GET /lifestyle-assessments
//
// client_id is REQUIRED, which it was not before. Called bare, this endpoint
// used to return every lifestyle assessment on the platform — sleep, stress,
// smoking status, alcohol intake, coach notes — for every studio, to any
// authenticated account. A list endpoint over health records has no honest
// use for "all of them", so the parameter is mandatory and the org filter is
// applied whether or not it is supplied.
router.get('/lifestyle-assessments', auth, wrap(async (req, res) => {
  const { client_id } = req.query;
  if (!client_id) {
    return res.status(400).json({ error: { code: 'VALIDATION', message: 'client_id is required' } });
  }
  if (!await clientInOrg(req, client_id)) {
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Client not found' } });
  }
  const rows = await assessmentsRepo.listLifestyleAssessments(req, client_id);
  if (rows[0]) rows[0] = await refreshLifestyleAnalysis(req, rows[0]);
  return res.json({ data: rows });
}));

router.post('/lifestyle-assessments', auth, requireTrainer, rejectMovedFieldsMiddleware('POST /lifestyle-assessments', MOVED_LIFESTYLE_FIELDS), validate(lifestyleAssessmentCreateSchema), wrap(async (req, res) => {
  const b = clearHabitCounts(req.body);
  if (!await clientInOrg(req, b.client_id)) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Client not found' } });
  const interviewOccupation = await latestInterviewOccupation(orgIdOf(req), b.client_id);
  const occupationType = interviewOccupation ?? null;
  const analysis = computeLifestyleAnalysis(
    await withNutritionHabits(b.client_id, { ...b, occupation_type: occupationType }),
  );

  const { rows } = await withNumberLock(`lifestyle:${b.client_id}`, (tx) => tx.query(
    `INSERT INTO pt_lifestyle_assessments (
       client_id, assessment_number, assessment_date,
       sleep_duration_hours, bed_time, wake_time, sleep_quality, sleep_category, sleep_score,
       stress_level, stress_score,
       hydration_category, hydration_score,
       occupation_type, daily_steps_bracket, activity_level, activity_score,
       years_of_experience,
       nutrition_score,
       smoking_status, cigarettes_per_day, years_smoking, alcohol_status, drinks_per_week,
       screen_time_bracket, travel_frequency, energy_level, recovery_quality, recovery_score,
       sedentary_risk, recovery_risk, habit_risk_score, risk_factors, lifestyle_score, lifestyle_readiness,
       coach_notes, created_by, organization_id,
       mental_health_perception, stress_management_techniques
     ) VALUES (
       $1,(SELECT COALESCE(MAX(assessment_number), 0) + 1 FROM pt_lifestyle_assessments WHERE client_id = $1),COALESCE($2, CURRENT_DATE),
       $3,$4,$5,$6,$7,$8,
       $9,$10,
       $11,$12,
       $13,$14,$15,$16,
       $17,
       $18,
       $19,$20,$21,$22,$23,
       $24,$25,$26,$27,$28,
       $29,$30,$31,$32,$33,$34,
       $35::jsonb,$36,$37,$38,$39
     ) RETURNING *`,
    [
      b.client_id, b.assessment_date || studioToday(),
      b.sleep_duration_hours ?? null, b.bed_time || null, b.wake_time || null, b.sleep_quality ?? null, analysis.sleepCategory, analysis.sleepScore,
      b.stress_level ?? null, analysis.stressScore,
      analysis.hydrationCategory, analysis.hydrationScore,
      occupationType, b.daily_steps_bracket || null, analysis.activityLevel, analysis.activityScore,
      b.years_of_experience ?? null,
      analysis.nutritionScore,
      b.smoking_status || null, b.cigarettes_per_day ?? null, b.years_smoking ?? null, b.alcohol_status || null, b.drinks_per_week ?? null,
      b.screen_time_bracket || null,
      b.travel_frequency || null, b.energy_level ?? null, b.recovery_quality || null, analysis.recoveryScore,
      analysis.sedentaryRisk, analysis.recoveryRisk, analysis.habitRiskScore, analysis.riskFactors.length ? analysis.riskFactors : null, analysis.lifestyleScore, analysis.lifestyleReadiness,
      b.coach_notes ? JSON.stringify(b.coach_notes) : null, req.user.id, orgIdOf(req),
      b.mental_health_perception ?? null, b.stress_management_techniques ?? null,
    ]
  ));
  res.status(201).json({ data: rows[0] });
}));

router.patch('/lifestyle-assessments/:id', auth, rejectMovedFieldsMiddleware('PATCH /lifestyle-assessments/:id', MOVED_LIFESTYLE_FIELDS), validate(lifestyleAssessmentUpdateSchema), wrap(async (req, res) => {
  const allowed = [
    'assessment_date', 'sleep_duration_hours', 'bed_time', 'wake_time', 'sleep_quality', 'stress_level',
    'mental_health_perception', 'stress_management_techniques',
    'daily_steps_bracket', 'years_of_experience',
    'smoking_status', 'cigarettes_per_day', 'years_smoking', 'alcohol_status', 'drinks_per_week',
    'screen_time_bracket', 'travel_frequency', 'energy_level', 'recovery_quality', 'coach_notes',
  ];

  // Scoped read before the write. Unscoped, this loaded — and the UPDATE below
  // then rewrote — any studio's health record by id.
  const exParams = [req.params.id];
  const exOrg = orgWhere(req, exParams);
  const { rows: existingRows } = await pool.query(
    `SELECT * FROM pt_lifestyle_assessments WHERE id = $1${exOrg}`, exParams
  );
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: { code: 'NOT_FOUND' } });

  const body = clearHabitCounts(req.body);
  const sets = []; const params = [req.params.id];
  for (const key of allowed) {
    if (body[key] !== undefined) {
      const val = key === 'coach_notes' && body[key] != null ? JSON.stringify(body[key]) : body[key];
      params.push(val); sets.push(`${key} = $${params.length}`);
    }
  }
  const interviewOccupation = await latestInterviewOccupation(orgIdOf(req), existing.client_id);
  const occupationType = interviewOccupation ?? existing.occupation_type ?? null;
  if (interviewOccupation != null || sets.length > 0) {
    params.push(occupationType); sets.push(`occupation_type = $${params.length}`);
  }
  if (sets.length === 0) return res.status(400).json({ error: { code: 'NO_FIELDS' } });

  const merged = { ...existing, ...body };
  const analysis = computeLifestyleAnalysis(
    await withNutritionHabits(existing.client_id, { ...lifestyleAnalysisInput(merged), occupation_type: occupationType }),
  );

  for (const [col, val] of Object.entries(lifestyleAnalysisColumns(analysis))) {
    params.push(val); sets.push(`${col} = $${params.length}`);
  }

  sets.push('updated_at = NOW()');
  const upOrg = orgWhere(req, params);
  const { rows } = await pool.query(
    `UPDATE pt_lifestyle_assessments SET ${sets.join(', ')} WHERE id = $1${upOrg} RETURNING *`, params
  );
  if (!rows[0]) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  res.json({ data: rows[0] });
}));

// Hard delete, org-scoped. These tables have no deleted_at; the activity log
// keeps the evidence (the fitness-test delete works the same way).
router.delete('/lifestyle-assessments/:id', auth, requireTrainer, wrap(async (req, res) => {
  const deleted = await assessmentsRepo.deleteLifestyleAssessment(req, req.params.id);
  if (!deleted) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  await logActivity(req, 'lifestyle_assessment.delete', 'pt_lifestyle_assessment', deleted.id, {
    client_id: deleted.client_id,
    assessment_number: deleted.assessment_number,
    assessment_date: dbDate(deleted.assessment_date),
  });
  res.status(204).end();
}));

const nutritionSupplementSchema = z.object({
  name: z.string().trim().min(1).max(100), dose: text(100),
  frequency: text(100), brand: text(100),
});
const nutritionDigestiveIssueSchema = z.object({
  issue: z.string().max(100), frequency: z.enum(['daily', 'weekly', 'rare']).optional().nullable(),
  severity: intIn(1, 10),
});

const nutritionAssessmentCreateSchema = {
  body: z.object({
    client_id: z.string(),
    assessment_date: pastDate(),

    diet_preferences: textList(60, 20),

    // The diet engine's inputs. `dietary_pattern` is the unambiguous form of
    // `diet_preferences`; the free-text list stays because "Jain" is a real
    // preference that a four-value enum cannot hold.
    dietary_pattern: z.enum(['vegetarian', 'eggetarian', 'non_vegetarian', 'vegan']).optional().nullable(),
    food_culture: z.enum(['indian', 'western', 'mixed']).optional().nullable(),
    regional_cuisines: textList(40, 5),
    meal_timing_preference: z.enum(['early', 'standard', 'late', 'no_preference']).optional().nullable(),

    food_allergies: textList(100, 30),
    foods_to_avoid: textList(100, 30),
    foods_to_avoid_reason: z.enum(['medical', 'religious', 'personal_preference', 'taste', 'digestive_issue']).optional().nullable(),

    favourite_foods: textList(100, 30),

    takes_supplements: z.boolean().optional().nullable(),
    supplements: z.array(nutritionSupplementSchema).max(30).optional().nullable(),

    digestive_issues: z.array(nutritionDigestiveIssueSchema).max(20).optional().nullable(),

    meals_per_day: intIn(1, 10),
    breakfast_regularity: z.enum(['daily', 'sometimes', 'never']).optional().nullable(),
    lunch_regularity: z.enum(['daily', 'sometimes', 'never']).optional().nullable(),
    dinner_regularity: z.enum(['daily', 'sometimes', 'never']).optional().nullable(),
    snacks_per_day: intIn(0, 15),
    late_night_eating: z.boolean().optional().nullable(),
    eating_out_frequency: z.enum(['rarely', 'weekly', 'frequently', 'daily']).optional().nullable(),
    weekend_eating_habits: z.enum(['similar_to_weekday', 'somewhat_different', 'very_different_indulgent']).optional().nullable(),
    eating_behaviours: textList(100, 30),

    water_intake_liters: numIn(0, 10),
    tea_cups_per_day: intIn(0, 30), coffee_cups_per_day: intIn(0, 30), soft_drinks_per_day: intIn(0, 30), juices_per_day: intIn(0, 30),
    cravings: textList(100, 30),
    craving_frequency: z.enum(['rare', 'sometimes', 'daily']).optional().nullable(),

    meal_preparer: z.enum(['self', 'family', 'cook', 'restaurant', 'food_delivery', 'mess', 'hostel', 'office_cafeteria']).optional().nullable(),
    nutrition_budget: z.enum(['low', 'medium', 'high', 'premium']).optional().nullable(),
    medical_notes: text(2000),

    coach_notes: coachNotesSchema,
  }),
};

const nutritionAssessmentUpdateSchema = {
  body: nutritionAssessmentCreateSchema.body.omit({ client_id: true }).partial(),
};

// Shared by POST (create) and PATCH (update) so the Smart Nutrition
// Analysis columns never drift out of sync between the two write paths.
// Reads the client's latest Lifestyle Assessment (if any) for the
// smoking/alcohol risk inputs — a plain read of an existing table, no
// hard dependency: the two risk factors simply don't fire without it.
async function computeNutritionAnalysis(clientId, b) {
  // Alcohol and smoking are asked in Lifestyle; this form does not ask them
  // again. A drinks-per-week on an older Nutrition row still counts when
  // Lifestyle has none.
  const lifestyle = await assessmentsRepo.latestLifestyleHabits(clientId);
  const alcohol = assessmentFacts.resolveAlcohol(lifestyle, b, { client_id: clientId });
  // PAR-Q owns medical conditions; this form keeps only the nutrition notes
  // about them. A legacy list on the row still counts when no PAR-Q exists.
  const parq = await assessmentsRepo.latestParqMedical(clientId);
  const medicalConditions = assessmentFacts.resolveMedicalConditions(parq, b, { client_id: clientId });

  const dietQualityScore = nutritionScoring.calcDietQualityScore(
    b.foods_to_avoid ?? null, b.favourite_foods ?? null, b.cravings ?? null,
    b.craving_frequency ?? null, b.eating_behaviours ?? null, b.breakfast_regularity ?? null, b.late_night_eating ?? null
  );
  const protein = nutritionScoring.assessProtein(b.favourite_foods ?? null, b.takes_supplements ?? null, b.supplements ?? null);
  const dailyFluidIntake = nutritionScoring.calcDailyFluidIntake(
    b.water_intake_liters ?? null, b.tea_cups_per_day ?? null, b.coffee_cups_per_day ?? null, b.soft_drinks_per_day ?? null, b.juices_per_day ?? null
  );
  const hydrationScore = nutritionScoring.calcHydrationScore(b.water_intake_liters ?? null, b.soft_drinks_per_day ?? null, alcohol.drinksPerWeek);
  const digestiveHealthScore = nutritionScoring.calcDigestiveHealthScore(b.digestive_issues ?? null);
  const supplementScore = nutritionScoring.calcSupplementScore(b.takes_supplements ?? null, b.supplements ?? null);

  const riskInputs = {
    proteinAssessment: protein.assessment, hydrationScore, digestiveHealthScore,
    cravings: b.cravings ?? null, cravingFrequency: b.craving_frequency ?? null,
    medicalConditions, medicalNotes: b.medical_notes ?? null,
    alcoholStatus: alcohol.status, smokingStatus: lifestyle.smoking_status || null,
  };
  const nutritionRiskScore = nutritionScoring.calcNutritionRiskScore(riskInputs);
  const riskFactors = nutritionScoring.buildNutritionRiskFactors(riskInputs);

  const nutritionScoreVal = nutritionScoring.calcNutritionScore(
    { dietQuality: dietQualityScore, protein: protein.score, hydration: hydrationScore, digestive: digestiveHealthScore, supplement: supplementScore },
    nutritionRiskScore
  );
  const nutritionReadiness = nutritionScoring.classifyNutritionReadiness(nutritionScoreVal);

  return {
    dietQualityScore,
    proteinScore: protein.score, proteinAssessment: protein.assessment,
    dailyFluidIntake,
    hydrationScore,
    digestiveHealthScore,
    supplementScore,
    nutritionRiskScore, riskFactors,
    nutritionScore: nutritionScoreVal, nutritionReadiness,
  };
}

// The stored row or a merged update, parsed the same way for both.
function nutritionAnalysisInput(row) {
  return {
    foods_to_avoid: row.foods_to_avoid,
    favourite_foods: row.favourite_foods,
    cravings: row.cravings, craving_frequency: row.craving_frequency,
    eating_behaviours: row.eating_behaviours, breakfast_regularity: row.breakfast_regularity,
    late_night_eating: row.late_night_eating,
    takes_supplements: row.takes_supplements, supplements: row.supplements,
    water_intake_liters: row.water_intake_liters != null ? parseFloat(row.water_intake_liters) : null,
    tea_cups_per_day: row.tea_cups_per_day != null ? parseInt(row.tea_cups_per_day, 10) : null,
    coffee_cups_per_day: row.coffee_cups_per_day != null ? parseInt(row.coffee_cups_per_day, 10) : null,
    soft_drinks_per_day: row.soft_drinks_per_day != null ? parseInt(row.soft_drinks_per_day, 10) : null,
    juices_per_day: row.juices_per_day != null ? parseInt(row.juices_per_day, 10) : null,
    alcoholic_drinks_per_week: row.alcoholic_drinks_per_week != null ? parseInt(row.alcoholic_drinks_per_week, 10) : null,
    digestive_issues: row.digestive_issues,
    medical_conditions: row.medical_conditions, medical_notes: row.medical_notes,
  };
}

function nutritionAnalysisColumns(analysis) {
  return {
    diet_quality_score: analysis.dietQualityScore,
    protein_score: analysis.proteinScore, protein_assessment: analysis.proteinAssessment,
    daily_fluid_intake_liters: analysis.dailyFluidIntake,
    hydration_score: analysis.hydrationScore,
    digestive_health_score: analysis.digestiveHealthScore,
    supplement_score: analysis.supplementScore,
    nutrition_risk_score: analysis.nutritionRiskScore, risk_factors: analysis.riskFactors.length ? analysis.riskFactors : null,
    nutrition_score: analysis.nutritionScore, nutrition_readiness: analysis.nutritionReadiness,
  };
}

// Alcohol is asked in Lifestyle but scored here; see refreshLifestyleAnalysis
// for why only the latest row is rewritten and updated_at is left alone.
async function refreshNutritionAnalysis(req, row) {
  const analysis = await computeNutritionAnalysis(row.client_id, nutritionAnalysisInput(row));
  const changed = Object.entries(nutritionAnalysisColumns(analysis))
    .filter(([col, val]) => !sameStored(row[col], val));
  if (!changed.length) return row;

  await assessmentsRepo.updateNutritionScores(req, row.id, Object.fromEntries(changed));
  return { ...row, ...Object.fromEntries(changed) };
}

// GET /nutrition-assessments
//
// Same shape, and the same reasoning, as /lifestyle-assessments above — this
// table additionally holds food_allergies, medical_conditions and
// medical_notes, so the bare call was the widest medical-data read in the API.
router.get('/nutrition-assessments', auth, wrap(async (req, res) => {
  const { client_id } = req.query;
  if (!client_id) {
    return res.status(400).json({ error: { code: 'VALIDATION', message: 'client_id is required' } });
  }
  if (!await clientInOrg(req, client_id)) {
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Client not found' } });
  }
  const rows = await assessmentsRepo.listNutritionAssessments(req, client_id);
  if (rows[0]) rows[0] = await refreshNutritionAnalysis(req, rows[0]);
  return res.json({ data: rows });
}));

router.post('/nutrition-assessments', auth, requireTrainer, rejectMovedFieldsMiddleware('POST /nutrition-assessments', MOVED_NUTRITION_FIELDS), validate(nutritionAssessmentCreateSchema), wrap(async (req, res) => {
  const b = req.body;
  if (!await clientInOrg(req, b.client_id)) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Client not found' } });
  const analysis = await computeNutritionAnalysis(b.client_id, b);

  const { rows } = await withNumberLock(`nutrition:${b.client_id}`, (tx) => tx.query(
    `INSERT INTO pt_nutrition_assessments (
       client_id, assessment_number, assessment_date,
       diet_preferences,
       food_allergies, foods_to_avoid, foods_to_avoid_reason,
       favourite_foods,
       takes_supplements, supplements,
       digestive_issues,
       meals_per_day, breakfast_regularity, lunch_regularity, dinner_regularity, snacks_per_day,
       late_night_eating, eating_out_frequency, weekend_eating_habits, eating_behaviours,
       water_intake_liters, tea_cups_per_day, coffee_cups_per_day, soft_drinks_per_day, juices_per_day,
       daily_fluid_intake_liters, cravings, craving_frequency,
       meal_preparer, nutrition_budget, medical_notes,
       diet_quality_score, protein_score, protein_assessment, hydration_score, digestive_health_score,
       supplement_score, nutrition_risk_score, risk_factors, nutrition_score, nutrition_readiness,
       coach_notes, created_by, organization_id,
       dietary_pattern, food_culture, regional_cuisines, meal_timing_preference
     ) VALUES (
       $1,(SELECT COALESCE(MAX(assessment_number), 0) + 1 FROM pt_nutrition_assessments WHERE client_id = $1),COALESCE($2, CURRENT_DATE),
       $3,
       $4,$5,$6,
       $7,
       $8,$9::jsonb,
       $10::jsonb,
       $11,$12,$13,$14,$15,
       $16,$17,$18,$19,
       $20,$21,$22,$23,$24,
       $25,$26,$27,
       $28,$29,$30,
       $31,$32,$33,$34,$35,
       $36,$37,$38,$39,$40,
       $41::jsonb,$42,$43,$44,$45,$46,$47
     ) RETURNING *`,
    [
      b.client_id, b.assessment_date || studioToday(),
      b.diet_preferences && b.diet_preferences.length ? b.diet_preferences : null,
      b.food_allergies && b.food_allergies.length ? b.food_allergies : null,
      b.foods_to_avoid && b.foods_to_avoid.length ? b.foods_to_avoid : null,
      b.foods_to_avoid_reason || null,
      b.favourite_foods && b.favourite_foods.length ? b.favourite_foods : null,
      b.takes_supplements ?? null, b.supplements ? JSON.stringify(b.supplements) : null,
      b.digestive_issues ? JSON.stringify(b.digestive_issues) : null,
      b.meals_per_day ?? null, b.breakfast_regularity || null, b.lunch_regularity || null, b.dinner_regularity || null, b.snacks_per_day ?? null,
      b.late_night_eating ?? null, b.eating_out_frequency || null, b.weekend_eating_habits || null,
      b.eating_behaviours && b.eating_behaviours.length ? b.eating_behaviours : null,
      b.water_intake_liters ?? null, b.tea_cups_per_day ?? null, b.coffee_cups_per_day ?? null, b.soft_drinks_per_day ?? null, b.juices_per_day ?? null,
      analysis.dailyFluidIntake, b.cravings && b.cravings.length ? b.cravings : null, b.craving_frequency || null,
      b.meal_preparer || null, b.nutrition_budget || null, b.medical_notes || null,
      analysis.dietQualityScore, analysis.proteinScore, analysis.proteinAssessment, analysis.hydrationScore, analysis.digestiveHealthScore,
      analysis.supplementScore, analysis.nutritionRiskScore, analysis.riskFactors.length ? analysis.riskFactors : null, analysis.nutritionScore, analysis.nutritionReadiness,
      b.coach_notes ? JSON.stringify(b.coach_notes) : null, req.user.id, orgIdOf(req),
      b.dietary_pattern || null, b.food_culture || null,
      b.regional_cuisines && b.regional_cuisines.length ? b.regional_cuisines : null,
      b.meal_timing_preference || null,
    ]
  ));
  res.status(201).json({ data: rows[0] });
}));

router.patch('/nutrition-assessments/:id', auth, rejectMovedFieldsMiddleware('PATCH /nutrition-assessments/:id', MOVED_NUTRITION_FIELDS), validate(nutritionAssessmentUpdateSchema), wrap(async (req, res) => {
  const allowed = [
    'assessment_date',
    'diet_preferences',
    'food_allergies', 'foods_to_avoid', 'foods_to_avoid_reason',
    'favourite_foods',
    'takes_supplements', 'supplements',
    'digestive_issues',
    'meals_per_day', 'breakfast_regularity', 'lunch_regularity', 'dinner_regularity', 'snacks_per_day',
    'late_night_eating', 'eating_out_frequency', 'weekend_eating_habits', 'eating_behaviours',
    'water_intake_liters', 'tea_cups_per_day', 'coffee_cups_per_day', 'soft_drinks_per_day', 'juices_per_day',
    'cravings', 'craving_frequency',
    'meal_preparer', 'nutrition_budget', 'medical_notes', 'coach_notes',
    'dietary_pattern', 'food_culture', 'regional_cuisines', 'meal_timing_preference',
  ];

  // Scoped read before the write, as on the lifestyle PATCH above.
  const exParams = [req.params.id];
  const exOrg = orgWhere(req, exParams);
  const { rows: existingRows } = await pool.query(
    `SELECT * FROM pt_nutrition_assessments WHERE id = $1${exOrg}`, exParams
  );
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: { code: 'NOT_FOUND' } });

  const sets = []; const params = [req.params.id];
  for (const key of allowed) {
    if (req.body[key] !== undefined) {
      const val = (key === 'coach_notes' || key === 'supplements' || key === 'digestive_issues') && req.body[key] != null
        ? JSON.stringify(req.body[key]) : req.body[key];
      params.push(val); sets.push(`${key} = $${params.length}`);
    }
  }
  if (sets.length === 0) return res.status(400).json({ error: { code: 'NO_FIELDS' } });

  const merged = { ...existing, ...req.body };
  const analysis = await computeNutritionAnalysis(existing.client_id, nutritionAnalysisInput(merged));

  for (const [col, val] of Object.entries(nutritionAnalysisColumns(analysis))) {
    params.push(val); sets.push(`${col} = $${params.length}`);
  }

  sets.push('updated_at = NOW()');
  const upOrg = orgWhere(req, params);
  const { rows } = await pool.query(
    `UPDATE pt_nutrition_assessments SET ${sets.join(', ')} WHERE id = $1${upOrg} RETURNING *`, params
  );
  if (!rows[0]) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  res.json({ data: rows[0] });
}));

// Hard delete, org-scoped. These tables have no deleted_at; the activity log
// keeps the evidence (the fitness-test delete works the same way).
router.delete('/nutrition-assessments/:id', auth, requireTrainer, wrap(async (req, res) => {
  const deleted = await assessmentsRepo.deleteNutritionAssessment(req, req.params.id);
  if (!deleted) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  await logActivity(req, 'nutrition_assessment.delete', 'pt_nutrition_assessment', deleted.id, {
    client_id: deleted.client_id,
    assessment_number: deleted.assessment_number,
    assessment_date: dbDate(deleted.assessment_date),
  });
  res.status(204).end();
}));

// Scores are the page's 1-5 scale. A 42 used to be stored and pushed the
// mobility score to 100.
const bodyRegionSchema = z.object({
  region: z.string().max(60), score: intIn(1, 5), pain: z.boolean().optional().nullable(), restriction: z.boolean().optional().nullable(),
});
const mobilityTestSchema = z.object({
  test: z.string().max(60), score: intIn(1, 5), notes: text(500),
  pain: z.boolean().optional().nullable(), restriction: z.boolean().optional().nullable(),
});

const mobilityPerformanceAssessmentCreateSchema = {
  body: z.object({
    client_id: z.string(),
    assessment_date: pastDate(),

    body_regions: z.array(bodyRegionSchema).max(20).optional().nullable(),
    mobility_tests: z.array(mobilityTestSchema).max(20).optional().nullable(),

    grip_strength_kg: numIn(1, 150), vertical_jump_cm: numIn(1, 150), sit_reach_cm: numIn(-50, 80),
    balance_test_seconds: numIn(0, 600), reaction_time_ms: numIn(50, 3000),
    performance_notes: text(2000),
  }),
};

const mobilityPerformanceAssessmentUpdateSchema = {
  body: mobilityPerformanceAssessmentCreateSchema.body.omit({ client_id: true }).partial(),
};

// Referrals are derived from what is stored (pain flags, scoliosis), never
// stored themselves, so every row read back carries them — including rows
// saved before the rule existed.
function withMobilityReferrals(row) {
  if (!row) return row;
  return { ...row, referrals: mobilityScoring.calcMobilityReferrals(row.body_regions, row.mobility_tests) };
}
function withPostureReferrals(row) {
  if (!row) return row;
  return { ...row, referrals: postureScoring.calcPostureReferrals(row.front_issues, row.side_issues, row.back_issues) };
}

function computeMobilityAnalysis(b) {
  const mobilityScore = mobilityScoring.calcMobilityScore(b.body_regions ?? null, b.mobility_tests ?? null);
  const mobilityCategory = mobilityScoring.classifyMobility(mobilityScore, b.body_regions, b.mobility_tests);
  return { mobilityScore, mobilityCategory };
}

router.get('/mobility-performance-assessments', auth, wrap(async (req, res) => {
  const { client_id } = req.query;
  const where = []; const params = [];
  if (client_id) { params.push(client_id); where.push(`client_id = $${params.length}`); }
  // Multi-tenant isolation: this table missed the 084 sweep (weekly_checkins/
  // strength_logs/progress_photos) — client_id alone let a caller who knows or
  // guesses another org's client_id list that org's mobility records.
  const scope = tenantScope(req);
  params.push(scope.orgId); where.push(`organization_id = $${params.length}`);
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { rows } = await pool.query(
    `SELECT * FROM pt_mobility_performance_assessments ${whereSql} ORDER BY assessment_date DESC`, params
  );
  res.json({ data: rows.map(withMobilityReferrals) });
}));

router.post('/mobility-performance-assessments', auth, requireTrainer, rejectMovedFieldsMiddleware('POST /mobility-performance-assessments', MOVED_MOBILITY_FIELDS), validate(mobilityPerformanceAssessmentCreateSchema), wrap(async (req, res) => {
  const b = req.body;
  if (!await clientInOrg(req, b.client_id)) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Client not found' } });
  const analysis = computeMobilityAnalysis(b);

  const { rows } = await withNumberLock(`mobility:${b.client_id}`, (tx) => tx.query(
    `INSERT INTO pt_mobility_performance_assessments (
       client_id, assessment_number, assessment_date,
       body_regions, mobility_tests,
       grip_strength_kg, vertical_jump_cm, balance_test_seconds, reaction_time_ms, performance_notes,
       mobility_score, mobility_category, created_by, organization_id
     ) VALUES (
       $1,(SELECT COALESCE(MAX(assessment_number), 0) + 1 FROM pt_mobility_performance_assessments WHERE client_id = $1),COALESCE($2, CURRENT_DATE),
       $3::jsonb,$4::jsonb,
       $5,$6,$7,$8,$9,
       $10,$11,$12,$13
     ) RETURNING *`,
    [
      b.client_id, b.assessment_date || studioToday(),
      b.body_regions ? JSON.stringify(b.body_regions) : null, b.mobility_tests ? JSON.stringify(b.mobility_tests) : null,
      b.grip_strength_kg ?? null, b.vertical_jump_cm ?? null, b.balance_test_seconds ?? null, b.reaction_time_ms ?? null, b.performance_notes || null,
      analysis.mobilityScore, analysis.mobilityCategory, req.user.id, orgIdOf(req),
    ]
  ));
  res.status(201).json({ data: withMobilityReferrals(rows[0]) });
}));

router.patch('/mobility-performance-assessments/:id', auth, rejectMovedFieldsMiddleware('PATCH /mobility-performance-assessments/:id', MOVED_MOBILITY_FIELDS), validate(mobilityPerformanceAssessmentUpdateSchema), wrap(async (req, res) => {
  const allowed = [
    'assessment_date', 'body_regions', 'mobility_tests',
    'grip_strength_kg', 'vertical_jump_cm', 'sit_reach_cm', 'balance_test_seconds', 'reaction_time_ms', 'performance_notes',
  ];

  const scope = tenantScope(req);
  const guard = ' AND organization_id = $2';
  const { rows: existingRows } = await pool.query(
    `SELECT * FROM pt_mobility_performance_assessments WHERE id = $1${guard}`,
    [req.params.id, scope.orgId]
  );
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: { code: 'NOT_FOUND' } });

  const sets = []; const params = [req.params.id];
  for (const key of allowed) {
    if (req.body[key] !== undefined) {
      const val = (key === 'body_regions' || key === 'mobility_tests') && req.body[key] != null ? JSON.stringify(req.body[key]) : req.body[key];
      params.push(val); sets.push(`${key} = $${params.length}`);
    }
  }
  if (sets.length === 0) return res.status(400).json({ error: { code: 'NO_FIELDS' } });

  const merged = { ...existing, ...req.body };
  const analysis = computeMobilityAnalysis({ body_regions: merged.body_regions, mobility_tests: merged.mobility_tests });

  for (const [col, val] of Object.entries({ mobility_score: analysis.mobilityScore, mobility_category: analysis.mobilityCategory })) {
    params.push(val); sets.push(`${col} = $${params.length}`);
  }

  sets.push('updated_at = NOW()');
  const { rows } = await pool.query(`UPDATE pt_mobility_performance_assessments SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, params);
  res.json({ data: withMobilityReferrals(rows[0]) });
}));

// Hard delete, org-scoped. These tables have no deleted_at; the activity log
// keeps the evidence (the fitness-test delete works the same way).
router.delete('/mobility-performance-assessments/:id', auth, requireTrainer, wrap(async (req, res) => {
  const deleted = await assessmentsRepo.deleteMobilityAssessment(req, req.params.id);
  if (!deleted) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  await logActivity(req, 'mobility_assessment.delete', 'pt_mobility_performance_assessment', deleted.id, {
    client_id: deleted.client_id,
    assessment_number: deleted.assessment_number,
    assessment_date: dbDate(deleted.assessment_date),
  });
  res.status(204).end();
}));

const postureExerciseSchema = z.object({
  exercise: z.string().max(120),
  target_muscle: text(120),
  region: text(60),
  duration: text(60),
  sets: text(20),
  reps: text(20),
  hold: text(40),
  resistance: text(60),
  tempo: text(40),
  rest: text(40),
  frequency: text(60),
  instructions: text(1000),
});

const postureCorrectivePlanSchema = z.object({
  mobility: z.array(postureExerciseSchema).max(30).optional().nullable(),
  activation: z.array(postureExerciseSchema).max(30).optional().nullable(),
  strengthening: z.array(postureExerciseSchema).max(30).optional().nullable(),
  recommendations: z.object({
    general: text(2000),
    modifications: text(2000),
    precautions: text(2000),
    follow_up: text(2000),
    additional: text(2000),
  }).optional().nullable(),
}).optional().nullable();

const postureMuscleFindingSchema = z.object({
  muscle: z.string().max(80),
  status: z.enum(['normal', 'tight', 'weak']),
  side: z.enum(['left', 'right', 'bilateral']).optional().nullable(),
  notes: text(500),
});

const postureAssessmentCreateSchema = {
  body: z.object({
    client_id: z.string(),
    assessment_date: pastDate(),
    assessment_type: z.enum(['initial', 'follow_up', 're_assessment', 'progress']).optional().nullable(),
    status: z.enum(['draft', 'completed']).optional(),

    front_issues: textList(80, 30),
    side_issues: textList(80, 30),
    back_issues: textList(80, 30),
    other_issue_notes: text(1000),
    view_notes: z.object({
      front: text(1000), side: text(1000), back: text(1000),
    }).optional().nullable(),

    // A cropped data URL is validated by signature and size in the handler —
    // a string that merely claims to be an image is not stored.
    front_photo_url: z.string().max(1500000).optional().nullable(),
    side_photo_url: z.string().max(1500000).optional().nullable(),
    back_photo_url: z.string().max(1500000).optional().nullable(),

    muscle_imbalances: z.array(postureMuscleFindingSchema).max(40).optional().nullable(),
    corrective_plan: postureCorrectivePlanSchema,
    assessment_summary: z.object({
      primary_concern: text(1000),
      secondary_concern: text(1000),
      trainer_assessment: text(3000),
      client_recommendations: text(3000),
    }).optional().nullable(),
    resolved_findings: textList(80, 40),
  }),
};

const postureAssessmentUpdateSchema = {
  body: postureAssessmentCreateSchema.body.omit({ client_id: true }).partial(),
};

function computePostureAnalysis(b) {
  const postureRiskScore = postureScoring.calcPostureRiskScore(b.front_issues ?? null, b.side_issues ?? null, b.back_issues ?? null);
  const postureRiskLevel = postureScoring.classifyRisk(postureRiskScore);
  return { postureRiskScore, postureRiskLevel };
}

/** Re-labels a stored photo with its detected MIME type, or rejects it. */
function posturePhoto(value) {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  return parseClientPhoto(value);
}

function postureJson(value) {
  return value === undefined ? undefined : (value == null ? null : JSON.stringify(value));
}

// Photos are deliberately absent from the list payload: a client with twenty
// assessments would otherwise ship up to twenty megabytes of base64 to draw a
// history screen that only needs dates and counts. The single-record read below
// is what the editor and the report use.
const POSTURE_LIST_COLUMNS = `id, client_id, organization_id, assessment_number, assessment_date,
  assessment_type, status, front_issues, side_issues, back_issues, other_issue_notes,
  posture_risk_score, posture_risk_level, view_notes, muscle_imbalances, corrective_plan,
  assessment_summary, resolved_findings, coach_notes, created_by, created_at, updated_at, completed_at,
  (front_photo_url IS NOT NULL) AS has_front_photo,
  (side_photo_url IS NOT NULL) AS has_side_photo,
  (back_photo_url IS NOT NULL) AS has_back_photo`;

router.get('/posture-assessments', auth, wrap(async (req, res) => {
  const { client_id } = req.query;
  const where = []; const params = [];
  if (client_id) { params.push(client_id); where.push(`client_id = $${params.length}`); }
  // Multi-tenant isolation: this table missed the 084 sweep the same way
  // mobility-performance-assessments did — see that route for the finding.
  const scope = tenantScope(req);
  params.push(scope.orgId); where.push(`organization_id = $${params.length}`);
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const { rows } = await pool.query(
    `SELECT ${POSTURE_LIST_COLUMNS} FROM pt_posture_assessments ${whereSql}
      ORDER BY assessment_date DESC, created_at DESC`, params
  );
  res.json({ data: rows.map(withPostureReferrals) });
}));

router.get('/posture-assessments/:id', auth, wrap(async (req, res) => {
  const { rows } = await pool.query(
    'SELECT * FROM pt_posture_assessments WHERE id = $1 AND organization_id = $2',
    [req.params.id, tenantScope(req).orgId]
  );
  if (!rows[0]) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  res.json({ data: withPostureReferrals(rows[0]) });
}));

router.post('/posture-assessments', auth, requireTrainer, validate(postureAssessmentCreateSchema), wrap(async (req, res) => {
  const b = req.body;
  if (!await clientInOrg(req, b.client_id)) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Client not found' } });
  const analysis = computePostureAnalysis(b);
  const status = b.status || 'completed';
  let photos;
  try {
    photos = {
      front: posturePhoto(b.front_photo_url),
      side: posturePhoto(b.side_photo_url),
      back: posturePhoto(b.back_photo_url),
    };
  } catch (err) {
    if (err instanceof PhotoInputError) return res.status(400).json({ error: { code: 'INVALID_PHOTO', message: err.message } });
    throw err;
  }

  const { rows } = await withNumberLock(`posture:${b.client_id}`, (tx) => tx.query(
    `INSERT INTO pt_posture_assessments (
       client_id, assessment_number, assessment_date, assessment_type, status, completed_at,
       front_issues, side_issues, back_issues, other_issue_notes, view_notes,
       front_photo_url, side_photo_url, back_photo_url,
       muscle_imbalances, corrective_plan, assessment_summary, resolved_findings,
       posture_risk_score, posture_risk_level,
       created_by, organization_id
     ) VALUES (
       $1,(SELECT COALESCE(MAX(assessment_number), 0) + 1 FROM pt_posture_assessments WHERE client_id = $1),COALESCE($2, CURRENT_DATE),$3,$4,$5,
       $6,$7,$8,$9,$10::jsonb,
       $11,$12,$13,
       $14::jsonb,$15::jsonb,$16::jsonb,$17,
       $18,$19,
       $20,$21
     ) RETURNING *`,
    [
      b.client_id, b.assessment_date || studioToday(), b.assessment_type || null, status,
      status === 'completed' ? new Date() : null,
      b.front_issues && b.front_issues.length ? b.front_issues : null,
      b.side_issues && b.side_issues.length ? b.side_issues : null,
      b.back_issues && b.back_issues.length ? b.back_issues : null,
      b.other_issue_notes || null, postureJson(b.view_notes) ?? null,
      photos.front ?? null, photos.side ?? null, photos.back ?? null,
      postureJson(b.muscle_imbalances) ?? null,
      postureJson(b.corrective_plan) ?? null,
      postureJson(b.assessment_summary) ?? null,
      b.resolved_findings && b.resolved_findings.length ? b.resolved_findings : null,
      analysis.postureRiskScore, analysis.postureRiskLevel,
      req.user.id, orgIdOf(req),
    ]
  ));
  res.status(201).json({ data: withPostureReferrals(rows[0]) });
}));

router.patch('/posture-assessments/:id', auth, validate(postureAssessmentUpdateSchema), wrap(async (req, res) => {
  const allowed = [
    'assessment_date', 'assessment_type', 'front_issues', 'side_issues', 'back_issues',
    'other_issue_notes', 'view_notes', 'front_photo_url', 'side_photo_url', 'back_photo_url',
    'muscle_imbalances', 'corrective_plan', 'assessment_summary', 'resolved_findings',
  ];
  const jsonColumns = new Set(['view_notes', 'muscle_imbalances', 'corrective_plan', 'assessment_summary']);
  const photoColumns = new Set(['front_photo_url', 'side_photo_url', 'back_photo_url']);

  const scope = tenantScope(req);
  const guard = ' AND organization_id = $2';
  const { rows: existingRows } = await pool.query(
    `SELECT * FROM pt_posture_assessments WHERE id = $1${guard}`,
    [req.params.id, scope.orgId]
  );
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: { code: 'NOT_FOUND' } });

  const sets = []; const params = [req.params.id];
  for (const key of allowed) {
    if (req.body[key] !== undefined) {
      let val;
      if (photoColumns.has(key)) {
        try { val = posturePhoto(req.body[key]); }
        catch (err) {
          if (err instanceof PhotoInputError) return res.status(400).json({ error: { code: 'INVALID_PHOTO', message: err.message } });
          throw err;
        }
      } else if (jsonColumns.has(key)) {
        val = postureJson(req.body[key]);
      } else {
        val = req.body[key];
      }
      params.push(val); sets.push(`${key} = $${params.length}`);
    }
  }
  if (req.body.status !== undefined) {
    params.push(req.body.status); sets.push(`status = $${params.length}`);
    if (req.body.status === 'completed') {
      sets.push('completed_at = COALESCE(completed_at, NOW())');
    } else {
      sets.push('completed_at = NULL');
    }
  }
  if (sets.length === 0) return res.status(400).json({ error: { code: 'NO_FIELDS' } });

  const merged = { ...existing, ...req.body };
  const analysis = computePostureAnalysis({ front_issues: merged.front_issues, side_issues: merged.side_issues, back_issues: merged.back_issues });

  for (const [col, val] of Object.entries({ posture_risk_score: analysis.postureRiskScore, posture_risk_level: analysis.postureRiskLevel })) {
    params.push(val); sets.push(`${col} = $${params.length}`);
  }

  sets.push('updated_at = NOW()');
  const { rows } = await pool.query(`UPDATE pt_posture_assessments SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, params);
  res.json({ data: withPostureReferrals(rows[0]) });
}));

// Hard delete, org-scoped. These tables have no deleted_at; the activity log
// keeps the evidence (the fitness-test delete works the same way).
router.delete('/posture-assessments/:id', auth, requireTrainer, wrap(async (req, res) => {
  const deleted = await assessmentsRepo.deletePostureAssessment(req, req.params.id);
  if (!deleted) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  await logActivity(req, 'posture_assessment.delete', 'pt_posture_assessment', deleted.id, {
    client_id: deleted.client_id,
    assessment_number: deleted.assessment_number,
    assessment_date: dbDate(deleted.assessment_date),
  });
  res.status(204).end();
}));

module.exports = router;
