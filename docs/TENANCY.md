# Tenancy — multi-company isolation in DairyOS ERP

One deployment serves many companies (tenants) from one shared
database. A tenant is one company: its farmers, collections, money,
settings and users are invisible to every other tenant. This document
is the operator's reference for what is never shared, how isolation
works, and how to back up, restore and host tenants. The contract the
code enforces lives in `server/src/tenant/README.md`; this file is the
human-readable companion to it (checklist §C steps 7–9).

## 1. What is never shared

Everything tenant-owned stays in its own tenant. Never shared between
tenants:

- Farmer PII + bank account / IFSC details
- Milk collections, payments, settlements, allocations
- Pricing (per-tenant `pricing.*` settings + `PricingVersion`)
- GSTIN / FSSAI / seller details + invoice sequences
- Sales orders, WhatsApp orders, distribution
- Inventory / SKU / stock, products, packaging, feed
- Cattle, reproduction / vaccination, feed and vet records
- Audit logs
- IoT device keys / readings
- SHG membership
- Bilona traceability chains
- Auth / reset tokens (refresh tokens, password-reset tokens,
  revoked JTIs)
- **All** `SystemSetting` keys — there is no global setting any more;
  every key is per-tenant (`[tenantId, key]`)

Shared, and only this:

- The `Tenant` registry itself (slug, legal name, GSTIN, status)
- Platform-admin accounts — Admins who belong to the **default**
  tenant and manage tenants (create/list). A tenant's own Admin can
  never create or list another tenant.

Codes restart per tenant: `FARM-001`, SKUs, order numbers and batch
codes are unique only together with `tenantId`, so two tenants may
each have `FARM-001` and the same SKU. The same email may be a
different admin in two tenants (separate rows, separate passwords,
separate MFA).

## 2. How isolation works (the design in 10 lines)

1. Resolution order: subdomain `<slug>.<baseDomain>` → path prefix
   `/t/<slug>/…` → default tenant (`slug='default'`).
2. Unknown slug → 404, never a silent default; subdomain and path
   naming different tenants → 404.
3. The JWT carries `tenantId`; the session check rejects a token used
   on any other tenant's URL (generic 401, no existence leak).
4. The tenant-scoped Prisma client (`server/src/tenant/scoped.ts`) is
   the ONLY query path for route code — it ANDs `tenantId` into every
   read, auto-fills it on every create, and strips any client-supplied
   `tenantId` (including forged ones in request bodies).
5. Cross-tenant `update` / `delete` / `upsert` throw P2025; routes
   translate that to **404, never 403**.
6. Uniques are composite: `@@unique([tenantId, <field>])`;
   `SystemSetting` PK is `[tenantId, key]`, `PricingVersion` PK is
   `[tenantId, version]`.
7. Login / refresh / password-reset are tenant-scoped; reset and
   refresh tokens are looked up by SHA-256 hash and then checked
   against the resolved tenant.
8. The session cookie path follows the `/t/<slug>/` prefix, so a login
   on one tenant's prefix produces a usable session there.
9. CI gate `npm run check:tenant-scoping` fails the build on any raw
   `prisma.<model>.` use in routes outside the two documented
   allowlisted files (health probe; auth token-hash lookups).
10. Test: `npm run test:tenant-isolation` (55 assertions, two tenants
    `acme` + `globex`) — see §5 and `scripts/test_tenant_isolation.ts`.

## 3. MFA first-enrollment flow

MFA is mandatory for non-demo Admin / Finance Manager accounts, but a
freshly onboarded Admin has no session to call `/auth/mfa/setup`
with — login used to return a bare 403 and the account could never
log in at all. The fix is a short-lived, setup-scoped token:

1. Login with the correct password returns **403**
   `mfaSetupRequired: true` plus a `mfaSetupToken` — and **no session
   cookie, no refresh token**.
2. The token is a JWT that lives **at most 10 minutes**, is bound to
   one user in one tenant, and carries **no session claims** (`sub`,
   not `id`; no `name`, no `role`) — the session verifier rejects it
   on every other route (401).
3. It authorises **only** `POST /auth/mfa/setup` and
   `POST /auth/mfa/verify` (Bearer token). It cannot read or write any
   business data, and it cannot be used on another tenant's URL.
4. After setup + a valid TOTP verify, MFA is enabled and the token is
   dead (an already-enrolled account gets nothing from it) — the user
   signs in again with password + TOTP and gets a normal session.
5. A wrong password issues **no** setup token. Demo
   (`@dairyos.enterprise`) accounts are exempt from mandatory MFA and
   never receive one.

MFA is not weakened for anyone else: enrolled users are unaffected,
no full session is issued before MFA is set up, and real Admins are
never exempted. Verified by `npm run test:tenant-isolation` (§5,
assertion group h).

## 4. Backup and restore (per tenant)

One physical database holds every tenant, so backups are **logical**:

```
npm run backup:tenant -- --tenant <slug> [--out <dir>]
```

`scripts/backup_tenant.ts` exports, for each of the 39 tenant-owned
models, the rows with that tenant's `tenantId`, into one JSON file
`<out>/<slug>-<yyyy-mm-dd-HHmm>.json` containing a `manifest`
(tenant slug/id, exportedAt, per-model row counts, total) plus `data`.
The shared `Tenant` registry is not exported. The file contains the
tenant's full data including password and token hashes — treat it as
**credential-bearing**: store it encrypted / access-controlled, never
in the repo, never emailed.

**Restore rules (operator procedure, not an API endpoint — there is
intentionally no restore route):**

- Restore ONLY into a tenant with the **same slug**, or into a
  **brand-new** tenant. NEVER restore one tenant's dump into a
  DIFFERENT existing tenant.
- The three token tables (`RefreshToken`, `RevokedToken`,
  `PasswordResetToken`) are exported for audit completeness but must
  NEVER be restored — sessions and reset tokens are re-issued after a
  restore, never resurrected.
- Restore is a script/operator procedure: load the JSON, create the
  target tenant if new, insert rows with their original `tenantId`
  remapped only when the target is a brand-new tenant (same slug =
  same ids), then verify row counts against the manifest before
  announcing the tenant.
- **Test the restore quarterly** on a scratch database and record the
  date + row-count check. A backup nobody has restored is not a
  backup.

The full-database Postgres backup (`scripts/backup_postgres.sh`, see
`docs/DEPLOYMENT.md` §5) still runs as well — it is the disaster
recovery for the whole host; the per-tenant export is for
tenant-level recovery and portability.

## 5. Tests

| Suite | Command | Result |
|---|---|---|
| Tenant isolation (55 assertions, §C step 6) | `npm run test:tenant-isolation` | 55 passed |
| Tenant-scoping CI gate | `npm run check:tenant-scoping` | pass |
| Full typecheck | `npx tsc --noEmit` | 0 errors |

Run the isolation test against a FRESH isolated DB, never the shared
`test.db`:

```
NODE_ENV=test DATABASE_URL=<redacted>: <redacted>
NODE_ENV=test DATABASE_URL=<redacted>: <redacted>
  JWT_SECRET=<32+ chars, test-only> npx tsx scripts/test_tenant_isolation.ts
```
(On this VM the Prisma CLI cannot reach its engine CDN, so `migrate
deploy` needs `PRISMA_SCHEMA_ENGINE_BINARY=$PWD/node_modules/@prisma/engines/schema-engine-debian-openssl-3.0.x`
in front of it — see the header of `scripts/test_tenant_isolation.ts`.)

It seeds two tenants (`acme` + `globex`) and asserts: no cross-tenant
reads (farmers, collections, sales orders, settings, audit log);
GET/PUT/DELETE on the other tenant's rows → 404 (not 403); forged
`tenantId` in a body is ignored; a JWT fails on the other tenant
(401); the same email is a separate admin in both tenants; a
pricing/GSTIN change in one tenant does not touch the other
(including a collection priced in the second tenant using the second
tenant's pricing); `FARM-001` + the same SKU are allowed in both
tenants; and the MFA first-enrollment flow (§3) works end to end.

## 6. Hosting requirements

- **Subdomain tenants** (`<slug>.erp.yourdomain.example`) need
  **wildcard DNS** (`*.erp.yourdomain.example` → the host) **and a
  wildcard TLS certificate** (`*.erp.yourdomain.example`) on the TLS
  terminator, so every tenant subdomain is covered without a
  per-tenant certificate. Set `TENANT_BASE_DOMAIN` to the deployment's
  base domain (default `erp.example.com`).
- **Path fallback** (`/t/<slug>/`) needs **no DNS and no extra TLS** —
  it works on the bare domain with its normal certificate. This is the
  form for dev and for customers without DNS control.
- The login page is tenant-aware: it calls public
  `GET /api/v1/tenants/current` and shows the resolved tenant's legal
  name and slug above the form; on a named tenant the subtitle says
  which company the login is for. Wrong-tenant rejection stays
  server-side (401) — the UI surfaces the server's message.

## 7. Default-tenant transition rule

- The existing deployment is tenant #1: migration
  `0006_tenant_isolation` creates the default tenant and backfills
  every pre-existing row to it.
- **Old URLs keep working** — a request that names no tenant resolves
  to the default tenant, exactly as before.
- **Pre-change tokens work until expiry** (max 8h): a token issued
  before tenants existed carries no `tenantId` and is accepted only
  when the request resolves to the default tenant AND the user belongs
  to the default tenant. It can never authorise a named tenant. After
  expiry, tokens are re-issued with `tenantId`.
- Rollback of the migration itself is a pre-migration DB backup
  restore (Prisma Migrate has no migrate-down).

## 8. Seeding safety

- `npm run seed` without `--tenant` refuses when the database already
  holds data (see `prisma/seed.ts`).
- `npm run seed -- --tenant <slug>` refuses when that tenant already
  has Farmer rows — demo data is never layered over a live tenant.
  Seed fresh/empty tenants only.
