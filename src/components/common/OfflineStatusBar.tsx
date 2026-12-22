import React from 'react';
import { Wifi, WifiOff, UploadCloud, Database } from 'lucide-react';
import { useDairyERP } from '../../context/DairyERPContext';
import { IS_STATIC_DEMO_MODE } from '../../config/demo';

/** Short relative age, e.g. "12 min ago", "3 h ago", or a date when older than a day. */
export function ageLabel(iso: string | null | undefined): string {
  if (!iso) return 'never';
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return 'just now';
  const min = Math.floor(ms / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(iso).toLocaleDateString();
}

/**
 * D4 offline full mode — the always-visible online/offline indicator.
 * Sits under the top bar on every page. Green when the server answers,
 * amber when offline or when entries are waiting to sync. It never claims
 * a queued entry is saved: the count is labelled "queued", not "saved".
 */
export const OfflineStatusBar: React.FC = () => {
  const {
    online,
    offlineQueue,
    lastSyncedAt,
    isSyncing,
    cacheMeta,
    showingCachedData,
    syncOfflineQueue,
  } = useDairyERP();

  const queuedCount = offlineQueue.length;
  const hasPending = queuedCount > 0;
  const isOffline = !online;

  // The static browser demo has no server by design; the offline indicator
  // is a live-mode concern and stays out of the demo entirely.
  if (IS_STATIC_DEMO_MODE) return null;

  return (
    <div
      data-testid="offline-status-bar"
      className={`w-full border-b text-xs ${
        isOffline || hasPending
          ? 'bg-amber-50 border-amber-200 text-amber-900'
          : 'bg-emerald-50/60 border-emerald-100 text-emerald-900'
      }`}
    >
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-1.5 flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2 font-mono">
          {isOffline ? (
            <span className="flex items-center gap-1.5 font-bold">
              <WifiOff className="w-3.5 h-3.5 text-amber-700" />
              <span>Offline — working from cached data</span>
            </span>
          ) : (
            <span className="flex items-center gap-1.5 font-bold">
              <Wifi className="w-3.5 h-3.5 text-emerald-700" />
              <span>Online</span>
            </span>
          )}
          <span className="text-stone-500">·</span>
          <span>
            {hasPending
              ? `${queuedCount} ${queuedCount === 1 ? 'entry' : 'entries'} queued — not on the server yet`
              : 'Queue empty'}
          </span>
          <span className="text-stone-500">·</span>
          <span>Last synced {ageLabel(lastSyncedAt)}</span>
          {cacheMeta?.cachedAt && (
            <>
              <span className="text-stone-500">·</span>
              <span className="flex items-center gap-1" title={cacheMeta?.encrypted
                ? 'Reference data cached on this device for offline use. The cache is AES-GCM encrypted under a device key — see the offline panel on the Milk Collection page.'
                : 'Reference data cached on this device for offline use. The cache is stored unencrypted — see the offline panel on the Milk Collection page.'}>
                <Database className="w-3 h-3 text-stone-500" />
                <span>
                  {cacheMeta.farmerCount} farmers cached {ageLabel(cacheMeta.cachedAt)}
                  {cacheMeta.pricingVersion ? ` · pricing v${cacheMeta.pricingVersion}` : ''}
                </span>
              </span>
            </>
          )}
          {showingCachedData && (
            <span className="font-bold text-amber-800">· Showing cached data — connect to refresh</span>
          )}
        </div>

        {hasPending && (
          <button
            type="button"
            onClick={() => void syncOfflineQueue()}
            disabled={isSyncing || isOffline}
            title={
              isOffline
                ? 'Sync needs a connection to the server'
                : 'Send the queued entries to the server'
            }
            className="px-2.5 py-1 bg-forest-900 hover:bg-forest-800 disabled:opacity-40 text-white rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer transition-all shadow-xs"
          >
            <UploadCloud className="w-3 h-3" />
            <span>{isSyncing ? 'Syncing…' : `Sync now (${queuedCount})`}</span>
          </button>
        )}
      </div>
    </div>
  );
};

export default OfflineStatusBar;
