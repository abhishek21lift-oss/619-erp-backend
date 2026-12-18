# Dual AI Engine — OpenRouter + OpenCode (exclusive global switch)

Status: deployed to production on 2026-12-18. Backend
`527bebc7219d1a1162d360258cb3fcca273957f7` (PR #427, migration 315 applied
after the deploy workflow's verified pre-migrate backup) and frontend
`4a3f55bc8f6ebf73b3cb533033a1c6a571866a5d` (PR #631). The managed OpenCode
runtime is baked into the backend image (`@opencode/cli@2.6.3`) so production
needs no external OpenCode server or provider credentials for the free-model
policy. Local `myptstudio` was backed up and restored into a temp DB before
migration 315 was applied.

## What changed

- **One switch, one engine.** `ai_engine_settings` (singleton row) holds
  `active_engine` (`openrouter` | `opencode`) and `config_version`. Every NEW
  AI request reads `engineSettings.snapshot()` once at entry in
  `lib/ai/router.js`; in-flight requests finish on the engine they started on.
  A switch from the console is picked up by the writing instance immediately and
  by other instances within `AI_ENGINE_REFRESH_MS` (default 15s). No restart.
- **No cross-engine fallback.** `routedChat` / `routedStream` dispatch
  exclusively to one engine adapter. Same-engine fallback only: OpenRouter keeps
  its existing tier chain from `lib/ai/models.js`; OpenCode builds a chain from
  its discovered catalogue, capped by `AI_OPENCODE_MAX_FALLBACKS` (default 2,
  `0` disables fallback). A failed engine never calls the other engine.
- **Adapters.** `lib/ai/engines/openrouter.js` wraps the existing
  `lib/ai/openrouter.js` wire contract (plus model listing and health);
  `lib/ai/engines/opencode.js` uses the official `@opencode-ai/sdk@1.19.6`
  against a managed or external `opencode serve` runtime.
- **Unified wiring.** All existing callers already went through
  `lib/ai/router.js` (`routes/ai.js`, client agent, member AI, client messages,
  AI ops drafts, PT-OS, Hostinger assistant, Command Center). Guards and health
  endpoints (`/api/ai/health`, `/api/ai/provider-settings`, module route guards,
  `ai.testEndpoint` guard, Command Center AI collector/`ai.test`) now read the
  active engine/honest provider attribution. Usage rows record the resolved
  provider (`openrouter` or `opencode`) while keeping the existing model/engine
  columns. No RAG, calculators, workout rules, validation, auth, or tenant logic
  was duplicated or bypassed.
- **OpenRouter privacy preserved.** `requestExtras` still sends
  `provider.data_collection: 'deny'` by default unless `AI_ALLOW_DATA_COLLECTION=true`.

## OpenCode isolation and policy gates

- **Managed runtime** (`OPENCODE_BIN`, optional fixed `AI_OPENCODE_PORT`):
  the backend image installs the pinned official CLI (`@opencode/cli@2.6.3`,
  see `Dockerfile`), so a standard deploy has a binary on `PATH`; `OPENCODE_BIN`
  is only needed for a custom image or path. The adapter spawns
  `opencode serve --hostname 127.0.0.1 --port <random>` with a random
  Basic-auth password, filtered child env allowlist (no host provider keys, no
  user `HOME`, no proxy secrets), isolated `HOME`/XDG/TMPDIR/empty workspace,
  and config content `permissions: deny-all`, `share: "disabled"`,
  `instructions: []`. Workspace is removed on stop/shutdown. On a freshly
  spawned managed runtime the built-in catalogue can take several seconds to
  appear after `/api/info` is ready; live discovery polls `/api/model` briefly
  (up to 15s) so the first switch does not fail with `NO_ELIGIBLE_MODEL`.
- **Session permissions:** deny-all plus only the operator-approved subset of
  the fixed safe allowlist (`read`, `glob`, `grep`). Shell, edit/write, network
  and subagent actions cannot be configured on. Every request gets its own
  OpenCode session, interrupted/deleted in a `finally` block.
- **External runtime:** `OPENCODE_BASE_URL` + `OPENCODE_PASSWORD` (both
  required, http/https only) for an operator-managed server. In both modes the
  server is probed with Basic auth on `/api/info`.
- **Policy acknowledgment:** `opencode_policy_ack` must be true before switching
  to OpenCode. The platform PUT refuses (`POLICY_NOT_ACKNOWLEDGED`) and the
  adapter also refuses at runtime (`OPENCODE_POLICY_NOT_ACKNOWLEDGED`, 403) so
  the gate survives a stale cache.
- **Model eligibility:** OpenCode catalogue models are canonicalized as
  `providerID/modelID`. Free means all reported input/output/cache costs are
  zero. Free-only is the default; paid models are eligible only when
  `opencode_allow_paid=true` and `opencode_require_free=false` (the two flags
  cannot both be on). Only enabled, `chat` models are eligible. Inactive or
  unknown configured models fall through to the first eligible model when one
  exists, otherwise the request fails with `NO_ELIGIBLE_MODEL` (503) without
  calling OpenRouter.

## Database (migration `315_dual_ai_engine.sql`)

Additive and idempotent:

- `ai_engine_settings` — singleton (`id BOOLEAN PRIMARY KEY CHECK (id)`),
  active engine, version, OpenCode model/tool/free/paid/policy fields,
  `updated_by` (TEXT to match `users.id`, see migration 109)/`updated_by_name`/`updated_at`.
- `ai_engine_audit_log` — append-only (trigger rejects UPDATE and DELETE) with
  action, previous/new engine, version, old/new config JSONB, actor (`actor_id`
  TEXT to match `users.id`), IP, UA.
- `ai_engine_model_cache` — last discovered catalogue per engine/provider/model
  for console display when discovery fails (`stale: true`).

All three enable RLS with a deny-all policy and revoke direct `anon`/`authenticated`
access, matching existing platform tables. The migration has no tenant column by
design and is listed in `tenantColumns.convention.test.js`.

### Apply / rollback

1. Back up the target database and verify restore first (required before any
   production migration).
2. Apply with the normal runner: `node src/db/migrate.js` (locks and records
   `_migrations`; migration 315 is additive).
3. Deploy backend, then frontend (the frontend AI Command Centre calls the new
   `/api/platform/ai/engine*` endpoints). Old code ignores the new tables.
4. Manual rollback if ever required (only after reverting the code; harmless
   while retained):
   ```sql
   DROP TRIGGER IF EXISTS ai_engine_audit_log_no_mutate ON ai_engine_audit_log;
   DROP FUNCTION IF EXISTS ai_engine_audit_log_immutable();
   DROP TABLE IF EXISTS ai_engine_model_cache;
   DROP TABLE IF EXISTS ai_engine_audit_log;
   DROP TABLE IF EXISTS ai_engine_settings;
   ```
   Existing AI tables (`ai_usage_log`, `ai_messages`, `platform_ai_settings`,
   etc.) are untouched.

Local persistence (2026-12-18): the SQL was first verified inside
`BEGIN … ROLLBACK` (seed row `openrouter` / version 1 / require_free=true /
allow_paid=false / policy_ack=false, append-only trigger blocked `UPDATE`,
clean rollback). It was then applied to the existing local `myptstudio`
database via `node src/db/migrate.js` after a verified backup
(`/home/abhishek/619-backups/myptstudio-pre315-20261218T023228Z.dump`, 3,205 TOC
entries, SHA-256 `d96c8dbbd7e4cefc914c2f9ff84c4ca4b11d7fb37c935f7217337582db783aea`;
restored into a temporary DB with matching counts for `_migrations` 324,
`users` 1, `pt_clients` 0, `invoices` 0 and no engine tables, then dropped).
Post-apply checks passed: seed row as above, `updated_by`/`actor_id` TEXT, RLS
enabled on all three tables with `deny_all_direct_access`, `anon`/`authenticated`
have no SELECT, trigger blocked UPDATE in a rolled-back transaction, audit log
remains empty, backend health 200. Production applied migration 315 during the
backend deploy on 2026-12-18 after a verified pre-migrate backup (12.6 MiB,
285 tables with data; log `/var/backups/619/619-erp-2026-12-18T02-59-58-301Z.dump`).

## Platform API and frontend

Mounted under `/api/super-admin` (`modules/platform/super-admin/ai.js`):

- `GET /ai/engine` — normalized settings, engines, fixed allowed-tools list.
- `PUT /ai/engine` — optimistic concurrency via `config_version` (409
  `VERSION_CONFLICT` with current version); validates engine, `provider/model`
  format, allowlist tools, booleans, free/paid exclusivity; switching to
  OpenCode requires policy ack, configured runtime, healthy runtime and an
  eligible model (`POLICY_NOT_ACKNOWLEDGED` / `ENGINE_NOT_READY` /
  `NO_ELIGIBLE_MODEL` 409s); updates the row, writes `ai_engine_audit_log`
  in the same CTE, writes `activity_log`, refreshes this instance's cache.
- `GET /ai/engine/models?engine=&refresh=1` — discovers live models, persists
  cache, marks eligibility; on failure serves the cached rows with `stale: true`
  and `problem`.
- `GET /ai/engine/health` — both engines (OpenRouter catalogue reachability;
  OpenCode `not_configured|ready|unavailable|unauthorized`, mode/version).
- `GET /ai/engine/audit?limit=&before=` — immutable log, numeric ids.

Frontend: `components/platform/ai-control.tsx` adds the Exclusive AI engine
panel (engine radio cards with health, model picker from catalogue, free/paid
toggles, policy ack, safe tool allowlist, switch confirmation, discard/save,
audit list, 409 reload). The settings integration card reads engine-aware
`/api/ai/provider-settings`. API types/endpoints and the API-shape snapshot are
updated. No new route files were added, keeping `superAdmin.routes.split` green.

## Environment variables (see `.env.example`)

- `AI_ENGINE_REFRESH_MS` (default 15000)
- `OPENCODE_BIN`, `AI_OPENCODE_WORKSPACE_DIR`, `AI_OPENCODE_PORT`,
  `AI_OPENCODE_START_TIMEOUT_MS`, `AI_OPENCODE_MODEL_CACHE_MS`,
  `AI_OPENCODE_MAX_FALLBACKS`
- `OPENCODE_BASE_URL` (or `AI_OPENCODE_BASE_URL`), `OPENCODE_PASSWORD` (or
  `OPENCODE_SERVER_PASSWORD`) for external mode.

## Verification record (2026-12-18, local)

All backend jest commands used `--runInBand` and
`NODE_OPTIONS=--experimental-vm-modules` (required for the ESM OpenCode SDK
dynamic import).

- New engine/platform suites (5 files: `ai.engineSettings`, `ai.dualEngine.router`,
  `ai.opencode.engine`, `superAdmin.aiEngine`, `ai.dualEngine.health`) +
  11 AI/Command Center regression suites + 6 convention suites
  (`superAdmin.routes.split`, `platform.tenantContext.convention`,
  `rls.convention`, `orphanTables.convention`, `migrations.uniquePrefix`,
  `ai.intentRouting`): **22 suites / 292 tests PASS**.
- All `ai.*.test.js` except `ai.conversations.legacyTenancy.realDb.integration.test.js`:
  **72 suites / 832 passed, 6 skipped PASS** (the 6 skips are pre-existing in
  those files).
- Backend ESLint on every changed/new file: **0 errors / 0 warnings**.
- Frontend `tsc --noEmit`: **PASS**. Frontend ESLint on changed files: **PASS**.
  Vitest `api-shape.test.ts` (snapshot updated): **1 file / 6 tests PASS**.
- Migration 315 rolled-back transaction test: **PASS** (see above). During
  browser E2E the first switch exposed a type mismatch: `users.id` is TEXT
  (seeded ids are non-UUID), while migration 315 had `updated_by`/`actor_id`
  as UUID. Both columns were corrected to TEXT; rollback test on the existing
  local DB confirmed `text` types and clean rollback, and the E2E rerun wrote
  non-UUID actor `usr-e2e-platform` successfully.
- Browser E2E (Playwright Chromium, local throwaway DB `myptstudio_dual_e2e`,
  external OpenCode mock at loopback, no external provider calls):
  `e2e/dual-ai-engine.ui.spec.ts` **3 passed** (both auth setup projects +
  engine switch test, 2.3m). Verified default OpenRouter active, health check
  ready, model discovery `1 eligible of 2 discovered models`, policy ack gate,
  switch confirmation, OpenCode active + reload persistence, switch back to
  OpenRouter + reload persistence, and both audit transitions in the UI. DB
  after run: `active_engine=openrouter`, `config_version=3`,
  `opencode_policy_ack=true`; two `engine_switched` audit rows; catalogue cache
  has mock free + paid models. New spec skips unless `E2E_OPENCODE_MOCK=1`
  and lints clean.
- Local migration 315 apply + backup/restore check: **PASS** (see Database
  section). Backup file `/home/abhishek/619-backups/myptstudio-pre315-20261218T023228Z.dump`
  retained.
- OpenCode adapter live local protocol probe (external mode against a local
  `opencode serve` 2.6.3 with a loopback mock OpenAI-compatible provider, no
  external provider calls): health `ready` (SDK loaded, authenticated), 11
  catalogue models discovered, chain resolved, `chat` and `stream` returned
  `"Hello from mock."` with `finish: stop` and mapped usage
  `prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, cost: 0`.
- Managed-runtime fake-server test: isolated workspace start, Basic auth,
  `/api/info`, `/api/model` catalogue, free-only eligibility, workspace cleanup
  on stop, policy refusal — PASS.
- Production runtime image (follow-up): `Dockerfile` installs
  `@opencode/cli@2.6.3`; local `docker build` PASS and the built image reports
  `opencode v2.6.3` as the unprivileged `express` user. Running the adapter
  inside that image against the managed runtime returned health `ready`
  (`mode: managed`, SDK loaded) and discovered **11 eligible free models**.
  An actual chat call returned `429 provider.free-limit` for every free model
  tried (see gap 9); catalogue/readiness is verified, generation quota is not.

Known pre-existing failures (unrelated to these files):
`tenantColumns.convention.test.js` flags `platform_command_center_settings`;
`architecture.layering.convention.test.js` flags SQL budgets in
`modules/progress/progress.routes.js`, `modules/pt-os/informed-consent.routes.js`
and `routes/diet.js`. Not modified.

## Gap report / honest limits

1. **Managed runtime has no provider credentials.** Its isolated environment
   deliberately strips host keys and user `HOME`; only OpenCode's built-in
   public/free provider can be reached if the host has network access. For paid
   models or studio-owned provider credentials, use external mode
   (`OPENCODE_BASE_URL` + `OPENCODE_PASSWORD`) and configure those credentials in
   the operator-managed runtime. The policy acknowledgment covers that
   operator's provider terms; the ERP cannot verify an external provider's
   privacy policy or commercial eligibility automatically.
2. **OpenCode v2 protocol limits.** Session creation fixes the model; prompt
   accepts `{text, metadata}` only. System/assistant turns are flattened into
   the prompt and per-request `temperature`/`max_tokens` are not passed.
   `buildPromptBody` is the single seam if the v2 session API later accepts
   sampling params or a system role (`shortcut:` in
   `lib/ai/engines/opencode.js`). The SDK is called through low-level v2 routes
   where generated helper paths differ from opencode 2.6.3. Usage uses the last
   reported step/total usage event rather than summing per-step deltas, and
   missing/null usage fields map to null instead of zero.
3. **Streaming fallback after partial output** appends a backup notice and the
   same-engine fallback stream, preserving existing OpenRouter router behavior.
4. **Diagnostic-only gateway probe is engine-aware.** `lib/ai/gateway.js`
   remains the OpenRouter-compatible `AI_BASE_URL` probe for diagnostics. When
   OpenCode is the active engine, the Command Center AI card, AI model
   inventory, `ai.test` diagnosis, Guardian AI rules, `ai.gateway.check`, and
   the FreeLLMAPI card derive their state from the OpenCode adapter (`/api/info`
   + `/api/model` + policy eligibility) and never probe `AI_BASE_URL`; the
   FreeLLMAPI card reports expected-unavailable while OpenCode serves traffic.
   OpenRouter active keeps the existing FreeLLMAPI/custom-gateway probes.
5. **OpenRouter routing settings** (`/api/platform/ai/routing`, `lib/ai/models.js`)
   apply only when OpenRouter is the active engine; OpenCode model selection is
   the engine panel model picker/policy.
6. **Browser verification scope.** The switch flow passed in Playwright against
   a local external OpenCode mock and throwaway database. It has not been run
   against a real external OpenCode/OpenRouter provider, a production build, or
   the production host.
7. **Rollout state.** Dual engine and migration 315 are deployed to production
   (backend `527bebc7`, frontend `4a3f55bc` on 2026-12-18). The source
   repositories also carry unrelated pre-existing uncommitted work, left
   untouched. Migration 315 is applied to the local `myptstudio` database
   (backup verified and retained) and production applied it during the backend
   deploy after its pre-migrate backup. The throwaway local database
   `myptstudio_dual_e2e` remains for inspection (not dropped); E2E
   servers/mock were stopped and `/tmp/opencode` E2E artifacts removed.
8. **Real-DB integration test not run:** `ai.conversations.legacyTenancy.realDb.integration.test.js`
   was excluded from the broad AI run (requires a seeded real DB).
9. **Free-model quota is provider-controlled.** A local Docker smoke test of
   the managed runtime discovered 11 eligible free models, but actual
   generation returned `429 provider.free-limit` from the built-in OpenCode
   service for every free model tried. The adapter surfaces that error and
   same-engine fallback only tries other free models; production egress/IP may
   have a different quota. Paid models or studio-owned provider credentials
   require external mode with an operator-managed runtime.
