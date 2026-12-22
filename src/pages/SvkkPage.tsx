import React, { useEffect, useState } from 'react';
import { api } from '../services/api';
import { IS_STATIC_DEMO_MODE } from '../config/demo';
import { ServerStatusBanner } from '../components/common/ServerStatusBanner';
import { Wheat, Search } from 'lucide-react';

/**
 * SVKK section (Gaon Se): soil inputs, SHG groups, Bilona batches with
 * traceability lookup, WhatsApp orders, and Gau Seva records.
 * All data comes from the server APIs (/api/v1/soil, /shg, /bilona,
 * /whatsapp, /gauseva). In the browser demo there is no server, so the page
 * says so instead of showing sample records as real.
 */
export const SvkkPage: React.FC = () => {
  const [soilInputs, setSoilInputs] = useState<any[]>([]);
  const [soilSales, setSoilSales] = useState<any[]>([]);
  const [shgGroups, setShgGroups] = useState<any[]>([]);
  const [shgMembers, setShgMembers] = useState<Record<string, any[]>>({});
  const [bilonaBatches, setBilonaBatches] = useState<any[]>([]);
  const [whatsappOrders, setWhatsappOrders] = useState<any[]>([]);
  const [gausevaRecords, setGausevaRecords] = useState<any[]>([]);

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Soil sale form
  const [saleInputId, setSaleInputId] = useState('');
  const [saleQty, setSaleQty] = useState('10');
  const [saleRate, setSaleRate] = useState('30');
  const [saleBuyer, setSaleBuyer] = useState('');

  // SHG form
  const [shgName, setShgName] = useState('');
  const [shgVillage, setShgVillage] = useState('');
  const [shgLeader, setShgLeader] = useState('');

  // Bilona form + trace lookup
  const [bilonaMilk, setBilonaMilk] = useState('100');
  const [bilonaGhee, setBilonaGhee] = useState('4');
  const [bilonaMethod, setBilonaMethod] = useState<'Bilona' | 'HTST'>('Bilona');
  const [traceCode, setTraceCode] = useState('');
  const [traceResult, setTraceResult] = useState<{ verified: boolean; events: any[] } | null>(null);

  // WhatsApp order form
  const [waName, setWaName] = useState('');
  const [waPhone, setWaPhone] = useState('');
  const [waProduct, setWaProduct] = useState('A2 Bilona Ghee 1L');
  const [waQty, setWaQty] = useState('1');

  // Gau Seva form
  const [gsTag, setGsTag] = useState('');
  const [gsType, setGsType] = useState('Checkup');
  const [gsNotes, setGsNotes] = useState('');

  const loadAll = async () => {
    if (IS_STATIC_DEMO_MODE) return;
    setLoading(true);
    setError(null);
    try {
      const [soil, sales, groups, bilona, wa, gs] = await Promise.all([
        api.soil.getAll(),
        api.soil.getSales(),
        api.shg.getGroups(),
        api.bilona.getBatches(),
        api.whatsapp.getOrders(),
        api.gauseva.getAll(),
      ]);
      setSoilInputs(soil.data ?? []);
      setSoilSales(sales.data ?? []);
      setShgGroups(groups.data ?? []);
      setBilonaBatches(bilona.data ?? []);
      setWhatsappOrders(wa.data ?? []);
      setGausevaRecords(gs.data ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load SVKK data from the server.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadAll();
  }, []);

  const runMutation = async (fn: () => Promise<unknown>, successMessage: string) => {
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(successMessage);
      await loadAll();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The server did not confirm this change.');
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSoilSale = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!saleInputId || !saleBuyer.trim()) return;
    await runMutation(
      () =>
        api.soil.sell({
          soilInputId: saleInputId,
          quantityKg: parseFloat(saleQty) || 0,
          ratePerKg: parseFloat(saleRate) || 0,
          buyer: saleBuyer.trim(),
        }),
      'Soil input sale recorded — stock was decremented on the server.'
    );
  };

  const handleCreateShg = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!shgName.trim() || !shgVillage.trim()) return;
    await runMutation(
      () => api.shg.createGroup({ name: shgName.trim(), village: shgVillage.trim(), leaderName: shgLeader.trim() }),
      `SHG group "${shgName.trim()}" created on the server.`
    );
    setShgName('');
    setShgVillage('');
    setShgLeader('');
  };

  const handleCreateBilona = async (e: React.FormEvent) => {
    e.preventDefault();
    await runMutation(
      () =>
        api.bilona.createBatch({
          milkLitres: parseFloat(bilonaMilk) || 0,
          gheeKg: parseFloat(bilonaGhee) || 0,
          method: bilonaMethod,
        }),
      'Bilona batch created — traceability chain opened at Collection.'
    );
  };

  const handleTraceLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = traceCode.trim();
    if (!code) return;
    setTraceResult(null);
    setError(null);
    try {
      const res = await api.bilona.getTrace(code);
      setTraceResult({ verified: res.data.verified, events: res.data.events });
    } catch (err) {
      setError(err instanceof Error ? err.message : `No traceability chain found for ${code}.`);
    }
  };

  const handleCreateWaOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!waName.trim() || !waPhone.trim() || !waProduct.trim()) return;
    await runMutation(
      () =>
        api.whatsapp.createOrder({
          customerName: waName.trim(),
          phone: waPhone.trim(),
          product: waProduct.trim(),
          quantity: parseInt(waQty) || 1,
        }),
      'WhatsApp order recorded as Received.'
    );
    setWaName('');
    setWaPhone('');
    setWaQty('1');
  };

  const handleWaStatus = async (order: any, next: 'Confirmed' | 'Fulfilled') => {
    await runMutation(
      () => api.whatsapp.updateOrder(order.id, { status: next }),
      `WhatsApp order ${order.orderRef} moved to ${next}.`
    );
  };

  const handleWaConvert = async (order: any) => {
    await runMutation(
      () => api.whatsapp.convertOrder(order.id),
      `WhatsApp order ${order.orderRef} converted to a sales order.`
    );
  };

  const handleCreateGauseva = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!gsTag.trim()) return;
    await runMutation(
      () => api.gauseva.create({ cattleTag: gsTag.trim(), eventType: gsType, notes: gsNotes.trim() }),
      `Gau Seva ${gsType} recorded for ${gsTag.trim()}.`
    );
    setGsTag('');
    setGsNotes('');
  };

  const loadMembers = async (groupId: string) => {
    try {
      const res = await api.shg.getMembers(groupId);
      setShgMembers((prev) => ({ ...prev, [groupId]: res.data ?? [] }));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load SHG members.');
    }
  };

  return (
    <div className="space-y-6">
      <div className="bg-white border border-[#ede8df] rounded-xl p-5 shadow-xs">
        <div className="flex items-center gap-3.5">
          <div className="w-11 h-11 rounded-xl bg-forest-50 border border-forest-100 flex items-center justify-center text-forest-700 shadow-xs">
            <Wheat className="w-5 h-5 text-forest-700" />
          </div>
          <div>
            <h1 className="text-xl font-bold tracking-tight text-forest-950 font-sans">SVKK — Gaon Se</h1>
            <p className="text-xs text-stone-500 mt-0.5 font-sans">
              Soil inputs, women&apos;s SHG groups, Bilona ghee traceability, WhatsApp orders and Gau Seva — served from the SVKK APIs.
            </p>
          </div>
        </div>
      </div>

      <ServerStatusBanner loading={loading} saving={saving} error={error} notice={notice} sourceLabel="SVKK data" />
      {IS_STATIC_DEMO_MODE && (
        <div className="p-4 bg-amber-50 border border-amber-200 text-amber-900 rounded-xl text-xs font-semibold">
          SVKK data lives on the server. This browser demo has no server connection, so no SVKK records are shown here.
        </div>
      )}

      {/* Soil Inputs */}
      <section className="bg-white border border-[#ede8df] rounded-xl shadow-xs overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#ede8df] bg-cream-50/50">
          <h3 className="text-sm font-bold text-forest-950 font-sans">Soil Inputs — Vermicompost, Biochar, V-Char</h3>
          <p className="text-[11px] text-stone-500">Stock is decremented transactionally when a sale is recorded; a sale larger than stock is rejected with 409.</p>
        </div>
        <div className="p-5 space-y-4">
          <form onSubmit={handleSoilSale} className="flex flex-wrap items-end gap-3 text-xs">
            <div>
              <label className="block text-stone-700 mb-1 font-semibold">Input</label>
              <select value={saleInputId} onChange={(e) => setSaleInputId(e.target.value)} className="bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2 text-forest-950 outline-none">
                <option value="">Select…</option>
                {soilInputs.map((s) => (
                  <option key={s.id} value={s.id}>{s.name} — {s.stockKg} kg in stock</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-stone-700 mb-1 font-semibold">Qty (kg)</label>
              <input type="number" step="0.5" min="0" value={saleQty} onChange={(e) => setSaleQty(e.target.value)} className="w-24 bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2 font-mono text-forest-950 outline-none" />
            </div>
            <div>
              <label className="block text-stone-700 mb-1 font-semibold">Rate (₹/kg)</label>
              <input type="number" step="0.5" min="0" value={saleRate} onChange={(e) => setSaleRate(e.target.value)} className="w-24 bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2 font-mono text-forest-950 outline-none" />
            </div>
            <div>
              <label className="block text-stone-700 mb-1 font-semibold">Buyer</label>
              <input type="text" value={saleBuyer} onChange={(e) => setSaleBuyer(e.target.value)} className="w-40 bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2 text-forest-950 outline-none" />
            </div>
            <button type="submit" disabled={saving || !saleInputId} className="px-4 py-2 bg-forest-900 hover:bg-forest-800 disabled:opacity-40 text-white rounded-xl text-xs font-bold cursor-pointer">Record Sale</button>
          </form>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#fcfbf9] text-stone-500 font-mono border-b border-[#ede8df]">
                <tr><th className="px-3 py-2">Code</th><th className="px-3 py-2">Name</th><th className="px-3 py-2">Kind</th><th className="px-3 py-2">Stock (kg)</th><th className="px-3 py-2">Cost/kg</th><th className="px-3 py-2">Source</th></tr>
              </thead>
              <tbody className="divide-y divide-[#ede8df] text-stone-700 font-mono tabular-nums">
                {soilInputs.map((s) => (
                  <tr key={s.id}><td className="px-3 py-2.5 font-bold text-forest-900">{s.code}</td><td className="px-3 py-2.5 font-sans font-bold text-forest-950">{s.name}</td><td className="px-3 py-2.5">{s.kind}</td><td className="px-3 py-2.5">{s.stockKg}</td><td className="px-3 py-2.5">₹{s.unitCostPerKg}</td><td className="px-3 py-2.5">{s.source || '—'}</td></tr>
                ))}
                {soilInputs.length === 0 && !loading && (
                  <tr><td colSpan={6} className="px-3 py-4 text-center text-stone-500">No soil inputs on the server yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
          {soilSales.length > 0 && (
            <div>
              <h4 className="text-xs font-bold text-forest-950 mb-2">Recent sales</h4>
              <ul className="text-xs text-stone-600 space-y-1">
                {soilSales.slice(0, 5).map((sale) => (
                  <li key={sale.id} className="font-mono">{sale.quantityKg} kg → {sale.buyer} @ ₹{sale.ratePerKg}/kg = ₹{sale.totalAmount} ({sale.saleDate})</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </section>

      {/* SHG Groups */}
      <section className="bg-white border border-[#ede8df] rounded-xl shadow-xs overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#ede8df] bg-cream-50/50">
          <h3 className="text-sm font-bold text-forest-950 font-sans">Women&apos;s SHG Groups</h3>
          <p className="text-[11px] text-stone-500">Member counts are computed by the server from actual members.</p>
        </div>
        <div className="p-5 space-y-4">
          <form onSubmit={handleCreateShg} className="flex flex-wrap items-end gap-3 text-xs">
            <div>
              <label className="block text-stone-700 mb-1 font-semibold">Group name</label>
              <input type="text" value={shgName} onChange={(e) => setShgName(e.target.value)} className="w-44 bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2 text-forest-950 outline-none" />
            </div>
            <div>
              <label className="block text-stone-700 mb-1 font-semibold">Village</label>
              <input type="text" value={shgVillage} onChange={(e) => setShgVillage(e.target.value)} className="w-36 bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2 text-forest-950 outline-none" />
            </div>
            <div>
              <label className="block text-stone-700 mb-1 font-semibold">Leader</label>
              <input type="text" value={shgLeader} onChange={(e) => setShgLeader(e.target.value)} className="w-36 bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2 text-forest-950 outline-none" />
            </div>
            <button type="submit" disabled={saving} className="px-4 py-2 bg-forest-900 hover:bg-forest-800 disabled:opacity-40 text-white rounded-xl text-xs font-bold cursor-pointer">Create Group</button>
          </form>
          <ul className="space-y-2 text-xs">
            {shgGroups.map((g) => (
              <li key={g.id} className="border border-[#ede8df] rounded-xl p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-forest-950">{g.name} <span className="font-mono text-stone-500">({g.code})</span></span>
                  <span className="font-mono text-stone-600">{g.village} · {g.memberCount} member(s){g.leaderName ? ` · Leader: ${g.leaderName}` : ''}</span>
                  <button type="button" onClick={() => void loadMembers(g.id)} className="px-2.5 py-1 bg-cream-100 hover:bg-cream-200 border border-[#ede8df] rounded-lg text-[11px] font-bold text-forest-900 cursor-pointer">Show members</button>
                </div>
                {shgMembers[g.id] && (
                  <ul className="mt-2 ml-2 space-y-1 text-stone-600">
                    {shgMembers[g.id].map((m) => (
                      <li key={m.id} className="font-mono">{m.name} — {m.role}{m.phone ? ` · ${m.phone}` : ''}</li>
                    ))}
                    {shgMembers[g.id].length === 0 && <li className="text-stone-500">No members recorded yet.</li>}
                  </ul>
                )}
              </li>
            ))}
            {shgGroups.length === 0 && !loading && <li className="text-stone-500">No SHG groups on the server yet.</li>}
          </ul>
        </div>
      </section>

      {/* Bilona batches + traceability */}
      <section className="bg-white border border-[#ede8df] rounded-xl shadow-xs overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#ede8df] bg-cream-50/50">
          <h3 className="text-sm font-bold text-forest-950 font-sans">Bilona Batches &amp; Traceability</h3>
          <p className="text-[11px] text-stone-500">Each batch opens a hash-chained record; the lookup below recomputes every hash and reports whether the chain verifies.</p>
        </div>
        <div className="p-5 space-y-4">
          <form onSubmit={handleCreateBilona} className="flex flex-wrap items-end gap-3 text-xs">
            <div>
              <label className="block text-stone-700 mb-1 font-semibold">Milk in (L)</label>
              <input type="number" step="0.5" min="0" value={bilonaMilk} onChange={(e) => setBilonaMilk(e.target.value)} className="w-24 bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2 font-mono text-forest-950 outline-none" />
            </div>
            <div>
              <label className="block text-stone-700 mb-1 font-semibold">Ghee out (kg)</label>
              <input type="number" step="0.1" min="0" value={bilonaGhee} onChange={(e) => setBilonaGhee(e.target.value)} className="w-24 bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2 font-mono text-forest-950 outline-none" />
            </div>
            <div>
              <label className="block text-stone-700 mb-1 font-semibold">Method</label>
              <select value={bilonaMethod} onChange={(e) => setBilonaMethod(e.target.value as 'Bilona' | 'HTST')} className="bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2 text-forest-950 outline-none">
                <option value="Bilona">Bilona (traditional)</option>
                <option value="HTST">HTST</option>
              </select>
            </div>
            <button type="submit" disabled={saving} className="px-4 py-2 bg-forest-900 hover:bg-forest-800 disabled:opacity-40 text-white rounded-xl text-xs font-bold cursor-pointer">Create Bilona Batch</button>
          </form>
          <form onSubmit={handleTraceLookup} className="flex flex-wrap items-end gap-3 text-xs">
            <div>
              <label className="block text-stone-700 mb-1 font-semibold">Traceability lookup — batch code</label>
              <input type="text" value={traceCode} onChange={(e) => setTraceCode(e.target.value)} placeholder="BILONA-…" className="w-52 bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2 font-mono text-forest-950 outline-none" />
            </div>
            <button type="submit" className="px-4 py-2 bg-cream-100 hover:bg-cream-200 border border-[#ede8df] text-forest-900 rounded-xl text-xs font-bold cursor-pointer flex items-center gap-1.5"><Search className="w-3.5 h-3.5" /> Look up chain</button>
          </form>
          {traceResult && (
            <div className="p-4 bg-cream-50/70 border border-[#ede8df] rounded-xl text-xs space-y-2">
              <div className="flex items-center gap-2 font-bold text-forest-950">
                <span>Chain for {traceCode.trim()}</span>
                <span className={`px-2 py-0.5 rounded-full border text-[11px] ${traceResult.verified ? 'bg-emerald-50 text-emerald-800 border-emerald-200' : 'bg-rose-50 text-rose-800 border-rose-200'}`}>
                  {traceResult.verified ? 'Chain verified ✓' : 'Chain BROKEN — hashes do not match'}
                </span>
              </div>
              <ol className="list-decimal ml-5 space-y-1 text-stone-700">
                {traceResult.events.map((ev: any) => (
                  <li key={ev.id}><span className="font-bold">{ev.stage}</span> — {ev.details || '—'} <span className="text-stone-400 font-mono">({new Date(ev.recordedAt).toLocaleString()})</span></li>
                ))}
              </ol>
            </div>
          )}
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#fcfbf9] text-stone-500 font-mono border-b border-[#ede8df]">
                <tr><th className="px-3 py-2">Batch</th><th className="px-3 py-2">Date</th><th className="px-3 py-2">Milk In</th><th className="px-3 py-2">Ghee Out</th><th className="px-3 py-2">Method</th><th className="px-3 py-2">Status</th><th className="px-3 py-2"></th></tr>
              </thead>
              <tbody className="divide-y divide-[#ede8df] text-stone-700 font-mono tabular-nums">
                {bilonaBatches.map((b) => (
                  <tr key={b.id ?? b.batchCode}>
                    <td className="px-3 py-2.5 font-bold text-forest-900">{b.batchCode}</td>
                    <td className="px-3 py-2.5">{b.date}</td>
                    <td className="px-3 py-2.5">{b.milkLitres} L</td>
                    <td className="px-3 py-2.5 font-bold text-forest-950">{b.gheeKg} kg</td>
                    <td className="px-3 py-2.5">{b.method}</td>
                    <td className="px-3 py-2.5">{b.status}</td>
                    <td className="px-3 py-2.5"><button type="button" onClick={() => { setTraceCode(b.batchCode); void api.bilona.getTrace(b.batchCode).then((res) => setTraceResult({ verified: res.data.verified, events: res.data.events })).catch((err) => setError(err instanceof Error ? err.message : 'Could not load the traceability chain.')); }} className="px-2.5 py-1 bg-cream-100 hover:bg-cream-200 border border-[#ede8df] rounded-lg text-[11px] font-bold text-forest-900 cursor-pointer">View trace</button></td>
                  </tr>
                ))}
                {bilonaBatches.length === 0 && !loading && (
                  <tr><td colSpan={7} className="px-3 py-4 text-center text-stone-500">No Bilona batches on the server yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* WhatsApp orders */}
      <section className="bg-white border border-[#ede8df] rounded-xl shadow-xs overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#ede8df] bg-cream-50/50">
          <h3 className="text-sm font-bold text-forest-950 font-sans">WhatsApp Orders</h3>
          <p className="text-[11px] text-stone-500">Received → Confirmed → Fulfilled. A Confirmed order can be converted into a real sales order using its own customer, product and quantity.</p>
        </div>
        <div className="p-5 space-y-4">
          <form onSubmit={handleCreateWaOrder} className="flex flex-wrap items-end gap-3 text-xs">
            <div>
              <label className="block text-stone-700 mb-1 font-semibold">Customer</label>
              <input type="text" value={waName} onChange={(e) => setWaName(e.target.value)} className="w-40 bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2 text-forest-950 outline-none" />
            </div>
            <div>
              <label className="block text-stone-700 mb-1 font-semibold">Phone</label>
              <input type="text" value={waPhone} onChange={(e) => setWaPhone(e.target.value)} className="w-32 bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2 font-mono text-forest-950 outline-none" />
            </div>
            <div>
              <label className="block text-stone-700 mb-1 font-semibold">Product</label>
              <input type="text" value={waProduct} onChange={(e) => setWaProduct(e.target.value)} className="w-44 bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2 text-forest-950 outline-none" />
            </div>
            <div>
              <label className="block text-stone-700 mb-1 font-semibold">Qty</label>
              <input type="number" min="1" value={waQty} onChange={(e) => setWaQty(e.target.value)} className="w-20 bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2 font-mono text-forest-950 outline-none" />
            </div>
            <button type="submit" disabled={saving} className="px-4 py-2 bg-forest-900 hover:bg-forest-800 disabled:opacity-40 text-white rounded-xl text-xs font-bold cursor-pointer">Record Order</button>
          </form>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[#fcfbf9] text-stone-500 font-mono border-b border-[#ede8df]">
                <tr><th className="px-3 py-2">Ref</th><th className="px-3 py-2">Customer</th><th className="px-3 py-2">Product</th><th className="px-3 py-2">Qty</th><th className="px-3 py-2">Status</th><th className="px-3 py-2">Sales Order</th><th className="px-3 py-2">Actions</th></tr>
              </thead>
              <tbody className="divide-y divide-[#ede8df] text-stone-700 font-mono tabular-nums">
                {whatsappOrders.map((o) => (
                  <tr key={o.id}>
                    <td className="px-3 py-2.5 font-bold text-forest-900">{o.orderRef}</td>
                    <td className="px-3 py-2.5 font-sans">{o.customerName}<br /><span className="text-stone-500">{o.phone}</span></td>
                    <td className="px-3 py-2.5 font-sans">{o.product}</td>
                    <td className="px-3 py-2.5">{o.quantity}</td>
                    <td className="px-3 py-2.5">{o.status}</td>
                    <td className="px-3 py-2.5">{o.salesOrderId ? 'Linked ✓' : '—'}</td>
                    <td className="px-3 py-2.5 space-x-1.5">
                      {o.status === 'Received' && (
                        <button type="button" disabled={saving} onClick={() => void handleWaStatus(o, 'Confirmed')} className="px-2.5 py-1 bg-forest-900 text-white rounded-lg text-[11px] font-bold cursor-pointer disabled:opacity-40">Confirm</button>
                      )}
                      {o.status === 'Confirmed' && (
                        <>
                          <button type="button" disabled={saving} onClick={() => void handleWaConvert(o)} className="px-2.5 py-1 bg-forest-900 text-white rounded-lg text-[11px] font-bold cursor-pointer disabled:opacity-40">Convert to sales order</button>
                          <button type="button" disabled={saving} onClick={() => void handleWaStatus(o, 'Fulfilled')} className="px-2.5 py-1 bg-cream-100 border border-[#ede8df] rounded-lg text-[11px] font-bold text-forest-900 cursor-pointer disabled:opacity-40">Fulfil</button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
                {whatsappOrders.length === 0 && !loading && (
                  <tr><td colSpan={7} className="px-3 py-4 text-center text-stone-500">No WhatsApp orders on the server yet.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Gau Seva */}
      <section className="bg-white border border-[#ede8df] rounded-xl shadow-xs overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#ede8df] bg-cream-50/50">
          <h3 className="text-sm font-bold text-forest-950 font-sans">Gau Seva</h3>
          <p className="text-[11px] text-stone-500">Lifelong care events for the herd. A Retirement event also marks the animal retired in the herd record.</p>
        </div>
        <div className="p-5 space-y-4">
          <form onSubmit={handleCreateGauseva} className="flex flex-wrap items-end gap-3 text-xs">
            <div>
              <label className="block text-stone-700 mb-1 font-semibold">Cattle tag</label>
              <input type="text" value={gsTag} onChange={(e) => setGsTag(e.target.value)} placeholder="TAG-2001" className="w-32 bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2 font-mono text-forest-950 outline-none" />
            </div>
            <div>
              <label className="block text-stone-700 mb-1 font-semibold">Event</label>
              <select value={gsType} onChange={(e) => setGsType(e.target.value)} className="bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2 text-forest-950 outline-none">
                {['Checkup', 'Vaccination', 'Feed', 'Shelter', 'Retirement'].map((t) => (
                  <option key={t} value={t}>{t}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-stone-700 mb-1 font-semibold">Notes</label>
              <input type="text" value={gsNotes} onChange={(e) => setGsNotes(e.target.value)} className="w-56 bg-[#fdfcfb] border border-[#ede8df] rounded-xl px-3 py-2 text-forest-950 outline-none" />
            </div>
            <button type="submit" disabled={saving} className="px-4 py-2 bg-forest-900 hover:bg-forest-800 disabled:opacity-40 text-white rounded-xl text-xs font-bold cursor-pointer">Record Event</button>
          </form>
          <ul className="space-y-1 text-xs text-stone-600">
            {gausevaRecords.slice(0, 10).map((r) => (
              <li key={r.id} className="font-mono border-b border-[#ede8df] pb-1.5">{r.eventDate} — {r.cattleTag} · {r.eventType}{r.veterinarian ? ` · ${r.veterinarian}` : ''}{r.notes ? ` — ${r.notes}` : ''}</li>
            ))}
            {gausevaRecords.length === 0 && !loading && <li className="text-stone-500">No Gau Seva records on the server yet.</li>}
          </ul>
        </div>
      </section>
    </div>
  );
};

export default SvkkPage;
