// src/routes/diet.js — Diet/Nutrition Plans API
const router = require('express').Router();
const { randomUUID } = require('crypto');
const pool = require('../db/pool');
const { auth, requireTrainer } = require('../middleware/auth');
const { tenantScope, orgIdOf } = require('../lib/tenant-db');
const { clientInOrg } = require('../lib/orgGuard');
const logger = require('../lib/logger');
const { movedFields } = require('../lib/fieldOwnership');
const { parseStrict } = require('../lib/zodNumbers');
const { cleanDate } = require('../lib/credentials');
const { saveAiDietPlan, normalisePlan, DietPlanError } = require('../modules/nutrition/ai-diet.service');
const {
  readDietGeneration, markDietGenerationAccepted,
} = require('../modules/nutrition/diet-generation.repo');
const { resolveDietPlanningFacts } = require('../modules/nutrition/diet-facts');
const { validatePlan, targetsStale } = require('../modules/nutrition/diet-validation');
const { loadFoodReference, normaliseFoodName } = require('../modules/nutrition/food-reference');
const { scaleFoodLine, SERVING_UNITS } = require('../modules/nutrition/food-line');
const { loadClientSources } = require('../modules/pt-os/authoritative-client');
const { classifyGoal } = require('../modules/pt-os/goal-classification');
const {
  createTemplate, upsertTracker, updateAssignmentStatus, DietInputError,
} = require('../modules/nutrition/diet.repository');

// ─── FOODS ───────────────────────────────────────────────────
//
// The reference catalog the AI generator already plans against: curated
// Indian staples, the imported IFCT/INDB sets, and this studio's own foods.
// The trainer picker reads it to turn "2 roti" into macros instead of
// guessing them; the member never needs it.

// GET /api/diet/foods?search=paneer
router.get('/foods', auth, requireTrainer, async (req, res, next) => {
  try {
    const search = String(req.query.search ?? '').trim();
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const params = [orgIdOf(req)];
    const conds = [
      'f.is_active = TRUE',
      '(f.organization_id IS NULL OR f.organization_id = $1)',
    ];

    if (search) {
      params.push(`%${search}%`);
      conds.push(`(f.name ILIKE $${params.length}
        OR EXISTS (SELECT 1 FROM unnest(f.aliases) a WHERE a ILIKE $${params.length}))`);
    }
    params.push(limit);

    const { rows } = await pool.query(
      `SELECT f.id, f.organization_id, f.name, f.category, f.source, f.serving_unit,
              f.serving_grams::float AS serving_grams,
              f.calories::float AS calories,
              f.protein_g::float AS protein_g,
              f.carbs_g::float AS carbs_g,
              f.fats_g::float AS fats_g,
              f.fiber_g::float AS fiber_g
         FROM foods f
        WHERE ${conds.join(' AND ')}
        ORDER BY (f.organization_id = $1) DESC NULLS LAST,
                 (f.source = 'curated') DESC, f.name
        LIMIT $${params.length}`,
      params,
    );
    res.json(rows);
  } catch (err) {
    if (err.message?.includes('does not exist')) return res.json([]);
    next(err);
  }
});

// POST /api/diet/foods — a food this studio owns (brand, local dish).
router.post('/foods', auth, requireTrainer, async (req, res, next) => {
  try {
    const d = req.body ?? {};
    const name = String(d.name ?? '').trim();
    if (!name || name.length > 120) {
      return res.status(400).json({ error: 'Food name is required (120 characters max)' });
    }

    const unit = String(d.serving_unit ?? '').trim().toLowerCase();
    if (!SERVING_UNITS.includes(unit)) {
      return res.status(400).json({ error: `serving_unit must be one of: ${SERVING_UNITS.join(', ')}` });
    }

    const grams = parseStrict(d.serving_grams);
    if (!grams.ok || grams.value <= 0 || grams.value > 5000) {
      return res.status(400).json({ error: 'serving_grams must be a number between 0 and 5000' });
    }
    const cal = parseStrict(d.calories);
    if (!cal.ok || cal.value < 0 || cal.value > 5000) {
      return res.status(400).json({ error: 'calories must be a number between 0 and 5000' });
    }

    const macros = {};
    for (const field of ['protein_g', 'carbs_g', 'fats_g', 'fiber_g']) {
      const parsed = parseStrict(d[field]);
      if (!parsed.ok) {
        if (parsed.reason === 'absent') { macros[field] = null; continue; }
        return res.status(400).json({ error: `${field} must be a number` });
      }
      if (parsed.value < 0 || parsed.value > 1000) {
        return res.status(400).json({ error: `${field} must be between 0 and 1000` });
      }
      macros[field] = parsed.value;
    }

    const category = String(d.category ?? '').trim().slice(0, 40) || null;
    const { rows } = await pool.query(
      `INSERT INTO foods (id, organization_id, name, normalized_name, category,
         serving_unit, serving_grams, calories, protein_g, carbs_g, fats_g, fiber_g,
         source, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'studio',$13)
       RETURNING id, organization_id, name, category, source, serving_unit,
         serving_grams::float AS serving_grams, calories::float AS calories,
         protein_g::float AS protein_g, carbs_g::float AS carbs_g,
         fats_g::float AS fats_g, fiber_g::float AS fiber_g`,
      [randomUUID(), orgIdOf(req), name, normaliseFoodName(name), category,
        unit, grams.value, cal.value, macros.protein_g, macros.carbs_g,
        macros.fats_g, macros.fiber_g, req.user.id],
    );
    res.status(201).json({ message: 'Food added to the library', food: rows[0] });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'A food with this name already exists.' });
    }
    next(err);
  }
});

// ─── MEALS ───────────────────────────────────────────────────

// GET /api/diet/meals
//
// `meals` is a reference library, so it takes the SHARED shape rather than the
// strict one — the same rule routes/exercises.js already applies to its own
// library: a row with no organization_id is platform-provided content every
// studio draws from, and a row with one is that studio's own addition.
//
// Migration 174 added the column and attributed what it could. Legacy rows it
// could not place stay NULL and therefore stay visible to everyone, which is
// the correct outcome for a seeded food catalogue and the reason this endpoint
// does not simply filter strictly: doing so would empty the meal picker for
// every studio at once. Every row created from here on carries its studio.
router.get('/meals', auth, async (req, res, next) => {
  try {
    const { meal_type, search } = req.query;
    const conds = ['is_active = true'];
    const params = [];

    const scope = tenantScope(req);
    params.push(scope.orgId);
    conds.push(`(organization_id IS NULL OR organization_id = $${params.length})`);
    if (meal_type) { params.push(meal_type);      conds.push(`meal_type = $${params.length}`); }
    if (search)    { params.push(`%${search}%`);  conds.push(`name ILIKE $${params.length}`); }

    const limit  = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    params.push(limit, offset);
    const { rows } = await pool.query(
      `SELECT * FROM meals WHERE ${conds.join(' AND ')} ORDER BY meal_type, name LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    res.json(rows);
  } catch (err) {
    if (err.message?.includes('does not exist')) return res.json([]);
    next(err);
  }
});

// POST /api/diet/meals
router.post('/meals', auth, requireTrainer, async (req, res, next) => {
  try {
    const d = req.body;
    if (!d.name?.trim())
      return res.status(400).json({ error: 'Meal name required' });

    // ── Macros: absent and zero are different facts ─────────────────────────
    //
    // This was `parseFloat(d.protein_g) || 0` for each of the three, and a
    // meal added with the macros left blank — the common case, because a coach
    // often knows the calories and fills the rest in later — was stored as 0 g
    // protein, 0 g carbs, 0 g fats. Not "unknown": zero. Every plan that
    // includes the meal then totals its protein as though it contributes none,
    // and the number a client is coached against is wrong in the direction
    // that matters.
    //
    // The columns are nullable (`NUMERIC(6,1) DEFAULT 0`, no NOT NULL — see
    // migration 006), so "not measured yet" is storable and now is stored. A
    // deliberate 0 still means 0; only the substitution is gone.
    const macros = {};
    for (const field of ['protein_g', 'carbs_g', 'fats_g']) {
      const parsed = parseStrict(d[field]);
      if (!parsed.ok) {
        if (parsed.reason === 'absent') { macros[field] = null; continue; }
        return res.status(400).json({ error: `${field} must be a number` });
      }
      if (parsed.value < 0) {
        return res.status(400).json({ error: `${field} cannot be negative` });
      }
      macros[field] = parsed.value;
    }

    // Calories is the one that cannot be null: `calories INT NOT NULL DEFAULT
    // 0`. There is no way to store "unknown calories", so a blank is rejected
    // rather than turned into a 0 that reads as a fact.
    const cal = parseStrict(d.calories);
    if (!cal.ok) {
      return res.status(400).json({
        error: cal.reason === 'absent' ? 'calories is required' : 'calories must be a number',
      });
    }
    if (!Number.isInteger(cal.value) || cal.value < 0) {
      return res.status(400).json({ error: 'calories must be a whole number of 0 or more' });
    }

    // Food lines: the picker sends food_id + quantity, and the server derives
    // the macros from the reference row. A client-computed number is never
    // trusted, so a saved line always agrees with the food it names.
    const requestedFoods = Array.isArray(d.foods) ? d.foods : [];
    if (requestedFoods.length > 30) {
      return res.status(400).json({ error: 'A meal can hold at most 30 foods' });
    }
    const foodLines = [];
    if (requestedFoods.length) {
      const ids = [...new Set(requestedFoods.map((f) => String(f?.food_id ?? '')))];
      if (ids.some((id) => !id)) {
        return res.status(400).json({ error: 'Every food line needs a food_id' });
      }
      const { rows: foods } = await pool.query(
        `SELECT id, name, serving_unit,
                serving_grams::float AS serving_grams, calories::float AS calories,
                protein_g::float AS protein_g, carbs_g::float AS carbs_g,
                fats_g::float AS fats_g, fiber_g::float AS fiber_g
           FROM foods
          WHERE id = ANY($1::text[]) AND is_active = TRUE
            AND (organization_id IS NULL OR organization_id = $2)`,
        [ids, orgIdOf(req)],
      );
      const byId = new Map(foods.map((food) => [food.id, food]));

      for (const [i, f] of requestedFoods.entries()) {
        const food = byId.get(String(f?.food_id));
        if (!food) {
          return res.status(400).json({ error: `Unknown food: ${String(f?.food_id ?? '')}` });
        }
        const line = scaleFoodLine(food, f.quantity);
        if (!line) {
          return res.status(400).json({ error: `Quantity must be a positive number for ${food.name}` });
        }
        foodLines.push({ ...line, food_id: food.id, name: food.name, sort_order: i });
      }
    }

    const mealId = randomUUID();
    let meal;

    if (!foodLines.length) {
      const { rows } = await pool.query(`
        INSERT INTO meals (id, name, description, meal_type, calories,
          protein_g, carbs_g, fats_g, serving_size, created_by, organization_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
        [mealId, d.name.trim(), d.description || null, d.meal_type || 'breakfast',
         cal.value, macros.protein_g, macros.carbs_g, macros.fats_g,
         d.serving_size || null, req.user.id, orgIdOf(req)]
      );
      meal = rows[0];
    } else {
      const db = await pool.connect();
      try {
        await db.query('BEGIN');
        const { rows } = await db.query(`
          INSERT INTO meals (id, name, description, meal_type, calories,
            protein_g, carbs_g, fats_g, serving_size, created_by, organization_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
          [mealId, d.name.trim(), d.description || null, d.meal_type || 'breakfast',
           cal.value, macros.protein_g, macros.carbs_g, macros.fats_g,
           d.serving_size || null, req.user.id, orgIdOf(req)]
        );
        meal = rows[0];

        for (const line of foodLines) {
          await db.query(
            `INSERT INTO diet_meal_foods (id, meal_id, food_id, name, quantity, unit, grams,
               calories, protein_g, carbs_g, fats_g, fiber_g, nutrition_source, sort_order)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'reference',$13)`,
            [randomUUID(), mealId, line.food_id, line.name, line.quantity, line.unit,
              line.grams, line.calories, line.protein_g, line.carbs_g, line.fats_g,
              line.fiber_g, line.sort_order],
          );
        }
        await db.query('COMMIT');
      } catch (err) {
        await db.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        db.release();
      }
    }

    res.status(201).json({ message: 'Meal created', meal });
  } catch (err) {
    next(err);
  }
});

// ─── DIET TEMPLATES ──────────────────────────────────────────

// GET /api/diet/templates
//
// Same SHARED shape as /meals above: a row with no organization_id is
// product-seeded content every studio draws from, a row with one belongs to
// that studio alone.
//
// This endpoint read the table unscoped until now, and that was a deferral
// rather than a decision. Migration 106 gave the table its organization_id and
// said so in as many words:
//
//   "It is NOT defensible for workout_plans and diet_templates: those are
//    programmes a coach writes, and a programme name can carry a client's
//    name, a pricing tier, or a method the studio considers its own."
//
//   "this migration does not change the existing GET routes … Narrowing them
//    is a behaviour change for existing screens and belongs in its own change;
//    this migration lays the column so that change becomes a one-line WHERE
//    clause"
//
// This is that change. It is safe to make now precisely because it is
// currently invisible: all 8 rows in production have organization_id IS NULL,
// so the shared predicate returns the same 8 rows to all six studios that the
// unscoped read did. What it stops is the NEXT row — POST /templates below
// stamps orgIdOf(req), so every template authored from here on would otherwise
// have been listed, with its full meal composition, to every other studio.
router.get('/templates', auth, async (req, res, next) => {
  try {
    const { goal } = req.query;
    const conds = ['is_active = true'];
    const params = [];
    let p = 1;

    const scope = tenantScope(req);
    params.push(scope.orgId);
    conds.push(`(dt.organization_id IS NULL OR dt.organization_id = $${p++})`);
    if (goal) { conds.push(`goal = $${p++}`); params.push(goal); }

    const limit  = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    params.push(limit, offset);
    const { rows } = await pool.query(`
      SELECT dt.*,
        COALESCE((SELECT COUNT(*)
          FROM diet_plan_meals dpm
          JOIN meals m ON m.id = dpm.meal_id
          WHERE dpm.diet_template_id = dt.id
            AND (m.organization_id IS NULL OR m.organization_id = $1)), 0)::int AS meal_count,
        COALESCE((SELECT json_agg(json_build_object(
          'id', dpm.id, 'meal_id', dpm.meal_id, 'name', m.name,
          'meal_type', m.meal_type, 'calories', m.calories,
          'protein_g', m.protein_g, 'carbs_g', m.carbs_g, 'fats_g', m.fats_g,
          'day_of_week', dpm.day_of_week, 'sort_order', dpm.sort_order
        ) ORDER BY dpm.day_of_week, dpm.sort_order)
        FROM diet_plan_meals dpm
        JOIN meals m ON m.id = dpm.meal_id
        WHERE dpm.diet_template_id = dt.id
          AND (m.organization_id IS NULL OR m.organization_id = $1)), '[]'::json) AS meals
      FROM diet_templates dt
      WHERE ${conds.join(' AND ')}
      ORDER BY dt.name
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    res.json(rows);
  } catch (err) {
    if (err.message?.includes('does not exist')) return res.json([]);
    next(err);
  }
});

// POST /api/diet/templates
//
// Validation, the transaction and the meal-visibility check live in
// modules/nutrition/diet.repository.js. This adapter answers 400 for a bad
// input and 201 with the row.
router.post('/templates', auth, requireTrainer, async (req, res, next) => {
  try {
    const template = await createTemplate({
      input: req.body,
      // Stamps the owning studio (migration 106). NULL only for a platform
      // operator authoring a template every studio should see.
      orgId: orgIdOf(req),
      userId: req.user.id,
    });
    res.status(201).json({ message: 'Diet template created', template });
  } catch (err) {
    if (err instanceof DietInputError) return res.status(400).json({ error: err.message });
    next(err);
  }
});

// ─── DIET ASSIGNMENTS ────────────────────────────────────────

// GET /api/diet/assignments?client_id=&status=
// requireTrainer. tenantScope() bounds the studio and says nothing about which
// client inside it, and client_id comes from the request — so on `auth` alone a
// member could name any other client in their studio. No member surface calls
// this: the client portal is /api/me.
router.get('/assignments', auth, requireTrainer, async (req, res, next) => {
  try {
    const { client_id, status } = req.query;
    if (!client_id) return res.status(400).json({ error: 'client_id required' });
    const conds = ['da.client_id = $1'];
    const params = [client_id];
    let p = 2;
    if (status) { conds.push(`da.status = $${p++}`); params.push(status); }
    const scope = tenantScope(req);
    conds.push(`da.organization_id = $${p++}`); params.push(scope.orgId);

    const { rows } = await pool.query(`
      SELECT da.*, dt.name AS template_name, dt.goal AS template_goal,
             dt.daily_calories, dt.daily_protein_g, dt.daily_carbs_g, dt.daily_fats_g
        FROM diet_assignments da
        JOIN diet_templates dt ON dt.id = da.diet_template_id
       WHERE ${conds.join(' AND ')}
       ORDER BY da.created_at DESC`,
      params
    );
    res.json(rows);
  } catch (err) {
    if (err.message?.includes('does not exist')) return res.json([]);
    next(err);
  }
});

// POST /api/diet/assign
router.post('/assign', auth, requireTrainer, async (req, res, next) => {
  try {
    const d = req.body;
    if (!d.diet_template_id || !d.client_id)
      return res.status(400).json({ error: 'diet_template_id and client_id required' });
    if (!await clientInOrg(req, d.client_id))
      return res.status(404).json({ error: 'Client not found' });

    // clientInOrg gates the client id. Nothing gated the TEMPLATE id, and the
    // two are not the same check: a caller could pass their own client with
    // another studio's diet_template_id, and the assignment row — stamped with
    // the caller's own org — then carried a foreign template. GET /assignments
    // joins diet_templates and is scoped by da.organization_id, so it would
    // read that foreign template's name, goal and macro targets straight back
    // out. Scoping the list endpoint above does not close this on its own;
    // it only stops the id being easy to discover.
    //
    // Folded into the INSERT as a WHERE EXISTS rather than run as a second
    // statement, because routes/diet.js carries a SQL-literal budget the
    // layering ratchet only ever lets shrink. Zero rows back means the
    // template is not visible to this caller — same shared shape as the reads:
    // product-seeded (no org) or this studio's own.
    const templateGuard = 'AND (dt.organization_id IS NULL OR dt.organization_id = $9)';

    // `ins` inserts or re-activates this template for this client. `closed`
    // then ends the client's OTHER active plans — but only when `ins` actually
    // produced a row. That ordering is the point: a foreign template must 404
    // without silently ending the plan the client is already on.
    //
    // The conflict target is the partial unique index from migration 238:
    // one active row per (template, client), any number of history rows.
    const { rows } = await pool.query(`
      WITH ins AS (
        INSERT INTO diet_assignments (id, diet_template_id, client_id, trainer_id,
          start_date, end_date, status, notes, organization_id)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9
         WHERE EXISTS (SELECT 1 FROM diet_templates dt WHERE dt.id = $2 ${templateGuard})
        ON CONFLICT (diet_template_id, client_id) WHERE status = 'active'
        DO UPDATE SET status = 'active', start_date = EXCLUDED.start_date,
          end_date = EXCLUDED.end_date, notes = EXCLUDED.notes,
          organization_id = COALESCE(diet_assignments.organization_id, EXCLUDED.organization_id),
          updated_at = NOW()
        RETURNING *
      ), closed AS (
        UPDATE diet_assignments da
           SET status = 'completed',
               end_date = COALESCE(da.end_date, CURRENT_DATE),
               updated_at = NOW()
         WHERE da.client_id = $3 AND da.organization_id = $9 AND da.status = 'active'
           AND da.id <> (SELECT id FROM ins)
           AND EXISTS (SELECT 1 FROM ins)
        RETURNING da.id
      )
      SELECT * FROM ins`,
      [randomUUID(), d.diet_template_id, d.client_id, req.user.trainer_id || null,
       d.start_date || new Date().toISOString().split('T')[0],
       d.end_date || null, 'active', d.notes || null, orgIdOf(req)]
    );
    // 404 rather than 403, matching the client guard above: a caller who may
    // not use a template should not learn whether its id exists.
    if (!rows[0]) return res.status(404).json({ error: 'Diet template not found' });
    res.status(201).json({ message: 'Diet plan assigned', assignment: rows[0] });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/diet/assignments/:id — end, pause or cancel a plan.
//
// The row carries its own organization_id, so the update is scoped by it
// rather than by a client_id from the request. No row → 404, which is also
// what a caller naming another studio's assignment gets.
router.patch('/assignments/:id', auth, requireTrainer, async (req, res, next) => {
  try {
    const assignment = await updateAssignmentStatus({
      id: req.params.id,
      orgId: orgIdOf(req),
      status: req.body?.status,
    });
    if (!assignment) return res.status(404).json({ error: 'Assignment not found' });
    res.json({ message: 'Diet assignment updated', assignment });
  } catch (err) {
    if (err instanceof DietInputError) return res.status(400).json({ error: err.message });
    next(err);
  }
});

// ─── NUTRITION LOGS ──────────────────────────────────────────

// GET /api/diet/tracker — Daily nutrition log for a client
// requireTrainer. tenantScope() bounds the studio and says nothing about which
// client inside it, and client_id comes from the request — so on `auth` alone a
// member could name any other client in their studio. No member surface calls
// this: the client portal is /api/me.
router.get('/tracker', auth, requireTrainer, async (req, res, next) => {
  try {
    const { client_id, date } = req.query;
    if (!client_id) return res.status(400).json({ error: 'client_id required' });

    const parsedDate = cleanDate(date ?? null);
    if (parsedDate === undefined) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    const logDate = parsedDate || new Date().toISOString().split('T')[0];
    const scope = tenantScope(req);
    const orgGuard = ' AND organization_id=$3';

    const { rows } = await pool.query(
      `SELECT * FROM nutrition_logs WHERE client_id=$1 AND log_date=$2${orgGuard}`,
      [client_id, logDate, scope.orgId]
    );

    // Also return the past 7 days for the weekly view
    const { rows: history } = await pool.query(`
      SELECT * FROM nutrition_logs
      WHERE client_id=$1 AND log_date >= $2::date - 6${orgGuard}
      ORDER BY log_date DESC`,
      [client_id, logDate, scope.orgId]
    );

    // No row means no log. A fabricated zero row is indistinguishable from a
    // client who ate nothing, which is the exact lie the intake card exists
    // to stop.
    res.json({ today: rows[0] || null, history });
  } catch (err) {
    if (err.message?.includes('does not exist')) {
      return res.json({ today: null, history: [] });
    }
    next(err);
  }
});

// PUT /api/diet/tracker — Upsert daily nutrition log
// requireTrainer. tenantScope() bounds the studio and says nothing about which
// client inside it, and client_id comes from the request — so on `auth` alone a
// member could name any other client in their studio. No member surface calls
// this: the client portal is /api/me.
router.put('/tracker', auth, requireTrainer, async (req, res, next) => {
  try {
    const d = req.body || {};
    if (!d.client_id)
      return res.status(400).json({ error: 'client_id required' });
    if (!await clientInOrg(req, d.client_id))
      return res.status(404).json({ error: 'Client not found' });

    const parsedDate = cleanDate(d.log_date ?? null);
    if (parsedDate === undefined) {
      return res.status(400).json({ error: 'log_date must be YYYY-MM-DD' });
    }
    const logDate = parsedDate || new Date().toISOString().split('T')[0];

    // Only the fields actually sent are written. This is what makes a
    // water-only tap safe: calories and macros are untouched, not zeroed.
    const { client_id: _clientId, log_date: _logDate, ...input } = d;
    const log = await upsertTracker({
      clientId: d.client_id,
      orgId: orgIdOf(req),
      logDate,
      input,
    });
    res.json({ message: 'Nutrition log updated', log });
  } catch (err) {
    if (err instanceof DietInputError) return res.status(400).json({ error: err.message });
    next(err);
  }
});

// ─── CLIENT FITNESS PROFILE ──────────────────────────────────

// GET /api/diet/fitness-profile/:clientId
router.get('/fitness-profile/:clientId', auth, async (req, res, next) => {
  try {
    // A member may only read their OWN profile. The org filter below bounds
    // the studio and says nothing about which client inside it, so without
    // this a gym client could read any other client's fitness profile by id —
    // /api/diet is a member-reachable mount by design (the meal library their
    // own plan is built from), which is what makes the id in the URL reachable.
    if (req.user?.role === 'member') {
      const own = req.user.pt_client_id || req.user.client_id || null;
      if (!own || own !== req.params.clientId) return res.json(null);
    }
    const scope = tenantScope(req);
    const orgGuard = ' AND organization_id=$2';
    const { rows } = await pool.query(
      `SELECT * FROM client_fitness_profiles WHERE client_id=$1${orgGuard}`,
      [req.params.clientId, scope.orgId]
    );
    if (rows[0]) {
      logger.info({
        event: 'ownership.deprecated_read',
        field: 'fitness_profile',
        owner: 'canonical client modules',
        source: 'client_fitness_profiles',
        client_id: req.params.clientId,
      }, 'Read the legacy fitness profile because this endpoint still serves old rows');
    }
    res.json(rows[0] || null);
  } catch (err) {
    if (err.message?.includes('does not exist')) return res.json(null);
    next(err);
  }
});

// Every column this table holds duplicates a fact another module owns. The
// last writer is retired rather than left to keep a second copy in sync.
const MOVED_FITNESS_PROFILE_FIELDS = {
  goal: { owner: 'Goal', endpoint: 'POST/PATCH /api/progress/goals' },
  goal_other: { owner: 'Goal', endpoint: 'POST/PATCH /api/progress/goals' },
  height_cm: { owner: 'Fitness Testing', endpoint: 'POST/PATCH /api/progress/assessments' },
  body_fat_pct: { owner: 'Fitness Testing', endpoint: 'POST/PATCH /api/progress/assessments' },
  health_conditions: { owner: 'PAR-Q', endpoint: 'POST/PATCH /api/pt-os/parq/forms' },
  injuries: { owner: 'Client Interview', endpoint: 'POST/PATCH /api/pt-os/clients/:id/interviews' },
  emergency_contact: { owner: 'Add Client', endpoint: 'PATCH /api/pt-os/clients/:id' },
  emergency_phone: { owner: 'Add Client', endpoint: 'PATCH /api/pt-os/clients/:id' },
  fitness_level: { owner: 'Client enrolment', endpoint: 'PATCH /api/pt-os/clients/:id' },
  sleep_hours: { owner: 'Lifestyle', endpoint: 'POST/PATCH /api/progress/lifestyle-assessments' },
  stress_level: { owner: 'Lifestyle', endpoint: 'POST/PATCH /api/progress/lifestyle-assessments' },
  diet_preference: { owner: 'Nutrition', endpoint: 'POST/PATCH /api/progress/nutrition-assessments' },
};

// PUT /api/diet/fitness-profile/:clientId
// requireTrainer, not a self-check. The GET beside this one grew a `role ===
// member` branch when a member was found able to READ another client's
// profile; the PUT did not, so a member could still WRITE one — health
// conditions, injuries, emergency contact and phone, over the top of somebody
// else's record. clientInOrg() below bounds the STUDIO and says nothing about
// which client inside it, which is the same gap in the same shape.
//
// Gated rather than self-checked because no member surface calls this: the
// client portal is /api/me, and the member app calls only api.me.* and UPI
// payments. This used to be the trainer's intake form.
//
// It now refuses every request, including an empty one. Running the old
// upsert with a body of nulls would blank a legacy row this endpoint can no
// longer fill — the same data loss the second writer was retired to prevent.
router.put('/fitness-profile/:clientId', auth, requireTrainer, async (req, res, next) => {
  try {
    const clientId = req.params.clientId;
    if (!await clientInOrg(req, clientId))
      return res.status(404).json({ error: 'Client not found' });

    const supplied = movedFields(req.body, MOVED_FITNESS_PROFILE_FIELDS);
    // An empty (or null-only) body still names where everything moved, so an
    // old form's clear-all gets an actionable answer rather than a 200.
    const fields = supplied.length
      ? supplied
      : Object.entries(MOVED_FITNESS_PROFILE_FIELDS).map(([field, rule]) => ({ field, ...rule }));

    logger.warn({
      event: 'ownership.field_moved',
      route: 'PUT /diet/fitness-profile/:clientId',
      fields: fields.map((f) => f.field),
      user_id: req.user?.id ?? null,
      client_id: clientId,
    }, 'A write to a field owned by another module was refused');

    return res.status(422).json({
      error: {
        code: 'FIELD_MOVED',
        message: 'client_fitness_profiles no longer has a writer. Save each field in the module that owns it.',
        fields,
      },
    });
  } catch (err) {
    next(err);
  }
});

// ─── SUPPLEMENTS ─────────────────────────────────────────────

// GET /api/diet/supplements
router.get('/supplements', auth, async (req, res, next) => {
  try {
    // Return a standard list of supplements (could be a DB table in future)
    res.json([
      { id: '1', name: 'Whey Protein', dosage: '30g post-workout', timing: 'Post-workout', benefit: 'Muscle recovery & growth', emoji: '🥛' },
      { id: '2', name: 'Creatine Monohydrate', dosage: '5g daily', timing: 'Pre or post-workout', benefit: 'Strength & power output', emoji: '💪' },
      { id: '3', name: 'Omega-3 Fish Oil', dosage: '1000mg with meals', timing: 'With breakfast & dinner', benefit: 'Joint health & inflammation', emoji: '🐟' },
      { id: '4', name: 'Vitamin D3', dosage: '2000 IU daily', timing: 'With breakfast', benefit: 'Immune & bone health', emoji: '☀️' },
      { id: '5', name: 'BCAAs', dosage: '10g during workout', timing: 'During training', benefit: 'Reduced muscle soreness', emoji: '🧬' },
      { id: '6', name: 'Magnesium', dosage: '400mg before bed', timing: 'Before sleep', benefit: 'Better sleep & recovery', emoji: '🌙' },
    ]);
  } catch (err) {
    next(err);
  }
});

// ─── SAVE A GENERATED PLAN ───────────────────────────────────

// POST /api/diet/plans/from-ai  { client_id, plan } or { client_id, generation_id }
//
// The AI diet generator's output could only be previewed; a trainer who liked
// it retyped it meal by meal. This saves the reviewed plan as the studio's own
// template, its meals and an active assignment to the client, in one
// transaction. The SQL lives in modules/nutrition/ai-diet.service.js — this
// adapter parses, guards and answers.
//
// A generation_id saves what the engine proposed, with the numbers it was
// judged against. The stored plan is re-checked against the client's LIVE
// record: an allergy recorded after generation still refuses the save, while
// a re-weighed client only warns that the targets are stale.
router.post('/plans/from-ai', auth, requireTrainer, async (req, res, next) => {
  try {
    const { client_id: clientId, generation_id: generationId, plan } = req.body || {};
    if (!clientId) return res.status(400).json({ error: 'client_id required' });
    if (!generationId && !plan) return res.status(400).json({ error: 'plan or generation_id required' });
    // Same 404 as /assign: a caller who may not use a client should not learn
    // whether its id exists.
    if (!await clientInOrg(req, clientId)) return res.status(404).json({ error: 'Client not found' });
    const orgId = orgIdOf(req);

    if (generationId) {
      const generation = await readDietGeneration(String(generationId), orgId);
      // Foreign studio and unknown id answer identically, and a generation for
      // a different client is not this client's to save.
      if (!generation || generation.client_id !== clientId) {
        return res.status(404).json({ error: 'Generation not found' });
      }

      const sources = await loadClientSources(clientId, orgId, {
        generator: true, assessment: true, clinical: false,
      });
      if (!sources) return res.status(404).json({ error: 'Client not found' });

      const liveFacts = resolveDietPlanningFacts(sources, {});
      const restrictions = {
        allergies: sources.nutrition?.food_allergies,
        foodsToAvoid: sources.nutrition?.foods_to_avoid,
        dietaryPattern: liveFacts.dietary_pattern,
      };

      // The frozen calculation is the save basis — targets do not move because
      // the client was weighed again — but the live record decides whether this
      // food may be assigned at all. Validation runs on the stored plan (it
      // keeps `time` and `total_calories`); normalisePlan is the write model.
      const normalised = normalisePlan(generation.proposed_plan);
      const hasFoodIds = normalised.meals.some((meal) => meal.foods.some((f) => f.food_id));
      const foodsById = hasFoodIds ? (await loadFoodReference(orgId)).byId : null;
      const check = validatePlan(generation.proposed_plan, {
        targets: generation.calculation,
        schedule: generation.schedule,
        restrictions,
        foodsById,
      });
      if (check.blockers.length) {
        return res.status(422).json({
          error: 'This plan no longer passes validation against the client\'s current record',
          code: 'VALIDATION_FAILED',
          blockers: check.blockers,
        });
      }

      const saved = await saveAiDietPlan({
        plan: generation.proposed_plan,
        calculation: generation.calculation,
        clientId, orgId, userId: req.user.id, trainerId: req.user.trainer_id,
      });

      // The diet is already assigned; a failed stamp must not report the save
      // as failed, only the proposal as unlinked.
      await markDietGenerationAccepted(
        String(generationId), saved.template_id, saved.assignment?.id ?? null, orgId,
      ).catch((err) => logger.warn(
        { err: err.message, generation_id: generationId }, 'diet_generation_link_missed',
      ));

      return res.status(201).json({
        message: 'Diet plan saved and assigned',
        ...saved,
        generation_id: String(generationId),
        targets_stale: targetsStale(generation.calculation, {
          weight_kg: sources.latestAssessment?.weight,
          height_cm: sources.latestAssessment?.height_cm ?? sources.client?.height,
          // The engine stored the canonical goal; compare like with like so a
          // legacy `weight_loss` is not reported as a change from `fat_loss`.
          goal: classifyGoal(sources.goals?.[0]?.goal_type),
        }),
      });
    }

    const saved = await saveAiDietPlan({
      plan,
      clientId,
      orgId,
      userId: req.user.id,
      trainerId: req.user.trainer_id,
    });
    res.status(201).json({ message: 'Diet plan saved and assigned', ...saved });
  } catch (err) {
    if (err instanceof DietPlanError) return res.status(400).json({ error: err.message });
    next(err);
  }
});

module.exports = router;
