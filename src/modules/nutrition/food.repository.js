'use strict';
// The food reference catalog: the reads and the write the diet adapter needs.
// Keeping the SQL here is what lets routes/diet.js stay an adapter.

const { randomUUID } = require('crypto');
const pool = require('../../db/pool');
const { normaliseFoodName } = require('./food-reference');

async function listFoods(orgId, { search, limit }) {
  const params = [orgId];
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
  return rows;
}

async function createFood({
  orgId, userId, name, category, servingUnit, servingGrams, calories, macros,
}) {
  const { rows } = await pool.query(
    `INSERT INTO foods (id, organization_id, name, normalized_name, category,
       serving_unit, serving_grams, calories, protein_g, carbs_g, fats_g, fiber_g,
       source, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'studio',$13)
     RETURNING id, organization_id, name, category, source, serving_unit,
       serving_grams::float AS serving_grams, calories::float AS calories,
       protein_g::float AS protein_g, carbs_g::float AS carbs_g,
       fats_g::float AS fats_g, fiber_g::float AS fiber_g`,
    [randomUUID(), orgId, name, normaliseFoodName(name), category,
      servingUnit, servingGrams, calories, macros.protein_g, macros.carbs_g,
      macros.fats_g, macros.fiber_g, userId],
  );
  return rows[0];
}

/** The foods a meal may name: global or this studio's own, active only. */
async function loadFoodsForMeal(orgId, ids) {
  const { rows } = await pool.query(
    `SELECT id, name, serving_unit,
            serving_grams::float AS serving_grams, calories::float AS calories,
            protein_g::float AS protein_g, carbs_g::float AS carbs_g,
            fats_g::float AS fats_g, fiber_g::float AS fiber_g
       FROM foods
      WHERE id = ANY($1::text[]) AND is_active = TRUE
        AND (organization_id IS NULL OR organization_id = $2)`,
    [ids, orgId],
  );
  return rows;
}

module.exports = { listFoods, createFood, loadFoodsForMeal };
