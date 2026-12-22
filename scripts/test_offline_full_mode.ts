import assert from 'node:assert/strict';
import {
  OfflineCache,
  createMemoryAdapter,
  buildPendingCollection,
  pendingCollectionFromOp,
  pendingFarmerFromOp,
  reconcileEstimate,
  isNetworkError,
} from '../src/services/offlineCache';
import type { OfflineStorageAdapter } from '../src/services/offlineCache';
import { DEFAULT_PRICING_PARAMS } from '../src/services/pricing';
import { enqueue, syncNow } from '../src/services/offlineQueue';
import type { QueuedOperation } from '../src/services/offlineQueue';

// D4 — offline full mode: cache round-trip, cached-pricing estimates,
// reconcile rules, pending-record rebuilds, network-error detection, and
// the queue's ackedOps shape. Pure logic + an in-memory storage adapter;
// no server, no database, no browser. Run with:
//   npm run test:offline-full-mode

let passed = 0;
const check = (label: string, cond: boolean) => {
  assert.ok(cond, label);
  passed += 1;
  console.log(`PASS: ${label}`);
};

async function main() {
  // --- Cache round-trip (in-memory adapter stands in for IndexedDB) ---
  // The memory adapter holds the device key in memory, so the AES-GCM
  // path runs here exactly as in the browser; `raw` lets the test read
  // what was actually stored.
  const raw = createMemoryAdapter();
  const cache = new OfflineCache(raw);
  const pricing = {
    params: { ...DEFAULT_PRICING_PARAMS, baseRate: 40.0 },
    version: 1,
    fetchedAt: '2026-12-21T10:00:00.000Z',
    source: 'settings-override' as const,
  };
  const farmers = [
    { id: 'FARM-017', name: 'Arvindbhai Solanki', village: 'Sikhar', contactNumber: '9876500001', cattleCount: 3 },
    { id: 'FARM-018', name: 'Meera Devi', village: 'Sikhar', contactNumber: '9876500002', cattleCount: 2 },
  ];
  const meta = await cache.saveSnapshot({ farmers, pricing, collections: [] });
  check('cache saves snapshot with 2 farmers', meta.farmerCount === 2);
  check('cache meta reports storage kind', meta.storage === 'memory');
  check('cache meta says encrypted (AES-GCM device key)', meta.encrypted === true);
  check('cache meta carries pricing version', meta.pricingVersion === 1);
  const storedRaw = await raw.get('snapshot');
  check('stored snapshot is an encrypted envelope, not plain JSON', storedRaw !== null && storedRaw.startsWith('v1:') && !storedRaw.includes('Arvindbhai'));
  // Saving the same content again must produce different ciphertext —
  // a fresh random IV per value — while the snapshot still holds 2 farmers.
  await cache.saveSnapshot({ farmers, pricing, collections: [] });
  const storedRaw2 = await raw.get('snapshot');
  check('re-saving the same snapshot gives different ciphertext (fresh IV per value)', storedRaw2 !== null && storedRaw2 !== storedRaw);
  // A second cache over the same adapter (same device key) decrypts it.
  const cache2 = new OfflineCache(raw);
  const snapshot2 = await cache2.loadSnapshot();
  check('a second cache over the same adapter decrypts the snapshot', snapshot2 !== null && snapshot2.farmers.length === 2);
  const snapshot = await cache.loadSnapshot();
  check('cache loads the saved snapshot', snapshot !== null && snapshot.farmers.length === 2);
  check('cache round-trips pricing params', snapshot?.pricing?.params.baseRate === 40.0);
  check('cache round-trips pricing source', snapshot?.pricing?.source === 'settings-override');
  const loadedPricing = await cache.getPricing();
  check('getPricing returns the cached settings', loadedPricing?.params.baseRate === 40.0);
  await cache.clear();
  check('cache clear empties the snapshot', (await cache.loadSnapshot()) === null);

  // Plain fallback: an adapter with no key home (the localStorage
  // fallback in a real browser) stores plain and reports encrypted false.
  const plainStore = new Map<string, string>();
  const plainAdapter: OfflineStorageAdapter = {
    kind: 'memory',
    get: async (k) => plainStore.get(k) ?? null,
    set: async (k, v) => {
      plainStore.set(k, v);
    },
    remove: async (k) => {
      plainStore.delete(k);
    },
  };
  const plainCache = new OfflineCache(plainAdapter);
  const plainMeta = await plainCache.saveSnapshot({ farmers, pricing, collections: [] });
  check('adapter without a key home falls back to plain (encrypted false)', plainMeta.encrypted === false);
  check('plain fallback stores readable JSON', (plainStore.get('snapshot') ?? '').includes('Arvindbhai'));
  check('plain fallback still round-trips the snapshot', (await plainCache.loadSnapshot())?.farmers.length === 2);

  // --- Cached-pricing estimates (same shared formula as the server) ---
  const base = {
    time: '07:30', date: '2026-12-21', shift: 'Morning' as const,
    farmerId: 'FARM-017', farmerName: 'Arvindbhai Solanki',
    centre: 'Anand Collection Centre', quantityLitres: 42.5,
    fat: 4.4, snf: 8.6, temperatureC: 18, quality: 'PASS' as const,
    ratePerLitre: 0, payableAmount: 0, testedBy: 'QC Lab Desk',
  };
  const withDefaults = buildPendingCollection({ ...base, requestId: 'req-defaults' }, 'Arvindbhai Solanki', null);
  check('estimate with no cache uses built-in defaults (36.55/L)', withDefaults.ratePerLitre === 36.55);
  check('estimate payable with defaults is 1553', withDefaults.payableAmount === 1553);
  check('pending record is flagged priced-from-cached-settings', withDefaults.pricedFromCachedSettings === true);
  check('pending record with no cache says built-in-defaults', withDefaults.cachedPricingSource === 'built-in-defaults');
  check('pending record keeps the requestId', withDefaults.requestId === 'req-defaults');
  check('pending record id is PENDING-<requestId>', withDefaults.id === 'PENDING-req-defaults');
  check('pending record syncStatus is Queued', withDefaults.syncStatus === 'Queued');

  const withOverride = buildPendingCollection({ ...base, requestId: 'req-override' }, 'Arvindbhai Solanki', pricing);
  check('estimate with cached baseRate 40 is 42.05/L', withOverride.ratePerLitre === 42.05);
  check('estimate payable with cached override is 1787', withOverride.payableAmount === 1787);
  check('pending record records the cached pricing version', withOverride.cachedPricingVersion === 1);
  check('pending record records the cached pricing fetch time', withOverride.cachedPricingAt === '2026-12-21T10:00:00.000Z');

  // FAIL quality: rate 0, payable 0, even from cached settings.
  const failed = buildPendingCollection(
    { ...base, requestId: 'req-fail', fat: 3.0, snf: 7.5 },
    'Arvindbhai Solanki',
    pricing,
  );
  check('FAIL estimate has rate 0 and payable 0', failed.ratePerLitre === 0 && failed.payableAmount === 0 && failed.quality === 'FAIL');

  // --- Reconciliation: server value wins, differences are surfaced ---
  check(
    'reconcile returns null when server agrees with the estimate',
    reconcileEstimate(withDefaults, { ratePerLitre: 36.55, payableAmount: 1553, quality: 'PASS' }) === null,
  );
  const diff = reconcileEstimate(withOverride, { ratePerLitre: 36.55, payableAmount: 1553, quality: 'PASS' });
  check('reconcile flags a changed rate', diff !== null && diff.rateChanged === true);
  check(
    'reconcile detail names both rates',
    diff !== null && diff.detail.includes('₹42.05') && diff.detail.includes('₹36.55'),
  );
  check(
    'reconcile flags a changed payable',
    diff !== null && diff.payableChanged === true && diff.detail.includes('₹1,787') && diff.detail.includes('₹1,553'),
  );
  const qualityDiff = reconcileEstimate(
    { ratePerLitre: 36.55, payableAmount: 1553, quality: 'PASS' },
    { ratePerLitre: 0, payableAmount: 0, quality: 'FAIL' },
  );
  check('reconcile flags a changed quality', qualityDiff !== null && qualityDiff.qualityChanged === true);

  // --- Pending records rebuild from the queue (queue is the source of truth) ---
  const op: QueuedOperation = {
    operationId: 'op-12345678-aaaa-bbbb-cccc-dddddddddddd',
    entity: 'collection',
    payload: {
      requestId: 'req-rebuild', farmerId: 'FARM-017', farmerName: 'Arvindbhai Solanki',
      date: '2026-12-21', time: '07:30', shift: 'Morning', centre: 'Anand Collection Centre',
      quantityLitres: 42.5, fat: 4.4, snf: 8.6, temperatureC: 18,
      quality: 'PASS', ratePerLitre: 36.55, payableAmount: 1553, testedBy: 'QC Lab Desk',
      pricedFromCachedSettings: true, cachedPricingVersion: 1, cachedPricingAt: '2026-12-21T10:00:00.000Z',
      cachedPricingSource: 'settings-override',
    },
    createdAt: '2026-12-21T07:30:00.000Z',
    attempts: 0,
    status: 'Queued',
  };
  const rebuilt = pendingCollectionFromOp(op);
  check('pending collection rebuilds from the queue op', rebuilt !== null && rebuilt.id === 'PENDING-req-rebuild');
  check('rebuilt pending collection keeps the estimate', rebuilt !== null && rebuilt.ratePerLitre === 36.55 && rebuilt.payableAmount === 1553);
  check('rebuilt pending collection keeps the cached-pricing flag', rebuilt !== null && rebuilt.pricedFromCachedSettings === true);

  const farmerOp: QueuedOperation = {
    operationId: 'op-87654321-aaaa-bbbb-cccc-dddddddddddd',
    entity: 'farmer',
    payload: { name: 'Offline Farmer', village: 'Sikhar', contactNumber: '9876500003', cattleCount: 2 },
    createdAt: '2026-12-21T07:31:00.000Z',
    attempts: 0,
    status: 'Queued',
  };
  const pendingFarmer = pendingFarmerFromOp(farmerOp);
  check('pending farmer rebuilds from the queue op', pendingFarmer !== null && pendingFarmer.name === 'Offline Farmer');
  check('pending farmer has a PENDING id (no server code yet)', pendingFarmer !== null && pendingFarmer.id.startsWith('PENDING-FARMER-'));
  check('pending farmer is flagged Queued', pendingFarmer !== null && pendingFarmer.syncStatus === 'Queued');
  check('non-farmer op rebuilds to null for farmers', pendingFarmerFromOp(op) === null);
  check('non-collection op rebuilds to null for collections', pendingCollectionFromOp(farmerOp) === null);

  // --- Network-error detection: only a failed fetch means "offline" ---
  check('TypeError is a network error', isNetworkError(new TypeError('Failed to fetch')));
  check('"Failed to fetch" is a network error', isNetworkError(new Error('Failed to fetch')));
  check('"Load failed" is a network error', isNetworkError(new Error('Load failed')));
  check('HTTP 400 is NOT a network error', isNetworkError(new Error('HTTP Error 400: Bad Request')) === false);
  check('a server validation message is NOT a network error', isNetworkError(new Error('Farmer not found')) === false);

  // --- Queue shape: enqueue + empty sync return ackedOps (no server here) ---
  const entry = enqueue({ entity: 'collection', payload: { farmerId: 'FARM-017' } });
  check('enqueue returns a Queued entry with an operationId', entry.status === 'Queued' && entry.operationId.length > 0);
  const emptySync = await syncNow();
  check('empty-queue sync returns ackedOps: []', Array.isArray(emptySync.ackedOps) && emptySync.ackedOps.length === 0);
  check('empty-queue sync reports 0 remaining', emptySync.remaining === 0);

  console.log(`\nOFFLINE FULL MODE: ${passed}/${passed} checks passed`);
}

main().catch((error) => {
  console.error('OFFLINE FULL MODE FAILED:', error instanceof Error ? error.message : String(error));
  process.exit(1);
});
