/**
 * Enterprise API Client for DairyOS
 * Connects frontend modules to Express + Prisma Backend
 */

import { IS_STATIC_DEMO_MODE, unsupportedStaticDemoAction } from '../config/demo';

const API_BASE_URL = `${tenantApiPrefix()}/api/v1`;

// Phase 3 (tenant-aware login): when the app is served under /t/<slug>/,
// API calls must carry the same prefix — the server resolves the tenant
// from it, and the session cookie is scoped to it. Subdomain tenants
// need no prefix (their cookie is already host-scoped), and neither do
// default-tenant URLs. The prefix is read once at load: the app's
// navigation is state-based, so the /t/<slug>/ prefix never changes
// while the page is alive.
function tenantApiPrefix(): string {
  if (typeof window === 'undefined') return '';
  const match = /^\/t\/([^/]+)/.exec(window.location.pathname);
  return match ? `/t/${match[1]}` : '';
}

class ApiService {
  private async request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
    if (IS_STATIC_DEMO_MODE) throw unsupportedStaticDemoAction(`API operation ${endpoint}`);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(options.headers as Record<string, string> || {}),
    };

    const response = await fetch(`${API_BASE_URL}${endpoint}`, {
      ...options,
      headers,
      cache: options.cache || 'no-store',
      credentials: 'same-origin',
    });

    if (!response.ok) {
      let errorMessage = `HTTP Error ${response.status}: ${response.statusText}`;
      try {
        const errorData = await response.json();
        errorMessage = errorData.message || errorMessage;
      } catch {
        // Fallback to response text
      }
      throw new Error(errorMessage);
    }

    return response.json();
  }

  // Health Check
  async checkHealth() {
    return this.request<{ status: string; database: string }>('/health');
  }

  // Auth Endpoints
  auth = {
    login: async (email: string, password: string) => {
      return this.request<{ success: boolean; user: any }>('/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
    },
    // MFA login (2026-12-24): login must NOT throw on 401/403 — the
    // caller needs the status + body to tell "wrong password" apart from
    // "MFA code required" (401) and "MFA setup required" (403 +
    // mfaSetupToken). Returns { status, body } and never throws on an
    // HTTP error (network failure still throws).
    loginAttempt: async (email: string, password: string, totpCode?: string) => {
      const response = await fetch(`${API_BASE_URL}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, ...(totpCode ? { totpCode } : {}) }),
        credentials: 'same-origin',
        cache: 'no-store',
      });
      let body: any = {};
      try {
        body = await response.json();
      } catch {
        body = { success: false, message: `HTTP Error ${response.status}` };
      }
      return { status: response.status, body };
    },
    // MFA enrolment calls use the short-lived setup-scoped JWT from login
    // (Bearer), not a session cookie — there is no session yet at this
    // point. Same no-throw contract as loginAttempt.
    mfaSetup: async (setupToken: string) => {
      const response = await fetch(`${API_BASE_URL}/auth/mfa/setup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${setupToken}` },
        credentials: 'same-origin',
        cache: 'no-store',
      });
      let body: any = {};
      try {
        body = await response.json();
      } catch {
        body = { success: false, message: `HTTP Error ${response.status}` };
      }
      return { status: response.status, body };
    },
    mfaVerify: async (setupToken: string, code: string) => {
      const response = await fetch(`${API_BASE_URL}/auth/mfa/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${setupToken}` },
        body: JSON.stringify({ code }),
        credentials: 'same-origin',
        cache: 'no-store',
      });
      let body: any = {};
      try {
        body = await response.json();
      } catch {
        body = { success: false, message: `HTTP Error ${response.status}` };
      }
      return { status: response.status, body };
    },
    getMe: async () => {
      return this.request<{ success: boolean; user: any }>('/auth/me');
    },
    logout: async () => {
      return this.request<{ success: boolean }>('/auth/logout', { method: 'POST' });
    },
  };

  // Tenants Endpoints (Phase 3 — tenant-aware login page)
  tenants = {
    getCurrent: async () => {
      return this.request<{ success: boolean; data: { id: string; slug: string; legalName: string; status: string } }>('/tenants/current');
    },
  };

  // Metrics Endpoint
  metrics = {
    getSummary: async () => {
      return this.request<{ success: boolean; data: any }>('/metrics/summary');
    },
  };

  // Farmers Endpoints
  farmers = {
    getAll: async (params?: { cluster?: string; search?: string }) => {
      const query = new URLSearchParams();
      if (params?.cluster) query.set('cluster', params.cluster);
      if (params?.search) query.set('search', params.search);
      const qs = query.toString() ? `?${query.toString()}` : '';
      return this.request<{ success: boolean; count: number; data: any[] }>(`/farmers${qs}`);
    },
    create: async (farmer: any) => {
      return this.request<{ success: boolean; data: any }>('/farmers', {
        method: 'POST',
        body: JSON.stringify(farmer),
      });
    },
  };

  // Cattle Endpoints
  cattle = {
    getAll: async (params?: { shed?: string; status?: string }) => {
      const query = new URLSearchParams();
      if (params?.shed) query.set('shed', params.shed);
      if (params?.status) query.set('status', params.status);
      const qs = query.toString() ? `?${query.toString()}` : '';
      return this.request<{ success: boolean; count: number; data: any[] }>(`/cattle${qs}`);
    },
    create: async (cow: any) => {
      return this.request<{ success: boolean; data: any }>('/cattle', {
        method: 'POST',
        body: JSON.stringify(cow),
      });
    },
  };

  // Milk Collections Endpoints
  collections = {
    getAll: async (params?: { date?: string; shift?: string }) => {
      const query = new URLSearchParams();
      if (params?.date) query.set('date', params.date);
      if (params?.shift) query.set('shift', params.shift);
      const qs = query.toString() ? `?${query.toString()}` : '';
      return this.request<{ success: boolean; count: number; data: any[] }>(`/collections${qs}`);
    },
    create: async (collection: any) => {
      return this.request<{ success: boolean; data: any }>('/collections', {
        method: 'POST',
        body: JSON.stringify(collection),
      });
    },
  };

  // Quality Assurance Endpoints
  quality = {
    getAll: async () => {
      return this.request<{ success: boolean; count: number; data: any[] }>('/quality/tests');
    },
    create: async (test: any) => {
      return this.request<{ success: boolean; data: any }>('/quality/tests', {
        method: 'POST',
        body: JSON.stringify(test),
      });
    },
    getCertificate: async (testId: string) => {
      return this.request<{ success: boolean; data: any }>(`/quality/tests/${testId}/certificate`);
    },
    certify: async (testId: string, payload?: any) => {
      return this.request<{ success: boolean; message: string; certificateId: string }>(`/quality/tests/${testId}/certify`, {
        method: 'POST',
        body: JSON.stringify(payload || {}),
      });
    },
  };

  // Chilling & Silos Endpoints
  chilling = {
    getTanks: async () => {
      return this.request<{ success: boolean; data: any[] }>('/chilling/tanks');
    },
    transfer: async (tankId: string, litres: number, targetTankId: string) => {
      return this.request<{ success: boolean; message?: string; data: any }>(`/chilling/tanks/${tankId}/transfer`, {
        method: 'POST',
        body: JSON.stringify({ litres, targetTankId }),
      });
    },
    getReconciliation: async () => {
      return this.request<{ success: boolean; status: string; data: any }>('/chilling/reconciliation');
    },
  };

  // Processing Endpoints
  processing = {
    getBatches: async () => {
      return this.request<{ success: boolean; count: number; data: any[] }>('/processing/batches');
    },
    launchBatch: async (batchData: any) => {
      return this.request<{ success: boolean; data: any }>('/processing/batches', {
        method: 'POST',
        body: JSON.stringify(batchData),
      });
    },
  };

  // Sales Endpoints
  sales = {
    getOrders: async () => {
      return this.request<{ success: boolean; count: number; data: any[] }>('/sales/orders');
    },
    createOrder: async (orderData: any) => {
      return this.request<{ success: boolean; data: any }>('/sales/orders', {
        method: 'POST',
        body: JSON.stringify(orderData),
      });
    },
    getInvoice: async (orderId: string) => {
      return this.request<{ success: boolean; data: any }>(`/sales/orders/${orderId}/invoice`);
    },
    // D7 — record GST portal-issued numbers on an order (record-only; the
    // ERP generates none). Finance Manager / CEO / Admin only (403 else).
    updatePortalNumbers: async (orderId: string, portalNumbers: {
      ewayBillNo?: string | null;
      ewayBillDate?: string | null;
      einvoiceIrn?: string | null;
      einvoiceAckNo?: string | null;
      einvoiceAckDate?: string | null;
    }) => {
      return this.request<{ success: boolean; data: any }>(`/sales/orders/${orderId}/portal-numbers`, {
        method: 'PATCH',
        body: JSON.stringify(portalNumbers),
      });
    },
    dispatch: async (orderId: string, details?: { vehicleNumber?: string; driverName?: string }) => {
      return this.request<{ success: boolean; data: any }>(`/sales/orders/${orderId}/dispatch`, {
        method: 'PATCH',
        body: JSON.stringify(details || {}),
      });
    },
  };

  // Payments Endpoints
  payments = {
    getAll: async () => {
      return this.request<{ success: boolean; count: number; data: any[] }>('/payments');
    },
    create: async (paymentData: any) => {
      return this.request<{ success: boolean; data: any }>('/payments', {
        method: 'POST',
        body: JSON.stringify(paymentData),
      });
    },
    getPendingSummary: async () => {
      return this.request<{ success: boolean; data: any }>('/payments/pending-summary');
    },
    disburseAllPending: async () => {
      return this.request<{ success: boolean; simulationOnly: true; message: string; simulatedCount: number; totalAmountSimulated: number; simulations: any[] }>('/payments/disburse-all-pending', {
        method: 'POST',
      });
    },
  };

  // Hardware IoT Endpoints
  iot = {
    getDevices: async () => {
      return this.request<{ success: boolean; devices: any[] }>('/iot/devices');
    },
    postLactoscan: async (data: any) => {
      return this.request<{ success: boolean; message: string; data: any }>('/iot/lactoscan', {
        method: 'POST',
        body: JSON.stringify(data),
      });
    },
    postSiloTelemetry: async (data: any) => {
      return this.request<{ success: boolean; message: string; data: any }>('/iot/silo-telemetry', {
        method: 'POST',
        body: JSON.stringify(data),
      });
    },
  };

  // Gemini AI Endpoints
  ai = {
    forecastProcurement: async (params?: { forecastHorizonHours?: number; expectedTempCelsius?: number }) => {
      return this.request<{ success: boolean; data: any }>('/ai/forecast-procurement', {
        method: 'POST',
        body: JSON.stringify(params || {}),
      });
    },
    optimizeFeed: async (params?: { targetYieldL?: number; breed?: string }) => {
      return this.request<{ success: boolean; data: any }>('/ai/optimize-feed', {
        method: 'POST',
        body: JSON.stringify(params || {}),
      });
    },
    analyzeAnomalies: async () => {
      return this.request<{ success: boolean; data: any }>('/ai/analyze-anomalies', {
        method: 'POST',
      });
    },
  };

  // Notifications & POS Receipt Slips (Phase 9)
  notifications = {
    sendReceiptSms: async (data: { collectionCode: string; channel?: 'SMS' | 'WHATSAPP' | 'ALL' }) => {
      return this.request<{ success: boolean; simulationOnly: boolean; deliveryStatus: string; messageId: string; channels: string[]; content: any }>('/notifications/receipt-sms', {
        method: 'POST',
        body: JSON.stringify(data),
      });
    },
    getThermalSlip: async (collectionId: string) => {
      return this.request<{ success: boolean; data: any }>(`/notifications/collections/${collectionId}/slip`);
    },
  };

  // Feed Endpoints (server-authoritative; see R1_SCHEMA.md)
  feed = {
    getAll: async (params?: { type?: string; search?: string }) => {
      const query = new URLSearchParams();
      if (params?.type) query.set('type', params.type);
      if (params?.search) query.set('search', params.search);
      const qs = query.toString() ? `?${query.toString()}` : '';
      return this.request<{ success: boolean; count: number; data: any[] }>(`/feed${qs}`);
    },
    getOne: async (idOrCode: string) => {
      return this.request<{ success: boolean; data: any }>(`/feed/${encodeURIComponent(idOrCode)}`);
    },
    create: async (feed: any) => {
      return this.request<{ success: boolean; data: any }>('/feed', {
        method: 'POST',
        body: JSON.stringify(feed),
      });
    },
    update: async (id: string, feed: any) => {
      return this.request<{ success: boolean; data: any }>(`/feed/${id}`, {
        method: 'PUT',
        body: JSON.stringify(feed),
      });
    },
    purchase: async (id: string, payload: { quantityKg: number; costPerKg: number }) => {
      return this.request<{ success: boolean; data: any }>(`/feed/${id}/purchase`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
    consume: async (id: string, payload: { quantityKg: number }) => {
      return this.request<{ success: boolean; data: any }>(`/feed/${id}/consume`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
  };

  // Inventory Endpoints (server-authoritative; movement ledger on the server)
  inventory = {
    getAll: async (params?: { category?: string; search?: string }) => {
      const query = new URLSearchParams();
      if (params?.category) query.set('category', params.category);
      if (params?.search) query.set('search', params.search);
      const qs = query.toString() ? `?${query.toString()}` : '';
      return this.request<{ success: boolean; count: number; data: any[] }>(`/inventory${qs}`);
    },
    getOne: async (idOrSku: string) => {
      return this.request<{ success: boolean; data: any }>(`/inventory/${encodeURIComponent(idOrSku)}`);
    },
    create: async (item: any) => {
      return this.request<{ success: boolean; data: any }>('/inventory', {
        method: 'POST',
        body: JSON.stringify(item),
      });
    },
    update: async (idOrSku: string, item: any) => {
      return this.request<{ success: boolean; data: any }>(`/inventory/${encodeURIComponent(idOrSku)}`, {
        method: 'PUT',
        body: JSON.stringify(item),
      });
    },
    getMovements: async (sku: string) => {
      return this.request<{ success: boolean; count: number; data: any[] }>(`/inventory/${encodeURIComponent(sku)}/movements`);
    },
    adjust: async (id: string, payload: { type: 'In' | 'Out' | 'Adjustment'; quantity: number; reason?: string }) => {
      return this.request<{ success: boolean; data: any }>(`/inventory/${id}/adjust`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
  };

  // Product Endpoints (server-authoritative)
  products = {
    getAll: async (params?: { category?: string; search?: string }) => {
      const query = new URLSearchParams();
      if (params?.category) query.set('category', params.category);
      if (params?.search) query.set('search', params.search);
      const qs = query.toString() ? `?${query.toString()}` : '';
      return this.request<{ success: boolean; count: number; data: any[] }>(`/products${qs}`);
    },
    getOne: async (idOrSku: string) => {
      return this.request<{ success: boolean; data: any }>(`/products/${encodeURIComponent(idOrSku)}`);
    },
    create: async (product: any) => {
      return this.request<{ success: boolean; data: any }>('/products', {
        method: 'POST',
        body: JSON.stringify(product),
      });
    },
    update: async (id: string, product: any) => {
      return this.request<{ success: boolean; data: any }>(`/products/${id}`, {
        method: 'PUT',
        body: JSON.stringify(product),
      });
    },
  };

  // Distribution Endpoints (server-authoritative)
  distribution = {
    getAll: async (params?: { status?: string; search?: string }) => {
      const query = new URLSearchParams();
      if (params?.status) query.set('status', params.status);
      if (params?.search) query.set('search', params.search);
      const qs = query.toString() ? `?${query.toString()}` : '';
      return this.request<{ success: boolean; count: number; data: any[] }>(`/distribution${qs}`);
    },
    getOne: async (idOrCode: string) => {
      return this.request<{ success: boolean; data: any }>(`/distribution/${encodeURIComponent(idOrCode)}`);
    },
    create: async (route: any) => {
      return this.request<{ success: boolean; data: any }>('/distribution', {
        method: 'POST',
        body: JSON.stringify(route),
      });
    },
    update: async (id: string, route: any) => {
      return this.request<{ success: boolean; data: any }>(`/distribution/${id}`, {
        method: 'PUT',
        body: JSON.stringify(route),
      });
    },
  };

  // Packaging Endpoints (server-authoritative)
  packaging = {
    getAll: async (params?: { status?: string; search?: string }) => {
      const query = new URLSearchParams();
      if (params?.status) query.set('status', params.status);
      if (params?.search) query.set('search', params.search);
      const qs = query.toString() ? `?${query.toString()}` : '';
      return this.request<{ success: boolean; count: number; data: any[] }>(`/packaging${qs}`);
    },
    getOne: async (idOrCode: string) => {
      return this.request<{ success: boolean; data: any }>(`/packaging/${encodeURIComponent(idOrCode)}`);
    },
    create: async (item: any) => {
      return this.request<{ success: boolean; data: any }>('/packaging', {
        method: 'POST',
        body: JSON.stringify(item),
      });
    },
    update: async (idOrCode: string, item: any) => {
      return this.request<{ success: boolean; data: any }>(`/packaging/${encodeURIComponent(idOrCode)}`, {
        method: 'PUT',
        body: JSON.stringify(item),
      });
    },
    restock: async (id: string, payload: { quantity: number }) => {
      return this.request<{ success: boolean; data: any }>(`/packaging/${id}/restock`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    },
  };

  // Settings Endpoints (server-authoritative SystemSetting keys, e.g. pricing.*)
  settings = {
    getAll: async () => {
      return this.request<{ success: boolean; data: Record<string, string>; items?: Array<{ key: string; value: string; updatedAt: string }> }>('/settings');
    },
    save: async (settings: Record<string, string>) => {
      return this.request<{ success: boolean; data?: Record<string, string> }>('/settings', {
        method: 'PUT',
        body: JSON.stringify({ settings }),
      });
    },
    update: async (key: string, value: string) => {
      return this.request<{ success: boolean; count: number; data: any[] }>('/settings', {
        method: 'PUT',
        body: JSON.stringify({ key, value }),
      });
    },
    updateMany: async (settings: Array<{ key: string; value: string }>) => {
      return this.request<{ success: boolean; count: number; data: any[] }>('/settings', {
        method: 'PUT',
        body: JSON.stringify({ settings }),
      });
    },
    getPricing: async () => {
      return this.request<{ success: boolean; data: { version: number; params: any; defaults: any; overrides: string[]; pricingVersionRowPresent: boolean; source: string } }>('/settings/pricing');
    },
  };

  // Soil Inputs (SVKK) Endpoints
  soil = {
    getAll: async () => {
      return this.request<{ success: boolean; count: number; data: any[] }>('/soil');
    },
    create: async (input: any) => {
      return this.request<{ success: boolean; data: any }>('/soil', {
        method: 'POST',
        body: JSON.stringify(input),
      });
    },
    update: async (id: string, input: any) => {
      return this.request<{ success: boolean; data: any }>(`/soil/${id}`, {
        method: 'PUT',
        body: JSON.stringify(input),
      });
    },
    remove: async (id: string) => {
      return this.request<{ success: boolean; message: string }>(`/soil/${id}`, { method: 'DELETE' });
    },
    getSales: async (soilInputId?: string) => {
      const qs = soilInputId ? `?soilInputId=${encodeURIComponent(soilInputId)}` : '';
      return this.request<{ success: boolean; count: number; data: any[] }>(`/soil/sales${qs}`);
    },
    sell: async (sale: { soilInputId: string; quantityKg: number; ratePerKg: number; buyer: string; channel?: string; saleDate?: string }) => {
      return this.request<{ success: boolean; data: any }>('/soil/sales', {
        method: 'POST',
        body: JSON.stringify(sale),
      });
    },
  };

  // SHG Groups & Members (SVKK) Endpoints
  shg = {
    getGroups: async () => {
      return this.request<{ success: boolean; count: number; data: any[] }>('/shg/groups');
    },
    createGroup: async (group: any) => {
      return this.request<{ success: boolean; data: any }>('/shg/groups', {
        method: 'POST',
        body: JSON.stringify(group),
      });
    },
    getMembers: async (groupId: string) => {
      return this.request<{ success: boolean; count: number; data: any[] }>(`/shg/groups/${groupId}/members`);
    },
    addMember: async (groupId: string, member: any) => {
      return this.request<{ success: boolean; data: any }>(`/shg/groups/${groupId}/members`, {
        method: 'POST',
        body: JSON.stringify(member),
      });
    },
    removeMember: async (memberId: string) => {
      return this.request<{ success: boolean; message: string }>(`/shg/members/${memberId}`, { method: 'DELETE' });
    },
  };

  // Bilona Batches & Traceability (SVKK) Endpoints
  bilona = {
    getBatches: async () => {
      return this.request<{ success: boolean; count: number; data: any[] }>('/bilona/batches');
    },
    createBatch: async (batch: any) => {
      return this.request<{ success: boolean; data: any }>('/bilona/batches', {
        method: 'POST',
        body: JSON.stringify(batch),
      });
    },
    updateBatch: async (batchCode: string, batch: any) => {
      return this.request<{ success: boolean; data: any }>(`/bilona/batches/${batchCode}`, {
        method: 'PUT',
        body: JSON.stringify(batch),
      });
    },
    addEvent: async (batchCode: string, event: { stage: string; actor?: string; details?: string }) => {
      return this.request<{ success: boolean; data: any }>(`/bilona/batches/${batchCode}/events`, {
        method: 'POST',
        body: JSON.stringify(event),
      });
    },
    getTrace: async (batchCode: string) => {
      return this.request<{ success: boolean; data: { batch: any; verified: boolean; events: any[] } }>(`/bilona/${encodeURIComponent(batchCode)}/trace`);
    },
  };

  // WhatsApp Orders (SVKK) Endpoints
  whatsapp = {
    getOrders: async () => {
      return this.request<{ success: boolean; count: number; data: any[] }>('/whatsapp/orders');
    },
    createOrder: async (order: any) => {
      return this.request<{ success: boolean; data: any }>('/whatsapp/orders', {
        method: 'POST',
        body: JSON.stringify(order),
      });
    },
    updateOrder: async (id: string, order: any) => {
      return this.request<{ success: boolean; data: any }>(`/whatsapp/orders/${id}`, {
        method: 'PUT',
        body: JSON.stringify(order),
      });
    },
    convertOrder: async (id: string, payload?: { unitRate?: number }) => {
      return this.request<{ success: boolean; data: { whatsappOrder: any; salesOrder: any } }>(`/whatsapp/orders/${id}/convert`, {
        method: 'POST',
        body: JSON.stringify(payload || {}),
      });
    },
  };

  // Gau Seva (SVKK) Endpoints
  gauseva = {
    getAll: async (params?: { cattleTag?: string }) => {
      const qs = params?.cattleTag ? `?cattleTag=${encodeURIComponent(params.cattleTag)}` : '';
      return this.request<{ success: boolean; count: number; data: any[] }>(`/gauseva${qs}`);
    },
    create: async (record: any) => {
      return this.request<{ success: boolean; data: any }>('/gauseva', {
        method: 'POST',
        body: JSON.stringify(record),
      });
    },
    remove: async (id: string) => {
      return this.request<{ success: boolean; message: string }>(`/gauseva/${id}`, { method: 'DELETE' });
    },
  };

  // Offline Sync Endpoints
  sync = {
    queue: async (operations: any[]) => {
      return this.request<{ success: boolean; data: any[] }>('/sync/queue', {
        method: 'POST',
        body: JSON.stringify({ operations }),
      });
    },
  };

  // Cooperative Federation & Union Hierarchy (Phase 11)
  federation = {
    getSocieties: async () => {
      return this.request<{ success: boolean; count: number; data: any[] }>('/federation/societies');
    },
    getUnionSummary: async () => {
      return this.request<{ success: boolean; data: any }>('/federation/union-summary');
    },
  };

}

export const api = new ApiService();
