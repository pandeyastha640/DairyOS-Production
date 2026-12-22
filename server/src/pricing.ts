/**
 * Server-side pricing — re-exports the ONE canonical module
 * (`src/services/pricing.ts`) so the formula and defaults exist in exactly
 * one place, per the R1 contract. This file only adds the server-only
 * settings loader: `pricing.*` SystemSetting keys override the defaults,
 * re-read per request and cached for at most 60 seconds.
 */
import { prisma } from './prisma';

export {
  PRICING_VERSION,
  DEFAULT_PRICING_PARAMS,
  DEFAULTS,
  calculateMilkRate,
  calculatePayable,
} from '../../src/services/pricing';
export type { PricingParams, MilkQuality, MilkRateInput, MilkRateResult } from '../../src/services/pricing';

import { DEFAULT_PRICING_PARAMS } from '../../src/services/pricing';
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
 * depend on the generated Prisma client types.
 */
export interface PricingSettingsStore {
  systemSetting: {
    findMany: (args?: unknown) => Promise<Array<{ key: string; value: string }>>;
  };
}

const CACHE_TTL_MS = 60_000;
let cached: { params: PricingParams; fetchedAt: number } | null = null;

/**
 * Load effective pricing params: defaults, overridden by any `pricing.*`
 * SystemSetting keys present (each must parse to a finite number; invalid
 * stored values are ignored and the default kept). Result is cached for
 * at most 60 seconds; pass `prisma` (or any compatible store) explicitly.
 */
export async function loadPricingParams(
  store: PricingSettingsStore = prisma as unknown as PricingSettingsStore,
): Promise<PricingParams> {
  const now = Date.now();
  if (cached && now - cached.fetchedAt < CACHE_TTL_MS) {
    return cached.params;
  }
  const params: PricingParams = { ...DEFAULT_PRICING_PARAMS };
  try {
    const rows = await store.systemSetting.findMany({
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
  cached = { params, fetchedAt: now };
  return params;
}

/** Test/support hook: drop the cached params so the next call re-reads. */
export function clearPricingParamsCache(): void {
  cached = null;
}
