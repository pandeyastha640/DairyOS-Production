#!/usr/bin/env bash
# check_tenant_scoping.sh — CI gate for Phase 1 tenant isolation.
#
# RULE: no file under server/src/routes/ may touch the raw Prisma client.
# Route code must use the tenant-scoped client instead:
#   import { getTenantDb, tenantDb } from '../tenant';
#   const db = getTenantDb(req);          // request handlers
#   const db = tenantDb(tenantId);        // token/CLI flows (tenant verified)
#
# Why: the scoped client (server/src/tenant/scoped.ts) injects `tenantId`
# into every query and strips any client-supplied tenantId. A raw
# `prisma.<model>.` call has no such protection, so one forgotten filter
# leaks another tenant's rows. This gate is the backstop for that.
#
# ALLOWLIST (the only raw-prisma uses in routes, each documented where it
# lives — keep this list minimal; Phase 2 must not grow it):
#   routes/health.ts — prisma.$queryRaw `SELECT 1` liveness probe only.
#     The probe is not data access and is allowlisted explicitly by the
#     wrapper too (server/src/tenant/scoped.ts §f).
#   routes/auth.ts — cross-tenant token-hash lookups only:
#     prisma.refreshToken.findFirst / prisma.passwordResetToken.findFirst /
#     prisma.refreshToken.updateMany. The tokens are SHA-256 hashes of 32
#     random bytes; possession of the hash IS the credential, and the
#     tenant is unknown until the token is loaded (the reset link carries
#     no tenant). Every user/token WRITE in auth.ts goes through the
#     scoped client, and each lookup is followed by a tenant-consistency
#     check. See the comments at those call sites.
#
# The gate scans comments too (deliberately fail-closed): a comment that
# spells out a raw `prisma.<model>.` call fails the gate — reword it.
#
# EXPECTED STATE (Phase 1): this gate FAILS — the other ~30 route files
# still use raw prisma and Phase 2 owns converting them. Do NOT weaken
# the gate to make it pass; Phase 2 must make it pass by converting the
# routes. Exit 0 only when every route file is clean.
set -u

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ROUTES_DIR="$ROOT/server/src/routes"
fail=0

# file -> allowed `prisma....` usages (grep -E pattern, full-match per use).
declare -A ALLOWLIST=(
  ["health.ts"]='prisma\.\$queryRaw'
  ["auth.ts"]='prisma\.refreshToken\.findFirst|prisma\.passwordResetToken\.findFirst|prisma\.refreshToken\.updateMany'
)

for file in "$ROUTES_DIR"/*.ts; do
  base="$(basename "$file")"

  # 1. Raw-client import.
  if grep -Eq "from ['\"]\.\.?/prisma['\"]" "$file"; then
    if [[ ! -v "ALLOWLIST[$base]" ]]; then
      echo "FAIL: $base imports the raw Prisma client — use getTenantDb(req) / tenantDb() from '../tenant' instead"
      fail=1
    fi
  fi

  # 2. Raw-client use: every `prisma.<...>` occurrence must be allowlisted.
  while IFS= read -r usage; do
    [ -z "$usage" ] && continue
    allowed="${ALLOWLIST[$base]:-}"
    if [ -z "$allowed" ] || ! printf '%s' "$usage" | grep -Eq "^($allowed)$"; then
      echo "FAIL: $base uses the raw Prisma client ($usage) — use the tenant-scoped client instead"
      fail=1
    fi
  done < <(grep -oE "prisma\.(\$[a-zA-Z]+|[a-zA-Z]+)(\.[a-zA-Z]+)?" "$file" | sort -u)

  # 3. Never instantiate a client in a route.
  if grep -Eq "new PrismaClient" "$file"; then
    echo "FAIL: $base instantiates PrismaClient directly"
    fail=1
  fi
done

if [ "$fail" -ne 0 ]; then
  echo "check_tenant_scoping: FAILED — raw Prisma use remains in server/src/routes/ (Phase 2 must convert the routes; see server/src/tenant/README.md)."
  exit 1
fi
echo "check_tenant_scoping: PASS — all route files use the tenant-scoped client (allowlist: health.ts, auth.ts)."
exit 0
