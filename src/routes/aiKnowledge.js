'use strict';
// src/routes/aiKnowledge.js — AI Coach knowledge base (RAG document library)
// Mounted at /api/ai/knowledge. Registered BEFORE /api/ai in server.js so it
// is matched first regardless of what /api/ai's own router does internally.
//
// Tenant model: the studio's trainer uploads knowledge scoped to their own
// organization (organization_id = caller's org). Documents that already carry
// is_global (organization_id NULL) are platform knowledge, readable by every
// studio through the retrieval layer (lib/ai/knowledgeBase.js) and writable by
// none of them: nothing on this router creates, deletes or reindexes a global
// document, and nothing infers one.

const express = require('express');
const multer = require('multer');
const { randomUUID } = require('crypto');
const pool = require('../db/pool');
const { auth } = require('../middleware/auth');
const { requireTrainer } = require('../middleware/rbac');
const { tenantScope, orgIdOf } = require('../lib/tenant-db');
const { saveFile } = require('../lib/fileStorage');
const { detectFileType, KNOWLEDGE_DOCUMENTS } = require('../lib/fileSignatures');
const { SUPPORTED_MIME_TYPES } = require('../lib/ai/textExtract');
const { ingestDocument, deleteDocument, retrieveContext } = require('../lib/ai/knowledgeBase');
const logger = require('../lib/logger');
const { invalidFileType } = require('../middleware/errorHandler');

const router = express.Router();

const CATEGORIES = ['sop', 'guide', 'policy'];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15 MB — generous for a text-heavy SOP/policy PDF
  fileFilter(_req, file, cb) {
    if (!SUPPORTED_MIME_TYPES.includes(file.mimetype)) {
      return cb(invalidFileType(`Unsupported file type. Allowed: ${SUPPORTED_MIME_TYPES.join(', ')}`));
    }
    cb(null, true);
  },
});

const EXT_BY_MIME = {
  'application/pdf': 'pdf',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
};

/* ═══════════════════════════════════════════════════════════════════════════
   POST /api/ai/knowledge  — upload + queue a document for indexing
   ═══════════════════════════════════════════════════════════════════════════ */
router.post('/', auth, requireTrainer, (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (err) return res.status(400).json({ error: { code: 'UPLOAD_ERROR', message: err.message } });
    next();
  });
}, async (req, res) => {
  try {
    if (!req.file) return res.status(400).json({ error: { code: 'VALIDATION', message: 'file is required' } });

    const title = (req.body?.title || req.file.originalname || 'Untitled document').trim().slice(0, 255);
    const category = CATEGORIES.includes(req.body?.category) ? req.body.category : 'guide';

    // Always the trainer's own studio. A studio cannot create a global
    // (platform-wide) document: is_global is never taken from the request.
    const isGlobal = false;
    const organizationId = orgIdOf(req);
    if (!organizationId) {
      return res.status(400).json({
        error: { code: 'NO_ORG', message: 'This account has no studio to upload to.' },
      });
    }

    // The declared mimetype is caller-controlled. Every extractor parses
    // whatever bytes arrive, so a file that only CLAIMS to be a document must
    // be refused before it is stored and handed to the parser. Text formats
    // have no magic bytes; a NUL is the one thing genuine text never contains.
    const detected = detectFileType(req.file.buffer, KNOWLEDGE_DOCUMENTS);
    const declared = req.file.mimetype;
    const isTextual = !detected
      && (declared === 'text/plain' || declared === 'text/csv')
      && !req.file.buffer.includes(0);
    if (!detected && !isTextual) {
      return res.status(400).json({
        error: { code: 'VALIDATION', message: 'File content does not match its declared type' },
      });
    }

    const id = randomUUID();
    // Content wins over the claim: a PDF declared as text is stored as the
    // PDF it actually is.
    const mimeType = detected ? detected.mime : declared;
    const ext = detected?.ext || EXT_BY_MIME[mimeType] || 'bin';
    const fileKey = `knowledge/${id}.${ext}`;
    await saveFile('knowledge', `${id}.${ext}`, req.file.buffer, mimeType,
      { organizationId: req.user?.organization_id, uploadedBy: req.user?.id });

    const { rows } = await pool.query(
      `INSERT INTO ai_documents
         (id, organization_id, is_global, title, category, filename, file_key, mime_type, file_size_bytes, uploaded_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING id, organization_id, is_global, title, category, filename, mime_type, file_size_bytes, status, chunk_count, created_at`,
      [id, organizationId, isGlobal, title, category, req.file.originalname, fileKey, mimeType, req.file.size, req.user.id]
    );

    res.status(201).json({ data: rows[0] });

    // Move ingestion off the request path: extraction + chunking + embedding
    // can easily exceed a typical request timeout for anything beyond a couple
    // of pages. Enqueue to the 'ai' queue when Redis is available; otherwise
    // fall back to the previous fire-and-forget inline run. ingestDocument
    // records failures on the document row itself (status='failed').
    const { dispatchAiJob } = require('../services/ai.service');
    dispatchAiJob('ingest_document', { documentId: id }, () => ingestDocument(id))
      .catch((err) => logger.error({ documentId: id, err: err.message }, 'ai_knowledge_ingest_uncaught'));
  } catch (err) {
    logger.error({ err: err.message }, 'ai_knowledge_upload_error');
    res.status(500).json({ error: { code: 'SERVER_ERROR', message: 'Failed to upload document' } });
  }
});

/* ═══════════════════════════════════════════════════════════════════════════
   GET /api/ai/knowledge — list this org's documents
   ═══════════════════════════════════════════════════════════════════════════ */
router.get('/', auth, requireTrainer, async (req, res) => {
  const scope = tenantScope(req);

  const { rows } = await pool.query(
    `SELECT d.id, d.title, d.category, d.filename, d.mime_type, d.file_size_bytes,
            d.status, d.error_message, d.chunk_count, d.is_global, d.created_at,
            d.source_version, d.approval_status,
            u.name AS uploaded_by_name
     FROM ai_documents d
     LEFT JOIN users u ON u.id = d.uploaded_by
     WHERE d.organization_id = $1
     ORDER BY d.created_at DESC`,
    [scope.orgId]
  );
  res.json({ data: rows });
});

/* ═══════════════════════════════════════════════════════════════════════════
   GET /api/ai/knowledge/search?q=&topK= — retrieval for first-party assistants

   Until now retrieveContext() was reachable only from inside routes/ai.js, so
   the AI Coach was the only thing that could ever be grounded in a studio's own
   documents. The Client Assistant answers policy questions too, and with
   nothing to retrieve it can only say "I don't have your policy documents" —
   correct, and less useful than the answer that is sitting in the library
   already.

   Declared BEFORE the /:id routes below so a document can never be named
   "search". Those are DELETE and POST today, so there is no collision yet;
   this is about the GET /:id somebody adds next year.

   ── Why requireTrainer ──────────────────────────────────────────────────────

   These are the studio's internal SOPs, guides and policies: the trainer's.
   `member` is excluded, with the same guard that protects /api/pt-os.

   ── What it deliberately does NOT do ────────────────────────────────────────

   No answer generation, no summarising, no ranking beyond similarity. It
   returns the studio's own text and the document it came from, and leaves the
   interpreting to the caller. A retrieval endpoint that paraphrases is a second
   place for a policy to be quietly reworded.
   ═══════════════════════════════════════════════════════════════════════════ */
const MAX_QUERY_CHARS = 500;
const MAX_TOP_K = 10;

router.get('/search', auth, requireTrainer, async (req, res) => {
  const scope = tenantScope(req);
  // Retrieval is per-studio by definition — the chunks table is partitioned by
  // organization_id and a similarity search across every tenant on the
  // platform is not a thing anyone should be able to run. retrieveContext()
  // fails closed on a null organizationId as well.
  if (!scope.orgId) {
    return res.json({ data: { chunks: [], documents_available: 0 } });
  }

  const q = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (!q) {
    return res.status(400).json({ error: { code: 'VALIDATION', message: 'q is required' } });
  }
  if (q.length > MAX_QUERY_CHARS) {
    // Embedding cost scales with what is sent, and this endpoint sits inside
    // requireAiQuota() — a caller must not be able to spend a studio's quota by
    // pasting a document into the query string.
    return res.status(400).json({
      error: { code: 'VALIDATION', message: `q must be ${MAX_QUERY_CHARS} characters or fewer` },
    });
  }

  const requestedTopK = parseInt(req.query.topK, 10);
  const topK = Number.isFinite(requestedTopK)
    ? Math.min(Math.max(requestedTopK, 1), MAX_TOP_K)
    : undefined;   // undefined → retrieveContext's own AI_RAG_TOP_K default

  // Counted separately, and worth the extra query: it is the difference between
  // "this studio has not uploaded any policies" and "nothing in the policies
  // covers that". An assistant told only that the result was empty will happily
  // report the first as the second, which is how "we have no refund policy"
  // gets said about a studio that has one.
  //
  // approval_status = 'approved': with the MPTS gate live, retrieval returns only
  // approved documents, so counting pending/revoked ones here would promise
  // documents the search cannot return.
  const { rows: countRows } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM ai_documents
      WHERE organization_id = $1 AND status = 'ready' AND approval_status = 'approved'`,
    [scope.orgId]
  );
  const documentsAvailable = countRows[0]?.n ?? 0;

  // Four outcomes, four answers. `documents_available` above already
  // separated "nothing uploaded" from "nothing matched"; `retrieval` adds the
  // ones that had been indistinguishable from "nothing matched": the search
  // did not run at all, or it ran over an index that is only partly rebuilt.
  // Reporting either as an empty result is how a studio gets told it has no
  // refund policy when it has one.
  let chunks = [];
  let retrieval = 'ok';
  try {
    chunks = await retrieveContext({
      organizationId: scope.orgId, query: q, topK,
      route: 'knowledge.search', userId: req.user?.id ?? null,
    });
  } catch (err) {
    // Still not a 500: a cold embedding model is not a reason to break a
    // search box. But the caller is told which failure it was — "unavailable"
    // invites a retry, "stale" says the index needs rebuilding.
    retrieval = err?.code === 'RAG_STALE_INDEX' ? 'stale' : 'unavailable';
    logger.warn({ err: err.message, retrieval }, 'ai_knowledge_search_failed');
  }

  res.json({
    data: {
      chunks: chunks.map((c) => ({
        content: c.content,
        title: c.title,
        category: c.category,
        document_id: c.document_id,
        chunk_index: c.chunk_index,
        similarity: Number(c.similarity),
      })),
      documents_available: documentsAvailable,
      // 'ok' — the search ran. 'unavailable' — it did not, so an empty
      // `chunks` says nothing about what this studio has on file. 'stale' —
      // it ran, but part of the index still needs re-embedding.
      retrieval,
      scope: 'organization',
    },
  });
});

/* ═══════════════════════════════════════════════════════════════════════════
   DELETE /api/ai/knowledge/:id
   ═══════════════════════════════════════════════════════════════════════════ */
router.delete('/:id', auth, requireTrainer, async (req, res) => {
  const scope = tenantScope(req);
  const params = [req.params.id];
  let orgClause = '';
  params.push(scope.orgId); orgClause = ' AND organization_id = $2';

  const { rows } = await pool.query(`SELECT id FROM ai_documents WHERE id = $1${orgClause}`, params);
  if (!rows.length) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Document not found' } });

  await deleteDocument(req.params.id);
  res.json({ message: 'Document deleted' });
});

/* ═══════════════════════════════════════════════════════════════════════════
   POST /api/ai/knowledge/:id/reindex — re-run extraction+chunking+embedding
   ═══════════════════════════════════════════════════════════════════════════ */
router.post('/:id/reindex', auth, requireTrainer, async (req, res) => {
  const scope = tenantScope(req);
  const params = [req.params.id];
  let orgClause = '';
  params.push(scope.orgId); orgClause = ' AND organization_id = $2';

  const { rows } = await pool.query(`SELECT id FROM ai_documents WHERE id = $1${orgClause}`, params);
  if (!rows.length) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Document not found' } });

  await pool.query(`UPDATE ai_documents SET status = 'processing', error_message = NULL, updated_at = NOW() WHERE id = $1 AND organization_id = $2`, [req.params.id, scope.orgId]);
  res.json({ message: 'Reindexing started' });

  const { dispatchAiJob } = require('../services/ai.service');
  dispatchAiJob('reindex_document', { documentId: req.params.id }, () => ingestDocument(req.params.id))
    .catch((err) => logger.error({ documentId: req.params.id, err: err.message }, 'ai_knowledge_reindex_uncaught'));
});

module.exports = router;
