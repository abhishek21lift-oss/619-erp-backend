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

// Review state, named for the rail and ordered by how much attention it needs:
// a reviewer opens the queue, not the verified pile.
function verificationStatusFacets(base, params) {
  return pool.query(
    `SELECT e.verification_status AS slug,
            CASE e.verification_status
              WHEN 'needs_review'     THEN 'Needs review'
              WHEN 'duplicate_review' THEN 'Duplicate review'
              WHEN 'verified'         THEN 'Verified'
              ELSE e.verification_status
            END AS name,
            COUNT(*)::int AS count ${base}
       AND e.verification_status IS NOT NULL
     GROUP BY e.verification_status
     ORDER BY CASE e.verification_status
                WHEN 'needs_review' THEN 1
                WHEN 'duplicate_review' THEN 2
                ELSE 3
              END`, params);
}

// The nine editorial body groups (migration 299). COALESCE keeps rows a studio
// creates without a group visible under their anatomical group instead of
// disappearing from the filter.
function bodyGroupFacets(base, params) {
  return pool.query(
    `SELECT COALESCE(e.body_group, e.muscle_group) AS slug,
            COALESCE(e.body_group, e.muscle_group) AS name,
            COUNT(*)::int AS count ${base}
       AND COALESCE(e.body_group, e.muscle_group) IS NOT NULL
     GROUP BY 1, 2 ORDER BY 3 DESC`, params);
}

module.exports = {
  familyFacets, trainingTypeFacets, verificationStatusFacets, bodyGroupFacets,
};
