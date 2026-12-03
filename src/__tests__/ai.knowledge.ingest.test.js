'use strict';
// ingestDocument swaps a document's chunks atomically.
//
// The failure this prevents: the old code DELETEd every chunk and then inserted
// replacements one at a time on the pooled connection. A reindex that failed
// halfway left the document with no usable index, and two reindex requests
// racing each other could insert the same (document_id, chunk_index) twice.
// Neither is a tenant leak; both turn "reindex" into an outage.
//
// The replacement is therefore one transaction: advisory lock on the document,
// DELETE, INSERTs, status update, COMMIT. A failed reindex rolls back to the
// chunks it had before, and the document stays `ready` if they exist.

jest.mock('../db/pool', () => ({ query: jest.fn(), connect: jest.fn() }));
jest.mock('../lib/fileStorage', () => ({
  getFileBuffer: jest.fn(),
  deleteFile: jest.fn(),
}));
jest.mock('../lib/ai/textExtract', () => ({ extractText: jest.fn() }));
jest.mock('../lib/ai/chunk', () => ({ chunkText: jest.fn() }));
jest.mock('../lib/ai/embeddings', () => ({
  embedBatch: jest.fn(),
  embedText: jest.fn(),
  toVectorLiteral: jest.fn((v) => `[${v.join(',')}]`),
  EMBEDDING_DIM: 384,
  EMBEDDING_MODEL: 'Xenova/all-MiniLM-L6-v2',
}));

const pool = require('../db/pool');
const { getFileBuffer } = require('../lib/fileStorage');
const { extractText } = require('../lib/ai/textExtract');
const { chunkText } = require('../lib/ai/chunk');
const { embedBatch } = require('../lib/ai/embeddings');
const { ingestDocument } = require('../lib/ai/knowledgeBase');

const DOC = {
  id: 'doc-1',
  organization_id: 'org-1',
  title: 'K11 - Body Part 2: Legs',
  file_key: 'knowledge/doc-1.pdf',
  mime_type: 'application/pdf',
  chunk_count: 2,
};

const LONG_A = 'first chunk with enough English letters to pass the embedding filter';
const LONG_B = 'second chunk with enough English letters to pass the filter as well';

const sqlsOf = (fn) => fn.mock.calls.map(([sql]) => String(sql).trim());

function mockClient(overrides = {}) {
  return {
    query: jest.fn().mockResolvedValue({ rows: [] }),
    release: jest.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  pool.query.mockReset().mockResolvedValue({ rows: [DOC] });
  pool.connect.mockReset();
  getFileBuffer.mockResolvedValue(Buffer.from('document bytes'));
  extractText.mockResolvedValue('A cancellation policy with enough text to chunk. '.repeat(10));
  chunkText.mockReturnValue([LONG_A, LONG_B]);
  embedBatch.mockResolvedValue([
    new Array(384).fill(0.1),
    new Array(384).fill(0.2),
  ]);
});

describe('atomic chunk replacement', () => {
  test('all chunk writes happen in one transaction, after the document lock', async () => {
    const client = mockClient();
    pool.connect.mockResolvedValue(client);

    await ingestDocument('doc-1');

    const sqls = sqlsOf(client.query);
    expect(sqls[0]).toBe('BEGIN');
    expect(sqls[1]).toMatch(/pg_advisory_xact_lock/);
    expect(sqls).toContainEqual(expect.stringMatching(/DELETE FROM ai_document_chunks/));
    expect(sqls.filter((s) => /INSERT INTO ai_document_chunks/.test(s))).toHaveLength(2);
    expect(sqls[sqls.length - 1]).toBe('COMMIT');
    expect(client.release).toHaveBeenCalled();

    // The ready flip is inside the same transaction, so a crash cannot leave
    // the document ready against half-written chunks.
    const readyIndex = sqls.findIndex((s) => /UPDATE ai_documents SET status = 'ready'/.test(s));
    expect(readyIndex).toBeGreaterThan(-1);
    expect(readyIndex).toBeLessThan(sqls.length - 1);

    // No chunk writes leaked onto the pool's own connection.
    expect(pool.query.mock.calls.some(([sql]) => /INSERT INTO ai_document_chunks/.test(sql))).toBe(false);
  });

  test('a write failure rolls back and keeps the previous index usable', async () => {
    const client = mockClient();
    let inserts = 0;
    client.query.mockImplementation(async (sql) => {
      if (/INSERT INTO ai_document_chunks/.test(sql) && ++inserts === 2) {
        throw new Error('disk full');
      }
      return { rows: [] };
    });
    pool.connect.mockResolvedValue(client);

    // The document select, then the post-failure probe finds the old chunks —
    // as many as chunk_count records, i.e. a complete previous index.
    pool.query
      .mockResolvedValueOnce({ rows: [DOC] })
      .mockResolvedValueOnce({ rows: [{ expected: DOC.chunk_count, actual: DOC.chunk_count }] })
      .mockResolvedValueOnce({ rows: [] });

    await ingestDocument('doc-1');

    const sqls = sqlsOf(client.query);
    expect(sqls).toContain('ROLLBACK');
    expect(sqls).not.toContain('COMMIT');
    expect(client.release).toHaveBeenCalled();

    const update = pool.query.mock.calls.find(([sql]) => /UPDATE ai_documents SET status = \$2/.test(sql));
    expect(update).toBeTruthy();
    expect(update[1][1]).toBe('ready');
    expect(update[1][2]).toContain('disk full');
  });

  test('a first ingest that fails has nothing to fall back to, so it is failed', async () => {
    getFileBuffer.mockRejectedValue(new Error('storage unavailable'));
    pool.query
      .mockResolvedValueOnce({ rows: [DOC] })
      .mockResolvedValueOnce({ rows: [{ expected: 0, actual: 0 }] }) // probe: no previous chunks
      .mockResolvedValueOnce({ rows: [] });        // status update

    await ingestDocument('doc-1');

    const update = pool.query.mock.calls.find(([sql]) => /UPDATE ai_documents SET status = \$2/.test(sql));
    expect(update[1][1]).toBe('failed');
    expect(pool.connect).not.toHaveBeenCalled();
  });

  test('a failed reindex does not promote a half-written legacy index to ready', async () => {
    // The old non-transactional path could leave fewer chunks than
    // chunk_count records. Those rows must not be served as a complete index
    // just because a later reindex also failed.
    getFileBuffer.mockRejectedValue(new Error('storage unavailable'));
    pool.query
      .mockResolvedValueOnce({ rows: [DOC] })      // chunk_count = 2
      .mockResolvedValueOnce({ rows: [{ expected: 2, actual: 1 }] }) // but only one chunk survived
      .mockResolvedValueOnce({ rows: [] });

    await ingestDocument('doc-1');

    const update = pool.query.mock.calls.find(([sql]) => /UPDATE ai_documents SET status = \$2/.test(sql));
    expect(update[1][1]).toBe('failed');
  });

  test('embeds the title with each chunk and drops unreadable ones', async () => {
    // The bilingual K11 decks extract their Hindi column as KrutiDev
    // mojibake; those chunks outranked real content for short queries.
    const garbage = 'में सहाय्य वास्र्स लॅर्रा ड्र लस फ़फ़मर का ग्रेर् र ट्र ो कॅन्र्र';
    chunkText.mockReturnValue([LONG_A, garbage, LONG_B]);
    const client = mockClient();
    pool.connect.mockResolvedValue(client);

    await ingestDocument('doc-1');

    expect(embedBatch).toHaveBeenCalledWith([
      `${DOC.title}\n${LONG_A}`,
      `${DOC.title}\n${LONG_B}`,
    ]);

    const inserts = client.query.mock.calls.filter(([sql]) => /INSERT INTO ai_document_chunks/.test(sql));
    expect(inserts).toHaveLength(2);
    expect(inserts.map(([, params]) => params[2])).toEqual([0, 1]); // indices stay contiguous
    expect(inserts.map(([, params]) => params[3])).toEqual([LONG_A, LONG_B]); // stored content stays body-only

    const ready = client.query.mock.calls.find(([sql]) => /UPDATE ai_documents SET status = 'ready'/.test(sql));
    expect(ready[1][1]).toBe(2);
  });

  test('a document with no usable English text fails instead of indexing noise', async () => {
    chunkText.mockReturnValue(['में सहाय्य वास्र्स लॅर्रा', 'ड्र लस फ़फ़मर का ग्रेर् र']);
    pool.query
      .mockResolvedValueOnce({ rows: [DOC] })
      .mockResolvedValueOnce({ rows: [{ expected: 0, actual: 0 }] })
      .mockResolvedValueOnce({ rows: [] });

    await ingestDocument('doc-1');

    expect(embedBatch).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
    const update = pool.query.mock.calls.find(([sql]) => /UPDATE ai_documents SET status = \$2/.test(sql));
    expect(update[1][1]).toBe('failed');
    expect(update[1][2]).toContain('No usable English text');
  });
});
