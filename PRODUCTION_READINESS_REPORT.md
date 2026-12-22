# DairyOS ERP — Production Readiness Report (R2 build, 2026-12-20)

**What this is:** a NEW, separate production build of DairyOS, copied from the
R1-rectified clone and finished as far as code can finish it. It is NOT pushed
to GitHub, NOT deployed anywhere, and has NOT touched any production database
or moved any real money.

- **Source (untouched):** `~/workspace/erp-dairy-local/` — pandeyastha640/ERP_DAIRY,
  HEAD `1a32d39` + uncommitted R1 changes. Verified untouched after the copy
  (no files modified after the copy started, excluding `node_modules`/`.git`).
- **This copy:** `~/workspace/erp-dairy-production/` — fresh project, no `.git`
  history. Copied WITHOUT `.git`, `node_modules` (reinstalled: 326 packages),
  `dist` (rebuilt, then removed), `prisma/dev.db` + `prisma/local.db`
  (regenerated via migrate + seed for verification, then removed), and `.env`
  (fresh from `.env.example` with a NEW `JWT_SECRET` and NEW
  `SEED_DEMO_PASSWORD`; never copied from the source). `node_modules` is left
  installed (595 MB total) so the copy runs immediately — it contains the
  cached Prisma engine binaries (see below).
- **Prior state:** R1 verdict was pilot-ready for a supervised SVKK demo/pilot,
  NOT production-ready (see `FINAL_ERP_CHECK_REPORT.md`). This report is about
  what R2 changed on top of that.

## Verdict — read this first

**Code-complete for a production deployment, with five external gates still
closed.** Everything that can be done in code is done and verified live (see
"Verification evidence"). What still blocks a real production cutover is NOT
code — it is credentials and checks that only the owner (or someone else) can
supply: merchant payment credentials, SMTP credentials, a CA's GST sign-off,
a PostgreSQL backup/restore rehearsal on a Docker machine, and an independent
security review. **Do not cut over to live use until all five are done.**
The payment provider is deliberately NOT activated and the GST treatment is
deliberately flagged unverified.

**R3 follow-ups (2026-12-20, same day):** the two code gaps found during R2
(the farmer bank-account registry and the RazorpayX async `queued` handling)
are now closed in code and verified live, along with registration-approval
notifications and a first-admin provisioning script (see "R3 follow-ups"
below). The five external gates are unchanged — none of them can be closed
from this machine.

## Per-item status

### 1. Payment provider — DONE in code, NOT ACTIVATED
- `server/src/payments/provider.ts` now selects `stub` / `razorpayx` /
  `cashfree` via `PAYMENT_PROVIDER` and **fails closed** (throws, no silent
  stub fallback) when unset, unknown, or uncredentialled.
- `server/src/payments/razorpayx.ts` (new): RazorpayX Payouts via `fetch`,
  Basic auth, amounts in paise, HMAC-SHA256 webhook verification. Returns the
  provider's real status — `queued` at creation, `settled` only when
  `processed`; never reports `settled` for a queued payout.
- `server/src/payments/cashfree.ts` (new): Cashfree Payouts `requestTransfer`
  (sandbox vs production by `CASHFREE_ENV`), `x-cf-signature` HMAC-SHA256
  webhook verification (base64 or hex).
- `server/src/payments/webhook.ts` (new): verifies against exact raw bytes
  before anything is recorded; missing secret → 503, bad signature → 401.
  `server/src/routes/payments.ts` webhook now uses it; the upsert-by-`eventId`
  replay guard and same-transaction settlement + allocations are unchanged.
- Verified live: stub settle → Completed + settlement + allocations, re-settle
  → 409, pending ₹1,553 → ₹0; disburse preview is simulation-only and does
  NOT reduce pending. Fail-closed check: `PAYMENT_PROVIDER=razorpayx` with no
  keys → clear error naming the missing keys, payment stays Pending.
- **R3 — beneficiary registry + async settlement: DONE in code, verified live**
  (see "R3 follow-ups" below). The two gaps from R2 are closed: the farmer
  bank-account registry exists and the settle route requires a verified
  beneficiary fail-closed, and async provider results record a `Processing`
  state completed by the verified webhook.
- **Still blocked:** merchant credentials (exact keys in `docs/PAYMENTS.md` —
  RazorpayX: `RAZORPAYX_KEY_ID`, `RAZORPAYX_KEY_SECRET`,
  `RAZORPAYX_ACCOUNT_NUMBER`, `RAZORPAYX_WEBHOOK_SECRET`; Cashfree:
  `CASHFREE_CLIENT_ID`, `CASHFREE_CLIENT_SECRET`, `CASHFREE_ENV`). No real
  money has moved.

### 2. GST — DONE in code, UNVERIFIED
- `server/src/routes/sales.ts` invoice output is complete: per-line HSN +
  GST rate from SystemSetting `gst.rate.*`, CGST+SGST split for intra-state,
  full-rate IGST for inter-state (only when both state codes are known and
  differ), taxable value, tax amounts, round-off, grand total,
  `taxTreatment` / `placeOfSupply`, `warnings[]`. `gstUnverified: true` and
  `sellerConfigured` preserved. New optional settings: `seller.stateCode`,
  `seller.state`; new optional query params: `buyerState`, `buyerStateCode`,
  `buyerGstin`.
- `src/services/pdfGenerator.ts`: per-product rates (ghee 12%, milk/paneer
  5%) instead of a hard-coded ÷1.05 / 2.5%; real rate labels; round-off line;
  the fabricated e-way bill number is removed ("NOT GENERATED — obtain from
  the GST portal"); the hard-coded "Gujarat / State Code 24" is gone; red
  "GST treatment UNVERIFIED" footer added.
- `src/components/sales/GSTInvoiceModal.tsx` (coordinator fix, same class of
  fault): fabricated e-way bill number removed; hard-coded `CGST (2.5%)` /
  `SGST (2.5%)` headers now come from the server payload (IGST column for
  inter-state); hard-coded "24-Gujarat" place of supply and "Central Cold
  Depo, GIDC Sector 2" dispatch address replaced with "Not configured" /
  "Not recorded"; "Compliant … CGST Act" subtitle replaced with a GST
  UNVERIFIED banner.
- Verified live: invoice returns `gstUnverified: true`, CGST/SGST split,
  IGST field, and warnings.
- **Still blocked:** a Chartered Accountant must verify and sign
  `docs/GST_CA_CHECKLIST.md` (GSTIN validity, HSN codes, ghee/milk/paneer
  rates, place-of-supply CGST/SGST vs IGST, e-invoicing/e-way-bill
  thresholds, round-off, invoice numbering) **before any live invoice is
  issued**. No GST compliance is claimed anywhere in code or docs.

### 3. Password-reset email — DONE in code, NOT ACTIVATED
- `server/src/email/smtp.ts` (new): minimal SMTP client on Node built-ins
  only — no new dependency. Implicit TLS or STARTTLS, AUTH PLAIN with AUTH
  LOGIN fallback, multi-line replies, per-command/connect timeouts,
  dot-stuffing, `SmtpError` with the server message attached.
- `server/src/email/mailer.ts` (new): env config, reset-email template
  (plain-text + HTML, link only — no token/password in the body),
  `sendPasswordResetEmail` returns false when unconfigured, throws on a
  failing configured server.
- `server/src/routes/auth.ts`: when SMTP is configured the link is emailed;
  when not, the existing dev-only console log remains; SMTP failure is logged
  server-side only. Still 200-always, hashed token, 1 h expiry, token never
  in the response.
- `src/pages/ResetPasswordPage.tsx` (new, coordinator) + `#/reset-password`
  and `/reset-password` routes in `src/App.tsx`: the emailed link previously
  pointed at a page that did not exist. Now it posts
  `{token, newPassword}` to `/api/v1/auth/reset-password` (min 8 chars,
  confirm match, success state, back-to-sign-in).
- Verified live: reset request returns 200 with no SMTP configured; the reset
  page serves. The full email path is NOT verified — there is no SMTP server
  or credential here to send through.
- **Still blocked:** an SMTP account + values for `SMTP_HOST`, `SMTP_PORT`,
  `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, `APP_URL` (see
  `docs/EMAIL.md`). Until supplied, no reset email is sent. **R3:** the
  registration-approval notification (email + SMS) is now wired through this
  same mailer — see "R3 follow-ups". It is likewise unactivated until SMTP
  (and MSG91) credentials are supplied.

### 4. PostgreSQL — SCRIPTS + RUNBOOK DONE, REHEARSAL NOT RUN
- `docker-compose.postgres.yml` rewritten: Postgres 16-alpine with
  `pg_isready` healthcheck, named volume, `POSTGRES_PASSWORD` required via
  `:?` (no hardcoded secrets), host ports localhost-only
  (`127.0.0.1:5432` / `127.0.0.1:6379`, overridable). `docker-compose.yml`:
  api/postgres/redis host ports fixed to `127.0.0.1`-only (only `web:80` is
  public). Both files parse as valid YAML.
- `scripts/migrate_postgres.sh` (new): refuses non-Postgres `DATABASE_URL`
  and a still-SQLite schema; runs `prisma migrate deploy`.
  `scripts/backup_postgres.sh` (new): `pg_dump -F c`, timestamped into
  `./backups/`, 30-day retention (configurable), off-site copy + verify
  instructions, empty-file sanity check. `scripts/restore_postgres.sh`
  (new): typed-confirmation guard on every restore; restoring into the live
  DB additionally requires `--force-live` AND typing the live DB name, plus
  a stop-the-API warning. All three pass `bash -n`.
- `docs/DEPLOYMENT.md` (new): Docker + Postgres deploy, full env checklist,
  backup/restore/rollback, first-boot checklist, pre-live verification list.
  `docs/POSTGRES_REHEARSAL.md` (new): 8-step runbook (copy → provider switch
  + Postgres migration → stack up → boot checks → seed-shaped data → backup
  → restore to scratch + row-count compare → boot against restored DB →
  rollback practice → cleanup + sign-off). `docs/DATABASE.md` updated (§3
  scripts, rehearsal-required callout).
- **Still blocked: the rehearsal was NOT run here.** This VM has no Docker
  (`docker: command not found`) and no `psql`/`pg_dump`. The runbook states
  this plainly at the top. It MUST be run on a machine with Docker before
  any production cutover.

### 5. DairyERPContext API-first rework — DONE
- `src/context/DairyERPContext.tsx`: `recordFeedPurchase`,
  `recordFeedConsumption`, `restockPackaging`, `adjustInventory`, `addRoute`,
  `addProduct` are now `async → Promise<boolean>` — server mode awaits the
  API first and updates local state ONLY from the confirmed response row;
  on failure the old value stays, an error toast shows the server message,
  and they resolve `false`. `updateSettings` re-reads `GET /settings` after
  the PUT and syncs from that response. Static demo mode keeps its previous
  local-only behaviour. No page changes were needed.
- Cross-page refresh: `dataVersion` + `invalidateData(modules)` (bumps the
  version, broadcasts `dairyos:data-changed`) + `refreshData()`; the context
  listens for the event from other sources and refetches. `useServerModule`
  (coordinator) now subscribes to the event (refetch on change) and
  broadcasts it on a successful `mutate()`, so a save on one page refreshes
  lists on other pages. `src/services/dairyEngine.ts` needed no change (pure
  calculations, no mutations).
- Verified by `tsc` clean + live smoke (server saves succeed and lists
  update). Note: the two-page cross-refresh was verified at the wiring level,
  not by a two-page browser test (no browser test was run).

### 6. Farmer self-registration + consent — DONE, VERIFIED LIVE
- Schema: `FarmerRegistration` model + hand-written migration
  `prisma/migrations/0002_farmer_registration/migration.sql` (verified
  byte-for-byte equivalent to Prisma's own generated diff; both migrations
  apply cleanly via `migrate deploy`).
- `server/src/routes/farmerRegistration.ts` (new): public
  `GET /register/consent` (single source of truth, consent text v1), public
  `POST /register` (strict validation: Indian mobile normalisation, required
  fields, `consent === true` + exact version + exact text, phone `@unique`,
  10/hr per-IP limit), admin `GET /registrations`, `GET /registrations/:id`,
  `POST /registrations/:id/approve` (transactionally creates Farmer with the
  next `FARM-NNN`, optionally links an EXISTING user via `userEmail`, creates
  NO credentials, audit entry), `POST /registrations/:id/reject` (reason
  required). Admin routes enforce `authenticate` + `farmers:write`
  themselves. Mounted in `server/src/index.ts` BEFORE the global `/api/v1`
  auth gate (otherwise the public routes 401 and the `/farmer` policy 403s
  reviewers); non-matching requests fall through to the farmer portal.
- UI: public `src/pages/FarmerRegistrationPage.tsx` (fetches consent text
  from the server, submits it verbatim); approval queue section in
  `FarmerManagementPage.tsx`; `#/farmer-register` hash route in `src/App.tsx`.
  Full flow in `docs/FARMER_REGISTRATION.md`.
- Verified live: consent 200, registration submit, admin list shows it,
  unauthenticated admin list → 401, approve creates a Farmer.

### 7. Node pinning + Prisma engine workaround — DONE
- `package.json` engines: `node >=20.19.0 <21.0.0`. `.nvmrc`: `20.19.0`. CI
  workflows were already pinned to `node-version: 20.19.0` (no change
  needed). `Dockerfile` / `Dockerfile.api` already pin `node:20.19-alpine`.
- README documents the Prisma engine workaround for fresh clones (this
  network resets `binaries.prisma.sh` connections — `prisma generate`
  fails with ECONNRESET; the working path is the cached engine binaries in
  `node_modules/@prisma/engines/` + `node_modules/prisma/` with
  `PRISMA_ENGINES_CHECKSUM_IGNORE_MISSING=1` and
  `PRISMA_SCHEMA_ENGINE_BINARY` / `PRISMA_QUERY_ENGINE_BINARY`).
- Note: this VM runs Node v24.22.1 and everything below passed on it; CI
  pins 20.19 and production should run 20.19.

### 8. Production hardening — DONE in code
- Env audit (grep of all `process.env` use + secret patterns): **no hardcoded
  secrets in code**. The only literal secrets are `ci-only-…` test values in
  `.github/workflows/ci.yml`, explicitly labelled not-for-deployment.
- `DEMO_AUTH_ENABLED` already defaults OFF in production
  (`isDemoAuthEnabled()` in `server/src/middleware/auth.ts`); the dev `.env`
  in this copy sets it `true` for local verification only.
  `.env.production.example` now carries an explicit "NEVER SET THESE IN
  PRODUCTION" block for `DEMO_AUTH_ENABLED` / `SEED_DEMO_PASSWORD`.
- `prisma/seed.ts` throws when `NODE_ENV=production` — demo/sample data is
  cleanly separated; the first production admin must be provisioned by an
  approved admin process, not by seeding.
- Logging: request logger logs method/path/status/duration only — never
  headers, bodies, cookies, tokens or query strings. The password-reset
  token is `console.log`ged only when `NODE_ENV !== 'production'`, with a
  DEV ONLY comment.
- `server/src/middleware/rateLimit.ts` (new, dependency-free, in-memory):
  `authRateLimiter` (100 req/15 min per IP on `/api/v1/auth`),
  `webhookRateLimiter` (60 req/min per IP on the unauthenticated webhook),
  429 + `Retry-After` + `RateLimit-*` headers. Limit: per-process only —
  correct for the single-replica compose stack; needs a Redis-backed limiter
  if the API is ever scaled out. `server/src/index.ts`: `trust proxy 1`
  (one nginx hop), both limiters mounted, Helmet CSP tightened
  (`formAction`, `frameSrc: 'none'`, `manifestSrc`), `/ready` 503 no longer
  returns raw DB error text. `server/src/routes/health.ts`: real readiness
  (`SELECT 1` with latency, structured `checks`, no leaked DB error text).
  `nginx.conf`: SPA `Content-Security-Policy` + `Permissions-Policy`
  (camera/microphone/geolocation off).
- **Still blocked: independent security review.** The R2 changes were written
  and verified by the same builders; a separate reviewer has not looked at
  them. Do not skip this before live use.

### 9. Deployment docs — DONE
- `docs/DEPLOYMENT.md` (deploy, env checklist, backup/restore, rollback,
  first-boot + pre-live checklists), `docs/DATABASE.md` (updated),
  `docs/POSTGRES_REHEARSAL.md` (runbook), `docs/PAYMENTS.md`,
  `docs/GST_CA_CHECKLIST.md`, `docs/EMAIL.md`, `docs/FARMER_REGISTRATION.md`.
  New env keys merged into `.env.example` and `.env.production.example`
  (payments, SMTP, Postgres ports, backup settings). Legacy `BANK_*` keys in
  the production example are marked legacy — nothing in code reads them;
  `PAYMENT_PROVIDER` governs settlement.

## R3 follow-ups — DONE in code, verified live (2026-12-20)

All four items below were open after R2 (two code gaps + two open items).
All are now closed as far as code can close them; the remaining blocks are
the same five external gates.

### R3.1 Farmer bank-account (beneficiary) registry — DONE, VERIFIED LIVE
- `BankAccount` model (migration `0003_bank_accounts`, hand-written SQL,
  verified byte-for-byte equivalent to the schema via `migrate diff`),
  linked to Farmer by `farmerCode`. Fields: holder name, account number,
  IFSC, verification status (`Unverified` / `Verified` / `Rejected`),
  active flag, verified-by/at, rejection reason. The legacy
  `Farmer.bankAccount` / `ifscCode` string fields are untouched.
- API (`server/src/routes/bankAccounts.ts`, `farmers:write`): add (holder
  non-empty, account 9–18 digits, IFSC `^[A-Z]{4}0[A-Z0-9]{6}$`), list
  (numbers masked `****1234` — the full number is never returned or logged),
  verify (sets Verified + active and deactivates every other active account
  for that farmer in the same transaction), deactivate (record kept, no
  delete). All 404 on a missing farmer, 400 with clear messages.
- Settle wiring: `POST /:id/settle` accepts an optional `bankAccountId`.
  When the payment resolves to a farmer, a verified active account is
  REQUIRED fail-closed before any provider call — an explicit id must
  belong to that farmer and be Verified + active, otherwise the farmer's
  single active verified account is used; otherwise 400 naming the exact
  problem. The beneficiary is passed to the provider as `opts.beneficiaryId`
  and recorded on the `PaymentSettlement` row (`bankAccountId` field).
  Payments with no resolvable farmer pass a provided id through.
- UI: bank-account section in the farmer profile modal
  (`FarmerManagementPage.tsx`) — masked list, add form, verify/deactivate
  for Finance Manager / CEO. Type-checked; not browser-tested (no browser
  in the build environment).
- Verified live: settle with no verified account → 400; bad IFSC / short
  number / empty holder → 400 each; add → 201 masked, full number never in
  the body; settling with another farmer's verified account → 400; verify
  → settle → 200 Completed with `bankAccountId` on the settlement,
  1 allocation of ₹1,553, pending ₹1,553 → ₹0; verifying a second account
  deactivates the first.

### R3.2 RazorpayX / Cashfree async queued→settled — DONE, VERIFIED LIVE
- Payout state machine, documented in `docs/PAYMENTS.md` §7: `Pending →
  Processing → Completed / Failed` (and `Failed →` re-settle via
  `/:id/settle`). A non-`settled` provider result (`queued`, `processing`,
  `pending`, …) records a `PaymentSettlement` with status `Processing`
  (providerRef set, UTR may be empty), marks the payment `Processing`,
  creates NO allocations (pending unchanged — money has not settled), and
  returns 202. Re-settling a Processing payment → 409; a Failed payment
  may be re-settled (its old Failed settlement row is replaced by upsert,
  not 409). The `settled` path is unchanged.
- Webhook: a processed/success event for a Pending or Processing payment
  completes it exactly as before (settlement upsert → Settled, Completed +
  allocations in one transaction, replay guard unchanged). A
  failed/rejected/reversed event for a Processing payment marks payment +
  settlement `Failed` — never settled, never stuck in Processing. A Failed
  payment is never re-completed by a later webhook; it is re-settled
  deliberately. Cashfree needed no adapter change: it already throws
  unless the top-level status is SUCCESS and returns the transfer's own
  status otherwise, so its async results feed the same Processing branch.
- Test aid: `STUB_ASYNC=1` makes the stub settle return `queued` instead
  of `settled` (dev-only, default off, documented in `docs/PAYMENTS.md`).
- Verified live (isolated DB, `STUB_ASYNC=1`, signed webhooks): settle →
  202 Processing, 0 allocations, pending unchanged; re-settle → 409;
  signed processed webhook → Completed + allocation, pending ₹1,553 → ₹0;
  replay of the same eventId → `replayed:true`, totalSettled unchanged
  (no double-settle); signed failed webhook → Failed, 0 allocations,
  pending unchanged; re-settle allowed → 202; processed webhook →
  Completed, pending → ₹0.

### R3.3 Registration-approval notifications — DONE in code, NOT ACTIVATED
- `server/src/email/mailer.ts`: `buildFarmerApprovalEmail` /
  `sendFarmerApprovalEmail` (farmerCode, approval, portal access is set up
  separately by the admin). `server/src/sms/sms.ts` (new): `SmsProvider`
  interface + `Msg91Provider` (MSG91 v5 SMS API via `fetch` only;
  `MSG91_AUTH_KEY`, `MSG91_SENDER_ID`, `MSG91_ROUTE` default `"4"`),
  `getSmsProvider()` returns null when unconfigured and throws on an
  unknown `SMS_PROVIDER`. Provider failure throws; success returns only
  the provider's reference — delivery is never claimed.
- Approve hook (`farmerRegistration.ts`): AFTER the approval transaction
  commits, best-effort notify — email to the linked user's email when a
  user was linked AND SMTP is configured; SMS to the registration phone
  when SMS is configured. Each channel in its own try/catch; a
  notification failure never fails the approval. The response carries
  `notification: { email, sms }` (`sent` / `skipped-no-email` /
  `skipped-smtp-not-configured` / `skipped-not-configured` / `failed`).
  When neither channel is available the approval still succeeds and the
  server log states the admin contacts the farmer by phone.
- Registrations carry no email address — email is only possible when a
  user is linked at approval. Docs updated: `docs/FARMER_REGISTRATION.md`
  (all four cases), `docs/EMAIL.md` (template + behaviour); MSG91 keys in
  both `.env.example` files.
- Verified live (SMTP + SMS unconfigured): approve with linked user →
  `skipped-smtp-not-configured`; approve with no linked user →
  `skipped-no-email`; both approvals succeed. The `sent` / `failed` paths
  are NOT live-verified — no SMTP server or MSG91 credentials exist here.

### R3.4 First production admin provisioning — DONE in code
- `scripts/provision_first_admin.ts` (+ `npm run provision:admin`): creates
  the first admin User from env vars only (`PROVISION_ADMIN_EMAIL`,
  `PROVISION_ADMIN_NAME`, `PROVISION_ADMIN_PASSWORD`) — never argv, never
  prints the password. Role hard-coded to `Admin` (the role holding all
  permissions per `server/src/permissions.ts`). Validates email format,
  name, password ≥12 chars with upper + lower + digit + special.
  Refuses (exit 1, writes nothing) when an admin-role user already exists,
  the email is registered, env is missing/invalid, the password is weak,
  the DB is unreachable or un-migrated, or `DATABASE_URL` is missing;
  a Postgres `DATABASE_URL` additionally requires `PROVISION_CONFIRM=1`.
  `--dry-run` validates and reports without writing; `--help` prints
  usage. Documented in `docs/DEPLOYMENT.md` §4/§6 (dry-run first, then
  run, then unset the env vars immediately). This replaces the
  "seed refuses in production" gap for the first admin.
- Verified live (isolated DB): `--dry-run` reports exactly what would be
  created and writes nothing (user count 0 before and after; a second
  `--dry-run` also succeeds); real run creates the admin and the new
  credentials log in; a second run refuses (admin exists); weak password,
  missing env, bad email, and Postgres-without-confirm all refuse.

### D3 — `POST /farmers` `phone` alias — DONE, VERIFIED LIVE (2026-12-20 evening)
- Pre-existing quirk found during R3: the route read only `contactNumber`,
  so a client sending `phone` had its number silently dropped to `''`.
  The live smoke script itself sent `phone` and only checked the `FARM-`
  code, so the drop was invisible.
- Fix: shared helper `server/src/utils/contactNumber.ts`
  (`resolveContactNumber`) — accepts both `phone` and `contactNumber`,
  `contactNumber` wins when both are given (an empty `contactNumber`
  falls through to `phone`); neither → `''` as before. Applied to
  `POST /farmers` (`server/src/routes/farmers.ts`) and to the offline-sync
  farmer op (`applyFarmer` in `server/src/routes/sync.ts`), so both
  farmer-creation paths behave identically. The existing "Phone number
  must be text." 400 validation is unchanged and now applies to both
  spellings. No other behaviour changed.
- Test: `scripts/test_farmer_phone_alias.ts` (`npm run test:farmer-phone`,
  isolated DB) — 7/7: phone-only stored, contactNumber-only stored,
  both → contactNumber wins, neither → `''`, non-text `phone` → 400,
  non-text `contactNumber` → 400, sync farmer op with phone-only stored.
- Live smoke (`scripts/live_smoke_check.sh`) gained a regression check:
  the farmer created with `phone` must come back with that number as
  `contactNumber`. Smoke now 61/61 (was 60/60).
- Verified 2026-12-20 evening: `tsc` clean, build passes,
  `test:farmer-phone` 7/7, `test:demo-workflow` passed, `test:security`
  passed (seeded isolated DB), `test:phases` 39/39, live smoke 61/61.
  Test DBs and `dist/` removed afterwards; no servers left running.

### D6 — Farmer portal self-registration / consent — DONE, VERIFIED LIVE (2026-12-21)
- Portal access for an EXISTING farmer — not a second farmer registry:
  no Farmer row is created here (enrolment stays the R2 self-registration
  flow). The farmer proves identity with farmerCode + the phone on their
  farmer record (both `phone` and `contactNumber` spellings accepted, D3
  aliasing), gives explicit consent (stored verbatim, version v1), and
  supplies the email the portal login will use.
- `PortalAccessRequest` model (migration `0004_portal_access_requests`,
  hand-written SQL, verified byte-for-byte equivalent to the schema via
  `migrate diff` — empty diff), with a partial unique index so a farmer
  has at most one Pending request; a re-request after rejection is
  allowed. Unknown code and wrong phone return the SAME generic 404, so
  the response never says which half failed. Duplicate pending → 409;
  farmer with a linked portal user already → 409.
- API (`server/src/routes/farmerPortalAccess.ts`, mounted before the
  global auth gate like the registration router; admin routes enforce
  `authenticate` + `farmers:write` themselves): public consent + request
  (10/hour per IP), admin list/get, approve, reject (reason required).
  Approval creates (or links) a Farmer-role User with the farmerCode — an
  existing unlinked user with that email is linked and given the Farmer
  role; an email already linked to a DIFFERENT farmer → 409. **No
  password is created** (empty hash): the farmer sets their own password
  via the existing password-reset flow, and the approve response carries
  no `passwordHash`. Notifications reuse the R3 hook (dedicated
  portal-approval email/SMS builders); unconfigured they report
  `skipped-smtp-not-configured` / `skipped-not-configured`.
- UI: public form `#/farmer-portal-access`
  (`FarmerPortalAccessPage.tsx`), linked from the sign-in screen; "Portal
  Access Requests" admin queue in `FarmerManagementPage.tsx` mirroring
  the registration queue. The approve panel states plainly that no
  password is set. Documented in `docs/PORTAL_ACCESS.md`.
- **First-login limit (honest):** the reset link only reaches the farmer
  by email once SMTP is configured (gate G2, still open). Until then the
  admin must deliver the reset link out of band. Approval itself does not
  depend on G2 — only the first login does.
- Verified 2026-12-21: `tsc` clean, build passes (4.57s),
  `test:portal-access` 30/30 (isolated DB), `test:phases` 39/39, live
  smoke 82/82 (was 62/62; +20 D6 checks incl. request → approve →
  reset-flow login → farmer-scoped `/me`/`/collections` → reject → no
  login), browser QA `scripts/qa_portal_access_ui.mjs` 12/12 (headless
  Chromium; screenshots `qa_evidence/portal-access-ui-2026-12-21/`). One
  pre-existing finding from the QA probe, NOT a D6 defect: a signed-out
  page load fetches the business lists and gets console 401s (the context
  fetches before sign-in); zero 401s once signed in.

## Verification evidence (all in this copy, 2026-12-20, Node v24.22.1)

| Check | Result |
|---|---|
| `npx tsc --noEmit` | Clean, exit 0 (final tree, R2 and R3) |
| `npm run build` | Passes (~8 s R2; ~2 s R3) |
| `npm run test:security` | Passed (isolated seeded `test.db`) |
| `npm run test:demo-workflow` | Passed (isolated unseeded `ci-demo.db`) |
| `npm run test:phases` | **39/39 passed** (isolated seeded `ci-phases.db`, live API on :5000) |
| `scripts/live_smoke_check.sh` | **60/60 passed** (fresh `local.db`, API :5000 + Vite :3000; R3 extends the R2 29-check script — see detail below) |
| D3 (2026-12-20 evening) — `npm run test:farmer-phone` | **7/7 passed** (isolated unseeded `ci-d3-phone.db`): phone-only, contactNumber-only, both (contactNumber wins), neither (`''`), non-text phone/contactNumber → 400, sync farmer op phone-only |
| D3 — regression suites re-run | `test:demo-workflow` passed, `test:security` passed (isolated seeded DB), `test:phases` **39/39**, live smoke **61/61** (60 + new D3 `phone`→`contactNumber` check) |
| D6 (2026-12-21) — `npm run test:portal-access` | **30/30 passed** (isolated unseeded `ci-d6-portal.db`): consent v1, generic 404s, `contactNumber` aliasing, duplicate 409, consent/email/phone validation, admin queue auth, approve (new user / link existing / 409 for another farmer's email), no-password login 401, password set via reset flow, farmer-scoped portal, business API 403, re-approve 409, reject + re-request after rejection |
| D6 — migration 0004 | `migrate diff` (deployed scratch DB vs schema) empty — hand-written SQL is byte-for-byte equivalent to the schema; applied to the demo DB (`0004_portal_access_requests`) |
| D6 — regression suites re-run | `test:phases` **39/39**, live smoke **82/82** (62 + 20 new D6 checks), browser QA `scripts/qa_portal_access_ui.mjs` **12/12** (headless Chromium; screenshots `qa_evidence/portal-access-ui-2026-12-21/`) |
| Provider fail-closed probe | `PAYMENT_PROVIDER=razorpayx` without keys → clear error naming the missing keys, payment stays Pending |
| Source clone untouched | Verified (no files modified after the copy started) |
| Secret leak check | JWT fragment appears nowhere outside `.env` |

Live smoke detail (60 checks, 2026-12-20): everything from the R2 run
(`/healthz` UP, `/ready` READY, Vite :3000 loads; login 200 + session;
farmer create; collection 42.5 L, FAT 4.4, SNF 8.6 → **₹36.55/L, ₹1,553**;
pending-summary with `perFarmer`; finance login; disburse preview
simulation-only and does NOT reduce pending; real Pending payment created;
**stub settle → Completed**; re-settle → 409; pending ₹1,553 → ₹0; Bilona
batch + hash-chained trace `verified: true`; public consent endpoint;
farmer registration submit; admin sees it; admin list unauthenticated →
401; approve creates a Farmer; password-reset request 200-always; invoice
`gstUnverified: true` + CGST/SGST split + IGST field + warnings; unsigned
webhook fail-closed (503 in the R2 run, when the `.env` secret was empty;
401 in the R3 run, with the smoke test secret set); reset page and
farmer-register page serve)
PLUS the R3 checks: settle with no verified bank account → 400; bad IFSC /
short account number → 400 each; account add → 201 masked (`****1012`),
full number never in the body or list; verify → Verified; settling with
another farmer's verified account → 400; settlement row records the
`bankAccountId`; async settle (`STUB_ASYNC=1`) → 202 Processing with no
allocations and pending unchanged; re-settle while Processing → 409;
signed processed webhook → Completed, pending → ₹0; replay →
`replayed:true` with totalSettled unchanged (no double-settle); signed
failed webhook → Failed with pending unchanged; re-settle after Failed
allowed → 202; processed webhook after re-settle → Completed; approval
notification `skipped-no-email` (no linked user) and
`skipped-smtp-not-configured` (linked user, no SMTP); SMS
`skipped-not-configured`; provision `--dry-run` reports the admin and
writes nothing (twice), `--help` works. Test DBs, `local.db` and `dist/`
were removed after verification; regenerate with `prisma migrate deploy` +
`npm run seed` (see README for the Prisma engine workaround). One smoke
script fix during R3: the `.env` webhook secret is empty, so the script
sets its own test-only secret (`smoke-webhook-secret-test`) for the
smoke servers — never a real secret.


## Finish-first pass (2026-12-21) — all development items DONE

After the D6/D4 work, the remaining open development items (D2, D5, D7) and
two loose ends were closed in code and verified the same day. GitHub push
was explicitly ON HOLD during this pass (the App install link asks for a
login and does not work for Tecky) — nothing was pushed or deployed.

### D2 — notification `sent` path: DONE in code, verified against mocks
- `server/src/sms/sms.ts`: optional `MSG91_API_URL` env override (default
  unchanged). New `scripts/test_notifications.ts` (`npm run
  test:notifications`): mock SMTP + mock MSG91, **28/28** (three runs);
  real portal-access approve with mocks reports `email:sent, sms:sent`,
  and a rejecting provider reports `failed` on that channel while the
  approval still commits. Real delivery still needs gate G2.

### D5 — Redis-backed rate limiter: DONE in code, verified against a mock
- `server/src/middleware/redisStore.ts` (new, dependency-free RESP client)
  + `rateLimit.ts` rewrite behind `RATE_LIMIT_BACKEND=redis` (default
  `memory`, byte-identical default behaviour) with in-memory fallback +
  loud `[rate-limit][redis-fallback]` log. `RATE_LIMIT_BACKEND` documented
  in `.env.production.example`. New `scripts/test_rate_limit_redis.ts`
  (`npm run test:rate-limit-redis`): **12/12**. Real-Redis live check
  still open (no Redis on this VM).

### D7 — GST portal numbers, record-only: DONE in code
- Migration `0005_gst_portal_numbers` (5 nullable fields on `SalesOrder`,
  empty `migrate diff`); `PATCH /sales/orders/:id/portal-numbers`
  (Finance/CEO/Admin, audit `PORTAL_NUMBERS_RECORDED`); modal + PDF show
  recorded numbers or "NOT GENERATED — obtain from the GST portal".
  New `scripts/test_gst_portal_numbers.ts` (`npm run
  test:gst-portal-numbers`): **19/19**. GST still UNVERIFIED (gate G3);
  the ERP never generates an e-way bill / IRN. Stale paragraph in
  `docs/GST_CA_CHECKLIST.md` (modal hard-coding 2.5% / fabricated number)
  corrected.

### Loose ends: DONE
- Signed-out 401 probes: 17 → 0 per signed-out load (context syncs only
  on `dairyos:authenticated`; `/auth/me` 200 with no session, `/auth/logout`
  idempotent 200). New `scripts/qa_signed_out_401.mjs` (`npm run
  qa:signed-out-401`): **8/8, 0 total 401s**. Local demo DB repaired
  (5 D7 columns on `SalesOrder`).
- Offline cache now AES-GCM encrypted at rest (WebCrypto, device key in
  IndexedDB, same get/set API); `test:offline-full-mode` now **48/48**.
  The offline queue is still plain (see below). Canonical offline
  browser QA re-ran **20/20** after fixing its `cache-ready` check for
  the encrypted envelope (harness staleness, not an app bug).

### Verification of this pass (all in this copy, 2026-12-21, Node v24.22.1)

| Check | Result |
|---|---|
| `npx tsc --noEmit` | Clean, exit 0 (final tree) |
| `npm run build` | Passes |
| `npm run test:notifications` | **28/28** |
| `npm run test:rate-limit-redis` | **12/12** |
| `npm run test:gst-portal-numbers` | **19/19** |
| `npm run test:offline-full-mode` | **48/48** (was 42) |
| `npm run test:portal-access` | **30/30** |
| `npm run test:farmer-phone` | **7/7** |
| `npm run test:security` | Passed |
| `npm run test:demo-workflow` | Passed |
| `npm run test:phases` | **39/39** (live API :5000) |
| `scripts/live_smoke_check.sh` | **89/89** |
| `scripts/qa_offline_full_mode.mjs` | **20/20** (after cache-ready harness fix) |
| `scripts/qa_signed_out_401.mjs` | **8/8, 0 total 401s** |

## Still needs the user or someone else — the complete list

1. **Merchant payment credentials** (`docs/PAYMENTS.md`): RazorpayX or
   Cashfree keys + webhook secret, set in the environment only. The
   beneficiary registry and async `Processing` handling are done in code
   (R3); what remains is the provider-side beneficiary registration
   (fund_account_id / beneId in the RazorpayX / Cashfree dashboard) plus
   the credentials themselves. **ON HOLD by Tecky's decision 2026-12-21
   ("Payment abhi hold karo") — neither Razorpay nor Cashfree; do not
   seek or activate keys until she says otherwise.**
2. **SMTP credentials** (`docs/EMAIL.md`): `SMTP_HOST/PORT/SECURE/USER/PASS/
   FROM` + `APP_URL`, or reset emails stay off. The approval-email code
   exists (R3); sending needs the same SMTP account. SMS approval
   notifications additionally need MSG91 credentials (`SMS_PROVIDER`,
   `MSG91_AUTH_KEY`, `MSG91_SENDER_ID`, `MSG91_ROUTE`) and a confirmed
   template/flow in the MSG91 dashboard. **D6 note:** a farmer's first
   portal login needs the reset link by email, so until SMTP is
   configured the admin must deliver that link out of band.
3. **CA verification + sign-off** (`docs/GST_CA_CHECKLIST.md`) before any
   live invoice is issued.
4. **PostgreSQL rehearsal** (`docs/POSTGRES_REHEARSAL.md`) on a machine with
   Docker — migrate, backup, restore to scratch, row-count compare, boot
   against the restored DB, rollback practice. Not run here.
5. **Independent security review** of the R1 + R2 + R3 + D3/D6 changes before live use.
6. **First production admin provisioning** — the tool exists now
   (`npm run provision:admin`, see "R3 follow-ups"); it still has to be
   RUN at first boot with real env credentials, then the env vars unset.
   Seed still refuses in production by design; demo accounts must never
   exist in the live DB.
7. **Production run on Node 20.19** (CI pins it; this VM verified on 24.22.1).

## Known limitations carried over (not hidden)

- Offline full mode exists (D4, 2026-12-21): cached farmers/pricing,
  queued collections, server-wins re-pricing on sync. The offline snapshot
  cache is AES-GCM encrypted at rest (finish-first pass); the offline queue
  itself is still plain text, and there is no background sync, encrypted
  device store beyond the cache, or sign-out cache wipe yet.
- No real payment provider is activated; the stub is local/dev only.
  Provider-side beneficiary registration (fund_account_id / beneId) is
  still open in the RazorpayX / Cashfree dashboards.
- GST output is complete but unverified; e-invoicing / e-way-bill
  numbers are record-only (D7) — portal-issued numbers can be stored on
  the order/invoice/PDF, the ERP generates none (numbers must come from
  the GST portal).
- Rate limiting defaults to in-memory per process; a Redis-backed
  option exists (D5, env-gated) but is untested against a real Redis.
  The offline queue, webhook and settlement flows assume a single API
  replica unless the Redis limiter is enabled and verified.
- `test:demo-workflow` expects an unseeded DB and `test:phases` a seeded one;
  each suite needs its own isolated DB file (`test.db` / `ci-*.db`) — the
  scripts enforce this and refuse to run against `local.db` or `dev.db`.
- Approval-email and SMS send paths are verified end to end against
  local mock SMTP/MSG91 servers (D2, 28/28) — real delivery to a mailbox /
  handset is still unverified, no SMTP server or MSG91 credentials exist
  here (R3, gate G2).
- The bank-account UI section is browser-tested (D1, 17/17) and its
  deactivate badge fixed (2026-12-21).
- The `POST /farmers` phone quirk found in R3 is fixed (D3): the route
  accepts both `phone` and `contactNumber` (7/7).
