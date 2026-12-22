import React, { createContext, useContext, useState, useMemo, useEffect, useCallback, useRef } from 'react';
import {
  Role,
  Facility,
  DateFilter,
  Cattle,
  Farmer,
  FeedItem,
  MilkCollectionRecord,
  NewMilkCollection,
  QualityTestRecord,
  ChillingTank,
  MilkPoolReconciliation,
  ProcessingBatch,
  ProductMaster,
  PackagingItem,
  InventoryItem,
  DistributionRoute,
  SalesOrder,
  PaymentTransaction,
  OperationalAlert,
  AIInsight,
  AuditLogEntry,
  HerdEconomicsSummary,
  FarmerProcurementSummary,
  SystemSettings,
} from '../types/dairy';
import {
  INITIAL_CATTLE,
  INITIAL_FARMERS,
  INITIAL_FEEDS,
  INITIAL_COLLECTIONS,
  INITIAL_QUALITY_TESTS,
  INITIAL_CHILLING_TANKS,
  INITIAL_PROCESSING_BATCHES,
  INITIAL_PRODUCTS,
  INITIAL_PACKAGING,
  INITIAL_INVENTORY,
  INITIAL_ROUTES,
  INITIAL_SALES,
  INITIAL_PAYMENTS,
} from '../data/mockDairyData';
import {
  calculateMilkReconciliation,
  deriveHerdEconomics,
  deriveFarmerProcurement,
  calculateProfitability,
  evaluateOperationalAlerts,
  evaluateAIInsights,
} from '../services/dairyEngine';
import { api } from '../services/api';
import { probeServerReachable } from '../services/connectivity';
import {
  offlineCache,
  buildPendingCollection,
  pendingCollectionFromOp,
  pendingFarmerFromOp,
  reconcileEstimate,
  isNetworkError,
  newRequestId,
} from '../services/offlineCache';
import type { CachedPricing, OfflineCacheMeta } from '../services/offlineCache';
import {
  enqueue,
  getQueue,
  getLastSyncedAt,
  removeOperation,
  syncNow,
} from '../services/offlineQueue';
import type { QueuedOperation, SyncResult } from '../services/offlineQueue';
import { PRICING_VERSION } from '../services/pricing';
import { mapFeedRow, mapInventoryRow, mapProductRow, mapRouteRow, mapPackagingRow } from '../services/useServerModule';
import { Language } from '../i18n';
import {
  IS_STATIC_DEMO_MODE,
  STATIC_DEMO_LANGUAGE_KEY,
  STATIC_DEMO_STORAGE_PREFIX,
  STATIC_DEMO_VERSION,
} from '../config/demo';

interface DairyERPContextType {
  language: Language;
  setLanguage: (language: Language) => void;
  // Session State
  currentRole: Role;
  setCurrentRole: (role: Role) => void;
  currentFacility: Facility;
  setCurrentFacility: (facility: Facility) => void;
  currentDateFilter: DateFilter;
  setCurrentDateFilter: (filter: DateFilter) => void;
  currentModule: string;
  setCurrentModule: (mod: string) => void;
  selectedItemId?: string;
  setSelectedItemId: (id?: string) => void;

  // Master Data
  cattleList: Cattle[];
  farmersList: Farmer[];
  feedsList: FeedItem[];
  collectionsList: MilkCollectionRecord[];
  qualityTestsList: QualityTestRecord[];
  tanksList: ChillingTank[];
  batchesList: ProcessingBatch[];
  productsList: ProductMaster[];
  packagingList: PackagingItem[];
  inventoryList: InventoryItem[];
  routesList: DistributionRoute[];
  salesOrdersList: SalesOrder[];
  paymentsList: PaymentTransaction[];
  auditLogs: AuditLogEntry[];

  // Dynamically Derived Engine Calculations
  reconciliation: MilkPoolReconciliation;
  herdEconomics: HerdEconomicsSummary;
  procurementSummary: FarmerProcurementSummary;
  profitability: ReturnType<typeof calculateProfitability>;
  alerts: OperationalAlert[];
  insights: AIInsight[];

  // Mutating Action Handlers with Cross-System Side Effects.
  // API-first (server mode): the six module mutations below await the
  // server API and update local state ONLY from the confirmed response.
  // They resolve true on a 2xx confirmation and false (with an error toast)
  // when the server refuses — local state is never written optimistically
  // and the old value stays on failure. In the static browser demo they
  // keep the previous local-only behaviour.
  recordMilkCollection: (record: NewMilkCollection) => Promise<MilkCollectionRecord>;
  launchProcessingBatch: (batch: ProcessingBatch) => void;
  recordSalesOrder: (order: SalesOrder) => void;
  recordPayment: (txn: PaymentTransaction) => Promise<PaymentTransaction>;
  addCattle: (cow: Cattle) => void;
  recordCattleMilking: (entry: {
    cattleId: string;
    yieldLitres: number;
    shift?: 'Morning' | 'Evening';
    fat?: number;
    snf?: number;
  }) => void;
  addFarmer: (farmer: Omit<Farmer, 'id'>) => Promise<Farmer>;
  recordFeedPurchase: (item: { feedId: string; quantityKg: number; costPerKg: number }) => Promise<boolean>;
  recordFeedConsumption: (item: { feedId: string; quantityKg: number }) => Promise<boolean>;
  restockPackaging: (id: string, qty: number) => Promise<boolean>;
  adjustInventory: (id: string, delta: number) => Promise<boolean>;
  addRoute: (route: DistributionRoute) => Promise<boolean>;
  addProduct: (product: ProductMaster) => Promise<boolean>;
  addQualityTest: (test: QualityTestRecord) => void;
  transferMilkBetweenTanks: (sourceId: string, targetId: string, litres: number) => void;
  dismissAlert: (id: string) => void;

  // Cross-page refresh / invalidation.
  // - dataVersion bumps on every confirmed server mutation; pages that read
  //   context lists can depend on it to re-derive.
  // - invalidateData(modules) bumps dataVersion and broadcasts a
  //   `dairyos:data-changed` window event ({ modules, source: 'context' }).
  //   Any page that keeps its own server list (e.g. useServerModule) should
  //   listen for that event and refresh the named modules, so a save on one
  //   page refreshes lists on other pages.
  // - refreshData() re-fetches every server list into this context.
  // The context itself listens for `dairyos:data-changed` from OTHER
  // sources (source !== 'context') and refetches, so saves made outside
  // this context (e.g. the farmer-registration approval UI) still refresh
  // context lists everywhere.
  dataVersion: number;
  invalidateData: (modules: string[]) => void;
  refreshData: () => Promise<void>;

  // Offline full mode (D4). `farmersList` / `collectionsList` below already
  // include pending (not-yet-synced) rows, flagged with syncStatus 'Queued'.
  online: boolean;
  offlineQueue: QueuedOperation[];
  lastSyncedAt: string | null;
  isSyncing: boolean;
  cachedPricing: CachedPricing | null;
  cacheMeta: OfflineCacheMeta | null;
  showingCachedData: boolean;
  reconcileNotices: { id: string; message: string; at: string }[];
  syncOfflineQueue: () => Promise<SyncResult>;
  dismissReconcileNotice: (id: string) => void;
  discardQueuedOperation: (operationId: string) => void;

  // System Settings & Reset
  settings: SystemSettings;
  updateSettings: (newSettings: Partial<SystemSettings>) => Promise<boolean>;
  resetAllData: () => void;

  // Global Interactive Toasts
  toasts: { id: string; type: 'success' | 'info' | 'warning' | 'error'; title?: string; message: string }[];
  showToast: (message: string, type?: 'success' | 'info' | 'warning' | 'error', title?: string) => void;
  dismissToast: (id: string) => void;
}

export const DEFAULT_SETTINGS: SystemSettings = {
  orgName: IS_STATIC_DEMO_MODE ? 'Sample Dairy Cooperative (Demo)' : 'DairyOS Operational Cooperative Ltd.',
  fssaiLicense: IS_STATIC_DEMO_MODE ? 'SAMPLE — NOT A LICENSE' : '10018021003456',
  gstin: IS_STATIC_DEMO_MODE ? 'SAMPLE — NOT A GSTIN' : '24AAACC1209B1ZK',
  headOffice: IS_STATIC_DEMO_MODE ? 'Sample location for demonstration only' : 'Plant Yard 4, GIDC Industrial Estate, Anand, Gujarat - 388001',
  baseMilkRate: 34.50,
  fatMultiplier: 4.50,
  snfMultiplier: 2.50,
  maxArrivalTemp: 6.0,
  minFatPct: 3.2,
  minSnfPct: 7.8,
  labourDailyCost: 5200,
  chillingDailyCost: 2600,
  electricityDailyCost: 3100,
  packagingDailyCost: 4850,
  veterinaryDailyCost: 950,
  overheadsDailyCost: 1450,
};

const STORAGE_PREFIX = IS_STATIC_DEMO_MODE ? STATIC_DEMO_STORAGE_PREFIX : 'dairy_erp_v3_';

/**
 * Map the server's SystemSetting key/value map onto the client
 * SystemSettings shape. Only keys the server owns are taken from it;
 * everything else keeps its local value.
 */
const SERVER_MAPPED_SETTINGS_KEYS = [
  'orgName',
  'fssaiLicense',
  'gstin',
  'baseMilkRate',
  'fatMultiplier',
  'snfMultiplier',
] as const;

function applyServerSettingsMap(kv: Record<string, string>, prev: SystemSettings): SystemSettings {
  const num = (key: string, fallback: number) => {
    const raw = kv[key];
    return raw !== undefined && raw !== '' && Number.isFinite(Number(raw)) ? Number(raw) : fallback;
  };
  return {
    ...prev,
    orgName: kv['seller.legalName'] ?? prev.orgName,
    fssaiLicense: kv['seller.fssaiLicense'] ?? prev.fssaiLicense,
    gstin: kv['seller.gstin'] ?? prev.gstin,
    baseMilkRate: num('pricing.baseRate', prev.baseMilkRate),
    fatMultiplier: num('pricing.fatCoeff', prev.fatMultiplier),
    snfMultiplier: num('pricing.snfCoeff', prev.snfMultiplier),
  };
}

function loadStorage<T>(key: string, defaultValue: T): T {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + key);
    if (!raw) return defaultValue;
    const parsed = JSON.parse(raw);
    if (IS_STATIC_DEMO_MODE) {
      if (parsed?.version !== STATIC_DEMO_VERSION || !('data' in parsed)) return defaultValue;
      return parsed.data as T;
    }
    return parsed;
  } catch (e) {
    return defaultValue;
  }
}

function saveStorage<T>(key: string, value: T) {
  try {
    localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(IS_STATIC_DEMO_MODE
      ? { version: STATIC_DEMO_VERSION, data: value }
      : value));
  } catch (e) {
    console.error(e);
  }
}

const DairyERPContext = createContext<DairyERPContextType | undefined>(undefined);

// Initial Audit Trail Logs
const INITIAL_AUDIT_LOGS: AuditLogEntry[] = IS_STATIC_DEMO_MODE ? [
  {
    id: 'DEMO-AUD-001', timestamp: '07:15 AM', userName: 'Sample Operator', userRole: 'Field Staff',
    module: 'Milk Collection', action: 'SAMPLE_COLLECTION', recordId: 'DEMO-COL-INIT-001',
    description: 'Synthetic sample collection record for demonstration.', financialImpact: 'Sample payable only; no payment made.', milkImpactLitres: 30, severity: 'info',
  },
  {
    id: 'DEMO-AUD-002', timestamp: '08:20 AM', userName: 'Sample Lab Operator', userRole: 'Operations Manager',
    module: 'Quality Lab', action: 'SAMPLE_QUALITY_WARNING', recordId: 'DEMO-QC-002',
    description: 'Synthetic quality warning for demonstration.', severity: 'warning',
  },
] : [
  {
    id: 'AUD-101',
    timestamp: '05:42 AM',
    userName: 'Vikram Joshi',
    userRole: 'Field Staff',
    module: 'Milk Collection',
    action: 'RECORD_COLLECTION',
    recordId: 'COL-001',
    description: 'Received 48.5 L milk from Rameshwar Patel (FARM-001) @ 4.4% Fat / 8.7 SNF',
    financialImpact: '₹1,784.80 payable generated',
    milkImpactLitres: 48.5,
    severity: 'info',
  },
  {
    id: 'AUD-102',
    timestamp: '06:05 AM',
    userName: 'Dhaval Shah',
    userRole: 'Operations Manager',
    module: 'Quality Lab',
    action: 'TEMP_WARNING',
    recordId: 'COL-003',
    description: 'Arrival temperature exception: Mukeshbhai Rabari batch measured at 22.4°C. Diverted to flash chiller.',
    severity: 'warning',
  },
  {
    id: 'AUD-103',
    timestamp: '07:30 AM',
    userName: 'Rakesh Parmar',
    userRole: 'Plant Manager',
    module: 'Processing',
    action: 'BATCH_LAUNCH',
    recordId: 'BATCH-104',
    description: 'Deducted 1,000 L raw pool milk to Continuous HTST Line 1. Output yield: 500L Toned Milk, 300L Dahi, 120kg Paneer.',
    financialImpact: '₹5,850 processing cost committed',
    milkImpactLitres: -1000,
    severity: 'info',
  },
  {
    id: 'AUD-104',
    timestamp: '08:30 AM',
    userName: 'Priya Sharma',
    userRole: 'Finance Manager',
    module: 'Payments',
    action: 'IMPS_SETTLEMENT',
    recordId: 'PAY-301',
    description: 'Settled morning milk disbursement to Rameshwar Patel (FARM-001) via Direct Bank IMPS.',
    financialImpact: '-₹1,784.80 cleared',
    severity: 'info',
  },
];

export const DairyERPProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [language, setLanguage] = useState<Language>(() => localStorage.getItem(IS_STATIC_DEMO_MODE ? STATIC_DEMO_LANGUAGE_KEY : 'dairy_language') === 'hi' ? 'hi' : 'en');
  // Session & UI States
  const [currentRole, setCurrentRole] = useState<Role>('Operations Manager');
  const [currentFacility, setCurrentFacility] = useState<Facility>('Main Dairy Plant');
  const [currentDateFilter, setCurrentDateFilter] = useState<DateFilter>('Today');
  const [currentModule, setCurrentModule] = useState('dashboard');
  const [selectedItemId, setSelectedItemId] = useState<string | undefined>(undefined);

  // Core Data Stores with persistent localStorage backup
  const [settings, setSettings] = useState<SystemSettings>(() => loadStorage('settings', DEFAULT_SETTINGS));
  const [cattleList, setCattleList] = useState<Cattle[]>(() => loadStorage('cattle', INITIAL_CATTLE));
  const [farmersList, setFarmersList] = useState<Farmer[]>(() => loadStorage('farmers', INITIAL_FARMERS));
  const [feedsList, setFeedsList] = useState<FeedItem[]>(() => loadStorage('feeds', INITIAL_FEEDS));
  const [collectionsList, setCollectionsList] = useState<MilkCollectionRecord[]>(() => loadStorage('collections', INITIAL_COLLECTIONS));
  const [qualityTestsList, setQualityTestsList] = useState<QualityTestRecord[]>(() => loadStorage('quality', INITIAL_QUALITY_TESTS));
  const [tanksList, setTanksList] = useState<ChillingTank[]>(() => loadStorage('tanks', INITIAL_CHILLING_TANKS));
  const [batchesList, setBatchesList] = useState<ProcessingBatch[]>(() => loadStorage('batches', INITIAL_PROCESSING_BATCHES));
  const [productsList, setProductsList] = useState<ProductMaster[]>(() => loadStorage('products', INITIAL_PRODUCTS));
  const [packagingList, setPackagingList] = useState<PackagingItem[]>(() => loadStorage('packaging', INITIAL_PACKAGING));
  const [inventoryList, setInventoryList] = useState<InventoryItem[]>(() => loadStorage('inventory', INITIAL_INVENTORY));
  const [routesList, setRoutesList] = useState<DistributionRoute[]>(() => loadStorage('routes', INITIAL_ROUTES));
  const [salesOrdersList, setSalesOrdersList] = useState<SalesOrder[]>(() => loadStorage('sales', INITIAL_SALES));
  const [paymentsList, setPaymentsList] = useState<PaymentTransaction[]>(() => loadStorage('payments', INITIAL_PAYMENTS));
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>(() => loadStorage('audit', INITIAL_AUDIT_LOGS));
  const [dismissedAlertIds, setDismissedAlertIds] = useState<string[]>([]);

  // Cross-page refresh: bumped on every confirmed server mutation.
  const [dataVersion, setDataVersion] = useState(0);

  // ---- Offline full mode (D4) -------------------------------------------
  // The durable queue (offlineQueue.ts) is the source of truth for
  // not-yet-synced work. Pending rows are DERIVED from it and merged into
  // the lists pages read, so a queued collection stays visible (flagged)
  // across refreshes until the server acks it. Server state itself is
  // never written optimistically.
  const [online, setOnline] = useState<boolean>(
    typeof navigator === 'undefined' ? true : navigator.onLine,
  );
  const [offlineQueueState, setOfflineQueueState] = useState<QueuedOperation[]>(() => getQueue());
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(() => getLastSyncedAt());
  const [isSyncing, setIsSyncing] = useState(false);
  const [cachedPricing, setCachedPricing] = useState<CachedPricing | null>(null);
  const [cacheMeta, setCacheMeta] = useState<OfflineCacheMeta | null>(null);
  const [showingCachedData, setShowingCachedData] = useState(false);
  const [reconcileNotices, setReconcileNotices] = useState<{ id: string; message: string; at: string }[]>([]);
  const hasSyncedOnceRef = useRef(false);
  const isSyncingRef = useRef(false);
  /**
   * Whether a server session is known to exist. The session cookie is
   * httpOnly, so the client cannot inspect it — this flag is set only by
   * the `dairyos:authenticated` event (dispatched by App once its
   * /auth/me check succeeds, and by the login / role-switch handlers)
   * and cleared by `dairyos:signed-out`. Every authenticated call in this
   * context is gated on it, so a signed-out load fires no business-list
   * fetches and gets no console 401s.
   */
  const authenticatedRef = useRef(false);

  /** Pending collections rebuilt from the queue (source of truth). */
  const pendingCollections = useMemo(
    () =>
      offlineQueueState
        .map((op) => pendingCollectionFromOp(op))
        .filter((rec): rec is MilkCollectionRecord => rec !== null),
    [offlineQueueState],
  );
  /** Pending farmers rebuilt from the queue (no server code yet). */
  const pendingFarmers = useMemo(
    () =>
      offlineQueueState
        .map((op) => pendingFarmerFromOp(op))
        .filter((f): f is Farmer => f !== null),
    [offlineQueueState],
  );
  /** What pages read: server rows + pending rows first, flagged Queued. */
  const visibleCollectionsList = useMemo(
    () => [...pendingCollections, ...collectionsList],
    [pendingCollections, collectionsList],
  );
  const visibleFarmersList = useMemo(
    () => [...pendingFarmers, ...farmersList],
    [pendingFarmers, farmersList],
  );

  /**
   * When the server cannot be reached, fall back to the last saved
   * snapshot (farmers + pricing + recent collections) so the app stays
   * usable. The banner says plainly that this is cached data and how old
   * it is. A no-op when nothing was ever cached.
   */
  const loadCachedSnapshotIntoState = useCallback(async () => {
    if (IS_STATIC_DEMO_MODE) return;
    try {
      const snapshot = await offlineCache.loadSnapshot();
      if (!snapshot) return;
      setCachedPricing(snapshot.pricing);
      setCacheMeta(await offlineCache.getMeta());
      setFarmersList(
        snapshot.farmers.map((f) => ({
          id: f.id,
          name: f.name,
          village: f.village,
          contactNumber: f.contactNumber,
          cattleCount: f.cattleCount,
          todayMilkL: 0,
          morningMilkL: 0,
          eveningMilkL: 0,
          avgFat: 0,
          avgSNF: 0,
          ratePerL: 0,
          todayPayable: 0,
          status: 'Active' as const,
          bankAccount: '',
          joinedDate: '',
          demoPerformanceScore: 0,
          supplyHistory: [],
          paymentHistory: [],
        })),
      );
      setCollectionsList(snapshot.collections);
      setShowingCachedData(true);
    } catch {
      // Cache is best-effort; a failed read must not break the app.
    }
  }, []);

  /**
   * Invalidate one or more modules after a confirmed server save: bump
   * dataVersion and broadcast `dairyos:data-changed` so every page that
   * keeps its own server list can refresh the named modules.
   */
  const invalidateData = useCallback((modules: string[]) => {
    setDataVersion((v) => v + 1);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('dairyos:data-changed', {
        detail: { modules, source: 'context', version: Date.now() },
      }));
    }
  }, []);

  // Toast notifications state
  const [toasts, setToasts] = useState<{ id: string; type: 'success' | 'info' | 'warning' | 'error'; title?: string; message: string }[]>([]);

  const showToast = (message: string, type: 'success' | 'info' | 'warning' | 'error' = 'info', title?: string) => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    setToasts((prev) => [...prev, { id, type, title, message }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 4000);
  };

  const dismissToast = (id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  };

  // Synchronize state changes to localStorage
  useEffect(() => { localStorage.setItem(IS_STATIC_DEMO_MODE ? STATIC_DEMO_LANGUAGE_KEY : 'dairy_language', language); }, [language]);
  useEffect(() => { saveStorage('settings', settings); }, [settings]);
  useEffect(() => { saveStorage('cattle', cattleList); }, [cattleList]);
  useEffect(() => { saveStorage('farmers', farmersList); }, [farmersList]);
  useEffect(() => { saveStorage('feeds', feedsList); }, [feedsList]);
  useEffect(() => { saveStorage('collections', collectionsList); }, [collectionsList]);
  useEffect(() => { saveStorage('quality', qualityTestsList); }, [qualityTestsList]);
  useEffect(() => { saveStorage('tanks', tanksList); }, [tanksList]);
  useEffect(() => { saveStorage('batches', batchesList); }, [batchesList]);
  useEffect(() => { saveStorage('products', productsList); }, [productsList]);
  useEffect(() => { saveStorage('packaging', packagingList); }, [packagingList]);
  useEffect(() => { saveStorage('inventory', inventoryList); }, [inventoryList]);
  useEffect(() => { saveStorage('routes', routesList); }, [routesList]);
  useEffect(() => { saveStorage('sales', salesOrdersList); }, [salesOrdersList]);
  useEffect(() => { saveStorage('payments', paymentsList); }, [paymentsList]);
  useEffect(() => { saveStorage('audit', auditLogs); }, [auditLogs]);

  // Live Backend Synchronization.
  // Pulls every server list into this context so pages that read context
  // lists (dashboard, reports, control tower) see server state, not just
  // the seeded/local copy. A server list replaces the local one only when
  // it is non-empty, matching the existing behaviour for the other modules.
  // Exposed as refreshData() and re-run when another part of the app
  // broadcasts `dairyos:data-changed` (e.g. farmer-registration approval).
  const syncBackend = useCallback(() => {
    if (IS_STATIC_DEMO_MODE) return Promise.resolve();
    if (!authenticatedRef.current) {
      // No session is known (signed-out load, or signed out since): do
      // NOT fire the authenticated list fetches — they would each 401.
      // The cached snapshot is the fallback until a session exists.
      return loadCachedSnapshotIntoState();
    }
    return api.checkHealth()
      .then(async () => {
        try {
          const [farmersRes, cattleRes, collectionsRes, tanksRes, batchesRes, salesRes, paymentsRes, qualityRes, inventoryRes, feedRes, productsRes, distributionRes, packagingRes, settingsRes] = await Promise.all([
            api.farmers.getAll(),
            api.cattle.getAll(),
            api.collections.getAll(),
            api.chilling.getTanks(),
            api.processing.getBatches(),
            api.sales.getOrders(),
            api.payments.getAll(),
            api.quality.getAll(),
            api.inventory.getAll(),
            api.feed.getAll(),
            api.products.getAll(),
            api.distribution.getAll(),
            api.packaging.getAll(),
            api.settings.getAll(),
          ]);

          if (farmersRes?.success) {
            const persistedCollections = Array.isArray(collectionsRes?.data) ? collectionsRes.data : [];
            const today = new Date().toISOString().slice(0, 10);
            setFarmersList((farmersRes.data || []).map((dbF: any) => {
              const farmerCollections = persistedCollections.filter((collection: any) => collection.farmerId === dbF.farmerCode);
              const todaysCollections = farmerCollections.filter((collection: any) => collection.date === today);
              const quantityToday = (items: any[]) => items.reduce((sum, item) => sum + Number(item.quantityLitres || 0), 0);
              const average = (items: any[], key: 'fat' | 'snf') => items.length
                ? items.reduce((sum, item) => sum + Number(item[key] || 0), 0) / items.length
                : 0;
              const recentSupply = [...farmerCollections].slice(0, 6).map((item: any) => ({
                date: item.date,
                litres: Number(item.quantityLitres),
                fat: Number(item.fat),
                snf: Number(item.snf),
              }));
              const latestCollection = farmerCollections[0];
              return {
                id: dbF.farmerCode || dbF.id,
                name: dbF.name,
                village: dbF.village,
                contactNumber: dbF.contactNumber || '',
                cattleCount: Number(dbF.cattleCount) || 0,
                todayMilkL: quantityToday(todaysCollections),
                morningMilkL: quantityToday(todaysCollections.filter((item: any) => item.shift === 'Morning')),
                eveningMilkL: quantityToday(todaysCollections.filter((item: any) => item.shift === 'Evening')),
                avgFat: average(farmerCollections, 'fat'),
                avgSNF: average(farmerCollections, 'snf'),
                ratePerL: Number(latestCollection?.ratePerLitre) || 0,
                todayPayable: todaysCollections.reduce((sum: number, item: any) => sum + Number(item.payableAmount || 0), 0),
                status: (dbF.status || 'Active') as 'Active' | 'Inactive' | 'Under Review',
                bankAccount: dbF.bankAccount || '',
                joinedDate: typeof dbF.createdAt === 'string' ? dbF.createdAt.slice(0, 10) : '',
                demoPerformanceScore: 0,
                supplyHistory: recentSupply,
                paymentHistory: [],
              };
            }));
          }

          if (cattleRes?.data?.length) {
            setCattleList((prev) => {
              const prevMap = new Map(prev.map((c) => [c.tagNumber, c]));
              return cattleRes.data.map((dbC: any) => {
                const existing = prevMap.get(dbC.tagNumber);
                return {
                  id: dbC.id || dbC.tagNumber,
                  tagNumber: dbC.tagNumber,
                  breed: (dbC.breed || existing?.breed || 'Gir') as any,
                  ageYears: Number(dbC.ageYears) || 4,
                  lactation: Number(dbC.lactation) || 2,
                  lactationStage: (dbC.lactationStage || existing?.lactationStage || 'Mid') as any,
                  lastCalvingDate: existing?.lastCalvingDate || '2025-11-15',
                  milkYieldLPerDay: Number(dbC.milkYieldLPerDay) || 12.5,
                  feedCostPerDay: Number(dbC.feedCostPerDay) || 190,
                  health: (dbC.health || existing?.health || 'Healthy') as any,
                  status: (dbC.status || existing?.status || 'Milking') as any,
                  shedLocation: dbC.shedLocation || existing?.shedLocation || 'Shed A-Row 1',
                  dailyFeedKg: Number(dbC.dailyFeedKg) || 28.0,
                  vaccinations: existing?.vaccinations || [{ name: 'FMD', date: '2026-01-10', status: 'Completed' }],
                  veterinaryNotes: existing?.veterinaryNotes || 'Regular health check completed.',
                  historicalYields: existing?.historicalYields || [12, 13, 12.5, 11.8, 12.2, 13, 12.5],
                };
              });
            });
          }

          if (collectionsRes?.success) {
            setCollectionsList((collectionsRes.data || []).map((c: any) => ({
              id: c.id,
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
              testedBy: c.testedBy,
            })));
          }

          if (tanksRes?.data?.length) {
            setTanksList((prev) => {
              const dbMap = new Map(tanksRes.data.map((t: any) => [t.tankCode, t]));
              return prev.map((t) => {
                const dbT = dbMap.get(t.id);
                if (dbT) {
                  return {
                    ...t,
                    currentVolumeLitres: dbT.currentVolumeLitres,
                    temperatureC: dbT.temperatureC,
                  };
                }
                return t;
              });
            });
          }

          if (batchesRes?.data?.length) {
            setBatchesList((prev) => {
              const prevMap = new Map(prev.map((b) => [b.batchId, b]));
              return batchesRes.data.map((b: any) => {
                const existing = prevMap.get(b.batchId);
                return {
                  id: b.id || b.batchId,
                  batchId: b.batchId,
                  date: b.date,
                  pasteurizerLine: b.pasteurizerLine,
                  inputMilkLitres: Number(b.inputMilkLitres),
                  inputFatPct: Number(b.inputFatPct),
                  inputSnfPct: Number(b.inputSnfPct),
                  yieldPercentage: Number(b.yieldPercentage),
                  wastageLitres: Number(b.wastageLitres),
                  processingCostTotal: Number(b.processingCostTotal),
                  status: (b.status || 'In Progress') as any,
                  startTime: b.startTime,
                  completionTime: b.completionTime,
                  operator: b.operator,
                  products: existing?.products || [],
                };
              });
            });
          }

          if (salesRes?.data?.length) {
            setSalesOrdersList(salesRes.data.map((s: any) => ({
              id: s.id,
              orderNumber: s.orderNumber,
              date: s.date,
              customerName: s.customerName,
              channel: s.channel,
              product: s.product,
              quantityUnits: s.quantityUnits,
              unitRate: s.unitRate,
              totalAmount: s.totalAmount,
              paymentStatus: s.paymentStatus,
              fulfillmentStatus: s.fulfillmentStatus,
            })));
          }

          if (paymentsRes?.data?.length) {
            setPaymentsList(paymentsRes.data.map((p: any) => ({
              id: p.id,
              transactionRef: p.transactionRef,
              recipientName: p.recipientName,
              partyType: p.partyType,
              milkLitres: p.milkLitres,
              amount: p.amount,
              paymentDate: p.paymentDate,
              paymentMethod: p.paymentMethod,
              status: p.status,
              notes: p.notes,
            })));
          }

          if (qualityRes?.data?.length) {
            setQualityTestsList(qualityRes.data.map((q: any) => ({
              id: q.id,
              batchNumber: q.batchNumber,
              sourceType: q.sourceType,
              sourceName: q.sourceName,
              quantityLitres: q.quantityLitres,
              fat: q.fat,
              snf: q.snf,
              clr: q.clr,
              temperatureC: q.temperatureC,
              adulterationTest: q.adulterationTest,
              acidityPct: q.acidityPct,
              mbrtHours: q.mbrtHours,
              result: q.result,
              tester: q.tester,
              testTime: q.testTime,
            })));
          }

          // Server-authoritative module lists (API-first rework): the
          // context lists for these modules come from the server, so a
          // save on one page is visible on every other page that reads
          // them. Rows are mapped through the same mappers the pages use.
          if (inventoryRes?.data?.length) {
            setInventoryList(inventoryRes.data.map((row: any) => mapInventoryRow(row)));
          }
          if (feedRes?.data?.length) {
            setFeedsList(feedRes.data.map((row: any) => mapFeedRow(row)));
          }
          if (productsRes?.data?.length) {
            setProductsList(productsRes.data.map((row: any) => mapProductRow(row)));
          }
          if (distributionRes?.data?.length) {
            setRoutesList(distributionRes.data.map((row: any) => mapRouteRow(row)));
          }
          if (packagingRes?.data?.length) {
            setPackagingList(packagingRes.data.map((row: any) => mapPackagingRow(row)));
          }
          if (settingsRes?.data && typeof settingsRes.data === 'object') {
            setSettings((prev) => applyServerSettingsMap(settingsRes.data as Record<string, string>, prev));
          }

          // D4: this sync succeeded — the lists above are live server data,
          // so the cached-data flag clears and the pricing settings are
          // refreshed for offline estimates. The snapshot itself is saved
          // by the effect below, from the state these setters produce.
          hasSyncedOnceRef.current = true;
          setShowingCachedData(false);
          api.settings.getPricing()
            .then((res) => {
              if (res?.success && res.data?.params) {
                setCachedPricing({
                  params: res.data.params,
                  version: res.data.version ?? PRICING_VERSION,
                  fetchedAt: new Date().toISOString(),
                  source: (res.data.overrides?.length ?? 0) > 0 ? 'settings-override' : 'defaults',
                });
              }
            })
            .catch(() => {
              // Cached pricing stays as-is; offline estimates keep working.
            });
        } catch (e) {
          console.warn('Backend sync notice:', e);
          // The lists fetch failed mid-sync: fall back to the last cache.
          void loadCachedSnapshotIntoState();
        }
      })
      .catch(() => {
        // Backend not available — fall back to the last cached snapshot so
        // the collection flow stays usable offline.
        void loadCachedSnapshotIntoState();
      });
  }, [loadCachedSnapshotIntoState]);

  /** Re-fetch every server list into this context (manual refresh). */
  const refreshData = useCallback(async () => {
    await syncBackend();
  }, [syncBackend]);

  // ---- Offline full mode (D4): sync, cache, connectivity ---------------
  /**
   * Send the durable queue to the server. Entries leave the queue ONLY on
   * a server Ack; Conflicts and Failures stay visible for the user to
   * resolve. After acks, the lists are refreshed from the server and each
   * acked collection is reconciled against its cached-pricing estimate —
   * the server's rate/payable always win, and any difference is surfaced
   * as a notice, never silently overwritten.
   */
  const syncOfflineQueue = useCallback(async (): Promise<SyncResult> => {
    if (IS_STATIC_DEMO_MODE) {
      return {
        synced: 0, conflicts: 0, failed: 0, remaining: getQueue().length, ackedOps: [],
        error: 'Sync needs the live server — the static browser demo has none.',
      };
    }
    if (isSyncingRef.current) {
      return {
        synced: 0, conflicts: 0, failed: 0, remaining: getQueue().length, ackedOps: [],
        error: 'A sync is already running.',
      };
    }
    if (!authenticatedRef.current) {
      // No session: the queue sync is an authenticated call — do not fire
      // it. The queue stays durable on the device until the next sign-in.
      return {
        synced: 0, conflicts: 0, failed: 0, remaining: getQueue().length, ackedOps: [],
        error: 'Sign in to sync the offline queue.',
      };
    }
    isSyncingRef.current = true;
    setIsSyncing(true);
    try {
      // Estimates for the ops about to be acked, keyed by operationId, so
      // the server's saved values can be compared with what was shown
      // offline. Captured BEFORE syncNow — acked ops leave the queue.
      const estimates = new Map(
        getQueue()
          .map((op) => {
            const pending = pendingCollectionFromOp(op);
            return pending ? [op.operationId, pending] as const : null;
          })
          .filter((entry): entry is readonly [string, MilkCollectionRecord] => entry !== null),
      );
      const result = await syncNow({ syncQueue: async (ops) => api.sync.queue(ops) });
      setOfflineQueueState(getQueue());
      setLastSyncedAt(getLastSyncedAt());
      if (result.synced > 0) {
        await refreshData();
        // Reconcile: fetch the just-saved server rows and compare.
        try {
          const fresh = await api.collections.getAll();
          const rows = Array.isArray(fresh?.data) ? fresh.data : [];
          const notices: { id: string; message: string; at: string }[] = [];
          for (const ack of result.ackedOps) {
            const estimate = estimates.get(ack.operationId);
            const serverRow = rows.find((row: any) => row.id === ack.serverRecordId);
            if (!estimate || !serverRow) continue;
            const diff = reconcileEstimate(estimate, serverRow);
            if (diff) {
              notices.push({
                id: `reconcile-${ack.operationId}`,
                message: `Re-priced on sync — ${estimate.farmerName} (${estimate.farmerId}), ${estimate.quantityLitres} L on ${estimate.date}: ${diff.detail}. The server value applies; the offline estimate was priced from cached settings.`,
                at: new Date().toISOString(),
              });
            }
          }
          if (notices.length > 0) setReconcileNotices((prev) => [...notices, ...prev]);
        } catch {
          // Reconciliation is informational; the sync itself succeeded.
        }
        showToast(
          `${result.synced} queued ${result.synced === 1 ? 'entry' : 'entries'} confirmed by the server.`
          + (result.conflicts > 0 || result.failed > 0
            ? ` ${result.conflicts} conflict(s), ${result.failed} failed — see the offline panel.`
            : ''),
          result.conflicts > 0 || result.failed > 0 ? 'warning' : 'success',
          'Offline queue synced',
        );
      } else if (result.conflicts > 0 || result.failed > 0) {
        showToast(
          `${result.conflicts} conflict(s) and ${result.failed} failed — the server value wins on conflicts; see the offline panel to resolve them.`,
          'warning',
          'Sync needs attention',
        );
      } else if (result.error) {
        showToast(result.error, 'error', 'Sync did not run');
      }
      return result;
    } finally {
      isSyncingRef.current = false;
      setIsSyncing(false);
    }
  }, [refreshData]);

  const dismissReconcileNotice = useCallback((id: string) => {
    setReconcileNotices((prev) => prev.filter((notice) => notice.id !== id));
  }, []);

  const discardQueuedOperation = useCallback((operationId: string) => {
    removeOperation(operationId);
    setOfflineQueueState(getQueue());
    showToast('Queued entry discarded. The server value (if any) is kept.', 'info', 'Discarded');
  }, []);

  // Persist the offline snapshot after every successful live sync, so the
  // next offline session starts from fresh reference data. Server lists
  // only — pending rows live in the queue, not in this snapshot.
  useEffect(() => {
    if (IS_STATIC_DEMO_MODE || !online || !hasSyncedOnceRef.current) return;
    if (farmersList.length === 0 && collectionsList.length === 0) return;
    void offlineCache
      .saveSnapshot({
        farmers: farmersList.map((f) => ({
          id: f.id,
          name: f.name,
          village: f.village,
          contactNumber: f.contactNumber,
          cattleCount: f.cattleCount,
        })),
        pricing: cachedPricing,
        collections: collectionsList,
      })
      .then((meta) => setCacheMeta(meta))
      .catch(() => {
        // The cache is best-effort; a failed write must not break the app.
      });
  }, [farmersList, collectionsList, cachedPricing, online]);

  // On mount, load the cache metadata (and any cached pricing) so the
  // status bar can show cache age even before the first sync.
  useEffect(() => {
    if (IS_STATIC_DEMO_MODE) return;
    void offlineCache
      .getMeta()
      .then((meta) => setCacheMeta(meta))
      .catch(() => undefined);
    void offlineCache
      .getPricing()
      .then((pricing) => {
        if (pricing) setCachedPricing(pricing);
      })
      .catch(() => undefined);
  }, []);

  // Real connectivity: browser events + a /healthz probe. When the
  // connection comes back, a non-empty queue syncs itself.
  useEffect(() => {
    if (IS_STATIC_DEMO_MODE) return;
    let cancelled = false;
    const probe = async () => {
      const reachable = await probeServerReachable();
      if (!cancelled) setOnline(reachable);
      return reachable;
    };
    void probe();
    const onOnline = () => {
      void probe().then((reachable) => {
        if (!cancelled && reachable && getQueue().length > 0) void syncOfflineQueue();
      });
    };
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      cancelled = true;
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [syncOfflineQueue]);

  // Live Backend Synchronization + SSE telemetry — only while a server
  // session exists. A signed-out load must NOT fire authenticated calls:
  // the context starts from the cached snapshot (no network at all) and
  // waits for `dairyos:authenticated`, which App dispatches once its
  // /auth/me session check succeeds (reload with a valid cookie) and the
  // login / role-switch handlers dispatch on sign-in. `dairyos:signed-out`
  // (App's logout) closes the live stream and stops syncing, so a logout
  // does not leave the SSE connection retrying against a 401 either.
  // The listener is attached synchronously in this effect, before App's
  // async /auth/me check can resolve, so the event cannot be missed.
  useEffect(() => {
    if (IS_STATIC_DEMO_MODE) return;
    let eventSource: EventSource | null = null;

    // 2. Live SSE Real-Time Telemetry & Hardware Event Stream
    const openLiveStream = (): EventSource | null => {
      try {
        const source = new EventSource('/api/v1/iot/stream');

        source.addEventListener('NEW_COLLECTION', (e: MessageEvent) => {
          try {
            const parsed = JSON.parse(e.data);
            const col = parsed.payload;
            if (col && col.collectionCode) {
              setCollectionsList((prev) => {
                if (prev.some((c) => c.collectionCode === col.collectionCode)) return prev;
                return [
                  {
                    id: col.id || `COL-${Date.now()}`,
                    collectionCode: col.collectionCode,
                    farmerId: col.farmerId,
                    farmerName: col.farmerName,
                    date: col.date,
                    time: col.time,
                    shift: col.shift as 'Morning' | 'Evening',
                    centre: col.centre,
                    quantityLitres: col.quantityLitres,
                    fat: col.fat,
                    snf: col.snf,
                    temperatureC: col.temperatureC,
                    quality: col.quality as 'PASS' | 'WARNING' | 'FAIL',
                    ratePerLitre: col.ratePerLitre,
                    payableAmount: col.payableAmount,
                    testedBy: col.testedBy,
                  },
                  ...prev,
                ];
              });
            }
          } catch {}
        });

        source.addEventListener('TANK_TELEMETRY', (e: MessageEvent) => {
          try {
            const parsed = JSON.parse(e.data);
            const tank = parsed.payload;
            if (tank && (tank.tankCode || tank.id)) {
              const code = tank.tankCode || tank.id;
              setTanksList((prev) =>
                prev.map((t) => (t.id === code ? { ...t, ...tank } : t))
              );
            }
          } catch {}
        });
        return source;
      } catch {
        return null;
      }
    };

    const onAuthenticated = () => {
      authenticatedRef.current = true;
      void syncBackend();
      if (!eventSource) eventSource = openLiveStream();
    };
    const onSignedOut = () => {
      authenticatedRef.current = false;
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
    };

    window.addEventListener('dairyos:authenticated', onAuthenticated);
    window.addEventListener('dairyos:signed-out', onSignedOut);
    // No session is known yet at mount: start from the cached snapshot.
    // No network call happens here — syncBackend (guarded above) runs
    // only once the session event arrives.
    void loadCachedSnapshotIntoState();

    return () => {
      window.removeEventListener('dairyos:authenticated', onAuthenticated);
      window.removeEventListener('dairyos:signed-out', onSignedOut);
      if (eventSource) {
        eventSource.close();
      }
    };
  }, [syncBackend, loadCachedSnapshotIntoState]);

  // Cross-page refresh: when another part of the app saves server state
  // outside this context (e.g. the farmer-registration approval UI), it
  // broadcasts `dairyos:data-changed`; refetch so every page reading
  // context lists sees the new server state. Events this context broadcast
  // itself (source 'context') are skipped — those mutations already updated
  // state from the server response.
  useEffect(() => {
    if (IS_STATIC_DEMO_MODE) return;
    const onDataChanged = (event: Event) => {
      const detail = (event as CustomEvent<{ source?: string }>).detail;
      if (detail?.source === 'context') return;
      void syncBackend();
    };
    window.addEventListener('dairyos:data-changed', onDataChanged);
    return () => window.removeEventListener('dairyos:data-changed', onDataChanged);
  }, [syncBackend]);

  // 1. DYNAMIC MILK POOL RECONCILIATION
  const reconciliation = useMemo(() => {
    return calculateMilkReconciliation(1480, cattleList, collectionsList, batchesList, qualityTestsList);
  }, [cattleList, collectionsList, batchesList, qualityTestsList]);

  // 2. DYNAMIC HERD ECONOMICS
  const herdEconomics = useMemo(() => {
    return deriveHerdEconomics(cattleList);
  }, [cattleList]);

  // 3. DYNAMIC FARMER PROCUREMENT SUMMARY
  const procurementSummary = useMemo(() => {
    return deriveFarmerProcurement(farmersList, collectionsList, settings);
  }, [farmersList, collectionsList, settings]);

  // 4. DYNAMIC MASTER PROFITABILITY ENGINE
  const profitability = useMemo(() => {
    return calculateProfitability(
      salesOrdersList,
      collectionsList,
      cattleList,
      batchesList,
      packagingList,
      routesList,
      reconciliation,
      settings,
      currentDateFilter
    );
  }, [salesOrdersList, collectionsList, cattleList, batchesList, packagingList, routesList, reconciliation, settings, currentDateFilter]);

  // 5. DYNAMIC RULE-BASED ALERTS
  const alerts = useMemo(() => {
    const rawAlerts = evaluateOperationalAlerts(
      feedsList,
      packagingList,
      collectionsList,
      routesList,
      inventoryList,
      batchesList,
      qualityTestsList
    );
    return rawAlerts.filter((a) => !dismissedAlertIds.includes(a.id));
  }, [feedsList, packagingList, collectionsList, routesList, inventoryList, batchesList, qualityTestsList, dismissedAlertIds]);

  // 6. DYNAMIC AI INSIGHTS
  const insights = useMemo(() => {
    return evaluateAIInsights(reconciliation, feedsList, herdEconomics);
  }, [reconciliation, feedsList, herdEconomics]);

  // Helper to append audit entry
  const logAudit = (entry: Omit<AuditLogEntry, 'id' | 'timestamp' | 'userName' | 'userRole'>) => {
    const newEntry: AuditLogEntry = {
      ...entry,
      id: `AUD-${Date.now().toString().slice(-4)}`,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      userName: `${currentRole} User`,
      userRole: currentRole,
    };
    setAuditLogs((prev) => [newEntry, ...prev]);
  };

  // ----------------------------------------------------
  // CROSS-SYSTEM MUTATIONS (Milk + Money Flow)
  // ----------------------------------------------------

  /**
   * 1. Record Milk Collection:
   * Farmer -> Collection -> Quality -> Milk Pool -> Farmer Payable in Finance
   */
  const recordMilkCollection = async (record: NewMilkCollection): Promise<MilkCollectionRecord> => {
    if (IS_STATIC_DEMO_MODE) {
      const farmer = farmersList.find((item) => item.id === record.farmerId);
      if (!farmer) throw new Error('Choose a farmer from the sample registry.');
      if (!Number.isFinite(record.quantityLitres) || record.quantityLitres <= 0 || record.quantityLitres > 10000) throw new Error('Enter a milk quantity above zero and no more than 10,000 litres.');
      if (!Number.isFinite(record.fat) || record.fat < 0 || record.fat > 15) throw new Error('Enter a valid FAT reading between 0 and 15.');
      if (!Number.isFinite(record.snf) || record.snf < 0 || record.snf > 15) throw new Error('Enter a valid SNF reading between 0 and 15.');
      if (!Number.isFinite(record.temperatureC) || record.temperatureC < -5 || record.temperatureC > 60) throw new Error('Enter a valid temperature between -5°C and 60°C.');
      if (!['Morning', 'Evening'].includes(record.shift)) throw new Error('Choose a valid collection shift.');

      const fail = record.fat < 3.2 || record.snf < 7.8 || record.temperatureC > 24;
      const warning = !fail && (record.temperatureC > 20 || record.fat < 3.8);
      const ratePerLitre = fail ? 0 : Math.max(0, +(settings.baseMilkRate
        + (record.fat - 4) * settings.fatMultiplier
        + (record.snf - 8.5) * settings.snfMultiplier).toFixed(2));
      const collectionCode = `DEMO-COL-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
      const saved: MilkCollectionRecord = {
        ...record,
        id: collectionCode,
        collectionCode,
        farmerName: farmer.name,
        quality: fail ? 'FAIL' : warning ? 'WARNING' : 'PASS',
        ratePerLitre,
        payableAmount: Math.round(record.quantityLitres * ratePerLitre),
      };
      setCollectionsList((prev) => [saved, ...prev]);
      setFarmersList((prev) => prev.map((item) => item.id !== farmer.id ? item : {
        ...item,
        todayMilkL: +(item.todayMilkL + saved.quantityLitres).toFixed(1),
        [saved.shift === 'Morning' ? 'morningMilkL' : 'eveningMilkL']:
          +((saved.shift === 'Morning' ? item.morningMilkL : item.eveningMilkL) + saved.quantityLitres).toFixed(1),
        todayPayable: item.todayPayable + saved.payableAmount,
        avgFat: saved.fat,
        avgSNF: saved.snf,
        ratePerL: saved.ratePerLitre,
        supplyHistory: [{ date: saved.date, litres: saved.quantityLitres, fat: saved.fat, snf: saved.snf }, ...item.supplyHistory],
      }));
      if (saved.payableAmount > 0) {
        setPaymentsList((prev) => [{
          id: `DEMO-PAY-${collectionCode}`,
          transactionRef: `DEMO-PAYABLE-${collectionCode}`,
          recipientName: `${farmer.name} (${farmer.id})`,
          partyType: 'Farmer',
          milkLitres: saved.quantityLitres,
          amount: saved.payableAmount,
          paymentDate: `${saved.date} ${saved.time}`,
          paymentMethod: 'Cash',
          status: 'Pending',
          notes: 'Sample payable only. No bank transfer occurred.',
        }, ...prev]);
      }
      if (saved.quality !== 'FAIL') {
        setTanksList((prev) => prev.map((tank) => tank.id === 'TANK-B'
          ? { ...tank, currentVolumeLitres: Math.min(tank.capacityLitres, tank.currentVolumeLitres + Math.round(saved.quantityLitres)) }
          : tank));
      }
      showToast(`Sample record saved in this browser: ${saved.quality}, ₹${saved.payableAmount.toLocaleString()} payable.`, 'success', 'Demo collection saved locally');
      logAudit({
        module: 'Milk Collection', action: 'DEMO_COLLECTION_RECORDED', recordId: saved.collectionCode,
        description: `Sample intake ${saved.quantityLitres} L from ${saved.farmerName}; quality ${saved.quality}.`,
        financialImpact: `Sample payable ₹${saved.payableAmount.toLocaleString()}; no payment made.`,
        milkImpactLitres: saved.quantityLitres, severity: saved.quality === 'FAIL' ? 'warning' : 'info',
      });
      return saved;
    }

    // The server owns quality classification, pricing, payable rounding and the
    // atomic collection/payment/tank/audit mutation. Do not update UI state until
    // it confirms the transaction.
    // D4: try the server first. A server refusal (validation, unknown
    // farmer) is final and surfaces as an error; only a network failure
    // means "offline", and then the entry is queued durably instead of lost.
    const requestId = record.requestId || newRequestId();
    try {
    const response = await api.collections.create({
      requestId,
      farmerId: record.farmerId,
      date: record.date,
      shift: record.shift,
      centre: record.centre,
      quantityLitres: record.quantityLitres,
      fat: record.fat,
      snf: record.snf,
      temperatureC: record.temperatureC,
      testedBy: record.testedBy,
    });

    if (!response.success || !response.data) {
      throw new Error('The server did not confirm the milk collection. Please retry.');
    }

    const saved = response.data as MilkCollectionRecord;
    setCollectionsList((prev) => [saved, ...prev.filter((item) => item.id !== saved.id)]);

    setFarmersList((prev) => prev.map((farmer) => {
      if (farmer.id !== saved.farmerId) return farmer;
      const shiftField = saved.shift === 'Morning' ? 'morningMilkL' : 'eveningMilkL';
      return {
        ...farmer,
        todayMilkL: +(farmer.todayMilkL + saved.quantityLitres).toFixed(1),
        [shiftField]: +(farmer[shiftField] + saved.quantityLitres).toFixed(1),
        todayPayable: farmer.todayPayable + saved.payableAmount,
        avgFat: saved.fat,
        avgSNF: saved.snf,
        ratePerL: saved.ratePerLitre,
        supplyHistory: [
          { date: saved.date, litres: saved.quantityLitres, fat: saved.fat, snf: saved.snf },
          ...farmer.supplyHistory,
        ],
      };
    }));

    if (saved.payableAmount > 0) {
      const pendingPayment: PaymentTransaction = {
        id: `PAY-${saved.id}`,
        transactionRef: `PENDING-${saved.collectionCode}`,
        recipientName: `${saved.farmerName} (${saved.farmerId})`,
        partyType: 'Farmer',
        milkLitres: saved.quantityLitres,
        amount: saved.payableAmount,
        paymentDate: `${saved.date} ${saved.time}`,
        paymentMethod: 'Direct Bank IMPS',
        status: 'Pending',
        notes: `${saved.shift} shift milk payable; no bank transfer has been made.`,
      };
      setPaymentsList((prev) => [pendingPayment, ...prev.filter((p) => p.id !== pendingPayment.id)]);
    }

    showToast(
      `Saved ${saved.quantityLitres} L for ${saved.farmerName}. Quality: ${saved.quality}; payable: ₹${saved.payableAmount.toLocaleString()}.`,
      'success',
      'Collection saved by server'
    );
    logAudit({
      module: 'Milk Collection',
      action: 'COLLECTION_RECORDED',
      recordId: saved.collectionCode,
      description: `Inward milk: ${saved.quantityLitres} L from ${saved.farmerName} (${saved.farmerId}) [${saved.quality}]`,
      financialImpact: `+₹${saved.payableAmount.toLocaleString()} payable generated`,
      milkImpactLitres: saved.quantityLitres,
      severity: saved.quality === 'FAIL' ? 'warning' : 'info',
    });
    return saved;
    } catch (error) {
      // A server refusal is final — surface it, do not queue a rejected entry.
      if (!isNetworkError(error)) throw error;
    }

    // ---- D4 offline path: the server could not be reached. --------------
    // Validate like the server would, price from the cached settings, and
    // queue durably. Nothing here is "saved" — the server has not seen
    // this collection, and the UI says so.
    if (record.farmerId.startsWith('PENDING-')) {
      throw new Error('This farmer was added offline and has not synced yet. Connect once to confirm the farmer, then record collections for them offline.');
    }
    const farmer = visibleFarmersList.find((item) => item.id === record.farmerId);
    if (!farmer) throw new Error('Choose a farmer from the cached list — the server could not be reached to look one up.');
    if (!Number.isFinite(record.quantityLitres) || record.quantityLitres <= 0 || record.quantityLitres > 10000) throw new Error('Enter a milk quantity above zero and no more than 10,000 litres.');
    if (!Number.isFinite(record.fat) || record.fat < 0 || record.fat > 15) throw new Error('Enter a valid FAT reading between 0 and 15.');
    if (!Number.isFinite(record.snf) || record.snf < 0 || record.snf > 15) throw new Error('Enter a valid SNF reading between 0 and 15.');
    if (!Number.isFinite(record.temperatureC) || record.temperatureC < -5 || record.temperatureC > 60) throw new Error('Enter a valid temperature between -5°C and 60°C.');
    if (!['Morning', 'Evening'].includes(record.shift)) throw new Error('Choose a valid collection shift.');

    const pending = buildPendingCollection(record, farmer.name, cachedPricing);
    const queuedEntry = enqueue({
      entity: 'collection',
      payload: {
        ...record,
        requestId,
        farmerName: farmer.name,
        quality: pending.quality,
        ratePerLitre: pending.ratePerLitre,
        payableAmount: pending.payableAmount,
        pricedFromCachedSettings: true,
        cachedPricingVersion: pending.cachedPricingVersion,
        cachedPricingAt: pending.cachedPricingAt,
        cachedPricingSource: pending.cachedPricingSource,
      } as unknown as Record<string, unknown>,
    });
    setOfflineQueueState(getQueue());
    const pricingNote = cachedPricing
      ? `cached pricing v${cachedPricing.version} (fetched ${new Date(cachedPricing.fetchedAt).toLocaleString()})`
      : 'built-in default pricing (no pricing settings were ever cached)';
    showToast(
      `Offline — ${pending.quantityLitres} L for ${farmer.name} queued on this device, NOT saved on the server yet. Estimate ₹${pending.ratePerLitre.toFixed(2)}/L from ${pricingNote}. Sync when back online.`,
      'warning',
      'Collection queued offline',
    );
    logAudit({
      module: 'Milk Collection',
      action: 'OFFLINE_COLLECTION_QUEUED',
      recordId: pending.collectionCode,
      description: `Offline intake ${pending.quantityLitres} L from ${farmer.name} (${farmer.id}) [${pending.quality}] queued on this device (op ${queuedEntry.operationId.slice(0, 8)}…); estimate from ${pricingNote}.`,
      financialImpact: `Estimated payable ₹${pending.payableAmount.toLocaleString()} — not confirmed`,
      milkImpactLitres: pending.quantityLitres,
      severity: 'info',
    });
    return pending;
  };

  /**
   * 2. Launch Processing Batch:
   * Milk Pool -> Processing -> Finished Goods Inventory -> Packaging Stock Deduction
   */
  const launchProcessingBatch = (batch: ProcessingBatch) => {
    setBatchesList((prev) => [batch, ...prev]);

    // 1. Deduct milk from Silo Tanks
    setTanksList((prev) =>
      prev.map((tank) =>
        tank.id === 'TANK-A'
          ? {
              ...tank,
              currentVolumeLitres: Math.max(
                0,
                tank.currentVolumeLitres - Math.round(batch.inputMilkLitres)
              ),
            }
          : tank
      )
    );

    // 2. Increase Finished Goods Inventory for each output product
    batch.products.forEach((prod) => {
      setInventoryList((prev) =>
        prev.map((inv) => {
          if (inv.sku.includes(prod.sku) || inv.name.toLowerCase().includes(prod.productName.toLowerCase())) {
            const addedQty = Math.round(prod.outputQuantity);
            return {
              ...inv,
              inward: inv.inward + addedQty,
              closingBalance: inv.closingBalance + addedQty,
              totalValue: (inv.closingBalance + addedQty) * inv.unitValue,
            };
          }
          return inv;
        })
      );
    });

    // 3. Deduct packaging film / bottles / tubs dynamically based on product outputs
    setPackagingList((prev) => {
      const consumptionMap: Record<string, number> = {};
      batch.products.forEach((prod) => {
        const pName = prod.productName.toLowerCase();
        const sku = prod.sku.toLowerCase();
        if (pName.includes('500ml') || sku.includes('500') || pName.includes('toned milk')) {
          // 500ml polypouch film: 2 pouches per litre
          consumptionMap['PKG-01'] = (consumptionMap['PKG-01'] || 0) + Math.round(prod.outputQuantity * 2);
        } else if (pName.includes('curd') || pName.includes('dahi') || sku.includes('dahi') || pName.includes('400g')) {
          // 400g cup/tub: 2.5 units per kg/litre
          consumptionMap['PKG-03'] = (consumptionMap['PKG-03'] || 0) + Math.round(prod.outputQuantity * 2.5);
        } else if (pName.includes('ghee') || pName.includes('cream') || sku.includes('cream')) {
          // Glass jar / bulk can: 1.5 units per litre
          consumptionMap['PKG-05'] = (consumptionMap['PKG-05'] || 0) + Math.max(1, Math.round(prod.outputQuantity * 1.5));
        } else if (pName.includes('1l') || sku.includes('1l')) {
          // 1L PET Bottle: 1 unit per litre
          consumptionMap['PKG-02'] = (consumptionMap['PKG-02'] || 0) + Math.round(prod.outputQuantity);
        } else {
          consumptionMap['PKG-01'] = (consumptionMap['PKG-01'] || 0) + Math.round(prod.outputQuantity);
        }
      });

      return prev.map((pkg) => {
        const used = consumptionMap[pkg.id] || 0;
        if (used > 0) {
          const scrap = Math.round(used * 0.015); // 1.5% machine scrap
          return {
            ...pkg,
            consumed: pkg.consumed + used,
            damaged: pkg.damaged + scrap,
            closingStock: Math.max(0, pkg.closingStock - used - scrap),
          };
        }
        return pkg;
      });
    });

    // 4. Log Audit Trail
    logAudit({
      module: 'Processing',
      action: 'BATCH_LAUNCHED',
      recordId: batch.batchId,
      description: `HTST Batch started with ${batch.inputMilkLitres} L raw milk. Converted to ${batch.products.length} products with ${batch.yieldPercentage}% yield.`,
      financialImpact: `₹${batch.processingCostTotal.toLocaleString()} processing cost`,
      milkImpactLitres: -batch.inputMilkLitres,
      severity: 'info',
    });

    // 5. Asynchronously sync to backend database
    if (!IS_STATIC_DEMO_MODE) api.processing.launchBatch({
      batchId: batch.batchId,
      inputMilkLitres: batch.inputMilkLitres,
      inputFatPct: batch.inputFatPct,
      inputSnfPct: batch.inputSnfPct,
      yieldPercentage: batch.yieldPercentage,
      wastageLitres: batch.wastageLitres,
      processingCostTotal: batch.processingCostTotal,
      operator: batch.operator,
      pasteurizerLine: batch.pasteurizerLine,
    }).catch((err) => console.warn('Backend batch sync notice:', err.message));
  };

  /**
   * 3. Record Sales Order:
   * Sales -> Deducts Finished Goods Inventory -> Increases Gross Revenue & Receivables
   */
  const recordSalesOrder = (order: SalesOrder) => {
    const savedOrder = IS_STATIC_DEMO_MODE && order.paymentStatus === 'Paid'
      ? { ...order, paymentStatus: 'Pending' as const }
      : order;
    setSalesOrdersList((prev) => [savedOrder, ...prev]);

    // 1. Deduct finished goods inventory
    setInventoryList((prev) =>
      prev.map((inv) => {
        if (inv.name.toLowerCase().includes(savedOrder.product.toLowerCase())) {
          const newClosing = Math.max(0, inv.closingBalance - savedOrder.quantityUnits);
          return {
            ...inv,
            outward: inv.outward + savedOrder.quantityUnits,
            closingBalance: newClosing,
            totalValue: newClosing * inv.unitValue,
          };
        }
        return inv;
      })
    );

    // 2. If paid immediately, create clearance payment entry
    if (!IS_STATIC_DEMO_MODE && order.paymentStatus === 'Paid') {
      const receiptPayment: PaymentTransaction = {
        id: `PAY-REC-${Date.now().toString().slice(-4)}`,
        transactionRef: `TXN-REC-${Math.floor(10000 + Math.random() * 90000)}`,
        recipientName: order.customerName,
        partyType: 'Distributor',
        amount: order.totalAmount,
        paymentDate: `${order.date} 09:30 AM`,
        paymentMethod: 'Direct Bank IMPS',
        status: 'Completed',
        notes: `Immediate settlement for invoice ${order.orderNumber}`,
      };
      setPaymentsList((prev) => [receiptPayment, ...prev]);
    }

    // 3. Log Audit Trail
    logAudit({
      module: 'Sales',
      action: 'ORDER_INVOICED',
      recordId: order.orderNumber,
      description: `Invoiced ${order.quantityUnits} units of ${order.product} to ${order.customerName} (${order.channel})`,
      financialImpact: `+₹${order.totalAmount.toLocaleString()} revenue`,
      severity: 'info',
    });

    if (IS_STATIC_DEMO_MODE) {
      showToast(`Sample order ${order.orderNumber} saved in this browser. No invoice or dispatch was created.`, 'info', 'Sample order saved locally');
    } else {
      showToast(`Commercial Order ${order.orderNumber} created for ${order.customerName}`, 'success', 'Order Invoiced');
    }

    // 4. Asynchronously sync to backend database
    if (!IS_STATIC_DEMO_MODE) api.sales.createOrder({
      orderNumber: order.orderNumber,
      date: order.date,
      customerName: order.customerName,
      channel: order.channel,
      product: order.product,
      quantityUnits: order.quantityUnits,
      unitRate: order.unitRate,
      totalAmount: order.totalAmount,
      paymentStatus: order.paymentStatus,
      fulfillmentStatus: order.fulfillmentStatus,
    }).catch((err) => console.warn('Sales order sync notice:', err.message));
  };

  /**
   * 4. Record Payment:
   * Settles pending payables or records supplier clearance
   */
  const recordPayment = async (txn: PaymentTransaction): Promise<PaymentTransaction> => {
    if (IS_STATIC_DEMO_MODE) {
      const simulated: PaymentTransaction = {
        ...txn,
        id: `DEMO-PAY-${Date.now()}`,
        transactionRef: `DEMO-PREVIEW-${Date.now()}`,
        status: 'Simulated',
        paymentMethod: 'Cash',
        notes: 'Sample simulation only. No bank transfer, funds movement, or settlement occurred.',
      };
      setPaymentsList((prev) => [simulated, ...prev]);
      showToast(`Demo payment preview for ₹${simulated.amount.toLocaleString()} saved locally; no funds moved.`, 'info', 'Simulation only');
      logAudit({ module: 'Payments', action: 'DEMO_PAYMENT_PREVIEW', recordId: simulated.transactionRef,
        description: `Created a local payment preview for ${simulated.recipientName}; no settlement occurred.`,
        financialImpact: 'No funds moved; no settlement confirmed.', severity: 'info' });
      return simulated;
    }
    const response = await api.payments.create({
      transactionRef: txn.transactionRef,
      recipientName: txn.recipientName,
      partyType: txn.partyType,
      milkLitres: txn.milkLitres,
      amount: txn.amount,
      paymentDate: txn.paymentDate,
      paymentMethod: txn.paymentMethod,
      status: txn.status,
      notes: txn.notes,
    });
    if (!response.success || !response.data) {
      throw new Error('The server did not confirm the payment entry. Please retry.');
    }
    const saved = response.data as PaymentTransaction;
    setPaymentsList((prev) => [saved, ...prev.filter((item) => item.id !== saved.id)]);
    showToast(
      `Payment entry for ₹${saved.amount.toLocaleString()} is ${saved.status.toLowerCase()}; no settlement was confirmed.`,
      'info',
      'Payment entry saved'
    );
    logAudit({
      module: 'Payments',
      action: 'PAYMENT_ENTRY_RECORDED',
      recordId: saved.transactionRef,
      description: `Recorded ${saved.status.toLowerCase()} payment entry for ${saved.recipientName} via ${saved.paymentMethod}`,
      financialImpact: 'No settlement confirmed',
      severity: 'info',
    });
    return saved;
  };

  /**
   * 5. Add Cattle Herd Member:
   */
  const addCattle = (cow: Cattle) => {
    setCattleList((prev) => [cow, ...prev]);
    showToast(`Enrolled ${cow.breed} (${cow.tagNumber}) in ${cow.shedLocation}`, 'success', 'Cattle Enrolled');
    logAudit({
      module: 'Cattle Herd',
      action: 'CATTLE_ENROLLED',
      recordId: cow.id,
      description: `Enrolled ${cow.breed} (${cow.tagNumber}) in ${cow.shedLocation}. Milk yield: ${cow.milkYieldLPerDay} L/d`,
      severity: 'info',
    });

    if (!IS_STATIC_DEMO_MODE) api.cattle.create({
      tagNumber: cow.tagNumber,
      breed: cow.breed,
      ageYears: cow.ageYears,
      lactation: cow.lactation,
      lactationStage: cow.lactationStage,
      milkYieldLPerDay: cow.milkYieldLPerDay,
      feedCostPerDay: cow.feedCostPerDay,
      health: cow.health,
      status: cow.status,
      shedLocation: cow.shedLocation,
      dailyFeedKg: cow.dailyFeedKg,
    }).catch((err) => console.warn('Backend cattle sync notice:', err.message));
  };

  /**
   * 5b. Record Daily Cattle Milking (Morning/Evening Parlour Intake):
   */
  const recordCattleMilking = ({
    cattleId,
    yieldLitres,
    shift = 'Morning',
    fat = 4.4,
    snf = 8.6,
  }: {
    cattleId: string;
    yieldLitres: number;
    shift?: 'Morning' | 'Evening';
    fat?: number;
    snf?: number;
  }) => {
    const cow = cattleList.find((c) => c.id === cattleId || c.tagNumber === cattleId);
    if (!cow) {
      showToast(`Cattle identifier ${cattleId} not found in active herd`, 'error');
      return;
    }

    const validLitres = Math.max(0, Number(yieldLitres) || 0);

    setCattleList((prev) =>
      prev.map((c) => {
        if (c.id === cow.id) {
          const oldHistory = Array.isArray(c.historicalYields) && c.historicalYields.length > 0
            ? c.historicalYields
            : [12, 13, 14];
          const newHistory = [...oldHistory.slice(-6), validLitres];
          return {
            ...c,
            milkYieldLPerDay: validLitres,
            status: validLitres > 0 ? 'Milking' : c.status,
            historicalYields: newHistory,
          };
        }
        return c;
      })
    );

    showToast(
      `Recorded ${validLitres} L (${shift}) for ${cow.id} (${cow.tagNumber})`,
      'success',
      'Milking Yield Recorded'
    );

    logAudit({
      module: 'Cattle Herd',
      action: 'MILKING_LOGGED',
      recordId: cow.id,
      description: `Daily parlour milking logged: ${validLitres} L (${shift} shift, ${fat}% Fat, ${snf}% SNF) for ${cow.id} (${cow.breed})`,
      milkImpactLitres: validLitres,
      severity: 'info',
    });
  };

  /**
   * 6. Add Farmer Producer:
   */
  const addFarmer = async (farmer: Omit<Farmer, 'id'>): Promise<Farmer> => {
    if (IS_STATIC_DEMO_MODE) {
      const name = farmer.name.trim();
      const village = farmer.village.trim();
      if (!name || !village) throw new Error('Enter the farmer name and village.');
      const duplicate = farmersList.some((item) => item.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase()
        && item.village.trim().toLocaleLowerCase() === village.toLocaleLowerCase());
      if (duplicate) throw new Error('A sample farmer with this name and village already exists.');
      const persistedFarmer: Farmer = {
        ...farmer,
        id: `DEMO-FARM-LOCAL-${Date.now()}`,
        name,
        village,
        contactNumber: 'Not provided in sample data',
        bankAccount: 'No account details in demo',
        todayMilkL: 0, morningMilkL: 0, eveningMilkL: 0, avgFat: 0, avgSNF: 0,
        ratePerL: 0, todayPayable: 0, supplyHistory: [], paymentHistory: [],
      };
      setFarmersList((prev) => [persistedFarmer, ...prev]);
      showToast(`${name} was added to this browser’s sample registry.`, 'success', 'Demo farmer saved locally');
      logAudit({ module: 'Farmers', action: 'DEMO_FARMER_ADDED', recordId: persistedFarmer.id,
        description: `Added synthetic sample farmer ${name} in ${village}.`, severity: 'info' });
      return persistedFarmer;
    }
    // D4: try the server first; only a network failure queues the farmer
    // offline (a server refusal is final and surfaces as an error).
    let response;
    try {
      response = await api.farmers.create({
        name: farmer.name,
        village: farmer.village,
        contactNumber: farmer.contactNumber,
        cattleCount: farmer.cattleCount,
        bankAccount: farmer.bankAccount,
        status: farmer.status,
      });
    } catch (error) {
      if (!isNetworkError(error)) throw error;
      const name = farmer.name.trim();
      const village = farmer.village.trim();
      if (!name || !village) throw new Error('Enter the farmer name and village.');
      const duplicate = visibleFarmersList.some((item) => item.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase()
        && item.village.trim().toLocaleLowerCase() === village.toLocaleLowerCase());
      if (duplicate) throw new Error('A farmer with this name and village already exists (including queued offline entries).');
      const queuedEntry = enqueue({
        entity: 'farmer',
        payload: {
          name, village,
          contactNumber: farmer.contactNumber,
          cattleCount: farmer.cattleCount,
          bankAccount: farmer.bankAccount,
        } as unknown as Record<string, unknown>,
      });
      setOfflineQueueState(getQueue());
      const pendingFarmer: Farmer = {
        ...farmer,
        id: `PENDING-FARMER-${queuedEntry.operationId.slice(0, 8)}`,
        name, village,
        todayMilkL: 0, morningMilkL: 0, eveningMilkL: 0, avgFat: 0, avgSNF: 0,
        ratePerL: 0, todayPayable: 0, supplyHistory: [], paymentHistory: [],
        syncStatus: 'Queued',
      };
      showToast(
        `Offline — ${name} (${village}) queued on this device, NOT registered on the server yet. No farmer code until it syncs; collections cannot be recorded for this farmer until then.`,
        'warning',
        'Farmer queued offline',
      );
      logAudit({ module: 'Farmers', action: 'OFFLINE_FARMER_QUEUED', recordId: pendingFarmer.id,
        description: `Offline farmer sign-up ${name} in ${village} queued on this device (op ${queuedEntry.operationId.slice(0, 8)}…).`, severity: 'info' });
      return pendingFarmer;
    }
    if (!response.success || !response.data) {
      throw new Error('The server did not confirm farmer registration. Please retry.');
    }
    const saved = response.data;
    const persistedFarmer: Farmer = {
      ...farmer,
      id: saved.farmerCode,
      name: saved.name,
      village: saved.village,
      contactNumber: saved.contactNumber,
      cattleCount: saved.cattleCount,
      bankAccount: saved.bankAccount || '',
      status: saved.status,
      todayMilkL: 0,
      morningMilkL: 0,
      eveningMilkL: 0,
      avgFat: 0,
      avgSNF: 0,
      ratePerL: 0,
      todayPayable: 0,
      supplyHistory: [],
      paymentHistory: [],
    };
    setFarmersList((prev) => [persistedFarmer, ...prev.filter((item) => item.id !== persistedFarmer.id)]);
    showToast(`Registered producer ${persistedFarmer.name} (${persistedFarmer.village}).`, 'success', 'Farmer saved by server');
    logAudit({
      module: 'Farmers',
      action: 'FARMER_ENROLLED',
      recordId: persistedFarmer.id,
      description: `Registered producer ${persistedFarmer.name} (${persistedFarmer.village}) with ${persistedFarmer.cattleCount} animals`,
      severity: 'info',
    });
    return persistedFarmer;
  };

  /**
   * 7. Record Feed Purchase — API-first in server mode: the server owns
   * closingStockKg (opening + purchased - consumed). Local state updates
   * ONLY from the confirmed row; on failure the old balance stays and the
   * server message is shown. Resolves false on failure (never throws to
   * un-awaited callers); in the static demo the local branch runs instead.
   */
  const recordFeedPurchase = async (item: { feedId: string; quantityKg: number; costPerKg: number }): Promise<boolean> => {
    if (IS_STATIC_DEMO_MODE) {
      setFeedsList((prev) =>
        prev.map((f) => {
          if (f.id === item.feedId) {
            const newClosing = f.closingStockKg + item.quantityKg;
            return {
              ...f,
              purchasedKg: f.purchasedKg + item.quantityKg,
              closingStockKg: newClosing,
              stockValue: newClosing * f.unitCostPerKg,
              daysRemaining: +(newClosing / (f.consumedKg || 1000)).toFixed(1),
            };
          }
          return f;
        })
      );
      logAudit({
        module: 'Feed',
        action: 'FEED_PURCHASED',
        recordId: item.feedId,
        description: `Received ${item.quantityKg} kg feed inward @ ₹${item.costPerKg}/kg`,
        financialImpact: `₹${(item.quantityKg * item.costPerKg).toLocaleString()} spend committed`,
        severity: 'info',
      });
      invalidateData(['feed']);
      return true;
    }
    try {
      const response = await api.feed.purchase(item.feedId, { quantityKg: item.quantityKg, costPerKg: item.costPerKg });
      const row = (response as { success?: boolean; data?: any })?.data;
      if (!response?.success || !row) throw new Error('The server did not confirm the feed purchase. Please retry.');
      const saved = mapFeedRow(row);
      setFeedsList((prev) => {
        const idx = prev.findIndex((f) => f.id === saved.id || (row.feedCode && f.id === row.feedCode));
        if (idx < 0) return [saved, ...prev];
        const next = [...prev];
        // Keep the list item's existing id; the server row id is a UUID
        // while existing callers address the item by its feed code.
        next[idx] = { ...saved, id: prev[idx].id };
        return next;
      });
      showToast(`Feed purchase of ${item.quantityKg} kg saved on the server; closing stock ${saved.closingStockKg} kg.`, 'success', 'Feed purchase saved');
      logAudit({
        module: 'Feed',
        action: 'FEED_PURCHASED',
        recordId: row.feedCode || item.feedId,
        description: `Received ${item.quantityKg} kg feed inward @ ₹${item.costPerKg}/kg`,
        financialImpact: `₹${(item.quantityKg * item.costPerKg).toLocaleString()} spend committed`,
        severity: 'info',
      });
      invalidateData(['feed']);
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Feed purchase was not saved.', 'error', 'Feed purchase failed');
      return false;
    }
  };

  /**
   * 8. Record Feed Consumption — API-first in server mode (409 when the
   * consumption would take closing stock negative). See recordFeedPurchase.
   */
  const recordFeedConsumption = async (item: { feedId: string; quantityKg: number }): Promise<boolean> => {
    if (IS_STATIC_DEMO_MODE) {
      setFeedsList((prev) =>
        prev.map((f) => {
          if (f.id === item.feedId) {
            const newClosing = Math.max(0, f.closingStockKg - item.quantityKg);
            return {
              ...f,
              consumedKg: f.consumedKg + item.quantityKg,
              closingStockKg: newClosing,
              stockValue: newClosing * f.unitCostPerKg,
              daysRemaining: +(newClosing / (item.quantityKg || 1000)).toFixed(1),
            };
          }
          return f;
        })
      );
      invalidateData(['feed']);
      return true;
    }
    try {
      const response = await api.feed.consume(item.feedId, { quantityKg: item.quantityKg });
      const row = (response as { success?: boolean; data?: any })?.data;
      if (!response?.success || !row) throw new Error('The server did not confirm the feed consumption. Please retry.');
      const saved = mapFeedRow(row);
      setFeedsList((prev) => {
        const idx = prev.findIndex((f) => f.id === saved.id || (row.feedCode && f.id === row.feedCode));
        if (idx < 0) return [saved, ...prev];
        const next = [...prev];
        next[idx] = { ...saved, id: prev[idx].id };
        return next;
      });
      showToast(`Feed consumption of ${item.quantityKg} kg saved on the server; closing stock ${saved.closingStockKg} kg.`, 'success', 'Feed consumption saved');
      logAudit({
        module: 'Feed',
        action: 'FEED_CONSUMED',
        recordId: row.feedCode || item.feedId,
        description: `Consumed ${item.quantityKg} kg feed; closing stock ${saved.closingStockKg} kg.`,
        severity: 'info',
      });
      invalidateData(['feed']);
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Feed consumption was not saved.', 'error', 'Feed consumption failed');
      return false;
    }
  };

  /**
   * 9. Restock Packaging Material — API-first in server mode: the server
   * recomputes closingStock and derives status. See recordFeedPurchase.
   */
  const restockPackaging = async (id: string, qty: number): Promise<boolean> => {
    if (IS_STATIC_DEMO_MODE) {
      setPackagingList((prev) =>
        prev.map((p) => {
          if (p.id === id) {
            const newClosing = p.closingStock + qty;
            return {
              ...p,
              purchased: p.purchased + qty,
              closingStock: newClosing,
              status: 'Sufficient',
              daysRemaining: +(newClosing / (p.consumed || 5000)).toFixed(1),
            };
          }
          return p;
        })
      );
      logAudit({
        module: 'Packaging',
        action: 'PACKAGING_RESTOCKED',
        recordId: id,
        description: `Restocked ${qty.toLocaleString()} units. Safety stock replenished.`,
        severity: 'info',
      });
      invalidateData(['packaging']);
      return true;
    }
    try {
      const response = await api.packaging.restock(id, { quantity: qty });
      const row = (response as { success?: boolean; data?: any })?.data;
      if (!response?.success || !row) throw new Error('The server did not confirm the packaging restock. Please retry.');
      const saved = mapPackagingRow(row);
      setPackagingList((prev) => {
        const idx = prev.findIndex((p) => p.id === saved.id || (row.itemCode && p.id === row.itemCode));
        if (idx < 0) return [saved, ...prev];
        const next = [...prev];
        next[idx] = { ...saved, id: prev[idx].id };
        return next;
      });
      showToast(`Restocked ${qty.toLocaleString()} units of ${saved.name} on the server; closing stock ${saved.closingStock}.`, 'success', 'Packaging restocked');
      logAudit({
        module: 'Packaging',
        action: 'PACKAGING_RESTOCKED',
        recordId: row.itemCode || id,
        description: `Restocked ${qty.toLocaleString()} units. Safety stock replenished.`,
        severity: 'info',
      });
      invalidateData(['packaging']);
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Packaging restock was not saved.', 'error', 'Packaging restock failed');
      return false;
    }
  };

  /**
   * 10. Physical Inventory Adjustment — API-first in server mode: the
   * server runs the adjustment through the InventoryMovement ledger and
   * recomputes closingBalance/totalValue (409 on insufficient stock).
   * A positive delta is an In movement, a negative delta an Out movement.
   * See recordFeedPurchase.
   */
  const adjustInventory = async (id: string, delta: number): Promise<boolean> => {
    if (IS_STATIC_DEMO_MODE) {
      setInventoryList((prev) =>
        prev.map((inv) => {
          if (inv.id === id) {
            const newClosing = Math.max(0, inv.closingBalance + delta);
            return {
              ...inv,
              closingBalance: newClosing,
              totalValue: newClosing * inv.unitValue,
            };
          }
          return inv;
        })
      );
      logAudit({
        module: 'Inventory',
        action: 'STOCK_ADJUSTMENT',
        recordId: id,
        description: `Adjusted inventory level by ${delta > 0 ? `+${delta}` : delta} units`,
        severity: 'warning',
      });
      invalidateData(['inventory']);
      return true;
    }
    if (!Number.isFinite(delta) || delta === 0 || !Number.isInteger(delta)) {
      showToast('Enter a non-zero whole-number adjustment quantity.', 'error', 'Inventory adjustment failed');
      return false;
    }
    try {
      const response = await api.inventory.adjust(id, {
        type: delta > 0 ? 'In' : 'Out',
        quantity: Math.abs(delta),
        reason: 'Manual stock adjustment',
      });
      const row = (response as { success?: boolean; data?: any })?.data;
      if (!response?.success || !row) throw new Error('The server did not confirm the inventory adjustment. Please retry.');
      const saved = mapInventoryRow(row);
      setInventoryList((prev) => {
        const idx = prev.findIndex((inv) => inv.id === saved.id || (row.sku && inv.id === row.sku) || inv.sku === row.sku);
        if (idx < 0) return [saved, ...prev];
        const next = [...prev];
        next[idx] = { ...saved, id: prev[idx].id };
        return next;
      });
      showToast(`Stock ${delta > 0 ? 'inward' : 'outward'} of ${Math.abs(delta)} units for ${saved.name} saved on the server; closing ${saved.closingBalance}.`, 'success', 'Inventory adjusted');
      logAudit({
        module: 'Inventory',
        action: 'STOCK_ADJUSTMENT',
        recordId: row.sku || id,
        description: `Adjusted inventory level by ${delta > 0 ? `+${delta}` : delta} units`,
        severity: 'warning',
      });
      invalidateData(['inventory']);
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Inventory adjustment was not saved.', 'error', 'Inventory adjustment failed');
      return false;
    }
  };

  /**
   * 11. Add Route — API-first in server mode: the server validates
   * (delivered + returned can never exceed dispatched) and returns the
   * saved row. See recordFeedPurchase.
   */
  const addRoute = async (route: DistributionRoute): Promise<boolean> => {
    if (IS_STATIC_DEMO_MODE) {
      setRoutesList((prev) => [route, ...prev]);
      invalidateData(['distribution']);
      return true;
    }
    try {
      const response = await api.distribution.create({
        routeCode: route.routeCode,
        routeName: route.routeName,
        shift: route.shift,
        vehicleNumber: route.vehicleNumber,
        driverName: route.driverName,
        distributorName: route.distributorName,
        totalDispatchUnits: route.totalDispatchUnits,
        deliveredUnits: route.deliveredUnits,
        returnUnits: route.returnUnits,
        logisticsCost: route.logisticsCost,
        revenueGenerated: route.revenueGenerated,
        departureTime: route.departureTime,
        status: route.status,
        stopsCount: route.stopsCount,
      });
      const row = (response as { success?: boolean; data?: any })?.data;
      if (!response?.success || !row) throw new Error('The server did not confirm the distribution route. Please retry.');
      const saved = mapRouteRow(row);
      setRoutesList((prev) => [saved, ...prev.filter((item) => item.id !== saved.id && item.routeCode !== saved.routeCode)]);
      showToast(`Distribution route ${saved.routeCode} saved on the server.`, 'success', 'Route saved');
      logAudit({
        module: 'Distribution',
        action: 'ROUTE_CREATED',
        recordId: saved.routeCode,
        description: `Distribution route ${saved.routeName} (${saved.routeCode}) created; ${saved.totalDispatchUnits} units dispatched.`,
        severity: 'info',
      });
      invalidateData(['distribution']);
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Distribution route was not saved.', 'error', 'Route save failed');
      return false;
    }
  };

  /**
   * 12. Add Product — API-first in server mode: the server validates
   * prices/stock and returns the saved row. See recordFeedPurchase.
   */
  const addProduct = async (product: ProductMaster): Promise<boolean> => {
    if (IS_STATIC_DEMO_MODE) {
      setProductsList((prev) => [product, ...prev]);
      invalidateData(['products']);
      return true;
    }
    try {
      const response = await api.products.create({
        sku: product.sku,
        name: product.name,
        category: product.category,
        packSize: product.packSize,
        mrp: product.mrp,
        sellingPrice: product.sellingPrice,
        productionCost: product.productionCost,
        currentStockUnits: product.currentStockUnits,
        expiryDays: product.expiryDays,
      });
      const row = (response as { success?: boolean; data?: any })?.data;
      if (!response?.success || !row) throw new Error('The server did not confirm the product. Please retry.');
      const saved = mapProductRow(row);
      setProductsList((prev) => [saved, ...prev.filter((item) => item.id !== saved.id && item.sku !== saved.sku)]);
      showToast(`Product ${saved.sku} saved on the server.`, 'success', 'Product saved');
      logAudit({
        module: 'Products',
        action: 'PRODUCT_CREATED',
        recordId: saved.sku,
        description: `Product ${saved.name} (${saved.sku}) created at ₹${saved.sellingPrice}.`,
        severity: 'info',
      });
      invalidateData(['products']);
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Product was not saved.', 'error', 'Product save failed');
      return false;
    }
  };

  /**
   * 13. Add Quality Test:
   */
  const addQualityTest = (test: QualityTestRecord) => {
    setQualityTestsList((prev) => [test, ...prev]);
    logAudit({
      module: 'Quality Lab',
      action: 'QC_TEST_RECORDED',
      recordId: test.batchNumber,
      description: `Lab test completed: ${test.sourceName}. Fat: ${test.fat}%, SNF: ${test.snf}%, Temp: ${test.temperatureC}°C [${test.result}]`,
      severity: test.result === 'FAIL' ? 'critical' : test.result === 'WARNING' ? 'warning' : 'info',
    });

    if (!IS_STATIC_DEMO_MODE) api.quality.create({
      batchNumber: test.batchNumber,
      sourceType: test.sourceType,
      sourceName: test.sourceName,
      quantityLitres: test.quantityLitres,
      fat: test.fat,
      snf: test.snf,
      clr: test.clr,
      temperatureC: test.temperatureC,
      adulterationTest: test.adulterationTest,
      acidityPct: test.acidityPct,
      mbrtHours: test.mbrtHours,
      result: test.result,
      tester: test.tester,
      testTime: test.testTime,
    }).catch((err) => console.warn('Quality test sync notice:', err.message));
  };

  /**
   * 14. Inter-Tank Milk Transfer:
   */
  const transferMilkBetweenTanks = (sourceId: string, targetId: string, litres: number) => {
    setTanksList((prev) =>
      prev.map((t) => {
        if (t.id === sourceId || t.name === sourceId) {
          return { ...t, currentVolumeLitres: Math.max(0, t.currentVolumeLitres - litres) };
        }
        if (t.id === targetId || t.name === targetId) {
          return { ...t, currentVolumeLitres: Math.min(t.capacityLitres, t.currentVolumeLitres + litres) };
        }
        return t;
      })
    );

    logAudit({
      module: 'Cold Silos',
      action: 'INTER_TANK_TRANSFER',
      recordId: `XFR-${Date.now().toString().slice(-4)}`,
      description: `Transferred ${litres} L raw milk from ${sourceId} to ${targetId}`,
      milkImpactLitres: litres,
      severity: 'info',
    });

    if (!IS_STATIC_DEMO_MODE) api.chilling.transfer(sourceId, litres, targetId).catch((err) =>
      console.warn('Backend transfer sync notice:', err.message)
    );
  };

  const dismissAlert = (id: string) => {
    setDismissedAlertIds((prev) => [...prev, id]);
  };

  /**
   * Update Settings — API-first in server mode. The Settings page owns the
   * PUT /settings call and only calls this after a 2xx; this function then
   * re-reads the saved settings from the server (GET /settings) and updates
   * local state FROM that response, so the context never disagrees with
   * what the server stored. Fields the server does not own (e.g.
   * maxArrivalTemp) are taken from the caller's values. Resolves false
   * (with an error toast) when the server cannot be re-read.
   */
  const updateSettings = async (newSettings: Partial<SystemSettings>): Promise<boolean> => {
    if (IS_STATIC_DEMO_MODE) {
      setSettings((prev) => ({ ...prev, ...newSettings }));
      logAudit({
        module: 'Settings',
        action: 'SETTINGS_UPDATED',
        recordId: 'SYS-CFG',
        description: 'System enterprise configuration updated',
        severity: 'info',
      });
      invalidateData(['settings']);
      return true;
    }
    try {
      const response = await api.settings.getAll();
      const kv = (response as { success?: boolean; data?: unknown })?.data;
      if (!response?.success || !kv || typeof kv !== 'object') {
        throw new Error('The server did not return the saved settings. Please reload the page.');
      }
      const serverMap = kv as Record<string, string>;
      setSettings((prev) => {
        const fromServer = applyServerSettingsMap(serverMap, prev);
        // Overlay only the keys the server does not own; server-mapped
        // keys always come from the response above.
        const localOnly: Partial<SystemSettings> = {};
        (Object.keys(newSettings) as Array<keyof SystemSettings>).forEach((key) => {
          if (!(SERVER_MAPPED_SETTINGS_KEYS as readonly string[]).includes(key)) {
            localOnly[key] = newSettings[key] as never;
          }
        });
        return { ...fromServer, ...localOnly };
      });
      logAudit({
        module: 'Settings',
        action: 'SETTINGS_UPDATED',
        recordId: 'SYS-CFG',
        description: 'System enterprise configuration updated',
        severity: 'info',
      });
      invalidateData(['settings']);
      return true;
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Settings could not be reloaded from the server.', 'error', 'Settings sync failed');
      return false;
    }
  };

  const resetAllData = () => {
    Object.keys(localStorage).forEach((key) => {
      if (key.startsWith(STORAGE_PREFIX)) {
        localStorage.removeItem(key);
      }
    });
    setSettings(DEFAULT_SETTINGS);
    setCattleList(INITIAL_CATTLE);
    setFarmersList(INITIAL_FARMERS);
    setFeedsList(INITIAL_FEEDS);
    setCollectionsList(INITIAL_COLLECTIONS);
    setQualityTestsList(INITIAL_QUALITY_TESTS);
    setTanksList(INITIAL_CHILLING_TANKS);
    setBatchesList(INITIAL_PROCESSING_BATCHES);
    setProductsList(INITIAL_PRODUCTS);
    setPackagingList(INITIAL_PACKAGING);
    setInventoryList(INITIAL_INVENTORY);
    setRoutesList(INITIAL_ROUTES);
    setSalesOrdersList(INITIAL_SALES);
    setPaymentsList(INITIAL_PAYMENTS);
    setAuditLogs(INITIAL_AUDIT_LOGS);
    setDismissedAlertIds([]);
    setDataVersion((v) => v + 1);
  };

  const value = {
    language,
    setLanguage,
    currentRole,
    setCurrentRole,
    currentFacility,
    setCurrentFacility,
    currentDateFilter,
    setCurrentDateFilter,
    currentModule,
    setCurrentModule,
    selectedItemId,
    setSelectedItemId,

    cattleList,
    farmersList: visibleFarmersList,
    feedsList,
    collectionsList: visibleCollectionsList,
    qualityTestsList,
    tanksList,
    batchesList,
    productsList,
    packagingList,
    inventoryList,
    routesList,
    salesOrdersList,
    paymentsList,
    auditLogs,

    reconciliation,
    herdEconomics,
    procurementSummary,
    profitability,
    alerts,
    insights,

    recordMilkCollection,
    launchProcessingBatch,
    recordSalesOrder,
    recordPayment,
    addCattle,
    recordCattleMilking,
    addFarmer,
    recordFeedPurchase,
    recordFeedConsumption,
    restockPackaging,
    adjustInventory,
    addRoute,
    addProduct,
    addQualityTest,
    transferMilkBetweenTanks,
    dismissAlert,

    dataVersion,
    invalidateData,
    refreshData,

    // Offline full mode (D4)
    online,
    offlineQueue: offlineQueueState,
    lastSyncedAt,
    isSyncing,
    cachedPricing,
    cacheMeta,
    showingCachedData,
    reconcileNotices,
    syncOfflineQueue,
    dismissReconcileNotice,
    discardQueuedOperation,

    settings,
    updateSettings,
    resetAllData,

    toasts,
    showToast,
    dismissToast,
  };

  return <DairyERPContext.Provider value={value}>{children}</DairyERPContext.Provider>;
};

export const useDairyERP = () => {
  const context = useContext(DairyERPContext);
  if (!context) {
    throw new Error('useDairyERP must be used within a DairyERPProvider');
  }
  return context;
};
