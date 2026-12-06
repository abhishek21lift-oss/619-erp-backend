'use strict';
// The arithmetic behind a food line. If this drifts, every meal built from
// the library carries a macro number that does not match its own ingredient.

const { scaleFoodLine } = require('../modules/nutrition/food-line');

const PANEER = {
  name: 'Paneer (raw)', serving_unit: 'g', serving_grams: 100,
  calories: 265, protein_g: 18, carbs_g: 4, fats_g: 20, fiber_g: 0,
};
const ROTI = {
  name: 'Roti', serving_unit: 'piece', serving_grams: 40,
  calories: 120, protein_g: 3.5, carbs_g: 24, fats_g: 1.2, fiber_g: 3,
};

describe('a measured food scales by grams against its reference quantity', () => {
  it('turns 150 g paneer into 1.5 servings', () => {
    expect(scaleFoodLine(PANEER, 150)).toEqual({
      quantity: 150, unit: 'g', grams: 150,
      calories: 397.5, protein_g: 27, carbs_g: 6, fats_g: 30, fiber_g: 0,
    });
  });

  it('keeps the reference numbers at exactly one serving', () => {
    expect(scaleFoodLine(PANEER, 100)).toMatchObject({ calories: 265, protein_g: 18 });
  });
});

describe('a countable food scales by piece', () => {
  it('turns 2 roti into two servings and 80 g', () => {
    expect(scaleFoodLine(ROTI, 2)).toMatchObject({
      quantity: 2, unit: 'piece', grams: 80,
      calories: 240, protein_g: 7, carbs_g: 48, fats_g: 2.4, fiber_g: 6,
    });
  });
});

describe('a line that cannot be computed is refused, not guessed', () => {
  it.each([0, -1, NaN, 'two'])('rejects quantity %p', (qty) => {
    expect(scaleFoodLine(PANEER, qty)).toBeNull();
  });

  it('rejects a food whose reference serving is missing', () => {
    expect(scaleFoodLine({ ...PANEER, serving_grams: 0 }, 100)).toBeNull();
    expect(scaleFoodLine({ ...PANEER, serving_unit: '' }, 100)).toBeNull();
  });

  it('leaves an unmeasured macro null', () => {
    expect(scaleFoodLine({ ...PANEER, protein_g: null }, 100).protein_g).toBeNull();
  });
});
