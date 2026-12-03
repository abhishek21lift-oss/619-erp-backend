# Knowledge atomic reindex + stale detection — deploy preflight (2026-12-03)

Status: code in PR #390, **not deployed**. The read-only preflight below was
run against production; no schema change or deploy has happened. It is the
gate list and order for the deploy of the two approved knowledge-base fixes.

## What the deploy changes

1. `src/lib/ai/knowledgeBase.js` — ingestion replaces a document's chunks in
   one transaction under a per-document advisory lock; a failed reindex keeps
   the previous complete index.
2. `src/db/migrations/302_ai_document_chunks_unique.sql` — dedupes
   `(document_id, chunk_index)` then adds a unique index.
3. **Behavior change:** retrieval now fails closed with `RAG_STALE_INDEX` when
   any eligible chunk was embedded by a model other than the one this process
   runs. Before, stale chunks were only noticed on a zero-hit query.

## How the deploy runs (verified from the repo, 2026-12-03)

`.github/workflows/deploy.yml` runs on a green CI on `main`, or manually:

1. build the image for the new SHA
2. `scripts/deploy/pre-migrate-backup.sh` — verified dump; **fails the deploy**
   if it cannot be taken
3. `docker compose run --rm --no-deps backend npm run migrate`
4. only then `docker compose rm -sf` + `up -d`
5. `scripts/deploy/verify-serving.sh` polls `/api/health` for the new SHA

A migration failure therefore stops the deploy **before** the container swap:
the old code keeps serving on the old schema. Rollback
(`.github/workflows/rollback.yml`) redeploys a chosen SHA but does not roll the
schema back; 302 is additive and stays.

## Gate A — every eligible chunk uses the deployed embedding model

The probe compares `chunks.embedding_model` to the process model. Get the
model the deploy will use (prints only the model, not secrets):

```bash
docker compose exec -T backend node -e \
  "console.log(require('./src/lib/ai/embeddings').EMBEDDING_MODEL)"
```

Then run in the production SQL editor, replacing the model string if it differs
from the default:

```sql
WITH cfg AS (SELECT 'Xenova/all-MiniLM-L6-v2'::text AS model)
SELECT c.embedding_model, d.is_global,
       COUNT(*)::int AS chunks,
       COUNT(DISTINCT d.id)::int AS documents
FROM ai_document_chunks c
JOIN ai_documents d ON d.id = c.document_id
CROSS JOIN cfg
WHERE d.status = 'ready' AND d.approval_status = 'approved'
GROUP BY 1, 2
ORDER BY 1, 2;
```

**Pass:** one `embedding_model` row, equal to the deployed model.
**Fail:** any other model. Do not deploy yet — the new probe would fail every
retrieval for the affected studios. Reindex those documents first, with the
current (old) code, until the query above shows one model:

```sql
WITH cfg AS (SELECT 'Xenova/all-MiniLM-L6-v2'::text AS model)
SELECT DISTINCT d.id, d.title, d.is_global, d.organization_id,
       c.embedding_model, COUNT(*)::int AS chunks
FROM ai_document_chunks c
JOIN ai_documents d ON d.id = c.document_id
CROSS JOIN cfg
WHERE d.status = 'ready' AND d.approval_status = 'approved'
  AND c.embedding_model <> cfg.model
GROUP BY 1, 2, 3, 4, 5
ORDER BY 3 DESC, 2;
```

- `is_global = true` → platform console → Knowledge → reindex (super-admin).
- otherwise → that studio's Knowledge page → reindex.

Ingestion is queued; wait for `status = 'ready'` and re-run the model query.

## Gate B — duplicate rows and table size

The migration dedupes inside a transaction and then builds a plain index under
an ACCESS EXCLUSIVE lock. The migration runner's client has
`query_timeout = 15s` / `statement_timeout = 20s` (`src/db/pool.js`), so the
**whole file** must finish in that window.

```sql
SELECT (SELECT COUNT(*)::int FROM ai_document_chunks) AS chunks_total,
       (SELECT COUNT(*)::int FROM (
          SELECT 1 FROM ai_document_chunks
          GROUP BY document_id, chunk_index HAVING COUNT(*) > 1
        ) d) AS duplicate_pairs,
       (SELECT COALESCE(SUM(n - 1), 0)::int FROM (
          SELECT COUNT(*) AS n FROM ai_document_chunks
          GROUP BY document_id, chunk_index HAVING COUNT(*) > 1
        ) d) AS duplicate_rows_to_delete,
       pg_size_pretty(pg_total_relation_size('public.ai_document_chunks')) AS total_size;
```

**Pass:** green deploy. The `duplicate_rows_to_delete` rows are exact-position
duplicates; deleting all but one loses nothing.

**If the table is large** (order 10^5+ rows) or 302 times out in the deploy
log, build the index out of band, then redeploy:

```sql
-- Outside a transaction; not via npm run migrate.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS uq_ai_document_chunks_document_chunk
  ON ai_document_chunks (document_id, chunk_index);
```

302 then becomes a fast `IF NOT EXISTS` no-op. The dedupe DELETE still has to
see duplicates: run it against the **owner** role (below), not `app_tenant`.

Confirm the migration role bypasses RLS (owner, not `app_tenant`):

```bash
docker compose exec -T backend node -e \
  "console.log(new URL(process.env.DATABASE_URL).username)"
```

RLS is enabled on these tables (157) but not forced (no `FORCE ROW LEVEL
SECURITY` on them), so the owner sees every row; `app_tenant` would only see the
current studio's rows and miss global duplicates.

## Gate C — migration not already recorded, index absent

```sql
SELECT filename FROM _migrations WHERE filename LIKE '302%';
SELECT indexname FROM pg_indexes
 WHERE schemaname = 'public' AND tablename = 'ai_document_chunks'
 ORDER BY 1;
```

Expected before deploy: no 302 row, no
`uq_ai_document_chunks_document_chunk`. If 302 is already recorded, the deploy
skips it — do not re-run the dedupe by hand.

## Preflight result (2026-12-03, read-only)

Run against the production Supabase project (`619-erp`) through the SQL
editor/MCP as `postgres` (`rolbypassrls = true`, so the dedupe sees global
rows):

| Gate | Observed | Verdict |
|---|---|---|
| A — model parity | all 510 chunks use `Xenova/all-MiniLM-L6-v2`; 458 chunks / 16 docs are eligible (ready + approved, all global); 52 chunks / 2 docs are ready but pending approval, so the probe ignores them | **PASS** on DB evidence |
| B — duplicates / size | 0 duplicate pairs, 0 rows to delete; 510 chunks; 3,296 kB total | **PASS** |
| C — ledger / index | `302%` not in `_migrations`; `uq_ai_document_chunks_document_chunk` absent; ledger has 322 rows, latest applied `301_purge_legacy_exercise_library.sql` (2026-12-02) | **PASS** |

The only unverified input is the running container's `AI_EMBEDDING_MODEL`.
The DB has exactly one model, the code default, so an override would have to
have changed after the last ingest. Re-run Gate A's container command during
the deploy window before merging.

## Deploy sequence

1. **Branch hygiene.** The current branch is `fix/legacy-exercise-purge` with an
   unrelated commit ahead of `origin/main`. Put only the seven knowledge files
   on a fresh branch from `origin/main`, open a PR, let CI run the full suite.
2. Merge to `main`; deploy runs automatically after green CI (or dispatch it).
3. Watch the deploy log for these markers, in order:
   - `deploy: built; taking pre-migrate backup`
   - `pre-migrate backup: verified restore point`
   - `→ Applying 302_ai_document_chunks_unique.sql`
   - `deploy: migrated; replacing containers`
   - `deploy: container started; verifying it serves <sha>`
4. Stop and roll back if the backup step or 302 fails — no container was
   replaced yet.

## Post-deploy verification

```bash
curl -fsS https://api.myptstudio.com/api/health
```

Then one authenticated `GET /api/ai/knowledge/search?q=<known term>` and
confirm `retrieval` is `"ok"` (not `"stale"`, not `"unavailable"`). As a
trainer of the studio, not a platform admin.

```sql
SELECT indexname FROM pg_indexes
 WHERE schemaname = 'public' AND tablename = 'ai_document_chunks'
   AND indexname = 'uq_ai_document_chunks_document_chunk';

SELECT result, COUNT(*)::int
FROM ai_retrieval_log
WHERE created_at > NOW() - INTERVAL '15 minutes'
GROUP BY 1 ORDER BY 1;
```

Expected: the index exists; ledger has `ok` rows. A `stale` row means Gate A
was missed — find the document with Gate A's list query and reindex it;
retrieval recovers by itself. `unavailable` rows would be the pre-existing
embedding/DB failure path, not this deploy.

## Failure paths

- **302 fails:** deploy stops before the container swap. Old code and schema
  keep serving. The migration was not recorded in `_migrations`, so a fixed
  re-run is safe. Use Gate B's `CONCURRENTLY` fallback if it timed out.
- **Deploy is bad after the swap:** `rollback.yml` with the previous SHA. The
  unique index remains. Old code still works; a raced old-style reindex now
  fails loudly on the index instead of silently duplicating rows.
- **Dedupe deleted something wrong:** it cannot — those rows are the same
  document, same chunk position. A restore is only needed if the preflight
  counts were misread. Restore into a new database and reconcile
  (`docs/DISASTER-RECOVERY.md`), never over the live one.

## Known limits after deploy

- The stale probe runs a `COUNT` on every retrieval (noted as a `shortcut:` in
  the code). Revisit if a studio's chunk count reaches six figures.
- Chat still labels a stale index as "unavailable" in its prompt; it no longer
  returns partial grounding.
- Changing `AI_EMBEDDING_MODEL` later is a fail-closed event for every
  retrieval until all approved documents are reindexed. Treat it as a
  migration, not a config tweak.
