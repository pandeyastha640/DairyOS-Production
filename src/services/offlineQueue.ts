/**
 * Durable offline queue (R1 Blocker 6).
 *
 * - Versioned localStorage key: dairyos_sync_queue_v2.
 * - Every operation carries a unique operationId (uuid) so a server ack can be
 *   matched to exactly one queued entry.
 * - Entries are removed ONLY when the server acks them. Conflict entries stay
 *   in the queue with the server value attached so the user can resolve them;
 *   Failed entries stay with the error attached.
 * - There is deliberately NO simulated-offline toggle and NO timeout-based
 *   emptying: the queue only changes on an explicit user action or a server
 *   response.
 */

export const OFFLINE_QUEUE_KEY = 'dairyos_sync_queue_v2';
export const OFFLINE_QUEUE_LAST_SYNCED_KEY = 'dairyos_sync_last_synced_v2';

export type QueuedOperationStatus = 'Queued' | 'Conflict' | 'Failed';

export interface QueuedOperation {
  operationId: string;
  entity: string;
  payload: Record<string, unknown>;
  createdAt: string;
  attempts: number;
  status?: QueuedOperationStatus;
  /** Server record id, set once the server acks the operation (before removal). */
  serverRecordId?: string;
  /** Server-side value, set when the server reports a Conflict. */
  serverValue?: unknown;
  /** Server error message, set when the server reports Failed. */
  error?: string;
}

export interface SyncAck {
  operationId: string;
  status: 'Acked' | 'Conflict' | 'Failed';
  serverRecordId?: string;
  serverValue?: unknown;
  error?: string;
  /** True when the server had already acked this operationId (replay — no record re-created). */
  replayed?: boolean;
}

export interface SyncApiClient {
  /** Posts queued ops to POST /api/v1/sync/queue and returns one ack per op. */
  syncQueue?: (operations: QueuedOperation[]) => Promise<unknown>;
}

export interface SyncResult {
  synced: number;
  conflicts: number;
  failed: number;
  remaining: number;
  error?: string;
  /** One entry per Acked op, so callers can reconcile pending estimates with the saved server record. */
  ackedOps: Array<{ operationId: string; serverRecordId?: string; replayed?: boolean }>;
}

function newOperationId(): string {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return `op-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function readRaw(): QueuedOperation[] {
  try {
    const saved = localStorage.getItem(OFFLINE_QUEUE_KEY);
    if (!saved) return [];
    const parsed = JSON.parse(saved);
    return Array.isArray(parsed) ? (parsed as QueuedOperation[]) : [];
  } catch {
    return [];
  }
}

function writeRaw(queue: QueuedOperation[]): void {
  try {
    localStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(queue));
  } catch (e) {
    console.warn('Could not persist offline queue:', e);
  }
}

export function getQueue(): QueuedOperation[] {
  return readRaw();
}

export function getLastSyncedAt(): string | null {
  try {
    return localStorage.getItem(OFFLINE_QUEUE_LAST_SYNCED_KEY);
  } catch {
    return null;
  }
}

export function enqueue(op: {
  entity: string;
  payload: Record<string, unknown>;
  operationId?: string;
}): QueuedOperation {
  const entry: QueuedOperation = {
    operationId: op.operationId ?? newOperationId(),
    entity: op.entity,
    payload: op.payload,
    createdAt: new Date().toISOString(),
    attempts: 0,
    status: 'Queued',
  };
  const queue = readRaw();
  queue.push(entry);
  writeRaw(queue);
  return entry;
}

/** Remove one queued entry (used when the user resolves a conflict by discarding it). */
export function removeOperation(operationId: string): void {
  writeRaw(readRaw().filter((op) => op.operationId !== operationId));
}

/** Re-queue a conflicted entry as a fresh attempt after the user edits it. */
export function updateOperationPayload(operationId: string, payload: Record<string, unknown>): void {
  const queue = readRaw().map((op) =>
    op.operationId === operationId
      ? { ...op, payload, status: 'Queued' as QueuedOperationStatus, serverValue: undefined, error: undefined }
      : op
  );
  writeRaw(queue);
}

async function isServerReachable(): Promise<boolean> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return false;
  try {
    const res = await fetch('/healthz', { method: 'GET', cache: 'no-store' });
    return res.ok;
  } catch {
    return false;
  }
}

function normalizeAcks(raw: unknown): SyncAck[] {
  if (Array.isArray(raw)) return raw as SyncAck[];
  if (raw && typeof raw === 'object') {
    const body = raw as { data?: unknown; results?: unknown; acks?: unknown };
    const list = body.data ?? body.results ?? body.acks;
    if (Array.isArray(list)) return list as SyncAck[];
  }
  return [];
}

async function postQueue(
  apiClient: SyncApiClient | undefined,
  operations: QueuedOperation[]
): Promise<SyncAck[]> {
  if (apiClient?.syncQueue) {
    return normalizeAcks(await apiClient.syncQueue(operations));
  }
  const res = await fetch('/api/v1/sync/queue', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify({ operations }),
  });
  if (!res.ok) {
    let message = `Sync failed: HTTP ${res.status}`;
    try {
      const data = await res.json();
      message = data.message || message;
    } catch {
      // Keep the HTTP status message.
    }
    throw new Error(message);
  }
  return normalizeAcks(await res.json());
}

/**
 * Sync the durable queue with the server.
 *
 * Runs only when actually online (navigator.onLine AND a /healthz fetch
 * succeeds). Entries are removed ONLY on a server Ack. Conflict entries stay
 * in the queue with serverValue for the user to resolve; Failed entries stay
 * with the error. A failed request (offline / server error) leaves the whole
 * queue untouched.
 */
export async function syncNow(apiClient?: SyncApiClient): Promise<SyncResult> {
  const queue = readRaw();
  if (queue.length === 0) {
    return { synced: 0, conflicts: 0, failed: 0, remaining: 0, ackedOps: [] };
  }
  if (!(await isServerReachable())) {
    return {
      synced: 0,
      conflicts: 0,
      failed: 0,
      remaining: queue.length,
      ackedOps: [],
      error: 'Offline — the server could not be reached. The queue is unchanged.',
    };
  }

  const attempted = queue.map((op) => ({ ...op, attempts: op.attempts + 1 }));
  writeRaw(attempted);

  let acks: SyncAck[];
  try {
    acks = await postQueue(apiClient, attempted);
  } catch (error) {
    // No server answer: keep every entry, attempts already recorded.
    return {
      synced: 0,
      conflicts: 0,
      failed: 0,
      remaining: attempted.length,
      ackedOps: [],
      error: error instanceof Error ? error.message : 'Sync failed. The queue is unchanged.',
    };
  }

  const ackById = new Map(acks.map((ack) => [ack.operationId, ack]));
  let synced = 0;
  let conflicts = 0;
  let failed = 0;
  const ackedOps: Array<{ operationId: string; serverRecordId?: string; replayed?: boolean }> = [];
  const remaining: QueuedOperation[] = [];
  for (const op of attempted) {
    const ack = ackById.get(op.operationId);
    if (!ack) {
      // No ack for this op: keep it queued, do not drop it silently.
      remaining.push(op);
      continue;
    }
    if (ack.status === 'Acked') {
      synced += 1;
      ackedOps.push({ operationId: ack.operationId, serverRecordId: ack.serverRecordId, replayed: ack.replayed });
      continue; // removed ONLY on Ack
    }
    if (ack.status === 'Conflict') {
      conflicts += 1;
      remaining.push({ ...op, status: 'Conflict', serverValue: ack.serverValue, error: undefined });
      continue;
    }
    failed += 1;
    remaining.push({ ...op, status: 'Failed', error: ack.error ?? 'Server rejected this operation.' });
  }
  writeRaw(remaining);
  if (synced > 0) {
    try {
      localStorage.setItem(OFFLINE_QUEUE_LAST_SYNCED_KEY, new Date().toISOString());
    } catch {
      // Last-synced timestamp is informational only.
    }
  }
  return { synced, conflicts, failed, remaining: remaining.length, ackedOps };
}
