'use strict';
// 302 — one chunk row per (document, index).
//
// The ingest path replaces chunks inside a transaction and serialises on an
// advisory lock, but the database is the backstop: without this constraint a
// raced or partially rolled-back write could still leave the same passage in
// the index twice, where it would occupy two of the top-K slots.

const fs = require('fs');
const path = require('path');

const sql = fs.readFileSync(
  path.join(__dirname, '..', 'db', 'migrations', '302_ai_document_chunks_unique.sql'),
  'utf8',
).replace(/--[^\n]*/g, ' ');

describe('chunk uniqueness (302)', () => {
  it('deduplicates before creating the unique index', () => {
    const del = sql.indexOf('DELETE FROM ai_document_chunks');
    const unique = sql.indexOf('CREATE UNIQUE INDEX');
    expect(del).toBeGreaterThan(-1);
    expect(unique).toBeGreaterThan(del);
  });

  it('constrains the pair retrieval treats as one chunk', () => {
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX IF NOT EXISTS[\s\S]*ai_document_chunks\s*\(\s*document_id\s*,\s*chunk_index\s*\)/i,
    );
  });

  it('is idempotent', () => {
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS/i);
  });
});
