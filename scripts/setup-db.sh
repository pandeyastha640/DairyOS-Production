#!/usr/bin/env bash
# setup-db.sh — the single idempotent database setup entry point.
#
# Usage:
#   npm run setup:db
#   # or directly:
#   ./scripts/setup-db.sh
#
# What it does, in order:
#   1. `npx prisma generate` (Prisma client from prisma/schema.prisma).
#   2. Detects the state of the database at DATABASE_URL and brings its
#      schema up to date through the committed migrations
#      (prisma/migrations/0001_init … 0006_tenant_isolation):
#        - Fresh database (no tables at all): plain `migrate deploy`
#          applies 0001–0006.
#        - Database with migration history: plain `migrate deploy`
#          applies whatever is pending (usually nothing).
#        - Database built earlier with `prisma db push` (tables + data
#          exist, but NO `_prisma_migrations` history — e.g. a Codespace
#          created before migrations existed): `migrate deploy` alone
#          FAILS here with P3005 ("The database schema is not empty"),
#          because it would try to apply 0001_init first and CREATE
#          TABLEs that already exist. The script baselines instead:
#          it verifies the database is a pre-tenant, db-push-built
#          database (expected tables present, no Tenant table, no
#          migration history, no tenantId column yet), marks
#          0001–0005 as already applied
#          (`prisma migrate resolve --applied …`), then runs
#          `migrate deploy`, which applies ONLY 0006_tenant_isolation.
#          Migration 0006 inserts the default tenant FIRST and adds
#          every tenantId column with
#          DEFAULT '00000000-0000-0000-0000-000000000001', so every
#          pre-existing row is backfilled to the default tenant.
#          Row counts are unchanged; no data is deleted or rewritten.
#   3. `npm run seed` (demo data). On a database that already holds
#      demo rows, the seed refuses with "the default tenant already
#      has data" — that is the seed guard working as designed, and the
#      script treats it as success (nothing to seed).
#
# SAFETY — this script NEVER:
#   - runs `prisma db push --force-reset`, `migrate reset`, or any
#     command with `--accept-data-loss` (none of those appear here);
#   - drops a table/column or deletes a row;
#   - guesses. If the database is in a state the script does not
#     recognise (e.g. a Tenant table already exists without migration
#     history, a half-applied migration, a provider it does not know),
#     it stops with a clear message and prints what it saw.
#
# Idempotent: running it again on an up-to-date database is a no-op
# (deploy applies nothing, seed reports data already present).
#
# Postgres note: the baseline step is the same shape on Postgres
# (`migrate resolve --applied` for the migrations already reflected
# in the schema, then `migrate deploy`), but it has NOT been tested
# against Postgres — migration 0006 has never been applied to a
# Postgres database (G4 gate still open). Do not claim Postgres
# verification for this script. See docs/DATABASE.md.
#
# Node note: this repo pins node >=20.19.0 <21.0.0 (package.json
# "engines"); concurrently@10.0.6 warns it wants node >=22 on
# Codespaces (node v20.19.2) — that warning is expected and harmless
# for this script; do not "fix" it by changing the pin.
#
# Verified end-to-end 2026-12-25 against a reproduced db-push-built
# SQLite database (pre-tenant schema at 9df6d32, db push + seed:
# 52 cattle, 32 farmers, 16 sales orders, 6 users, no _prisma_migrations,
# no Tenant table) and against a fresh database. Observed Prisma 6.19
# strings this script matches: `migrate status` on a db-push-built DB
# exits 1 listing ALL migrations as "not yet been applied" (it does
# NOT report P3005 — only `migrate deploy` does, before applying
# anything); on a not-yet-created SQLite file, status exits 1 with
# P1003. Recovery run: exit 0, all 16 tables' row counts identical
# before/after, 0 rows off the default tenant, Tenant row present,
# 0001–0006 applied, CEO login works. Fresh run: exit 0, seed creates
# the demo data, CEO login works. Re-running setup:db on an up-to-date
# database is a no-op (exit 0). Do not "fix" these strings from the
# docs alone — re-verify against a real run first.

set -euo pipefail

cd "$(dirname "$0")/.."

# Migrations that a db-push-built database already reflects, in order.
# 0006_tenant_isolation is NOT in this list: it is the one migration
# the baseline path still needs to apply.
BASELINE_MIGRATIONS=(
  0001_init
  0002_farmer_registration
  0003_bank_accounts
  0004_portal_access_requests
  0005_gst_portal_numbers
)

DEFAULT_TENANT_ID='00000000-0000-0000-0000-000000000001'

say() { printf '%s\n' "$*"; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

# --- 0. Guards ---------------------------------------------------------------
if [[ "${NODE_ENV:-}" == "production" ]]; then
  die "Refusing to run with NODE_ENV=production. setup:db seeds demo data and is for local/dev databases only."
fi
if [[ -z "${DATABASE_URL:-}" && ! -f .env ]]; then
  die "No DATABASE_URL is set and no .env file exists. Copy the template first: cp .env.example .env"
fi

# Effective DATABASE_URL, for the probe dialect only. The probe itself
# lives in scripts/probe-db-state.ts (run via tsx): `prisma db execute`
# cannot be used for it — it prints only "Script executed
# successfully." and never shows SELECT results, so a marker SELECT
# can never be grepped, and bare `db execute` without --url/--schema
# is rejected by Prisma 6.19. The probe script uses the generated
# Prisma client ($queryRaw) and is read-only.
EFFECTIVE_DATABASE_URL="${DATABASE_URL:-}"
if [[ -z "$EFFECTIVE_DATABASE_URL" && -f .env ]]; then
  EFFECTIVE_DATABASE_URL="$(grep -E '^DATABASE_URL=' .env | tail -n 1 | cut -d= -f2- | tr -d '"' | tr -d "'")"
fi
case "$EFFECTIVE_DATABASE_URL" in
  file:*|postgresql://*|postgres://*) ;;
  *)
    die "Unrecognised DATABASE_URL scheme ('${EFFECTIVE_DATABASE_URL%%:*}'). This script supports SQLite (file:…) and PostgreSQL (postgresql://…) only. Stopping instead of guessing."
    ;;
esac

# --- 1. Prisma client --------------------------------------------------------
say "==> prisma generate"
npx prisma generate

# --- 2. Detect the database state --------------------------------------------
# Observed Prisma 6.19 behaviour (verified 2026-12-25 against a
# reproduced db-push-built SQLite database — do NOT "fix" this from
# the docs alone):
#   * `migrate status` does NOT report P3005. On a database with
#     tables but no migration history it exits 1 listing ALL
#     migrations as "not yet been applied" — the same listing a
#     fresh database shows. Status alone cannot tell those apart.
#   * `migrate deploy` DOES report P3005 on such a database, before
#     applying anything, so a deploy that fails with P3005 has
#     changed nothing and is safe to retry after baselining.
# So: a status P3005 (some versions) or the all-unapplied listing
# both mean "run the probe to disambiguate"; the probe
# (scripts/probe-db-state.ts) is the only thing that decides
# whether baselining is safe.
say "==> prisma migrate status"
set +e
STATUS_OUTPUT="$(npx prisma migrate status 2>&1)"
STATUS_CODE=$?
set -e

NEEDS_BASELINE=false
PROBE_DONE=false
PROBE_OUTPUT=""
PROBE_CODE=0
if printf '%s' "$STATUS_OUTPUT" | grep -q "P3005\|database schema is not empty"; then
  say "Database has tables but no migration history (P3005) — this is the db-push-built case; baselining is required."
  NEEDS_BASELINE=true
elif [[ $STATUS_CODE -ne 0 ]] && printf '%s' "$STATUS_OUTPUT" | grep -q "have not yet been applied" && printf '%s' "$STATUS_OUTPUT" | grep -q "0001_init"; then
  say "All migrations show as not yet applied — this is either a fresh database or a db-push-built one. Probing to tell them apart…"
  set +e
  PROBE_OUTPUT="$(npx tsx scripts/probe-db-state.ts 2>&1)"
  PROBE_CODE=$?
  set -e
  PROBE_DONE=true
  if [[ $PROBE_CODE -eq 0 ]] && printf '%s' "$PROBE_OUTPUT" | grep -q "SETUPDB_PRE_TENANT_DB"; then
    say "Probe: pre-tenant db-push-built database. Baselining is required."
    NEEDS_BASELINE=true
  else
    say "Probe: not a pre-tenant database (fresh database, or migration history exists). Proceeding to plain deploy."
  fi
elif printf '%s' "$STATUS_OUTPUT" | grep -q "P1003"; then
  # Observed 2026-12-25: on a SQLite database whose FILE does not
  # exist yet, status exits 1 with P1003 ("Database does not exist").
  # For a file: URL that IS the fresh-database case — deploy creates
  # the file and applies 0001–0006. For a non-SQLite URL it is a real
  # misconfiguration: the database must be created first.
  if [[ "$EFFECTIVE_DATABASE_URL" == file:* ]]; then
    say "Database file does not exist yet (P1003) — fresh SQLite database. Proceeding to plain deploy, which will create it."
  else
    printf '%s\n' "$STATUS_OUTPUT" >&2
    die "Database does not exist (P1003) and this is not a SQLite file: URL. Create the database first, then re-run setup:db."
  fi
elif [[ $STATUS_CODE -ne 0 ]]; then
  printf '%s\n' "$STATUS_OUTPUT" >&2
  die "Unrecognised database state: 'prisma migrate status' exited $STATUS_CODE. Stopping — inspect the output above and do not guess."
fi

# --- 3a. Baseline path: verify, then mark 0001–0005 applied ------------------
if [[ "$NEEDS_BASELINE" == true ]]; then
  if [[ "$PROBE_DONE" == true ]]; then
    say "Probe already verified this database in step 2 — skipping re-probe."
  else
    say "==> Verifying this is a pre-tenant db-push-built database (expected tables present, no Tenant table, no migration history, no tenantId column yet)…"
    set +e
    PROBE_OUTPUT="$(npx tsx scripts/probe-db-state.ts 2>&1)"
    PROBE_CODE=$?
    set -e
    if [[ $PROBE_CODE -ne 0 ]] || ! printf '%s' "$PROBE_OUTPUT" | grep -q "SETUPDB_PRE_TENANT_DB"; then
      printf '%s\n' "$PROBE_OUTPUT" >&2
      die "Verification failed: this database has tables but no migration history, and it does NOT look like the expected pre-tenant db-push-built database (probe exit $PROBE_CODE, marker not found). Refusing to baseline — baselining the wrong schema would mark migrations applied that never ran. Inspect the probe output above; if the database already has a Tenant table or tenantId columns, it was built from the current schema and needs a human decision, not a baseline."
    fi
  fi
  say "Verified: pre-tenant db-push-built database. Marking 0001–0005 as already applied (this records history only — it changes no tables and deletes no rows)…"
  for migration in "${BASELINE_MIGRATIONS[@]}"; do
    say "  --applied $migration"
    npx prisma migrate resolve --applied "$migration"
  done
fi

# --- 3b. Apply pending migrations ---------------------------------------------
# Fresh DB: applies 0001–0006. Database with history: applies whatever
# is pending (usually nothing). Baselines DB: applies ONLY 0006.
say "==> prisma migrate deploy"
set +e
DEPLOY_OUTPUT="$(npx prisma migrate deploy 2>&1)"
DEPLOY_CODE=$?
set -e
if [[ $DEPLOY_CODE -ne 0 ]]; then
  if printf '%s' "$DEPLOY_OUTPUT" | grep -q "P3005\|database schema is not empty"; then
    if [[ "$NEEDS_BASELINE" == true ]]; then
      printf '%s\n' "$DEPLOY_OUTPUT" >&2
      die "migrate deploy still reports P3005 after baselining 0001–0005. Something is wrong with the migration history — stopping. Do not re-run with --force-reset; report the output above."
    fi
    # Status did not surface P3005 but deploy did: run the baseline
    # path now (deploy changed nothing — P3005 fires before applying).
    say "migrate deploy reports P3005 (tables exist, no migration history) — running the baseline path and retrying deploy."
    NEEDS_BASELINE=true
    say "==> Verifying this is a pre-tenant db-push-built database (expected tables present, no Tenant table, no migration history, no tenantId column yet)…"
    set +e
    PROBE_OUTPUT="$(npx tsx scripts/probe-db-state.ts 2>&1)"
    PROBE_CODE=$?
    set -e
    if [[ $PROBE_CODE -ne 0 ]] || ! printf '%s' "$PROBE_OUTPUT" | grep -q "SETUPDB_PRE_TENANT_DB"; then
      printf '%s\n' "$PROBE_OUTPUT" >&2
      die "Verification failed: this database has tables but no migration history, and it does NOT look like the expected pre-tenant db-push-built database (probe exit $PROBE_CODE, marker not found). Refusing to baseline — baselining the wrong schema would mark migrations applied that never ran."
    fi
    say "Verified: pre-tenant db-push-built database. Marking 0001–0005 as already applied (this records history only — it changes no tables and deletes no rows)…"
    for migration in "${BASELINE_MIGRATIONS[@]}"; do
      say "  --applied $migration"
      npx prisma migrate resolve --applied "$migration"
    done
    say "==> prisma migrate deploy (retry — should apply only 0006_tenant_isolation)"
    npx prisma migrate deploy
  else
    printf '%s\n' "$DEPLOY_OUTPUT" >&2
    die "migrate deploy failed (exit $DEPLOY_CODE) without reporting P3005. Stopping — inspect the output above."
  fi
fi

# --- 4. Confirm the history is now clean --------------------------------------
say "==> prisma migrate status (confirm)"
npx prisma migrate status

# --- 5. Seed -------------------------------------------------------------------
# On a database that already holds demo rows, the seed refuses with
# "the default tenant already has data in this database" — that is the
# seed guard working as designed, not a failure: the demo data is
# already there, so there is nothing to seed.
say "==> npm run seed"
set +e
SEED_OUTPUT="$(npm run seed 2>&1)"
SEED_CODE=$?
set -e
if [[ $SEED_CODE -ne 0 ]]; then
  if printf '%s' "$SEED_OUTPUT" | grep -q "already has data in this database"; then
    say "Seed skipped: the default tenant already has data (demo rows already present). Nothing to seed."
  else
    printf '%s\n' "$SEED_OUTPUT" >&2
    die "Seed failed (exit $SEED_CODE). Inspect the output above."
  fi
fi

say ""
say "setup:db OK — database is on the committed migrations, demo data is present."
say "Default tenant id: $DEFAULT_TENANT_ID"
say "Start the servers with: npm run server (terminal 1) and npm run dev (terminal 2), then log in at http://localhost:3000"
