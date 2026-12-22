#!/usr/bin/env bash
# restore_postgres.sh — restore a pg_dump backup into a PostgreSQL database.
#
# Usage:
#   ./scripts/restore_postgres.sh <backup.dump> <target-database>
#   # e.g. restore to a SCRATCH database for verification (the normal use):
#   ./scripts/restore_postgres.sh backups/dairyos_prod_20261220-103000.dump dairyos_restore_test
#   # or, against the Docker Compose stack:
#   ./scripts/restore_postgres.sh --compose backups/dairyos_prod_20261220-103000.dump dairyos_restore_test
#
# Environment:
#   POSTGRES_USER  (default: dairy_admin)
#   POSTGRES_HOST  (default: localhost; ignored with --compose)
#   POSTGRES_PORT  (default: 5432; ignored with --compose)
#   PGPASSWORD     (export it, or use ~/.pgpass — never hard-code it here)
#
# *** CONFIRMATION GUARD — READ THIS ***
# Restoring into the LIVE database (dairyos_prod, or whatever POSTGRES_DB
# is) DESTROYS the current data in that database: pg_restore -c drops and
# recreates every object in the dump. This script therefore:
#   1. Refuses to restore into the live database name unless the operator
#      passes --force-live AND types the live database name back at the
#      prompt. There is no silent path to a live restore.
#   2. Always requires an explicit, typed confirmation naming the target
#      database, even for scratch databases.
#   3. When restoring live, tells the operator to stop the api service
#      first so nothing writes mid-restore.
# The normal, safe use is restoring to a scratch database
# (dairyos_restore_test) to verify a backup — see docs/POSTGRES_REHEARSAL.md.
#
# This script is syntax-checked only in this VM (no Docker/Postgres here).
# Run the full rehearsal in docs/POSTGRES_REHEARSAL.md before first use.

set -euo pipefail

cd "$(dirname "$0")/.."

COMPOSE_MODE=false
FORCE_LIVE=false
ARGS=()
for arg in "$@"; do
  case "$arg" in
    --compose) COMPOSE_MODE=true ;;
    --force-live) FORCE_LIVE=true ;;
    *) ARGS+=("$arg") ;;
  esac
done

if [[ "${#ARGS[@]}" -ne 2 ]]; then
  echo "Usage: $0 [--compose] [--force-live] <backup.dump> <target-database>" >&2
  echo "  <backup.dump>       pg_dump custom-format file (from scripts/backup_postgres.sh)" >&2
  echo "  <target-database>   database to restore INTO (created if missing)" >&2
  echo "  --force-live        required (plus a typed confirmation) to restore into the live DB" >&2
  exit 1
fi

BACKUP_FILE="${ARGS[0]}"
TARGET_DB="${ARGS[1]}"

POSTGRES_USER="${POSTGRES_USER:-dairy_admin}"
POSTGRES_HOST="${POSTGRES_HOST:-localhost}"
POSTGRES_PORT="${POSTGRES_PORT:-5432}"
LIVE_DB="${POSTGRES_DB:-dairyos_prod}"

if [[ ! -f "$BACKUP_FILE" ]]; then
  echo "ERROR: backup file not found: $BACKUP_FILE" >&2
  exit 1
fi

# --- Confirmation guard ----------------------------------------------------
if [[ "$TARGET_DB" == "$LIVE_DB" ]]; then
  echo "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!" >&2
  echo "!! You are about to restore into the LIVE database '$LIVE_DB'." >&2
  echo "!! This DESTROYS the current data in that database." >&2
  echo "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!" >&2
  if [[ "$FORCE_LIVE" != true ]]; then
    echo "Refused: restoring into the live database requires --force-live." >&2
    echo "If this is really what you mean, re-run with --force-live and type" >&2
    echo "the database name at the prompt. Otherwise restore into a scratch" >&2
    echo "database (e.g. dairyos_restore_test) instead." >&2
    exit 1
  fi
  echo "Stop the api service FIRST so nothing writes mid-restore:" >&2
  echo "  docker compose -f docker-compose.yml -f docker-compose.postgres.yml --profile postgres stop api" >&2
  echo ""
  read -r -p "Type the live database name ('$LIVE_DB') to confirm, or anything else to abort: " CONFIRM
  if [[ "$CONFIRM" != "$LIVE_DB" ]]; then
    echo "Aborted: confirmation did not match. Nothing was restored." >&2
    exit 1
  fi
else
  echo "Restoring backup '$BACKUP_FILE' into database '$TARGET_DB'."
  echo "(This is not the live database '$LIVE_DB'.)"
  read -r -p "Type the target database name ('$TARGET_DB') to confirm: " CONFIRM
  if [[ "$CONFIRM" != "$TARGET_DB" ]]; then
    echo "Aborted: confirmation did not match. Nothing was restored." >&2
    exit 1
  fi
fi

# --- Restore ---------------------------------------------------------------
if [[ "$COMPOSE_MODE" == true ]]; then
  COMPOSE="docker compose -f docker-compose.yml -f docker-compose.postgres.yml --profile postgres"
  # Create the target database if it does not exist yet.
  $COMPOSE exec -T postgres psql -U "$POSTGRES_USER" -d postgres -tc \
    "SELECT 1 FROM pg_database WHERE datname = '$TARGET_DB'" | grep -q 1 \
    || $COMPOSE exec -T postgres createdb -U "$POSTGRES_USER" "$TARGET_DB"
  # -c drops objects before recreating them; --if-exists silences errors
  # for objects that do not exist yet. The dump is streamed in via stdin
  # so the file never has to be copied into the container.
  $COMPOSE exec -T postgres pg_restore -U "$POSTGRES_USER" -d "$TARGET_DB" -c --if-exists < "$BACKUP_FILE"
else
  if [[ -z "${PGPASSWORD:-}" && ! -f ~/.pgpass ]]; then
    echo "WARNING: PGPASSWORD is not set and no ~/.pgpass file exists." >&2
    echo "psql/pg_restore will prompt for the password (or fail non-interactively)." >&2
  fi
  psql -h "$POSTGRES_HOST" -p "$POSTGRES_PORT" -U "$POSTGRES_USER" -d postgres -tc \
    "SELECT 1 FROM pg_database WHERE datname = '$TARGET_DB'" | grep -q 1 \
    || createdb -h "$POSTGRES_HOST" -p "$POSTGRES_PORT" -U "$POSTGRES_USER" "$TARGET_DB"
  pg_restore -h "$POSTGRES_HOST" -p "$POSTGRES_PORT" -U "$POSTGRES_USER" -d "$TARGET_DB" -c --if-exists "$BACKUP_FILE"
fi

echo "OK: restore complete into '$TARGET_DB'."
echo "Verify row counts against the source before trusting it:"
echo "  psql -d $TARGET_DB -c \"SELECT 'farmer', count(*) FROM \\\"Farmer\\\" UNION ALL SELECT 'milk_collection', count(*) FROM \\\"MilkCollectionRecord\\\";\""
if [[ "$TARGET_DB" == "$LIVE_DB" ]]; then
  echo "Live restore done — restart the api service:"
  echo "  docker compose -f docker-compose.yml -f docker-compose.postgres.yml --profile postgres start api"
  echo "Then check /ready and /api/v1/health before announcing the service is back."
fi
