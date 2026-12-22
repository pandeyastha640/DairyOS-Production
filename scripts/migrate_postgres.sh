#!/usr/bin/env bash
# migrate_postgres.sh — apply Prisma migrations to the PostgreSQL database.
#
# Usage:
#   DATABASE_URL="postgresql://dairy_admin:<password>@localhost:5432/dairyos_prod?schema=public" \
#     ./scripts/migrate_postgres.sh
#   # or, with the Docker Compose stack running:
#   ./scripts/migrate_postgres.sh --compose
#
# What it does:
#   1. Refuses to run unless DATABASE_URL points at a postgresql:// URL
#      (never run this against the SQLite dev database).
#   2. Refuses to run if prisma/schema.prisma still declares the SQLite
#      provider (the production provider switch is a deliberate, reviewed
#      step — see docs/DATABASE.md).
#   3. Runs `npx prisma migrate deploy` (applies pending migrations only;
#      never creates or edits migration files — that is `migrate dev`).
#
# Safety: take a backup FIRST (scripts/backup_postgres.sh). `migrate deploy`
# is forward-only; there is no automatic migrate-down. Rollback = restore
# the pre-migration backup (docs/DATABASE.md §5) or a forward fix migration.
#
# This script is syntax-checked only in this VM (no Docker/Postgres here).
# Run the full rehearsal in docs/POSTGRES_REHEARSAL.md before first use.

set -euo pipefail

cd "$(dirname "$0")/.."

COMPOSE_MODE=false
if [[ "${1:-}" == "--compose" ]]; then
  COMPOSE_MODE=true
fi

# --- 1. DATABASE_URL must be a Postgres URL -------------------------------
if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "ERROR: DATABASE_URL is not set." >&2
  echo "Set it to the Postgres URL, e.g.:" >&2
  echo '  DATABASE_URL="postgresql://dairy_admin:<password>@localhost:5432/dairyos_prod?schema=public"' >&2
  echo "Or run with --compose to read it from the running stack." >&2
  exit 1
fi

case "$DATABASE_URL" in
  postgresql://*|postgres://*)
    ;;
  *)
    echo "ERROR: DATABASE_URL does not look like a Postgres URL: it starts with '${DATABASE_URL%%:*}'." >&2
    echo "Refusing to migrate — this script must never run against SQLite." >&2
    exit 1
    ;;
esac

# --- 2. Schema provider must be postgresql --------------------------------
if grep -qE '^\s*provider\s*=\s*"sqlite"' prisma/schema.prisma; then
  echo "ERROR: prisma/schema.prisma still declares provider = \"sqlite\"." >&2
  echo "Switch the datasource provider to \"postgresql\" first (see docs/DATABASE.md §1)" >&2
  echo "and generate the Postgres migration from the schema. Do NOT apply the" >&2
  echo "SQLite 0001_init/migration.sql to Postgres." >&2
  exit 1
fi

echo "Migrating Postgres database (host: $(echo "$DATABASE_URL" | sed -E 's#^postgres(ql)?://[^@]*@##; s#/.*##')) ..."
echo "WARNING: take a backup first if this database holds live data:"
echo "  ./scripts/backup_postgres.sh"

if [[ "$COMPOSE_MODE" == true ]]; then
  docker compose -f docker-compose.yml -f docker-compose.postgres.yml --profile postgres \
    exec -T api npx prisma migrate deploy
else
  npx prisma migrate deploy
fi

echo "OK: migrations applied. Verify with:"
echo "  npx prisma migrate status   # (or the same command inside the api container)"
