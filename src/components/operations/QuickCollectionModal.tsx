import React, { useRef, useState } from 'react';
import { calculateMilkRate, calculatePayable } from '../../services/pricing';
import { Farmer, MilkCollectionRecord, NewMilkCollection } from '../../types/dairy';
import { Modal } from '../common/Modal';
import { AlertCircle, Loader2, Plus } from 'lucide-react';
import { useDairyERP } from '../../context/DairyERPContext';
import { translate } from '../../i18n';
import { IS_STATIC_DEMO_MODE } from '../../config/demo';

interface QuickCollectionModalProps {
  isOpen: boolean;
  onClose: () => void;
  farmers: Farmer[];
  onSave: (record: NewMilkCollection) => Promise<MilkCollectionRecord>;
}

const newRequestId = () => typeof crypto !== 'undefined' && crypto.randomUUID
  ? crypto.randomUUID()
  : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

export const QuickCollectionModal: React.FC<QuickCollectionModalProps> = ({
  isOpen,
  onClose,
  farmers,
  onSave,
}) => {
  const { language, cachedPricing, online } = useDairyERP();
  const [farmerId, setFarmerId] = useState(farmers[0]?.id || '');
  const [shift, setShift] = useState<'Morning' | 'Evening'>('Morning');
  const [centre, setCentre] = useState(IS_STATIC_DEMO_MODE ? 'Sample Collection Centre A' : 'Anand Collection Centre');
  const [quantity, setQuantity] = useState('50.0');
  const [fat, setFat] = useState('4.4');
  const [snf, setSnf] = useState('8.6');
  const [temp, setTemp] = useState('18.0');
  const [collectionDate, setCollectionDate] = useState(new Date().toISOString().slice(0, 10));
  const [isSaving, setIsSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const requestId = useRef(newRequestId());

  const selectedFarmer = farmers.find((f) => f.id === farmerId) || farmers[0];

  const q = parseFloat(quantity) || 0;
  const f = parseFloat(fat) || 0;
  const s = parseFloat(snf) || 0;
  const t = parseFloat(temp) || 0;

  // Preview only — the server re-prices on submit (shared pricing module).
  // D4: offline, the preview uses the cached pricing settings and says so;
  // the server still re-prices with its current settings on sync.
  const { ratePerLitre: rate, quality } = calculateMilkRate({ fat: f, snf: s, temperatureC: t }, cachedPricing?.params);
  const payable = calculatePayable(q, rate);
  const subtitle = IS_STATIC_DEMO_MODE
    ? 'Sample values follow the DairyOS pricing formula. Saving updates this browser only.'
    : !online
      ? cachedPricing
        ? `You're offline — estimate uses cached pricing v${cachedPricing.version} (fetched ${new Date(cachedPricing.fetchedAt).toLocaleString()}). The server re-prices on sync.`
        : 'You\'re offline — estimate uses built-in default pricing (no settings cached yet). The server re-prices on sync.'
      : 'Review the estimate. The server confirms quality, rate, and payable when you save.';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFarmer || !Number.isFinite(q) || q <= 0 || !Number.isFinite(f) || !Number.isFinite(s) || !Number.isFinite(t)) {
      setSaveError('Choose a farmer and enter valid milk readings.');
      return;
    }

    setIsSaving(true);
    setSaveError(null);
    try {
      await onSave({
        requestId: requestId.current,
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        date: collectionDate,
        shift,
        farmerId: selectedFarmer.id,
        farmerName: selectedFarmer.name,
        centre,
        quantityLitres: q,
        fat: f,
        snf: s,
        temperatureC: t,
        quality,
        ratePerLitre: rate,
        payableAmount: payable,
        testedBy: 'QC Lab Desk',
      });
      requestId.current = newRequestId();
      onClose();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Collection was not saved. Please retry.');
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={translate(language, 'Record Milk Collection')}
      subtitle={subtitle}
      maxWidth="lg"
    >
      <form onSubmit={handleSubmit} className="space-y-4 font-sans">
        {saveError && (
          <div role="alert" className="flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{saveError}</span>
          </div>
        )}
        <div className="grid grid-cols-2 gap-3.5">
          <div>
            <label htmlFor="collection-date" className="block text-xs font-semibold text-stone-700 mb-1">{translate(language, 'Collection Date')}</label>
            <input
              id="collection-date"
              type="date"
              required
              value={collectionDate}
              onChange={(e) => setCollectionDate(e.target.value)}
              className="w-full bg-[#fdfcfb] border border-[#ede8df] focus:border-forest-600 rounded-xl px-3 py-2 text-xs text-forest-950 outline-none shadow-2xs font-sans"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-stone-700 mb-1">Shift</label>
            <select
              value={shift}
              onChange={(e) => setShift(e.target.value as 'Morning' | 'Evening')}
              className="w-full bg-[#fdfcfb] border border-[#ede8df] focus:border-forest-600 rounded-xl px-3 py-2 text-xs text-forest-950 outline-none shadow-2xs font-sans"
            >
              <option value="Morning">Morning Shift (05:00 - 08:30)</option>
              <option value="Evening">Evening Shift (16:00 - 19:30)</option>
            </select>
          </div>
          <div>
            <label className="block text-xs font-semibold text-stone-700 mb-1">
              Collection Centre
            </label>
            <select
              value={centre}
              onChange={(e) => setCentre(e.target.value)}
              className="w-full bg-[#fdfcfb] border border-[#ede8df] focus:border-forest-600 rounded-xl px-3 py-2 text-xs text-forest-950 outline-none shadow-2xs font-sans"
            >
              {IS_STATIC_DEMO_MODE ? <>
                <option value="Sample Collection Centre A">Sample Collection Centre A</option>
                <option value="Sample Chilling Unit B">Sample Chilling Unit B</option>
                <option value="Sample Collection Hub C">Sample Collection Hub C</option>
              </> : <>
                <option value="Anand Collection Centre">Anand Collection Centre</option>
                <option value="Borsad Bulk Chilling Unit">Borsad Bulk Chilling Unit</option>
                <option value="Nadiad Collection Hub">Nadiad Collection Hub</option>
              </>}
            </select>
          </div>
        </div>

        <div>
            <label className="block text-xs font-semibold text-stone-700 mb-1">{translate(language, 'Select Farmer')}</label>
          <select
            value={farmerId}
            onChange={(e) => setFarmerId(e.target.value)}
            className="w-full bg-[#fdfcfb] border border-[#ede8df] focus:border-forest-600 rounded-xl px-3 py-2 text-xs text-forest-950 outline-none shadow-2xs font-sans"
          >
            {farmers.map((farm) => (
              <option key={farm.id} value={farm.id}>
                {farm.id} - {farm.name} ({farm.village})
              </option>
            ))}
          </select>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          <div>
            <label className="block text-xs font-semibold text-stone-700 mb-1">{translate(language, 'Litres')}</label>
            <input
              type="number"
              min="0.5"
              max="10000"
              step="0.5"
              required
              value={quantity}
              onChange={(e) => setQuantity(e.target.value)}
              className="w-full bg-[#fdfcfb] border border-[#ede8df] focus:border-forest-600 rounded-xl px-3 py-2 text-sm font-mono font-bold text-forest-950 outline-none shadow-2xs"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-stone-700 mb-1">{translate(language, 'Fat %')}</label>
            <input
              type="number"
              min="0"
              max="15"
              step="0.1"
              required
              value={fat}
              onChange={(e) => setFat(e.target.value)}
              className="w-full bg-[#fdfcfb] border border-[#ede8df] focus:border-forest-600 rounded-xl px-3 py-2 text-sm font-mono font-bold text-forest-950 outline-none shadow-2xs"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-stone-700 mb-1">{translate(language, 'SNF %')}</label>
            <input
              type="number"
              min="0"
              max="15"
              step="0.1"
              required
              value={snf}
              onChange={(e) => setSnf(e.target.value)}
              className="w-full bg-[#fdfcfb] border border-[#ede8df] focus:border-forest-600 rounded-xl px-3 py-2 text-sm font-mono font-bold text-forest-950 outline-none shadow-2xs"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-stone-700 mb-1">{translate(language, 'Temp (°C)')}</label>
            <input
              type="number"
              min="-5"
              max="60"
              step="0.1"
              required
              value={temp}
              onChange={(e) => setTemp(e.target.value)}
              className="w-full bg-[#fdfcfb] border border-[#ede8df] focus:border-forest-600 rounded-xl px-3 py-2 text-sm font-mono font-bold text-forest-950 outline-none shadow-2xs"
            />
          </div>
        </div>

        {/* Calculated rate & status card */}
        <div className="bg-cream-50/70 border border-[#ede8df] rounded-2xl p-4 grid grid-cols-3 gap-2 text-center text-xs shadow-2xs">
          <div>
            <div className="text-[11px] text-stone-500 font-medium">Quality Assessment</div>
            <div className="font-bold mt-1 font-mono">
              {quality === 'PASS' && (
                <span className="text-emerald-800 bg-emerald-50 px-2.5 py-0.5 rounded-md border border-emerald-200">
                  PASS
                </span>
              )}
              {quality === 'WARNING' && (
                <span className="text-amber-800 bg-amber-50 px-2.5 py-0.5 rounded-md border border-amber-200">
                  WARNING
                </span>
              )}
              {quality === 'FAIL' && (
                <span className="text-rose-800 bg-rose-50 px-2.5 py-0.5 rounded-md border border-rose-200">
                  REJECTED
                </span>
              )}
            </div>
          </div>
          <div>
            <div className="text-[11px] text-stone-500 font-medium">Computed Rate</div>
            <div className="font-mono font-bold text-forest-950 mt-1">₹{rate.toFixed(2)} / L</div>
          </div>
          <div>
            <div className="text-[11px] text-stone-500 font-medium">Total Payable</div>
            <div className="font-mono font-extrabold text-forest-950 text-sm mt-1">
              ₹{payable.toLocaleString()}
            </div>
          </div>
        </div>

        {!online && !IS_STATIC_DEMO_MODE && (
          <p className="text-[11px] text-amber-800 font-semibold text-center">
            Offline estimate from cached pricing — the server re-prices this entry when it syncs, and its value wins.
          </p>
        )}

        <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-[#ede8df]">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl text-xs font-semibold text-stone-700 bg-cream-100 hover:bg-cream-200 transition-colors cursor-pointer"
          >
            {translate(language, 'Cancel')}
          </button>
          <button
            type="submit"
            disabled={isSaving || !selectedFarmer}
            className="px-5 py-2 bg-forest-900 hover:bg-forest-800 disabled:opacity-60 text-white rounded-xl text-xs font-bold shadow-xs transition-all flex items-center gap-1.5 cursor-pointer"
          >
            {isSaving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
            <span>{translate(language, isSaving ? 'Saving…' : 'Save Collection')}</span>
          </button>
        </div>
      </form>
    </Modal>
  );
};

export default QuickCollectionModal;
