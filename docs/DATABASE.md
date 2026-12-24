# DairyOS Database

## Provider decision (R1, Blocker 1)

| Environment | Provider | Connection | Migration |
| --- | --- | --- | --- |
| Local / dev | **SQLite** | `DATABASE_URL=file:./local.db` (relative to `prisma/`) | `prisma/migrations/0001_init/migration.sql` |
| Production | **PostgreSQL 16** | `DATABASE_URL=postgresql://<user>:<password>@<host>:5432/dairyos_prod?schema=public` | Same `0001_init` migration, applied with the provider switched to `postgresql` (see below) |

SQLite is the local/dev provider only. PostgreSQL is the production
provider. The default `docker-compose.yml` does **not** claim Postgres is
the live DB: the `api` service runs against a SQLite file volume by
default, and the `postgres` + `redis` services sit behind the `postgres`
profile. Production use requires the override file
`docker-compose.postgres.yml`.

`prisma/dev.db` is tracked **sample data only**. Never point local tests,
seeds, or any production process at it. Local work uses `prisma/local.db`
(git-ignored); tests use isolated files (`test.db`, `r0-*.db`).

## Local (SQLite)

```bash
cp .env.example .env        # DATABASE_URL="file:./local.db"
npx prisma migrate deploy   # applies prisma/migrations/0001_init
npm run seed                # seeds PricingVersion 1, SystemSetting defaults, samples
```

Or, for a throwaway schema without migration history:

```bash
npx prisma db push
```

`prisma/migrations/0001_init/migration.sql` is hand-written SQLite DDL
covering the full current schema — all 39 models in `prisma/schema.prisma`
(36 in `0001_init`: 20 original + 16 R1 additions, including
`PricingVersion`, `PaymentAllocation`, `PaymentSettlement`,
`InventoryMovement`, `SoilInput`, `ShgGroup`, `BilonaBatch`,
`TraceabilityEvent`, `SyncOperation`; plus `FarmerRegistration`,
`BankAccount` and `PortalAccessRequest` from migrations
`0002_farmer_registration`, `0003_bank_accounts` and
`0004_portal_access_requests`). It was validated by applying it to an
empty SQLite database (`sqlite3` — 39 tables created; 40 including the
`_prisma_migrations` table). Keep it in sync with the schema
whenever models change; do not edit it to fix a live database — write a
new migration instead.

## Production (PostgreSQL)

### 1. Switch the provider

In `prisma/schema.prisma`, change the datasource block:

```prisma
datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}
```

SQLite and PostgreSQL types differ (SQLite `DATETIME`/`BOOLEAN` vs
Postgres `TIMESTAMP`/`BOOLEAN`, `TEXT` vs `TEXT`, `REAL` vs `DOUBLE
PRECISION`). Do **not** apply the SQLite `0001_init/migration.sql` to
Postgres verbatim. Generate the Postgres migration from the schema instead:

```bash
# Against an EMPTY Postgres database:
DATABASE_URL="postgresql://dairy_admin:<password>@localhost:5432/dairyos_prod?schema=public" \
  npx prisma migrate dev --name 0001_init_postgres
# Review the generated SQL, then commit it as prisma/migrations/0001_init_postgres/
```

### 2. Deploy with the override

```bash
docker compose -f docker-compose.yml -f docker-compose.postgres.yml --profile postgres up -d
```

The override wires `DATABASE_URL=postgresql://...` into the `api`
service and starts `postgres` + `redis`. Set `POSTGRES_PASSWORD` and a
unique `JWT_SECRET` in the deployment environment first — both are
required and no default password exists. Full deployment procedure,
env checklist, and first-boot checks: [docs/DEPLOYMENT.md](DEPLOYMENT.md).

> **Rehearsal required:** before any production cutover, run the
> step-by-step rehearsal in [docs/POSTGRES_REHEARSAL.md](POSTGRES_REHEARSAL.md)
> (migrate on a copy → backup → restore to a scratch DB → verify row
> counts → app boot → rollback practice) on a machine with Docker.
> The rehearsal has **not** been run on the dev VM (no Docker/Postgres
> there); the scripts below were syntax-checked only.

### 3. Migrations, backup, restore — scripts

Prefer the scripts in `scripts/` over ad-hoc commands; they refuse
unsafe inputs (wrong provider, missing password, restoring into the
live DB without an explicit typed confirmation):

```bash
./scripts/migrate_postgres.sh --compose   # prisma migrate deploy (Postgres only; refuses SQLite URLs/provider)
./scripts/backup_postgres.sh --compose    # pg_dump -F c, timestamped, to ./backups/ (30-day local retention)
./scripts/restore_postgres.sh --compose backups/dairyos_prod_YYYYMMDD-HHMMSS.dump dairyos_restore_test
```

Without `--compose`, the scripts use `DATABASE_URL` / `PGPASSWORD` /
`POSTGRES_HOST` / `POSTGRES_PORT` from the environment against a
reachable Postgres host. See each script's header for its variables.

### 4. Backup

```bash
# Logical backup (run on a schedule; keep off-site copies):
pg_dump -h <host> -U dairy_admin -d dairyos_prod -F c -f dairyos_prod_$(date +%Y%m%d).dump
# Plain-SQL alternative:
pg_dump -h <host> -U dairy_admin -d dairyos_prod > dairyos_prod_$(date +%Y%m%d).sql
```

Verify backups by restoring to a scratch database — an untested backup
is not a backup:

```bash
createdb dairyos_restore_test
pg_restore -h <host> -U dairy_admin -d dairyos_restore_test dairyos_prod_YYYYMMDD.dump
```

### 5. Restore

```bash
# Stop the api service first so nothing writes mid-restore:
docker compose -f docker-compose.yml -f docker-compose.postgres.yml --profile postgres stop api
pg_restore -h <host> -U dairy_admin -d dairyos_prod -c dairyos_prod_YYYYMMDD.dump
docker compose -f docker-compose.yml -f docker-compose.postgres.yml --profile postgres start api
```

### 6. Rollback (migrate down)

Prisma Migrate has no automatic `migrate down`. Roll back by restoring
the pre-migration backup, or by applying a forward fix migration:

1. **Preferred:** restore the backup taken immediately before the
   migration (see Restore above). This returns both schema and data.
2. **Schema-only fix:** write a new migration that reverses the bad
   change (e.g. drop the added column / restore the old default) and
   `npx prisma migrate deploy` it. Never hand-edit the `_prisma_migrations`
   table to pretend a migration did not run.
3. Record the rollback in the release notes with the migration name,
   the backup file used, and the verification query run afterwards.

## What lives where

- `SystemSetting` holds runtime configuration, including `pricing.*`
  (milk rate overrides), `chilling.*` (reconciliation baselines),
  `seller.*` and `gst.rate.*`. Seeded values for `seller.*` are
  **SAMPLE / UNVERIFIED** placeholders — replace them with the real
  registered seller details before any live invoice is issued.
- `PricingVersion` (version 1) is the versioned record of the pricing
  parameters; `MilkCollectionRecord.pricingVersion` records which version
  priced each collection.
- `InventoryMovement` is the append-only stock ledger; closing balances
  are derived from it (opening + inward − outward), never stored from a
  client-supplied value.
