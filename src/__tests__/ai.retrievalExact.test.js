'use strict';
// The knowledge-base search must not be approximated away.
//
// Production evidence: the K11 weekly-schedule chunk ranks 6th by exact
// similarity, but the IVFFlat index with the default probes = 1 returned a
// different five — the model got intensity ranges and exercise prose but never
// the day-by-day week, and invented a six-day resistance split. Ordering by
// the similarity expression keeps the scan exact until the corpus is large
// enough to justify a retuned index.

jest.mock('../db/pool', () => ({ query: jest.fn() }));
jest.mock('../lib/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../lib/ai/embeddings', () => ({
  embedText: jest.fn().mockResolvedValue(new Array(384).fill(0.1)),
  embedBatch: jest.fn().mockResolvedValue([new Array(384).fill(0.1)]),
  toVectorLiteral: jest.fn((v) => `[${v.join(',')}]`),
  EMBEDDING_MODEL: 'test-model',
}));

const pool = require('../db/pool');
const { retrieveContext } = require('../lib/ai/knowledgeBase');

beforeEach(() => {
  pool.query.mockReset();
  pool.query.mockResolvedValue({ rows: [] });
});

test('similarity search sorts the exact similarity, not the indexed distance', async () => {
  await retrieveContext({ organizationId: 'org-1', query: 'weekly schedule' });

  const search = pool.query.mock.calls.find(([sql]) => String(sql).includes('<=>'));
  expect(search).toBeDefined();
  const sql = String(search[0]);
  expect(sql).toMatch(/ORDER BY 1 - \(c\.embedding <=> \$1::vector\) DESC/);
  expect(sql).not.toMatch(/ORDER BY c\.embedding <=> \$1::vector ASC/);
});

const LEX_ROW = {
  content: 'MONDAY - LEGS (LOWER BODY), 6-8RM',
  chunk_index: 3,
  title: 'K11 Advanced Level - 6 Days per Week',
  category: 'guide',
  document_id: 'doc-advanced',
  similarity: 0.42,
};

test('chat falls back to two-word lexical matches when semantic retrieval is empty', async () => {
  pool.query.mockImplementation(async (sql) => {
    const s = String(sql);
    if (s.includes('ORDER BY 1 - (c.embedding')) return { rows: [] }; // semantic miss
    if (s.includes('embedding_model <> $2')) return { rows: [{ n: 0 }] }; // stale probe
    if (s.includes('unnest(')) return { rows: [LEX_ROW] };
    return { rows: [] }; // retrieval ledger
  });

  const chunks = await retrieveContext({
    organizationId: 'org-1',
    query: 'legs ka plan kaisa banau advanced client ke liye?',
    route: 'chat',
  });

  expect(chunks).toEqual([LEX_ROW]);
  const lex = pool.query.mock.calls.find(([sql]) => String(sql).includes('unnest('));
  expect(lex).toBeTruthy();
  expect(lex[1][4]).toEqual(expect.arrayContaining(['legs', 'plan', 'advanced', 'client']));
  // One shared word is not evidence — off-topic chat must stay empty.
  expect(String(lex[0])).toMatch(/x\.matched >= 2/);
});

test('the lexical fallback is chat-only', async () => {
  pool.query.mockResolvedValue({ rows: [] });

  await retrieveContext({
    organizationId: 'org-1',
    query: 'legs ka plan kaisa banau advanced client ke liye?',
    route: 'workout',
  });

  expect(pool.query.mock.calls.some(([sql]) => String(sql).includes('unnest('))).toBe(false);
});
