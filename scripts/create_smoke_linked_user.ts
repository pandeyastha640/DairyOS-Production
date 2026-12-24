/**
 * Create a fresh, unlinked demo user for the live smoke check.
 *
 * The smoke script's "approve with linked user" check links an EXISTING
 * user to the newly approved farmer. It used to reuse
 * operations.manager@dairyos.enterprise on every run, but that user is
 * already linked to a farmer from an earlier run, so approve now returns
 * 409 ("already linked") and the check fails on repeat runs.
 *
 * This helper creates one brand-new user per run (unique email, random
 * bcrypt-hashed password that is never printed, role "Field Staff",
 * farmerCode null) and prints ONLY its email on stdout, so the smoke
 * script can pass it as `userEmail` to the approve call. The user is
 * throwaway demo-DB data, like the smoke script's own Reg Test farmers.
 *
 * Usage (from the project root, same DB as the smoke servers):
 *   SMOKE_LINKED_SUFFIX=<run-suffix> npx tsx scripts/create_smoke_linked_user.ts
 *
 * Refuses (exit non-zero, writing nothing) when DATABASE_URL is missing
 * or points at Postgres — this helper is for the local SQLite demo DB
 * only, never a production database.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { DEFAULT_TENANT_ID } from '../server/src/tenant';

const prisma = new PrismaClient();

async function main(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL ?? '';
  if (!databaseUrl) {
    console.error('DATABASE_URL missing — refusing to create a user.');
    process.exit(1);
  }
  if (/^postgres(ql)?:/i.test(databaseUrl)) {
    console.error('DATABASE_URL points at Postgres — refusing (demo SQLite DB only).');
    process.exit(1);
  }
  const suffix = (process.env.SMOKE_LINKED_SUFFIX ?? '').replace(/[^A-Za-z0-9]/g, '');
  if (!suffix) {
    console.error('SMOKE_LINKED_SUFFIX missing — refusing (email must be unique per run).');
    process.exit(1);
  }
  const email = `smoke.linked.${suffix}@dairyos.enterprise`;
  // Tenant-aware (Phase 3): the smoke DB is the single-tenant demo DB,
  // so the linked user belongs to the default tenant; email alone is no
  // longer a unique key (@@unique([tenantId, email])).
  const existing = await prisma.user.findUnique({ where: { tenantId_email: { tenantId: DEFAULT_TENANT_ID, email } } });
  if (existing) {
    // Same suffix re-run: reuse the already-created unlinked user.
    if (existing.farmerCode) {
      console.error(`User ${email} is already linked to farmer ${existing.farmerCode} — refusing.`);
      process.exit(1);
    }
    console.log(email);
    return;
  }
  const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
  await prisma.user.create({
    data: {
      tenantId: DEFAULT_TENANT_ID,
      email,
      name: 'Smoke Linked User',
      role: 'Field Staff',
      passwordHash,
      farmerCode: null,
    },
  });
  // Only the email is printed — the random password is never shown.
  console.log(email);
}

main()
  .catch((error: unknown) => {
    console.error('create_smoke_linked_user failed:', error instanceof Error ? error.message : error);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
