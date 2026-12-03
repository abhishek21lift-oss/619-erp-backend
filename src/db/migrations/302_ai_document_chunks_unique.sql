-- 302_ai_document_chunks_unique.sql
-- One chunk row per (document_id, chunk_index).
--
-- ingestDocument() now replaces a document's chunks in one transaction and
-- serialises concurrent ingests with a transaction-scoped advisory lock. This
-- index is the database-level backstop: a raced or interrupted write can no
-- longer leave the same passage in the index twice, where it would occupy two
-- of the retrieval top-K slots.
--
-- ── The dedupe ─────────────────────────────────────────────────────────────
--
-- The old delete-then-insert path could produce duplicates when two reindex
-- requests overlapped. They are redundant by definition: same document, same
-- chunk position, derived from the same stored file. Keeping one (the
-- physically first) loses nothing, and the unique index cannot be created
-- while they exist. This is the only DELETE here, and it removes no row a
-- retrieval could have distinguished from its twin.
--
-- ── Why not CONCURRENTLY ──────────────────────────────────────────────────
--
-- src/db/migrate.js wraps every migration file in BEGIN/COMMIT, and CREATE
-- INDEX CONCURRENTLY cannot run inside a transaction block (the same
-- constraint 101 and 135 documented). The table is small enough that the
-- ACCESS EXCLUSIVE lock is brief; knowledge uploads are the only writers and
-- they are rare. Idempotent: the dedupe is a no-op once clean, and the index
-- creation is IF NOT EXISTS.

DELETE FROM ai_document_chunks a
USING ai_document_chunks b
WHERE a.document_id = b.document_id
  AND a.chunk_index = b.chunk_index
  AND a.ctid > b.ctid;

CREATE UNIQUE INDEX IF NOT EXISTS uq_ai_document_chunks_document_chunk
  ON ai_document_chunks (document_id, chunk_index);
