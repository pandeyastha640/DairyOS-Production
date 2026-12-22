/**
 * Shared versioned milk pricing — the ONE canonical copy of the formula.
 *
 * R1 contract (R1_SCHEMA.md, Blocker 4): PRICING_VERSION = 1, and
 * `calculateMilkRate` is the single two-axis formula used by the server
 * collection route, the Milk Collection page, MobileFieldView, the
 * Lactoscan/IoT route and dairyEngine. No other file may contain its own
 * copy of the literals or the formula — `server/src/pricing.ts` re-exports
 * this module and only adds the server-side settings loader.
 *
 * Formula: rate = max(0, round2(base + (fat - fatBase) * fatCoeff
 *                          + (snf - snfBase) * snfCoeff))
 * rate is 0 when quality is FAIL. payable = round(quantityLitres * rate).
 */

export const PRICING_VERSION = 1;

export interface PricingParams {
  baseRate: number;
  fatBase: number;
  fatCoeff: number;
  snfBase: number;
  snfCoeff: number;
  failFat: number;
  failSnf: number;
  failTempC: number;
  warnTempC: number;
  warnFat: number;
}

export const DEFAULT_PRICING_PARAMS: PricingParams = {
  baseRate: 34.5,
  fatBase: 4.0,
  fatCoeff: 4.5,
  snfBase: 8.5,
  snfCoeff: 2.5,
  failFat: 3.2,
  failSnf: 7.8,
  failTempC: 24,
  warnTempC: 20,
  warnFat: 3.8,
};

/** Alias: the task brief calls this constant DEFAULTS. */
export const DEFAULTS: PricingParams = DEFAULT_PRICING_PARAMS;
/** Alias kept for callers that use the shorter name. */
export const DEFAULT_PRICING: PricingParams = DEFAULT_PRICING_PARAMS;

export type MilkQuality = 'PASS' | 'WARNING' | 'FAIL';

export interface MilkRateInput {
  fat: number;
  snf: number;
  temperatureC: number;
}

export interface MilkRateResult {
  ratePerLitre: number;
  quality: MilkQuality;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

export function calculateMilkRate(
  input: MilkRateInput,
  params: PricingParams = DEFAULT_PRICING_PARAMS,
): MilkRateResult {
  const { fat, snf, temperatureC } = input;
  const isFail = fat < params.failFat || snf < params.failSnf || temperatureC > params.failTempC;
  if (isFail) {
    return { ratePerLitre: 0, quality: 'FAIL' };
  }
  const isWarn = temperatureC > params.warnTempC || fat < params.warnFat;
  const quality: MilkQuality = isWarn ? 'WARNING' : 'PASS';
  const ratePerLitre = Math.max(
    0,
    round2(params.baseRate + (fat - params.fatBase) * params.fatCoeff + (snf - params.snfBase) * params.snfCoeff),
  );
  return { ratePerLitre, quality };
}

/** Payable for a collection: whole rupees, rounded. Rate 0 on FAIL => 0. */
export function calculatePayable(quantityLitres: number, ratePerLitre: number): number {
  return Math.round(quantityLitres * ratePerLitre);
}
