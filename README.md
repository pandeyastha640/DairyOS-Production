# DairyOS Enterprise Dairy ERP — production build copy

DairyOS is a React and TypeScript dairy ERP with an Express API and Prisma persistence. It contains 20 management screens covering collection, quality, chilling, processing, herd and farmer records, inventory, sales, payments, reporting, AI and administration. **This directory is a fresh copy (no git history) built from the R1-rectified clone for production use — see [PRODUCTION_READINESS_REPORT.md](PRODUCTION_READINESS_REPORT.md) for the honest verdict: what is done and verified, and what still needs the owner (merchant credentials, SMTP credentials, CA sign-off, a PostgreSQL rehearsal, an independent security review).** The original R1 clone is untouched in `~/workspace/erp-dairy-local/`; the repo is on GitHub at https://github.com/pandeyastha640/DairyOS-Production and is not deployed anywhere. **One verdict: code-complete, external gates open, pilot/demo-ready only — NOT production-ready for live use.** New here? Start at [docs/START_HERE.md](docs/START_HERE.md) for the doc order and what is legacy.

## R1 rectification (2026-12-20, local only)

The 7 R0 production blockers were fixed in this clone and verified live
(`FINAL_ERP_CHECK_REPORT.md`): one SQLite local / PostgreSQL production
database story with a real migration (`prisma/migrations/0001_init/`),
a settlement ledger with a stub payment provider (no real money moves),
server-authoritative inventory/feed/product/distribution/packaging/
settings APIs, one versioned pricing formula controlled by settings,
JWT revocation + refresh rotation + TOTP MFA + password reset + a
canonical permission catalogue, an ack-based offline sync queue
(no fake offline mode), and SVKK modules (vermicompost/biochar/V-Char,
SHG, Bilona traceability, WhatsApp orders, Gauseva). Verdict:
**pilot-ready for a supervised SVKK demo/pilot, NOT production-ready**
— no real payment provider, GST unverified, no reset-email delivery,
PostgreSQL not yet rehearsed. `npm run lint` clean, `npm run build`
passes, `test:security` / `test:demo-workflow` / `test:phases` (39/39)
pass. Prisma engine binaries may need a manual download on this
network — see "Prisma engine binaries (fresh clones)" below.

## R2 production build (2026-12-20, this copy — not deployed)

Built from the R1 clone in this separate directory: real payment-provider
adapters (RazorpayX + Cashfree, credentials still required — nothing is
activated, no real money moves), complete GST invoice output with a CA
checklist (treatment still unverified), SMTP password-reset delivery,
farmer self-registration + consent with admin approval, API-first
DairyERPContext with cross-page refresh, PostgreSQL backup/restore/
migrate scripts + rehearsal runbook (rehearsal NOT run here — no Docker),
Node 20.19 pinned, env/hardening audit, deployment docs, and a live
smoke script (`scripts/live_smoke_check.sh`, 89/89 checks). Full
per-item status: [PRODUCTION_READINESS_REPORT.md](PRODUCTION_READINESS_REPORT.md).

## R3 follow-ups (2026-12-20, same day)

The two R2 code gaps are closed in code and verified live: a farmer
bank-account (beneficiary) registry with fail-closed settle wiring, and
the async payout state machine (`Pending → Processing → Completed /
Failed`) completed by the verified webhook. Also added:
registration-approval notifications (SMTP email + MSG91 SMS, both
unactivated — credentials still required) and a first-admin provisioning
script (`npm run provision:admin`, env-only credentials, `--dry-run`).
The live smoke script now covers all of it (**89/89 checks**). The five
external gates (payment credentials, SMTP credentials, CA GST sign-off,
PostgreSQL rehearsal, independent security review) are unchanged.

## Repository and planning (legacy docs — see [docs/START_HERE.md](docs/START_HERE.md) §8)

- [Architecture graph](docs/modernization/ARCHITECTURE_GRAPH.md)
- [Feature matrix for all 20 screens and future clients](docs/modernization/FEATURE_MATRIX.md)
- [Security and data integrity findings](docs/modernization/SECURITY_AND_DATA_INTEGRITY.md)
- [UI/UX blueprint](docs/modernization/UI_UX_BLUEPRINT.md)
- [Incremental release roadmap](docs/modernization/IMPLEMENTATION_ROADMAP.md)
- [Emergency demo runbook](docs/modernization/DEMO_RUNBOOK.md)
- [Emergency demo acceptance checklist](docs/modernization/DEMO_ACCEPTANCE_CHECKLIST.md)
- [Developer handover](DEVELOPER_HANDOVER_AND_FUTURE_ROADMAP.md)

## Local development

### Requirements

- Node.js **20.19.0** exactly (pinned: `.nvmrc`, `package.json`
  `engines: >=20.19.0 <21.0.0`, CI `setup-node: 20.19.0`). Use
  `nvm use` (or your version manager) before installing. The dev VM
  runs Node v24 and the R1 checks passed on it, but 20.19.0 is the
  pinned version — do not develop against a different major.
- npm and Git

### Prisma engine binaries (fresh clones)

`prisma generate` downloads engine binaries, and on this network the
download resets repeatedly (`ECONNRESET` from `binaries.prisma.sh`).
If `npx prisma generate` fails that way, use the workaround that
succeeded on 2026-12-20: download the three engine files (query,
schema, migration engines) with range/`curl` requests into
`node_modules/@prisma/engines/` and `node_modules/prisma/`, then
generate with checksum checking relaxed and the binaries pointed at
explicitly:

```bash
PRISMA_ENGINES_CHECKSUM_IGNORE_MISSING=1 \
PRISMA_SCHEMA_ENGINE_BINARY=node_modules/@prisma/engines/schema-engine-<platform> \
PRISMA_QUERY_ENGINE_BINARY=node_modules/@prisma/engines/libquery_engine-<platform>.so.node \
  npx prisma generate
```

(Replace `<platform>` with the engine file names for your OS/arch,
e.g. `debian-openssl-3.0.x` on this Linux VM.) A fresh clone on this
network will need that again, or a network without the reset
behaviour. Do not commit the downloaded binaries.

### Setup

1. Install from the lockfile. The current Vite/esbuild peer range requires the legacy peer resolver:

   ```bash
   npm ci --legacy-peer-deps
   ```

2. Create a local environment:

   ```bash
   cp .env.example .env
   ```

   `.env.example` ships a labelled local-dev-only `JWT_SECRET` — generate
   your own with `openssl rand -hex 32` if you prefer. Demo auth is
   enabled in the template (`DEMO_AUTH_ENABLED="true"`) so the seeded
   demo accounts can log in locally; never enable it on a deployed
   server. The default database URL uses an ignored local SQLite file
   (`prisma/local.db`); the tracked `prisma/dev.db` is sample data and
   should not be used for tests or production. `SEED_DEMO_PASSWORD` is
   already set in the template (`ABCD123` — see "Demo accounts" below).
   **Never copy this workspace's `.env` to production** — production
   uses `.env.production.example` as its template, with its own fresh
   secrets.

### Demo accounts (local dev only)

After `npm run seed` with `SEED_DEMO_PASSWORD` set, log in with any of
these — the password is `ABCD123` for all of them:

- `ceo@dairyos.enterprise` — CEO (Vikramaditya Singhania)
- `operations.manager@dairyos.enterprise` — Operations Manager (Dhaval Shah)
- `procurement.manager@dairyos.enterprise` — Procurement Manager (Kishan Patel)
- `finance.manager@dairyos.enterprise` — Finance Manager (Priya Sharma)
- `field.staff@dairyos.enterprise` — Field Staff (Vikram Joshi)
- `admin@dairyos.enterprise` — System Administrator

These accounts must never exist in a production database. The first
production admin is provisioned instead with `npm run provision:admin`
(env-only `PROVISION_ADMIN_*` credentials, `--dry-run` first — see
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) §4).

### Codespaces

1. On GitHub ([pandeyastha640/DairyOS-Production](https://github.com/pandeyastha640/DairyOS-Production)),
   create a codespace on `main` — setup runs automatically
   (`postCreateCommand` installs dependencies and runs
   `npm run setup:db`, which generates the Prisma client, applies the
   migrations and seeds the demo accounts).
2. Start the API and web client in two terminals: `npm run server`
   (terminal 1) and `npm run dev` (terminal 2).
3. Open the forwarded port **3000** and log in with a demo account
   (password `ABCD123`).

3. Set up the database (schema + demo data) — this is the only setup command:

   ```bash
   npm run setup:db
   ```

   It generates the Prisma client, applies the committed migrations (`prisma/migrations/0001_init` … `0006_tenant_isolation`) and seeds the demo data. It is idempotent — running it again on an up-to-date database changes nothing.

   **If `npx prisma db push` fails adding `tenantId` to non-empty tables, do NOT use `--force-reset` — it deletes your data. Run `npm run setup:db` instead:** a database built earlier with `db push` has tables + data but no migration history, so plain `migrate deploy` also fails on it (P3005); `setup:db` baselines migrations 0001–0005 as already applied and then applies only 0006, which backfills every existing row to the default tenant. See [docs/DATABASE.md](docs/DATABASE.md) ("Recovering a database built with `db push`").

   `npm run seed` skips demo user creation unless `SEED_DEMO_PASSWORD` is explicitly set. Seed data is for local development only.

4. Start the API and web client in separate terminals:

   ```bash
   npm run server
   npm run dev
   ```

   Open `http://localhost:3000`. The Vite development server proxies `/api` requests to the API on port 5000. API liveness is at `http://localhost:5000/healthz` and database readiness is at `/ready`.

## Checks

- `npm run lint` — TypeScript check
- `npm run build` — Vite production build
- `npm run test:security` — authentication/authorization regression checks; requires an isolated SQLite test DB and seeded test account
- `npm run test:demo-workflow` — isolated server workflow regression for auth, farmer, collection pricing/idempotency, receipt and payout simulation
- `npm run test:demo-browser` — Playwright/Chromium flow for login, farmer, collection, receipt, dashboard refresh, Hindi navigation and mobile width; requires running API/Vite and an isolated seeded test DB
- `npm run test:phases` — mutating API smoke suite; requires a running API on port 5000, test credentials, and an isolated SQLite file named `test.db` or `r0-*.db`
- `npm run launch:check` — read-only database/API/build preflight; results do not certify launch readiness
- `npm audit --omit=dev` — production dependency audit

Do not point integration checks at `prisma/dev.db` or a production database. The phase suite writes collection, dispatch, telemetry, payout, quality and audit records. Its pass result means only that the scripted response checks passed.

Legacy Playwright QA scripts under `scripts/` also perform operational mutations and may attempt notification or payout interactions. They were not run in R0; use only with a disposable local database and test-mode integrations. The focused `test:demo-browser` script is separate and cleans its synthetic farmer/collection records on normal completion.

## Database

SQLite is the local/dev provider (`DATABASE_URL=file:./local.db`,
migrations `prisma/migrations/0001_init` … `0006_tenant_isolation`, all 39 models).
Database setup is `npm run setup:db` — see "Setup" above.
PostgreSQL 16 is the production provider: switch the Prisma provider to
`postgresql`, generate/apply the Postgres migration, and deploy with
`docker compose -f docker-compose.yml -f docker-compose.postgres.yml
--profile postgres up`. The default `docker-compose.yml` runs the API
against a SQLite file volume and keeps `postgres` + `redis` behind the
`postgres` profile — it does not present Postgres as the live DB. Full
provider, backup/restore (`pg_dump`/`pg_restore`) and rollback procedure:
[docs/DATABASE.md](docs/DATABASE.md). Deploying the Docker + Postgres
stack, env checklist, and first-boot checks:
[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). The Postgres rehearsal
runbook (migrate on a copy → backup → restore to scratch → verify):
[docs/POSTGRES_REHEARSAL.md](docs/POSTGRES_REHEARSAL.md) — **not yet
run anywhere**; it must be run on a machine with Docker before any
production cutover. `prisma/dev.db` is tracked sample
data only; never use it for tests or production.

The PWA manifest and service worker are present, but durable offline synchronization is not implemented. The Android/Capacitor app and Farmer Portal are not implemented. Payments, notifications, tax calculations, hardware integrations and AI fallback behavior require the limitations described in the audit before operational use.
