// probe-db-state.ts — checks whether the database at DATABASE_URL is a
// pre-tenant database built with `prisma db push` (tables + data exist,
// but NO `_prisma_migrations` history, NO Tenant table, NO tenantId
// column yet). Used by scripts/setup-db.sh before baselining 0001–0005:
// baselining the wrong database would mark migrations applied that
// never ran, so this probe is the safety gate.
//
// Why a script and not `prisma db execute`: `db execute` prints only
// "Script executed successfully." — SELECT results are never shown,
// so a marker SELECT can never be grepped; and bare `db execute`
// without --url/--schema is rejected by Prisma 6.19. This script uses
// the generated Prisma client ($queryRaw), which returns real rows.
//
// Output:
//   SETUPDB_PRE_TENANT_DB        — all four conditions hold (exit 0)
//   SETUPDB_NOT_PRE_TENANT_DB …  — anything else (exit 1, counts shown)
// Never writes anything; read-only by construction.
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

async function count(sql: string): Promise<number> {
  const rows = await prisma.$queryRawUnsafe<Array<{ c: unknown }>>(sql);
  return Number(rows[0]?.c ?? 0);
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL ?? '';
  const isPostgres =
    url.startsWith('postgres://') || url.startsWith('postgresql://');
  let user = 0;
  let tenant = 0;
  let migrations = 0;
  let tenantId = 0;
  if (isPostgres) {
    user = await count(
      `SELECT count(*) AS c FROM information_schema.tables WHERE table_schema='public' AND table_name='User'`,
    );
    tenant = await count(
      `SELECT count(*) AS c FROM information_schema.tables WHERE table_schema='public' AND table_name='Tenant'`,
    );
    migrations = await count(
      `SELECT count(*) AS c FROM information_schema.tables WHERE table_schema='public' AND table_name='_prisma_migrations'`,
    );
    tenantId = await count(
      `SELECT count(*) AS c FROM information_schema.columns WHERE table_schema='public' AND table_name='User' AND column_name='tenantId'`,
    );
  } else {
    user = await count(
      `SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name='User'`,
    );
    tenant = await count(
      `SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name='Tenant'`,
    );
    migrations = await count(
      `SELECT count(*) AS c FROM sqlite_master WHERE type='table' AND name='_prisma_migrations'`,
    );
    tenantId = await count(
      `SELECT count(*) AS c FROM pragma_table_info('User') WHERE name='tenantId'`,
    );
  }
  if (user > 0 && tenant === 0 && migrations === 0 && tenantId === 0) {
    console.log('SETUPDB_PRE_TENANT_DB');
  } else {
    console.log(
      `SETUPDB_NOT_PRE_TENANT_DB user=${user} tenant=${tenant} migrations=${migrations} tenantId=${tenantId}`,
    );
    process.exitCode = 1;
  }
  await prisma.$disconnect();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
