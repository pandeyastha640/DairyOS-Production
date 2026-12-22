import { useCallback, useEffect, useRef, useState } from 'react';
import { IS_STATIC_DEMO_MODE } from '../config/demo';
import {
  FeedItem,
  InventoryItem,
  ProductMaster,
  DistributionRoute,
  PackagingItem,
} from '../types/dairy';

/** Server mode means a live API is expected; the static browser demo keeps local data. */
export const isServerMode = () => !IS_STATIC_DEMO_MODE;

/** The server returns { success, data }; accept a bare array too. */
export function unwrapList<T>(res: unknown): T[] {
  if (Array.isArray(res)) return res as T[];
  if (res && typeof res === 'object' && Array.isArray((res as { data?: unknown }).data)) {
    return (res as { data: T[] }).data;
  }
  return [];
}

export function unwrapRow<T>(res: unknown): T | null {
  if (res && typeof res === 'object' && 'data' in (res as object)) {
    return (res as { data: T }).data;
  }
  return (res as T) ?? null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'The server did not confirm this change.';
}

/* ------------------------------------------------------------------ */
/* Row mappers: server rows -> client types. Fields the server does not */
/* store are filled with neutral defaults, never invented figures.     */
/* ------------------------------------------------------------------ */

export function mapFeedRow(row: any): FeedItem {
  return {
    id: String(row.id ?? row.feedCode ?? ''),
    name: row.name ?? '',
    type: row.type ?? 'Other',
    openingStockKg: Number(row.openingStockKg ?? 0),
    purchasedKg: Number(row.purchasedKg ?? 0),
    consumedKg: Number(row.consumedKg ?? 0),
    closingStockKg: Number(row.closingStockKg ?? 0),
    unitCostPerKg: Number(row.unitCostPerKg ?? 0),
    stockValue: Number(row.closingStockKg ?? 0) * Number(row.unitCostPerKg ?? 0),
    daysRemaining: Number(row.daysRemaining ?? 0),
    reorderLevelKg: Number(row.reorderLevelKg ?? 0),
    supplier: row.supplier ?? '',
  };
}

export function mapInventoryRow(row: any): InventoryItem {
  const closing = Number(row.closingBalance ?? 0);
  const unitValue = Number(row.unitValue ?? 0);
  return {
    id: String(row.id ?? row.sku ?? ''),
    sku: row.sku ?? '',
    name: row.name ?? '',
    category: row.category ?? 'Consumables',
    openingBalance: Number(row.openingBalance ?? 0),
    inward: Number(row.inward ?? 0),
    outward: Number(row.outward ?? 0),
    closingBalance: closing,
    unit: row.unit ?? '',
    unitValue,
    totalValue: Number(row.totalValue ?? closing * unitValue),
    reorderLevel: Number(row.reorderLevel ?? 0),
    status: row.status ?? 'Optimal',
    warehouseLocation: row.warehouseLocation ?? '',
  };
}

export function mapProductRow(row: any): ProductMaster {
  const selling = Number(row.sellingPrice ?? 0);
  const cost = Number(row.productionCost ?? 0);
  return {
    id: String(row.id ?? row.sku ?? ''),
    sku: row.sku ?? '',
    name: row.name ?? '',
    category: row.category ?? 'Fresh Milk',
    packSize: row.packSize ?? '',
    mrp: Number(row.mrp ?? 0),
    sellingPrice: selling,
    productionCost: cost,
    currentStockUnits: Number(row.currentStockUnits ?? 0),
    expiryDays: Number(row.expiryDays ?? 0),
    reorderLevelUnits: Number(row.reorderLevelUnits ?? 0),
    status: row.status ?? (Number(row.currentStockUnits ?? 0) > 0 ? 'Active' : 'Out of Stock'),
    monthlySalesUnits: Number(row.monthlySalesUnits ?? 0),
    grossMarginPct: selling > 0 ? +(((selling - cost) / selling) * 100).toFixed(1) : 0,
  };
}

export function mapRouteRow(row: any): DistributionRoute {
  return {
    id: String(row.id ?? row.routeCode ?? ''),
    routeCode: row.routeCode ?? '',
    routeName: row.routeName ?? '',
    shift: row.shift ?? 'Morning',
    vehicleNumber: row.vehicleNumber ?? '',
    driverName: row.driverName ?? '',
    distributorName: row.distributorName ?? '',
    totalDispatchUnits: Number(row.totalDispatchUnits ?? 0),
    deliveredUnits: Number(row.deliveredUnits ?? 0),
    returnUnits: Number(row.returnUnits ?? 0),
    logisticsCost: Number(row.logisticsCost ?? 0),
    revenueGenerated: Number(row.revenueGenerated ?? 0),
    departureTime: row.departureTime ?? '',
    status: row.status ?? 'Preparing',
    stopsCount: Number(row.stopsCount ?? 0),
  };
}

export function mapPackagingRow(row: any): PackagingItem {
  return {
    id: String(row.id ?? row.itemCode ?? ''),
    name: row.name ?? '',
    materialType: row.materialType ?? 'Polypouch',
    size: row.size ?? '',
    openingStock: Number(row.openingStock ?? 0),
    purchased: Number(row.purchased ?? 0),
    consumed: Number(row.consumed ?? 0),
    damaged: Number(row.damaged ?? 0),
    closingStock: Number(row.closingStock ?? 0),
    unitCost: Number(row.unitCost ?? 0),
    reorderLevel: Number(row.reorderLevel ?? 0),
    daysRemaining: Number(row.daysRemaining ?? 0),
    status: row.status ?? 'Sufficient',
  };
}

/* ------------------------------------------------------------------ */
/* Hook: server-backed list with honest loading / success / error.     */
/* - GET list on mount (server mode only).                             */
/* - mutate() runs an API call and updates the list ONLY from the      */
/*   server response (2xx). On failure the old value stays and the     */
/*   server error message is shown.                                    */
/* - No local audit event is written before the API call.              */
/* ------------------------------------------------------------------ */

export interface ServerModule<T> {
  list: T[];
  loading: boolean;
  saving: boolean;
  error: string | null;
  notice: string | null;
  setNotice: (msg: string | null) => void;
  refresh: () => Promise<void>;
  /** Run an API mutation; returns true only on a 2xx response. */
  mutate: (fn: () => Promise<unknown>, successMessage: string) => Promise<boolean>;
}

export function useServerModule<T>(options: {
  fallback: T[];
  fetchList: () => Promise<unknown>;
  mapRow: (row: any) => T;
  matchId: (item: T) => string;
}): ServerModule<T> {
  const { fallback, fetchList, mapRow, matchId } = options;
  const [list, setList] = useState<T[]>(fallback);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchListRef = useRef(fetchList);
  const mapRowRef = useRef(mapRow);
  fetchListRef.current = fetchList;
  mapRowRef.current = mapRow;

  const refresh = useCallback(async () => {
    if (!isServerMode()) return;
    setLoading(true);
    setError(null);
    try {
      const res = await fetchListRef.current();
      if (!mountedRef.current) return;
      setList(unwrapList<any>(res).map((row: any) => mapRowRef.current(row)));
    } catch (err) {
      if (!mountedRef.current) return;
      setError(errorMessage(err));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Cross-page refresh: when another module saves (context mutation or
  // another page's useServerModule mutate), that source broadcasts
  // 'dairyos:data-changed' and this list refetches. refresh() only GETs;
  // it never broadcasts, so this cannot loop.
  useEffect(() => {
    const onDataChanged = () => {
      void refresh();
    };
    window.addEventListener('dairyos:data-changed', onDataChanged);
    return () => window.removeEventListener('dairyos:data-changed', onDataChanged);
  }, [refresh]);

  const mutate = useCallback(
    async (fn: () => Promise<unknown>, successMessage: string): Promise<boolean> => {
      setSaving(true);
      setError(null);
      setNotice(null);
      try {
        const res = await fn();
        const row = unwrapRow<any>(res);
        if (!mountedRef.current) return true;
        if (row) {
          const mapped = mapRowRef.current(row);
          const id = matchId(mapped);
          setList((prev) => {
            const idx = prev.findIndex((item) => matchId(item) === id);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = mapped;
              return next;
            }
            return [mapped, ...prev];
          });
        } else {
          await refresh();
        }
        setNotice(successMessage);
        // Tell the context and other pages' lists to refetch — a save on
        // one page must refresh lists on other pages.
        window.dispatchEvent(
          new CustomEvent('dairyos:data-changed', { detail: { source: 'serverModule' } })
        );
        return true;
      } catch (err) {
        if (!mountedRef.current) return false;
        setError(errorMessage(err));
        return false;
      } finally {
        if (mountedRef.current) setSaving(false);
      }
    },
    [matchId, refresh]
  );

  return { list, loading, saving, error, notice, setNotice, refresh, mutate };
}
