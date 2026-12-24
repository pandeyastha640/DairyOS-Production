# PostgreSQL Rehearsal Runbook

## Status: NOT RUN — read this first

**This rehearsal has NOT been run. This VM has no Docker and no
PostgreSQL installed (`docker: command not found`, no `psql`/`pg_dump`
binaries), so nothing below could be executed here. The scripts were
syntax-checked only (`bash -n`). Before any production cutover, run
every step below on a machine with Docker Engine + Compose, and record
the outcome (commands, row counts, timestamps) in the release notes.
Do not claim Postgres is production-verified until this runbook has
been completed end-to-end on that machine.**

## Goal

Prove, on a disposable copy, that the production Postgres path works:
provider switch → migration → app boot → backup → restore to a
scratch database → row-count verification → rollback path. Nothing in
this runbook touches a live database.

## Prerequisites (rehearsal machine)

- Docker Engine + Docker Compose v2.
- This repository, with `prisma/schema.prisma` still on the SQLite
  provider (the rehearsal performs the switch on a copy).
- Secrets in the shell environment only (never committed):
  `POSTGRES_PASSWORD`, `JWT_SECRET` (`openssl rand -hex 32`).

## Step 0 — Work on a copy

```bash
cp -r erp-dairy-production erp-dairy-rehearsal
cd erp-dairy-rehearsal
export POSTGRES_PASSWORD='<strong random password>'
export JWT_SECRET="$(openssl rand -hex 32)"
```

Never rehearse in the working repo — the provider switch and the
Postgres migration must not leak into the SQLite dev setup.

## Step 1 — Switch the provider and generate the Postgres migration

```bash
# In prisma/schema.prisma, change the datasource block to:
#   datasource db { provider = "postgresql"; url = env("DATABASE_URL") }
# Do NOT apply prisma/migrations/0001_init/migration.sql to Postgres —
# it is SQLite DDL.
```

Generate the Postgres migration against an **empty** database. The
simplest way is to start Postgres alone first, then generate:

```bash
docker compose -f docker-compose.yml -f docker-compose.postgres.yml --profile postgres up -d postgres
DATABASE_URL="postgresql://dairy_admin:${POSTGRES_PASSWORD}@localhost:5432/dairyos_prod?schema=public" \
  npx prisma migrate dev --name 0001_init_postgres
```

Expected: a new `prisma/migrations/0001_init_postgres/migration.sql`
is created. **Review it before proceeding** — check that all 39 models
become tables, that `@unique` fields (e.g. `Farmer.contactNumber`,
`MilkCollectionRecord.idempotencyKey`) become unique constraints, and
that no SQLite-isms (`DATETIME`, `AUTOINCREMENT`) survived. Commit
the reviewed migration; it is the production migration from now on.

Record: migration directory name, table count from the SQL.

## Step 2 — Start the full stack and apply migrations

```bash
docker compose -f docker-compose.yml -f docker-compose.postgres.yml --profile postgres up -d --build
./scripts/migrate_postgres.sh --compose
docker compose -f docker-compose.yml -f docker-compose.postgres.yml --profile postgres ps
```

Expected: all four services healthy; `migrate deploy` reports the
Postgres migration applied; `npx prisma migrate status` (inside the
api container) shows no pending migrations.

## Step 3 — Boot the app and prove the database is live

```bash
curl -s http://localhost:5000/healthz
curl -s http://localhost:5000/ready
curl -s http://localhost/api/v1/health
```

Expected: `/healthz` → 200 `UP`; `/ready` → 200 `READY`,
`database: CONNECTED`; `/api/v1/health` → 200 `status: UP`,
`ready: true`, with a `checks.database.latencyMs` value.

Then confirm the table count inside Postgres:

```bash
docker compose -f docker-compose.yml -f docker-compose.postgres.yml --profile postgres \
  exec -T postgres psql -U dairy_admin -d dairyos_prod -c \
  "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';"
```

Expected: **40 tables** (39 models + `_prisma_migrations`).

## Step 4 — Put real-shaped data in, then back it up

The rehearsal database starts empty. Seed a small, clearly-marked
rehearsal dataset — do NOT run the demo seed against Postgres with
`NODE_ENV=production` (it refuses). Options: use the API to create one
farmer + one collection via a temporary admin user, or load a
sanitised export. Record exactly what was created and the row counts:

```bash
docker compose -f docker-compose.yml -f docker-compose.postgres.yml --profile postgres \
  exec -T postgres psql -U dairy_admin -d dairyos_prod -c \
  "SELECT 'Farmer', count(*) FROM \"Farmer\" UNION ALL
   SELECT 'MilkCollectionRecord', count(*) FROM \"MilkCollectionRecord\" UNION ALL
   SELECT 'User', count(*) FROM \"User\";"
```

Take the backup:

```bash
./scripts/backup_postgres.sh --compose
ls -lh backups/
```

Expected: a non-empty `backups/dairyos_prod_YYYYMMDD-HHMMSS.dump`
exists. Copy it off the host (or at least note its checksum:
`sha256sum backups/*.dump`).

## Step 5 — Restore to a scratch database and verify

```bash
./scripts/restore_postgres.sh --compose backups/dairyos_prod_YYYYMMDD-HHMMSS.dump dairyos_restore_test
```

The script asks you to type `dairyos_restore_test` to confirm — that
guard is what stops an accidental live restore; verify it prompts.

Then compare row counts between the source and the restored database:

```bash
for db in dairyos_prod dairyos_restore_test; do
  echo "== $db =="
  docker compose -f docker-compose.yml -f docker-compose.postgres.yml --profile postgres \
    exec -T postgres psql -U dairy_admin -d "$db" -c \
    "SELECT 'Farmer', count(*) FROM \"Farmer\" UNION ALL
     SELECT 'MilkCollectionRecord', count(*) FROM \"MilkCollectionRecord\" UNION ALL
     SELECT 'User', count(*) FROM \"User\";"
done
```

Expected: counts identical in both databases. If they differ, the
backup is not trustworthy — stop, investigate, do not cut over.

## Step 6 — Prove the app boots against the restored database

Point a throwaway api run at the restored database (or temporarily
re-point `DATABASE_URL` in a scratch compose override — never edit
the committed files for this), and check `/ready` → `READY` and
`/api/v1/health` → `ready: true`. This proves the backup is not just
restorable, but bootable.

## Step 7 — Prove the rollback path

1. Take a pre-migration backup (Step 4's dump counts if taken before
   the migration under test).
2. Apply a trivial forward migration (or simulate a bad one), then
   restore the pre-migration backup into a scratch database and
   confirm the schema version in `_prisma_migrations` is the earlier
   one:
   ```bash
   docker compose -f docker-compose.yml -f docker-compose.postgres.yml --profile postgres \
     exec -T postgres psql -U dairy_admin -d dairyos_restore_test -c \
     "SELECT migration_name, finished_at FROM _prisma_migrations ORDER BY started_at;"
   ```
3. Record the result. The point of this step is to have *practised*
   the rollback before needing it under pressure.

## Step 8 — Clean up

```bash
docker compose -f docker-compose.yml -f docker-compose.postgres.yml --profile postgres down -v
cd .. && rm -rf erp-dairy-rehearsal
```

`down -v` destroys the rehearsal volumes — that is the intent here.
Never run it against a live stack.

## Sign-off

When the rehearsal is complete, record in the release notes:

- Date, machine, operator.
- Migration directory name and table count (expect 40).
- Backup file name + sha256, restore target, row counts (source vs
  restored — must match).
- `/ready` and `/api/v1/health` output against the restored DB.
- Rollback step outcome.
- Any deviation from this runbook and what was done instead.

Until that sign-off exists, the Postgres production path is
**unverified** — regardless of what any earlier report says.
