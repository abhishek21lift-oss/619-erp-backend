'use strict';
// Facet counts for the exercise filter rail. `base` is the shared FROM/WHERE
// clause the adapter builds from the caller's visibility.

const pool = require('../../db/pool');

function familyFacets(base, params) {
  return pool.query(
    `SELECT e.family AS slug, e.family AS name, COUNT(*)::int AS count ${base}
       AND e.family IS NOT NULL GROUP BY e.family ORDER BY 3 DESC`, params);
}

function trainingTypeFacets(base, params) {
  return pool.query(
    `SELECT e.training_type AS slug, e.training_type AS name, COUNT(*)::int AS count ${base}
       AND e.training_type IS NOT NULL GROUP BY e.training_type ORDER BY 2`, params);
}

module.exports = { familyFacets, trainingTypeFacets };
