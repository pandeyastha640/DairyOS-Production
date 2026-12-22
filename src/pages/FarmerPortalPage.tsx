import React, { useEffect, useState } from 'react';
import { IS_STATIC_DEMO_MODE } from '../config/demo';

/**
 * Farmer self-service portal (Farmer role only).
 *
 * Shows ONLY the signed-in farmer's own records, from the farmer-scoped
 * endpoints (GET /api/v1/farmer/me, /farmer/collections, /farmer/payments).
 * Every query is scoped server-side to req.user.farmerCode; this page never
 * requests another farmer's data and never links to business modules.
 * In the browser demo there is no server or farmer session, so the page says
 * so instead of showing sample records as real.
 */
export const FarmerPortalPage: React.FC = () => {
  const [me, setMe] = useState<any>(null);
  const [collections, setCollections] = useState<any[]>([]);
  const [payments, setPayments] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (IS_STATIC_DEMO_MODE) return;
    let active = true;
    setLoading(true);
    (async () => {
      try {
        const get = async (path: string) => {
          const res = await fetch(`/api/v1${path}`, { credentials: 'include', cache: 'no-store' });
          if (!res.ok) {
            let message = `Request failed: HTTP ${res.status}`;
            try {
              const data = await res.json();
              message = data.message || message;
            } catch {
              // Keep the HTTP status message.
            }
            throw new Error(message);
          }
          return res.json();
        };
        const [meRes, colRes, payRes] = await Promise.all([
          get('/farmer/me'),
          get('/farmer/collections'),
          get('/farmer/payments'),
        ]);
        if (!active) return;
        setMe(meRes.data ?? meRes);
        setCollections(Array.isArray(colRes.data) ? colRes.data : []);
        setPayments(Array.isArray(payRes.data) ? payRes.data : []);
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : 'Could not load your portal data.');
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const totalLitres = collections.reduce((acc, c) => acc + Number(c.quantityLitres ?? 0), 0);
  const totalPayable = collections.reduce((acc, c) => acc + Number(c.payableAmount ?? 0), 0);

  return (
    <div className="space-y-6">
      <div className="bg-white border border-[#ede8df] rounded-xl p-5 shadow-xs">
        <h1 className="text-xl font-bold tracking-tight text-forest-950 font-sans">Farmer Portal</h1>
        <p className="text-xs text-stone-500 mt-0.5 font-sans">
          Your own milk collections and payments only. Nothing else in the workspace is visible to the Farmer role.
        </p>
      </div>

      {IS_STATIC_DEMO_MODE && (
        <div className="p-4 bg-amber-50 border border-amber-200 text-amber-900 rounded-xl text-xs font-semibold">
          The farmer portal needs a signed-in farmer session on the live server. This browser demo has none, so no farmer records are shown here.
        </div>
      )}
      {loading && (
        <div className="p-4 bg-cream-50/70 border border-[#ede8df] text-stone-600 rounded-xl text-xs font-semibold">
          Loading your records…
        </div>
      )}
      {error && (
        <div role="alert" className="p-4 bg-rose-50 border border-rose-200 text-rose-800 rounded-xl text-xs font-semibold">
          Could not load your records: {error}
        </div>
      )}

      {me && (
        <div className="bg-white border border-[#ede8df] rounded-xl p-5 shadow-xs text-xs space-y-1.5">
          <h2 className="text-sm font-bold text-forest-950 font-sans">Your profile</h2>
          <div className="font-mono text-stone-700">Name: <strong className="text-forest-950">{me.name ?? '—'}</strong></div>
          <div className="font-mono text-stone-700">Farmer code: <strong className="text-forest-950">{me.farmerCode ?? '—'}</strong></div>
          <div className="font-mono text-stone-700">Village: {me.village ?? '—'}</div>
          <div className="font-mono text-stone-700">Phone: {me.contactNumber ?? '—'}</div>
          {me.gausevaStatus && <div className="font-mono text-stone-700">Gau Seva status: {me.gausevaStatus}</div>}
        </div>
      )}

      <div className="grid grid-cols-2 gap-3.5">
        <div className="bg-white border border-[#ede8df] rounded-xl p-5 shadow-xs">
          <div className="text-xs text-stone-500 font-semibold">Milk supplied (shown records)</div>
          <div className="text-2xl font-bold font-mono text-forest-950">{totalLitres.toFixed(1)} L</div>
        </div>
        <div className="bg-white border border-[#ede8df] rounded-xl p-5 shadow-xs">
          <div className="text-xs text-stone-500 font-semibold">Payable (shown records)</div>
          <div className="text-2xl font-bold font-mono text-forest-950">₹{totalPayable.toLocaleString('en-IN')}</div>
        </div>
      </div>

      <div className="bg-white border border-[#ede8df] rounded-xl shadow-xs overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#ede8df] bg-cream-50/50">
          <h3 className="text-sm font-bold text-forest-950 font-sans">Your collections</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-[#fcfbf9] text-stone-500 font-mono border-b border-[#ede8df]">
              <tr><th className="px-4 py-3">Date</th><th className="px-4 py-3">Shift</th><th className="px-4 py-3">Litres</th><th className="px-4 py-3">Fat %</th><th className="px-4 py-3">SNF %</th><th className="px-4 py-3">Rate / L</th><th className="px-4 py-3">Payable</th><th className="px-4 py-3">Quality</th></tr>
            </thead>
            <tbody className="divide-y divide-[#ede8df] text-stone-700 font-mono tabular-nums">
              {collections.map((c) => (
                <tr key={c.id ?? c.collectionCode}>
                  <td className="px-4 py-3">{c.date}</td>
                  <td className="px-4 py-3">{c.shift}</td>
                  <td className="px-4 py-3">{Number(c.quantityLitres ?? 0).toFixed(1)}</td>
                  <td className="px-4 py-3">{c.fat}</td>
                  <td className="px-4 py-3">{c.snf}</td>
                  <td className="px-4 py-3">₹{Number(c.ratePerLitre ?? 0).toFixed(2)}</td>
                  <td className="px-4 py-3 font-bold text-forest-950">₹{Number(c.payableAmount ?? 0).toLocaleString('en-IN')}</td>
                  <td className="px-4 py-3">{c.quality}</td>
                </tr>
              ))}
              {collections.length === 0 && !loading && (
                <tr><td colSpan={8} className="px-4 py-4 text-center text-stone-500">No collections on record for you yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      <div className="bg-white border border-[#ede8df] rounded-xl shadow-xs overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#ede8df] bg-cream-50/50">
          <h3 className="text-sm font-bold text-forest-950 font-sans">Your payments</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="bg-[#fcfbf9] text-stone-500 font-mono border-b border-[#ede8df]">
              <tr><th className="px-4 py-3">Reference</th><th className="px-4 py-3">Date</th><th className="px-4 py-3">Amount</th><th className="px-4 py-3">Status</th><th className="px-4 py-3">Settlement</th></tr>
            </thead>
            <tbody className="divide-y divide-[#ede8df] text-stone-700 font-mono tabular-nums">
              {payments.map((p: any) => (
                <tr key={p.id ?? p.transactionRef}>
                  <td className="px-4 py-3 font-bold text-forest-900">{p.transactionRef}</td>
                  <td className="px-4 py-3">{p.paymentDate}</td>
                  <td className="px-4 py-3 font-bold text-forest-950">₹{Number(p.amount ?? 0).toLocaleString('en-IN')}</td>
                  <td className="px-4 py-3">{p.status}</td>
                  <td className="px-4 py-3">{p.settlementStatus ?? '—'}</td>
                </tr>
              ))}
              {payments.length === 0 && !loading && (
                <tr><td colSpan={5} className="px-4 py-4 text-center text-stone-500">No payments on record for you yet.</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};

export default FarmerPortalPage;
