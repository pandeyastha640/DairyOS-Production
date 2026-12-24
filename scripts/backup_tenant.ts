import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Per-tenant logical backup (Phase 3, checklist §C step 8).
 *
 * One physical database holds every tenant, so a backup is LOGICAL: for
 * each of the 39 tenant-owned models, export the rows whose tenantId is
 * the requested tenant's, into one JSON file. The Tenant registry itself
 * is shared and is NOT exported (the target tenant must already exist,
 * or be created first, at restore time).
 *
 * Usage:
 *   npm run backup:tenant -- --tenant <slug> [--out <dir>]
 *
 * Output: <out>/<slug>-<yyyy-mm-dd-HHmm>.json — one file holding a
 * `manifest` (tenant slug/id, exportedAt, per-model row counts, total)
 * plus `data` (rows per model, in Prisma JSON form).
 *
 * SECURITY: the file contains the tenant's full data, including password
 * hashes and token hashes — treat it as credential-bearing: store it
 * encrypted / access-controlled, never in the repo, never emailed.
 *
 * RESTORE RULES (see docs/TENANCY.md): restore ONLY into a tenant with
 * the SAME slug, or into a brand-new tenant. NEVER restore one tenant's
 * dump into a DIFFERENT existing tenant. Restore is a script/operator
 * procedure, not an API endpoint — there is intentionally no restore
 * route. The three token tables (RefreshToken, RevokedToken,
 * PasswordResetToken) are exported for audit completeness but must NEVER
 * be restored: sessions and reset tokens are re-issued, never resurrected.
 * Test the restore quarterly on a scratch database.
 */

// All 39 tenant-owned models (every model with a tenantId column; the
// shared Tenant registry is the only model excluded). The delegate name
// is the camelCase Prisma client property for the model.
const TENANT_OWNED_MODELS: Array<{ model: string; delegate: string }> = [
  { model: 'User', delegate: 'user' },
  { model: 'Farmer', delegate: 'farmer' },
  { model: 'Cattle', delegate: 'cattle' },
  { model: 'FeedItem', delegate: 'feedItem' },
  { model: 'MilkCollectionRecord', delegate: 'milkCollectionRecord' },
  { model: 'QualityTestRecord', delegate: 'qualityTestRecord' },
  { model: 'ChillingTank', delegate: 'chillingTank' },
  { model: 'ProcessingBatch', delegate: 'processingBatch' },
  { model: 'ProductMaster', delegate: 'productMaster' },
  { model: 'PackagingItem', delegate: 'packagingItem' },
  { model: 'InventoryItem', delegate: 'inventoryItem' },
  { model: 'DistributionRoute', delegate: 'distributionRoute' },
  { model: 'SalesOrder', delegate: 'salesOrder' },
  { model: 'PaymentTransaction', delegate: 'paymentTransaction' },
  { model: 'AuditLogEntry', delegate: 'auditLogEntry' },
  { model: 'SystemSetting', delegate: 'systemSetting' },
  { model: 'CattleReproductionRecord', delegate: 'cattleReproductionRecord' },
  { model: 'VaccinationRecord', delegate: 'vaccinationRecord' },
  { model: 'IoTDevice', delegate: 'ioTDevice' },
  { model: 'PaymentWebhookLog', delegate: 'paymentWebhookLog' },
  { model: 'PricingVersion', delegate: 'pricingVersion' },
  { model: 'RefreshToken', delegate: 'refreshToken' },
  { model: 'RevokedToken', delegate: 'revokedToken' },
  { model: 'PasswordResetToken', delegate: 'passwordResetToken' },
  { model: 'PaymentAllocation', delegate: 'paymentAllocation' },
  { model: 'PaymentSettlement', delegate: 'paymentSettlement' },
  { model: 'BankAccount', delegate: 'bankAccount' },
  { model: 'InventoryMovement', delegate: 'inventoryMovement' },
  { model: 'SoilInput', delegate: 'soilInput' },
  { model: 'SoilInputSale', delegate: 'soilInputSale' },
  { model: 'ShgGroup', delegate: 'shgGroup' },
  { model: 'ShgMember', delegate: 'shgMember' },
  { model: 'BilonaBatch', delegate: 'bilonaBatch' },
  { model: 'TraceabilityEvent', delegate: 'traceabilityEvent' },
  { model: 'WhatsappOrder', delegate: 'whatsappOrder' },
  { model: 'GausevaRecord', delegate: 'gausevaRecord' },
  { model: 'SyncOperation', delegate: 'syncOperation' },
  { model: 'FarmerRegistration', delegate: 'farmerRegistration' },
  { model: 'PortalAccessRequest', delegate: 'portalAccessRequest' },
];

// Token tables are exported but must never be restored (see header).
const NEVER_RESTORE = ['RefreshToken', 'RevokedToken', 'PasswordResetToken'];

function parseArgs(argv: string[]): { tenantSlug?: string; outDir?: string } {
  const out: { tenantSlug?: string; outDir?: string } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tenant') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('--tenant needs a slug value.');
      out.tenantSlug = value.trim().toLowerCase();
      i += 1;
    } else if (arg === '--out') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('--out needs a directory value.');
      out.outDir = value;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return out;
}

function stamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

async function main(): Promise<void> {
  const { tenantSlug, outDir } = parseArgs(process.argv.slice(2));
  if (!tenantSlug) {
    console.error('Usage: npm run backup:tenant -- --tenant <slug> [--out <dir>]');
    process.exit(1);
  }
  if (!process.env.DATABASE_URL) {
    console.error('DATABASE_URL missing — refusing to back up.');
    process.exit(1);
  }

  const prisma = new PrismaClient();
  try {
    const tenant = await prisma.tenant.findUnique({ where: { slug: tenantSlug } });
    if (!tenant) {
      console.error(`No tenant with slug '${tenantSlug}' — refusing to back up.`);
      process.exit(1);
    }

    const data: Record<string, unknown[]> = {};
    const counts: Record<string, number> = {};
    let totalRows = 0;
    for (const { model, delegate } of TENANT_OWNED_MODELS) {
      const rows = await (prisma as any)[delegate].findMany({ where: { tenantId: tenant.id } });
      data[model] = rows;
      counts[model] = rows.length;
      totalRows += rows.length;
    }

    const out = {
      manifest: {
        tool: 'scripts/backup_tenant.ts (Phase 3, per-tenant logical backup)',
        tenant: { slug: tenant.slug, id: tenant.id, legalName: tenant.legalName },
        exportedAt: new Date().toISOString(),
        counts,
        totalRows,
        models: TENANT_OWNED_MODELS.length,
        neverRestore: NEVER_RESTORE,
        note: 'Restore ONLY into a tenant with this same slug, or into a brand-new tenant. NEVER into a different existing tenant. Token tables (neverRestore) must never be restored. Treat this file as credential-bearing.',
      },
      data,
    };

    const dir = path.resolve(outDir || './backups');
    fs.mkdirSync(dir, { recursive: true });
    const filename = `${tenant.slug}-${stamp(new Date())}.json`;
    const filePath = path.join(dir, filename);
    fs.writeFileSync(filePath, `${JSON.stringify(out, null, 2)}\n`, 'utf8');

    console.log(`Tenant '${tenant.slug}' (${tenant.legalName}): ${totalRows} rows across ${TENANT_OWNED_MODELS.length} models.`);
    for (const { model } of TENANT_OWNED_MODELS) {
      if (counts[model] > 0) console.log(`  ${model}: ${counts[model]}`);
    }
    console.log(`Backup written to ${filePath}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error: unknown) => {
  console.error('backup_tenant failed:', error instanceof Error ? error.message : error);
  process.exit(1);
});
