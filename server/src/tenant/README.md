# Tenant isolation — Phase 1 (foundation)

Shared-DB multi-tenancy: one database, a `Tenant` registry, `tenantId` on
every tenant-owned model, and a tenant-scoped Prisma client that is the
only way route code may touch tenant-owned data. Later phases build on
this; do not change this contract without updating this file.

## 0. What Phase 1 delivered

- `Tenant` model + `tenantId` on all 39 tenant-owned models
  (`prisma/schema.prisma`), 29 global uniques converted to
  `@@unique([tenantId, <field>])`, `SystemSetting` PK `[tenantId, key]`,
  `PricingVersion` PK `[tenantId, version]`.
- Migration `prisma/migrations/0006_tenant_isolation/` (see §7).
- Tenant resolution middleware + JWT tenant claims + session tenant
  checks (`server/src/middleware/tenant.ts`, `server/src/middleware/auth.ts`).
- The scoped client in this folder (`scoped.ts`) + `getTenantDb` /
  `tenantDb` / `requireTenant`.
- Login / refresh / `/auth/me` tenant scoping (`server/src/routes/auth.ts`).
- CI grep gate `scripts/check_tenant_scoping.sh` (+ `npm run
  check:tenant-scoping`, CI step). **It FAILS until Phase 2 converts the
  routes — that is by design.**

## 1. Tenant resolution order

`resolveTenant` (mounted in `server/src/index.ts` before the `/api/v1`
auth gate, so public routes resolve a tenant too) sets:

```ts
req.tenant = { id, slug, legalName, status }   // TenantContext
req.tenantSpecified = true | false
```

1. **Subdomain** `<slug>.erp.example.com` — `TENANT_BASE_DOMAIN` env
   (default `erp.example.com`). `localhost`, IPs, `*.github.io`, the bare
   base domain, `www`, and multi-label prefixes resolve NO tenant here.
2. **Path prefix** `/t/<slug>/…` — the prefix is stripped from `req.url`
   AND `req.originalUrl`, so existing routes keep working (the auth
   policy matcher reads `originalUrl`; the request logger therefore logs
   the stripped path). `/t/<slug>` with nothing after it becomes `/`.
3. **Fallback** to the default tenant (`slug='default'`).

The tenant is always looked up in the DB (cached 60s, process-local).
**Unknown slug → 404** (`{ success: false, message: 'Tenant not found.' }`),
never a silent default — except when no tenant was specified at all.
If subdomain and path prefix name *different* tenants → 404. If the
Tenant table is missing / unreachable → 503.

## 2. The scoped client — the ONLY data-access path for routes

```ts
import { getTenantDb, tenantDb, requireTenant } from '../tenant';

// Request handlers — ALWAYS this form:
const db = getTenantDb(req);            // throws when resolveTenant did not run
const farmers = await db.farmer.findMany({ where: { status: 'Active' } });

// Non-request flows where the tenant was already verified (token flows,
// scripts, onboarding): tenantDb(tenantId). For unverified ids use the
// async tenantDbChecked(tenantId), which throws on unknown/inactive tenants.
const db = await tenantDbChecked(tenantId);
```

### Contract (enforced in `scoped.ts`, tested in Phase 1)

| Operation | Behaviour |
|---|---|
| `findMany` / `findFirst` / `findFirstOrThrow` / `count` / `aggregate` / `groupBy` | `tenantId` AND-ed into `where` with the caller's filter. |
| `findUnique` / `findUniqueOrThrow` | Rewritten to `findFirst` / `findFirstOrThrow` with the tenant filter — a bare `{ id }` / `{ email }` is no longer a unique key. Same return shape (one row / null / throw). |
| `create` / `createMany` | `tenantId` auto-filled from context, including nested `create` / `createMany` / `connectOrCreate` writes. |
| `update` / `delete` | Ownership-checked first (scoped read); another tenant's row throws Prisma **P2025** (record not found), never succeeds. NOT atomic — check-then-act is two queries; inside a `$transaction` callback the window only exists for concurrent writers. |
| `updateMany` / `deleteMany` | `where` scoped directly; other tenants' rows are never touched. |
| `upsert` | Ownership-checked; existing → scoped update + re-read, missing → scoped create. Same P2025 rule. |
| `$transaction(cb)` | Callback receives a **scoped** tx client — use `tx` directly, never the outer `db`. |
| `$transaction([op1, op2])` | Only single-step ops. `update` / `delete` / `upsert` inside an array transaction **throw** a clear error (use the callback form). |
| `$queryRaw` / `$queryRawUnsafe` | Allowlisted to the literal `SELECT 1` health probe only; anything else throws. `$executeRaw*` always throws. `$extends` / `$use` throw (they would escape scoping). |

### Rules for callers (Phase 2 — read this before converting a route)

1. **Never import `prisma` in a route.** The CI gate fails the build on
   any `prisma.<model>.` use outside the allowlist (§5).
2. **Never pass a `tenantId` yourself.** Any `tenantId` in `where` /
   `data` is stripped and ignored — including inside `AND` / `OR` /
   `NOT` and nested relation filters. Do NOT pass composite
   `tenantId_<field>` where inputs (e.g. `{ tenantId_email: {...} }`):
   the strip would break them. Use plain `{ id }` / `{ email }` and let
   the wrapper scope it.
3. **Connect relations by `id` (the uuid PK), not by code.** A
   `connect: { farmerCode }` no longer works: `connect` takes a unique
   input, and `farmerCode` alone is no longer unique (the unique is
   `@@unique([tenantId, farmerCode])`). Use `connect: { id }`. (The two
   schema relations resolve through the composite
   `(tenantId, farmerCode)` FK, but only the wrapper's `create`/`update`
   data paths know the tenant — a bare `connect` does not.)
4. **No nested creates of tenant-owned models except through the
   wrapper's `data`.** Nested `create` inside `data` inherits the
   tenant: both tenant-owned relations are composite with `tenantId` in
   their fields (Farmer → collections / bankAccounts), so Prisma fills
   the child's `tenantId` from the parent — and rejects an explicit one
   in a nested create input, so the wrapper deliberately does NOT
   inject it there. **Schema rule for later phases:** any NEW relation
   to a tenant-owned model MUST include `tenantId` in its relation
   fields (composite FK), or nested creates under it will fail loudly
   (missing required `tenantId`) — fail-closed, not a leak.
5. **`Tenant` is unscoped by design** — `tenantDb(...).tenant` passes
   through to the raw delegate. Application code should use the
   `./context` helpers (`getTenantBySlug` / `getTenantById`) instead.
6. **SystemSetting / PricingVersion are per-tenant now.** Their PKs are
   `[tenantId, key]` / `[tenantId, version]` — there is no `id` field.
   Reads/writes must go through the scoped client; a bare
   `findUnique({ where: { key } })` is invalid (use the scoped
   `findUnique`, which rewrites to a scoped `findFirst`).
7. **`update` / `delete` / `upsert` return P2025 for cross-tenant
   targets.** Routes must translate that to **404** (never 403 — no
   existence leak), per checklist §C step 6.

### TypeScript note

`tenantDb()` / `getTenantDb()` are typed as returning `PrismaClient`,
so tsc still enforces the RAW Prisma types at the call site: `create`
data must include `tenantId`, and `findUnique` needs a unique `where`.
That is a typing gap, not a runtime gap — at runtime the wrapper
strips any caller-supplied `tenantId` and re-fills it from context, so
a wrong value cannot leak. Until a later phase introduces a mapped
`TenantDb` type that makes `tenantId` optional in `data`, route code
must:

- pass `tenantId` explicitly in `create` data (use the context tenant:
  `req.tenant.id` or the owning row's `tenantId`), and
- use `findFirst` (not `findUnique`) for lookups by a field that is no
  longer unique on its own (`email`, `farmerCode`, `sku`, …) — the
  wrapper scopes it to the tenant, so it returns the same single row —
  or use a composite-unique `where` on the RAW client (not the wrapper).

## 3. JWT + session tenant checks

- `AuthenticatedUser` gained `tenantId?: string`. `setSessionCookie`
  signs it into the JWT (spread from the user object — every
  `sessionUserFor`-style constructor must set it).
- `resolveSession` (middleware/auth.ts), after loading the DB user:
  - the resolved tenant MUST equal the token's tenant — even when the
    request named no tenant (it then resolved to the default tenant,
    which only matches a default-tenant token). A token can never be
    used on another tenant's URL;
  - token `tenantId` ≠ `user.tenantId` → generic 401;
  - token's tenant missing or not `Active` → generic 401.
  - The no-DB-row fallback (server-signed service/test tokens) is
    preserved, extended with the same tenant checks.
- **Transition rule:** tokens issued before Phase 1 carry no `tenantId`.
  They are accepted ONLY until expiry (max 8h) and ONLY when the request
  resolves to the default tenant AND the DB user belongs to the default
  tenant. A pre-Phase-1 token can never authorise a named tenant.
- Error messages never name the other tenant (generic 401s).
- **Cookie paths follow the tenant prefix.** The session cookie is set
  with `Path=/t/<slug>/api/v1` (refresh: `/t/<slug>/api/v1/auth`) when
  the request arrived via a path prefix — a `Path=/api/v1` cookie is
  NOT sent by browsers on `/t/<slug>/api/v1/...` requests, so the
  prefixed login would otherwise never produce a working session.
  Default-tenant requests keep the historical `/api/v1` path (existing
  sessions unaffected); subdomain tenants need no prefix (their cookie
  is already host-scoped). The JWT's tenant remains the authority
  server-side; the path only controls which requests carry the cookie.
  (Logout clears the cookie at the request's prefix; a cookie surviving
  at another prefix is harmless because logout revokes its `jti`.)

## 4. Auth routes (`server/src/routes/auth.ts` only)

- **Login:** resolves the tenant first (`requireTenant(req)`), then
  finds the user by `@@unique([tenantId, email])` via the scoped
  client. Wrong-tenant email → generic `Invalid email or password.`
  Lockout is still per email+IP (see §6 caveat) and
  `registerFailedLogin` now takes the tenant id so the failure counter
  only touches the row in this tenant. Response includes
  `tenant: { id, slug, legalName }`.
- **Refresh:** the token is looked up by its SHA-256 hash (cross-tenant
  by necessity — §5), then the token's tenant must match an explicitly
  named request tenant, must be `Active`, and the token's user must
  belong to that tenant. Rotation runs in a scoped transaction.
- **`/auth/me`:** returns `tenant: { id, slug, legalName }` alongside
  the user.
- **Password reset:** request is tenant-scoped (only a user in the
  resolved tenant gets a token). The reset itself looks the token up by
  hash (§5) and refuses when the request explicitly named another
  tenant. Lockout / MFA / revocation behaviour is unchanged.

## 5. The two sanctioned raw-Prisma uses (CI gate allowlist)

`scripts/check_tenant_scoping.sh` allowlists exactly two files:

- `routes/health.ts` — `prisma.$queryRaw\`SELECT 1\`` liveness probe.
- `routes/auth.ts` — `prisma.refreshToken.findFirst`,
  `prisma.passwordResetToken.findFirst`,
  `prisma.refreshToken.updateMany` (signed-out logout only). These look
  tokens up by their SHA-256 hash: possession of the hash IS the
  credential, the tenant is unknown until the token is loaded, and the
  reset link carries no tenant. Each lookup is followed by a
  tenant-consistency check (see §4). **Do not add to this allowlist
  without a tenant-consistency check and a note here.**

Everything else in `server/src/routes/` must use the scoped client.

## 6. Known caveats / Phase 2 must-do list

1. **Gate currently FAILS by design** (30 route files still use raw
   prisma; only `auth.ts` + `health.ts` pass). Phase 2 must convert
   every route to `getTenantDb(req)` and make the gate pass. Do not
   weaken the gate.
2. **`npx tsc --noEmit` currently fails on Phase 2-owned files** (the
   schema change makes `findUnique({ email })` etc. invalid and every
   `create` misses `tenantId`). Phase 1 files are clean; the full-repo
   errors are confined to unconverted routes + `prisma/seed.ts` +
   `scripts/*`. Phase 2 must clear them by converting the routes.
3. **Seed is NOT tenant-aware** and will fail at runtime until Phase 2
   makes it tenant-aware (do not run the full test suite before that).
4. **Login lockout is per email+IP, not per tenant.** A lock earned on
   tenant A blocks the same email+IP on tenant B for 15 minutes
   (availability effect only, no data leak). Preserved deliberately —
   Phase 3 may scope the lockout key by tenant.
5. **Tenant cache is 60s, process-local.** Suspending a tenant (or
   creating a slug) takes up to 60s to be honoured per process.
6. **Nested `connect` by code is gone** (rule 3, §2) — routes that
   connect by `farmerCode` / `sku` / etc. must switch to `id`.
7. **`PortalAccessRequest`'s partial unique index
   (`farmerCode` WHERE `status='Pending'`) is NOT tenant-scoped** — it
   predates Phase 1 and the task did not list it. Phase 3 should decide
   whether "one Pending request per farmer" is per tenant.
8. **Residual `DEFAULT` on `tenantId` in the live DB** (see §7) — inert
   because the wrapper always supplies `tenantId`, but a raw-prisma
   write that omitted it would silently land in the default tenant.
   The gate (§5) is the enforcement; the DEFAULT can be dropped on
   Postgres with `ALTER TABLE … ALTER COLUMN tenantId DROP DEFAULT`.
9. **`update` / `delete` / `upsert` are check-then-act, not atomic**
   (§2). If a future route needs atomic cross-checks, do it inside a
   scoped `$transaction` callback.
10. **No Postgres verification on this VM** (no Docker/Postgres). The
    migration was verified on SQLite only; the Postgres migration must
    be generated from the schema per `docs/DATABASE.md` and rehearsed
    per `docs/POSTGRES_REHEARSAL.md` before any production cutover.

## 7. Migration notes (`0006_tenant_isolation`)

- **Default tenant:** id `00000000-0000-0000-0000-000000000001`,
  slug `default`, legalName `Default Tenant`, status `Active`. Inserted
  FIRST in the migration; every pre-existing row backfills to it.
- **Backfill behaviour:** every `tenantId` column carries
  `DEFAULT '<fixed-id>'` in the SQL only (the Prisma schema declares NO
  default). Verified on a copy of `prisma/local.db` (1,264 rows, 39
  tables): row counts unchanged, every row carries the default
  `tenantId`, `PRAGMA foreign_key_check` clean, integrity `ok`.
  `migrate diff` after applying shows the residual DEFAULT as the ONLY
  drift vs the schema (see caveat 8).
- **Portability:** standard DDL only, no SQLite-only statements, no
  column dropped. The FK parent (`Farmer`) is altered in place and
  never dropped; only pure child tables (`BankAccount`,
  `MilkCollectionRecord` — their FK definition changes to the composite
  `(tenantId, farmerId)`) and the two unreferenced PK-change tables
  (`SystemSetting`, `PricingVersion`) are rebuilt. The `DATETIME` type
  names in the four rebuilds are SQLite spellings — generate the
  Postgres migration from the schema instead of applying this file
  verbatim (`docs/DATABASE.md`).
- **Pre-existing condition found (NOT caused by this migration):**
  the live `local.db` has `0005_gst_portal_numbers` recorded in
  `_prisma_migrations` with `finished_at = NULL` (its 5 columns ARE
  present — it was partially applied and left unfinished). `migrate
  deploy` on a copy therefore tried to re-apply 0005 first and failed
  with `duplicate column name: ewayBillNo`. The copy was fixed with
  `prisma migrate resolve --applied 0005_gst_portal_numbers` (copy
  only). **Phase 5 must resolve 0005 on the live `local.db` the same
  way before applying 0006 to it.** The live `local.db` was NOT
  modified in this phase.
- **Rollback:** restore the pre-migration backup (Prisma Migrate has no
  `migrate down`). A failed `migrate deploy` leaves partial state —
  always test on a copy first.

## 8. Files owned by Phase 1

- `prisma/schema.prisma`, `prisma/migrations/0006_tenant_isolation/`
- `server/src/tenant/` (`context.ts`, `scoped.ts`, `index.ts`, this README)
- `server/src/middleware/auth.ts` (JWT + session tenant checks only)
- `server/src/middleware/tenant.ts`
- `server/src/index.ts` (middleware mount only)
- `server/src/routes/auth.ts` (login/refresh/me tenant scoping only)
- `scripts/check_tenant_scoping.sh`, `package.json` (`check:tenant-scoping`),
  `.github/workflows/ci.yml` (gate step only)

## 9. Environment

- `TENANT_BASE_DOMAIN` — base domain for subdomain resolution
  (default `erp.example.com`). Dev / no-DNS customers use the
  `/t/<slug>/` path prefix instead.
- No other new env vars. Demo password `ABCD123` unchanged; no
  deployment, payment, or theme changes in this phase.
