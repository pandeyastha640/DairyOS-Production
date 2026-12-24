/**
 * Server-side pricing — re-exports the ONE canonical module
 * (`src/services/pricing.ts`) so the formula and defaults exist in exactly
 * one place, per the R1 contract. This file only adds the server-only
 * settings loader: `pricing.*` SystemSetting keys override the defaults,
 * re-read per request and cached for at most 60 seconds.
 *
 * TENANCY (Phase 2b): pricing is PER TENANT. `SystemSetting` and
 * `PricingVersion` are keyed by `[tenantId, key]` / `[tenantId, version]`,
 * so every read goes through the tenant-scoped client for the tenant
 * named by `loadPricingParams(tenantId)` and the cache is keyed by
 * tenantId — a pricing change in tenant A can never affect tenant B.
 * Callers that still call `loadPricingParams()` with no argument read the
 * DEFAULT tenant only (the pre-tenant single-tenant behaviour); converted
 * routes must pass their request tenant id. `collections.ts` / `sync.ts`
 * still call it bare — Phase 2a converts them to pass the tenant.
 */
import { tenantDb, DEFAULT_TENANT_ID } from './tenant';

export {
  PRICING_VERSION,
  DEFAULT_PRICING_PARAMS,
  DEFAULTS,
  calculateMilkRate,
  calculatePayable,
} from '../../src/services/pricing';
export type { PricingParams, MilkQuality, MilkRateInput, MilkRateResult } from '../../src/services/pricing';

import { DEFAULT_PRICING_PARAMS, PRICING_VERSION } from '../../src/services/pricing';
import type { PricingParams } from '../../src/services/pricing';

/** SystemSetting keys that override pricing defaults. */
export const PRICING_SETTING_KEYS: Array<keyof PricingParams> = [
  'baseRate',
  'fatBase',
  'fatCoeff',
  'snfBase',
  'snfCoeff',
  'failFat',
  'failSnf',
  'failTempC',
  'warnTempC',
  'warnFat',
];

/**
 * Minimal structural type for the settings store, so this loader does not
 * depend on the generated Prisma client types. A tenant-scoped client
 * satisfies it (its `systemSetting` delegate is already tenant-scoped).
 */
export interface PricingSettingsStore {
  systemSetting: {
    findMany: (args?: unknown) => Promise<Array<{ key: string; value: string }>>;
  };
}

const CACHE_TTL_MS = 60_000;
/** Effective params per tenant: tenantId -> { params, fetchedAt }. */
const cacheByTenant = new Map<string, { params: PricingParams; fetchedAt: number }>();

/**
 * Load effective pricing params for one tenant: defaults, overridden by
 * any `pricing.*` SystemSetting keys present in THAT tenant (each must
 * parse to a finite number; invalid stored values are ignored and the
 * default kept). Result is cached per tenant for at most 60 seconds.
 *
 * @param tenantId — the tenant to read; defaults to the default tenant.
 *   Converted callers pass `req.tenant.id`.
 * @param store — settings store to read from; defaults to the
 *   tenant-scoped client for `tenantId`. Tests may pass a stub store.
 */
export async function loadPricingParams(
  tenantId: string = DEFAULT_TENANT_ID,
  store?: PricingSettingsStore,
): Promise<PricingParams> {
  const now = Date.now();
  const hit = cacheByTenant.get(tenantId);
  if (hit && now - hit.fetchedAt < CACHE_TTL_MS) {
    return hit.params;
  }
  const params: PricingParams = { ...DEFAULT_PRICING_PARAMS };
  try {
    const settingsStore: PricingSettingsStore =
      store ?? (tenantDb(tenantId) as unknown as PricingSettingsStore);
    const rows = await settingsStore.systemSetting.findMany({
      where: { key: { in: PRICING_SETTING_KEYS.map((k) => `pricing.${k}`) } },
    });
    for (const row of rows) {
      const name = row.key.replace(/^pricing\./, '') as keyof PricingParams;
      if (!PRICING_SETTING_KEYS.includes(name)) continue;
      const n = Number(row.value);
      if (Number.isFinite(n)) params[name] = n;
    }
  } catch {
    // Settings store unavailable: fall back to defaults rather than failing
    // a collection. The error is swallowed here by design; the caller still
    // gets a valid, versioned price.
  }
  cacheByTenant.set(tenantId, { params, fetchedAt: now });
  return params;
}

/**
 * Test/support hook: drop the cached params so the next call re-reads.
 * With no argument clears every tenant's cache; with a tenantId clears
 * only that tenant's entry (what PUT /settings does after a write).
 */
export function clearPricingParamsCache(tenantId?: string): void {
  if (tenantId === undefined) {
    cacheByTenant.clear();
    return;
  }
  cacheByTenant.delete(tenantId);
}

// ---------------------------------------------------------------------------
// Default rows for a NEW tenant (Phase 2b onboarding + seed).
// One source of truth: tenant creation (`routes/tenants.ts`) and
// `prisma/seed.ts` both write exactly these rows, so a fresh tenant
// always starts from the same pricing/GST/seller baselines.
// Seller values are SAMPLE / UNVERIFIED placeholders — replace with the
// real registered seller details before any live invoice is issued.
// ---------------------------------------------------------------------------

/** The PricingVersion 1 row every new tenant starts with (`createdBy` is set by the caller). */
export const DEFAULT_PRICING_VERSION_ROW: PricingParams & { version: number } = {
  version: PRICING_VERSION,
  ...DEFAULT_PRICING_PARAMS,
};

/** The SystemSetting rows every new tenant starts with: [key, value]. */
export const DEFAULT_SYSTEM_SETTINGS: Array<[string, string]> = [
  // pricing.* — override the PricingVersion 1 defaults above.
  ...((Object.keys(DEFAULT_PRICING_PARAMS) as Array<keyof PricingParams>).map(
    (k) => [`pricing.${k}`, String(DEFAULT_PRICING_PARAMS[k])] as [string, string],
  )),
  // chilling.* — baselines for the reconciliation endpoint (no hard-coded litres in code).
  ['chilling.openingBaselineLitres', '9000'],
  ['chilling.cipLossLitres', '14.5'],
  ['chilling.herdFallbackLitresPerDay', '550'],
  // seller.* — SAMPLE / UNVERIFIED placeholders, not real business details.
  ['seller.legalName', 'SAMPLE — UNVERIFIED SELLER NAME'],
  ['seller.gstin', 'SAMPLE — UNVERIFIED GSTIN'],
  ['seller.fssaiLicense', 'SAMPLE — UNVERIFIED FSSAI LICENCE'],
  ['seller.address', 'SAMPLE — UNVERIFIED ADDRESS'],
  ['seller.contact', 'SAMPLE — UNVERIFIED CONTACT'],
  // gst.rate.* — verify against the current GST schedule before invoicing.
  ['gst.rate.ghee', '0.12'],
  ['gst.rate.milk', '0.05'],
  ['gst.rate.paneer', '0.05'],
  ['gst.rate.default', '0.05'],
];
