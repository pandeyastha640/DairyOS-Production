/**
 * Provision the FIRST production admin user — DairyOS ERP.
 *
 * prisma/seed.ts refuses to run when NODE_ENV=production by design, so
 * this script is the replacement for first-admin provisioning. It
 * creates exactly ONE admin user, from ENVIRONMENT variables only, and
 * refuses (exit non-zero, writing nothing) in every ambiguous case.
 *
 * Usage:
 *   PROVISION_ADMIN_EMAIL=admin@example.com \
 *   PROVISION_ADMIN_NAME="Admin Name" \
 *   PROVISION_ADMIN_PASSWORD='<strong password>' \
 *   npm run provision:admin [-- --dry-run]
 *
 *   --dry-run   Validate everything and report exactly what would be
 *               created, without writing anything.
 *   --help      Print this usage text.
 *
 * Environment (never argv — credentials in argv leak into shell history
 * and process lists — and never printed back):
 *   PROVISION_ADMIN_EMAIL     Valid email address for the new admin.
 *   PROVISION_ADMIN_NAME      Display name, non-empty, max 100 chars.
 *   PROVISION_ADMIN_PASSWORD  Minimum 12 characters, and must contain
 *                             at least one upper-case letter, one
 *                             lower-case letter, one digit and one
 *                             special character.
 *
 * Database rule (documented in docs/DEPLOYMENT.md §4):
 *   - DATABASE_URL missing → refuse.
 *   - DATABASE_URL pointing at Postgres (postgresql:// / postgres://)
 *     → a production database: refuse unless PROVISION_CONFIRM=1 is
 *     also set in the environment. This is the explicit confirmation
 *     that you really mean to write an admin into a production DB.
 *   - DATABASE_URL pointing at a local SQLite file (file:...) → a
 *     plain run is allowed (dev/test use).
 *   - Anything else → refuse (ambiguous database).
 *
 * Other refusals (all exit non-zero, writing nothing):
 *   - An admin-role User already exists in the database (checked by
 *     role, not by email — this script provisions the FIRST admin only).
 *   - A User with the given email already exists.
 *   - Missing or invalid env vars, weak password, database unreachable.
 *
 * The password is hashed with bcryptjs, 10 rounds — exactly as
 * prisma/seed.ts and server/src/routes/auth.ts do. On success only the
 * email, role and id are printed; the password is never printed.
 * Unset/remove PROVISION_ADMIN_* from the environment immediately
 * after a successful run.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';

// The admin role, hard-coded by design — the caller may NOT pick a role.
// server/src/permissions.ts: 'Admin' is the role that holds ALL
// permissions — every business read/write permission, settings:write,
// and users:read + users:write (the only role with users:write).
const ADMIN_ROLE = 'Admin';
// Legacy alias from permissions.ts normalizeRole(): pre-R1 code used
// 'Administrator'. Check for both when testing whether an admin exists.
const ADMIN_ROLE_ALIASES = ['Admin', 'Administrator'];

const MIN_PASSWORD_LENGTH = 12;
const MAX_NAME_LENGTH = 100;

const USAGE = `
Provision the FIRST admin user for DairyOS ERP.

Usage:
  PROVISION_ADMIN_EMAIL=admin@example.com \\
  PROVISION_ADMIN_NAME="Admin Name" \\
  PROVISION_ADMIN_PASSWORD='<strong password>' \\
  npm run provision:admin [-- --dry-run]

  --dry-run   Validate everything and report exactly what would be
              created, without writing anything.
  --help      Print this usage text.

Required environment variables (never pass credentials as arguments):
  PROVISION_ADMIN_EMAIL     Valid email address for the new admin.
  PROVISION_ADMIN_NAME      Display name, non-empty, max 100 characters.
  PROVISION_ADMIN_PASSWORD  Minimum ${MIN_PASSWORD_LENGTH} characters, with at least one
                            upper-case letter, one lower-case letter, one digit
                            and one special character.

Database rule:
  DATABASE_URL must be set. A Postgres DATABASE_URL (postgresql:// or
  postgres://) is treated as a production database and additionally
  requires PROVISION_CONFIRM=1. A local SQLite file: DATABASE_URL may be
  provisioned without confirmation. Any other DATABASE_URL is refused.

Refusals (exit non-zero, nothing written): an admin-role user already
exists; the email is already registered; missing/invalid env vars; weak
password; database unreachable.

After a successful run, unset/remove PROVISION_ADMIN_* from the
environment immediately. See docs/DEPLOYMENT.md §4.
`.trim();

function fail(message: string): never {
  console.error(`Refusing to provision admin: ${message}`);
  process.exit(1);
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function passwordProblems(password: string): string[] {
  const problems: string[] = [];
  if (password.length < MIN_PASSWORD_LENGTH) {
    problems.push(`at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  if (!/[a-z]/.test(password)) problems.push('one lower-case letter');
  if (!/[A-Z]/.test(password)) problems.push('one upper-case letter');
  if (!/[0-9]/.test(password)) problems.push('one digit');
  if (!/[^A-Za-z0-9]/.test(password)) problems.push('one special character');
  return problems;
}

type DbKind = 'postgres' | 'sqlite';

function classifyDatabaseUrl(raw: string | undefined): DbKind {
  if (!raw || !raw.trim()) {
    fail('DATABASE_URL is not set. Point it at the target database (file:... for local SQLite, postgresql:// for production) and retry.');
  }
  const url = raw.trim();
  if (url.startsWith('postgresql://') || url.startsWith('postgres://')) return 'postgres';
  if (url.startsWith('file:')) return 'sqlite';
  fail(`DATABASE_URL scheme is not recognised ("${url.split(':')[0]}:"). Only file: (local SQLite) and postgresql:// (production) are supported — ambiguous databases are refused.`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log(USAGE);
    return;
  }
  const unknown = args.filter((a) => a !== '--dry-run');
  if (unknown.length > 0) {
    fail(`Unknown argument(s): ${unknown.join(' ')}. See --help. Credentials are never accepted as arguments.`);
  }
  const dryRun = args.includes('--dry-run');

  const email = (process.env.PROVISION_ADMIN_EMAIL || '').trim().toLowerCase();
  const name = (process.env.PROVISION_ADMIN_NAME || '').trim();
  const password = process.env.PROVISION_ADMIN_PASSWORD || '';

  if (!email) fail('PROVISION_ADMIN_EMAIL is not set.');
  if (!isValidEmail(email)) fail(`PROVISION_ADMIN_EMAIL "${email}" is not a valid email address.`);
  if (!name) fail('PROVISION_ADMIN_NAME is not set or empty.');
  if (name.length > MAX_NAME_LENGTH) fail(`PROVISION_ADMIN_NAME is ${name.length} characters (max ${MAX_NAME_LENGTH}).`);
  if (!password) fail('PROVISION_ADMIN_PASSWORD is not set.');
  const weak = passwordProblems(password);
  if (weak.length > 0) {
    fail(
      `PROVISION_ADMIN_PASSWORD is too weak: it needs ${weak.join(', ')}. ` +
        `Minimum ${MIN_PASSWORD_LENGTH} characters with upper-case, lower-case, digit and special character.`,
    );
  }

  const dbKind = classifyDatabaseUrl(process.env.DATABASE_URL);
  if (dbKind === 'postgres' && process.env.PROVISION_CONFIRM !== '1') {
    fail(
      'DATABASE_URL points at Postgres — a production database. ' +
        'Set PROVISION_CONFIRM=1 in the environment to confirm you really mean to create the first admin there, then retry.',
    );
  }

  const prisma = new PrismaClient();
  try {
    // Database reachable? (A bad URL / down server must refuse, not crash.)
    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch (err: any) {
      fail(`Database is unreachable (${err?.message || err}). Check DATABASE_URL and that the database is running.`);
    }

    // First-admin-only: refuse if ANY admin-role user already exists.
    let existingAdmin;
    try {
      existingAdmin = await prisma.user.findFirst({
        where: { role: { in: ADMIN_ROLE_ALIASES } },
        select: { id: true, email: true, role: true },
      });
    } catch (err: any) {
      if (err?.code === 'P2021' || /does not exist in the current database/i.test(err?.message || '')) {
        fail('The database has no User table yet — run `npx prisma migrate deploy` against this DATABASE_URL first, then retry.');
      }
      throw err;
    }
    if (existingAdmin) {
      fail(
        `An admin-role user already exists (${existingAdmin.email}, role ${existingAdmin.role}). ` +
          'This script provisions the FIRST admin only — create further admins through the application.',
      );
    }

    const existingEmail = await prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (existingEmail) {
      fail(`A user with email ${email} already exists. Choose a different PROVISION_ADMIN_EMAIL.`);
    }

    if (dryRun) {
      console.log('Dry run — nothing was written. Would create:');
      console.log(`  email: ${email}`);
      console.log(`  name:  ${name}`);
      console.log(`  role:  ${ADMIN_ROLE}`);
      console.log(`  database: ${dbKind === 'postgres' ? 'Postgres (production)' : 'local SQLite'}`);
      console.log('Re-run without --dry-run to create this admin.');
      return;
    }

    // Same hashing as prisma/seed.ts and server/src/routes/auth.ts:
    // bcryptjs, 10 rounds.
    const passwordHash = await bcrypt.hash(password, 10);
    const created = await prisma.user.create({
      data: { email, name, role: ADMIN_ROLE, passwordHash },
      select: { id: true, email: true, role: true },
    });

    console.log('First admin created:');
    console.log(`  email: ${created.email}`);
    console.log(`  role:  ${created.role}`);
    console.log(`  id:    ${created.id}`);
    console.log('Unset/remove PROVISION_ADMIN_EMAIL, PROVISION_ADMIN_NAME and PROVISION_ADMIN_PASSWORD from the environment now.');
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(`Refusing to provision admin: ${err?.message || err}`);
  process.exit(1);
});
