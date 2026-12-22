import React, { useState, useEffect, useCallback } from 'react';
import { Farmer, MilkCollectionRecord, NewMilkCollection } from '../../types/dairy';
import { useDairyERP } from '../../context/DairyERPContext';
import { translate } from '../../i18n';
import { IS_STATIC_DEMO_MODE } from '../../config/demo';
import { calculateMilkRate, DEFAULT_PRICING_PARAMS as DEFAULT_PRICING } from '../../services/pricing';
import {
  enqueue,
  getQueue,
  getLastSyncedAt,
  removeOperation,
  syncNow,
  QueuedOperation,
} from '../../services/offlineQueue';
import { api } from '../../services/api';
import {
  CheckCircle2,
  AlertTriangle,
  XCircle,
  ArrowLeft,
  Plus,
  Check,
  Wifi,
  WifiOff,
  UploadCloud,
} from 'lucide-react';

interface MobileFieldViewProps {
  farmers: Farmer[];
  onSaveCollection: (record: NewMilkCollection) => Promise<MilkCollectionRecord>;
  onClose?: () => void;
}

export const MobileFieldView: React.FC<MobileFieldViewProps> = ({
  farmers,
  onSaveCollection,
  onClose,
}) => {
  const { language } = useDairyERP();
  const [selectedFarmerId, setSelectedFarmerId] = useState(farmers[0]?.id || '');
  const [shift, setShift] = useState<'Morning' | 'Evening'>('Morning');
  const [litres, setLitres] = useState<string>('45.0');
  const [fat, setFat] = useState<string>('4.5');
  const [snf, setSnf] = useState<string>('8.6');
  const [temperature, setTemperature] = useState<string>('18.2');
  const [showSuccessToast, setShowSuccessToast] = useState(false);
  const [toastMessage, setToastMessage] = useState('Collection Saved! Receipt TXN generated.');
  const [toastType, setToastType] = useState<'success' | 'warning' | 'error'>('success');
  const [isSaving, setIsSaving] = useState(false);

  // Real connectivity + durable queue state (src/services/offlineQueue.ts).
  // There is no simulated-offline toggle: status comes from the browser and
  // from a real /healthz probe, and the queue only empties on a server ack.
  const [online, setOnline] = useState(
    typeof navigator === 'undefined' ? true : navigator.onLine
  );
  const [offlineQueue, setOfflineQueue] = useState<QueuedOperation[]>(() => getQueue());
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(() => getLastSyncedAt());
  const [isSyncing, setIsSyncing] = useState(false);

  const probeServer = useCallback(async () => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setOnline(false);
      return false;
    }
    try {
      const res = await fetch('/healthz', { method: 'GET', cache: 'no-store' });
      setOnline(res.ok);
      return res.ok;
    } catch {
      setOnline(false);
      return false;
    }
  }, []);

  useEffect(() => {
    void probeServer();
    const onOnline = () => void probeServer();
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [probeServer]);

  const refreshQueueState = useCallback(() => {
    setOfflineQueue(getQueue());
    setLastSyncedAt(getLastSyncedAt());
  }, []);

  const selectedFarmer = farmers.find((f) => f.id === selectedFarmerId) || farmers[0];

  const numLitres = parseFloat(litres) || 0;
  const numFat = parseFloat(fat) || 0;
  const numSnf = parseFloat(snf) || 0;
  const numTemp = parseFloat(temperature) || 0;

  // Pricing preview uses the shared pricing module (server uses the same
  // formula); the server's saved rate is still the authoritative one.
  const { ratePerLitre: calculatedRate, quality: qualityStatus } = calculateMilkRate(
    { fat: numFat, snf: numSnf, temperatureC: numTemp },
    DEFAULT_PRICING
  );
  const calculatedPayable = Math.round(numLitres * calculatedRate);

  const showToast = (type: 'success' | 'warning' | 'error', message: string) => {
    setToastType(type);
    setToastMessage(message);
    setShowSuccessToast(true);
    window.setTimeout(() => setShowSuccessToast(false), 4000);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFarmer || numLitres <= 0) return;

    const recordPayload: NewMilkCollection = {
      requestId: typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `mobile-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      date: new Date().toISOString().split('T')[0],
      shift,
      farmerId: selectedFarmer.id,
      farmerName: selectedFarmer.name,
      centre: 'Anand Collection Centre (Field Van)',
      quantityLitres: numLitres,
      fat: numFat,
      snf: numSnf,
      temperatureC: numTemp,
      quality: qualityStatus,
      ratePerLitre: calculatedRate,
      payableAmount: calculatedPayable,
      testedBy: 'Field Agent Mobile Device',
    };

    if (!online) {
      // Offline: queue durably. Nothing is shown as saved — the server has
      // not seen this collection yet.
      const entry = enqueue({ entity: 'collection', payload: recordPayload as unknown as Record<string, unknown> });
      refreshQueueState();
      showToast(
        'warning',
        `Offline — collection queued on this device, not saved on the server yet (${getQueue().length} queued, op ${entry.operationId.slice(0, 8)}…). Sync when back online.`
      );
      setLitres('');
      return;
    }

    setIsSaving(true);
    try {
      // Online: success is shown ONLY after the server acknowledges the save.
      const saved = await onSaveCollection(recordPayload);
      showToast(
        'success',
        IS_STATIC_DEMO_MODE
          ? `Demo collection saved in this browser: ${saved.quantityLitres} L (${saved.collectionCode}); quality ${saved.quality}.`
          : `Server saved ${saved.quantityLitres} L (${saved.collectionCode}); quality ${saved.quality}.`
      );
      setLitres('');
    } catch (error) {
      // A failed online save is queued instead of lost, and the user is told so.
      enqueue({ entity: 'collection', payload: recordPayload as unknown as Record<string, unknown> });
      refreshQueueState();
      showToast(
        'warning',
        `Save failed (${error instanceof Error ? error.message : 'server did not confirm'}). Collection kept in the offline queue — sync to retry.`
      );
    } finally {
      setIsSaving(false);
    }
  };

  const handleSyncOfflineQueue = async () => {
    if (offlineQueue.length === 0 || isSyncing) return;
    setIsSyncing(true);
    try {
      const result = await syncNow(
        IS_STATIC_DEMO_MODE
          ? undefined
          : { syncQueue: async (ops) => api.sync.queue(ops) }
      );
      refreshQueueState();
      if (result.error && result.synced === 0 && result.conflicts === 0) {
        showToast('error', result.error);
      } else if (result.conflicts > 0 || result.failed > 0) {
        showToast(
          'warning',
          `${result.synced} queued collection(s) confirmed by the server; ${result.conflicts} conflict(s) and ${result.failed} failed — see the list below to resolve them. ${result.remaining} remain queued.`
        );
      } else {
        showToast('success', `${result.synced} queued collection(s) confirmed by the server.`);
      }
    } finally {
      setIsSyncing(false);
    }
  };

  const handleDiscardConflict = (operationId: string) => {
    removeOperation(operationId);
    refreshQueueState();
  };

  const conflictOps = offlineQueue.filter((op) => op.status === 'Conflict');
  const failedOps = offlineQueue.filter((op) => op.status === 'Failed');

  return (
    <div className="bg-white min-h-[580px] max-w-md mx-auto p-6 rounded-3xl border border-[#ede8df] shadow-lg text-stone-900 font-sans">
      {/* Top Header */}
      <div className="flex items-center justify-between pb-3.5 mb-3.5 border-b border-[#ede8df]">
        <div className="flex items-center gap-2">
          {onClose && (
            <button
              onClick={onClose}
              aria-label="Close Field View"
              title="Close Field View"
              className="p-1.5 rounded-xl text-stone-500 hover:text-stone-900 hover:bg-cream-100 cursor-pointer flex items-center gap-1 transition-colors"
            >
              <ArrowLeft className="w-5 h-5" />
              <span className="text-xs font-bold">Exit</span>
            </button>
          )}
          <div>
            <h2 className="text-base font-bold text-forest-950">Field Milk Collection</h2>
            <p className="text-[11px] text-stone-500 font-mono">Touch Entry &bull; Shift {shift}</p>
          </div>
        </div>
        <div className="flex bg-cream-50 border border-[#ede8df] rounded-xl p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setShift('Morning')}
            className={`px-3 py-1 rounded-lg transition-all cursor-pointer font-semibold ${
              shift === 'Morning'
                ? 'bg-forest-900 text-white shadow-xs'
                : 'text-stone-600 hover:text-forest-900'
            }`}
          >
            Morning
          </button>
          <button
            type="button"
            onClick={() => setShift('Evening')}
            className={`px-3 py-1 rounded-lg transition-all cursor-pointer font-semibold ${
              shift === 'Evening'
                ? 'bg-forest-900 text-white shadow-xs'
                : 'text-stone-600 hover:text-forest-900'
            }`}
          >
            Evening
          </button>
        </div>
      </div>

      {/* Real connectivity & durable offline queue status */}
      <div className="mb-4 p-2.5 bg-cream-50/70 border border-[#ede8df] rounded-xl flex items-center justify-between text-xs">
        <div className="flex items-center gap-1.5">
          {online ? (
            <span className="flex items-center gap-1.5 text-emerald-800 font-bold font-mono">
              <Wifi className="w-3.5 h-3.5 text-emerald-600" />
              <span>
                Online &bull; {offlineQueue.length} queued
                {lastSyncedAt ? ` &bull; Last synced at ${new Date(lastSyncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ' &bull; Never synced'}
              </span>
            </span>
          ) : (
            <span className="flex items-center gap-1.5 text-amber-800 font-bold font-mono">
              <WifiOff className="w-3.5 h-3.5 text-amber-600" />
              <span>
                Offline &bull; {offlineQueue.length} queued
                {lastSyncedAt ? ` &bull; Last synced at ${new Date(lastSyncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ' &bull; Never synced'}
              </span>
            </span>
          )}
        </div>

        {offlineQueue.length > 0 && (
          <button
            type="button"
            onClick={handleSyncOfflineQueue}
            disabled={isSyncing || !online}
            title={online ? 'Send the queued collections to the server' : 'Sync needs a connection to the server'}
            className="px-2.5 py-1 bg-forest-900 hover:bg-forest-800 disabled:opacity-40 text-white rounded-lg text-[11px] font-bold flex items-center gap-1 cursor-pointer transition-all shadow-xs"
          >
            <UploadCloud className="w-3 h-3" />
            <span>{isSyncing ? 'Syncing...' : `Sync now (${offlineQueue.length})`}</span>
          </button>
        )}
      </div>

      {/* Conflicts / failures stay visible until the user resolves them */}
      {(conflictOps.length > 0 || failedOps.length > 0) && (
        <div className="mb-4 space-y-2">
          {conflictOps.map((op) => (
            <div key={op.operationId} className="p-3 bg-amber-50 border border-amber-200 rounded-xl text-xs text-amber-900">
              <div className="font-bold">Sync conflict — server has a different value for this collection.</div>
              <div className="mt-1 font-mono break-words">Server value: {JSON.stringify(op.serverValue ?? null)}</div>
              <div className="mt-1 font-mono break-words">Queued value: {JSON.stringify(op.payload)}</div>
              <button
                type="button"
                onClick={() => handleDiscardConflict(op.operationId)}
                className="mt-2 px-2.5 py-1 bg-white border border-amber-300 rounded-lg text-[11px] font-bold cursor-pointer"
              >
                Discard my queued change (keep server value)
              </button>
            </div>
          ))}
          {failedOps.map((op) => (
            <div key={op.operationId} className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-900">
              <div className="font-bold">Sync failed — this collection was not saved.</div>
              <div className="mt-1">{op.error ?? 'Server rejected this operation.'}</div>
              <div className="mt-1 font-mono">Attempts: {op.attempts}</div>
            </div>
          ))}
        </div>
      )}

      {showSuccessToast && (
        <div role={toastType === 'error' ? 'alert' : 'status'} className={`mb-4 p-3.5 rounded-xl flex items-center gap-2 text-xs font-semibold shadow-2xs animate-in fade-in duration-200 ${toastType === 'error' ? 'bg-rose-50 border border-rose-200 text-rose-800' : toastType === 'warning' ? 'bg-amber-50 border border-amber-200 text-amber-900' : 'bg-emerald-50 border border-emerald-200 text-emerald-800'}`}>
          {toastType === 'error'
            ? <XCircle className="w-4 h-4 text-rose-700" />
            : toastType === 'warning'
              ? <AlertTriangle className="w-4 h-4 text-amber-700" />
              : <Check className="w-4 h-4 text-emerald-700" />}
          <span>{toastMessage}</span>
        </div>
      )}

      <form onSubmit={handleSave} className="space-y-4">
        {/* Step 1: Select Farmer */}
        <div>
          <label className="block text-xs font-bold text-stone-700 mb-1.5 uppercase tracking-wider font-mono">
            1. {translate(language, 'Farmer Supplier')}
          </label>
          <select
            value={selectedFarmerId}
            onChange={(e) => setSelectedFarmerId(e.target.value)}
            className="w-full bg-[#fdfcfb] border border-[#ede8df] focus:border-forest-600 rounded-xl px-3.5 py-2.5 text-sm font-semibold text-forest-950 outline-none shadow-2xs cursor-pointer font-sans"
          >
            {farmers.map((farmer) => (
              <option key={farmer.id} value={farmer.id}>
                {farmer.id} — {farmer.name} ({farmer.village})
              </option>
            ))}
          </select>
          {selectedFarmer && (
            <div className="mt-1.5 flex items-center justify-between text-[11px] text-stone-500 px-1 font-mono">
              <span>Cattle: {selectedFarmer.cattleCount} animals</span>
              <span>Avg Quality: {selectedFarmer.avgFat}% Fat</span>
            </div>
          )}
        </div>

        {/* Step 2: Litres (Large Touch Input) */}
        <div>
          <label className="block text-xs font-bold text-stone-700 mb-1.5 uppercase tracking-wider font-mono">
            2. {translate(language, 'Quantity (Litres)')}
          </label>
          <div className="relative">
            <input
              type="number"
              step="0.5"
              min="0"
              required
              value={litres}
              onChange={(e) => setLitres(e.target.value)}
              placeholder="e.g. 45.0"
              className="w-full bg-[#fdfcfb] border-2 border-[#ede8df] focus:border-forest-600 rounded-2xl px-4 py-3 text-2xl font-bold font-mono text-forest-950 outline-none tabular-nums shadow-xs transition-all"
            />
            <span className="absolute right-4 top-4 text-xs font-bold font-mono text-stone-400">
              LITRES
            </span>
          </div>
        </div>

        {/* Step 3: Fat, SNF, Temperature Grid */}
        <div className="grid grid-cols-3 gap-2.5">
          <div>
            <label className="block text-[11px] font-bold text-stone-700 mb-1 font-mono">Fat %</label>
            <input
              type="number"
              step="0.1"
              min="2"
              max="12"
              value={fat}
              onChange={(e) => setFat(e.target.value)}
              className="w-full bg-[#fdfcfb] border border-[#ede8df] focus:border-forest-600 rounded-xl p-2.5 text-base font-bold font-mono text-center text-forest-950 outline-none shadow-2xs"
            />
          </div>
          <div>
            <label className="block text-[11px] font-bold text-stone-700 mb-1 font-mono">SNF %</label>
            <input
              type="number"
              step="0.1"
              min="6"
              max="12"
              value={snf}
              onChange={(e) => setSnf(e.target.value)}
              className="w-full bg-[#fdfcfb] border border-[#ede8df] focus:border-forest-600 rounded-xl p-2.5 text-base font-bold font-mono text-center text-forest-950 outline-none shadow-2xs"
            />
          </div>
          <div>
            <label className="block text-[11px] font-bold text-stone-700 mb-1 font-mono">Temp (°C)</label>
            <input
              type="number"
              step="0.1"
              value={temperature}
              onChange={(e) => setTemperature(e.target.value)}
              className="w-full bg-[#fdfcfb] border border-[#ede8df] focus:border-forest-600 rounded-xl p-2.5 text-base font-bold font-mono text-center text-forest-950 outline-none shadow-2xs"
            />
          </div>
        </div>

        {/* Live Status & Economics Calculation Card */}
        <div className="bg-cream-50/70 border border-[#ede8df] rounded-2xl p-4 space-y-2.5 shadow-2xs font-sans">
          <div className="flex items-center justify-between text-xs">
            <span className="text-stone-600 font-semibold">QC Decision:</span>
            <div className="flex items-center gap-1 font-bold">
              {qualityStatus === 'PASS' && (
                <span className="text-emerald-800 bg-emerald-50 px-2.5 py-0.5 rounded-md border border-emerald-200 flex items-center gap-1 font-mono text-[11px]">
                  <CheckCircle2 className="w-3.5 h-3.5" /> PASS
                </span>
              )}
              {qualityStatus === 'WARNING' && (
                <span className="text-amber-800 bg-amber-50 px-2.5 py-0.5 rounded-md border border-amber-200 flex items-center gap-1 font-mono text-[11px]">
                  <AlertTriangle className="w-3.5 h-3.5" /> WARNING
                </span>
              )}
              {qualityStatus === 'FAIL' && (
                <span className="text-rose-800 bg-rose-50 px-2.5 py-0.5 rounded-md border border-rose-200 flex items-center gap-1 font-mono text-[11px]">
                  <XCircle className="w-3.5 h-3.5" /> REJECT
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center justify-between text-xs border-t border-[#ede8df] pt-2">
            <span className="text-stone-600">Computed Rate (preview — server confirms):</span>
            <span className="font-mono tabular-nums font-bold text-forest-950">
              ₹{calculatedRate.toFixed(2)} / L
            </span>
          </div>

          <div className="flex items-center justify-between text-xs border-t border-[#ede8df] pt-2">
            <span className="text-stone-800 font-bold">Total Payable Amount:</span>
            <span className="text-xl font-mono tabular-nums font-extrabold text-forest-950">
              ₹{calculatedPayable.toLocaleString()}
            </span>
          </div>
        </div>

        {/* Big Action Button */}
        <button
          type="submit"
          disabled={numLitres <= 0 || isSaving || !selectedFarmer}
          className="w-full py-3.5 bg-forest-900 hover:bg-forest-800 disabled:opacity-40 text-white font-bold rounded-xl text-sm shadow-xs transition-all active:scale-[0.98] flex items-center justify-center gap-2 cursor-pointer"
        >
          <Plus className="w-4 h-4" />
          <span>{isSaving ? translate(language, 'Saving…') : translate(language, 'Confirm & Record Collection')}</span>
        </button>
        {!online && (
          <p className="text-[11px] text-amber-800 text-center font-semibold">
            You are offline. This collection will be queued on this device and must be synced before it counts as saved.
          </p>
        )}
      </form>
    </div>
  );
};

export default MobileFieldView;
