# 619 ERP Backend

Express 5 API and worker service for MY PT STUDIO. Uses node-postgres, Redis/BullMQ, and an in-process AI control plane.

## Requirements

- Node.js >= 22.12
- npm >= 9 (lockfile is committed)
- PostgreSQL and Redis for local development

## Setup

```bash
npm ci
cp .env.example .env   # fill DATABASE_URL, Redis, auth, and provider keys
npm run dev
```

## Fresh database

A new database needs the baseline schema and roles before migrations:

```bash
set -a; . ./.env; set +a
psql "$DATABASE_URL" -f src/db/schema.sql   # baseline schema
# create the Supabase-compatible roles: anon, authenticated, service_role
npm run migrate
TRAINER_EMAIL=you@example.com TRAINER_PASSWORD=strong-secret node src/db/seed.js
```

Without those roles, migrations that grant to them fail. Verified 2026-11-09 on PostgreSQL 17 with the `vector` extension.

## Commands

| Command | Purpose |
|---|---|
| `npm run dev` | API with file watch |
| `npm start` | API from source |
| `npm test` | Jest tests |
| `npm run lint` | ESLint |
| `npm run migrate` | Apply `src/db/migrations/*.sql` |
| `npm run worker:all` | Run all workers |
| `npm run worker:ai` | AI worker only |
| `npm run worker:email` | Email worker only |
| `npm run worker:whatsapp` | WhatsApp worker only |
| `npm run worker:notifications` | Notification worker only |

## Database rules

- Migrations live in `src/db/migrations/` and run in filename order under an advisory lock. `src/db/migrate.js` reads only that directory.
- Migrations are forward-only; a code rollback does not roll back the schema.
- Do not run `npm run migrate` against production without explicit approval, a verified backup, and a tested restore/rollback plan.
- The old `db` stub and the unused `prisma/` directory were removed. Historical SQL that was never applied is in `docs/archive/migrations/`.

## Deployment

The repo ships a `Dockerfile` and `docker-compose.yml`. The committed Compose file is not necessarily the live VPS topology; verify the target environment before deploying.
