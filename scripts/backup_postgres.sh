#!/usr/bin/env bash
# backup_postgres.sh — logical backup of the production PostgreSQL database.
#
# Usage:
#   ./scripts/backup_postgres.sh
#   # or, against the Docker Compose stack (uses the running container):
#   ./scripts/backup_postgres.sh --compose
#
# Environment (all read from the environment / .env.production — never
# hard-code a password in this script or in a command line):
#   POSTGRES_USER      (default: dairy_admin)
#   POSTGRES_DB        (default: dairyos_prod)
#   POSTGRES_HOST      (default: localhost; ignored with --compose)
#   POSTGRES_PORT      (default: 5432; ignored with --compose)
#   PGPASSWORD         (preferred: export it, or use a ~/.pgpass file)
#   BACKUP_DIR         (default: ./backups)
#   BACKUP_RETENTION_DAYS (default: 30 — backups older than this are deleted)
#
# Output: $BACKUP_DIR/dairyos_prod_YYYYMMDD-HHMMSS.dump (custom format,
# -F c). Custom format is required for pg_restore with parallel jobs and
# selective restore; a plain-SQL dump cannot be restored selectively.
#
# Retention: this script deletes local backups older than
# BACKUP_RETENTION_DAYS. That is LOCAL retention only — it is not a backup
# strategy. Copy every backup off the host (object storage / a second
# machine) before relying on it; a backup that lives only on the database
# host is lost with the host. Verify every backup by restoring it to a
# scratch database (docs/POSTGRES_REHEARSAL.md) — an untested backup is
# not a backup.
#
# This script is syntax-checked only in this VM (no Docker/Postgres here).
# Run the full rehearsal in docs/POSTGRES_REHEARSAL.md before first use.

set -euo pipefail

cd "$(dirname "$0")/.."

COMPOSE_MODE=false
if [[ "${1:-}" == "--compose" ]]; then
  COMPOSE_MODE=true
fi

POSTGRES_USER="${POSTGRES_USER:-dairy_admin}"
POSTGRES_DB="${POSTGRES_DB:-dairyos_prod}"
POSTGRES_HOST="${POSTGRES_HOST:-localhost}"
POSTGRES_PORT="${POSTGRES_PORT:-5432}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
BACKUP_RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}"

mkdir -p "$BACKUP_DIR"

TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_FILE="$BACKUP_DIR/${POSTGRES_DB}_${TIMESTAMP}.dump"

echo "Backing up database '$POSTGRES_DB' to $BACKUP_FILE ..."

if [[ "$COMPOSE_MODE" == true ]]; then
  # pg_dump runs inside the postgres container, so no host credentials or
  # network exposure are needed. The dump is written to stdout and saved
  # on the host; --clean is NOT used (restore decides what to drop).
  docker compose -f docker-compose.yml -f docker-compose.postgres.yml --profile postgres \
    exec -T postgres pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -F c > "$BACKUP_FILE"
else
  if [[ -z "${PGPASSWORD:-}" && ! -f ~/.pgpass ]]; then
    echo "WARNING: PGPASSWORD is not set and no ~/.pgpass file exists." >&2
    echo "pg_dump will prompt for the password (or fail non-interactively)." >&2
    echo "Prefer: export PGPASSWORD='<password>' (never commit it) or use ~/.pgpass." >&2
  fi
  pg_dump -h "$POSTGRES_HOST" -p "$POSTGRES_PORT" -U "$POSTGRES_USER" -d "$POSTGRES_DB" -F c -f "$BACKUP_FILE"
fi

# Sanity check: a zero-byte or missing file is not a backup.
if [[ ! -s "$BACKUP_FILE" ]]; then
  echo "ERROR: backup file is empty or missing: $BACKUP_FILE" >&2
  exit 1
fi

echo "OK: backup written: $BACKUP_FILE ($(du -h "$BACKUP_FILE" | cut -f1))"
echo "Next: copy it off this host, then verify it restores (docs/POSTGRES_REHEARSAL.md)."

# Local retention — delete backups older than BACKUP_RETENTION_DAYS.
# This only prunes the local directory; off-site copies are untouched.
echo "Pruning local backups older than ${BACKUP_RETENTION_DAYS} days ..."
find "$BACKUP_DIR" -maxdepth 1 -name "${POSTGRES_DB}_*.dump" -type f -mtime +"$BACKUP_RETENTION_DAYS" -print -delete || true
echo "Done."
