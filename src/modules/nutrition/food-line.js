'use strict';
// Turn a reference food + a quantity into one diet_meal_foods row.
//
// The quantity is in the food's own serving unit. For g/ml the macros are
// quoted per `serving_grams` (100 in the imported catalog), so 150 g is 1.5
// servings; every other unit is countable, so 2 roti is 2 servings. Scaling
// here rather than trusting the client means the saved line always agrees
// with the reference row it names.

const round1 = (n) => Math.round(n * 10) / 10;

/** The units the UI offers and the server accepts for a new food. */
const SERVING_UNITS = Object.freeze([
  'g', 'ml', 'piece', 'katori', 'slice', 'scoop', 'tbsp', 'tsp', 'medium', 'plate',
]);

const MEASURED_UNITS = new Set(['g', 'ml']);

/**
 * `food` is a foods row; `quantity` is a positive number in `food.serving_unit`.
 * Returns null when either cannot produce a line, so the caller can 400 rather
 * than write a row with a guessed number.
 */
function scaleFoodLine(food, quantity) {
  const qty = Number(quantity);
  if (!Number.isFinite(qty) || qty <= 0) return null;

  const unit = String(food?.serving_unit ?? '').trim().toLowerCase();
  const gramsPer = Number(food?.serving_grams);
  const calories = Number(food?.calories);
  if (!unit || !(gramsPer > 0) || !Number.isFinite(calories) || calories < 0) return null;

  const measured = MEASURED_UNITS.has(unit);
  const scale = measured ? qty / gramsPer : qty;
  const grams = measured ? qty : qty * gramsPer;
  const scaled = (v) => (v == null || v === '' ? null : round1(Number(v) * scale));

  return {
    quantity: qty,
    unit: food.serving_unit,
    grams: round1(grams),
    calories: round1(calories * scale),
    protein_g: scaled(food.protein_g),
    carbs_g: scaled(food.carbs_g),
    fats_g: scaled(food.fats_g),
    fiber_g: scaled(food.fiber_g),
  };
}

module.exports = { scaleFoodLine, SERVING_UNITS };
