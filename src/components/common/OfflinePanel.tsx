import React from 'react';
import {
  WifiOff,
  Database,
  UploadCloud,
  AlertTriangle,
  XCircle,
  CheckCircle2,
  X,
  ShieldAlert,
} from 'lucide-react';
import { useDairyERP } from '../../context/DairyERPContext';
import type { QueuedOperation } from '../../services/offlineQueue';
import { ageLabel } from './OfflineStatusBar';

function opSummary(op: QueuedOperation): string {
  const p = (op.payload ?? {}) as Record<string, unknown>;
  if (op.entity === 'collection') {
    return `${typeof p.farmerName === 'string' ? p.farmerName : p.farmerId} — ${Number(p.quantityLitres) || '?'} L, ${p.date ?? ''} ${p.shift ?? ''} (FAT ${p.fat ?? '?'}, SNF ${p.snf ?? '?'})`;
  }
  if (op.entity === 'farmer') {
    return `${typeof p.name === 'string' ? p.name : '?'} (${typeof p.village === 'string' ? p.village : '?'})`;
  }
  return `${op.entity} — ${JSON.stringify(op.payload).slice(0, 120)}`;
}

/**
 * D4 offline full mode — the honest offline panel (Milk Collection page).
 *
 * States, in plain language, what works offline and what does not, what
 * reference data is cached and how old it is, and every queued entry with
 * its Ack/Conflict/Failed state. Conflicts are server-wins: the queued
 * value is kept visible with the server value next to it until the user
 * discards it — nothing is silently dropped. The panel also says plainly
 * whether the cache is encrypted (AES-GCM device key) or stored plain,
 * and what that does and does not protect against.
 */
export const OfflinePanel: React.FC = () => {
  const {
    online,
    offlineQueue,
    lastSyncedAt,
    isSyncing,
    cachedPricing,
    cacheMeta,
    showingCachedData,
    reconcileNotices,
    syncOfflineQueue,
    dismissReconcileNotice,
    discardQueuedOperation,
  } = useDairyERP();

  const queuedCount = offlineQueue.length;
  const conflictOps = offlineQueue.filter((op) => op.status === 'Conflict');
  const failedOps = offlineQueue.filter((op) => op.status === 'Failed');
  const showPanel = !online || queuedCount > 0 || showingCachedData || reconcileNotices.length > 0;
  if (!showPanel) return null;

  return (
    <div data-testid="offline-panel" className="space-y-3">
      {/* Offline banner — what works, what does not */}
      {!online && (
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 text-xs text-amber-900 shadow-xs">
          <div className="flex items-center gap-2 font-bold text-sm">
            <WifiOff className="w-4 h-4 text-amber-700" />
            <span>You are offline — entries are queued on this device, not saved on the server.</span>
          </div>
          <div className="mt-2 grid sm:grid-cols-2 gap-3">
            <div>
              <div className="font-bold mb-1">Works offline</div>
              <ul className="list-disc list-inside space-y-0.5 text-amber-900/90">
                <li>Record milk collections for farmers already in the cache</li>
                <li>Look up cached farmers and recent collections</li>
                <li>Sign up a new farmer (queued — no farmer code until it syncs)</li>
              </ul>
            </div>
            <div>
              <div className="font-bold mb-1">Does NOT work offline</div>
              <ul className="list-disc list-inside space-y-0.5 text-amber-900/90">
                <li>Live pricing — estimates use cached settings only, the server re-prices on sync</li>
                <li>Settlement and payments — nothing is paid or settled offline</li>
                <li>Admin approvals, portal access, and every module except collection / farmer lookup</li>
                <li>Collections for a farmer who was added offline and has not synced yet</li>
              </ul>
            </div>
          </div>
        </div>
      )}

      {showingCachedData && online && (
        <div className="bg-amber-50 border border-amber-200 rounded-2xl p-3.5 text-xs text-amber-900 shadow-xs">
          <span className="font-bold">Showing cached data from {cacheMeta?.cachedAt ? new Date(cacheMeta.cachedAt).toLocaleString() : 'an earlier session'}.</span>
          {' '}The server could not be reached when this page loaded, so farmer and collection lists come from the on-device cache. Refresh once you are back online.
        </div>
      )}

      {/* Re-pricing notices from the last sync */}
      {reconcileNotices.map((notice) => (
        <div key={notice.id} className="bg-sky-50 border border-sky-200 rounded-2xl p-3.5 text-xs text-sky-900 shadow-xs flex items-start gap-2">
          <CheckCircle2 className="w-4 h-4 text-sky-700 shrink-0 mt-0.5" />
          <span className="flex-1">{notice.message}</span>
          <button
            type="button"
            onClick={() => dismissReconcileNotice(notice.id)}
            aria-label="Dismiss notice"
            className="p-1 rounded-lg hover:bg-sky-100 cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      ))}

      {/* Cache card — what is cached, how old, and the encryption limit */}
      <div className="bg-[#fdfcfb] border border-[#ede8df] rounded-2xl p-4 text-xs shadow-xs">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 font-bold text-forest-950 text-sm">
            <Database className="w-4 h-4 text-forest-700" />
            <span>Offline data on this device</span>
          </div>
          {queuedCount > 0 && (
            <button
              type="button"
              onClick={() => void syncOfflineQueue()}
              disabled={isSyncing || !online}
              title={online ? 'Send the queued entries to the server' : 'Sync needs a connection to the server'}
              className="px-3 py-1.5 bg-forest-900 hover:bg-forest-800 disabled:opacity-40 text-white rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer transition-all shadow-xs"
            >
              <UploadCloud className="w-3 h-3" />
              <span>{isSyncing ? 'Syncing…' : `Sync now (${queuedCount})`}</span>
            </button>
          )}
        </div>
        <div className="mt-2 grid sm:grid-cols-3 gap-2 text-stone-700">
          <div className="bg-cream-50 border border-[#ede8df] rounded-xl px-3 py-2">
            <div className="font-mono text-stone-500 text-[11px]">Farmers cached</div>
            <div className="font-bold text-forest-950 mt-0.5">
              {cacheMeta?.farmerCount ?? 0} farmers
              {cacheMeta?.cachedAt ? ` · ${ageLabel(cacheMeta.cachedAt)}` : ' · never cached'}
            </div>
          </div>
          <div className="bg-cream-50 border border-[#ede8df] rounded-xl px-3 py-2">
            <div className="font-mono text-stone-500 text-[11px]">Pricing settings cached</div>
            <div className="font-bold text-forest-950 mt-0.5">
              {cachedPricing
                ? `v${cachedPricing.version} · ${cachedPricing.source === 'settings-override' ? 'server settings' : 'defaults'} · ${ageLabel(cachedPricing.fetchedAt)}`
                : 'Not cached — estimates use built-in defaults'}
            </div>
          </div>
          <div className="bg-cream-50 border border-[#ede8df] rounded-xl px-3 py-2">
            <div className="font-mono text-stone-500 text-[11px]">Recent collections cached</div>
            <div className="font-bold text-forest-950 mt-0.5">
              {cacheMeta?.collectionCount ?? 0} records · last synced {ageLabel(lastSyncedAt)}
            </div>
          </div>
        </div>
        <div className="mt-2 flex items-start gap-1.5 text-[11px] text-stone-500">
          <ShieldAlert className="w-3.5 h-3.5 shrink-0 mt-px text-amber-700" />
          <span>
            {cacheMeta?.encrypted ? (
              <>
                Cached data is <strong className="text-stone-700">encrypted</strong> on this device
                {cacheMeta ? ` (${cacheMeta.storage === 'indexeddb' ? 'IndexedDB' : cacheMeta.storage === 'localstorage' ? 'localStorage' : 'in-memory, does not survive a reload'})` : ''} with a device key — it stops casual
                inspection, but anyone with full access to this logged-in browser profile can still read farmer names, villages, phone numbers and
                collection figures. Do not use a shared device for offline collection without clearing the cache on sign-out.
              </>
            ) : (
              <>
                Cached data is stored <strong className="text-stone-700">unencrypted</strong> on this device
                {cacheMeta ? ` (${cacheMeta.storage === 'indexeddb' ? 'IndexedDB' : cacheMeta.storage === 'localstorage' ? 'localStorage' : 'in-memory, does not survive a reload'})` : ''} — anyone
                with access to this browser profile can read farmer names, villages, phone numbers and
                collection figures. Do not use a shared device for offline collection without clearing the cache on sign-out.
              </>
            )}
          </span>
        </div>
      </div>

      {/* Queued entries — Conflicts and Failures stay until resolved */}
      {queuedCount > 0 && (
        <div className="bg-[#fdfcfb] border border-[#ede8df] rounded-2xl p-4 text-xs shadow-xs">
          <div className="font-bold text-forest-950 text-sm">
            Queued entries ({queuedCount}) — the server has not confirmed these
          </div>
          <div className="mt-2 space-y-2">
            {offlineQueue.map((op) => (
              <div
                key={op.operationId}
                className={`p-3 rounded-xl border ${
                  op.status === 'Conflict'
                    ? 'bg-amber-50 border-amber-200 text-amber-900'
                    : op.status === 'Failed'
                      ? 'bg-rose-50 border-rose-200 text-rose-900'
                      : 'bg-cream-50 border-[#ede8df] text-stone-700'
                }`}
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="font-bold font-mono">
                    {op.entity === 'collection' ? 'Collection' : op.entity === 'farmer' ? 'Farmer sign-up' : op.entity} · {op.status ?? 'Queued'}
                  </span>
                  <span className="font-mono text-[11px] text-stone-500">
                    queued {ageLabel(op.createdAt)} · attempts {op.attempts} · op {op.operationId.slice(0, 8)}…
                  </span>
                </div>
                <div className="mt-1 font-mono break-words">{opSummary(op)}</div>
                {op.entity === 'collection' && (op.payload as Record<string, unknown>).pricedFromCachedSettings === true && (
                  <div className="mt-1 text-[11px]">
                    Priced from cached settings v{(op.payload as Record<string, unknown>).cachedPricingVersion as number} — the server re-prices on sync and its value wins.
                  </div>
                )}
                {op.status === 'Conflict' && (
                  <div className="mt-2">
                    <div className="font-bold flex items-center gap-1">
                      <AlertTriangle className="w-3.5 h-3.5" /> Sync conflict — the server has a different value. Server wins.
                    </div>
                    <div className="mt-1 font-mono break-words">Server value: {JSON.stringify(op.serverValue ?? op.error ?? null)}</div>
                    <button
                      type="button"
                      onClick={() => discardQueuedOperation(op.operationId)}
                      className="mt-2 px-2.5 py-1 bg-white border border-amber-300 rounded-lg text-[11px] font-bold cursor-pointer"
                    >
                      Discard my queued change (keep server value)
                    </button>
                  </div>
                )}
                {op.status === 'Failed' && (
                  <div className="mt-2">
                    <div className="font-bold flex items-center gap-1">
                      <XCircle className="w-3.5 h-3.5" /> Sync failed — this entry was not saved.
                    </div>
                    <div className="mt-1">{op.error ?? 'Server rejected this operation.'} Fix the entry and sync again, or discard it from the queue.</div>
                    <button
                      type="button"
                      onClick={() => discardQueuedOperation(op.operationId)}
                      className="mt-2 px-2.5 py-1 bg-white border border-rose-300 rounded-lg text-[11px] font-bold cursor-pointer"
                    >
                      Discard this queued entry
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>
          {conflictOps.length === 0 && failedOps.length === 0 && (
            <p className="mt-2 text-stone-500">
              Entries leave this list only when the server acks them. If the connection drops mid-sync, the server's replay guard acks the retry instead of creating a duplicate.
            </p>
          )}
        </div>
      )}
    </div>
  );
};

export default OfflinePanel;
