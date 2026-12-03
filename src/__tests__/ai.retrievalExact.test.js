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
