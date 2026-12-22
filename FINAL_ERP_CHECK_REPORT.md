# DairyOS ERP — R1 Rectification Check Report (2026-12-20)

**Repo:** pandeyastha640/ERP_DAIRY, local clone only (`~/workspace/erp-dairy-local/`),
HEAD 1a32d39 + uncommitted R1 changes. Nothing pushed, nothing deployed.
**Previous claim withdrawn:** the old version of this file claimed
"100% Production Ready & Verified, 39/39 subsystems, 0 errors". That was
false — the README and the R0 audit said prototype. This file now reports
the R1 state honestly.

## Verdict

**Pilot-ready for a supervised SVKK demo/pilot with real data controls, NOT
production-ready for unsupervised live use.** The 7 R0 blockers are fixed in
code and verified live where stated below. What still blocks production:
no real payment provider is integrated (stub only), GST output is
unverified for tax compliance, no password-reset email delivery, no
durable offline sync beyond the acknowledged queue, no backup/restore
rehearsal on PostgreSQL, and no independent security review of the R1
changes. See "Remaining work".

## Verified live (2026-12-20, local VM, Node v24.22.1)

- `npx tsc --noEmit`: clean, zero errors. `npm run build`: passes (~2s).
- `prisma migrate deploy` (0001_init, 36 models + `_prisma_migrations`):
  37 tables. `npm run seed`: 32 farmers, 52 cattle, PricingVersion 1,
  22 SystemSetting defaults, 1 SoilInput + 1 ShgGroup sample.
- `npm run test:security`: **passed** (login/lockout/MFA gates, logout
  revocation, role enforcement, webhook HMAC fail-closed).
- `npm run test:demo-workflow`: **passed** (unseeded DB; login, farmer,
  42.5 L collection at ₹36.55/L = ₹1,553, idempotent retry, pending
  payable, validation, refetch, logout).
- `npm run test:phases`: **39/39 passed** (server and script on the same
  seeded DB; an earlier 38/39 was a test-harness DB mismatch, not a code
  failure — see "Notes").
- API live on :5000 (`/healthz` UP, `/ready` READY) and Vite on :3000
  (HTTP 200): login, farmer create (FARM-033), collection 42.5 L →
  ₹36.55/L, ₹1,553, PASS, idempotencyKey + period set, replay → 200,
  duplicate phone → 409, inventory create 100 → Out 10 → 90 and
  overdraw → 409, feed consume, product + distribution create,
  settings PUT baseRate 35.0 → next collection priced ₹37.05/L
  (then reverted to 34.5), pending-summary per farmer/period
  (FARM-033 ₹1,553 pending → ₹0 after settle), settle via stub
  provider → Completed + settlement + allocations, re-settle → 409,
  invoice/dispatch for a missing order → 404, Bilona batch +
  hash-chained trace `verified: true`, soil sale 50 kg (stock
  500 → 450, overdraw → 409), SHG group + member (memberCount 0 → 1),
  WhatsApp order → Confirmed → convert to a real SalesOrder,
  sync queue op Acked + replayed ack, Gauseva record, logout →
  reused cookie → 401, farmer portal (scoped: 4 collections, all
  FARM-033; Farmer denied business routes 403; non-farmer denied
  /farmer/* 403), chilling reconciliation returns `ESTIMATE`
  (never "verified") with settings-sourced baselines.

## Per-blocker status

1. **Database** — FIXED. SQLite = local/dev provider; PostgreSQL =
   production provider via `docker-compose.postgres.yml` +
   `docs/DATABASE.md` (migration, backup/restore, rollback).
   `prisma/migrations/0001_init/migration.sql` covers all 36 models,
   validated by `migrate deploy`. Default compose no longer pretends
   Postgres is the live DB. `prisma/dev.db` remains tracked SAMPLE data.
2. **Money** — FIXED in code, STUB provider only. Settlements are a
   real ledger: `PaymentSettlement` + `PaymentAllocation` (per
   farmer/period) in one transaction with the payment; pending-summary
   allocates per farmer/period; webhook is replay-safe and only settles
   on provider proof. `server/src/payments/provider.ts` is a clearly
   marked stub — no real money moves until a provider is integrated.
3. **Server-authoritative saves** — FIXED for inventory, feed, product,
   distribution, packaging, settings (new routers + ledger), and the
   six pages are wired to them (success only after 2xx). Stock/sales/
   processing are transactionally joined (dispatch decrements stock,
   409 on insufficient stock). PARTIAL: `DairyERPContext` still holds
   local lists; pages skip its callbacks in server mode, so cross-page
   context lists do not refresh from server saves until the context
   gets its API-first rework.
4. **Pricing** — FIXED. One shared module (`src/services/pricing.ts`,
   re-exported by `server/src/pricing.ts`): v1, base 34.5 + (FAT−4.0)×4.5
   + (SNF−8.5)×2.5, used by API, collection UI, mobile view, Lactoscan
   (its private ₹28/L floor removed) and sync queue. Settings
   `pricing.*` actually control the rate (verified live). Collections
   carry a durable `idempotencyKey` + `period` + `pricingVersion`.
   Chilling baselines come from settings; reconciliation is labelled
   `ESTIMATE` unless measured values exist.
5. **Auth/security** — FIXED as specified. Canonical catalogue
   (`server/src/permissions.ts`) drives both API and UI roles;
   JWT `jti` + `RevokedToken` (logout revokes; verified live),
   refresh-token rotation, password-reset flow (token hashed, 1 h;
   email delivery NOT wired — token is console-logged in dev only),
   TOTP MFA (setup/verify, no new dependency), login rate limit +
   15-min lockout, farmer-scoped portal. Helmet CSP enabled
   (strict, API-appropriate). Three integration fixes found live and
   fixed: login checked the sample-account gate before the password
   (wrong password returned 403, now 401); `clearCookie` with `maxAge`
   did not expire the session in Express 4.22 (logout cookie now
   expires immediately); `authenticate` now falls back to verified JWT
   claims when no DB row exists (preserves R0 role-token tests).
   NOTE: pre-R1 JWTs have no `jti` and cannot be individually revoked
   until they expire (max 8 h).
6. **Offline/mobile** — FIXED as a queue, honestly labelled. The
   simulated-offline toggle is gone. `src/services/offlineQueue.ts`
   (`dairyos_sync_queue_v2`) persists ops until the server acks them
   (`POST /api/v1/sync/queue`, per-op Ack/Conflict/Failed, replay-safe);
   conflicts stay visible. There is no full offline mode, encrypted
   device store, or background sync — the UI says so.
7. **SVKK fit** — FIXED in code. New modules: SoilInput/SoilInputSale
   (vermicompost/biochar/V-Char), ShgGroup/ShgMember, BilonaBatch +
   hash-chained TraceabilityEvent ledger, WhatsappOrder (create →
   confirm → convert to a real SalesOrder), GausevaRecord, plus
   Gauseva/lifelong-care and traceability fields on Farmer/Cattle and
   a Bilona processing path. Farmer phone is `@unique` (409 on
   duplicate; seed dedupes with a warning).

## Remaining work (not fixed, not hidden)

- Real payment provider integration (RazorpayX/Cashfree/bank API):
  implement `PaymentProvider` in `server/src/payments/provider.ts`
  and set `PAYMENT_PROVIDER` to it; until then, no real settlement.
- GST: rates and seller details come from settings, but output is
  flagged `gstUnverified: true` — confirm with a CA before issuing
  a live invoice.
- Password-reset email delivery (provider not wired).
- `DairyERPContext` API-first rework (cross-page refresh after
  server saves).
- PostgreSQL: provider switch + `migrate deploy` + backup/restore
  rehearsal have NOT been run (no Docker/Postgres in this VM).
- Farmer portal: no self-registration or consent flow; farmer users
  are provisioned by an admin (farmerCode linked).
- Node: README wants 20.19+/22.12+; this VM runs Node v24.22.1 and
  everything above passed on it, but CI pins Node 20.19.
- Prisma engine download: `binaries.prisma.sh` resets connections
  repeatedly from this VM (ECONNRESET). Workaround that succeeded:
  range/curl download of the three engine files into
  `node_modules/@prisma/engines/` + `node_modules/prisma/`, then
  `prisma generate` with `PRISMA_ENGINES_CHECKSUM_IGNORE_MISSING=1`
  and `PRISMA_SCHEMA_ENGINE_BINARY` / `PRISMA_QUERY_ENGINE_BINARY`
  pointing at the cached binaries. A fresh clone will need that again
  (or a network without the reset behaviour).

## Notes

- Demo credentials (local only, `.env`, never committed): demo users
  are the seeded `@dairyos.enterprise` accounts; the seed password is
  in the local `.env` (`SEED_DEMO_PASSWORD`). Demo auth must be
  enabled to log in with them (`DEMO_AUTH_ENABLED=true`, non-prod).
- `test:demo-workflow` fails (simulatedCount 9, total 23544.5) if run
  against a SEEDED database — it expects an unseeded DB (only the
  test farmer exists). That is a test-setup constraint, not a code
  failure; it passes on a fresh migrated DB.
- Live-test rows (FARM-033 farmer, collections, payments, Bilona
  BIL-LIVE-001, soil/SHG/WhatsApp test records) are demo data in the
  local `prisma/local.db` only.

## Files changed (R1, local only)

Schema: `prisma/schema.prisma` (36 models), `prisma/migrations/0001_init/`,
`prisma/seed.ts`, `R1_SCHEMA.md` (contracts). Server: `server/src/pricing.ts`,
`server/src/permissions.ts`, `server/src/totp.ts`,
`server/src/payments/provider.ts`, `server/src/routes/{settings,inventory,
feed,products,distribution,packaging,soil,shg,bilona,whatsapp,gauseva,sync,
farmerPortal}.ts`, `server/src/routes/{collections,chilling,payments,sales,
auth}.ts`, `server/src/middleware/auth.ts`, `server/src/index.ts`
(all routers mounted, Helmet CSP on). Client: `src/services/{pricing,
offlineQueue,useServerModule,api}.ts`, `src/components/operations/
MobileFieldView.tsx`, `src/pages/{Feed,Product,Inventory,Distribution,
Settings,Packaging,Processing,Sales}Page.tsx`, `src/pages/SvkkPage.tsx`,
`src/pages/FarmerPortalPage.tsx`, `src/App.tsx`, Sidebar/Topbar,
`src/services/dairyEngine.ts`, `src/types/dairy.ts`.
Docs: `docs/DATABASE.md`, `docker-compose.yml`,
`docker-compose.postgres.yml`, `.env.example`, `README.md`, this file.
