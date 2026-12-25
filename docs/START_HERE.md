# DairyOS — start here

Read in this order. Everything else in the repo is either a dated
snapshot or legacy — see the bottom of this page.

## 1. Current docs (read in this order)

1. `README.md` — what this copy is, setup, demo accounts, Codespaces,
   checks. Verdict in one sentence: code-complete, external gates open,
   pilot/demo-ready only — **NOT production-ready for live use**.
2. `docs/DEPLOYMENT.md` — Docker + PostgreSQL deploy, env checklist,
   first-admin provisioning, first-boot checklist.
3. `docs/DATABASE.md` — SQLite (local/dev) vs PostgreSQL 16
   (production), migrations, backup/restore, rollback.
4. `docs/POSTGRES_REHEARSAL.md` — the rehearsal runbook. **Not yet run
   anywhere**; it must be run on a machine with Docker before any
   production cutover.
5. `docs/PAYMENTS.md` — settlement, providers, webhooks, beneficiary
   registry. **Payment is ON HOLD by owner decision (2026-12-21): no
   Razorpay/Cashfree, do not ask for keys.**
6. `docs/FARMER_REGISTRATION.md` — farmer self-registration + consent
   (routes mounted in `server/src/index.ts`).
7. `docs/PORTAL_ACCESS.md` — farmer portal-access requests (routes
   mounted in `server/src/index.ts`).
8. `docs/OFFLINE_FULL_MODE.md` — offline cache, sync, reconciliation.
9. `docs/EMAIL.md` — password-reset / approval email (SMTP).
10. `docs/GST_CA_CHECKLIST.md` — GST output checklist (CA sign-off
    still open).
11. `docs/DairyOS_Enterprise_ERP_Specification_and_Roadmap.md` — the
    original product specification (reference).

## 2. Demo accounts and environments

- Local dev only, password `ABCD123` for all of them (seeded by
  `npm run seed` when `SEED_DEMO_PASSWORD` is set):
  `ceo@dairyos.enterprise`, `operations.manager@dairyos.enterprise`,
  `procurement.manager@dairyos.enterprise`,
  `finance.manager@dairyos.enterprise`, `field.staff@dairyos.enterprise`,
  `admin@dairyos.enterprise`. See README.md "Demo accounts".
- `DEMO_AUTH_ENABLED` gates demo-account password login only (there is
  no demo role switching any more). It is `"true"` in `.env.example`
  for local use and must **never** be `"true"` in production.
- `.env.example` ships a labelled local-dev-only `JWT_SECRET`. That
  value, and the demo password, are the only secrets in this repo.
- **Never copy this workspace's `.env` to production.** Production
  uses `.env.production.example` as its template, with fresh secrets
  generated on the deployment host (`openssl rand -hex 32` for
  `JWT_SECRET`, a strong random `POSTGRES_PASSWORD`). The first
  production admin is provisioned with `npm run provision:admin`
  (env-only `PROVISION_ADMIN_*`, `--dry-run` first), never by seeding.

Database setup is `npm run setup:db` — the only setup command
(Prisma generate → migrations → seed). If `npx prisma db push` fails
adding `tenantId` to non-empty tables, do NOT use `--force-reset` —
run `npm run setup:db` instead; it baselines the migrations a
`db push`-built database already reflects and applies only
`0006_tenant_isolation`, backfilling every existing row to the
default tenant. Plain `npx prisma migrate deploy` does not fix that
case (P3005). Details: `docs/DATABASE.md` ("Recovering a database
built with `db push`").

## 3. Static demo mode (no server)

`npm run build:demo` builds with `VITE_DEMO_MODE=true` (see
`vite.config.ts`): the app runs entirely in the browser against
bundled static demo data, with no API, no database and no offline
mode. It is a click-through demo only — nothing entered in it is
saved anywhere. The live app (`npm run dev` + `npm run server`) is
the only real mode.

## 4. Calf theme, cursor and farm background (2026-12-24)

- Theme: warm cream / terracotta, defined in `src/index.css`.
- Cursor: the calf mascot (`public/calf-cursor.png`, 48×48 px,
  transparent, built from `public/calf-cursor-source.jpg`) is the
  mouse pointer, hotspot 24 24 (centre of the calf). It is set by the
  "🐄 Calf cursor" block in `src/index.css`.
- Background: `public/farm-background.jpg` (calf at the fence, grazing
  cows, milk can, clay pot, morning sun) is the app backdrop, washed
  with a warm cream gradient and a slight blur; set by the
  "farm background" block in `src/index.css`, right after the cursor
  block. If the image fails to load, the plain warm cream shows.
- To remove the cursor: delete the whole "🐄 Calf cursor" block in
  `src/index.css` — the app falls back to the normal cursor. To
  remove the background: delete the `body::before` farm-background
  block in the same file. To remove both files as well, delete
  `public/calf-cursor.png`, `public/calf-cursor-source.jpg` and
  `public/farm-background.jpg`.

## 5. MongoDB scripts (optional dual-store)

`MONGODB_URI` is optional; without it the app runs SQLite/Postgres
only and `/ready` reports MongoDB as standby.

- `npm run db:export` — exports the current database to
  `prisma/data_dump.json` (synthetic/sample data; regenerable, not
  tracked as source of truth).
- `npm run db:mongo:start` — starts a local MongoDB.
- `npm run db:mongo:import` — imports `prisma/data_dump.json` into
  MongoDB (run `db:export` first if the dump is missing).
- `npm run db:mongo:view` — inspects what is in MongoDB.

## 6. Demo-only data — do not treat as real

- **Federation societies:** `GET /api/v1/federation/societies`
  returns a hardcoded list (`server/src/routes/federation.ts`:
  VDCS-01… — Anand/Borsad societies with made-up member counts,
  litres and turnover). Demo-only; there is no federation data in
  the database.
- **IoT devices:** `GET /api/v1/iot/devices`
  (`server/src/routes/iot.ts`) prepends four hardcoded devices
  (`IOT-LACTO-01` Lactoscan, `IOT-SCALE-01` scale, `IOT-SILO-RTD-A`,
  `IOT-SILO-LVL-A`) to whatever `IoTDevice` rows exist in the
  database. The four hardcoded ones are demo-only placeholders, not
  connected hardware — their "ONLINE" status and readings are
  invented. Real devices are registered via
  `POST /api/v1/iot/register-device` and stored as `IoTDevice` rows.

## 7. Windows launchers

`start_dairyos.bat` (repo root) and `scripts/launch_on_desktop.ps1`
are convenience wrappers that start the dev servers on Windows. The
canonical start on any OS is `npm run server` (terminal 1) +
`npm run dev` (terminal 2).

## 8. Legacy / superseded docs — history only, do not follow

- `docs/modernization/*` (architecture graph, feature matrix,
  security findings, UI/UX blueprint, roadmaps, demo runbooks)
- `ROADMAP.md`
- `DEVELOPER_HANDOVER_AND_FUTURE_ROADMAP.md`
- `ORGANIZATION_HANDOVER_MANUAL.md`

Also dated snapshots, not current docs: `FINAL_ERP_CHECK_REPORT.md`,
`PRODUCTION_READINESS_REPORT.md`, `BLOCKERS_LIST.md`,
`RELEASE_NOTES.md`, `R1_SCHEMA.md`, `CODEBASE_OVERVIEW.md`,
`ERP_REPO.md` (R0–R3 verification reports as of 2026-12-20/21).
Where they disagree with the current docs above, the current docs
win — in particular the counts are now **39 models / 40 tables**
(39 model tables + `_prisma_migrations`), live smoke **89/89**,
`test:offline-full-mode` **48/48**.
