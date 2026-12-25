import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { tenantDb } from '../server/src/tenant';
import { prisma as serverPrisma } from '../server/src/prisma';
import {
  DEFAULT_PRICING_VERSION_ROW,
  DEFAULT_SYSTEM_SETTINGS,
} from '../server/src/pricing';
import {
  INITIAL_CATTLE,
  INITIAL_FARMERS,
  INITIAL_FEEDS,
  INITIAL_CHILLING_TANKS,
  INITIAL_PRODUCTS,
  INITIAL_PACKAGING,
  INITIAL_ROUTES,
  INITIAL_COLLECTIONS,
  INITIAL_SALES,
  INITIAL_PAYMENTS,
} from '../src/data/mockDairyData';

const prisma = new PrismaClient();

// TENANCY (Phase 2b): the seed is tenant-aware. Every seeded row is
// written through the tenant-scoped client for ONE tenant, so it can
// only ever land in that tenant — demo users (@dairyos.enterprise) and
// the SAMPLE seller placeholders are seeded ONLY into the tenant being
// seeded, never anywhere else. Nothing is ever deleted here: every
// write is an upsert (or create-if-missing), so re-seeding never wipes
// existing rows in any tenant.
//
// Usage:
//   npm run seed [-- --tenant <slug>] [--legal-name "Legal Name"]
//   --tenant <slug>   Seed into this tenant (created if missing).
//                     REQUIRED once the database holds more than the
//                     fresh default tenant, or the default tenant
//                     already has data. Without it, the seed refuses on
//                     a populated database, and seeds into the default
//                     tenant only when the database is fresh (only the
//                     default tenant exists and it holds no rows yet).
//   --legal-name      Legal name for a tenant created by this run
//                     (default: the slug).
//   --help            Print this usage text.

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/;

const USAGE = `
Tenant-aware demo seed for DairyOS ERP.

Usage:
  npm run seed [-- --tenant <slug>] [--legal-name "Legal Name"]

  --tenant <slug>   Seed into this tenant (created if missing). Required
                    once the database holds more than the fresh default
                    tenant, or the default tenant already has data;
                    without it the seed refuses on a populated database,
                    and seeds into the default tenant only when the
                    database is fresh (only the default tenant exists
                    and it holds no rows yet).
  --legal-name      Legal name for a tenant created by this run
                    (default: the slug).
  --help            Print this usage text.

All seeded rows land in that one tenant only. Demo users
(@dairyos.enterprise) and SAMPLE seller placeholders are seeded only
into the tenant being seeded. Nothing is deleted; re-seeding is safe.
`.trim();

function parseArgs(argv: string[]): { tenantSlug?: string; legalName?: string } {
  const out: { tenantSlug?: string; legalName?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      process.exit(0);
    }
    if (arg === '--tenant') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('--tenant needs a slug value.');
      out.tenantSlug = value.trim().toLowerCase();
      i++;
      continue;
    }
    if (arg === '--legal-name') {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error('--legal-name needs a value.');
      out.legalName = value.trim();
      i++;
      continue;
    }
    throw new Error(`Unknown argument: ${arg}. See --help.`);
  }
  return out;
}


/**
 * Tenant-scoped upsert by a field that is no longer unique on its own
 * (farmerCode, sku, ... are unique only together with tenantId). The
 * typed Prisma client rejects such a `where` in `upsert`, and the scoped
 * wrapper's own upsert does exactly this internally (scoped findFirst,
 * then update or create) — so do it explicitly: find the row in this
 * tenant, update it by id, or create it. `delegate` is a scoped model
 * delegate, so the find/update/create can never touch another tenant.
 */
async function upsertScoped(
  delegate: {
    findFirst: (args: any) => Promise<any>;
    update: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
  },
  where: Record<string, unknown>,
  update: Record<string, unknown>,
  create: Record<string, unknown>,
): Promise<any> {
  const existing = await delegate.findFirst({ where });
  if (existing) return delegate.update({ where: { id: existing.id }, data: update });
  return delegate.create({ data: create });
}

async function main() {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('The demo seed is disabled in production. Provision production users through an approved administrative process.');
  }

  const { tenantSlug: requestedSlug, legalName: requestedLegalName } = parseArgs(process.argv.slice(2));

  // Resolve the target tenant. The Tenant registry is shared, so this
  // read uses the local client; all seeded rows below use the scoped
  // client for the resolved tenant id.
  let tenantCount: number;
  let tenants: Array<{ id: string; slug: string }>;
  try {
    tenants = await prisma.tenant.findMany({ select: { id: true, slug: true } });
    tenantCount = tenants.length;
  } catch (err: any) {
    if (err?.code === 'P2021' || /does not exist in the current database/i.test(err?.message || '')) {
      throw new Error('The database has no Tenant table yet — run `npm run setup:db` against this DATABASE_URL first, then retry. (Plain `npx prisma migrate deploy` does not fix a database built with `prisma db push`, which has no migration history — setup:db baselines the earlier migrations first. Never use `prisma db push --force-reset`: it deletes your data.)');
    }
    throw err;
  }

  let slug: string;
  if (requestedSlug) {
    if (!SLUG_RE.test(requestedSlug)) {
      throw new Error(`--tenant slug "${requestedSlug}" is invalid: 2–63 lowercase letters, digits or hyphens, starting with a letter or digit.`);
    }
    slug = requestedSlug;
  } else if (tenantCount > 0) {
    // Unflagged seed is only safe on a FRESH database: migration 0006
    // always inserts the default tenant, so "tenants exist" alone does
    // not mean "populated". Refuse when there is any non-default tenant,
    // or when the default tenant already holds rows (seeding demo data
    // over live data must be an explicit --tenant decision).
    const nonDefault = tenants.filter((t) => t.slug !== 'default');
    if (nonDefault.length > 0) {
      throw new Error(
        'Refusing to seed without --tenant: tenants other than the default already exist in this database. ' +
          'Pass --tenant <slug> to seed into a specific tenant.',
      );
    }
    const defaultTenant = tenants.find((t) => t.slug === 'default');
    if (defaultTenant) {
      const existingRows =
        (await prisma.user.count({ where: { tenantId: defaultTenant.id } })) +
        (await prisma.farmer.count({ where: { tenantId: defaultTenant.id } }));
      if (existingRows > 0) {
        throw new Error(
          'Refusing to seed without --tenant: the default tenant already has data in this database. ' +
            'Pass --tenant <slug> to seed into a specific tenant.',
        );
      }
    }
    slug = 'default';
  } else {
    slug = 'default';
  }

  let tenant = await prisma.tenant.findUnique({ where: { slug } });
  const tenantExisted = Boolean(tenant);
  if (!tenant) {
    const legalName = requestedLegalName || slug;
    if (legalName.length > 200) throw new Error('--legal-name must be at most 200 characters.');
    tenant = await prisma.tenant.create({
      data: { slug, legalName, status: 'Active' },
    });
    console.log(`Created tenant '${slug}' (${legalName}).`);
  }
  // Phase 3 safety: a --tenant seed into a tenant that already has
  // Farmer rows would layer demo farmers over live data. Refuse — the
  // operator must seed a fresh/empty tenant, or wipe the tenant first.
  // (A just-created tenant has no farmers, so it always passes.)
  if (requestedSlug && tenantExisted) {
    const existingFarmers = await prisma.farmer.count({ where: { tenantId: tenant.id } });
    if (existingFarmers > 0) {
      throw new Error(
        `Refusing to seed --tenant '${slug}': it already has ${existingFarmers} farmer(s). ` +
          'Seeding demo data over a live tenant is not allowed — seed a fresh/empty tenant instead.',
      );
    }
  }
  const tenantId = tenant.id;
  console.log(`🌱 Starting database seed into tenant '${slug}' (${tenantId})...`);

  // Scoped client: every write below is automatically stamped with this
  // tenant and can never touch another tenant's rows.
  const db = tenantDb(tenantId);

  // 1. Seed Farmers — dedupe by phone: keep the FIRST farmer per
  // contactNumber, skip later duplicates with a warning (contactNumber is
  // @unique per tenant; never silently create a duplicate).
  console.log(`Seeding ${INITIAL_FARMERS.length} farmers...`);
  const seenPhones = new Set<string>();
  for (const f of INITIAL_FARMERS) {
    const phone = (f.contactNumber || '').trim();
    if (phone && seenPhones.has(phone)) {
      console.warn(`Skipping duplicate farmer phone ${phone} (${f.name}, ${f.id}) — keeping first farmer with this phone.`);
      continue;
    }
    if (phone) seenPhones.add(phone);
    await upsertScoped(
      db.farmer,
      { farmerCode: f.id },
      {
        name: f.name,
        village: f.village,
        contactNumber: f.contactNumber,
        cattleCount: f.cattleCount,
        bankAccount: f.bankAccount,
        status: f.status,
      },
      {
        tenantId,
        farmerCode: f.id,
        name: f.name,
        village: f.village,
        contactNumber: f.contactNumber,
        cattleCount: f.cattleCount,
        bankAccount: f.bankAccount,
        ifscCode: 'BARB0ANANDX',
        status: f.status,
      },
    );
  }

  // 2. Seed Cattle
  console.log(`Seeding ${INITIAL_CATTLE.length} cattle...`);
  for (const c of INITIAL_CATTLE) {
    await upsertScoped(
      db.cattle,
      { tagNumber: c.tagNumber },
      {
        breed: c.breed,
        ageYears: c.ageYears,
        lactation: c.lactation,
        lactationStage: c.lactationStage,
        milkYieldLPerDay: c.milkYieldLPerDay,
        feedCostPerDay: c.feedCostPerDay,
        health: c.health,
        status: c.status,
        shedLocation: c.shedLocation,
        dailyFeedKg: c.dailyFeedKg,
      },
      {
        tenantId,
        tagNumber: c.tagNumber,
        breed: c.breed,
        ageYears: c.ageYears,
        lactation: c.lactation,
        lactationStage: c.lactationStage,
        milkYieldLPerDay: c.milkYieldLPerDay,
        feedCostPerDay: c.feedCostPerDay,
        health: c.health,
        status: c.status,
        shedLocation: c.shedLocation,
        dailyFeedKg: c.dailyFeedKg,
      },
    );
  }

  // 3. Seed Feed Items
  console.log(`Seeding ${INITIAL_FEEDS.length} feed inventory items...`);
  for (const fd of INITIAL_FEEDS) {
    await upsertScoped(
      db.feedItem,
      { feedCode: fd.id },
      {
        name: fd.name,
        type: fd.type,
        openingStockKg: fd.openingStockKg,
        closingStockKg: fd.closingStockKg,
        unitCostPerKg: fd.unitCostPerKg,
        daysRemaining: fd.daysRemaining,
        reorderLevelKg: fd.reorderLevelKg,
        supplier: fd.supplier,
      },
      {
        tenantId,
        feedCode: fd.id,
        name: fd.name,
        type: fd.type,
        openingStockKg: fd.openingStockKg,
        purchasedKg: fd.purchasedKg,
        consumedKg: fd.consumedKg,
        closingStockKg: fd.closingStockKg,
        unitCostPerKg: fd.unitCostPerKg,
        daysRemaining: fd.daysRemaining,
        reorderLevelKg: fd.reorderLevelKg,
        supplier: fd.supplier,
      },
    );
  }

  // 4. Seed Chilling Tanks
  console.log(`Seeding ${INITIAL_CHILLING_TANKS.length} chilling tanks...`);
  for (const t of INITIAL_CHILLING_TANKS) {
    await upsertScoped(
      db.chillingTank,
      { tankCode: t.id },
      {
        name: t.name,
        capacityLitres: t.capacityLitres,
        currentVolumeLitres: t.currentVolumeLitres,
        temperatureC: t.temperatureC,
        agitatorStatus: t.agitatorOn ? 'Running' : 'Stopped',
        lastCleaned: t.lastCleaned,
        sensorHealth: t.sensorHealth,
      },
      {
        tenantId,
        tankCode: t.id,
        name: t.name,
        capacityLitres: t.capacityLitres,
        currentVolumeLitres: t.currentVolumeLitres,
        temperatureC: t.temperatureC,
        agitatorStatus: t.agitatorOn ? 'Running' : 'Stopped',
        lastCleaned: t.lastCleaned,
        sensorHealth: t.sensorHealth,
      },
    );
  }

  // 5. Seed Products
  console.log(`Seeding ${INITIAL_PRODUCTS.length} products...`);
  for (const p of INITIAL_PRODUCTS) {
    await upsertScoped(
      db.productMaster,
      { sku: p.sku },
      {
        name: p.name,
        category: p.category,
        packSize: p.packSize,
        mrp: p.mrp,
        sellingPrice: p.sellingPrice,
        productionCost: p.productionCost,
        currentStockUnits: p.currentStockUnits,
      },
      {
        tenantId,
        sku: p.sku,
        name: p.name,
        category: p.category,
        packSize: p.packSize,
        mrp: p.mrp,
        sellingPrice: p.sellingPrice,
        productionCost: p.productionCost,
        currentStockUnits: p.currentStockUnits,
        expiryDays: p.expiryDays,
      },
    );
  }

  // 6. Seed Packaging
  console.log(`Seeding ${INITIAL_PACKAGING.length} packaging items...`);
  for (const pkg of INITIAL_PACKAGING) {
    await upsertScoped(
      db.packagingItem,
      { itemCode: pkg.id },
      {
        name: pkg.name,
        materialType: pkg.materialType,
        size: pkg.size,
        openingStock: pkg.openingStock,
        closingStock: pkg.closingStock,
        unitCost: pkg.unitCost,
        reorderLevel: pkg.reorderLevel,
        daysRemaining: pkg.daysRemaining,
        status: pkg.status,
      },
      {
        tenantId,
        itemCode: pkg.id,
        name: pkg.name,
        materialType: pkg.materialType,
        size: pkg.size,
        openingStock: pkg.openingStock,
        purchased: pkg.purchased,
        consumed: pkg.consumed,
        damaged: pkg.damaged,
        closingStock: pkg.closingStock,
        unitCost: pkg.unitCost,
        reorderLevel: pkg.reorderLevel,
        daysRemaining: pkg.daysRemaining,
        status: pkg.status,
      },
    );
  }

  // 7. Seed Routes
  console.log(`Seeding ${INITIAL_ROUTES.length} routes...`);
  for (const r of INITIAL_ROUTES) {
    await upsertScoped(
      db.distributionRoute,
      { routeCode: r.routeCode },
      {
        routeName: r.routeName,
        vehicleNumber: r.vehicleNumber,
        driverName: r.driverName,
        distributorName: r.distributorName,
        totalDispatchUnits: r.totalDispatchUnits,
        deliveredUnits: r.deliveredUnits,
        returnUnits: r.returnUnits,
        logisticsCost: r.logisticsCost,
        revenueGenerated: r.revenueGenerated,
        departureTime: r.departureTime,
        status: r.status,
        stopsCount: r.stopsCount,
      },
      {
        tenantId,
        routeCode: r.routeCode,
        routeName: r.routeName,
        vehicleNumber: r.vehicleNumber,
        driverName: r.driverName,
        distributorName: r.distributorName,
        totalDispatchUnits: r.totalDispatchUnits,
        deliveredUnits: r.deliveredUnits,
        returnUnits: r.returnUnits,
        logisticsCost: r.logisticsCost,
        revenueGenerated: r.revenueGenerated,
        departureTime: r.departureTime,
        status: r.status,
        stopsCount: r.stopsCount,
      },
    );
  }

  // 8. Seed Sample Collections
  console.log(`Seeding initial collections...`);
  for (const c of INITIAL_COLLECTIONS.slice(0, 10)) {
    await upsertScoped(
      db.milkCollectionRecord,
      { collectionCode: c.collectionCode },
      {
        quantityLitres: c.quantityLitres,
        fat: c.fat,
        snf: c.snf,
        payableAmount: c.payableAmount,
        period: (c.date || '').slice(0, 7),
        pricingVersion: 1,
      },
      {
        tenantId,
        collectionCode: c.collectionCode,
        farmerId: c.farmerId,
        farmerName: c.farmerName,
        date: c.date,
        time: c.time,
        shift: c.shift,
        centre: c.centre,
        quantityLitres: c.quantityLitres,
        fat: c.fat,
        snf: c.snf,
        temperatureC: c.temperatureC,
        quality: c.quality,
        ratePerLitre: c.ratePerLitre,
        payableAmount: c.payableAmount,
        idempotencyKey: c.collectionCode,
        period: (c.date || '').slice(0, 7),
        pricingVersion: 1,
        testedBy: c.testedBy,
      },
    );
  }

  // 9. Seed Sales Orders
  console.log(`Seeding ${INITIAL_SALES.length} sales orders...`);
  const allOrdersToSeed = [
    ...INITIAL_SALES,
    {
      id: 'ORD-001042',
      orderNumber: 'SO-001042',
      date: '2026-10-06',
      customerName: 'Anand Heritage Milk Cooperative Outlet',
      channel: 'Retail Supermarket',
      product: 'Full Cream Gold Milk 1L',
      quantityUnits: 800,
      unitRate: 64.0,
      totalAmount: 51200,
      paymentStatus: 'Paid',
      fulfillmentStatus: 'Pending Dispatch',
    },
    {
      id: 'ORD-TEST-001',
      orderNumber: 'SO-TEST-001',
      date: '2026-10-06',
      customerName: 'Amul Dairy Parlour Anand',
      channel: 'Distributor',
      product: 'Standard Toned Milk 500ml',
      quantityUnits: 2000,
      unitRate: 27.5,
      totalAmount: 55000,
      paymentStatus: 'Pending',
      fulfillmentStatus: 'Pending Dispatch',
    },
  ];

  for (const so of allOrdersToSeed) {
    await upsertScoped(
      db.salesOrder,
      { orderNumber: so.orderNumber },
      {
        date: so.date,
        customerName: so.customerName,
        channel: so.channel,
        product: so.product,
        quantityUnits: so.quantityUnits,
        unitRate: so.unitRate,
        totalAmount: so.totalAmount,
        paymentStatus: so.paymentStatus,
        fulfillmentStatus: so.fulfillmentStatus,
      },
      {
        tenantId,
        orderNumber: so.orderNumber,
        date: so.date,
        customerName: so.customerName,
        channel: so.channel,
        product: so.product,
        quantityUnits: so.quantityUnits,
        unitRate: so.unitRate,
        totalAmount: so.totalAmount,
        paymentStatus: so.paymentStatus,
        fulfillmentStatus: so.fulfillmentStatus,
      },
    );
  }

  // 10. Seed Payment Transactions
  console.log(`Seeding ${INITIAL_PAYMENTS.length} payment transactions...`);
  for (const pay of INITIAL_PAYMENTS) {
    await upsertScoped(
      db.paymentTransaction,
      { transactionRef: pay.transactionRef },
      {
        recipientName: pay.recipientName,
        partyType: pay.partyType,
        milkLitres: pay.milkLitres || null,
        amount: pay.amount,
        paymentDate: pay.paymentDate,
        paymentMethod: pay.paymentMethod,
        status: pay.status,
        notes: pay.notes || '',
      },
      {
        tenantId,
        transactionRef: pay.transactionRef,
        recipientName: pay.recipientName,
        partyType: pay.partyType,
        milkLitres: pay.milkLitres || null,
        amount: pay.amount,
        paymentDate: pay.paymentDate,
        paymentMethod: pay.paymentMethod,
        status: pay.status,
        notes: pay.notes || '',
      },
    );
  }

  // 11. Seed Enterprise Users — DEMO accounts, into THIS tenant only.
  // They are the demo logins (password ABCD123 via SEED_DEMO_PASSWORD);
  // never seed them anywhere except the tenant named on the command line.
  const demoUsers = [
    { email: 'operations.manager@dairyos.enterprise', name: 'Dhaval Shah', role: 'Operations Manager' },
    { email: 'ceo@dairyos.enterprise', name: 'Vikramaditya Singhania', role: 'CEO' },
    { email: 'procurement.manager@dairyos.enterprise', name: 'Kishan Patel', role: 'Procurement Manager' },
    { email: 'finance.manager@dairyos.enterprise', name: 'Priya Sharma', role: 'Finance Manager' },
    { email: 'field.staff@dairyos.enterprise', name: 'Vikram Joshi', role: 'Field Staff' },
    { email: 'admin@dairyos.enterprise', name: 'System Administrator', role: 'Operations Manager' },
  ];

  const demoPassword = process.env.SEED_DEMO_PASSWORD;
  if (!demoPassword) {
    console.warn('Skipping demo user seeding. Set SEED_DEMO_PASSWORD explicitly for a local/test database.');
  } else {
    const bcrypt = await import('bcryptjs');
    const demoPasswordHash = await bcrypt.default.hash(demoPassword, 10);
    console.log(`Seeding ${demoUsers.length} local demo accounts into tenant '${slug}'...`);
    for (const u of demoUsers) {
      await upsertScoped(
        db.user,
        { email: u.email },
        {
          name: u.name,
          role: u.role,
          passwordHash: demoPasswordHash,
        },
        {
          tenantId,
          email: u.email,
          name: u.name,
          role: u.role,
          passwordHash: demoPasswordHash,
        },
      );
    }
  }

  // 12. Seed PricingVersion 1 + SystemSetting defaults for this tenant.
  // The rows come from server/src/pricing.ts — the same defaults tenant
  // onboarding writes — so a seeded tenant and an onboarded tenant start
  // identical. Seller values are SAMPLE / UNVERIFIED placeholders —
  // replace with the real registered seller details before any live
  // invoice is issued. These rows are create-if-missing only: an
  // existing row is left untouched, so re-seeding never overwrites a
  // tenant's live pricing or seller details.
  console.log(`Seeding PricingVersion 1 and SystemSetting defaults into tenant '${slug}'...`);
  const existingPricing = await db.pricingVersion.findFirst({ where: { version: 1 } });
  if (!existingPricing) {
    await db.pricingVersion.create({
      data: { ...DEFAULT_PRICING_VERSION_ROW, tenantId, createdBy: 'seed' },
    });
  }
  for (const [key, value] of DEFAULT_SYSTEM_SETTINGS) {
    const existing = await db.systemSetting.findFirst({ where: { key } });
    if (!existing) {
      await db.systemSetting.create({ data: { tenantId, key, value } });
    }
  }

  // 13. Minimal SVKK samples — one SoilInput + one ShgGroup, created only
  // if missing, so re-seeding never duplicates them.
  console.log('Seeding one SoilInput + one ShgGroup sample...');
  const existingSoil = await db.soilInput.findFirst({ where: { code: 'SOIL-VERMI-001' } });
  if (!existingSoil) {
    await db.soilInput.create({
      data: {
        tenantId,
        code: 'SOIL-VERMI-001', kind: 'Vermicompost', name: 'Premium Vermicompost',
        stockKg: 0, unitCostPerKg: 7.5, source: 'Sample — SVKK Sikhar unit', batchNo: 'SAMPLE-BATCH-001',
      },
    });
  }
  const existingShg = await db.shgGroup.findFirst({ where: { code: 'SHG-SAMPLE-001' } });
  if (!existingShg) {
    await db.shgGroup.create({
      data: {
        tenantId,
        code: 'SHG-SAMPLE-001', name: 'Sample SHG Group', village: 'Sikhar, Mirzapur',
        leaderName: 'Sample Leader', memberCount: 0,
      },
    });
  }

  console.log(`✅ Database seeded successfully into tenant '${slug}'!`);
}

main()
  .catch((e) => {
    console.error('❌ Error during seeding:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await serverPrisma.$disconnect();
  });
