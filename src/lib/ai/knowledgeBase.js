'use strict';
// AI knowledge-base service: document ingestion (extract → chunk → embed →
// store) and retrieval (embed query → pgvector similarity search).
//
// Tenant isolation: every read and write here is scoped by organization_id —
// except for documents explicitly marked is_global, which are the platform's
// own knowledge base documents and are available to every organization.
// Retrieval filters at the DOCUMENT level (see retrieveContext), so a chunk is
// only ever reachable through a parent document whose tenancy the caller is
// authorized for.

const pool = require('../../db/pool');
const logger = require('../logger');
const { getFileBuffer, deleteFile } = require('../fileStorage');
const { extractText } = require('./textExtract');
const { chunkText } = require('./chunk');
const { embedBatch, embedText, toVectorLiteral, EMBEDDING_MODEL } = require('./embeddings');

/**
 * Retrieval could not run. NOT the same as "nothing matched".
 *
 * ── Why this is an error and not an empty array ───────────────────────────
 *
 * retrieveContext() used to catch an embed failure, log it, and return [] —
 * the same value it returns when the studio genuinely has no matching
 * document. Its own docstring told callers that [] means "no matching
 * documentation was found ... not let it guess", so during an embedding
 * outage every caller told the model precisely the wrong thing: that the
 * knowledge base had been consulted and held nothing. The model then answered
 * from general knowledge with no indication it was ungrounded.
 *
 * The two outcomes have opposite correct responses — "your studio has not
 * uploaded anything about this" versus "I could not reach your documents just
 * now" — so they cannot share a return value.
 */
class RagStaleIndexError extends Error {
  constructor(model, staleCount) {
    super(
      `Knowledge index was built by a different embedding model — ${staleCount} chunk(s) need reindexing before they can be searched with "${model}".`
    );
    this.name = 'RagStaleIndexError';
    this.code = 'RAG_STALE_INDEX';
    this.currentModel = model;
    this.staleChunks = staleCount;
  }
}

class RagUnavailableError extends Error {
  constructor(cause) {
    super(`Knowledge retrieval is unavailable: ${cause}`);
    this.name = 'RagUnavailableError';
    this.code = 'RAG_UNAVAILABLE';
  }
}

const DEFAULT_TOP_K = parseInt(process.env.AI_RAG_TOP_K, 10) || 5;
const DEFAULT_SIMILARITY_THRESHOLD = parseFloat(process.env.AI_RAG_SIMILARITY_THRESHOLD) || 0.55;

// A chunk needs roughly this much Latin text to be embeddable as English.
// The bilingual K11 PDFs extract their Hindi column as KrutiDev mojibake, and
// those chunks scored high enough on short queries to outrank the real content.
const MIN_LATIN_LETTERS = 50;

/**
 * Runs the full ingestion pipeline for a document already inserted (with
 * status='processing') and its file already saved to storage. Intended to be
 * called fire-and-forget right after the upload response is sent — a
 * multi-page PDF can take well over Render's ~30s request timeout to embed
 * chunk-by-chunk on CPU, so this must never sit in the request/response path.
 */
async function ingestDocument(documentId) {
  const { rows } = await pool.query('SELECT * FROM ai_documents WHERE id = $1', [documentId]);
  const doc = rows[0];
  if (!doc) {
    logger.warn({ documentId }, 'ai_knowledge_ingest_missing_document');
    return;
  }

  try {
    const buffer = await getFileBuffer(doc.file_key);
    const text = await extractText(buffer, doc.mime_type);
    if (!text || text.length < 20) {
      // The parser ran fine but the file carries no text layer — almost
      // always a scanned/photographed document, where every page is an
      // image. Say that explicitly and give the fix, rather than a bare
      // "no text found" that reads like a bug in the app.
      throw new Error(
        doc.mime_type === 'application/pdf'
          ? 'This PDF has no selectable text — it looks like a scan or photos of pages. Re-export it as a text PDF (or run OCR on it) and upload again.'
          : 'No extractable text found in this document.'
      );
    }

    const chunks = chunkText(text);
    if (!chunks.length) {
      throw new Error('Document text could not be split into chunks.');
    }

    // Index only chunks with enough Latin text to embed meaningfully (see
    // MIN_LATIN_LETTERS). If none survive, the document as a whole is
    // unindexable — say why instead of storing noise.
    const usable = chunks.filter((c) => (c.match(/[A-Za-z]/g) || []).length >= MIN_LATIN_LETTERS);
    if (!usable.length) {
      throw new Error(
        'No usable English text found in this document — it looks non-English, or its text layer is unreadable. Upload an English version or run OCR and upload again.'
      );
    }

    // Embed the title with every chunk: a deck's body says "quadriceps", not
    // "legs", so without the title a query for "legs" cannot match
    // "K11 - Body Part 2: Legs". Stored content stays body-only; retrieval
    // already shows the model the title alongside it.
    const vectors = await embedBatch(usable.map((c) => (doc.title ? `${doc.title}\n${c}` : c)));

    // Replace the chunks in ONE transaction. The previous delete-then-insert on
    // the pool left a reindex with no index if it failed midway, and two
    // requests could interleave into duplicate (document_id, chunk_index)
    // rows. The transaction-scoped advisory lock serialises concurrent ingests
    // of the same document; migration 302 adds the unique index backstop.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))', [documentId]);
      await client.query('DELETE FROM ai_document_chunks WHERE document_id = $1', [documentId]);
      for (let i = 0; i < usable.length; i++) {
        await client.query(
          `INSERT INTO ai_document_chunks (document_id, organization_id, chunk_index, content, embedding, token_count, embedding_model)
           VALUES ($1, $2, $3, $4, $5::vector, $6, $7)`,
          [documentId, doc.organization_id, i, usable[i], toVectorLiteral(vectors[i]), Math.ceil(usable[i].length / 4), EMBEDDING_MODEL]
        );
      }
      await client.query(
        `UPDATE ai_documents SET status = 'ready', chunk_count = $2, error_message = NULL, updated_at = NOW() WHERE id = $1`,
        [documentId, usable.length]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    logger.info({ documentId, chunks: usable.length }, 'ai_knowledge_ingest_complete');
  } catch (err) {
    logger.error({ documentId, err: err.message }, 'ai_knowledge_ingest_failed');
    // The transaction rolled back, so a previously indexed document still has
    // its old chunks. Marking it 'failed' would take a good index out of
    // service because a reindex failed. "Complete" is checked against the
    // count recorded by the last successful ingest: a legacy half-written
    // index (fewer rows than chunk_count) must not be promoted to ready.
    // Read both counts in one snapshot — `doc.chunk_count` was read before
    // the lock, so a concurrent successful reindex may have moved it on.
    const { rows: state } = await pool.query(
      `SELECT d.chunk_count AS expected,
              (SELECT COUNT(*)::int FROM ai_document_chunks c WHERE c.document_id = d.id) AS actual
         FROM ai_documents d WHERE d.id = $1`, [documentId]
    ).catch(() => ({ rows: [] }));
    const current = state[0];
    const status = current && current.actual > 0 && current.actual === current.expected
      ? 'ready'
      : 'failed';
    await pool.query(
      `UPDATE ai_documents SET status = $2, error_message = $3, updated_at = NOW() WHERE id = $1`,
      [documentId, status, err.message.slice(0, 500)]
    ).catch(() => {});
  }
}

/**
 * Deletes a document: its row (chunks cascade via FK) first, then its stored
 * R2/disk file. Caller must have already verified organizationId ownership.
 *
 * The DB row is deleted BEFORE the file, and the file delete is
 * fire-and-forget rather than awaited — an R2 network hiccup deleting the
 * underlying object must never make "delete this document" hang or fail from
 * the user's side. An orphaned R2 object costs a little storage; a delete
 * button that never responds is a much worse outcome, and was exactly the
 * symptom reported (this mirrors the same R2-request-timeout fix applied to
 * fileStorage.js's S3Client — this fire-and-forget is what actually keeps the
 * user-facing delete fast regardless of how long R2 takes to answer).
 */
async function deleteDocument(documentId) {
  const { rows } = await pool.query('SELECT file_key FROM ai_documents WHERE id = $1', [documentId]);
  await pool.query('DELETE FROM ai_documents WHERE id = $1', [documentId]);
  if (rows[0]) {
    deleteFile(rows[0].file_key).catch((err) =>
      logger.warn({ documentId, err: err.message }, 'ai_knowledge_delete_file_failed')
    );
  }
}

/**
 * Embeds `query` and returns the top-K most similar chunks the caller is
 * authorized to see, above the similarity threshold. An empty array means
 * the studio genuinely has nothing matching — and ONLY that.
 *
 * Tenant filter (enforced here, at the retrieval layer, and document-level):
 *   (d.is_global = TRUE OR d.organization_id = $2)
 * A chunk is reachable only through its parent document (JOIN on
 * document_id), and the document's own tenancy is the single source of
 * truth — the denormalized organization_id on the chunk row is never used as
 * an authorization check. `is_global` documents are only ever produced by
 * super-admin uploads (routes/aiKnowledge.js), never by inference.
 *
 * Fail-closed: a missing organizationId (e.g. a platform super admin with no
 * tenant context) returns [] immediately — global knowledge is NOT served as
 * a workaround.
 *
 * A retrieval FAILURE throws RagUnavailableError; it does not return []. The
 * two cases had shared a return value, and callers — following this very
 * docstring — told the model the knowledge base held nothing whenever
 * embedding was down. Callers must now decide deliberately: continue
 * ungrounded and SAY SO, or fail. Neither may claim the base was consulted.
 *
 * pgvector's `<=>` operator is cosine DISTANCE (0 = identical, 2 = opposite);
 * similarity = 1 - distance.
 */
async function retrieveContext({ organizationId, query, topK = DEFAULT_TOP_K, similarityThreshold = DEFAULT_SIMILARITY_THRESHOLD, route = 'internal', userId = null }) {
  if (!organizationId || !query?.trim()) {
    try {
      await pool.query(
        `INSERT INTO ai_retrieval_log (organization_id, user_id, route, result, corpus_version, top_k)
         VALUES ($1, $2, $3, 'skipped', NULL, $4)`,
        [organizationId ?? null, userId ?? null, route, topK]
      );
    } catch (logErr) {
      logger.warn({ err: logErr.message, route }, 'ai_retrieval_log_write_failed');
    }
    return [];
  }

  // Every retrieval is logged to ai_retrieval_log (corpus version included,
  // computed from the same table state, so any generated artifact can be
  // traced to the exact approved corpus it was grounded in). Logging is
  // observability, not correctness: a ledger failure must never break the
  // retrieval it describes.
  async function logRetrieval(result, documentIds) {
    try {
      await pool.query(
        `INSERT INTO ai_retrieval_log
           (organization_id, user_id, route, result, document_ids, corpus_version, top_k)
         SELECT $1, $2, $3, $4, COALESCE($5, '{}'::uuid[]),
                'v' || TO_CHAR(MAX(m.approved_at) AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISS') || '-n' || COUNT(*)::text,
                $6
           FROM (SELECT approved_at FROM ai_documents
                  WHERE status = 'ready' AND approval_status = 'approved' AND is_global = TRUE) m`,
        [organizationId ?? null, userId ?? null, route, result, documentIds ?? [], topK]
      );
    } catch (logErr) {
      logger.warn({ err: logErr.message, route }, 'ai_retrieval_log_write_failed');
    }
  }

  async function runRetrieval() {
    let queryVector;
    try {
      queryVector = await embedText(query);
    } catch (err) {
      // Throws rather than returning []. See RagUnavailableError above: an
      // outage and an empty knowledge base must not look identical to callers.
      logger.error({ err: err.message }, 'ai_knowledge_query_embed_failed');
      await logRetrieval('unavailable');
      throw new RagUnavailableError(err.message);
    }

    // The staleness probe runs on EVERY retrieval, not only after a zero. A
    // hit from the current model says nothing about chunks the previous model
    // embedded: this query cannot compare those vectors, so it cannot see
    // them, and returning the hits as a complete answer is silent partial
    // grounding.
    // The probe is a diagnostic. If it cannot run, the search result is still
    // the best answer available — do not manufacture an outage.
    // shortcut: this counts eligible chunks on every retrieval; add a cached
    // per-corpus stamp if a studio's chunk count reaches six figures.
    const staleProbe = async () => {
      try {
        return await pool.query(STALE_COUNT_SQL, [organizationId, EMBEDDING_MODEL]);
      } catch (err) {
        logger.warn({ err: err.message }, 'ai_knowledge_stale_probe_failed');
        return { rows: [] };
      }
    };

    let rows;
    let staleRows;
    try {
      const [searchResult, staleResult] = await Promise.all([
        pool.query(SIMILARITY_SQL, [toVectorLiteral(queryVector), organizationId, topK, EMBEDDING_MODEL]),
        staleProbe(),
      ]);
      rows = searchResult.rows;
      staleRows = staleResult?.rows ?? [];
    } catch (err) {
      // A database failure during retrieval is the same class of event as an
      // embed failure, and was previously not caught here at all — it surfaced
      // as a 500 from whichever route happened to be calling.
      logger.error({ err: err.message }, 'ai_knowledge_query_search_failed');
      await logRetrieval('unavailable');
      throw new RagUnavailableError(err.message);
    }

    const hits = rows.filter((r) => Number(r.similarity) >= similarityThreshold);
    const stale = staleRows[0]?.n ?? 0;
    if (stale > 0) {
      logger.error({ model: EMBEDDING_MODEL, stale, hits: hits.length }, 'ai_knowledge_stale_index');
      await logRetrieval('stale', hits.map((r) => r.document_id));
      throw new RagStaleIndexError(EMBEDDING_MODEL, stale);
    }

    if (hits.length) {
      await logRetrieval('ok', hits.map((r) => r.document_id));
      return hits;
    }

    // Short Hinglish questions embed poorly against the English-only model —
    // "legs ka plan kaisa banau" scores ~0.40 against the Legs deck, below the
    // 0.55 floor — so a semantic miss is not proof the corpus has nothing.
    // For chat only, retry on the query's English words: at least two must
    // appear in a chunk, which keeps an off-topic question that happens to
    // contain one common word ("member ka payment…") from pulling in K11 text.
    // The lexical filter picks the candidates; semantic similarity ranks them.
    if (route === 'chat') {
      const tokens = lexicalTokens(query);
      if (tokens.length >= 2) {
        try {
          const { rows: lexRows } = await pool.query(LEXICAL_FALLBACK_SQL, [
            toVectorLiteral(queryVector), organizationId, topK, EMBEDDING_MODEL, tokens,
          ]);
          if (lexRows.length) {
            await logRetrieval('ok', lexRows.map((r) => r.document_id));
            return lexRows;
          }
        } catch (err) {
          // The fallback is an improvement, not the retrieval contract: a
          // failure here must not turn a genuine "nothing found" into an
          // outage the chat route has to report.
          logger.warn({ err: err.message }, 'ai_knowledge_lexical_fallback_failed');
        }
      }
    }

    await logRetrieval('empty');
    return hits;
  }

  return runRetrieval();
}

/**
 * A deterministic, reproducible identifier for the current approved MPTS
 * corpus state: changes the moment any shared document is approved or
 * revoked, and identical reads give identical versions. Returned with
 * every grounded generation and written to the retrieval ledger.
 */
async function getCorpusVersion() {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS n, MAX(approved_at) AS last_approved
       FROM ai_documents
      WHERE status = 'ready' AND approval_status = 'approved' AND is_global = TRUE`
  );
  const n = rows[0]?.n ?? 0;
  const stamp = rows[0]?.last_approved
    ? new Date(rows[0].last_approved).toISOString().slice(0, 19).replace(/\D/g, '')
    : 'none';
  return `mpts-v${stamp}-n${n}`;
}

const SIMILARITY_SQL = `
    SELECT c.content, c.chunk_index, d.title, d.category, d.id AS document_id,
           1 - (c.embedding <=> $1::vector) AS similarity
    FROM ai_document_chunks c
    JOIN ai_documents d ON d.id = c.document_id
    WHERE d.status = 'ready'
      AND d.approval_status = 'approved'
      AND (d.is_global = TRUE OR d.organization_id = $2)
      AND c.embedding_model = $4
    -- Order by the similarity expression, not by the raw distance. The IVFFlat
    -- index only serves \`ORDER BY embedding <=> q ASC\`, and its default
    -- ivfflat.probes = 1 scans ONE of the index's 100 lists. That approximation
    -- dropped the K11 weekly-schedule chunk (exact rank #6) from every workout
    -- retrieval, so the model was told the intensity but never the week.
    -- Sorting \`1 - distance\` keeps the scan exact at this corpus size.
    -- shortcut: exact scan; past ~100k chunks, rebuild the index with
    -- lists ≈ rows/1000 and tune ivfflat.probes instead.
    ORDER BY 1 - (c.embedding <=> $1::vector) DESC
    LIMIT $3`;

// Query words too common in English prose to prove relevance on their own.
// Hinglish words are left in: they simply never match an English chunk, and
// the SQL requires two *distinct* matches before it returns anything.
const LEXICAL_STOPWORDS = new Set(
  ('what when where which who whom whose why how this that these those with from have has had ' +
   'does did are was were will would could should about into than then them they been being ' +
   'also more most some such only just like make made much many very over under between after ' +
   'before during while need want give tell explain please your their there here').split(' ')
);

function lexicalTokens(query) {
  return [...new Set((query.match(/[A-Za-z][A-Za-z0-9+#-]{3,}/g) || [])
    .map((t) => t.toLowerCase())
    .filter((t) => !LEXICAL_STOPWORDS.has(t)))].slice(0, 12);
}

// Lexical fallback for chat. `matched` is the number of distinct query words
// in the chunk title or body; requiring two is the off-topic guard. Semantic
// similarity breaks ties so the most on-topic of the matched chunks comes
// first. The tenant/model predicates mirror SIMILARITY_SQL exactly.
const LEXICAL_FALLBACK_SQL = `
    SELECT x.content, x.chunk_index, x.title, x.category, x.document_id, x.similarity
    FROM (
      SELECT c.content, c.chunk_index, d.title, d.category, d.id AS document_id,
             1 - (c.embedding <=> $1::vector) AS similarity,
             (SELECT COUNT(DISTINCT t.token)
                FROM unnest($5::text[]) AS t(token)
               WHERE d.title ~* ('\\y' || t.token || '\\y')
                  OR c.content ~* ('\\y' || t.token || '\\y')) AS matched
      FROM ai_document_chunks c
      JOIN ai_documents d ON d.id = c.document_id
      WHERE d.status = 'ready'
        AND d.approval_status = 'approved'
        AND (d.is_global = TRUE OR d.organization_id = $2)
        AND c.embedding_model = $4
    ) x
    WHERE x.matched >= 2
    ORDER BY x.matched DESC, x.similarity DESC
    LIMIT $3`;

// Chunks this caller could otherwise have read, held back only because a
// different model embedded them. Used to tell a stale index apart from an
// empty one — the same distinction this module already draws for outages.
const STALE_COUNT_SQL = `
    SELECT COUNT(*)::int AS n
    FROM ai_document_chunks c
    JOIN ai_documents d ON d.id = c.document_id
    WHERE d.status = 'ready'
      AND d.approval_status = 'approved'
      AND (d.is_global = TRUE OR d.organization_id = $1)
      AND c.embedding_model <> $2`;

module.exports = {
  ingestDocument, deleteDocument, retrieveContext, getCorpusVersion,
  RagUnavailableError, RagStaleIndexError,
};
