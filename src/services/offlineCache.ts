/**
 * Offline data cache (D4 — offline full mode).
 *
 * What it is: a durable client-side copy of the reference data the milk
 * collection flow needs — farmers, pricing settings, and recent
 * collections — so the app can be used with no connection. It is saved
 * after every successful server sync and read back when the server cannot
 * be reached at boot.
 *
 * Storage: IndexedDB (`dairyos_offline_v1`, store `kv`) first, because the
 * farmer list can outgrow localStorage's ~5 MB quota and IndexedDB does
 * not block on stringify; localStorage (`dairyos_offline_cache_v1:`) is
 * the fallback when IndexedDB is unavailable, and an in-memory map is the
 * last resort (tests only — it does not survive a reload).
 *
 * AT-REST ENCRYPTION (AES-GCM, WebCrypto, no dependency): every value is
 * encrypted with a per-value random 96-bit IV under a single 256-bit
 * device key. The key is non-extractable, generated once, and stored in
 * IndexedDB (store `keys`) — never in localStorage, never in code, never
 * sent to the server. Values are stored as `v1:<base64url(iv+ciphertext)>`.
 * The get/set API is unchanged, so existing callers do not change.
 *
 * HONEST LIMIT — the key lives on the same device as the ciphertext, so
 * this protects against casual inspection and against a copied browser
 * profile being read elsewhere; it does NOT protect against someone with
 * full access to the logged-in device/browser. There is no per-user
 * encryption and no remote wipe. When WebCrypto or IndexedDB is
 * unavailable (insecure origin, old browser, sandboxed context), the
 * cache falls back to plain storage and `meta.encrypted` reports `false`
 * — the UI and docs say so plainly. Values written plain by an older
 * version cannot be decrypted and are treated as absent; the next
 * successful sync re-saves them encrypted. Do not put bank-account
 * numbers, passwords or tokens in this cache — it only ever holds
 * farmers, pricing and collections.
 *
 * The cache never invents server state: a snapshot is only written after
 * a successful server fetch, and `loadSnapshot` returns exactly what was
 * last fetched, with the time it was fetched, so the UI can show its age.
 */

import {
  calculateMilkRate,
  calculatePayable,
  DEFAULT_PRICING_PARAMS,
  PRICING_VERSION,
} from './pricing';
import type { PricingParams } from './pricing';
import type { Farmer, MilkCollectionRecord, NewMilkCollection } from '../types/dairy';
import type { QueuedOperation } from './offlineQueue';

export interface CachedPricing {
  params: PricingParams;
  version: number;
  fetchedAt: string;
  source: 'settings-override' | 'defaults';
}

export interface CachedFarmer {
  id: string;
  name: string;
  village: string;
  contactNumber: string;
  cattleCount: number;
}

export interface OfflineSnapshot {
  farmers: CachedFarmer[];
  pricing: CachedPricing | null;
  collections: MilkCollectionRecord[];
  cachedAt: string;
}

export interface OfflineCacheMeta {
  cachedAt: string | null;
  farmerCount: number;
  collectionCount: number;
  pricingVersion: number | null;
  pricingFetchedAt: string | null;
  pricingSource: string | null;
  storage: 'indexeddb' | 'localstorage' | 'memory';
  /**
   * True when values are AES-GCM encrypted under the device key (see the
   * module header). False only when WebCrypto/IndexedDB is unavailable
   * and the cache fell back to plain storage.
   */
  encrypted: boolean;
}

export interface DeviceKeyStore {
  getDeviceKey(): Promise<CryptoKey | null>;
  saveDeviceKey(key: CryptoKey): Promise<void>;
}

export interface OfflineStorageAdapter {
  readonly kind: 'indexeddb' | 'localstorage' | 'memory';
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
  /**
   * Durable home for the device key, when the backend can hold a
   * non-extractable CryptoKey. IndexedDB can (store `keys`); the
   * in-memory adapter holds it for the instance lifetime (tests only);
   * localStorage cannot, so it has none and stays plain.
   */
  readonly keyStore?: DeviceKeyStore;
}

export function createMemoryAdapter(): OfflineStorageAdapter {
  const store = new Map<string, string>();
  let deviceKey: CryptoKey | null = null;
  return {
    kind: 'memory',
    get: async (key) => store.get(key) ?? null,
    set: async (key, value) => {
      store.set(key, value);
    },
    remove: async (key) => {
      store.delete(key);
    },
    keyStore: {
      getDeviceKey: async () => deviceKey,
      saveDeviceKey: async (key) => {
        deviceKey = key;
      },
    },
  };
}

export function createLocalStorageAdapter(
  prefix = 'dairyos_offline_cache_v1:',
): OfflineStorageAdapter {
  return {
    kind: 'localstorage',
    get: async (key) => {
      try {
        return localStorage.getItem(prefix + key);
      } catch {
        return null;
      }
    },
    set: async (key, value) => {
      localStorage.setItem(prefix + key, value);
    },
    remove: async (key) => {
      try {
        localStorage.removeItem(prefix + key);
      } catch {
        // Removing a cache key is best-effort.
      }
    },
  };
}

const DEVICE_KEY_NAME = 'device-key';

function createIndexedDbAdapter(): Promise<OfflineStorageAdapter> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is not available in this environment'));
      return;
    }
    // Version 2 adds the `keys` store for the AES-GCM device key. The
    // `contains` guards matter on upgrade: a v1 database already has
    // `kv`, and re-creating it would throw.
    const openReq = indexedDB.open('dairyos_offline_v1', 2);
    openReq.onupgradeneeded = () => {
      const db = openReq.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('keys')) db.createObjectStore('keys');
    };
    openReq.onerror = () => reject(openReq.error ?? new Error('IndexedDB open failed'));
    openReq.onsuccess = () => {
      const db = openReq.result;
      const run = <T>(
        mode: IDBTransactionMode,
        fn: (store: IDBObjectStore) => IDBRequest<T>,
      ): Promise<T> =>
        new Promise((res, rej) => {
          const tx = db.transaction('kv', mode);
          const request = fn(tx.objectStore('kv'));
          request.onsuccess = () => res(request.result);
          request.onerror = () => rej(request.error ?? new Error('IndexedDB request failed'));
        });
      // A CryptoKey stores directly in IndexedDB (structured clone).
      // Any failure here (e.g. a browser that cannot store keys) makes
      // key resolution return null, and the cache falls back to plain.
      const keyStore: DeviceKeyStore = {
        getDeviceKey: () =>
          new Promise((res) => {
            try {
              const tx = db.transaction('keys', 'readonly');
              const request = tx.objectStore('keys').get(DEVICE_KEY_NAME);
              request.onsuccess = () => res((request.result as CryptoKey | undefined) ?? null);
              request.onerror = () => res(null);
            } catch {
              res(null);
            }
          }),
        saveDeviceKey: (key) =>
          new Promise((res, rej) => {
            try {
              const tx = db.transaction('keys', 'readwrite');
              const request = tx.objectStore('keys').put(key, DEVICE_KEY_NAME);
              request.onsuccess = () => res();
              request.onerror = () => rej(request.error ?? new Error('Storing the device key failed'));
            } catch (error) {
              rej(error instanceof Error ? error : new Error('Storing the device key failed'));
            }
          }),
      };
      resolve({
        kind: 'indexeddb',
        get: (key) =>
          run('readonly', (store) => store.get(key)).then((value) =>
            typeof value === 'string' ? value : null,
          ),
        set: (key, value) =>
          run('readwrite', (store) => store.put(value, key)).then(() => undefined),
        remove: (key) =>
          run('readwrite', (store) => store.delete(key)).then(() => undefined),
        keyStore,
      });
    };
  });
}

const MAX_CACHED_COLLECTIONS = 200;

// ---------------------------------------------------------------------------
// At-rest encryption (AES-GCM, WebCrypto). Values are stored as
// `v1:<base64url(iv || ciphertext)>` with a fresh random 96-bit IV per
// value; the key is a non-extractable 256-bit device key held by the
// adapter's keyStore. A value that is not a v1 envelope (plain text from
// an older version, or corrupt) decrypts to null and is treated as
// absent — the next successful sync re-saves it encrypted.
// ---------------------------------------------------------------------------

const ENCRYPTED_PREFIX = 'v1:';

function subtleCrypto(): SubtleCrypto | null {
  try {
    return typeof crypto !== 'undefined' && crypto.subtle ? crypto.subtle : null;
  } catch {
    return null;
  }
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(value: string): Uint8Array {
  const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function encryptValue(key: CryptoKey, plaintext: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await subtleCrypto()!.encrypt(
    { name: 'AES-GCM', iv },
    key,
    new TextEncoder().encode(plaintext),
  );
  const combined = new Uint8Array(12 + ciphertext.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ciphertext), 12);
  return ENCRYPTED_PREFIX + bytesToBase64Url(combined);
}

async function decryptValue(key: CryptoKey, stored: string): Promise<string | null> {
  if (!stored.startsWith(ENCRYPTED_PREFIX)) return null;
  try {
    const combined = base64UrlToBytes(stored.slice(ENCRYPTED_PREFIX.length));
    if (combined.length <= 12) return null;
    const plaintext = await subtleCrypto()!.decrypt(
      { name: 'AES-GCM', iv: combined.slice(0, 12) },
      key,
      combined.slice(12),
    );
    return new TextDecoder().decode(plaintext);
  } catch {
    return null;
  }
}

/** Transparently encrypts values through the wrapped adapter. */
function createEncryptedAdapter(inner: OfflineStorageAdapter, key: CryptoKey): OfflineStorageAdapter {
  return {
    kind: inner.kind,
    get: async (k) => {
      const stored = await inner.get(k);
      if (stored === null) return null;
      return decryptValue(key, stored);
    },
    set: async (k, value) => {
      await inner.set(k, await encryptValue(key, value));
    },
    remove: (k) => inner.remove(k),
    ...(inner.keyStore ? { keyStore: inner.keyStore } : {}),
  };
}

export class OfflineCache {
  private adapterPromise: Promise<OfflineStorageAdapter> | null = null;
  private securedAdapterPromise: Promise<{ adapter: OfflineStorageAdapter; encrypted: boolean }> | null = null;

  constructor(private readonly injectedAdapter?: OfflineStorageAdapter) {}

  private adapter(): Promise<OfflineStorageAdapter> {
    if (this.injectedAdapter) return Promise.resolve(this.injectedAdapter);
    if (!this.adapterPromise) {
      this.adapterPromise = createIndexedDbAdapter().catch(() => {
        try {
          // localStorage throws in some sandboxed contexts; fall through
          // to the memory adapter (tests / no persistence) if it does.
          const adapter = createLocalStorageAdapter();
          void adapter.get('__probe__');
          return adapter;
        } catch {
          return createMemoryAdapter();
        }
      });
    }
    return this.adapterPromise;
  }

  /**
   * The adapter callers actually use: the raw adapter wrapped in the
   * AES-GCM layer when a device key can be resolved, plain otherwise.
   * Memoised per instance, so the key is generated/loaded once.
   */
  private securedAdapter(): Promise<{ adapter: OfflineStorageAdapter; encrypted: boolean }> {
    if (!this.securedAdapterPromise) {
      this.securedAdapterPromise = this.adapter().then(async (raw) => {
        const key = await this.resolveDeviceKey(raw);
        if (!key) return { adapter: raw, encrypted: false };
        return { adapter: createEncryptedAdapter(raw, key), encrypted: true };
      });
    }
    return this.securedAdapterPromise;
  }

  /**
   * Load the existing device key, or generate and store a new
   * non-extractable one. Returns null when WebCrypto is unavailable, the
   * backend has no key home (localStorage fallback), or any key step
   * fails — the caller then stores plain and reports encrypted: false.
   */
  private async resolveDeviceKey(raw: OfflineStorageAdapter): Promise<CryptoKey | null> {
    const subtle = subtleCrypto();
    if (!subtle || !raw.keyStore) return null;
    try {
      const existing = await raw.keyStore.getDeviceKey();
      if (existing) return existing;
      const key = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      await raw.keyStore.saveDeviceKey(key);
      return key;
    } catch {
      return null;
    }
  }

  async saveSnapshot(input: {
    farmers: CachedFarmer[];
    pricing: CachedPricing | null;
    collections: MilkCollectionRecord[];
  }): Promise<OfflineCacheMeta> {
    const { adapter: store, encrypted } = await this.securedAdapter();
    const cachedAt = new Date().toISOString();
    const snapshot: OfflineSnapshot = {
      farmers: input.farmers,
      pricing: input.pricing,
      collections: input.collections.slice(0, MAX_CACHED_COLLECTIONS),
      cachedAt,
    };
    await store.set('snapshot', JSON.stringify(snapshot));
    const meta = this.buildMeta(snapshot, store.kind, encrypted);
    await store.set('meta', JSON.stringify(meta));
    return meta;
  }

  async loadSnapshot(): Promise<OfflineSnapshot | null> {
    const { adapter: store } = await this.securedAdapter();
    const raw = await store.get('snapshot');
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as OfflineSnapshot;
      if (!Array.isArray(parsed.farmers) || !Array.isArray(parsed.collections)) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  async getPricing(): Promise<CachedPricing | null> {
    const snapshot = await this.loadSnapshot();
    return snapshot?.pricing ?? null;
  }

  async getMeta(): Promise<OfflineCacheMeta> {
    const { adapter: store, encrypted } = await this.securedAdapter();
    const raw = await store.get('meta');
    if (raw) {
      try {
        return JSON.parse(raw) as OfflineCacheMeta;
      } catch {
        // Fall through to a snapshot-derived meta.
      }
    }
    const snapshot = await this.loadSnapshot();
    return this.buildMeta(snapshot, store.kind, encrypted);
  }

  async clear(): Promise<void> {
    const { adapter: store } = await this.securedAdapter();
    await store.remove('snapshot');
    await store.remove('meta');
  }

  private buildMeta(
    snapshot: OfflineSnapshot | null,
    storage: OfflineStorageAdapter['kind'],
    encrypted: boolean,
  ): OfflineCacheMeta {
    return {
      cachedAt: snapshot?.cachedAt ?? null,
      farmerCount: snapshot?.farmers.length ?? 0,
      collectionCount: snapshot?.collections.length ?? 0,
      pricingVersion: snapshot?.pricing?.version ?? null,
      pricingFetchedAt: snapshot?.pricing?.fetchedAt ?? null,
      pricingSource: snapshot?.pricing?.source ?? null,
      storage,
      encrypted,
    };
  }
}

/** Default cache used by the app (IndexedDB, localStorage fallback). */
export const offlineCache = new OfflineCache();

/** Test/isolated cache backed by the supplied adapter. */
export function createOfflineCache(adapter: OfflineStorageAdapter): OfflineCache {
  return new OfflineCache(adapter);
}

// ---------------------------------------------------------------------------
// Pure helpers (no storage): pending records, reconciliation, error checks.
// ---------------------------------------------------------------------------

/** True for a failed fetch / unreachable server, as opposed to a server refusal (4xx/5xx). */
export function isNetworkError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /failed to fetch|networkerror|network request failed|load failed|fetch failed/i.test(message);
}

export function newRequestId(): string {
  return typeof crypto !== 'undefined' && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Build the local pending record for a collection entered while offline.
 * The rate/payable are ESTIMATES from the cached pricing settings (or the
 * built-in defaults when nothing was ever cached); the server re-prices
 * with its current settings on sync and the server value wins.
 */
export function buildPendingCollection(
  record: NewMilkCollection,
  farmerName: string,
  pricing: CachedPricing | null,
): MilkCollectionRecord {
  const params = pricing?.params ?? DEFAULT_PRICING_PARAMS;
  const { ratePerLitre, quality } = calculateMilkRate(
    { fat: record.fat, snf: record.snf, temperatureC: record.temperatureC },
    params,
  );
  const payable = calculatePayable(record.quantityLitres, ratePerLitre);
  const requestId = record.requestId ?? newRequestId();
  return {
    ...record,
    requestId,
    id: `PENDING-${requestId}`,
    collectionCode: `PENDING-${requestId.slice(0, 8).toUpperCase()}`,
    farmerName,
    quality,
    ratePerLitre,
    payableAmount: payable,
    syncStatus: 'Queued',
    pricedFromCachedSettings: true,
    cachedPricingVersion: pricing?.version ?? PRICING_VERSION,
    cachedPricingAt: pricing?.fetchedAt ?? null,
    cachedPricingSource: pricing ? pricing.source : 'built-in-defaults',
  };
}

/** Rebuild a pending collection record from a queued op (queue is the source of truth). */
export function pendingCollectionFromOp(op: QueuedOperation): MilkCollectionRecord | null {
  if (op.entity !== 'collection') return null;
  const p = (op.payload ?? {}) as Record<string, unknown>;
  if (typeof p.farmerId !== 'string' || !p.farmerId) return null;
  if (!Number.isFinite(Number(p.quantityLitres))) return null;
  const requestId = typeof p.requestId === 'string' && p.requestId ? p.requestId : op.operationId;
  return {
    id: `PENDING-${requestId}`,
    collectionCode: `PENDING-${requestId.slice(0, 8).toUpperCase()}`,
    time: typeof p.time === 'string' ? p.time : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    date: typeof p.date === 'string' ? p.date : new Date().toISOString().slice(0, 10),
    shift: p.shift === 'Evening' ? 'Evening' : 'Morning',
    farmerId: p.farmerId,
    farmerName: typeof p.farmerName === 'string' ? p.farmerName : p.farmerId,
    centre: typeof p.centre === 'string' ? p.centre : 'Anand Collection Centre',
    quantityLitres: Number(p.quantityLitres),
    fat: Number(p.fat) || 0,
    snf: Number(p.snf) || 0,
    temperatureC: Number(p.temperatureC) || 0,
    quality: p.quality === 'PASS' || p.quality === 'WARNING' || p.quality === 'FAIL' ? p.quality : 'PASS',
    ratePerLitre: Number(p.ratePerLitre) || 0,
    payableAmount: Number(p.payableAmount) || 0,
    testedBy: typeof p.testedBy === 'string' ? p.testedBy : 'Field Agent Mobile Device',
    requestId,
    syncStatus: 'Queued',
    pricedFromCachedSettings: true,
    cachedPricingVersion: typeof p.cachedPricingVersion === 'number' ? p.cachedPricingVersion : PRICING_VERSION,
    cachedPricingAt: typeof p.cachedPricingAt === 'string' ? p.cachedPricingAt : null,
    cachedPricingSource:
      p.cachedPricingSource === 'settings-override' || p.cachedPricingSource === 'defaults'
        ? p.cachedPricingSource
        : 'built-in-defaults',
  };
}

/** Rebuild a pending farmer row from a queued farmer op. It has no server code yet. */
export function pendingFarmerFromOp(op: QueuedOperation): Farmer | null {
  if (op.entity !== 'farmer') return null;
  const p = (op.payload ?? {}) as Record<string, unknown>;
  if (typeof p.name !== 'string' || !p.name.trim()) return null;
  if (typeof p.village !== 'string' || !p.village.trim()) return null;
  return {
    id: `PENDING-FARMER-${op.operationId.slice(0, 8)}`,
    name: p.name.trim(),
    village: p.village.trim(),
    contactNumber: typeof p.contactNumber === 'string' ? p.contactNumber : typeof p.phone === 'string' ? p.phone : '',
    cattleCount: Number(p.cattleCount) || 0,
    todayMilkL: 0,
    morningMilkL: 0,
    eveningMilkL: 0,
    avgFat: 0,
    avgSNF: 0,
    ratePerL: 0,
    todayPayable: 0,
    status: 'Under Review',
    bankAccount: typeof p.bankAccount === 'string' ? p.bankAccount : '',
    joinedDate: new Date().toISOString().slice(0, 10),
    demoPerformanceScore: 0,
    supplyHistory: [],
    paymentHistory: [],
    syncStatus: 'Queued',
  };
}

export interface ReconcileDifference {
  /** Human-readable detail, e.g. "rate ₹34.50 → ₹42.05/L, payable ₹1,553 → ₹1,787". */
  detail: string;
  rateChanged: boolean;
  payableChanged: boolean;
  qualityChanged: boolean;
}

/**
 * Compare a pending (cached-pricing) estimate with the record the server
 * saved on sync. Returns null when the server agrees with the estimate.
 * The server value always wins; a difference is surfaced to the user, it
 * is never silently overwritten.
 */
export function reconcileEstimate(
  estimate: Pick<MilkCollectionRecord, 'ratePerLitre' | 'payableAmount' | 'quality'>,
  server: Pick<MilkCollectionRecord, 'ratePerLitre' | 'payableAmount' | 'quality'>,
): ReconcileDifference | null {
  const rateChanged = Number(server.ratePerLitre) !== Number(estimate.ratePerLitre);
  const payableChanged = Number(server.payableAmount) !== Number(estimate.payableAmount);
  const qualityChanged = server.quality !== estimate.quality;
  if (!rateChanged && !payableChanged && !qualityChanged) return null;
  const parts: string[] = [];
  if (rateChanged) parts.push(`rate ₹${Number(estimate.ratePerLitre).toFixed(2)} → ₹${Number(server.ratePerLitre).toFixed(2)}/L`);
  if (payableChanged) parts.push(`payable ₹${Number(estimate.payableAmount).toLocaleString()} → ₹${Number(server.payableAmount).toLocaleString()}`);
  if (qualityChanged) parts.push(`quality ${estimate.quality} → ${server.quality}`);
  return { detail: parts.join(', '), rateChanged, payableChanged, qualityChanged };
}
