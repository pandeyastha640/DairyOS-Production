# DairyOS ERP — Deployment Guide

Pilot-ready for a supervised SVKK demo/pilot, **NOT production-ready for
unsupervised live use** (see `FINAL_ERP_CHECK_REPORT.md`). This guide
covers deploying the Docker + PostgreSQL stack. Do not cut over to live
use until the items in [docs/POSTGRES_REHEARSAL.md](POSTGRES_REHEARSAL.md)
have actually been run on a machine with Docker, and the pre-live checks
at the end of this document all pass.

## 1. Architecture

| Service | Image | Role |
| --- | --- | --- |
| `web` | nginx:alpine-slim (built from `Dockerfile`) | Serves the React SPA, proxies `/api/` to the API |
| `api` | node:20.19-alpine (built from `Dockerfile.api`) | Express API on :5000, Prisma |
| `postgres` | postgres:16-alpine | Production database (behind the `postgres` profile) |
| `redis` | redis:7-alpine | Cache (behind the `postgres` profile) |

- Default `docker-compose.yml` runs the API against a **SQLite file
  volume** — local/dev only. Postgres is NOT the live DB there.
- `docker-compose.postgres.yml` wires the API to Postgres and defines
  the `postgres` + `redis` services. Production always uses both files
  with `--profile postgres`.
- Postgres and Redis host ports are bound to `127.0.0.1` only; the API
  port is also localhost-only. Only the `web` service (port 80) is
  publicly exposed. Put a TLS terminator (reverse proxy / load
  balancer) in front of port 80 before any internet exposure — this
  stack serves plain HTTP on its own.
- Data lives in named volumes: `dairyos_postgres_volume`,
  `dairyos_redis_volume`, `dairyos_api_sqlite_volume` (dev only).
  `docker compose down -v` **destroys the database** — never run it
  against a live stack.

### Multi-tenancy / tenant hosting

One deployment serves many companies (tenants) from a single shared
database — see `docs/TENANCY.md` for the isolation design. Each tenant
is reached either by subdomain (`<slug>.erp.yourdomain.example`) or by
the path fallback (`https://erp.yourdomain.example/t/<slug>/`). The
subdomain form needs **wildcard DNS** (`*.erp.yourdomain.example` → the
host) **and a wildcard TLS certificate** (`*.erp.yourdomain.example`)
on the TLS terminator, so every tenant subdomain is covered without a
per-tenant certificate; the path fallback needs neither — it works on
the bare domain with its normal certificate. Either way the API
itself is unchanged: tenant resolution is by subdomain first, then
path prefix, then the default tenant, and the login page shows which
company a URL belongs to. Set `TENANT_BASE_DOMAIN` to the deployment's
base domain (default `erp.example.com`); dev / no-DNS customers use
the `/t/<slug>/` path form.

## 2. Prerequisites

- Docker Engine + Docker Compose v2 on the deployment host.
- Node.js **20.19.0** exactly for local builds/CI (see `.nvmrc`;
  `package.json` engines: `>=20.19.0 <21.0.0`). The Docker images
  already pin `node:20.19-alpine`.
- A Postgres migration generated from the schema. The tracked
  `prisma/migrations/0001_init/migration.sql` is **SQLite DDL** — never
  apply it to Postgres. Generate the Postgres migration first
  (docs/DATABASE.md §1, and the rehearsal runbook).
- Secrets generated on the deployment host, never committed:
  `openssl rand -hex 32` for `JWT_SECRET`; a strong random password
  for `POSTGRES_PASSWORD`.

## 3. Environment checklist

Copy `.env.production.example` to `.env.production` (or export the
variables in the deployment environment) and fill every value. **Do
not edit the example files in the repo — they are templates.**

| Variable | Required | Notes |
| --- | --- | --- |
| `NODE_ENV` | yes | `production` |
| `PORT` | no | `5000` (default) |
| `POSTGRES_DB` | no | `dairyos_prod` (default) |
| `POSTGRES_USER` | no | `dairy_admin` (default) |
| `POSTGRES_PASSWORD` | **yes** | Strong random password. No default exists; compose refuses to start without it. |
| `DATABASE_URL` | **yes** | `postgresql://dairy_admin:<password>@postgres:5432/dairyos_prod?schema=public` — in compose this is set by the override file; set it directly for non-compose runs. Must never point at SQLite in production. |
| `JWT_SECRET` | **yes** | ≥ 32 chars, unique to this deployment. The API refuses to start with a short or placeholder secret in production (`server/src/middleware/auth.ts`). |
| `CORS_ORIGINS` | **yes** | Comma-separated exact origins, e.g. `https://erp.yourdomain.example`. Empty means no cross-origin credentialed calls are allowed (same-origin via nginx still works). |
| `PAYMENT_WEBHOOK_SECRET` | yes, if webhooks used | HMAC secret shared with the payment provider. Webhook verification fails closed without it (503). |
| `PAYMENT_PROVIDER` | no | **Unset (fail-closed)** — no provider configured means settle throws and no money moves. `stub` is local/dev only and must never be a production default. Set to `razorpayx` or `cashfree` only after the merchant account is live and the webhook secret is configured (see docs/PAYMENTS.md). Payment is currently **on hold** by owner decision (2026-12-21): no Razorpay/Cashfree activation. |
| `REDIS_URL` | no | `redis://redis:6379` in compose (set by the override file). |
| `MONGODB_URI` | no | Optional dual-store. Leave unset for SQLite/Postgres-only operation; `/ready` reports MongoDB as standby. |
| `GEMINI_API_KEY` | no | Optional AI features; heuristic fallback is used without it. |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_SECURE` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` / `APP_URL` | no | Password-reset + registration-approval email (see docs/EMAIL.md). Mail is off until `SMTP_HOST` + `SMTP_FROM` are set. |
| `SMS_PROVIDER` / `MSG91_AUTH_KEY` / `MSG91_SENDER_ID` / `MSG91_ROUTE` | no | Registration-approval SMS via MSG91 (see docs/FARMER_REGISTRATION.md). `SMS_PROVIDER=msg91`, route `"4"` (transactional) by default. SMS is off until the keys are set; approvals still succeed without it. |
| `PROVISION_ADMIN_EMAIL` / `PROVISION_ADMIN_NAME` / `PROVISION_ADMIN_PASSWORD` / `PROVISION_CONFIRM` | first boot only | First-admin provisioning (`npm run provision:admin`, see §4). Set only for the provisioning run; unset immediately afterwards. `PROVISION_CONFIRM=1` is required for a Postgres `DATABASE_URL`. |
| `DEMO_AUTH_ENABLED` | no | **Leave unset (OFF) in production.** Demo-account password login is local-dev only; do not set it to `true` anywhere near a live deployment. |
| `SEED_DEMO_PASSWORD` | no | **Never set in production.** The seed refuses to run when `NODE_ENV=production` and would create demo accounts otherwise. |
| `TWILIO_*` / `WHATSAPP_*` | no | Only if live notifications are wired up. |
| `POSTGRES_HOST_PORT` / `REDIS_HOST_PORT` | no | Host port bindings; defaults `127.0.0.1:5432` / `127.0.0.1:6379` (localhost-only). |
| `BACKUP_DIR` / `BACKUP_RETENTION_DAYS` | no | For `scripts/backup_postgres.sh`; defaults `./backups` / `30`. |
| `DEFAULT_LACTOSCAN_BAUD` / `DEFAULT_INTAKE_TANK` | no | Hardware defaults; `9600` / `TANK-B`. |

## 4. Deploy (Docker + Postgres)

```bash
# 0. On the deployment host, with secrets in the environment:
export POSTGRES_PASSWORD='<strong random password>'
export JWT_SECRET='<openssl rand -hex 32 output>'

# 1. Build and start the stack (Postgres health-gates the API):
docker compose -f docker-compose.yml -f docker-compose.postgres.yml --profile postgres up -d --build

# 2. Apply migrations (backup first if the DB already holds data):
./scripts/migrate_postgres.sh --compose

# 3. Verify:
curl -s http://localhost:5000/healthz   # {"status":"UP",...}
curl -s http://localhost:5000/ready     # {"status":"READY","database":"CONNECTED",...}
curl -s http://localhost/api/v1/health  # via nginx: {"status":"UP","ready":true,...}
docker compose -f docker-compose.yml -f docker-compose.postgres.yml --profile postgres ps
```

First deployment creates an **empty** database (migrations only). There
are no users yet: provision the first admin with
`scripts/provision_first_admin.ts` — **never by running the demo seed,
which refuses in production by design** (`prisma/seed.ts` throws when
`NODE_ENV=production`). The script is the replacement for first-admin
provisioning:

```bash
# 1. Dry-run first — validates everything, writes nothing:
PROVISION_ADMIN_EMAIL=admin@yourdomain.example \
PROVISION_ADMIN_NAME="Admin Name" \
PROVISION_ADMIN_PASSWORD='<min 12 chars, upper + lower + digit + special>' \
DATABASE_URL="postgresql://dairy_admin:<password>@postgres:5432/dairyos_prod?schema=public" \
PROVISION_CONFIRM=1 \
npm run provision:admin -- --dry-run

# 2. Run for real (same env, without --dry-run):
PROVISION_ADMIN_EMAIL=admin@yourdomain.example \
PROVISION_ADMIN_NAME="Admin Name" \
PROVISION_ADMIN_PASSWORD='<same strong password>' \
DATABASE_URL="postgresql://dairy_admin:<password>@postgres:5432/dairyos_prod?schema=public" \
PROVISION_CONFIRM=1 \
npm run provision:admin

# 3. Immediately unset/remove the PROVISION_ADMIN_* variables from the
#    environment — they must not linger on the host.
unset PROVISION_ADMIN_EMAIL PROVISION_ADMIN_NAME PROVISION_ADMIN_PASSWORD PROVISION_CONFIRM
```

Rules enforced by the script (exit non-zero, nothing written, on any
of these):

- The admin role is hard-coded to `Admin` — the role holding all
  permissions in `server/src/permissions.ts` (the only role with
  `users:write`). The caller cannot pick a role, and credentials are
  never accepted as command-line arguments (they leak into shell
  history / process lists) — environment only, and the password is
  never printed.
- Email must be a valid format; name non-empty, max 100 chars;
  password minimum 12 characters with at least one upper-case letter,
  one lower-case letter, one digit and one special character.
- Refuses if an admin-role user already exists (checked by role — this
  provisions the **first** admin only), if the email is already
  registered, or if the database is unreachable.
- **Production-database rule:** a `DATABASE_URL` pointing at Postgres
  (`postgresql://` / `postgres://`) requires `PROVISION_CONFIRM=1` in
  the environment. A local SQLite `file:` database may be provisioned
  without confirmation. A missing `DATABASE_URL`, or any other scheme,
  is refused. Ambiguous cases refuse.
- `--help` prints the full usage text. On success only the email, role
  and id are printed. The password is hashed with bcryptjs, 10 rounds —
  exactly as `prisma/seed.ts` and `server/src/routes/auth.ts` do.

Demo accounts (`@dairyos.enterprise`) must never exist in a production
database.

## 5. Backup, restore, rollback

- **Backup:** `./scripts/backup_postgres.sh --compose` (or without
  `--compose` against a reachable host). Produces a timestamped
  `backups/dairyos_prod_YYYYMMDD-HHMMSS.dump`. Copy it off the host
  immediately; local retention is 30 days by default. Schedule it
  (cron/systemd timer) at least daily; before every migration and
  every release, take an extra backup.
- **Restore (verify):** `./scripts/restore_postgres.sh <dump>
  dairyos_restore_test` — restores into a scratch database and asks
  you to type the target name to confirm. Verify row counts afterwards
  (see docs/POSTGRES_REHEARSAL.md).
- **Restore (live):** only with `--force-live` plus typing the live
  database name at the prompt, after stopping the `api` service. See
  `scripts/restore_postgres.sh` and docs/DATABASE.md §5.
- **Rollback:** Prisma Migrate has no migrate-down. Roll back a bad
  migration by restoring the pre-migration backup (preferred — returns
  schema and data) or by a forward fix migration. Never hand-edit the
  `_prisma_migrations` table. Record the rollback in the release
  notes with the migration name, backup file, and verification query.

## 6. First-boot checklist (before announcing the service)

- [ ] `docker compose ... ps` shows all four services healthy.
- [ ] `/healthz` → 200 `UP`; `/ready` → 200 `READY`,
      `database: CONNECTED`; `/api/v1/health` → `ready: true`.
- [ ] `npx prisma migrate status` (inside the api container) shows
      all migrations applied, none pending.
- [ ] First admin provisioned with `scripts/provision_first_admin.ts`
      (`--dry-run` first, then the real run, then the
      `PROVISION_ADMIN_*` variables unset — see §4). No demo accounts
      in the production DB
      (`SELECT count(*) FROM "User" WHERE email LIKE '%dairyos.enterprise'`
      → 0).
- [ ] `seller.*` and `gst.rate.*` SystemSettings hold the real
      registered seller details — the seed values are SAMPLE /
      UNVERIFIED placeholders, and invoices are flagged
      `gstUnverified: true` until a CA confirms them.
- [ ] `CORS_ORIGINS` lists only the real frontend origin(s).
- [ ] TLS is terminated in front of port 80; plain HTTP is not
      exposed to the internet.
- [ ] A backup has been taken AND restored to a scratch DB and row
      counts verified (docs/POSTGRES_REHEARSAL.md).
- [ ] `PAYMENT_PROVIDER` is unset (fail-closed, no money moves) unless a
      real provider has been integrated and tested end-to-end. Payment
      is on hold by owner decision (2026-12-21) — do not activate
      Razorpay/Cashfree.
- [ ] `DEMO_AUTH_ENABLED` is unset; `SEED_DEMO_PASSWORD` is unset.
- [ ] Logs show no secret material (tokens/passwords are never
      logged; the password-reset token is console-logged in dev only).

## 7. What to verify before going live

1. **Postgres rehearsal run** (migrate on a copy → backup → restore
   to scratch → verify row counts → app boot) — completed, on a
   machine with Docker. See docs/POSTGRES_REHEARSAL.md.
2. **Real payment provider** integrated and tested, or an explicit
   decision that settlements stay manual/stub.
3. **GST output** confirmed with a CA (`gstUnverified: true` until
   then).
4. **Password-reset email delivery** wired (today the token is only
   console-logged in non-production).
5. **Independent security review** of the R1 changes.
6. **Load/availability check:** single api replica, in-memory rate
   limiters, and in-memory login lockout are per-process — fine for
   the pilot, but document the scaling limit before adding replicas.

## 8. Operations notes

- **Logs:** `docker compose ... logs -f api`. Request logs contain
  method/path/status/duration only — no headers, bodies, cookies or
  tokens. Errors are logged server-side; `/ready` and `/api/v1/health`
  return generic messages, never raw DB error text.
- **Rate limits:** in-memory, per client IP —
  `/api/v1/auth` 100 req / 15 min; payment webhook 60 req / min
  (429 + `Retry-After`). Login additionally locks an account for 15
  min after 5 failed attempts per email+IP. Per-process only; see §7.6.
- **Trust proxy:** the API trusts one proxy hop (nginx). If another
  proxy/load balancer is added in front, review `app.set('trust proxy', 1)`
  in `server/src/index.ts` — trusting too many hops lets a client spoof
  its IP and bypass per-IP limits.
- **Upgrades:** pull, rebuild (`--build`), backup, migrate, verify.
  Never `down -v` on a live stack.
- **Node version:** local builds and CI pin Node **20.19.0**
  (`.nvmrc`, `package.json` engines `>=20.19.0 <21.0.0`, CI
  `setup-node` 20.19.0). The Docker images pin `node:20.19-alpine`.
  If Prisma engine binaries fail to download on a fresh clone
  (ECONNRESET on this network), see the workaround in README.md
  ("Prisma engine binaries" section).
